// frontend/src/components/ActivityFeed.tsx — Recent execution feed for free-form automations

import { CheckCircle, XCircle, Clock } from "lucide-react";
import type { ExecutionEntry } from "./panes/custom/types";

interface ActivityFeedProps {
  entries: ExecutionEntry[] | null;
  error: boolean;
}

export function ActivityFeed({ entries, error }: ActivityFeedProps) {
  if (!entries) {
    return (
      <div className="flex items-center justify-center py-6 text-[#6B7785] text-xs">
        <Clock size={14} className="animate-pulse mr-2" />
        Loading activity…
      </div>
    );
  }

  if (error) {
    return (
      <div role="alert" className="text-center py-6 text-[#6B7785] text-xs">
        Unable to load activity
      </div>
    );
  }

  if (entries.length === 0) {
    return (
      <div className="text-center py-6 text-[#6B7785] text-xs">
        No activity yet
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {entries.map((entry) => {
        const allSuccess = entry.success !== false && entry.actions.every((a) => a.success);
        const time = new Date(entry.timestamp).toLocaleTimeString();
        const date = new Date(entry.timestamp).toLocaleDateString();

        return (
          <div
            key={entry.id}
            className="flex items-start gap-2 px-3 py-2 rounded-lg bg-[#0B0F14] border border-[#2A3441]"
          >
            {/* Success/failure indicator */}
            <div className="mt-0.5 shrink-0">
              <span className="sr-only">{allSuccess ? "Succeeded" : "Failed"}</span>
              {allSuccess ? (
                <CheckCircle size={14} className="text-[#22C55E]" />
              ) : (
                <XCircle size={14} className="text-[#EF4444]" />
              )}
            </div>

            <div className="flex-1 min-w-0">
              {/* Timestamp */}
              <div className="text-[10px] text-[#6B7785]">
                {date} {time}
              </div>

              {entry.success === false && entry.failureReason && (
                <div className="mt-1 text-[10px] text-[#EF4444] break-words">{entry.failureReason}</div>
              )}

              {/* Actions */}
              <div className="mt-1 space-y-0.5">
                {entry.actions.map((action, i) => (
                  <div key={i} className="text-xs text-[#E6EDF3] truncate">
                    <span className="text-[#9AA6B2]">{action.type}</span>
                    {" → "}
                    <span className="font-mono text-[#5CE1E6]">{action.target}</span>
                    {!action.success && action.error && (
                      <span className="text-[#EF4444] ml-1 text-[10px]">({action.error})</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
