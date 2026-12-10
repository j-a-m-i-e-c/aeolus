// frontend/src/components/packages/ActivationDialog.test.tsx — the activation screen
// shows the server's trust notice and readiness, needs a deliberate confirmation,
// enables exactly the reviewed revision, and recovers from the server's refusals.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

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
  render(<ActivationDialog automationId="a1" onClose={onClose} onEnabled={onEnabled} {...props} />);
  return { onClose, onEnabled };
}
/** The project endpoint's answer for one revision. */
const project = (revision: number | undefined, files: Array<{ path: string; content: string }>) =>
  new Response(JSON.stringify({ revision, files, logicEntry: "logic/index.ts", uiEntry: null }), { status: 200 });
const enableButton = () =>  screen.getByRole("button", { name: "Enable project" });
const confirmBox = () => screen.getByRole("checkbox", { name: CONFIRMATION_LABEL });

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
    expect(await screen.findByText("The project could not be enabled")).toBeInTheDocument();
  });

  it("binds a device against the reviewed revision, then needs confirming again", async () => {
    api.fetchActivation.mockResolvedValueOnce(review()).mockResolvedValueOnce({ ...READY(), revision: 4 });
    api.saveRoleBindings.mockResolvedValue({});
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

  it("clears a binding with null and recovers from refused or stale binding saves", async () => {
    api.fetchActivation.mockResolvedValue(READY());
    api.saveRoleBindings
      .mockRejectedValueOnce(new PackageRequestError(422, "refused", "invalid-bindings", [{ role: "pump", message: "No such device" }]))
      .mockRejectedValueOnce(new PackageRequestError(409, "changed", "revision-changed"))
      .mockRejectedValueOnce(new Error("network down"))
      .mockRejectedValueOnce(42)
      .mockResolvedValueOnce({});
    api.fetchActivation.mockResolvedValue(READY());
    open();
    await screen.findByText(/Every required role is bound/);
    const change = async () => {
      fireEvent.change(screen.getByLabelText("pump"), { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    };
    await change();
    expect(await screen.findByText("The server refused these bindings.")).toBeInTheDocument();
    expect(screen.getByText("No such device")).toBeInTheDocument();
    expect(api.saveRoleBindings).toHaveBeenLastCalledWith("a1", 3, { pump: null });
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    expect(await screen.findByText(/changes were not saved/)).toBeInTheDocument();
    await change();
    expect(await screen.findByText("network down")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    expect(await screen.findByText("The bindings could not be saved")).toBeInTheDocument();
    api.fetchActivation.mockRejectedValueOnce(new Error("gone"));
    fireEvent.click(screen.getByRole("button", { name: "Save bindings" }));
    expect(await screen.findByText("Bindings saved.")).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole("button", { name: "Reload the review" }));
    expect(await screen.findByText("const newer = 5;")).toBeInTheDocument();
    expect(screen.getByText(/Enables revision 5/)).toBeInTheDocument();
    expect(confirmBox()).not.toBeChecked();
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
