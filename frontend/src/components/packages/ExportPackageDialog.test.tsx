// frontend/src/components/packages/ExportPackageDialog.test.tsx — export sets package
// metadata first when there is none, and exports exactly the revision it holds.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  fetchPackageMetadata: vi.fn(),
  savePackageMetadata: vi.fn(),
  exportPackage: vi.fn(),
  downloadText: vi.fn(),
}));
vi.mock("../../lib/package-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/package-api")>()), ...api }));
vi.mock("../../lib/env", () => ({ API_URL: "http://test.local:3001", PUBLIC_DEMO: false }));

import { EXPORT_CONTENTS_NOTE, ExportPackageDialog } from "./ExportPackageDialog";
import { PackageRequestError, type PackageMetadataRecord } from "../../lib/package-api";

const METADATA: PackageMetadataRecord = {
  automationId: "a1", updatedBy: "u1", updatedAt: 1, installedFromDigest: null,
  package: { id: "com.example.water", name: "Water management", version: "1.0.0", description: "Tank", license: "MIT" },
  requirements: { roles: [{ name: "pump", deviceType: "pump", capabilities: ["on/off"], description: "Fills" }, { name: "level", capabilities: [], optional: true }], connectors: ["aeolus-remote"] },
};

function open(props: Partial<Parameters<typeof ExportPackageDialog>[0]> = {}) {
  const onClose = vi.fn();
  const onChanged = vi.fn();
  render(<ExportPackageDialog automationId="a1" automationName="  Water  " revision={5} onClose={onClose} onChanged={onChanged} {...props} />);
  return { onClose, onChanged };
}
const field = (label: string, index = 0) => screen.getAllByLabelText(label)[index] as HTMLInputElement;

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
});

describe("ExportPackageDialog", () => {
  it("previews event declarations without transferring approvals", async () => {
    api.fetchPackageMetadata.mockResolvedValue({ ...METADATA, events: {
      publishes: [{ name: "tank.low", version: 1 }], subscribes: [{ alias: "pump", event: "pump.on", version: 2 }],
    } });
    open();
    expect(await screen.findByText("Publishes tank.low v1")).toBeInTheDocument();
    expect(screen.getByText("Subscribes to pump.on v2 as pump")).toBeInTheDocument();
    expect(screen.getByText(/approvals stay on the source installation/)).toBeInTheDocument();
  });

  it("asks for package metadata when there is none, saves it against the revision, then exports that revision", async () => {
    api.fetchPackageMetadata.mockResolvedValue(null);
    api.savePackageMetadata.mockResolvedValue({ ...METADATA, revision: 6 });
    api.exportPackage.mockResolvedValue({ text: "{doc}", filename: "com.example.water-1.0.0.aeolus-project.json", revision: 6 });
    const { onChanged } = open();
    expect(await screen.findByText(/Set the package identity before exporting/)).toBeInTheDocument();
    expect(screen.getByText(EXPORT_CONTENTS_NOTE)).toBeInTheDocument();
    expect(field("Package name").value).toBe("Water");
    expect(field("Version").value).toBe("1.0.0");
    const save = screen.getByRole("button", { name: "Save metadata" });
    expect(save).toBeDisabled();
    fireEvent.change(field("Package id"), { target: { value: " com.example.water " } });
    fireEvent.change(field("Description"), { target: { value: "Tank" } });
    fireEvent.change(field("License"), { target: { value: "MIT" } });
    fireEvent.change(field("Connectors"), { target: { value: "aeolus-remote, " } });
    fireEvent.click(screen.getByRole("button", { name: "Add role" }));
    fireEvent.click(screen.getByRole("button", { name: "Add role" }));
    fireEvent.change(field("Role name", 0), { target: { value: "pump" } });
    fireEvent.change(field("Device type", 0), { target: { value: "pump" } });
    fireEvent.change(field("Capabilities", 0), { target: { value: "on/off" } });
    fireEvent.change(field("Role description", 0), { target: { value: "Fills" } });
    fireEvent.change(field("Role name", 1), { target: { value: "spare" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove role 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Add role" }));
    fireEvent.change(field("Role name", 1), { target: { value: "level" } });
    fireEvent.click(screen.getAllByLabelText("Optional role")[1]!);
    fireEvent.click(save);
    expect(await screen.findByText("Package metadata saved (revision 6).")).toBeInTheDocument();
    expect(api.savePackageMetadata).toHaveBeenCalledWith("a1", 5, {
      package: { id: "com.example.water", name: "Water", version: "1.0.0", description: "Tank", license: "MIT" },
      requirements: {
        roles: [
          { name: "pump", description: "Fills", deviceType: "pump", capabilities: ["on/off"] },
          { name: "level", capabilities: [], optional: true },
        ],
        connectors: ["aeolus-remote"],
      },
    });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(screen.getByText("pump, level (optional)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download package" }));
    expect(await screen.findByText("Exported com.example.water-1.0.0.aeolus-project.json from revision 6.")).toBeInTheDocument();
    expect(api.exportPackage).toHaveBeenCalledWith("a1", 6);
    expect(api.downloadText).toHaveBeenCalledWith("{doc}", "com.example.water-1.0.0.aeolus-project.json");
  });

  it("locks the submitted metadata until the save settles, then keeps it editable on failure", async () => {
    api.fetchPackageMetadata.mockResolvedValue(METADATA);
    let rejectSave!: (error: Error) => void;
    api.savePackageMetadata.mockReturnValueOnce(new Promise((_, reject) => { rejectSave = reject; }));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Edit metadata" }));
    fireEvent.change(field("Package name"), { target: { value: "Reservoir" } });
    const save = screen.getByRole("button", { name: "Save metadata" });
    act(() => { save.click(); save.click(); });
    expect(field("Package name")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add role" })).toBeDisabled();
    rejectSave(new Error("No response"));
    expect(await screen.findByText("No response")).toBeInTheDocument();
    expect(field("Package name")).toBeEnabled();
    expect(field("Package name")).toHaveValue("Reservoir");
    expect(api.savePackageMetadata).toHaveBeenCalledOnce();
  });

  it("reports a failed browser download without announcing success or exporting again", async () => {
    api.fetchPackageMetadata.mockResolvedValue(METADATA);
    api.exportPackage.mockResolvedValue({ text: "{doc}", filename: "demo.json", revision: 5 });
    api.downloadText.mockImplementationOnce(() => { throw new Error("Download unavailable"); });
    open();
    const download = await screen.findByRole("button", { name: "Download package" });
    act(() => { download.click(); download.click(); });
    expect(await screen.findByText("Download unavailable")).toBeInTheDocument();
    expect(screen.queryByText(/Exported demo/)).toBeNull();
    expect(api.exportPackage).toHaveBeenCalledOnce();
  });

  it("shows the server's metadata problems, and a stale revision as a reason to reopen", async () => {
    api.fetchPackageMetadata.mockResolvedValue(null);
    api.savePackageMetadata
      .mockRejectedValueOnce(new PackageRequestError(422, "The package metadata was refused", "invalid", [{ at: "package.id", message: "must be lowercase" }, { message: "general" }]))
      .mockRejectedValueOnce(new PackageRequestError(409, "changed", "revision-changed"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(7);
    open();
    await screen.findByText(/Set the package identity/);
    fireEvent.change(field("Package id"), { target: { value: "Bad Id" } });
    const save = screen.getByRole("button", { name: "Save metadata" });
    fireEvent.click(save);
    expect(await screen.findByText("must be lowercase")).toBeInTheDocument();
    expect(screen.getByText("package.id:")).toBeInTheDocument();
    fireEvent.click(save);
    expect(await screen.findByText(/Close it and open Export again/)).toBeInTheDocument();
    fireEvent.click(save);
    expect(await screen.findByText("offline")).toBeInTheDocument();
    fireEvent.click(save);
    expect(await screen.findByText("The package metadata could not be saved")).toBeInTheDocument();
  });

  it("shows existing metadata, edits it in place and exports with refusals reported", async () => {
    api.fetchPackageMetadata.mockResolvedValue(METADATA);
    api.exportPackage
      .mockRejectedValueOnce(new PackageRequestError(409, "This automation has a trigger condition", "has-condition"))
      .mockRejectedValueOnce("x");
    open();
    expect(await screen.findByText("com.example.water")).toBeInTheDocument();
    expect(screen.getByText("aeolus-remote")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download package" }));
    expect(await screen.findByText("This automation has a trigger condition")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download package" }));
    expect(await screen.findByText("The package could not be exported")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit metadata" }));
    expect(field("Package id").value).toBe("com.example.water");
    expect(field("Capabilities", 0).value).toBe("on/off");
    expect((screen.getAllByLabelText("Optional role")[1] as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
    expect(screen.getByRole("button", { name: "Download package" })).toBeInTheDocument();
  });

  it("shows a metadata read failure and closes", async () => {
    api.fetchPackageMetadata.mockRejectedValue(new PackageRequestError(403, "Forbidden"));
    const { onClose } = open({ onChanged: undefined });
    expect(await screen.findByText("Forbidden")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Download package" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[1]!);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("works without a change callback", async () => {
    api.fetchPackageMetadata.mockResolvedValue({ ...METADATA, requirements: { roles: [], connectors: [] } });
    api.savePackageMetadata.mockResolvedValue({ ...METADATA, revision: 6 });
    open({ onChanged: undefined });
    expect(await screen.findAllByText("None")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Edit metadata" }));
    expect(screen.getByText("No roles declared.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save metadata" }));
    expect(await screen.findByText("Package metadata saved (revision 6).")).toBeInTheDocument();
  });
});
