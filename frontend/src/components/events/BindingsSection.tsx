// frontend/src/components/events/BindingsSection.tsx — the admin bindings of the Events view
// (F3-E3 S2): each alias the active deployment declares, its subscription's state and
// deliveries, and binding, approving and withdrawing through the existing admin API.
//
// The server decides everything and enforces the state machine; this view sends the
// revision it last read with every change, so a change made elsewhere meanwhile is refused
// and reloaded, never overwritten. It reloads when another browser changes a subscription,
// when any automation changes (a producer's save can end approvals), after a reconnect and
// after a machine-access recovery. Admins only, never in the public demo: the host offers it
// only then, and the server refuses it to anyone else.
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import {
  approveSubscription, bindSubscription, describeDrop, describeSubscription, describeSubscriptionRefusal,
  EventSubscriptionsRequestError, fetchEventProducers, fetchEventSubscriptions, withdrawSubscription,
  type EventProducer, type SubscriptionView, type SubscriptionsResponse,
} from "../../lib/event-subscriptions-api";
import { EVENT_CONTRACTS_PATH, inspectEventContracts, type InspectedContracts } from "../../lib/event-contracts-api";
import { fetchDeployment, fetchDeploymentHistory } from "../../lib/deployment-api";
import { MACHINE_ACCESS_CHANGED } from "../../lib/machine-access";
import { useConfigurationInvalidationStore } from "../../store/configuration-invalidation-store";
import { formatWhen } from "../endpoints/endpoint-format";
import { Button, ConfirmDialog, Notice, Pill, Section, type ConfirmRequest } from "../endpoints/ui";
import { describeAliasChange, describePublishChange, diffContracts } from "./binding-diff";
import { ContractReview, ProducerPicker } from "./binding-dialogs";

export interface BindingsProps {
  /** The saved automation the bindings belong to. */
  automationId: string;
  /** The draft differs from the saved project. */
  unsavedChanges: boolean;
}

export interface BindingsSectionProps extends BindingsProps {
  /** The draft's contracts: null when the draft has no contracts file, undefined while unknown. */
  draft: InspectedContracts | null | undefined;
  /** The draft has errors, so `draft` is its last valid version. */
  draftInvalid: boolean;
}

type Tone = "ok" | "warn" | "error";
type Picker = { alias: string; event: string; version: number; revision: number | null; current: SubscriptionView | null; producers: EventProducer[] | null; error: string | null };
type Review = { alias: string; event: string; version: number; revision: number; producerId: string; producerName: string | null; producer: EventProducer | null; loading: boolean; error: string | null; changedFrom: string | null };

const REFRESH_DELAY_MS = 250;

/** The active deployment's published events, or null when they cannot be read. */
async function loadActivePublishes(automationId: string): Promise<InspectedContracts["publishes"] | null> {
  const history = await fetchDeploymentHistory(automationId);
  if (history.activeGeneration === null) return [];
  const active = await fetchDeployment(automationId, history.activeGeneration);
  const file = active.content.project.files.find((f) => f.path === EVENT_CONTRACTS_PATH);
  if (!file) return [];
  const checked = await inspectEventContracts(file.content);
  return checked.ok ? checked.contracts.publishes : null;
}

const rowOf = (data: SubscriptionsResponse | null, alias: string) =>
  data?.aliases.find((a) => a.alias === alias)?.subscription ?? data?.undeclared.find((s) => s.alias === alias) ?? null;

export function BindingsSection({ automationId, unsavedChanges, draft, draftInvalid }: BindingsSectionProps) {
  const [data, setData] = useState<SubscriptionsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activePublishes, setActivePublishes] = useState<InspectedContracts["publishes"] | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: Tone; text: string } | null>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  // An alias can change event or version without a subscription revision change.
  const openOn = useRef<{ alias: string; revision: number | null; declaration?: { event: string; version: number } } | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await fetchEventSubscriptions(automationId);
      if (request !== latest.current) return;
      setData(next);
      setLoadError(null);
      const open = openOn.current;
      if (open) {
        const now = rowOf(next, open.alias);
        const active = next.aliases.find((a) => a.alias === open.alias);
        const changed = open.declaration && (active?.event !== open.declaration.event || active.version !== open.declaration.version);
        if (changed || (now?.revision ?? null) !== open.revision) {
          openOn.current = null;
          setPicker(null);
          setReview(null);
          setConfirm(null);
          setNotice({ tone: "warn", text: `The subscription for ${open.alias} changed while it was open. It has been reloaded: review it again.` });
        }
      }
    } catch (error) {
      if (request !== latest.current) return;
      setLoadError(describeSubscriptionRefusal(error));
    }
  }, [automationId]);

  const latestPublishes = useRef(0);
  const loadPublishes = useCallback(async () => {
    const request = ++latestPublishes.current;
    const publishes = await loadActivePublishes(automationId).catch(() => null);
    if (request === latestPublishes.current) setActivePublishes(publishes);
  }, [automationId]);

  useEffect(() => {
    setData(null);
    setActivePublishes(undefined);
    void load();
    void loadPublishes();
  }, [load, loadPublishes]);

  // Invalidations: this automation's subscriptions, any automation (a producer's save can end
  // approvals), and a reconnect. Bursts are folded into one reload.
  const subscriptionsChanged = useConfigurationInvalidationStore((s) => s.eventSubscriptionsByAutomation[automationId]?.sequence ?? 0);
  const anyAutomationChanged = useConfigurationInvalidationStore((s) => s.automationSequence);
  const thisAutomationChanged = useConfigurationInvalidationStore((s) => s.automationById[automationId]?.sequence ?? 0);
  const reconnected = useConfigurationInvalidationStore((s) => s.reconcileSequence);
  const seen = useRef({ subscriptionsChanged, anyAutomationChanged, thisAutomationChanged, reconnected });
  useEffect(() => {
    const before = seen.current;
    const reloadList = before.subscriptionsChanged !== subscriptionsChanged || before.anyAutomationChanged !== anyAutomationChanged || before.reconnected !== reconnected;
    const reloadActive = before.thisAutomationChanged !== thisAutomationChanged || before.reconnected !== reconnected;
    if (!reloadList && !reloadActive) return undefined;
    const timer = setTimeout(() => {
      // Only consume invalidations when the timer runs. A later list change can
      // cancel this timer while a deployment refresh is still due.
      seen.current = { subscriptionsChanged, anyAutomationChanged, thisAutomationChanged, reconnected };
      if (reloadList) void load();
      if (reloadActive) void loadPublishes();
    }, REFRESH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [subscriptionsChanged, anyAutomationChanged, thisAutomationChanged, reconnected, load, loadPublishes]);

  useEffect(() => {
    const onChange = () => { void load(); void loadPublishes(); };
    window.addEventListener(MACHINE_ACCESS_CHANGED, onChange);
    return () => window.removeEventListener(MACHINE_ACCESS_CHANGED, onChange);
  }, [load, loadPublishes]);

  const closeDialogs = () => {
    openOn.current = null;
    setPicker(null);
    setReview(null);
    setConfirm(null);
  };

  /** Run one change, report it, and reload what it may have changed. */
  const run = useCallback(async (action: () => Promise<string>) => {
    setBusy(true);
    setNotice(null);
    try {
      setNotice({ tone: "ok", text: await action() });
      closeDialogs();
    } catch (error) {
      const stale = error instanceof EventSubscriptionsRequestError && error.reason === "revision-changed";
      setNotice({ tone: stale ? "warn" : "error", text: describeSubscriptionRefusal(error) });
      closeDialogs();
    } finally {
      setBusy(false);
      await load();
    }
  }, [load]);

  const openPicker = (alias: string, event: string, version: number, current: SubscriptionView | null) => {
    setNotice(null);
    openOn.current = { alias, revision: current?.revision ?? null, declaration: { event, version } };
    const next: Picker = { alias, event, version, revision: current?.revision ?? null, current, producers: null, error: null };
    setPicker(next);
    fetchEventProducers(event, version).then(
      (result) => setPicker((p) => (p === next ? { ...p, producers: result.producers } : p)),
      (error: unknown) => setPicker((p) => (p === next ? { ...p, error: describeSubscriptionRefusal(error) } : p)),
    );
  };

  const bind = (p: Picker, producer: EventProducer) => {
    const doBind = () => run(async () => {
      await bindSubscription(automationId, p.alias, producer.automationId, p.revision);
      return `${p.alias} is bound to ${producer.name} and waits for approval. Nothing is delivered until its contract is approved.`;
    });
    if (p.current?.status === "approved") {
      // A rebind ends the approval in force, through the journal, before it changes the producer.
      setPicker(null);
      setConfirm({
        title: `Rebind ${p.alias}?`,
        body: <>
          <p>{p.alias} is approved for {p.current.producerName ?? p.current.producerAutomationId ?? "its producer"}. Rebinding it to {producer.name} ends that approval at once, and the ending is journaled.</p>
          <p>Nothing is delivered for {p.alias} until an admin reviews and approves {producer.name}'s contract.</p>
        </>,
        confirmLabel: `Rebind to ${producer.name}`,
        destructive: true,
        action: doBind,
      });
      return;
    }
    void doBind();
  };

  const openReview = (alias: string, s: SubscriptionView, changedFrom: string | null = null) => {
    if (!s.producerAutomationId) return;
    const producerId = s.producerAutomationId;
    openOn.current = { alias, revision: s.revision, declaration: { event: s.event, version: s.version } };
    const next: Review = { alias, event: s.event, version: s.version, revision: s.revision, producerId, producerName: s.producerName, producer: null, loading: true, error: null, changedFrom };
    setReview(next);
    fetchEventProducers(s.event, s.version).then(
      (result) => setReview((r) => (r === next ? { ...r, loading: false, producer: result.producers.find((p) => p.automationId === producerId) ?? null } : r)),
      (error: unknown) => setReview((r) => (r === next ? { ...r, loading: false, error: describeSubscriptionRefusal(error) } : r)),
    );
  };

  const approve = async (r: Review, digest: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await approveSubscription(automationId, r.alias, r.revision, digest);
      closeDialogs();
      setNotice({ tone: "ok", text: `${r.alias} is approved for ${r.producerName ?? r.producerId}'s contract ${digest.slice(0, 12)}…. Deliveries start with its next ${r.event} event.` });
    } catch (error) {
      if (error instanceof EventSubscriptionsRequestError && error.reason === "contract-changed") {
        // Show the new contract for another review; never approve it without one.
        const s = rowOf(data, r.alias);
        if (s) openReview(r.alias, s, digest);
      } else {
        closeDialogs();
        const stale = error instanceof EventSubscriptionsRequestError && error.reason === "revision-changed";
        setNotice({ tone: stale ? "warn" : "error", text: describeSubscriptionRefusal(error) });
      }
    } finally {
      setBusy(false);
      await load();
    }
  };

  const withdraw = (alias: string, s: SubscriptionView) => {
    setNotice(null);
    openOn.current = { alias, revision: s.revision };
    setConfirm({
      title: `Withdraw ${alias}?`,
      body: s.status === "approved"
        ? <>
          <p>This ends the approval of {s.producerName ?? s.producerAutomationId ?? "the producer"}'s contract at once. Nothing more is delivered for {alias}, and the ending is journaled.</p>
          <p>To receive events again, bind it and approve a contract again.</p>
        </>
        : <p>Nothing is delivered for {alias} now. Withdrawing records that it stays unapproved until it is bound again.</p>,
      confirmLabel: "Withdraw",
      destructive: true,
      action: () => run(async () => {
        await withdrawSubscription(automationId, alias, s.revision);
        return `${alias} is withdrawn. Nothing is delivered for it.`;
      }),
    });
  };

  const diff = data && draft !== undefined && activePublishes !== undefined
    ? diffContracts(data.aliases.map((a) => ({ alias: a.alias, event: a.event, version: a.version, status: a.subscription?.status ?? null })), activePublishes, draft)
    : null;
  const changes = diff ? [...diff.aliases.map(describeAliasChange), ...(diff.publishes ?? []).map(describePublishChange)] : [];

  return (
    <Section
      title="Bindings (admin)"
      hint="Which producer each alias receives from, and whether its contract is approved. Bindings act on the saved, active version of this automation, never on unsaved edits."
      actions={<Button onClick={() => { void load(); void loadPublishes(); }} disabled={busy} aria-label="Reload bindings"><RefreshCw size={11} /> Reload</Button>}
    >
      <div className="space-y-3">
        {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
        {(unsavedChanges || changes.length > 0) && (
          <Notice tone="warn">
            <div className="font-semibold">{unsavedChanges ? "This draft has unsaved changes." : "The draft's contracts differ from the active version."} The bindings below are the active version's.</div>
            {draftInvalid && <div>The draft has errors, so it is compared as of its last valid version.</div>}
            {changes.length > 0 && <ul className="mt-1 list-disc space-y-0.5 pl-4">{changes.map((text) => <li key={text}>{text}</li>)}</ul>}
          </Notice>
        )}
        {activePublishes === null && <Notice tone="warn">The active version's published events could not be read, so their changes are not shown.</Notice>}
        {loadError && <Notice tone="error">{data ? "Could not reload the bindings: " : "The bindings could not be loaded: "}{loadError}</Notice>}
        {!data && !loadError && <div className="flex items-center gap-2 text-[10px] text-[#7E8A98]"><Loader2 size={12} className="animate-spin" /> Loading bindings…</div>}
        {data && !data.contractsReadable && <Notice tone="error">The active version's event contracts cannot be read, so its aliases cannot be shown.</Notice>}
        {data && data.contractsReadable && data.aliases.length === 0 && <div className="text-[10px] text-[#7E8A98]">The active version declares no subscriptions.</div>}
        {data && data.aliases.length > 0 && (
          <ul className="space-y-2">
            {data.aliases.map((a) => (
              <BindingRow
                key={a.alias}
                alias={a.alias}
                event={a.event}
                version={a.version}
                subscription={a.subscription}
                busy={busy}
                onBind={() => openPicker(a.alias, a.event, a.version, a.subscription)}
                onReview={a.subscription ? () => { setNotice(null); openReview(a.alias, a.subscription!); } : undefined}
                onWithdraw={a.subscription ? () => withdraw(a.alias, a.subscription!) : undefined}
              />
            ))}
          </ul>
        )}
        {data && data.undeclared.length > 0 && (
          <div className="space-y-2">
            <div className="text-[10px] text-[#9AA6B2]">No longer declared by the active version (kept with their history):</div>
            <ul className="space-y-2">
              {data.undeclared.map((s) => (
                <BindingRow key={s.id} alias={s.alias} event={s.event} version={s.version} subscription={s} busy={busy} undeclared onWithdraw={() => withdraw(s.alias, s)} />
              ))}
            </ul>
          </div>
        )}
      </div>
      {picker && (
        <ProducerPicker
          alias={picker.alias}
          event={picker.event}
          version={picker.version}
          automationId={automationId}
          currentProducerId={picker.current?.producerAutomationId ?? null}
          producers={picker.producers}
          loadError={picker.error}
          busy={busy}
          onBind={(producer) => bind(picker, producer)}
          onClose={closeDialogs}
        />
      )}
      {review && (
        <ContractReview
          alias={review.alias}
          event={review.event}
          version={review.version}
          producerName={review.producerName}
          producer={review.producer}
          loading={review.loading}
          loadError={review.error}
          changedFrom={review.changedFrom}
          busy={busy}
          onApprove={(digest) => void approve(review, digest)}
          onClose={closeDialogs}
        />
      )}
      {confirm && <ConfirmDialog request={confirm} busy={busy} onConfirm={() => void confirm.action()} onCancel={closeDialogs} />}
    </Section>
  );
}

function BindingRow({ alias, event, version, subscription: s, busy, undeclared = false, onBind, onReview, onWithdraw }: {
  alias: string;
  event: string;
  version: number;
  subscription: SubscriptionView | null;
  busy: boolean;
  undeclared?: boolean;
  onBind?: () => void;
  onReview?: () => void;
  onWithdraw?: () => void;
}) {
  const state = describeSubscription(s);
  const drops = s ? Object.entries(s.delivery.dropped).filter(([, n]) => n > 0) : [];
  const mismatch = !undeclared && s && (s.event !== event || s.version !== version);
  const canApprove = !mismatch && !undeclared && s !== null && s.producerAutomationId !== null && (s.status === "pending" || s.status === "stale" || s.status === "unavailable");
  return (
    <li className="rounded-md border border-[#202A36] bg-[#0B0F14] p-3" aria-label={`Binding ${alias}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[11px] font-semibold text-[#E6EDF3]">{alias}</span>
        <span className="font-mono text-[10px] text-[#9AA6B2]">{event} v{version}</span>
        <Pill tone={state.tone}>{state.label}</Pill>
        {s && <span className="ml-auto text-[10px] text-[#9AA6B2]">from {s.producerName ?? (s.producerAutomationId ? s.producerAutomationId : `${s.producerRef} (deleted)`)}</span>}
      </div>
      <div className="mt-1 text-[10px] text-[#7E8A98]">{mismatch && s.status !== "withdrawn"
        ? `This binding is for ${s.event} v${s.version}. Rebind to the current declaration before approving.`
        : state.detail}</div>
      {s?.status === "approved" && s.approvedDigest && (
        <div className="mt-1 font-mono text-[9px] text-[#6B7785]" title={`Approved digest ${s.approvedDigest}`}>
          approved digest {s.approvedDigest.slice(0, 12)}… by {s.approvedBy ?? "?"}, {formatWhen(s.approvedAt)}
        </div>
      )}
      {s && (
        <div className="mt-1 text-[9px] text-[#6B7785]">
          Since the backend started: {s.delivery.delivered} delivered; last delivery {formatWhen(s.delivery.lastDeliveryAt)}
          {drops.length > 0 && <>; dropped {drops.map(([reason, n]) => `${n} ${describeDrop(reason)}`).join(", ")}</>}
          {s.delivery.lastDrop && <>; last drop {describeDrop(s.delivery.lastDrop.reason)}, {formatWhen(s.delivery.lastDrop.at)}</>}
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {!undeclared && onBind && (
          <Button onClick={onBind} disabled={busy}>{!s ? "Bind" : s.status === "withdrawn" ? "Bind again" : "Rebind"}</Button>
        )}
        {canApprove && onReview && <Button tone="primary" onClick={onReview} disabled={busy}>Review and approve</Button>}
        {s && s.status !== "withdrawn" && onWithdraw && <Button tone="danger" onClick={onWithdraw} disabled={busy}>Withdraw</Button>}
      </div>
    </li>
  );
}
