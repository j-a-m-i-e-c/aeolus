// frontend/src/components/panes/TriggerButtonPane.tsx — Configurable trigger button pane

import { useEffect, useId, useState } from "react";
import { Zap, Check } from "lucide-react";
import type { PaneConfig } from "../../types/dashboard";
import { authFetch } from "../../lib/auth-fetch";
import { useAuthStore } from "../../store/auth-store";

const API_URL = import.meta.env.VITE_API_URL || `http://${window.location.hostname}:3001`;

interface Props {
  config: PaneConfig;
}

// Dot segments are normalised by the URL parser even when percent encoded.
// Reject unrepresentable names before a click can reach a different route.
function triggerUrl(name: string): string | undefined {
  if (!name.trim() || name === "." || name === "..") return;
  try {
    return `${API_URL}/api/automations/trigger/${encodeURIComponent(name)}`;
  } catch {
    return; // A lone UTF-16 surrogate cannot be sent as a URL segment.
  }
}

export function TriggerButtonPane({ config }: Props) {
  const { triggerName = "my-trigger" } = config;
  const url = typeof triggerName === "string" ? triggerUrl(triggerName) : undefined;
  if (!url || typeof triggerName !== "string") {
    return <p role="alert" className="p-4 text-sm text-amber-300">Invalid trigger name. Check the button configuration.</p>;
  }
  return <TriggerButton key={triggerName} triggerName={triggerName} url={url} config={config} />;
}

function TriggerButton({ triggerName, url, config }: Props & { triggerName: string; url: string }) {
  // Named triggers are global, even when this tab grants interaction.
  const isAdmin = useAuthStore((s) => s.user?.role === "admin");
  const explanationId = useId();
  const label = (config.label as string) || triggerName;
  const color = (config.color as string) || "primary";
  const payload = config.payload as Record<string, unknown> | undefined;

  const [status, setStatus] = useState<"idle" | "pending" | "cooldown">("idle");
  const [failed, setFailed] = useState(false);
  const [lastFired, setLastFired] = useState<number | null>(null);

  useEffect(() => {
    if (status !== "cooldown") return;
    const timer = setTimeout(() => setStatus("idle"), 600);
    return () => clearTimeout(timer);
  }, [status]);

  const handleFire = async () => {
    setStatus("pending");
    setFailed(false);
    try {
      const response = await authFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload ?? {}),
      });
      const result = response.ok ? await response.json() : null;
      if (result?.success === true && result.trigger === triggerName) setLastFired(Date.now());
      else setFailed(true);
    } catch {
      setFailed(true);
    }
    setStatus("cooldown");
  };

  const colorClasses = color === "accent"
    ? "bg-accent/20 text-accent border-accent/30 hover:bg-accent/30"
    : color === "red"
    ? "bg-[#EF4444]/20 text-[#EF4444] border-[#EF4444]/30 hover:bg-[#EF4444]/30"
    : color === "green"
    ? "bg-[#22C55E]/20 text-[#22C55E] border-[#22C55E]/30 hover:bg-[#22C55E]/30"
    : "bg-primary/20 text-primary border-primary/30 hover:bg-primary/30";

  return (
    <div className="h-full flex flex-col items-center justify-center gap-3 p-4">
      <button
        onClick={() => { void handleFire(); }}
        disabled={!isAdmin || status !== "idle"}
        aria-describedby={isAdmin ? undefined : explanationId}
        aria-busy={status === "pending"}
        className={`flex items-center gap-3 px-8 py-4 text-lg font-semibold rounded-xl border transition-all duration-200 ${colorClasses} disabled:opacity-60`}
      >
        {status === "cooldown" && !failed ? (
          <Check size={22} className="animate-pulse" />
        ) : (
          <Zap size={22} />
        )}
        {label}
      </button>

      {!isAdmin && (
        <p id={explanationId} className="text-center text-xs text-[#9AA6B2]">
          Only administrators can fire this trigger.
        </p>
      )}

      <div className="text-[10px] text-[#6B7785] font-mono">
        service/trigger/{triggerName}
      </div>

      {failed && (
        <p role="alert" className="text-xs text-[#F59E0B]">
          Could not confirm the trigger. Check automation history before trying again.
        </p>
      )}

      {lastFired && (
        <div className="text-[10px] text-[#9AA6B2]">
          Last fired {new Date(lastFired).toLocaleTimeString()}
        </div>
      )}
    </div>
  );
}
