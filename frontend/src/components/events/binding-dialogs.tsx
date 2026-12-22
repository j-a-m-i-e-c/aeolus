// frontend/src/components/events/binding-dialogs.tsx — choosing a producer for an alias, and
// reviewing the producer's contract before approving it (F3-E3 S2).
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import type { EventProducer } from "../../lib/event-subscriptions-api";
import { Button, CodeBlock, Notice, Overlay } from "../endpoints/ui";

/** A modal frame: focus moves into it, Escape closes it unless busy. */
function Dialog({ title, busy, onClose, children, footer }: { title: string; busy: boolean; onClose: () => void; children: ReactNode; footer: ReactNode }) {
  const titleId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => { boxRef.current?.focus(); }, []);
  return <Overlay>{(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onKeyDown={(event) => { if (event.key === "Escape" && !busy) onClose(); }}>
      <div ref={boxRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-xl border border-[#2A3441] bg-[#10161F] shadow-xl outline-none">
        <h3 id={titleId} className="border-b border-[#202A36] px-5 py-4 text-sm font-semibold text-[#E6EDF3]">{title}</h3>
        <div className="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4 text-[11px] leading-relaxed text-[#B9C4CF]">{children}</div>
        <div className="flex justify-end gap-2 border-t border-[#202A36] px-5 py-3">{footer}</div>
      </div>
    </div>
  )}</Overlay>;
}

export interface ProducerPickerProps {
  alias: string;
  event: string;
  version: number;
  /** The automation being bound, which cannot be its own producer. */
  automationId: string;
  /** The producer bound now, if any. */
  currentProducerId: string | null;
  producers: EventProducer[] | null;
  loadError: string | null;
  busy: boolean;
  onBind: (producer: EventProducer) => void;
  onClose: () => void;
}

export function ProducerPicker({ alias, event, version, automationId, currentProducerId, producers, loadError, busy, onBind, onClose }: ProducerPickerProps) {
  const [chosen, setChosen] = useState<string | null>(null);
  const choice = producers?.find((p) => p.automationId === chosen) ?? null;
  const groupName = useId();
  return (
    <Dialog
      title={`Bind ${alias} (${event} v${version})`}
      busy={busy}
      onClose={onClose}
      footer={<>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button tone="primary" disabled={busy || !choice} onClick={() => choice && onBind(choice)}>{busy ? "Working…" : choice ? `Bind to ${choice.name}` : "Choose a producer"}</Button>
      </>}
    >
      <div>Automations whose active version publishes {event} v{version}. Binding names the producer only: nothing is delivered until an admin reviews and approves its contract.</div>
      {loadError && <Notice tone="error">The producers could not be loaded: {loadError}</Notice>}
      {!producers && !loadError && <div className="flex items-center gap-2 text-[#7E8A98]"><Loader2 size={12} className="animate-spin" /> Loading producers…</div>}
      {producers && producers.length === 0 && <Notice tone="warn">No automation's active version publishes {event} v{version}. Save a producer that declares it first.</Notice>}
      {producers && producers.length > 0 && (
        <ul className="space-y-1.5" role="radiogroup" aria-label="Producer">
          {producers.map((p) => {
            const self = p.automationId === automationId;
            return (
              <li key={p.automationId}>
                <label className={`flex items-start gap-2 rounded-md border px-3 py-2 ${self ? "cursor-not-allowed border-[#202A36] opacity-50" : chosen === p.automationId ? "cursor-pointer border-[#5CE1E6]/50 bg-[#5CE1E6]/5" : "cursor-pointer border-[#202A36] hover:bg-[#171E28]"}`}>
                  <input type="radio" name={groupName} className="mt-0.5" disabled={self || busy} checked={chosen === p.automationId} onChange={() => setChosen(p.automationId)} />
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold text-[#E6EDF3]">{p.name}</span>
                    <span className="ml-2 font-mono text-[9px] text-[#6B7785]">{p.automationId}</span>
                    {p.automationId === currentProducerId && <span className="ml-2 text-[9px] text-[#9AD9E5]">bound now</span>}
                    {self && <span className="ml-2 text-[9px] text-[#7E8A98]">this automation: it cannot subscribe to its own events</span>}
                    <span className="block font-mono text-[9px] text-[#6B7785]">digest {p.digest.slice(0, 12)}…</span>
                    {p.description && <span className="block text-[10px] text-[#9AA6B2]">{p.description}</span>}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}

export interface ContractReviewProps {
  alias: string;
  event: string;
  version: number;
  producerName: string | null;
  /** The bound producer's current contract, or null when it no longer publishes this event. */
  producer: EventProducer | null;
  loading: boolean;
  loadError: string | null;
  /** Set when an approval was refused because the contract changed: the digest that was reviewed before. */
  changedFrom: string | null;
  busy: boolean;
  onApprove: (digest: string) => void;
  onClose: () => void;
}

/** The producer's schema and full digest, and an approval of exactly that digest. */
export function ContractReview({ alias, event, version, producerName, producer, loading, loadError, changedFrom, busy, onApprove, onClose }: ContractReviewProps) {
  return (
    <Dialog
      title={`Approve the contract for ${alias}`}
      busy={busy}
      onClose={onClose}
      footer={<>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button tone="primary" disabled={busy || loading || !producer} onClick={() => producer && onApprove(producer.digest)}>{busy ? "Working…" : "Approve this digest"}</Button>
      </>}
    >
      <div>
        {producerName ?? "The bound producer"} publishes {event} v{version}. Approving binds this exact contract: deliveries start only while the producer's active contract has this digest, and any change to its name, version or schema makes the subscription stale until it is approved again.
      </div>
      {changedFrom && producer && (
        <Notice tone="warn">
          The contract changed after it was reviewed (digest {changedFrom.slice(0, 12)}… is now {producer.digest.slice(0, 12)}…). Nothing was approved. Review the schema below before approving again.
        </Notice>
      )}
      {loadError && <Notice tone="error">The producer's contract could not be loaded: {loadError}</Notice>}
      {loading && <div className="flex items-center gap-2 text-[#7E8A98]"><Loader2 size={12} className="animate-spin" /> Loading the contract…</div>}
      {!loading && !loadError && !producer && (
        <Notice tone="error">The bound producer's active version does not publish {event} v{version}, so there is nothing to approve. Rebind the alias, or save the producer with this event first.</Notice>
      )}
      {producer && !loading && (
        <>
          {producer.description && <div className="text-[#9AA6B2]">{producer.description}</div>}
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-[0.12em] text-[#6B7785]">Payload schema</div>
            <CodeBlock code={JSON.stringify(producer.schema, null, 2)} copyLabel="Copy the schema" />
          </div>
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-[0.12em] text-[#6B7785]">Contract digest (approved exactly)</div>
            <div className="break-all rounded-md border border-[#202A36] bg-[#0B0F14] px-3 py-2 font-mono text-[10px] text-[#E6EDF3]" data-testid="review-digest">{producer.digest}</div>
          </div>
        </>
      )}
    </Dialog>
  );
}
