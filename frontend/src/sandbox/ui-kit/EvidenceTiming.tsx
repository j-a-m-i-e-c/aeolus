import type { CommandProof } from "./command-proof";
import { tokens } from "./primitives";

export function EvidenceTiming({ timing, expanded }: { timing: CommandProof["timing"]; expanded: boolean }) {
  if (!Array.isArray(timing?.lines) || !timing.lines.every(line => typeof line === "string")) return null;
  const early = timing.early === true;
  if (!early && !expanded) return null;
  return (
    <div style={{ marginTop: 4, fontSize: 10.5, color: tokens.color.textSecondary, lineHeight: 1.5 }}>
      {early && (
        <div style={{ color: tokens.color.warning }}>Evidence arrived while Aeolus was awaiting the dispatch result.</div>
      )}
      {expanded && (
        <>
          {timing.lines.map((line, index) => <div key={index}>{line}</div>)}
          <div style={{ color: tokens.color.textMuted }}>Exact send time unknown.</div>
        </>
      )}
    </div>
  );
}
