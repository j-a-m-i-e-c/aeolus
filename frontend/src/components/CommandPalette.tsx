// frontend/src/components/CommandPalette.tsx — Cmd+K quick search

import { useState, useImperativeHandle, useEffect, useId, useRef, useMemo, useCallback } from "react";
import { useDeviceStore } from "../store/device-store";
import { useManualPublish } from "../hooks/useManualPublish";
import { ReportAge } from "./ReportAge";
import { m as motion, AnimatePresence } from "framer-motion";
import { Search, Lightbulb, Thermometer, ToggleLeft, Wind, Send } from "lucide-react";

const TYPE_ICONS = { light: Lightbulb, sensor: Thermometer, switch: ToggleLeft, climate: Wind };

interface CommandPaletteProps {
  ref?: React.Ref<() => void>;
  onSelectDevice: (id: string) => void;
}

export function CommandPalette({ ref, onSelectDevice }: CommandPaletteProps) {
  const [open, setOpen] = useState(false);
  // Framer Motion keeps exiting controls mounted until their animation ends.
  const accepting = useRef(false);
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const listId = useId();
  const devices = useDeviceStore((s) => s.devices);

  const { publish, publishing, pending, edited, warning } = useManualPublish();
  const close = useCallback(() => {
    if (!accepting.current) return;
    accepting.current = false;
    edited();
    setOpen(false);
    setQuery("");
    if (document.activeElement === inputRef.current) opener.current?.focus();
    opener.current = null;
  }, [edited]);

  const show = useCallback(() => {
    if (accepting.current) return;
    edited();
    const active = document.activeElement;
    opener.current = active instanceof HTMLElement ? active : null;
    accepting.current = true;
    setOpen(true);
    setQuery("");
    setSelectedIdx(0);
  }, [edited]);
  useImperativeHandle(ref, () => show, [show]);

  // Cmd+K / Ctrl+K to toggle
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        if (accepting.current) return close();
        show();
      }
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [close, show]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const results = useMemo(() => {
    const items: { id: string; label: string; detail: string; type: "device" | "publish"; deviceType?: string }[] = [];

    // Device results
    for (const device of Object.values(devices)) {
      if (!query || device.name.toLowerCase().includes(query.toLowerCase()) || device.id.includes(query.toLowerCase())) {
        items.push({
          id: device.id,
          label: device.name,
          detail: `${device.type} · ${device.id}`,
          type: "device",
          deviceType: device.type,
        });
      }
    }

    // Publish action if query looks like a topic
    if (query.includes("/")) {
      items.push({
        id: "publish",
        label: `Publish to ${query}`,
        detail: "Send MQTT message",
        type: "publish",
      });
    }

    return items.slice(0, 10);
  }, [devices, query]);

  useEffect(() => { setSelectedIdx(0); }, [query]);

  const activeId = results[selectedIdx] ? `${listId}-${selectedIdx}` : undefined;
  useEffect(() => {
    // DOM focus stays on the input, so the browser won't scroll the option for us.
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeId]);

  const handleSelect = (item: typeof results[0]) => {
    if (!accepting.current) return;
    if (item.type === "device") {
      // Selection opens device details over the dashboard. Do not refocus a control behind it.
      opener.current = null;
      close();
      onSelectDevice(item.id);
      return;
    }
    if (pending()) return;
    const payload = prompt("Payload:");
    if (payload === null) close();
    else void publish(query, payload, close);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Tab") {
      // Return to the opener and let normal Tab/Shift+Tab traversal continue.
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (results.length) setSelectedIdx((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && results[selectedIdx]) {
      if (e.repeat || e.nativeEvent.isComposing) return;
      e.preventDefault();
      handleSelect(results[selectedIdx]);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-start justify-center pt-[20vh] bg-black/50 backdrop-blur-sm"
          onClick={close}
        >
          <motion.div
            initial={{ scale: 0.95, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.95, opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="bg-surface border border-[#2A3441] rounded-xl w-full max-w-md shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 px-4 py-3 border-b border-[#2A3441]">
              <Search size={16} className="text-[#6B7785]" />
              <input
                ref={inputRef}
                type="text"
                placeholder="Search devices or type a topic to publish..."
                value={query}
                aria-label="Search devices or publish to a topic"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={results.length > 0}
                aria-controls={results.length ? listId : undefined}
                aria-activedescendant={activeId}
                onChange={(e) => { edited(); setQuery(e.target.value); }}
                onKeyDown={handleKeyDown}
                className="flex-1 bg-transparent text-sm text-[#E6EDF3] placeholder-[#6B7785] outline-none"
              />
              <kbd className="text-[10px] text-[#6B7785] bg-elevated px-1.5 py-0.5 rounded border border-[#2A3441]">ESC</kbd>
            </div>
            {publishing && <p role="status" className="px-4 py-2 text-xs text-muted">Publishing…</p>}
            {warning && <p role="alert" className="px-4 py-2 text-sm text-amber-200">{warning}</p>}
            {results.length > 0 && (
              <div role="listbox" id={listId} aria-label="Search results" className="max-h-64 overflow-y-auto py-1">
                {results.map((item, i) => {
                  const Icon = item.type === "publish" ? Send : TYPE_ICONS[item.deviceType as keyof typeof TYPE_ICONS] || ToggleLeft;
                  const reportId = item.type === "device" ? `${listId}-report-${i}` : undefined;
                  return (
                    <button
                      type="button"
                      key={`${item.type}:${item.id}`}
                      id={`${listId}-${i}`}
                      role="option"
                      aria-selected={i === selectedIdx}
                      aria-label={`${item.label}, ${item.detail}`}
                      aria-describedby={reportId}
                      tabIndex={-1}
                      disabled={item.type === "publish" && publishing}
                      className={`w-full text-left disabled:opacity-50 flex items-center gap-3 px-4 py-2 cursor-pointer text-sm ${
                        i === selectedIdx ? "bg-primary/10 text-[#E6EDF3]" : "text-[#9AA6B2] hover:bg-elevated/50"
                      }`}
                      onClick={event => { if (event.detail <= 1) handleSelect(item); }}
                      onKeyDown={event => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}
                      onMouseDown={event => event.preventDefault()}
                      onMouseMove={() => setSelectedIdx(i)}
                    >
                      <Icon size={14} className={i === selectedIdx ? "text-primary" : "text-[#6B7785]"} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{item.label}</span>
                        <span className="block text-[10px] text-[#9AA6B2] font-mono truncate">{item.detail}</span>
                        {item.type === "device" && <ReportAge id={reportId} device={devices[item.id]} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {results.length === 0 && query && (
              <div role="status" className="px-4 py-6 text-center text-[#6B7785] text-xs">No results</div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
