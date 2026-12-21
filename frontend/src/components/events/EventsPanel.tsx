// frontend/src/components/events/EventsPanel.tsx — the Events view of the Automation Project
// editor (F3-E3): what the project's contracts/events.json declares, checked as it is written.
//
// The draft is checked by the server's own parser (POST /api/event-contracts/inspect), so the
// errors and digests shown are exactly what a save and an approval will see. Checks run
// after typing pauses, at most one at a time; a newer draft cancels an older request. Nothing
// is stored. Binding and approving subscriptions is an admin action on the saved version.
import { useEffect, useRef, useState } from "react";
import { FilePlus2, FileCode2, Loader2, Radio } from "lucide-react";
import {
  CONTRACTS_EXAMPLE, EVENT_CONTRACTS_PATH, EventContractsRequestError, inspectEventContracts,
  type ContractError, type InspectResult, type InspectedContracts,
} from "../../lib/event-contracts-api";
import { Button, CodeBlock, Notice, Pill, Section } from "../endpoints/ui";
import { schemaFields, shortDigest, typeLabel } from "./contract-format";

export interface EventsPanelProps {
  /** The draft text of contracts/events.json, or null when the project has none. */
  source: string | null;
  readOnly: boolean;
  /** Adds contracts/events.json with a template that changes no behaviour. */
  onCreate: () => void;
  /** Opens contracts/events.json in the code view at a position (line 1-based, column 0-based). */
  onShow: (line: number, column: number) => void;
  /** For tests; defaults to the server check. */
  inspect?: (source: string, signal: AbortSignal) => Promise<InspectResult>;
  /** Milliseconds of quiet before a check. The first check runs at once. */
  debounceMs?: number;
}

type Check =
  | { state: "checking" }
  | { state: "ok"; contracts: InspectedContracts }
  | { state: "invalid"; errors: ContractError[] }
  | { state: "unavailable"; message: string };

export function EventsPanel({ source, readOnly, onCreate, onShow, inspect = inspectEventContracts, debounceMs = 400 }: EventsPanelProps) {
  const [check, setCheck] = useState<Check>({ state: "checking" });
  // The last good result stays visible while a newer draft is being checked or is invalid.
  const [lastGood, setLastGood] = useState<InspectedContracts | null>(null);
  const inspectRef = useRef(inspect);
  inspectRef.current = inspect;
  const checkedOnce = useRef(false);

  useEffect(() => {
    if (source === null) return undefined;
    const controller = new AbortController();
    setCheck({ state: "checking" });
    const delay = checkedOnce.current ? debounceMs : 0;
    checkedOnce.current = true;
    const timer = setTimeout(() => {
      inspectRef.current(source, controller.signal).then((result) => {
        if (controller.signal.aborted) return;
        if (result.ok) {
          setCheck({ state: "ok", contracts: result.contracts });
          setLastGood(result.contracts);
        } else {
          setCheck({ state: "invalid", errors: result.errors });
        }
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message = error instanceof EventContractsRequestError && error.status === 403
          ? "Contract checks are not available in this session (for example, the public demo). The file is still checked when the project is saved."
          : error instanceof Error ? error.message : "The contracts could not be checked";
        setCheck({ state: "unavailable", message });
      });
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [source, debounceMs]);

  if (source === null) {
    return (
      <div className="h-full overflow-auto">
        <Section title="Declared events" hint={<>This project declares no events. Declaring them in <code>{EVENT_CONTRACTS_PATH}</code> lets other automations subscribe with verified provenance: each payload is checked against its schema, and an admin approves each subscription.</>}>
          <div className="space-y-3">
            {!readOnly && (
              <Button tone="primary" onClick={onCreate}><FilePlus2 size={11} /> Create {EVENT_CONTRACTS_PATH}</Button>
            )}
            <div className="text-[10px] text-[#7E8A98]">
              The new file publishes nothing and subscribes to nothing, so saving it changes no behaviour. Add events to <code>publishes</code> like this:
            </div>
            <CodeBlock code={CONTRACTS_EXAMPLE} copyLabel="Copy the example event" />
          </div>
        </Section>
      </div>
    );
  }

  const shown = check.state === "ok" ? check.contracts : lastGood;
  return (
    <div className="h-full overflow-auto" aria-busy={check.state === "checking"}>
      <Section
        title="Declared events"
        hint={<>From <code>{EVENT_CONTRACTS_PATH}</code> as you edit it, checked by the same rules a save uses.</>}
        actions={<>
          <CheckState check={check} />
          <Button onClick={() => onShow(1, 0)} title={`Open ${EVENT_CONTRACTS_PATH} in the code editor`}><FileCode2 size={11} /> Open file</Button>
        </>}
      >
        {check.state === "invalid" && (
          <div className="space-y-2">
            <Notice tone="error">
              <div className="font-semibold">The file has {check.errors.length === 1 ? "an error" : `${check.errors.length} errors`}. The project cannot be saved until it is fixed.</div>
            </Notice>
            <ul className="space-y-1">
              {check.errors.map((error, index) => (
                <li key={`${error.line}:${error.column}:${index}`} className="flex items-start gap-2 text-[10px]">
                  <span className="shrink-0 font-mono text-[#FCA5A5]">{error.line}:{error.column}</span>
                  <span className="min-w-0 flex-1 text-[#E6EDF3]">{error.message}</span>
                  <Button onClick={() => onShow(error.line, error.column)} aria-label={`Show line ${error.line} in ${EVENT_CONTRACTS_PATH}`}>Show</Button>
                </li>
              ))}
            </ul>
            {lastGood && <div className="text-[10px] text-[#7E8A98]">Below: the last version of the file without errors.</div>}
          </div>
        )}
        {check.state === "unavailable" && <Notice tone="warn">{check.message}</Notice>}
        {shown && <ModeLine contracts={shown} />}
      </Section>
      {shown && <Publishes contracts={shown} />}
      {shown && <Subscribes contracts={shown} />}
    </div>
  );
}

function CheckState({ check }: { check: Check }) {
  if (check.state === "checking") return <span className="flex items-center gap-1 text-[10px] text-[#7E8A98]"><Loader2 size={11} className="animate-spin" /> Checking…</span>;
  if (check.state === "ok") return <Pill tone="ok">Valid</Pill>;
  if (check.state === "invalid") return <Pill tone="error">Errors</Pill>;
  return <Pill tone="off">Not checked</Pill>;
}

function ModeLine({ contracts }: { contracts: InspectedContracts }) {
  return (
    <div className="mt-2 text-[10px] text-[#9AA6B2]">
      {contracts.strict
        ? <><Pill tone="warn">Strict</Pill> <span className="ml-1">Only the events declared here may be emitted; any other <code>events.emit</code> is refused.</span></>
        : <><Pill tone="off">Not strict</Pill> <span className="ml-1">Undeclared names may still be emitted as legacy events, without verified provenance.</span></>}
    </div>
  );
}

function Publishes({ contracts }: { contracts: InspectedContracts }) {
  return (
    <Section title={`Publishes (${contracts.publishes.length})`} hint="Events this project may emit with events.emit(name, payload). The host checks each payload against its schema before anyone receives it.">
      {contracts.publishes.length === 0 ? (
        <div className="space-y-2">
          <div className="text-[10px] text-[#7E8A98]">Nothing is published. To publish an event, add it to <code>publishes</code> like this:</div>
          <CodeBlock code={CONTRACTS_EXAMPLE} copyLabel="Copy the example event" />
        </div>
      ) : (
        <ul className="space-y-3">
          {contracts.publishes.map((event) => {
            const fields = schemaFields(event.schema);
            return (
              <li key={event.name} className="rounded-md border border-[#202A36] bg-[#0B0F14] p-3">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-mono text-[11px] font-semibold text-[#E6EDF3]">{event.name}</span>
                  <span className="text-[10px] text-[#7E8A98]">version {event.version}</span>
                  <span className="ml-auto font-mono text-[9px] text-[#6B7785]" title={`Contract digest ${event.digest}: an admin approves this exact value`}>
                    digest {shortDigest(event.digest)}…
                  </span>
                </div>
                {event.description && <div className="mt-1 text-[10px] text-[#9AA6B2]">{event.description}</div>}
                <div className="mt-2 text-[10px] text-[#9AA6B2]">
                  Payload: <span className="font-mono text-[#B9C4CF]">{typeLabel(event.schema)}</span>
                </div>
                {fields.length > 0 && (
                  <table className="mt-1 w-full text-left text-[10px]">
                    <thead className="text-[#6B7785]"><tr><th className="py-0.5 pr-2 font-medium">Field</th><th className="py-0.5 pr-2 font-medium">Type</th><th className="py-0.5 font-medium">Description</th></tr></thead>
                    <tbody>
                      {fields.map((field) => (
                        <tr key={field.name} className="text-[#B9C4CF]">
                          <td className="py-0.5 pr-2 font-mono">{field.name}{field.required ? "" : "?"}</td>
                          <td className="py-0.5 pr-2 font-mono text-[#9AA6B2]">{field.type}</td>
                          <td className="py-0.5 text-[#7E8A98]">{field.description ?? ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <div className="mt-2 text-[9px] text-[#6B7785]">Changing the name, version or schema changes the digest, and existing approvals then stop delivering until an admin approves again. Descriptions do not.</div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function Subscribes({ contracts }: { contracts: InspectedContracts }) {
  return (
    <Section title={`Subscribes (${contracts.subscribes.length})`} hint={<>Events this project wants to receive, each under an alias. With the <code>events</code> trigger, a delivery arrives as <code>context.event</code> with its alias.</>}>
      {contracts.subscribes.length === 0 ? (
        <div className="text-[10px] text-[#7E8A98]">Nothing is subscribed to.</div>
      ) : (
        <>
          <table className="w-full text-left text-[10px]">
            <thead className="text-[#6B7785]"><tr><th className="py-0.5 pr-2 font-medium">Alias</th><th className="py-0.5 pr-2 font-medium">Event</th><th className="py-0.5 font-medium">Description</th></tr></thead>
            <tbody>
              {contracts.subscribes.map((s) => (
                <tr key={s.alias} className="text-[#B9C4CF]">
                  <td className="py-0.5 pr-2 font-mono">{s.alias}</td>
                  <td className="py-0.5 pr-2 font-mono text-[#9AA6B2]">{s.event} v{s.version}</td>
                  <td className="py-0.5 text-[#7E8A98]">{s.description ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-3"><Notice tone="info"><Radio size={11} className="mr-1 inline" />A declaration names no producer. After the project is saved, an admin binds each alias to a producer and approves its contract; nothing is delivered before that.</Notice></div>
        </>
      )}
    </Section>
  );
}
