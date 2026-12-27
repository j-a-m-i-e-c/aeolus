import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineAccessStatus } from "../lib/project-api";

const api = vi.hoisted(() => ({ fetchMachineAccess: vi.fn(), recoverMachineAccess: vi.fn() }));
const flags = vi.hoisted(() => ({ publicDemo: false }));
const auth = vi.hoisted(() => ({ role: "admin" as "admin" | "user" | null }));
vi.mock("../lib/project-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/project-api")>()), ...api }));
vi.mock("../lib/env", () => ({ API_URL: "http://aeolus.local:3001", get PUBLIC_DEMO() { return flags.publicDemo; } }));
vi.mock("../store/auth-store", () => ({
  useAuthStore: (select: (state: { user: { role: string } | null }) => unknown) => select({ user: auth.role ? { role: auth.role } : null }),
}));

import { MachineAccessBanner } from "./MachineAccessBanner";

const WORKING: MachineAccessStatus = { suspended: false, reason: null, explanation: "Machine access is working normally.", recovery: "journaled", invalidates: { credentials: 0, grants: 0, eventApprovals: 0 }, reapplied: null };
const SUSPENDED: MachineAccessStatus = { ...WORKING, suspended: true, reason: "keyring-recovered", explanation: "The secrets keyring was lost and replaced.", recovery: "discard-untrusted-journal", invalidates: { credentials: 2, grants: 3, eventApprovals: 2 } };

describe("MachineAccessBanner", () => {
  beforeEach(() => {
    flags.publicDemo = false;
    auth.role = "admin";
    api.fetchMachineAccess.mockReset().mockResolvedValue(SUSPENDED);
    api.recoverMachineAccess.mockReset();
  });

  it("warns an admin on every page while machine access is suspended", async () => {
    render(<MachineAccessBanner />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Project API access is suspended. API clients are refused and approved event deliveries are paused.");
  });

  it.each([
    ["a non-admin", () => { auth.role = "user"; }],
    ["the public demo", () => { flags.publicDemo = true; }],
  ])("is never shown to %s, and asks nothing", async (_who, arrange) => {
    arrange();
    const { container } = render(<MachineAccessBanner />);
    expect(container).toBeEmptyDOMElement();
    expect(api.fetchMachineAccess).not.toHaveBeenCalled();
  });

  it("shows nothing while access works or when the status cannot be read, and reads again on focus", async () => {
    api.fetchMachineAccess.mockResolvedValue(WORKING);
    render(<MachineAccessBanner />);
    await waitFor(() => expect(api.fetchMachineAccess).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
    api.fetchMachineAccess.mockImplementationOnce(async () => { throw new Error("offline"); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(screen.queryByRole("alert")).toBeNull();
    api.fetchMachineAccess.mockResolvedValue(SUSPENDED);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("opens the recovery view, and after recovery reports it and clears the warning", async () => {
    api.recoverMachineAccess.mockResolvedValue({ mode: "discard-untrusted-journal", revokedCredentials: 2, revokedGrants: 3, revokedEventApprovals: 2, archivedJournal: true, status: WORKING });
    const changed = vi.fn();
    window.addEventListener("aeolus:machine-access-changed", changed);
    render(<MachineAccessBanner />);
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const dialog = screen.getByRole("dialog", { name: "Machine access" });
    expect(dialog).toHaveTextContent("The secrets keyring was lost and replaced.");
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    api.fetchMachineAccess.mockResolvedValue(WORKING);
    fireEvent.click(screen.getByRole("button", { name: "Revoke all machine access and resume" }));
    expect(await screen.findByText(/2 API keys and 3 grants were revoked, and the untrusted record of revocations was archived/)).toBeInTheDocument();
    expect(screen.getByText(/Recovery withdrew 2 event subscription approvals/)).toHaveTextContent(/Events → Bindings/);
    expect(api.recoverMachineAccess).toHaveBeenCalledWith(true);
    expect(changed).toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    window.removeEventListener("aeolus:machine-access-changed", changed);
  });
});
