// frontend/src/pages/LibraryPage.test.tsx — import inspects first and stores only on
// request; entries are read-only; installing creates a disabled automation and hands
// over to the separate activation screen.
import { IDBFactory } from "fake-indexeddb";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const api = vi.hoisted(() => ({
  fetchLibrary: vi.fn(),
  fetchLibraryEntry: vi.fn(),
  inspectPackage: vi.fn(),
  importPackage: vi.fn(),
  deleteLibraryEntry: vi.fn(),
  installLibraryEntry: vi.fn(),
  checkLibraryInstallation: vi.fn(),
}));
vi.mock("../lib/package-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/package-api")>()), ...api }));
vi.mock("../lib/env", () => ({ API_URL: "http://test.local:3001", PUBLIC_DEMO: false }));
vi.mock("../components/packages/ActivationDialog", () => ({
  ActivationDialog: ({ automationId, onClose, onEnabled }: { automationId: string; onClose: () => void; onEnabled: () => void }) => (
    <div role="dialog" aria-label="activation">
      activation for {automationId}
      <button onClick={onEnabled}>stub-enable</button>
      <button onClick={onClose}>stub-close</button>
    </div>
  ),
}));

import LibraryPage from "./LibraryPage";
import { librarySubmission, newSubmissionId } from "../lib/library-submission";
import { useAuthStore } from "../store/auth-store";
import { useLibraryInstallStore } from "../store/library-install-store";
import { PackageRequestError, type InspectResult, type InstallResult, type LibraryEntry, type LibraryEntryDetail } from "../lib/package-api";

const DIGEST = "cd".repeat(32);
const ENTRY: LibraryEntry = { id: "lib-1", packageId: "com.example.water", version: "1.0.0", name: "Water management", digest: DIGEST, documentBytes: 900, importedBy: "admin", importedAt: 1_700_000_000_000 };
const SUMMARY = {
  id: "com.example.water", name: "Water management", version: "1.0.0", fileCount: 2, sourceBytes: 2048, hasUi: false,
  events: { publishes: [{ name: "pump.on", version: 2 }], subscribes: [{ alias: "tank", event: "tank.low", version: 1 }] },
  declaresApi: true, apiRoutes: ["level"], trigger: { type: "cron" as const, cronExpression: "*/5 * * * *" },
  roles: [], connectors: ["aeolus-remote", "mystery"],
};
const ROLES = [
  { name: "pump", deviceType: "pump", capabilities: ["on/off"], candidateCount: 2, candidates: [{ id: "pump-a", name: "Bore pump", type: "pump" }, { id: "pump-b", name: "Spare pump", type: "pump" }] },
  { name: "level", capabilities: [], optional: true, candidateCount: 1, candidates: [{ id: "tank", name: "Tank", type: "sensor" }] },
  { name: "valve", capabilities: [], optional: true, candidateCount: 0, candidates: [] },
];
const CONNECTORS = [{ id: "aeolus-remote", known: true, enabledInstances: 1 }, { id: "mystery", known: false, enabledInstances: 0 }];
const NOTICES = ["Checksums show the package has not changed since it was exported.", "It stays unpublished here."];
const INSPECTED: InspectResult = { summary: SUMMARY, compile: { ok: true }, connectors: CONNECTORS, roles: ROLES, library: null, notices: NOTICES };
const DETAIL: LibraryEntryDetail = {
  entry: ENTRY, summary: { ...SUMMARY, fileCount: 1, sourceBytes: 100, hasUi: true, declaresApi: false, apiRoutes: [] },
  project: { logicEntry: "logic/index.ts", uiEntry: null, files: [{ path: "logic/index.ts", bytes: 20, content: "export default 1;" }, { path: "lib/b.ts", bytes: 10, content: "export const b = 2;" }] },
  trigger: { type: "cron", cronExpression: "*/5 * * * *" },
  requirements: { roles: [], connectors: [] }, connectors: [], roles: ROLES, notices: NOTICES,
};

const OTHER = { ...ENTRY, id: "lib-2", name: "Ventilation", packageId: "com.example.fan", digest: "ef".repeat(32) };
const otherDetail = { ...DETAIL, entry: OTHER, summary: { ...DETAIL.summary, name: OTHER.name, id: OTHER.packageId } };

function receipt(entry = ENTRY, choices: Record<string, string> = {}): InstallResult {
  return {
    automationId: `installed-${entry.id}`, revision: 1, enabled: false,
    installedFrom: { libraryId: entry.id, packageId: entry.packageId, version: entry.version, digest: entry.digest },
    bindings: ROLES.map(role => ({
      role: role.name, optional: !!role.optional, capabilities: role.capabilities,
      deviceId: choices[role.name] ?? null, status: choices[role.name] ? "bound" : "unbound",
    })),
    activation: choices.pump ? { ready: true, problems: [] }
      : { ready: false, problems: [{ role: "pump", message: "This required role is not bound to a device" }] },
    notices: ["TRUST", "The package declares a Project API. It stays unpublished here."],
  };
}

function holdInstallation() {
  let finish!: (value: InstallResult) => void;
  api.installLibraryEntry.mockReturnValueOnce(new Promise<InstallResult>(resolve => { finish = resolve; }));
  return (value: InstallResult) => act(async () => finish(value));
}

const button = (name: string) => screen.getByRole("button", { name });
const install = "Install as disabled automation";

async function openEntry(entry: LibraryEntry) {
  fireEvent.click(await screen.findByRole("button", { name: `Open ${entry.name} ${entry.version}` }));
  await screen.findByRole("heading", { name: `${entry.name} ${entry.version}` });
  await waitFor(() => expect(screen.queryByText("Checking for an earlier installation…")).toBeNull());
}

function browse() {
  api.fetchLibrary.mockResolvedValue([ENTRY, OTHER]);
  api.fetchLibraryEntry.mockImplementation(async id => id === ENTRY.id ? DETAIL : otherDetail);
  return render(<LibraryPage />);
}

function upload(content: string, name = "water.aeolus-project.json") {
  const file = new File([content], name, { type: "application/json" });
  fireEvent.change(screen.getByLabelText("Package file"), { target: { files: [file] } });
  return file;
}

afterEach(() => { vi.unstubAllGlobals(); });

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  for (const mock of Object.values(api)) mock.mockReset();
  api.fetchLibrary.mockResolvedValue([]);
  useAuthStore.setState({
    user: { id: "admin", username: "admin", role: "admin", groupId: null },
    session: Symbol(), isAuthenticated: true,
  });
});

describe("LibraryPage", () => {
  it("is admin only", () => {
    useAuthStore.setState({ user: { id: "u", username: "u", role: "user", groupId: "g" } });
    render(<LibraryPage />);
    expect(screen.getByText(/admin only/)).toBeInTheDocument();
    expect(api.fetchLibrary).not.toHaveBeenCalled();
  });

  it("shows an empty Library, and a Library that cannot be loaded", async () => {
    render(<LibraryPage />);
    expect(await screen.findByText("The Library is empty")).toBeInTheDocument();
  });

  it("reports a Library that cannot be loaded", async () => {
    api.fetchLibrary.mockRejectedValue(new PackageRequestError(500, "Database unavailable"));
    render(<LibraryPage />);
    expect(await screen.findByText("Database unavailable")).toBeInTheDocument();
  });

  it("inspects a file without storing it, then adds it to the Library on request", async () => {
    api.inspectPackage.mockResolvedValue(INSPECTED);
    api.importPackage.mockResolvedValue({ entry: ENTRY, created: true, summary: SUMMARY, notices: NOTICES });
    api.fetchLibraryEntry.mockResolvedValue(DETAIL);
    render(<LibraryPage />);
    await screen.findByText("The Library is empty");
    upload("{\"doc\":1}");
    expect(await screen.findByText(/verified and compiled. It has not been stored/)).toBeInTheDocument();
    expect(api.inspectPackage).toHaveBeenCalledWith("{\"doc\":1}");
    expect(api.importPackage).not.toHaveBeenCalled();
    expect(screen.getByText(/2 files, 2.0 KiB, Logic only/)).toBeInTheDocument();
    expect(screen.getByText(/It stays unpublished here\./, { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText(/built in, 1 enabled here/)).toBeInTheDocument();
    expect(screen.getByText(/not available on this installation/)).toBeInTheDocument();
    expect(screen.getByText(/2 suitable devices here/)).toBeInTheDocument();
    expect(screen.getByText(/1 suitable device here/)).toBeInTheDocument();
    expect(screen.getByText(/no suitable device here/)).toBeInTheDocument();
    expect(screen.getByText("Schedule */5 * * * *")).toBeInTheDocument();
    api.fetchLibrary.mockResolvedValue([ENTRY]);
    fireEvent.click(screen.getByRole("button", { name: "Add to Library" }));
    expect(await screen.findByText(/was added to the Library. Nothing has been installed/)).toBeInTheDocument();
    expect(api.importPackage).toHaveBeenCalledWith("{\"doc\":1}");
    expect(await screen.findByRole("heading", { name: "Water management 1.0.0" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Water management 1.0.0" })).toHaveAttribute("aria-pressed", "true");
  });

  it("reports a package refused on inspection, with its problems, and a file that is too large", async () => {
    api.inspectPackage.mockRejectedValueOnce(new PackageRequestError(422, "The package was refused", "package-refused", [{ at: "logic/index.ts", message: "1:1 Unexpected token" }]));
    render(<LibraryPage />);
    await screen.findByText("The Library is empty");
    upload("bad");
    expect(await screen.findByText("1:1 Unexpected token")).toBeInTheDocument();
    expect(screen.getByText("The package was refused")).toBeInTheDocument();
    const big = new File(["x"], "big.json");
    Object.defineProperty(big, "size", { value: 3 * 1024 * 1024 });
    fireEvent.change(screen.getByLabelText("Package file"), { target: { files: [big] } });
    expect(await screen.findByText(/larger than 2 MiB/)).toBeInTheDocument();
    expect(api.inspectPackage).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText("Package file"), { target: { files: [] } });
    await waitFor(() => expect(screen.queryByText(/larger than 2 MiB/)).toBeNull());
    api.inspectPackage.mockRejectedValueOnce("??");
    upload("x");
    expect(await screen.findByText("The package could not be inspected")).toBeInTheDocument();
  });

  it("explains a package already in the Library, the same or different, and discards an inspection", async () => {
    api.inspectPackage.mockResolvedValueOnce({ ...INSPECTED, library: { libraryId: "lib-1", sameContent: false } });
    render(<LibraryPage />);
    await screen.findByText("The Library is empty");
    upload("v2");
    expect(await screen.findByText(/with different content, so it would be refused/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add to Library" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText(/with different content/)).toBeNull();
    api.inspectPackage.mockResolvedValueOnce({ ...INSPECTED, library: { libraryId: "lib-1", sameContent: true } });
    api.importPackage.mockResolvedValueOnce({ entry: ENTRY, created: false, summary: SUMMARY, notices: NOTICES });
    api.fetchLibraryEntry.mockResolvedValue(DETAIL);
    upload("same");
    expect(await screen.findByText(/already holds this package with the same content/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open in Library" }));
    expect(await screen.findByText(/was already in the Library/)).toBeInTheDocument();
  });

  it("reports an import the server refuses", async () => {
    api.inspectPackage.mockResolvedValue(INSPECTED);
    api.importPackage.mockRejectedValueOnce(new PackageRequestError(409, "Give the changed package a new version", "version-conflict")).mockRejectedValueOnce(new Error("offline"));
    render(<LibraryPage />);
    await screen.findByText("The Library is empty");
    upload("{}");
    fireEvent.click(await screen.findByRole("button", { name: "Add to Library" }));
    expect(await screen.findByText("Give the changed package a new version")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add to Library" }));
    expect(await screen.findByText("offline")).toBeInTheDocument();
  });

  it("opens an entry read-only, file by file, and removes it after confirmation", async () => {
    api.fetchLibrary.mockResolvedValue([ENTRY]);
    api.fetchLibraryEntry.mockResolvedValue(DETAIL);
    api.deleteLibraryEntry.mockResolvedValue(undefined);
    render(<LibraryPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Water management 1.0.0" }));
    expect(await screen.findByText("export default 1;")).toBeInTheDocument();
    expect(screen.getByText(/1 file, 100 B, with a UI/)).toBeInTheDocument();
    expect(screen.getAllByText(`sha256 ${DIGEST.slice(0, 12)}…${DIGEST.slice(-6)}`).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "lib/b.ts" }));
    expect(screen.getByText("export const b = 2;")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove from Library" }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText(/Automations already installed from it are not changed/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove from Library" }));
    api.fetchLibrary.mockResolvedValue([]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("The package was removed from the Library.")).toBeInTheDocument();
    expect(api.deleteLibraryEntry).toHaveBeenCalledWith("lib-1");
    expect(await screen.findByText("The Library is empty")).toBeInTheDocument();
  });

  it("offers removal of an entry that no longer verifies, and reports a failed removal", async () => {
    api.fetchLibrary.mockResolvedValue([ENTRY]);
    api.fetchLibraryEntry.mockRejectedValue(new PackageRequestError(409, "The stored package no longer verifies; delete it and import it again", "stored-package-invalid"));
    api.deleteLibraryEntry.mockRejectedValue(new PackageRequestError(404, "Library entry not found"));
    render(<LibraryPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Water management 1.0.0" }));
    expect(await screen.findByText(/no longer verifies/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove from Library" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Library entry not found")).toBeInTheDocument();
  });

  it("installs with a reviewed trigger and bindings, then hands over to the activation screen", async () => {
    api.fetchLibrary.mockResolvedValue([ENTRY]);
    api.fetchLibraryEntry.mockResolvedValue(DETAIL);
    api.installLibraryEntry.mockResolvedValue({ ...receipt(ENTRY, { level: "tank" }), automationId: "auto-9" });
    render(<LibraryPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Water management 1.0.0" }));
    await screen.findByText("export default 1;");
    await screen.findByLabelText("Name");
    expect(screen.getByText("Publishes pump.on v2")).toBeInTheDocument();
    expect(screen.getByText("Subscribes to tank.low v1 as tank")).toBeInTheDocument();
    expect(screen.getByText(/Required role left unbound: pump/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("level"), { target: { value: "tank" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "  Tank A  " } });
    fireEvent.click(screen.getByRole("button", { name: "Install as disabled automation" }));
    expect(await screen.findByText(/Installed “Tank A” as a disabled automation/)).toBeInTheDocument();
    expect(api.installLibraryEntry).toHaveBeenCalledWith("lib-1", { submission: { id: expect.stringMatching(/^[0-9a-f]{32}$/), digest: DIGEST }, name: "Tank A", trigger: { type: "cron", cronExpression: "*/5 * * * *" }, bindings: { level: "tank" } });
    expect(screen.getByText(/Installed with unbound aliases: tank/)).toBeInTheDocument();
    expect(screen.getByText("The package declares a Project API. It stays unpublished here.")).toBeInTheDocument();
    expect(screen.queryByText("TRUST")).toBeNull();
    expect(screen.getByText(/Not ready to enable yet: pump/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Review and enable…" }));
    expect(screen.getByRole("dialog", { name: "activation" })).toHaveTextContent("activation for auto-9");
    fireEvent.click(screen.getByRole("button", { name: "stub-close" }));
    expect(screen.queryByRole("dialog", { name: "activation" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review and enable…" }));
    fireEvent.click(screen.getByRole("button", { name: "stub-enable" }));
    expect(screen.getByText("The installed project is enabled and running.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Install another copy" }));
    expect(screen.getByRole("button", { name: "Install as disabled automation" })).toBeInTheDocument();
  });

  it("sends the reviewed MQTT topic, omits empty bindings, and shows refused bindings", async () => {
    const mqtt = { ...DETAIL, trigger: { type: "mqtt" as const, topic: "tank/level" } };
    api.fetchLibrary.mockResolvedValue([ENTRY]);
    api.fetchLibraryEntry.mockResolvedValue(mqtt);
    api.installLibraryEntry
      .mockRejectedValueOnce(new PackageRequestError(422, "The device bindings were refused", "invalid-bindings", [{ role: "pump", message: "No such device" }]))
      .mockRejectedValueOnce(new PackageRequestError(422, "The package was refused", "package-refused", [{ at: "logic/index.ts", message: "bad" }, { message: "plain" }]))
      .mockRejectedValueOnce("x")
      .mockResolvedValueOnce(receipt());
    render(<LibraryPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Water management 1.0.0" }));
    await screen.findByText("export default 1;");
    await screen.findByLabelText("Name");
    fireEvent.change(screen.getByLabelText("pump"), { target: { value: "pump-b" } });
    expect(screen.queryByText(/left unbound/)).toBeNull();
    const install = screen.getByRole("button", { name: "Install as disabled automation" });
    fireEvent.click(install);
    expect(await screen.findByText("No such device")).toBeInTheDocument();
    expect(api.installLibraryEntry).toHaveBeenLastCalledWith("lib-1", { submission: { id: expect.stringMatching(/^[0-9a-f]{32}$/), digest: DIGEST }, name: "Water management", trigger: { type: "mqtt", topic: "tank/level" }, bindings: { pump: "pump-b" } });
    fireEvent.click(install);
    expect(await screen.findByText("bad")).toBeInTheDocument();
    expect(screen.getByText("plain")).toBeInTheDocument();
    fireEvent.click(install);
    expect(await screen.findByText(/could not confirm installation/i)).toBeInTheDocument();
    fireEvent.click(button("Prepare another installation"));
    fireEvent.change(screen.getByLabelText("pump"), { target: { value: "" } });
    fireEvent.click(button("Install as disabled automation"));
    expect(await screen.findByText(/Installed “Water management”/)).toBeInTheDocument();
    expect(api.installLibraryEntry).toHaveBeenLastCalledWith("lib-1", { submission: { id: expect.stringMatching(/^[0-9a-f]{32}$/), digest: DIGEST }, name: "Water management", trigger: { type: "mqtt", topic: "tank/level" } });
    expect(screen.getByText(/Not ready to enable yet: pump/)).toBeInTheDocument();
  });

  it("starts the install form from a package without roles or a known trigger type", async () => {
    api.fetchLibrary.mockResolvedValue([ENTRY]);
    api.fetchLibraryEntry.mockResolvedValue({ ...DETAIL, roles: [], trigger: { type: "unknown" } as unknown as LibraryEntryDetail["trigger"] });
    render(<LibraryPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Water management 1.0.0" }));
    expect(await screen.findByText("This package declares no device roles.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: " " } });
    expect(screen.getByRole("button", { name: "Install as disabled automation" })).toBeDisabled();
  });

  it("does not install details returned for another entry", async () => {
    browse();
    api.fetchLibraryEntry.mockResolvedValueOnce(otherDetail);
    fireEvent.click(await screen.findByRole("button", { name: "Open Water management 1.0.0" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be verified/);
    expect(screen.queryByRole("button", { name: install })).toBeNull();
    expect(api.installLibraryEntry).not.toHaveBeenCalled();
  });

  it("shows a required role named constructor as unbound", async () => {
    browse();
    api.fetchLibraryEntry.mockResolvedValueOnce({ ...DETAIL, roles: [{ ...ROLES[0], name: "constructor" }] });
    await openEntry(ENTRY);
    expect(screen.getByText(/Required role left unbound: constructor/)).toBeInTheDocument();
    expect(screen.getByLabelText("constructor")).toHaveValue("");
  });

  it("keeps the submitted name and prevents a nested second installation", async () => {
    browse();
    await openEntry(ENTRY);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Tank A" } });
    const submit = button(install);
    const finish = holdInstallation();
    act(() => { submit.click(); submit.click(); });
    await waitFor(() => expect(api.installLibraryEntry).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Name")).toBeDisabled();
    expect(screen.getByLabelText("pump")).toBeDisabled();
    expect(button("Remove from Library")).toBeDisabled();
    // Even a synthetic change to the form must not rename the receipt.
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Never sent" } });
    await finish(receipt());
    expect(await screen.findByText(/Installed “Tank A”/)).toBeInTheDocument();
    expect(api.installLibraryEntry.mock.calls[0][1].name).toBe("Tank A");
  });

  it("retains the pending install across A → B → A and keeps out-of-order receipts separate", async () => {
    const first = holdInstallation();
    const second = holdInstallation();
    browse();
    await openEntry(ENTRY);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Tank A" } });
    fireEvent.change(screen.getByLabelText("pump"), { target: { value: "pump-b" } });
    fireEvent.click(button(install));
    await openEntry(OTHER);
    const list = within(screen.getByRole("list", { name: "Library entries" }));
    expect(list.getByText(/Installing “Tank A”/)).toBeInTheDocument();
    fireEvent.click(button(install));
    await openEntry(ENTRY);
    expect(button("Installing…")).toBeDisabled();
    expect(screen.getByLabelText("Name")).toHaveValue("Tank A");
    expect(screen.getByLabelText("pump")).toHaveValue("pump-b");
    await waitFor(() => expect(api.installLibraryEntry).toHaveBeenCalledTimes(2));
    await second(receipt(OTHER));
    expect(await list.findByText(/Installed “Ventilation”/)).toBeInTheDocument();
    expect(screen.queryByText("Review and enable…")).toBeNull();
    expect(button("Installing…")).toBeDisabled();
    await first(receipt(ENTRY, { pump: "pump-b" }));
    expect(await screen.findByText(/Installed “Tank A” as a disabled automation/)).toBeInTheDocument();
    expect(screen.queryByText(/Not ready to enable yet/)).toBeNull();
    fireEvent.click(button("Review and enable…"));
    expect(screen.getByRole("dialog")).toHaveTextContent("activation for installed-lib-1");
    fireEvent.click(button("stub-close"));
    await openEntry(OTHER);
    fireEvent.click(button("Review and enable…"));
    expect(screen.getByRole("dialog")).toHaveTextContent("activation for installed-lib-2");
    fireEvent.click(button("stub-close"));
    expect(api.installLibraryEntry).toHaveBeenCalledTimes(2);
    fireEvent.click(button("Install another copy"));
    expect(api.installLibraryEntry).toHaveBeenCalledTimes(2);
    api.installLibraryEntry.mockResolvedValueOnce({ ...receipt(OTHER), automationId: "another" });
    fireEvent.click(button(install));
    fireEvent.click(await screen.findByRole("button", { name: "Review and enable…" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("activation for another");
    expect(api.installLibraryEntry).toHaveBeenCalledTimes(3);
  });

  it("keeps a pending or uncertain install when the Library route is reopened", async () => {
    let reject!: (reason: Error) => void;
    api.installLibraryEntry.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    const first = browse();
    await openEntry(ENTRY);
    fireEvent.click(button(install));
    first.unmount();
    act(() => useAuthStore.setState({ accessToken: "renewed" }));
    const next = render(<LibraryPage />);
    await openEntry(ENTRY);
    expect(button("Installing…")).toBeDisabled();
    next.unmount();
    await waitFor(() => expect(api.installLibraryEntry).toHaveBeenCalledOnce());
    await act(async () => reject(new Error("offline")));
    render(<LibraryPage />);
    await openEntry(ENTRY);
    expect(screen.getByRole("alert")).toHaveTextContent(/Could not confirm installation/);
    expect(screen.queryByText(install)).toBeNull();
    expect(api.installLibraryEntry).toHaveBeenCalledOnce();
  });

  it("recovers a lost response after reload by reading the receipt without another install", async () => {
    api.installLibraryEntry.mockRejectedValueOnce(new Error("response lost"));
    const first = browse();
    await openEntry(ENTRY);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Private name" } });
    fireEvent.click(button(install));
    await screen.findByText(/Could not confirm installation/);
    const submission = api.installLibraryEntry.mock.calls[0][1].submission;
    first.unmount();
    useAuthStore.setState({ session: Symbol() });
    browse();
    await openEntry(ENTRY);
    await screen.findByText(/Could not confirm installation/);
    expect(screen.queryByText(/Private name/)).toBeNull();
    expect(api.checkLibraryInstallation).not.toHaveBeenCalled();
    api.checkLibraryInstallation.mockRejectedValueOnce(new PackageRequestError(404, "not yet"))
      .mockResolvedValueOnce({ automationId: "auto-1", name: "Private name", enabled: false })
      .mockRejectedValueOnce(new PackageRequestError(410, "gone"));
    fireEvent.click(button("Check installation"));
    expect(await screen.findByText(/may still be in progress/)).toBeInTheDocument();
    fireEvent.click(button("Check installation"));
    expect(await screen.findByText(/Private name.*auto-1.*Currently disabled/)).toBeInTheDocument();
    fireEvent.click(button("Check installation"));
    expect(await screen.findByText(/installed automation was deleted/)).toBeInTheDocument();
    expect(api.checkLibraryInstallation).toHaveBeenCalledWith(ENTRY.id, submission.id);
    expect(api.installLibraryEntry).toHaveBeenCalledOnce();
    expect(screen.queryByText("Review and enable…")).toBeNull();

    fireEvent.click(button("Prepare another installation"));
    api.installLibraryEntry.mockResolvedValueOnce(receipt());
    fireEvent.click(button(install));
    await screen.findByText(/Installed “Water management” as/);
    expect(api.installLibraryEntry.mock.calls[1][1].submission.id).not.toBe(submission.id);
  });

  it("stops a prepared form after another tab completes, but allows a fresh form to install", async () => {
    const first = browse();
    await openEntry(ENTRY);
    const id = newSubmissionId();
    await librarySubmission("admin", ENTRY.id, { next: { id, confirmed: false } });
    await librarySubmission("admin", ENTRY.id, { expected: id, next: { id, confirmed: true } });
    fireEvent.click(button(install));
    await screen.findByText(/A copy was installed in another tab/);
    expect(api.installLibraryEntry).not.toHaveBeenCalled();

    first.unmount();
    useAuthStore.setState({ session: Symbol() });
    browse();
    await openEntry(ENTRY);
    api.installLibraryEntry.mockResolvedValueOnce(receipt());
    fireEvent.click(button(install));
    await screen.findByText(/Installed “Water management” as/);
    expect(api.installLibraryEntry).toHaveBeenCalledOnce();
  });

  it("resets before and after recovery without losing a confirmed submission", async () => {
    const store = useLibraryInstallStore;
    const { recover, reset } = store.getState();
    const claim = { id: newSubmissionId(), confirmed: true };
    await librarySubmission("admin", ENTRY.id, { next: claim });

    // Removal can finish on either side of the IndexedDB read.
    const recovering = recover(ENTRY.id);
    reset(ENTRY.id);
    expect(store.getState().attempts.has(ENTRY.id)).toBe(false);
    await recovering;
    expect(store.getState().attempts.get(ENTRY.id)).toEqual({ status: "prepared", submission: claim.id });

    reset(ENTRY.id);
    expect(store.getState().attempts.has(ENTRY.id)).toBe(false);
    expect(await librarySubmission("admin", ENTRY.id)).toEqual(claim);
    expect(api.installLibraryEntry).not.toHaveBeenCalled();
  });

  it("keeps the pending installation through reset and confirms only the original request", async () => {
    const store = useLibraryInstallStore;
    const { recover, reset, install } = store.getState();
    const request = { name: ENTRY.name, trigger: DETAIL.trigger };
    await recover(ENTRY.id);
    const finish = holdInstallation();
    const pending = install(DETAIL, request);
    await waitFor(() => expect(api.installLibraryEntry).toHaveBeenCalledOnce());
    const { id } = api.installLibraryEntry.mock.calls[0][1].submission;

    reset(ENTRY.id);
    await recover(ENTRY.id);
    await install(DETAIL, { ...request, name: "Another copy" });
    expect(store.getState().attempts.get(ENTRY.id)).toEqual({ status: "pending", request });

    const result = receipt();
    await finish(result);
    await pending;
    expect(store.getState().attempts.get(ENTRY.id)).toEqual({ status: "installed", submission: id, request, result });
    expect(await librarySubmission("admin", ENTRY.id)).toEqual({ id, confirmed: true });
    expect(api.installLibraryEntry).toHaveBeenCalledOnce();
  });

  it.each([true, false])("preserves a previous claim (confirmed %s) when another copy is refused", async confirmed => {
    const store = useLibraryInstallStore;
    const { recover, install, reset } = store.getState();
    const request = { name: ENTRY.name, trigger: DETAIL.trigger };
    await recover(ENTRY.id);
    const staleTab = store.getState().attempts;
    if (confirmed) api.installLibraryEntry.mockResolvedValueOnce(receipt());
    else api.installLibraryEntry.mockRejectedValueOnce(new Error("lost response"));
    await install(DETAIL, request);
    const original = { id: api.installLibraryEntry.mock.calls[0][1].submission.id, confirmed };
    reset(ENTRY.id);
    api.installLibraryEntry.mockRejectedValueOnce(new PackageRequestError(422, "invalid binding"));
    await install(DETAIL, request);
    const refused = store.getState().attempts;
    expect(refused.get(ENTRY.id)?.status).toBe("refused");
    expect(await librarySubmission("admin", ENTRY.id)).toEqual(original);

    // A form predating the first installation must still see its receipt.
    store.setState({ attempts: staleTab });
    await install(DETAIL, request);
    expect(store.getState().attempts.get(ENTRY.id)).toMatchObject({ status: "unknown", submission: original.id });
    expect(api.installLibraryEntry).toHaveBeenCalledTimes(2);

    // Only the tab correcting the refusal has already requested another copy.
    store.setState({ attempts: refused });
    api.installLibraryEntry.mockResolvedValueOnce(receipt());
    await install(DETAIL, request);
    expect(store.getState().attempts.get(ENTRY.id)?.status).toBe("installed");
    expect(api.installLibraryEntry).toHaveBeenCalledTimes(3);
  });

  it("restores the superseded claim if the session changes before sending", async () => {
    const original = { id: newSubmissionId(), confirmed: false };
    await librarySubmission("admin", ENTRY.id, { next: original });
    const { recover, reset, install } = useLibraryInstallStore.getState();
    await recover(ENTRY.id);
    reset(ENTRY.id);
    const sending = install(DETAIL, { name: ENTRY.name, trigger: DETAIL.trigger });
    useAuthStore.setState({ session: Symbol() });
    await sending;
    expect(await librarySubmission("admin", ENTRY.id)).toEqual(original);
    expect(api.installLibraryEntry).not.toHaveBeenCalled();
  });

  it("withholds the install if storage fails after the form is ready", async () => {
    browse();
    await openEntry(ENTRY);
    expect(button(install)).toBeEnabled();
    vi.stubGlobal("indexedDB", undefined);
    fireEvent.click(button(install));
    await screen.findByText(/Browser storage is unavailable/);
    expect(screen.queryByText(install)).toBeNull();
    expect(api.installLibraryEntry).not.toHaveBeenCalled();
  });

  it("keeps the receipt when its confirmation cannot be stored and checks the original claim after reload", async () => {
    const storage = indexedDB;
    const finish = holdInstallation();
    const first = browse();
    await openEntry(ENTRY);
    fireEvent.click(button(install));
    await waitFor(() => expect(api.installLibraryEntry).toHaveBeenCalledOnce());
    const { id } = api.installLibraryEntry.mock.calls[0][1].submission;
    vi.stubGlobal("indexedDB", undefined);
    await finish(receipt());
    await screen.findByText(/Installed “Water management” as/);
    first.unmount();

    vi.stubGlobal("indexedDB", storage);
    expect(await librarySubmission("admin", ENTRY.id)).toEqual({ id, confirmed: false });
    useAuthStore.setState({ session: Symbol() });
    browse();
    await openEntry(ENTRY);
    await screen.findByText(/Could not confirm installation/);
    expect(screen.queryByText(install)).toBeNull();
    api.checkLibraryInstallation.mockResolvedValueOnce({ automationId: "auto-1", name: "Saved copy", enabled: false });
    fireEvent.click(button("Check installation"));
    await screen.findByText(/Saved copy.*auto-1.*Currently disabled/);
    expect(api.checkLibraryInstallation).toHaveBeenCalledWith(ENTRY.id, id);
    expect(api.installLibraryEntry).toHaveBeenCalledOnce();
  });

  it("does not replace a known claim that disappears after preparation", async () => {
    const { recover, install } = useLibraryInstallStore.getState();
    const claim = { id: newSubmissionId(), confirmed: true };
    await librarySubmission("admin", ENTRY.id, { next: claim });
    await recover(ENTRY.id);
    await librarySubmission("admin", ENTRY.id, { expected: claim.id });
    await install(DETAIL, { name: ENTRY.name, trigger: DETAIL.trigger });
    expect(useLibraryInstallStore.getState().attempts.get(ENTRY.id)).toEqual({ status: "unavailable" });
    expect(await librarySubmission("admin", ENTRY.id)).toBeUndefined();
    expect(api.installLibraryEntry).not.toHaveBeenCalled();
  });

  it("does not send a second request if storage failed while releasing a refused install", async () => {
    const { recover, install } = useLibraryInstallStore.getState();
    const storage = indexedDB;
    const request = { name: ENTRY.name, trigger: DETAIL.trigger };
    await recover(ENTRY.id);
    api.installLibraryEntry.mockImplementationOnce(async () => {
      vi.stubGlobal("indexedDB", undefined);
      throw new PackageRequestError(409, "Entry changed");
    });
    await install(DETAIL, request);
    expect(useLibraryInstallStore.getState().attempts.get(ENTRY.id)).toMatchObject({ status: "refused" });
    vi.stubGlobal("indexedDB", storage);
    const { id } = api.installLibraryEntry.mock.calls[0][1].submission;
    await install(DETAIL, request);
    expect(useLibraryInstallStore.getState().attempts.get(ENTRY.id)).toMatchObject({ status: "unknown", submission: id });
    expect(await librarySubmission("admin", ENTRY.id)).toEqual({ id, confirmed: false });
    expect(api.installLibraryEntry).toHaveBeenCalledOnce();
  });

  it("sends nothing if browser storage is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    browse();
    await openEntry(ENTRY);
    await screen.findByText(/Browser storage is unavailable/);
    expect(screen.queryByText(install)).toBeNull();
    expect(api.installLibraryEntry).not.toHaveBeenCalled();
    vi.stubGlobal("indexedDB", new IDBFactory());
    fireEvent.click(button("Check browser storage"));
    expect(await screen.findByRole("button", { name: install })).toBeEnabled();
    expect(api.installLibraryEntry).not.toHaveBeenCalled();
  });

  it.each(["logout", "scope change"])("retires the old request after %s, even for the same account", async transition => {
    const old = holdInstallation();
    const current = holdInstallation();
    const first = browse();
    await openEntry(ENTRY);
    fireEvent.click(button(install));
    await waitFor(() => expect(api.installLibraryEntry).toHaveBeenCalledOnce());
    first.unmount();
    const user = useAuthStore.getState().user!;
    if (transition === "logout") {
      useAuthStore.setState({ session: Symbol(), user: null, isAuthenticated: false });
      useAuthStore.setState({ session: Symbol(), user, isAuthenticated: true });
    } else {
      useAuthStore.setState({ user: { ...user, groupId: "new-group" }, session: Symbol() });
    }
    render(<LibraryPage />);
    await openEntry(ENTRY);
    await screen.findByText(/Could not confirm installation/);
    expect(api.installLibraryEntry).toHaveBeenCalledOnce();
    fireEvent.click(button("Prepare another installation"));
    fireEvent.click(button(install));
    await waitFor(() => expect(api.installLibraryEntry).toHaveBeenCalledTimes(2));
    await old(receipt());
    expect(button("Installing…")).toBeDisabled();
    await current({ ...receipt(), automationId: "new" });
    fireEvent.click(await screen.findByRole("button", { name: "Review and enable…" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("activation for new");
  });

  it.each([
    ["transport", new Error("raw transport detail")],
    ["timeout", new PackageRequestError(408, "raw transport detail")],
    ["server error", new PackageRequestError(503, "raw transport detail")],
    ["other entry", receipt(OTHER)],
    ["wrong digest", { ...receipt(), installedFrom: { ...receipt().installedFrom, digest: OTHER.digest } }],
    ["wrong binding", receipt(ENTRY, { pump: "pump-a" })],
    ["missing automation", { ...receipt(), automationId: "" }],
    ["already enabled", { ...receipt(), enabled: true }],
    ["invalid revision", { ...receipt(), revision: 2 }],
    ["partial receipt", { ...receipt(), notices: null }],
    ["invalid readiness", { ...receipt(), activation: { ready: true, problems: [null] } }],
  ])("preserves uncertainty after %s without resending or offering activation", async (_label, outcome) => {
    if (outcome instanceof Error) api.installLibraryEntry.mockRejectedValueOnce(outcome);
    else api.installLibraryEntry.mockResolvedValueOnce(outcome);
    browse();
    await openEntry(ENTRY);
    fireEvent.click(button(install));
    await screen.findByText(/Could not confirm installation/);
    await openEntry(OTHER);
    expect(screen.queryByRole("alert")).toBeNull();
    await openEntry(ENTRY);
    expect(screen.getByRole("alert")).toHaveTextContent(/check automations/i);
    expect(screen.queryByText("Review and enable…")).toBeNull();
    expect(screen.queryByText(/raw transport detail/)).toBeNull();
    fireEvent.click(button("Prepare another installation"));
    expect(await screen.findByRole("button", { name: install })).toBeEnabled();
    expect(screen.queryByText(/Could not confirm installation/)).toBeNull();
    expect(api.installLibraryEntry).toHaveBeenCalledOnce();
  });
});
