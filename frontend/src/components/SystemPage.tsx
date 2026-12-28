// frontend/src/components/SystemPage.tsx — Read-only host system diagnostics

import { useState, useEffect, useCallback, useRef } from "react";
import { Cpu, HardDrive, MemoryStick, Thermometer, Wifi, Server, RefreshCw, ScrollText, ChevronDown, Activity, Zap, Info } from "lucide-react";
import { useDeviceStore } from "../store/device-store";
import { authFetch } from "../lib/auth-fetch";
import { useAuthStore } from "../store/auth-store";
import { PUBLIC_DEMO } from "../lib/env";
import { HealthUnavailable } from "./SystemHealth";
import { HistoryRetentionCard } from "./system/HistoryRetentionCard";

const API_URL = import.meta.env.VITE_API_URL || `http://${window.location.hostname}:3001`;

interface SystemInfo {
  hostname: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  cpuModel: string;
  cpuCores: number;
  cpuTemp: number | null;
  loadAvg: { "1m": number; "5m": number; "15m": number };
  memory: { total: number; used: number; free: number; usagePercent: number };
  disk: { total: number; used: number; free: number; usagePercent: number } | null;
  network: { name: string; address: string }[];
  uptime: number;
}

interface BuildVersionInfo {
  version: string;
  commit: string;
  buildDate: string;
  latestVersion?: string | null;
  updateAvailable?: boolean | null;
  checkedAt?: string;
  error?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function UsageBar({ percent, color = "#3BA4FF" }: { percent: number; color?: string }) {
  return (
    <div className="w-full h-2 bg-background rounded-full overflow-hidden">
      <div className="h-full rounded-full transition-all duration-500" style={{ width: `${percent}%`, backgroundColor: color }} />
    </div>
  );
}

interface SystemPageProps {
  embedded?: boolean;
  showSections?: string[];
  onOpenMqtt?: () => void;
}

export function SystemPage({ embedded = false, showSections, onOpenMqtt }: SystemPageProps) {
  const visible = (name: string) => !embedded || !showSections?.length || showSections.includes(name);
  // Host diagnostics and application logs are admin-only on the backend; a
  // normal non-admin sees the health summary and version only, without failed
  // requests. Public-demo sessions are the exception: they get a read-only,
  // server-side-masked view of diagnostics + logs (see demo-scrub.ts), so they
  // load the same data an admin does.
  const isAdmin = useAuthStore((s) => s.user?.role === "admin");
  const canViewDiagnostics = isAdmin || PUBLIC_DEMO;
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState<BuildVersionInfo | null>(null);
  const [checkingVersion, setCheckingVersion] = useState(false);

  const health = useDeviceStore((s) => s.health);
  const unavailable = useDeviceStore((s) => s.healthUnavailable);

  // A refresh may outlast the interval. Only a newer *completed* request
  // supersedes its result, otherwise a slow host never displays anything.
  const latestRequest = useRef(0);
  const lastApplied = useRef(0);
  const fetchInfo = useCallback(async () => {
    const request = ++latestRequest.current;
    // Normal non-admins are not permitted to read host diagnostics; skip the
    // request so their dashboard shows health + version without an error.
    // Public-demo sessions are permitted (masked), so they proceed.
    if (!canViewDiagnostics) {
      lastApplied.current = request;
      setInfo(null);
      setError(null);
      setLoading(false);
      return;
    }
    try {
      const res = await authFetch(`${API_URL}/api/system`);
      const reading = res.ok ? await res.json() : null;
      if (request <= lastApplied.current) return;
      lastApplied.current = request;
      if (res.ok) {
        setInfo(reading);
        setError(null);
      } else {
        setError("Failed to load system information");
      }
    } catch {
      if (request <= lastApplied.current) return;
      lastApplied.current = request;
      setError("Failed to load system information");
    }
    setLoading(false);
  }, [canViewDiagnostics]);

  const fetchVersion = useCallback(async () => {
    try {
      const res = await authFetch(`${API_URL}/api/system/version`);
      if (res.ok) {
        setVersion(await res.json());
      }
    } catch {}
  }, []);

  const checkForUpdate = useCallback(async () => {
    if (!isAdmin || checkingVersion) return;
    setCheckingVersion(true);
    try {
      const res = await authFetch(`${API_URL}/api/system/version/check`, { method: "POST" });
      const body = await res.json();
      setVersion(body);
    } catch {
      setVersion((current) => current ? { ...current, error: "Release check failed" } : current);
    } finally {
      setCheckingVersion(false);
    }
  }, [checkingVersion, isAdmin]);

  useEffect(() => {
    void fetchInfo();
    void fetchVersion();
    const interval = setInterval(() => void fetchInfo(), 30000);
    return () => clearInterval(interval);
  }, [fetchInfo, fetchVersion]);

  const formatHealthUptime = (seconds: number) => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  };

  if (loading) {
    return <div className="text-center py-12 text-[#6B7785]">Loading system info...</div>;
  }

  if (error && !info) {
    return (
      <div className="text-center py-12">
        <div className="text-[#EF4444] text-lg font-semibold mb-2">System Information Unavailable</div>
        <div className="text-[#6B7785] text-sm">{error}</div>
        <button
          onClick={() => void fetchInfo()}
          className="mt-4 px-4 py-2 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors"
        >
          Retry
        </button>
      </div>
    );
  }

  // Only admins load host diagnostics; a non-admin proceeds with info === null
  // and sees the health + version summary below.
  if (canViewDiagnostics && !info) {
    return <div className="text-center py-12 text-[#6B7785]">Loading system info...</div>;
  }

  const tempColor = info?.cpuTemp && info.cpuTemp > 70 ? "#EF4444" : info?.cpuTemp && info.cpuTemp > 55 ? "#F59E0B" : "#22C55E";
  const memColor = info && info.memory.usagePercent > 85 ? "#EF4444" : info && info.memory.usagePercent > 60 ? "#F59E0B" : "#3BA4FF";
  const diskColor = info?.disk && info.disk.usagePercent > 85 ? "#EF4444" : "#3BA4FF";

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-[#E6EDF3]">System</h1>
        {version && (
          <div className="flex items-center gap-2 text-xs text-[#6B7785]">
            <Info size={12} />
            <span className="font-mono">
              {version.commit !== "unknown" ? version.commit : "dev"}
            </span>
            {version.buildDate !== "unknown" && (
              <span className="hidden sm:inline" title={`Commit date: ${new Date(version.buildDate).toLocaleString()}`}>
                · {new Date(version.buildDate).toLocaleDateString()}
              </span>
            )}
            {version.updateAvailable === true && (
              <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#F59E0B]/15 text-[#F59E0B] border border-[#F59E0B]/30">
                Release {version.latestVersion} available
              </span>
            )}
            {isAdmin && !embedded && (
              <button
                type="button"
                onClick={() => void checkForUpdate()}
                disabled={checkingVersion}
                className="ml-1 text-[10px] font-semibold text-primary hover:underline disabled:opacity-50"
              >
                {checkingVersion ? "Checking..." : "Check releases"}
              </button>
            )}
          </div>
        )}
      </div>

      {!embedded && onOpenMqtt && (
        <button type="button" onClick={onOpenMqtt} className="rounded-lg border border-border px-3 py-2 text-sm text-primary hover:bg-elevated">
          MQTT tools
        </button>
      )}

      {/* Health summary — device count, rule count, uptime, MQTT status */}
      {unavailable && <HealthUnavailable health={health} />}
      {health && (
        <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="flex items-center gap-2">
              <Cpu size={18} className="text-primary" />
              <div>
                <div className="text-lg font-semibold text-[#E6EDF3]">{health.deviceCount}</div>
                <div className="text-[10px] text-[#6B7785] uppercase">Devices</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Zap size={18} className="text-accent" />
              <div>
                <div className="text-lg font-semibold text-[#E6EDF3]">{health.ruleCount}</div>
                <div className="text-[10px] text-[#6B7785] uppercase">Automations</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Activity size={18} className={unavailable ? "text-amber-200" : "text-[#22C55E]"} />
              <div>
                <div className="text-lg font-semibold text-[#E6EDF3]">{formatHealthUptime(health.uptime)}</div>
                <div className="text-[10px] text-[#6B7785] uppercase">Uptime</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Wifi size={18} className={unavailable ? "text-amber-200" : health.mqtt === "connected" ? "text-[#22C55E]" : "text-[#EF4444]"} />
              <div>
                <div className="text-lg font-semibold text-[#E6EDF3] capitalize">{unavailable ? "Unknown" : health.mqtt}</div>
                <div className="text-[10px] text-[#6B7785] uppercase">MQTT</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Host diagnostics (admin only) */}
      {canViewDiagnostics && info && (
      <>
      {error && (
        <p role="status" className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-4 py-2 text-sm text-amber-300">
          Host readings may be stale. The last refresh failed.
        </p>
      )}
      {visible("host") && (
      <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
        <div className="flex items-center gap-2 mb-3">
          <Server size={14} className="text-primary" />
          <span className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">Host</span>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 text-sm">
          <div>
            <div className="text-[10px] text-[#6B7785] uppercase">Hostname</div>
            <div className="text-[#E6EDF3] font-mono">{info.hostname}</div>
          </div>
          <div>
            <div className="text-[10px] text-[#6B7785] uppercase">Platform</div>
            <div className="text-[#E6EDF3] font-mono">{info.platform} / {info.arch}</div>
          </div>
          <div>
            <div className="text-[10px] text-[#6B7785] uppercase">Node.js</div>
            <div className="text-[#E6EDF3] font-mono">{info.nodeVersion}</div>
          </div>
          <div>
            <div className="text-[10px] text-[#6B7785] uppercase">Uptime</div>
            <div className="text-[#E6EDF3] font-mono">{formatUptime(info.uptime)}</div>
          </div>
        </div>
      </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {visible("cpu") && (
        <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Cpu size={14} className="text-primary" />
              <span className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">CPU</span>
            </div>
            <span className="text-[10px] text-[#6B7785] font-mono">{info.cpuCores} cores</span>
          </div>
          <div className="text-xs text-[#E6EDF3] font-mono mb-4">{info.cpuModel}</div>
          <div className="space-y-3">
            {([
              { label: "1m", value: info.loadAvg["1m"] },
              { label: "5m", value: info.loadAvg["5m"] },
              { label: "15m", value: info.loadAvg["15m"] },
            ] as const).map(({ label, value }) => {
              const percent = Math.min((value / info.cpuCores) * 100, 100);
              const color = percent > 85 ? "#EF4444" : percent > 60 ? "#F59E0B" : "#3BA4FF";
              return (
                <div key={label}>
                  <div className="flex items-center justify-between text-xs mb-1">
                    <span className="text-[#6B7785]">{label} load</span>
                    <span className="font-mono font-semibold" style={{ color }}>{Math.round(percent)}%</span>
                  </div>
                  <UsageBar percent={percent} color={color} />
                </div>
              );
            })}
          </div>
        </div>
        )}

        {visible("temperature") && (
        <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
          <div className="flex items-center gap-2 mb-3">
            <Thermometer size={14} style={{ color: tempColor }} />
            <span className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">Temperature</span>
          </div>
          {info.cpuTemp !== null ? (
            <div className="text-center">
              <div className="text-4xl font-bold" style={{ color: tempColor }}>{info.cpuTemp}°C</div>
              <div className="text-xs text-[#6B7785] mt-1">
                {info.cpuTemp < 50 ? "Cool" : info.cpuTemp < 65 ? "Normal" : info.cpuTemp < 75 ? "Warm" : "Hot"}
              </div>
            </div>
          ) : (
            <div className="text-center text-[#6B7785] text-sm py-4">Not available</div>
          )}
        </div>
        )}

        {visible("memory") && (
        <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
          <div className="flex items-center gap-2 mb-3">
            <MemoryStick size={14} className="text-primary" />
            <span className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">Memory</span>
          </div>
          <div className="flex items-center justify-between text-xs mb-2">
            <span className="text-[#6B7785]">{formatBytes(info.memory.used)} / {formatBytes(info.memory.total)}</span>
            <span style={{ color: memColor }} className="font-semibold">{info.memory.usagePercent}%</span>
          </div>
          <UsageBar percent={info.memory.usagePercent} color={memColor} />
        </div>
        )}

        {visible("disk") && (
        <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
          <div className="flex items-center gap-2 mb-3">
            <HardDrive size={14} className="text-primary" />
            <span className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">Disk</span>
          </div>
          {info.disk ? (
            <>
              <div className="flex items-center justify-between text-xs mb-2">
                <span className="text-[#6B7785]">{formatBytes(info.disk.used)} / {formatBytes(info.disk.total)}</span>
                <span style={{ color: diskColor }} className="font-semibold">{info.disk.usagePercent}%</span>
              </div>
              <UsageBar percent={info.disk.usagePercent} color={diskColor} />
            </>
          ) : (
            <div className="text-center text-[#6B7785] text-sm py-2">Not available</div>
          )}
        </div>
        )}
      </div>

      {visible("network") && (
      <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
        <div className="flex items-center gap-2 mb-3">
          <Wifi size={14} className="text-primary" />
          <span className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">Network</span>
        </div>
        <div className="space-y-1">
          {info.network.map((iface) => (
            <div key={iface.name + iface.address} className="flex items-center justify-between text-xs">
              <span className="text-[#6B7785]">{iface.name}</span>
              <span className="text-[#E6EDF3] font-mono">{iface.address}</span>
            </div>
          ))}
        </div>
      </div>
      )}

      </>
      )}

      {/* History retention (admin; read-only in the public demo) */}
      {!embedded && canViewDiagnostics && <HistoryRetentionCard />}

      {/* Application Logs (admin + masked public-demo) */}
      {!embedded && canViewDiagnostics && <LogViewer />}
    </div>
  );
}


// ---------------------------------------------------------------------------
// Log Viewer
// ---------------------------------------------------------------------------

interface LogEntry {
  levelLabel: string;
  msg: string;
  time: string;
  [key: string]: unknown;
}

function isLogEntry(entry: unknown): entry is LogEntry {
  if (!entry || typeof entry !== "object") return false;
  const { time, levelLabel, msg } = entry as Partial<LogEntry>;
  return typeof time === "string" && typeof levelLabel === "string" && typeof msg === "string";
}

const LEVEL_COLORS: Record<string, string> = {
  trace: "text-[#6B7785]",
  debug: "text-[#6B7785]",
  info: "text-[#3BA4FF]",
  warn: "text-[#F59E0B]",
  error: "text-[#EF4444]",
  fatal: "text-[#EF4444]",
};

const LEVEL_BG: Record<string, string> = {
  warn: "bg-[#F59E0B]/5",
  error: "bg-[#EF4444]/5",
  fatal: "bg-[#EF4444]/10",
};

function LogViewer() {
  const [logs, setLogs] = useState<LogEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState<string>("all");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [expanded, setExpanded] = useState(true);

  // As with host diagnostics, allow a slow read to finish until a newer one
  // has actually settled. Changing filters invalidates every outstanding read.
  const reads = useRef({ issued: 0, applied: 0 });
  const fetchLogs = useCallback(async () => {
    const request = ++reads.current.issued;
    let entries: unknown;
    try {
      const url = filter === "all"
        ? `${API_URL}/api/system/logs?count=100`
        : `${API_URL}/api/system/logs?count=100&level=${filter}`;
      const res = await authFetch(url);
      if (res.ok) entries = await res.json();
    } catch {
      // Network and decoding errors use the same warning as a failed HTTP read.
    }
    if (request <= reads.current.applied) return;
    reads.current.applied = request;
    if (Array.isArray(entries) && entries.every(isLogEntry)) {
      setLogs(entries);
      setFailed(false);
    } else {
      setFailed(true);
    }
  }, [filter]);

  useEffect(() => {
    if (!expanded) return;
    const requests = reads.current;
    void fetchLogs();
    const interval = autoRefresh ? setInterval(() => void fetchLogs(), 10000) : undefined;
    return () => {
      clearInterval(interval);
      requests.applied = requests.issued;
    };
  }, [fetchLogs, autoRefresh, expanded]);

  const formatTime = (iso: string) => {
    try {
      return new Date(iso).toLocaleTimeString();
    } catch {
      return iso;
    }
  };

  // Extract extra context fields (not level/msg/time/levelLabel)
  const getContext = (entry: LogEntry): string => {
    const skip = new Set(["level", "levelLabel", "msg", "time", "v"]);
    const ctx: string[] = [];
    for (const [k, v] of Object.entries(entry)) {
      if (!skip.has(k) && v !== undefined) {
        ctx.push(`${k}=${typeof v === "object" ? JSON.stringify(v) : v}`);
      }
    }
    return ctx.join(" ");
  };

  return (
    <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
      <div
        className="flex items-center justify-between cursor-pointer"
        onClick={() => setExpanded(!expanded)}
      >
        <div className="flex items-center gap-2">
          <ScrollText size={14} className="text-primary" />
          <span className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">Application Logs</span>
          <ChevronDown size={14} className={`text-[#6B7785] transition-transform ${expanded ? "rotate-180" : ""}`} />
        </div>
        {expanded && (
          <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            <select
              value={filter}
              aria-label="Log level"
              onChange={(e) => {
                setFilter(e.target.value);
                setLogs(null);
                setFailed(false);
              }}
              className="text-[10px] bg-background border border-[#2A3441] rounded px-2 py-1 text-[#E6EDF3] focus:outline-none focus:border-primary"
            >
              <option value="all">All levels</option>
              <option value="error">Error</option>
              <option value="warn">Warn</option>
              <option value="info">Info</option>
              <option value="debug">Debug</option>
            </select>
            <label className="flex items-center gap-1 text-[10px] text-[#6B7785] cursor-pointer">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="accent-primary"
              />
              Auto
            </label>
            <button onClick={() => void fetchLogs()} className="text-[#6B7785] hover:text-primary transition-colors" title="Refresh">
              <RefreshCw size={12} />
            </button>
          </div>
        )}
      </div>

      {expanded && failed && (
        <p role="alert" className="mt-3 text-xs text-[#F59E0B]">
          {logs?.length ? "Could not refresh logs. Displayed logs may be stale." : "Could not load logs. Try Refresh."}
        </p>
      )}
      {expanded && (!failed || !!logs?.length) && (
        <div className="max-h-80 overflow-auto rounded-lg bg-background border border-[#2A3441] mt-3">
        {!logs?.length ? (
          <div className="text-center py-6 text-[#6B7785] text-xs">{logs ? "No logs" : "Loading logs..."}</div>
        ) : (
          <div className="divide-y divide-[#2A3441]/50">
            {logs.map((entry, i) => {
              const ctx = getContext(entry);
              return (
                <div
                  key={`${entry.time}-${i}`}
                  className={`px-3 py-1.5 text-[11px] font-mono flex gap-3 ${LEVEL_BG[entry.levelLabel] || ""}`}
                >
                  <span className="text-[#6B7785] shrink-0 w-16">{formatTime(entry.time)}</span>
                  <span className={`shrink-0 w-10 uppercase font-semibold ${LEVEL_COLORS[entry.levelLabel] || "text-[#6B7785]"}`}>
                    {entry.levelLabel}
                  </span>
                  <span className="text-[#E6EDF3] flex-1 break-all">
                    {entry.msg}
                    {ctx && <span className="text-[#6B7785] ml-2">{ctx}</span>}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      )}
    </div>
  );
}
