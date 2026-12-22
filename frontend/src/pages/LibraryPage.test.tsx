// frontend/src/pages/LibraryPage.test.tsx — import inspects first and stores only on
// request; entries are read-only; installing creates a disabled automation and hands
// over to the separate activation screen.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const api = vi.hoisted(() => ({
  fetchLibrary: vi.fn(),
  fetchLibraryEntry: vi.fn(),
  inspectPackage: vi.fn(),
  importPackage: vi.fn(),
  deleteLibraryEntry: vi.fn(),
  installLibraryEntry: vi.fn(),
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
import { useAuthStore } from "../store/auth-store";
import { PackageRequestError, type InspectResult, type LibraryEntry, type LibraryEntryDetail } from "../lib/package-api";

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

function upload(content: string, name = "water.aeolus-project.json") {
  const file = new File([content], name, { type: "application/json" });
  fireEvent.change(screen.getByLabelText("Package file"), { target: { files: [file] } });
  return file;
}

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  api.fetchLibrary.mockResolvedValue([]);
  useAuthStore.setState({ user: { id: "admin", username: "admin", role: "admin", groupId: null } });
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
    api.installLibraryEntry.mockResolvedValue({
      automationId: "auto-9", revision: 1, enabled: false,
      installedFrom: { libraryId: "lib-1", packageId: "com.example.water", version: "1.0.0", digest: DIGEST },
      bindings: [], activation: { ready: false, problems: [{ role: "pump", message: "This required role is not bound to a device" }] },
      notices: ["TRUST", "The package declares a Project API. It stays unpublished here."],
    });
    render(<LibraryPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Water management 1.0.0" }));
    await screen.findByText("export default 1;");
    expect(screen.getByText("Publishes pump.on v2")).toBeInTheDocument();
    expect(screen.getByText("Subscribes to tank.low v1 as tank")).toBeInTheDocument();
    expect(screen.getByText(/Required role left unbound: pump/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("level"), { target: { value: "tank" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "  Tank A  " } });
    fireEvent.click(screen.getByRole("button", { name: "Install as disabled automation" }));
    expect(await screen.findByText(/Installed “Tank A” as a disabled automation/)).toBeInTheDocument();
    expect(api.installLibraryEntry).toHaveBeenCalledWith("lib-1", { name: "Tank A", trigger: { type: "cron", cronExpression: "*/5 * * * *" }, bindings: { level: "tank" } });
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
      .mockResolvedValueOnce({ automationId: "auto-2", revision: 1, enabled: false, installedFrom: { libraryId: "lib-1", packageId: "p", version: "1.0.0", digest: DIGEST }, bindings: [], activation: { ready: true, problems: [] }, notices: ["TRUST"] });
    render(<LibraryPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Water management 1.0.0" }));
    await screen.findByText("export default 1;");
    fireEvent.change(screen.getByLabelText("pump"), { target: { value: "pump-b" } });
    expect(screen.queryByText(/left unbound/)).toBeNull();
    const install = screen.getByRole("button", { name: "Install as disabled automation" });
    fireEvent.click(install);
    expect(await screen.findByText("No such device")).toBeInTheDocument();
    expect(api.installLibraryEntry).toHaveBeenLastCalledWith("lib-1", { name: "Water management", trigger: { type: "mqtt", topic: "tank/level" }, bindings: { pump: "pump-b" } });
    fireEvent.click(install);
    expect(await screen.findByText("bad")).toBeInTheDocument();
    expect(screen.getByText("plain")).toBeInTheDocument();
    fireEvent.click(install);
    expect(await screen.findByText("The package could not be installed")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("pump"), { target: { value: "" } });
    fireEvent.click(install);
    expect(await screen.findByText(/Installed “Water management”/)).toBeInTheDocument();
    expect(api.installLibraryEntry).toHaveBeenLastCalledWith("lib-1", { name: "Water management", trigger: { type: "mqtt", topic: "tank/level" } });
    expect(screen.queryByText(/Not ready to enable yet/)).toBeNull();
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
});
