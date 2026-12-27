import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MachineAccessStatus } from "../../lib/project-api";

const api = vi.hoisted(() => ({ recoverMachineAccess: vi.fn() }));
vi.mock("../../lib/project-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/project-api")>()), ...api }));
vi.mock("../../lib/env", () => ({ API_URL: "http://aeolus.local:3001", PUBLIC_DEMO: false }));

import { MachineAccessRecovery } from "./MachineAccessRecovery";

const status = (over: Partial<MachineAccessStatus> = {}): MachineAccessStatus => ({
  suspended: true,
  reason: "restore-detected",
  explanation: "The database was restored from an earlier copy.",
  recovery: "journaled",
  invalidates: { credentials: 3, grants: 1, eventApprovals: 2 },
  reapplied: 1,
  ...over,
});
const RESULT = { mode: "journaled" as const, revokedCredentials: 3, revokedGrants: 1, revokedEventApprovals: 2, archivedJournal: false, status: status({ suspended: false, reason: null }) };
const submit = () => screen.getByRole("button", { name: "Revoke all machine access and resume" });

describe("MachineAccessRecovery", () => {
  beforeEach(() => { api.recoverMachineAccess.mockReset(); });

  it("explains the cause and the effect on callers, and counts what recovery revokes", () => {
    render(<MachineAccessRecovery status={status()} onRecovered={vi.fn()} />);
    expect(screen.getByText("The database was restored from an earlier copy.")).toBeInTheDocument();
    expect(screen.getByText(/gets/)).toHaveTextContent("every API client with a valid key and grant gets 503");
    expect(screen.getByText(/1 earlier revocation was applied/)).toBeInTheDocument();
    expect(screen.getByText(/3 API keys and 1 grant will be revoked permanently/)).toBeInTheDocument();
    expect(screen.getByText(/Recovery will withdraw 2 event subscription approvals/)).toHaveTextContent(/Events → Bindings/);
    expect(screen.getByRole("checkbox", { name: /every event subscription approval withdrawn/ })).toBeInTheDocument();
    expect(screen.getByText(/aeolus-secrets access-recovery --db <path>$/)).toBeInTheDocument();
  });

  it("does nothing until the admin confirms, then recovers and reports it", async () => {
    const onRecovered = vi.fn();
    api.recoverMachineAccess.mockResolvedValue(RESULT);
    render(<MachineAccessRecovery status={status()} onRecovered={onRecovered} />);
    expect(submit()).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /every Project API key and grant will be revoked/ }));
    expect(submit()).toBeEnabled();
    fireEvent.click(submit());
    await waitFor(() => expect(onRecovered).toHaveBeenCalledWith(RESULT));
    expect(api.recoverMachineAccess).toHaveBeenCalledWith(false);
  });

  it("needs separate consent to replace an untrusted record", async () => {
    api.recoverMachineAccess.mockResolvedValue({ ...RESULT, mode: "discard-untrusted-journal", revokedEventApprovals: 2, archivedJournal: true });
    render(<MachineAccessRecovery status={status({ reason: "journal-untrusted", recovery: "discard-untrusted-journal", reapplied: null })} onRecovered={vi.fn()} />);
    fireEvent.click(screen.getByRole("checkbox", { name: /every Project API key and grant will be revoked/ }));
    expect(submit()).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /Replace the record of revocations/ }));
    fireEvent.click(submit());
    await waitFor(() => expect(api.recoverMachineAccess).toHaveBeenCalledWith(true));
    expect(screen.getByText(/--discard-untrusted-journal/)).toBeInTheDocument();
    expect(screen.queryByText(/earlier revocation/)).toBeNull();
  });

  it("shows a refusal and lets the admin try again", async () => {
    api.recoverMachineAccess.mockRejectedValue(new Error("Machine access is not suspended."));
    render(<MachineAccessRecovery status={status()} onRecovered={vi.fn()} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent("Machine access is not suspended.");
    expect(submit()).toBeEnabled();
  });

  it("offers the offline trust option for keys from before revocations were recorded", () => {
    render(<MachineAccessRecovery status={status({ reason: "initialisation-required", reapplied: null })} onRecovered={vi.fn()} />);
    expect(screen.getByText(/--trust-current-state/)).toBeInTheDocument();
  });

  it("offers no recovery when the record is only unwritable: a restart fixes that", () => {
    render(<MachineAccessRecovery status={status({ reason: "journal-unwritable", explanation: "Check free space, then restart the backend.", reapplied: null })} onRecovered={vi.fn()} />);
    expect(screen.getByText("Check free space, then restart the backend.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke all machine access and resume" })).toBeNull();
  });
});
