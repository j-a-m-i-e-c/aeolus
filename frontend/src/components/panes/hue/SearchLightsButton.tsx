// frontend/src/components/panes/hue/SearchLightsButton.tsx — Zigbee light search UI

import { useState, useLayoutEffect, useRef } from "react";
import { Search, Loader2, CheckCircle2 } from "lucide-react";
import { authFetch } from "../../../lib/auth-fetch";

const API_URL = import.meta.env.VITE_API_URL || `http://${window.location.hostname}:3001`;

interface SearchState {
  active: boolean;
  startedAt: number | null;
  newLights: Array<{ id: string; name: string }>;
  error: string | null;
}

interface Props {
  connectorId: string;
}

export function SearchLightsButton({ connectorId }: Props) {
  // Timers, pending requests and displayed results all belong to one connector.
  return <ConnectorSearch key={connectorId} connectorId={connectorId} />;
}

function ConnectorSearch({ connectorId }: Props) {
  const [searching, setSearching] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [results, setResults] = useState<SearchState["newLights"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<AbortController | null>(null);

  useLayoutEffect(() => () => current.current?.abort(), []);

  const startSearch = async () => {
    if (current.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    current.current = controller;
    const url = `${API_URL}/api/connectors/${connectorId}`;
    let pollTimer: number | undefined;
    let countdownTimer: number | undefined;
    // Allow the server's 15s legacy bridge handshake budget plus transit time.
    let timeout = window.setTimeout(() => finish("Search start timed out. The bridge may still be scanning."), 20_000);
    signal.addEventListener("abort", () => {
      window.clearTimeout(timeout);
      window.clearInterval(pollTimer);
      window.clearInterval(countdownTimer);
      current.current = null;
    }, { once: true });

    function finish(message: string | null, lights: SearchState["newLights"] | null = null) {
      if (signal.aborted) return;
      controller.abort();
      setSearching(false);
      setError(message);
      setResults(lights);
    }

    setSearching(true);
    setResults(null);
    setError(null);
    setCountdown(40);

    try {
      const res = await authFetch(`${url}/search-lights`, { method: "POST", signal });
      if (signal.aborted) return;
      const start: SearchState = await res.json().catch(() => ({ error: "Search failed" }));
      if (signal.aborted) return;
      if (!res.ok || !start?.active) {
        finish(start?.error || (res.ok ? "Search failed" : `Search failed: ${res.status}`));
        return;
      }

      window.clearTimeout(timeout);
      timeout = window.setTimeout(() => finish("Search status timed out. The bridge may still be scanning."), 50_000);
      let seconds = 40;
      countdownTimer = window.setInterval(() => {
        setCountdown(--seconds);
        if (!seconds) window.clearInterval(countdownTimer);
      }, 1000);

      let polling = false;
      const poll = async () => {
        polling = true;
        try {
          const response = await authFetch(`${url}/search-lights/status`, { signal });
          if (signal.aborted || !response.ok) return;
          const status: SearchState = await response.json();
          if (signal.aborted || status.active !== false || !Array.isArray(status.newLights)) return;
          if (start.startedAt != null && status.startedAt !== start.startedAt) return;
          finish(status.error, status.newLights);
          if (!status.error) {
            // Refresh once for this completed scan. A refresh failure leaves its results visible.
            await authFetch(`${url}/retry`, { method: "POST" });
          }
        } catch {
          // A failed status read leaves the next tick and the deadline in charge.
        } finally {
          polling = false;
        }
      };
      pollTimer = window.setInterval(() => {
        if (!polling) void poll();
      }, 3000);
    } catch (err) {
      finish(err instanceof Error ? err.message : "Search failed");
    }
  };

  return (
    <div className="space-y-2">
      <button
        onClick={() => { void startSearch(); }}
        disabled={searching}
        className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium transition-all duration-200 ${
          searching
            ? "bg-[#6B7785]/20 text-[#6B7785] cursor-not-allowed"
            : "bg-[#3B82F6]/20 text-[#3B82F6] border border-[#3B82F6]/30 hover:bg-[#3B82F6]/30"
        }`}
      >
        {searching ? (
          <>
            <Loader2 size={12} className="animate-spin" />
            Searching... {countdown > 0 && `(${countdown}s)`}
          </>
        ) : (
          <>
            <Search size={12} />
            Search for new lights
          </>
        )}
      </button>

      {error && (
        <p role="alert" className="text-[10px] text-[#EF4444]">{error}</p>
      )}

      {results !== null && !searching && (
        <div className="text-[10px]">
          {results.length > 0 ? (
            <div className="flex items-start gap-1.5 text-[#22C55E]">
              <CheckCircle2 size={12} className="mt-0.5 shrink-0" />
              <div>
                <p className="font-medium">Found {results.length} new light{results.length !== 1 ? "s" : ""}:</p>
                <ul className="mt-0.5 space-y-0.5 text-[#E6EDF3]">
                  {results.map((l) => (
                    <li key={l.id}>{l.name}</li>
                  ))}
                </ul>
              </div>
            </div>
          ) : (
            <p className="text-[#6B7785]">No new lights found.</p>
          )}
        </div>
      )}
    </div>
  );
}
