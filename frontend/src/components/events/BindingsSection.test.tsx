import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchEventSubscriptions: vi.fn(), fetchEventProducers: vi.fn(), bindSubscription: vi.fn(), approveSubscription: vi.fn(), withdrawSubscription: vi.fn(),
  fetchDeploymentHistory: vi.fn(), fetchDeployment: vi.fn(), inspectEventContracts: vi.fn(),
}));
vi.mock("../../lib/auth-fetch", () => ({ authFetch: vi.fn(() => Promise.reject(new Error("no network in tests"))) }));
vi.mock("../../lib/env", () => ({ API_URL: "http://aeolus.local:3001", PUBLIC_DEMO: false }));
vi.mock("../../lib/clipboard", () => ({ copyTextToClipboard: vi.fn() }));
vi.mock("../../lib/event-subscriptions-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/event-subscriptions-api")>()),
  fetchEventSubscriptions: api.fetchEventSubscriptions, fetchEventProducers: api.fetchEventProducers,
  bindSubscription: api.bindSubscription, approveSubscription: api.approveSubscription, withdrawSubscription: api.withdrawSubscription,
}));
vi.mock("../../lib/deployment-api", () => ({ fetchDeploymentHistory: api.fetchDeploymentHistory, fetchDeployment: api.fetchDeployment }));
vi.mock("../../lib/event-contracts-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/event-contracts-api")>()),
  inspectEventContracts: api.inspectEventContracts,
}));

import { EventSubscriptionsRequestError, type SubscriptionView, type SubscriptionsResponse } from "../../lib/event-subscriptions-api";
import type { InspectedContracts } from "../../lib/event-contracts-api";
import { MACHINE_ACCESS_CHANGED } from "../../lib/machine-access";
import { useConfigurationInvalidationStore } from "../../store/configuration-invalidation-store";
import { BindingsSection, type BindingsSectionProps } from "./BindingsSection";

const D1 = "a1".repeat(32);
const D2 = "b2".repeat(32);
const D3 = "c3".repeat(32);
const row = (over: Partial<SubscriptionView>): SubscriptionView => ({
  id: `s-${over.alias}`, alias: "x", event: "e", version: 1, producerAutomationId: "p1", producerRef: "p1", producerName: "Header tank",
  status: "pending", reason: null, approvedDigest: null, approvedAt: null, approvedBy: null, revision: 1,
  delivery: { delivered: 0, dropped: {}, lastDeliveryAt: null, lastDrop: null }, ...over,
});
const APPROVED = row({
  alias: "sourceTank", event: "tank.low", status: "approved", approvedDigest: D1, approvedAt: Date.UTC(2026, 11, 20), approvedBy: "admin", revision: 7,
  delivery: { delivered: 12, dropped: { queue_full: 2, not_running: 0 }, lastDeliveryAt: Date.UTC(2026, 11, 21), lastDrop: { reason: "queue_full", at: Date.UTC(2026, 11, 21) } },
});
const STALE = row({ alias: "pump", event: "pump.on", version: 2, status: "stale", reason: "producer-contract-changed", revision: 3 });
const WITHDRAWN = row({ alias: "old", event: "pump.off", status: "withdrawn", reason: "admin", revision: 2 });
const UNDECLARED = row({ alias: "gone", event: "valve.shut", status: "pending", producerAutomationId: null, producerName: null, producerRef: "p9", revision: 4 });
function subs(over: Partial<SubscriptionsResponse> = {}): SubscriptionsResponse {
  return {
    automationId: "c1", contractsReadable: true,
    aliases: [
      { alias: "fresh", event: "valve.open", version: 1, subscription: null },
      { alias: "sourceTank", event: "tank.low", version: 1, subscription: APPROVED },
      { alias: "pump", event: "pump.on", version: 2, subscription: STALE },
      { alias: "old", event: "pump.off", version: 1, subscription: WITHDRAWN },
    ],
    undeclared: [UNDECLARED],
    ...over,
  };
}
const producer = (automationId: string, name: string, digest: string) => ({ automationId, name, event: "tank.low", version: 1, digest, schema: { type: "object", properties: { level: { type: "number" } } }, description: `${name} level` });
const publishes = (digest: string) => [{ name: "level", version: 1, description: null, digest, schema: { type: "number" } }];
const DRAFT: InspectedContracts = {
  strict: true,
  publishes: publishes(D2),
  subscribes: [
    { alias: "fresh", event: "valve.open", version: 1, description: null },
    { alias: "sourceTank", event: "tank.low", version: 1, description: null },
    { alias: "pump", event: "pump.on", version: 3, description: null },
    { alias: "old", event: "pump.off", version: 1, description: null },
    { alias: "extra", event: "door.open", version: 1, description: null },
  ],
};

function setup(over: Partial<BindingsSectionProps> = {}) {
  return render(<BindingsSection automationId="c1" unsavedChanges={false} draft={undefined} draftInvalid={false} {...over} />);
}
const rowNamed = (alias: string) => screen.getByRole("listitem", { name: `Binding ${alias}` });

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchEventSubscriptions.mockResolvedValue(subs());
  api.fetchDeploymentHistory.mockResolvedValue({ activeGeneration: 3 });
  api.fetchDeployment.mockResolvedValue({ content: { project: { files: [{ path: "contracts/events.json", content: "{}" }] } } });
  api.inspectEventContracts.mockResolvedValue({ ok: true, contracts: { strict: true, publishes: publishes(D1), subscribes: [] } });
  api.fetchEventProducers.mockResolvedValue({ producers: [producer("p1", "Header tank", D1), producer("p2", "Pump house", D2), producer("c1", "This one", D3)] });
  useConfigurationInvalidationStore.setState({ automationById: {}, automationSequence: 0, eventSubscriptionsByAutomation: {}, reconcileSequence: 0 });
});

describe("BindingsSection", () => {
  it("shows each declared alias with its state, approval and deliveries, and rows no longer declared", async () => {
    setup();
    await screen.findByRole("listitem", { name: "Binding sourceTank" });
    expect(within(rowNamed("fresh")).getByText("Not bound")).toBeInTheDocument();
    expect(within(rowNamed("fresh")).getByRole("button", { name: "Bind" })).toBeInTheDocument();
    const approved = within(rowNamed("sourceTank"));
    expect(approved.getByText("Approved")).toBeInTheDocument();
    expect(approved.getByText(/approved digest a1a1a1a1a1a1… by admin/)).toHaveAttribute("title", `Approved digest ${D1}`);
    expect(approved.getByText(/12 delivered/)).toHaveTextContent(/dropped 2 consumer queue full; last drop consumer queue full/);
    expect(approved.queryByRole("button", { name: "Review and approve" })).not.toBeInTheDocument();
    expect(within(rowNamed("pump")).getByText(/The producer's contract changed since it was approved/)).toBeInTheDocument();
    expect(within(rowNamed("pump")).getByRole("button", { name: "Review and approve" })).toBeInTheDocument();
    expect(within(rowNamed("old")).getByRole("button", { name: "Bind again" })).toBeInTheDocument();
    expect(within(rowNamed("old")).queryByRole("button", { name: "Withdraw" })).not.toBeInTheDocument();
    const gone = within(rowNamed("gone"));
    expect(gone.getByText("from p9 (deleted)")).toBeInTheDocument();
    expect(gone.queryByRole("button", { name: /Bind/ })).not.toBeInTheDocument();
    expect(gone.queryByRole("button", { name: "Review and approve" })).not.toBeInTheDocument();
    expect(gone.getByRole("button", { name: "Withdraw" })).toBeInTheDocument();
    expect(screen.queryByText(/differ from the active version/)).not.toBeInTheDocument();
  });

  it("says what saving the draft would change, against the active version", async () => {
    setup({ draft: DRAFT, draftInvalid: true, unsavedChanges: true });
    await waitFor(() => expect(screen.getByText(/pump changes from pump.on v2 to pump.on v3/)).toBeInTheDocument());
    expect(screen.getByText("This draft has unsaved changes. The bindings below are the active version's.")).toBeInTheDocument();
    expect(screen.getByText(/compared as of its last valid version/)).toBeInTheDocument();
    expect(screen.getByText(/extra \(door.open v1\) is new in the draft/)).toBeInTheDocument();
    expect(screen.getByText(/level changes contract .* Saving makes every approval of it stale/)).toBeInTheDocument();
  });

  it("reports unavailable published events even without known draft differences", async () => {
    api.fetchDeployment.mockRejectedValue(new Error("offline"));
    api.fetchEventSubscriptions.mockResolvedValue(subs({ aliases: [], undeclared: [] }));
    setup({ draft: null });
    expect(await screen.findByText(/published events could not be read/)).toBeInTheDocument();
    expect(screen.queryByText(/contracts differ/)).toBeNull();
  });

  it("says when the active version's publishes or contracts cannot be read", async () => {
    api.inspectEventContracts.mockResolvedValue({ ok: false, errors: [] });
    api.fetchEventSubscriptions.mockResolvedValue(subs({ contractsReadable: false, aliases: [], undeclared: [] }));
    setup({ draft: null, unsavedChanges: true });
    expect(await screen.findByText(/active version's event contracts cannot be read/)).toBeInTheDocument();
    expect(screen.getByText(/published events could not be read/)).toBeInTheDocument();
  });

  it("binds a new alias without a revision, never offering the automation as its own producer", async () => {
    api.bindSubscription.mockResolvedValue({ subscription: row({ alias: "fresh" }) });
    setup();
    fireEvent.click(within(await screen.findByRole("listitem", { name: "Binding fresh" })).getByRole("button", { name: "Bind" }));
    const dialog = await screen.findByRole("dialog", { name: "Bind fresh (valve.open v1)" });
    expect(api.fetchEventProducers).toHaveBeenCalledWith("valve.open", 1);
    expect(within(dialog).getByRole("radio", { name: /This one/ })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Choose a producer" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("radio", { name: /Pump house/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Bind to Pump house" }));
    await waitFor(() => expect(api.bindSubscription).toHaveBeenCalledWith("c1", "fresh", "p2", null));
    expect(await screen.findByText(/fresh is bound to Pump house and waits for approval/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.fetchEventSubscriptions).toHaveBeenCalledTimes(2);
  });

  it("asks before a rebind ends an approval, and sends the revision it read", async () => {
    api.bindSubscription.mockResolvedValue({ subscription: row({ alias: "sourceTank" }) });
    setup();
    fireEvent.click(within(await screen.findByRole("listitem", { name: "Binding sourceTank" })).getByRole("button", { name: "Rebind" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("bound now")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("radio", { name: /Pump house/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Bind to Pump house" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Rebind sourceTank?" });
    expect(confirm).toHaveTextContent(/ends that approval at once, and the ending is journaled/);
    expect(api.bindSubscription).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Rebind to Pump house" }));
    await waitFor(() => expect(api.bindSubscription).toHaveBeenCalledWith("c1", "sourceTank", "p2", 7));
  });

  it("approves only the reviewed digest, and shows a changed contract for another review", async () => {
    api.fetchEventProducers.mockResolvedValueOnce({ producers: [producer("p1", "Header tank", D1)] }).mockResolvedValueOnce({ producers: [producer("p1", "Header tank", D3)] });
    api.approveSubscription
      .mockRejectedValueOnce(new EventSubscriptionsRequestError(409, "changed", "contract-changed", { digest: D3 }))
      .mockResolvedValueOnce({ subscription: row({ alias: "pump", status: "approved" }) });
    setup();
    fireEvent.click(within(await screen.findByRole("listitem", { name: "Binding pump" })).getByRole("button", { name: "Review and approve" }));
    const dialog = await screen.findByRole("dialog", { name: "Approve the contract for pump" });
    expect(await within(dialog).findByTestId("review-digest")).toHaveTextContent(D1);
    expect(within(dialog).getByText(/"level"/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve this digest" }));
    await waitFor(() => expect(api.approveSubscription).toHaveBeenCalledWith("c1", "pump", 3, D1));
    // Refused: the new contract is shown, and nothing is approved without another review.
    expect(await screen.findByText(/The contract changed after it was reviewed \(digest a1a1a1a1a1a1… is now c3c3c3c3c3c3…\)/)).toBeInTheDocument();
    expect(screen.getByTestId("review-digest")).toHaveTextContent(D3);
    expect(api.approveSubscription).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Approve this digest" }));
    await waitFor(() => expect(api.approveSubscription).toHaveBeenLastCalledWith("c1", "pump", 3, D3));
    expect(await screen.findByText(/pump is approved for Header tank's contract c3c3c3c3c3c3…/)).toBeInTheDocument();
  });

  it("has nothing to approve when the producer stopped publishing, and reports a refused approval", async () => {
    api.fetchEventProducers.mockResolvedValueOnce({ producers: [] }).mockResolvedValueOnce({ producers: [producer("p1", "Header tank", D1)] });
    api.approveSubscription.mockRejectedValueOnce(new EventSubscriptionsRequestError(503, "suspended", "machine-access-suspended"));
    setup();
    fireEvent.click(within(await screen.findByRole("listitem", { name: "Binding pump" })).getByRole("button", { name: "Review and approve" }));
    expect(await screen.findByText(/does not publish pump.on v2, so there is nothing to approve/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve this digest" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(rowNamed("pump")).getByRole("button", { name: "Review and approve" }));
    fireEvent.click(await screen.findByRole("button", { name: "Approve this digest" }));
    expect(await screen.findByText(/refused while machine access is suspended/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("confirms a withdrawal, and a journal failure says nothing changed", async () => {
    api.withdrawSubscription.mockRejectedValueOnce(new EventSubscriptionsRequestError(503, "The access journal could not be written (EIO)", "durability"));
    setup();
    fireEvent.click(within(await screen.findByRole("listitem", { name: "Binding sourceTank" })).getByRole("button", { name: "Withdraw" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Withdraw sourceTank?" });
    expect(confirm).toHaveTextContent(/ends the approval of Header tank's contract at once/);
    fireEvent.click(within(confirm).getByRole("button", { name: "Withdraw" }));
    await waitFor(() => expect(api.withdrawSubscription).toHaveBeenCalledWith("c1", "sourceTank", 7));
    expect(await screen.findByText(/could not record this change, so nothing changed and any approval still stands/)).toBeInTheDocument();
    // A pending row's withdrawal says what it means too.
    fireEvent.click(within(rowNamed("gone")).getByRole("button", { name: "Withdraw" }));
    expect(await screen.findByRole("alertdialog", { name: "Withdraw gone?" })).toHaveTextContent(/stays unapproved until it is bound again/);
  });

  it("reports a change made elsewhere instead of overwriting it", async () => {
    api.bindSubscription.mockRejectedValueOnce(new EventSubscriptionsRequestError(409, "changed", "revision-changed"));
    setup();
    fireEvent.click(within(await screen.findByRole("listitem", { name: "Binding fresh" })).getByRole("button", { name: "Bind" }));
    fireEvent.click(await screen.findByRole("radio", { name: /Header tank/ }));
    fireEvent.click(screen.getByRole("button", { name: "Bind to Header tank" }));
    expect(await screen.findByText(/changed on the server since it was shown. It has been reloaded/)).toBeInTheDocument();
  });

  it.each([false, true])("closes a picker on version change even with unchanged revision (pending %s)", async (pending) => {
    const subscription = pending ? row({ alias: "fresh", event: "valve.open", version: 1 }) : null;
    const declaration = { alias: "fresh", event: "valve.open", version: 1, subscription };
    api.fetchEventSubscriptions.mockResolvedValue(subs({ aliases: [declaration] }));
    let finish!: () => void;
    api.fetchEventProducers.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ producers: [producer("old", "Old producer", D1)] });
    }));
    setup();
    const button = { name: pending ? "Rebind" : "Bind" };
    fireEvent.click(within(await screen.findByRole("listitem", { name: "Binding fresh" })).getByRole("button", button));
    await screen.findByRole("dialog");
    api.fetchEventSubscriptions.mockResolvedValue(subs({ aliases: [{ ...declaration, version: 2 }] }));
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    await screen.findByText(/fresh changed while it was open/);
    expect(screen.queryByRole("dialog")).toBeNull();
    const current = within(rowNamed("fresh"));
    expect(current.queryByRole("button", { name: "Review and approve" })).toBeNull();
    if (pending) expect(current.getByText(/Rebind to the current declaration/)).toBeInTheDocument();
    fireEvent.click(current.getByRole("button", button));
    await screen.findByRole("radio", { name: /Pump house/ });
    await act(async () => finish());
    expect(screen.queryByText(/Old producer/)).toBeNull();
    expect(screen.getByRole("radio", { name: /Pump house/ })).toBeInTheDocument();
    expect(api.bindSubscription).not.toHaveBeenCalled();
  });

  it("reloads on another browser's change and closes a dialog whose row moved on", async () => {
    setup();
    fireEvent.click(within(await screen.findByRole("listitem", { name: "Binding fresh" })).getByRole("button", { name: "Bind" }));
    await screen.findByRole("dialog");
    const moved = subs();
    moved.aliases[0] = { ...moved.aliases[0], subscription: row({ alias: "fresh", revision: 1 }) };
    api.fetchEventSubscriptions.mockResolvedValue(moved);
    act(() => useConfigurationInvalidationStore.getState().noteEventSubscription({ automationId: "c1", subscriptionId: "s-fresh", revision: 1 }));
    expect(await screen.findByText(/The subscription for fresh changed while it was open/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(rowNamed("fresh")).getByText("Pending")).toBeInTheDocument();
  });

  it("keeps a deployment refresh pending across a burst of subscription changes", async () => {
    setup();
    await screen.findByRole("listitem", { name: "Binding fresh" });
    const store = useConfigurationInvalidationStore.getState();
    act(() => store.noteAutomation({ id: "c1", revision: 5, deleted: false }));
    act(() => store.noteEventSubscription({ automationId: "c1", subscriptionId: "s-fresh", revision: 2 }));
    await waitFor(() => expect(api.fetchDeploymentHistory).toHaveBeenCalledTimes(2));
    expect(api.fetchEventSubscriptions).toHaveBeenCalledTimes(2);
  });

  it("ignores a late deployment failure after a successful reload", async () => {
    let fail!: (error: Error) => void;
    const slow = new Promise<never>((_, reject) => { fail = reject; });
    api.fetchDeploymentHistory.mockReturnValueOnce(slow);
    setup({ draft: null });
    await screen.findByRole("listitem", { name: "Binding fresh" });
    fireEvent.click(screen.getByRole("button", { name: "Reload bindings" }));
    await waitFor(() => expect(api.inspectEventContracts).toHaveBeenCalled());
    await act(async () => { fail(new Error("timeout")); });
    expect(screen.queryByText(/published events could not be read/)).toBeNull();
  });

  it("reloads when any automation changes, after a reconnect and after a machine-access recovery", async () => {
    setup();
    await screen.findByRole("listitem", { name: "Binding fresh" });
    const before = api.fetchEventSubscriptions.mock.calls.length;
    act(() => useConfigurationInvalidationStore.getState().noteAutomation({ id: "p1", revision: 9, deleted: false }));
    await waitFor(() => expect(api.fetchEventSubscriptions.mock.calls.length).toBe(before + 1));
    act(() => useConfigurationInvalidationStore.getState().noteAutomation({ id: "c1", revision: 5, deleted: false }));
    await waitFor(() => expect(api.fetchDeploymentHistory).toHaveBeenCalledTimes(2));
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    await waitFor(() => expect(api.fetchEventSubscriptions.mock.calls.length).toBe(before + 3));
    act(() => { window.dispatchEvent(new Event(MACHINE_ACCESS_CHANGED)); });
    await waitFor(() => expect(api.fetchEventSubscriptions.mock.calls.length).toBe(before + 4));
    expect(api.fetchDeploymentHistory).toHaveBeenCalledTimes(4);
  });

  it("explains a refused load, and loads again on request", async () => {
    api.fetchEventSubscriptions.mockRejectedValueOnce(new EventSubscriptionsRequestError(403, "Forbidden"));
    api.fetchDeploymentHistory.mockRejectedValue(new Error("offline"));
    api.fetchEventProducers.mockRejectedValue(new Error("offline"));
    setup();
    expect(await screen.findByText(/The bindings could not be loaded: Event subscriptions are not available in this session/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reload bindings" }));
    await screen.findByRole("listitem", { name: "Binding fresh" });
    fireEvent.click(within(rowNamed("fresh")).getByRole("button", { name: "Bind" }));
    expect(await screen.findByText("The producers could not be loaded: offline")).toBeInTheDocument();
  });
});
