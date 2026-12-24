// frontend/src/components/packages/ActivationDialog.test.tsx — the activation screen
// shows the server's trust notice and readiness, needs a deliberate confirmation,
// enables exactly the reviewed revision, and recovers from the server's refusals.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { StrictMode } from "react";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  fetchActivation: vi.fn(),
  saveRoleBindings: vi.fn(),
  enableReviewed: vi.fn(),
}));
const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));
vi.mock("../../lib/package-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/package-api")>()), ...api }));
vi.mock("../../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));
vi.mock("../../lib/env", () => ({ API_URL: "http://test.local:3001", PUBLIC_DEMO: false }));

import { ActivationDialog, CONFIRMATION_LABEL, PROVENANCE_NOTE } from "./ActivationDialog";
import { BINDINGS_SELECT_HARDWARE } from "./BindingPicker";
import { PackageRequestError, type ActivationReview } from "../../lib/package-api";

const TRUST = "Imported projects contain executable automation code. (exact server text)";
const DIGEST = "ab".repeat(32);
const PUMPS = [{ id: "pump-a", name: "Bore pump", type: "pump" }, { id: "pump-b", name: "Spare pump", type: "pump" }];

function review(overrides: Partial<ActivationReview> = {}, pump: Partial<ActivationReview["bindings"][number]> = {}): ActivationReview {
  return {
    automationId: "a1", name: "Water", enabled: false, revision: 3,
    package: { id: "com.example.water", name: "Water management", version: "1.0.0" },
    installedFrom: { digest: DIGEST },
    bindings: [
      { role: "pump", optional: false, deviceType: "pump", capabilities: ["on/off"], deviceId: null, status: "unbound", candidates: PUMPS, candidateCount: 2, ...pump },
      { role: "level", optional: true, capabilities: [], deviceId: null, status: "unbound", candidates: [], candidateCount: 0 },
    ],
    activation: { ready: false, problems: [{ role: "pump", message: "This required role is not bound to a device" }] },
    trustNotice: TRUST,
    ...overrides,
  };
}
const READY = () => review({ activation: { ready: true, problems: [] } }, { deviceId: "pump-a", status: "bound" });

function open(props: Partial<Parameters<typeof ActivationDialog>[0]> = {}) {
  const onClose = vi.fn();
  const onEnabled = vi.fn();
  const view = render(<ActivationDialog automationId="a1" onClose={onClose} onEnabled={onEnabled} {...props} />);
  return { ...view, onClose, onEnabled };
}
/** The project endpoint's answer for one revision. */
const project = (revision: number | undefined, files: Array<{ path: string; content: string }>) =>
  new Response(JSON.stringify({ automationId: "a1", revision, files, logicEntry: "logic/index.ts", uiEntry: null }), { status: 200 });
const enableButton = () =>  screen.getByRole("button", { name: "Enable project" });
const confirmBox = () => screen.getByRole("checkbox", { name: CONFIRMATION_LABEL });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { promise, resolve };
}

beforeEach(() => {
  api.fetchActivation.mockReset();
  api.saveRoleBindings.mockReset();
  api.enableReviewed.mockReset();
  mockAuthFetch.mockReset();
});

describe("ActivationDialog", () => {
  it("shows the exact trust notice, provenance wording, the hardware note and why it is not ready", async () => {
    api.fetchActivation.mockResolvedValue(review());
    open();
    expect(await screen.findByRole("heading", { name: "Activate imported project" })).toBeInTheDocument();
    expect(screen.getByText(TRUST)).toBeInTheDocument();
    expect(screen.getByText(PROVENANCE_NOTE)).toBeInTheDocument();
    expect(screen.getByText(BINDINGS_SELECT_HARDWARE)).toBeInTheDocument();
    expect(screen.getByText(/does not show that the source is unchanged/)).toBeInTheDocument();
    expect(screen.getByText(/not bound to a device/)).toBeInTheDocument();
    expect(screen.getByText("Not bound (optional)")).toBeInTheDocument();
    expect(screen.getByText(/No device here can fill this role yet/)).toBeInTheDocument();
    expect(screen.getByText(/Enables revision 3, as reviewed here/)).toBeInTheDocument();
    expect(enableButton()).toBeDisabled();
    fireEvent.click(confirmBox());
    expect(enableButton()).toBeDisabled();
  });

  it("needs the confirmation, then enables exactly the reviewed revision", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    api.enableReviewed.mockResolvedValue({ success: true, enabled: true });
    const { onEnabled } = open();
    await screen.findByText(/Every required role is bound/);
    expect(enableButton()).toBeDisabled();
    fireEvent.click(confirmBox());
    fireEvent.click(enableButton());
    await waitFor(() => expect(onEnabled).toHaveBeenCalledOnce());
    expect(api.enableReviewed).toHaveBeenCalledWith("a1", 3);
  });

  it("reloads and asks again when the project changed after review", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce({ ...READY(), revision: 4 });
    api.enableReviewed.mockRejectedValue(new PackageRequestError(409, "changed", "revision-changed", [], 4));
    const { onEnabled } = open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(confirmBox());
    fireEvent.click(enableButton());
    expect(await screen.findByText(/changed after you reviewed it \(it is now revision 4\), so it was not enabled/)).toBeInTheDocument();
    expect(confirmBox()).not.toBeChecked();
    expect(screen.getByText(/Enables revision 4/)).toBeInTheDocument();
    expect(onEnabled).not.toHaveBeenCalled();
  });

  it("says so when the review cannot be reloaded after a stale revision", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockRejectedValueOnce(new Error("offline"));
    api.enableReviewed.mockRejectedValue(new PackageRequestError(409, "changed", "revision-changed"));
    open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(confirmBox());
    fireEvent.click(enableButton());
    expect(await screen.findByText(/changed after you reviewed it, so it was not enabled/)).toBeInTheDocument();
    expect(screen.getByText("offline")).toBeInTheDocument();
    expect(confirmBox()).not.toBeChecked();
    expect(enableButton()).toBeDisabled();
    api.fetchActivation.mockResolvedValueOnce({ ...READY(), revision: 4 });
    fireEvent.click(screen.getByRole("button", { name: "Reload the review" }));
    await screen.findByText(/Enables revision 4/);
    expect(enableButton()).toBeDisabled();
    expect(api.enableReviewed).toHaveBeenCalledOnce();
  });

  it("shows the server's binding problems when enabling is refused for bindings", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce(review({}, { deviceId: "pump-a", status: "missing-device", problem: "The bound device no longer exists", candidates: PUMPS.slice(1), candidateCount: 1 }));
    api.enableReviewed.mockRejectedValue(new PackageRequestError(409, "refused", "bindings-incomplete", [{ role: "pump", message: "The bound device no longer exists" }]));
    open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(confirmBox());
    fireEvent.click(enableButton());
    expect(await screen.findByText(/a required role is not bound to a usable device/)).toBeInTheDocument();
    expect(screen.getAllByText(/The bound device no longer exists/).length).toBeGreaterThan(0);
    expect(screen.getByText("Device missing")).toBeInTheDocument();
    // The device that went away stays visible as the current value, marked unsuitable.
    expect(screen.getByRole("option", { name: "pump-a (no longer suitable)" })).toBeInTheDocument();
  });

  it("reports any other refusal as it came", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    api.enableReviewed.mockRejectedValueOnce(new PackageRequestError(403, "Forbidden")).mockRejectedValueOnce("??");
    open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(confirmBox());
    fireEvent.click(enableButton());
    expect(await screen.findByText("Forbidden")).toBeInTheDocument();
    fireEvent.click(enableButton());
    expect(await screen.findByText(/could not confirm.*enabled/i)).toBeInTheDocument();
    expect(enableButton()).toBeDisabled();
  });

  it("binds a device against the reviewed revision, then needs confirming again", async () => {
    const saved = review({ revision: 4, activation: { ready: true, problems: [] } }, { deviceId: "pump-b", status: "bound" });
    api.fetchActivation.mockResolvedValueOnce(review()).mockResolvedValueOnce(saved);
    api.saveRoleBindings.mockResolvedValue(saved);
    open();
    await screen.findByText(/not bound to a device/);
    fireEvent.change(screen.getByLabelText("pump"), { target: { value: "pump-b" } });
    expect(screen.getByText(/needs confirming again/)).toBeInTheDocument();
    expect(confirmBox()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Undo changes" }));
    expect(screen.queryByRole("button", { name: "Save bindings" })).toBeNull();
    fireEvent.change(screen.getByLabelText("pump"), { target: { value: "pump-b" } });
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    expect(await screen.findByText("Bindings saved. The project is now revision 4.")).toBeInTheDocument();
    expect(api.saveRoleBindings).toHaveBeenCalledWith("a1", 3, { pump: "pump-b" });
    expect(confirmBox()).not.toBeChecked();
  });

  it("keeps an unsaved clear visible after refusals until explicitly reloading", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce({ ...READY(), revision: 4 });
    api.saveRoleBindings
      .mockRejectedValueOnce(new PackageRequestError(422, "refused", "invalid-bindings", [{ role: "pump", message: "No such device" }]))
      .mockRejectedValueOnce(new PackageRequestError(409, "changed", "revision-changed"));
    open();
    const pump = await screen.findByLabelText("pump");
    fireEvent.change(pump, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    expect(await screen.findByText("The server refused these bindings.")).toBeInTheDocument();
    expect(screen.getByText("No such device")).toBeInTheDocument();
    expect(api.saveRoleBindings).toHaveBeenLastCalledWith("a1", 3, { pump: null });
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    expect(await screen.findByText(/changes were not saved/)).toBeInTheDocument();
    expect(pump).toHaveValue("");
    expect(screen.getByRole("button", { name: "Save bindings" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /discard changes and reload/i }));
    await screen.findByText(/Enables revision 4/);
    expect(screen.getByLabelText("pump")).toHaveValue("pump-a");
    expect(api.saveRoleBindings).toHaveBeenCalledTimes(2);
  });

  it("ignores the first StrictMode read even when it resolves after a new selection", async () => {
    const old = deferred<ActivationReview>();
    api.fetchActivation.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...READY(), revision: 4 });
    render(<StrictMode><ActivationDialog automationId="a1" onClose={vi.fn()} onEnabled={vi.fn()} /></StrictMode>);
    await screen.findByText(/Enables revision 4/);
    fireEvent.change(screen.getByLabelText("pump"), { target: { value: "pump-b" } });
    await act(async () => old.resolve(READY()));
    expect(screen.getByLabelText("pump")).toHaveValue("pump-b");
    expect(screen.getByText(/Enables revision 4/)).toBeInTheDocument();
  });

  it("does not borrow confirmation or close a new review when an older enable finishes", async () => {
    const next = deferred<ActivationReview>();
    const old = deferred<{ success: boolean; enabled: boolean }>();
    api.fetchActivation.mockResolvedValueOnce(READY()).mockReturnValueOnce(next.promise);
    api.enableReviewed.mockReturnValue(old.promise);
    const { onClose, onEnabled, rerender } = open();
    fireEvent.click(await screen.findByRole("checkbox"));
    const enable = enableButton();
    act(() => { enable.click(); enable.click(); });
    expect(api.enableReviewed).toHaveBeenCalledOnce();
    rerender(<ActivationDialog automationId="a2" onClose={onClose} onEnabled={onEnabled} />);
    expect(screen.queryByText(TRUST)).toBeNull();
    await act(async () => next.resolve({ ...READY(), automationId: "a2" }));
    await act(async () => old.resolve({ success: true, enabled: true }));
    expect(onEnabled).not.toHaveBeenCalled();
    expect(confirmBox()).not.toBeChecked();
    expect(enableButton()).toBeDisabled();
  });

  it("does not start an old binding refresh after the dialog closes", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    const reply = deferred<ActivationReview>();
    api.saveRoleBindings.mockReturnValue(reply.promise);
    const { unmount } = open();
    fireEvent.change(await screen.findByLabelText("pump"), { target: { value: "" } });
    const save = screen.getByRole("button", { name: "Save bindings" });
    act(() => { save.click(); save.click(); });
    expect(api.saveRoleBindings).toHaveBeenCalledOnce();
    unmount();
    await act(async () => reply.resolve(review({ revision: 4 })));
    expect(api.fetchActivation).toHaveBeenCalledOnce();
  });

  it.each(["lost", "refused receipt", "server failure", "timeout"])("requires a fresh read after an unconfirmed enable (%s)", async failure => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce({ ...READY(), enabled: true });
    if (failure === "lost") api.enableReviewed.mockRejectedValue(new Error("transport detail"));
    else if (failure === "timeout") api.enableReviewed.mockRejectedValue(new PackageRequestError(408, "transport detail"));
    else if (failure === "server failure") api.enableReviewed.mockRejectedValue(new PackageRequestError(500, "transport detail"));
    else api.enableReviewed.mockResolvedValue({ success: true, enabled: false });
    const { onEnabled } = open();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(enableButton());
    await screen.findByText(/could not confirm.*enabled/i);
    expect(screen.queryByText("transport detail")).toBeNull();
    expect(enableButton()).toBeDisabled();
    expect(confirmBox()).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Reload the review" }));
    await screen.findByText("Already enabled.");
    expect(onEnabled).not.toHaveBeenCalled();
    expect(api.enableReviewed).toHaveBeenCalledOnce();
  });

  it.each(["lost", "timeout", "wrong project", "wrong device", "old revision", "invalid status"])("does not replay a binding save (%s)", async failure => {
    const saved = review({ revision: 4 });
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce(saved);
    if (failure === "lost") api.saveRoleBindings.mockRejectedValue(new Error("transport detail"));
    else if (failure === "timeout") api.saveRoleBindings.mockRejectedValue(new PackageRequestError(408, "transport detail"));
    else if (failure === "invalid status") api.saveRoleBindings.mockResolvedValue(review({ revision: 4 }, { status: "bound", deviceId: null }));
    else api.saveRoleBindings.mockResolvedValue(failure === "wrong project" ? { ...saved, automationId: "a2" }
      : failure === "wrong device" ? { ...READY(), revision: 4 } : review());
    open();
    fireEvent.change(await screen.findByLabelText("pump"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    await screen.findByText(/could not confirm.*bindings/i);
    expect(screen.getByRole("button", { name: "Save bindings" })).toBeDisabled();
    expect(screen.queryByText("transport detail")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /discard changes and reload/i }));
    await screen.findByText(/Enables revision 4/);
    expect(screen.getByLabelText("pump")).toHaveValue("");
    expect(api.saveRoleBindings).toHaveBeenCalledOnce();
  });

  it("preserves the confirmed revision when refresh fails and refuses an older snapshot on retry", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockRejectedValueOnce(new Error("gone"))
      .mockResolvedValueOnce(READY()).mockResolvedValueOnce(review({ revision: 4 }));
    api.saveRoleBindings.mockResolvedValue(review({ revision: 4 }));
    open();
    fireEvent.change(await screen.findByLabelText("pump"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    await screen.findByText("gone");
    expect(screen.getByText(/Bindings saved.*revision 4/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save bindings" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload the review" }));
    await screen.findByText(/could not be loaded/);
    expect(screen.getByText(/Bindings saved.*revision 4/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reload the review" }));
    await screen.findByText(/Enables revision 4/);
    expect(api.saveRoleBindings).toHaveBeenCalledOnce();
  });

  it("refuses a review that contradicts the saved binding at the same revision", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce({ ...READY(), revision: 4 })
      .mockResolvedValueOnce(review({ revision: 4 }));
    api.saveRoleBindings.mockResolvedValue(review({ revision: 4 }));
    open();
    fireEvent.change(await screen.findByLabelText("pump"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    await screen.findByText(/could not be loaded/);
    expect(screen.queryByText(/Every required role is bound/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload the review" }));
    await screen.findByText(/Enables revision 4/);
    expect(screen.getByLabelText("pump")).toHaveValue("");
    expect(enableButton()).toBeDisabled();
    expect(api.saveRoleBindings).toHaveBeenCalledOnce();
  });

  it("distinguishes the saved bindings revision from an intervening edit", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce({ ...READY(), revision: 5 });
    api.saveRoleBindings.mockResolvedValue(review({ revision: 4 }));
    open();
    fireEvent.change(await screen.findByLabelText("pump"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    await screen.findByText(/Bindings saved.*revision 4.*revision 5/);
    expect(screen.getByLabelText("pump")).toHaveValue("pump-a");
    expect(confirmBox()).not.toBeChecked();
  });

  it.each(["wrong automation", "no notice", "invalid revision"])("rejects an unsafe review (%s)", async problem => {
    api.fetchActivation.mockResolvedValue({ ...READY(), ...(problem === "wrong automation" ? { automationId: "a2" }
      : problem === "no notice" ? { trustNotice: null } : { revision: 0 }) });
    open();
    await screen.findByText(/could not be loaded/);
    expect(screen.queryByRole("button", { name: "Enable project" })).toBeNull();
    expect(api.enableReviewed).not.toHaveBeenCalled();
  });

  it.each([
    ["required role missing from problems", review({ activation: { ready: true, problems: [] } })],
    ["wrong problem role", review({ activation: { ready: false, problems: [{ role: "level", message: "Missing" }] } })],
    ["bound without a device", review({ activation: { ready: true, problems: [] } }, { status: "bound" })],
    ["unbound with a device", review({}, { deviceId: "pump-a" })],
    ["malformed optional flag", review({ activation: { ready: true, problems: [] } }, { optional: undefined })],
    ["fewer candidates than shown", review({}, { candidateCount: 1 })],
  ])("withholds a contradictory activation review (%s) until a valid reload", async (_label, invalid) => {
    api.fetchActivation.mockResolvedValueOnce(invalid).mockResolvedValueOnce(READY());
    open();
    await screen.findByText(/could not be loaded/);
    expect(screen.queryByRole("button", { name: "Enable project" })).toBeNull();
    expect(screen.queryByText(/Every required role is bound/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload the review" }));
    await screen.findByText(/Every required role is bound/);
    expect(confirmBox()).not.toBeChecked();
    expect(enableButton()).toBeDisabled();
    expect(api.enableReviewed).not.toHaveBeenCalled();
  });

  it("enables an automation authored here without the imported-code confirmation", async () => {
    api.fetchActivation.mockResolvedValue({ ...READY(), installedFrom: null, trustNotice: null });
    api.enableReviewed.mockResolvedValue({ success: true, enabled: true });
    const { onEnabled } = open();
    expect(await screen.findByRole("heading", { name: "Enable packaged automation" })).toBeInTheDocument();
    expect(screen.getByText("Authored on this installation")).toBeInTheDocument();
    expect(screen.queryByText(PROVENANCE_NOTE)).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(enableButton());
    await waitFor(() => expect(onEnabled).toHaveBeenCalled());
  });

  it("offers no enable button for an automation that is already enabled", async () => {
    api.fetchActivation.mockResolvedValue({ ...READY(), enabled: true });
    open();
    expect(await screen.findByText("Already enabled.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable project" })).toBeNull();
    expect(screen.getByLabelText("pump")).toBeDisabled();
  });

  it("reports a review that cannot be loaded, and closes on Escape and Cancel", async () => {
    api.fetchActivation.mockRejectedValueOnce(new PackageRequestError(404, "This automation has no package metadata"));
    const { onClose } = open();
    expect(await screen.findByText("This automation has no package metadata")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("uses a generic message when the failure has none", async () => {
    api.fetchActivation.mockRejectedValueOnce("nope");
    open();
    expect(await screen.findByText("The activation review could not be loaded")).toBeInTheDocument();
  });

  it("shows the current source to review, file by file", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    mockAuthFetch.mockResolvedValue(project(3, [{ path: "logic/index.ts", content: "export default 1;" }, { path: "lib/x.ts", content: "export const x = 2;" }]));
    open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    expect(await screen.findByText("export default 1;")).toBeInTheDocument();
    expect(mockAuthFetch.mock.calls[0]![0]).toBe("http://test.local:3001/api/automations/a1/project");
    fireEvent.click(screen.getByRole("button", { name: "lib/x.ts" }));
    expect(screen.getByText("export const x = 2;")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Hide source" }));
    expect(screen.queryByText("export const x = 2;")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  });

  it("refreshes an open source view to the new revision after revision-changed, never showing the old source as current", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce({ ...READY(), revision: 4 });
    api.enableReviewed.mockRejectedValue(new PackageRequestError(409, "changed", "revision-changed", [], 4));
    mockAuthFetch
      .mockResolvedValueOnce(project(3, [{ path: "logic/index.ts", content: "const reviewed = 3;" }]))
      .mockResolvedValueOnce(project(4, [{ path: "logic/index.ts", content: "const edited = 4;" }]));
    open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    expect(await screen.findByText("const reviewed = 3;")).toBeInTheDocument();
    expect(screen.getByText("Source of revision 3.")).toBeInTheDocument();
    // The project changes behind the dialog; enabling the reviewed revision is refused.
    fireEvent.click(confirmBox());
    fireEvent.click(enableButton());
    expect(await screen.findByText(/changed after you reviewed it \(it is now revision 4\)/)).toBeInTheDocument();
    expect(await screen.findByText("const edited = 4;")).toBeInTheDocument();
    expect(screen.queryByText("const reviewed = 3;")).toBeNull();
    expect(screen.getByText("Source of revision 4.")).toBeInTheDocument();
    expect(mockAuthFetch).toHaveBeenCalledTimes(2);
    // The existing guard and confirmation reset still apply to the new revision.
    expect(confirmBox()).not.toBeChecked();
    expect(screen.getByText(/Enables revision 4/)).toBeInTheDocument();
  });

  it("withholds source from a revision other than the one under review, and reloads on request", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce({ ...READY(), revision: 5 });
    mockAuthFetch
      .mockResolvedValueOnce(project(5, [{ path: "logic/index.ts", content: "const newer = 5;" }]))
      .mockResolvedValueOnce(project(5, [{ path: "logic/index.ts", content: "const newer = 5;" }]));
    open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(confirmBox());
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    expect(await screen.findByText(/it is now revision 5\), so this is not the source of revision 3/)).toBeInTheDocument();
    expect(screen.queryByText("const newer = 5;")).toBeNull();
    expect(enableButton()).toBeDisabled();
    expect(confirmBox()).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Hide source" }));
    expect(enableButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Reload the review" }));
    await screen.findByText(/Enables revision 5/);
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    expect(await screen.findByText("const newer = 5;")).toBeInTheDocument();
    expect(screen.getByText(/Enables revision 5/)).toBeInTheDocument();
    expect(confirmBox()).not.toBeChecked();
  });

  it("keeps unsaved selections while stale and blocks an out-of-date reload", async () => {
    api.fetchActivation.mockResolvedValueOnce(READY()).mockResolvedValueOnce({ ...READY(), revision: 4 });
    mockAuthFetch.mockResolvedValueOnce(project(5, []));
    open();
    fireEvent.change(await screen.findByLabelText("pump"), { target: { value: "pump-b" } });
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    await screen.findByText(/it is now revision 5/);
    expect(screen.getByRole("button", { name: "Save bindings" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /discard changes and reload/i }));
    await screen.findByText(/could not be loaded/);
    expect(screen.getByLabelText("pump")).toHaveValue("pump-b");
    expect(enableButton()).toBeDisabled();
  });

  it("waits for an open source review and ignores a delayed reply after closing it", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    const old = deferred<Response>();
    mockAuthFetch.mockReturnValueOnce(old.promise);
    open();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    expect(enableButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Hide source" }));
    await act(async () => old.resolve(project(5, [])));
    expect(enableButton()).toBeEnabled();
    expect(api.enableReviewed).not.toHaveBeenCalled();
  });

  it("withholds source from another automation at the same revision", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    mockAuthFetch.mockResolvedValue(Response.json({ automationId: "a2", revision: 3, files: [{ path: "logic/index.ts", content: "wrong project" }] }));
    open();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    await screen.findByRole("button", { name: "Reload the review" });
    expect(screen.queryByText("wrong project")).toBeNull();
    expect(enableButton()).toBeDisabled();
  });

  it("withholds source the server sends without a revision", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    mockAuthFetch.mockResolvedValue(project(undefined, [{ path: "logic/index.ts", content: "const unknown = 0;" }]));
    open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    expect(await screen.findByText(/The project changed again, so this is not the source of revision 3/)).toBeInTheDocument();
    expect(screen.queryByText("const unknown = 0;")).toBeNull();
  });

  it("says when the source cannot be loaded", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    mockAuthFetch.mockResolvedValue(new Response("{}", { status: 500 }));
    open();
    await screen.findByText(/Every required role is bound/);
    fireEvent.click(screen.getByRole("button", { name: "Review source" }));
    expect(await screen.findByText(/source could not be loaded/)).toBeInTheDocument();
  });

  it("notes when only some suitable devices are offered", async () => {
    api.fetchActivation.mockResolvedValue(review({}, { candidateCount: 60, status: "incompatible", deviceId: "lamp", problem: "The device is a light, not a pump" }));
    open();
    expect(await screen.findByText("Showing 2 of 60 suitable devices.")).toBeInTheDocument();
    expect(screen.getByText("Device unsuitable")).toBeInTheDocument();
  });
});
