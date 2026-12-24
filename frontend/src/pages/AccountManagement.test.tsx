// Exercise the actual sibling editors with an in-memory transport.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SecurityPage from "./SecurityPage";
import { GroupManagementPage } from "./GroupManagementPage";
import { UserManagementPage } from "./UserManagementPage";

const api = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth-fetch", () => ({ authFetch: api }));
vi.mock("../store/auth-store", () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { role: "admin" } }),
}));
vi.mock("../store/dashboard-store", () => ({
  useDashboardStore: (select: (s: unknown) => unknown) => select({ tabs: [] }),
}));
vi.mock("./MqttSecurityPage", () => ({ default: () => null }));

const groups = ["North", "South"].map(name => ({ id: name, name, tabAssignments: [], createdAt: 1 }));
const users = ["River", "Reed"].map(username => ({
  id: username, username, role: "user", groupId: "North", createdAt: 1, sessionDays: 7, inactivityMinutes: 0,
}));
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const change = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
const writes = () => api.mock.calls.filter(([, init]) => init?.method);

function deferred() {
  let finish!: (value: Response) => void;
  const promise = new Promise<Response>(resolve => { finish = resolve; });
  return { finish, promise };
}

describe("Account management request ownership", () => {
  beforeEach(() => {
    api.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method) throw new Error("Unexpected mutation");
      return response(url.endsWith("/users") ? users : groups);
    });
  });

  it("refreshes both membership views without remounting a user draft on a group change", async () => {
    render(<SecurityPage />);
    await screen.findByText("2 users");
    await screen.findByText("River");
    click("Add User");
    change(screen.getByPlaceholderText("username"), "Draft");
    fireEvent.click(screen.getAllByTitle("Edit group")[0]);
    change(screen.getByDisplayValue("North"), "Field");
    const updated = { ...groups[0], name: "Field" };
    api.mockImplementation(async (url: string, init?: RequestInit) =>
      response(init?.method === "PUT" ? updated : url.endsWith("/users") ? users : [updated, groups[1]]));
    click("Save Changes");
    await screen.findByRole("option", { name: "Field" });
    expect(screen.getByPlaceholderText("username")).toHaveValue("Draft");
    click("Cancel");

    fireEvent.click(screen.getAllByTitle("Edit user")[0]);
    const moved = { ...users[0], groupId: "South" };
    api.mockImplementation(async (url: string, init?: RequestInit) =>
      response(init?.method === "PUT" ? moved : url.endsWith("/users") ? [moved, users[1]] : [updated, groups[1]]));
    await waitFor(() => expect(screen.getByLabelText("Group assignment")).toBeEnabled());
    change(screen.getByLabelText("Group assignment"), "South");
    click("Save Changes");
    expect(await screen.findAllByText("1 user")).toHaveLength(2);
    expect(writes()).toHaveLength(2);
  });

  it.each([200, 409])("keeps a second user's editor independent of a delayed update (%i)", async status => {
    render(<UserManagementPage />);
    await screen.findByText("River");
    fireEvent.click(screen.getAllByTitle("Edit user")[0]);
    change(screen.getByLabelText("Role"), "admin");
    const update = deferred();
    api.mockReturnValueOnce(update.promise);
    click("Save Changes");
    click("Cancel");
    fireEvent.click(screen.getAllByTitle("Edit user")[1]);
    change(screen.getByLabelText("Session lifetime"), "30");
    await act(async () => update.finish(response(status === 200 ? { ...users[0], role: "admin" } : { error: "Refused" }, status)));
    expect(screen.getByText("Edit User: Reed")).toBeInTheDocument();
    expect(screen.getByLabelText("Session lifetime")).toHaveValue("30");
    expect(screen.queryByText("Refused")).not.toBeInTheDocument();
    if (status === 409) expect(screen.getByRole("alert")).toHaveTextContent(/River.*Refused/);
    expect(writes()).toHaveLength(1);
  });

  it("prevents a nested duplicate submit and protects a replacement group draft", async () => {
    render(<GroupManagementPage />);
    await screen.findByText("North");
    click("Add Group");
    const field = "e.g. Family, Guests";
    change(screen.getByPlaceholderText(field), "West");
    const create = deferred();
    api.mockImplementationOnce(() => {
      click("Create");
      return create.promise;
    });
    click("Create");
    expect(writes()).toHaveLength(1);
    expect(screen.getByPlaceholderText(field)).toBeDisabled();
    click("Cancel");
    click("Add Group");
    change(screen.getByPlaceholderText(field), "East");
    await act(async () => create.finish(response({ ...groups[0], id: "West", name: "West" }, 201)));
    expect(screen.getByPlaceholderText(field)).toHaveValue("East");
    expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
  });

  it("does not close a new delete prompt when the previous delete returns", async () => {
    render(<GroupManagementPage />);
    await screen.findByText("North");
    const removal = deferred();
    api.mockReturnValueOnce(removal.promise);
    fireEvent.click(screen.getAllByTitle("Delete group")[0]);
    click("Delete");
    click("Cancel");
    fireEvent.click(screen.getAllByTitle("Delete group")[1]);
    await act(async () => removal.finish(response({ success: true })));
    expect(screen.getByText("Delete Group")).toBeInTheDocument();
    expect(screen.getAllByText("South")).toHaveLength(2);
    expect(writes()[0][0]).toMatch(/groups\/North$/);
  });

  it.each(["user", "group"] as const)("retries a failed %s read inside the next editor without closing the draft", async kind => {
    const isUser = kind === "user";
    render(isUser ? <UserManagementPage /> : <GroupManagementPage />);
    await screen.findByText(isUser ? "River" : "North");
    const removal = deferred();
    api.mockReturnValueOnce(removal.promise);
    fireEvent.click(screen.getAllByTitle(`Delete ${kind}`)[0]);
    click("Delete");
    click("Cancel");
    fireEvent.click(screen.getAllByTitle(`Edit ${kind}`)[1]);
    const field = isUser ? screen.getByLabelText("Session lifetime") : screen.getByDisplayValue("South");
    const value = isUser ? "30" : "South updated";
    change(field, value);
    api.mockResolvedValueOnce(response({}, 503));
    await act(async () => removal.finish(response({ success: true })));

    const save = screen.getByRole("button", { name: "Save Changes" });
    const currentDialog = screen.getByRole("dialog", { name: `Edit ${kind}` });
    const refresh = screen.getByRole("button", { name: `Refresh ${kind}s` });
    expect(save).toBeDisabled();
    expect(currentDialog).toContainElement(refresh);
    fireEvent.click(refresh);
    await waitFor(() => expect(save).toBeEnabled());
    expect(field).toHaveValue(value);
    expect(field).toBeInTheDocument();
    expect(writes()).toHaveLength(1);
  });

  it("recovers a confirmed delete from a failed refresh using GET only", async () => {
    render(<UserManagementPage />);
    await screen.findByText("River");
    fireEvent.click(screen.getAllByTitle("Delete user")[0]);
    api.mockResolvedValueOnce(response({ success: true })).mockResolvedValueOnce(response({}, 503));
    click("Delete");
    expect(await screen.findByRole("alert")).toHaveTextContent(/Failed to fetch users/);
    expect(screen.queryByText("Delete User")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/River.*deleted/);
    api.mockResolvedValueOnce(response([users[1]]));
    click("Refresh users");
    await waitFor(() => expect(screen.queryByText("River")).not.toBeInTheDocument());
    expect(screen.getByText("Reed")).toBeInTheDocument();
    expect(writes()).toHaveLength(1);
  });

  it.each(["lost", "wrong confirmation", "server failure"])("does not replay a password reset (%s)", async outcome => {
    render(<UserManagementPage />);
    await screen.findByText("River");
    fireEvent.click(screen.getAllByTitle("Edit user")[0]);
    change(screen.getByPlaceholderText("Leave blank to keep current"), "synthetic-only");
    if (outcome === "lost") api.mockRejectedValueOnce(new Error("raw transport detail"));
    else api.mockResolvedValueOnce(outcome === "server failure" ? response({}, 500) : response(users[1]));
    click("Save Changes");
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm.*River/i);
    expect(screen.queryByText(/raw transport detail|synthetic-only/)).not.toBeInTheDocument();
    expect(screen.queryByText("Edit User: River")).not.toBeInTheDocument();
    expect(api.mock.calls.at(-1)?.[0]).toMatch(/users$/);
    fireEvent.click(screen.getAllByTitle("Edit user")[0]);
    expect(screen.getByPlaceholderText("Leave blank to keep current")).toHaveValue("");
    await waitFor(() => expect(screen.getByLabelText("Group assignment")).toBeEnabled());
    expect(writes()).toHaveLength(1);
  });

  it.each([200, 503])("discards a late group chooser read (%i) and clears canceled admin defaults", async status => {
    render(<UserManagementPage />);
    await screen.findByText("River");
    const old = deferred();
    api.mockReturnValueOnce(old.promise);
    click("Add User");
    change(screen.getByLabelText("Role"), "admin");
    change(screen.getByLabelText("Session lifetime"), "30");
    click("Cancel");
    api.mockResolvedValueOnce(response([{ ...groups[0], name: "Current" }]));
    click("Add User");
    await screen.findByRole("option", { name: "Current" });
    await act(async () => old.finish(response(groups, status)));
    expect(screen.getByRole("option", { name: "Current" })).toBeInTheDocument();
    expect(screen.getByLabelText("Role")).toHaveValue("user");
    expect(screen.getByLabelText("Session lifetime")).toHaveValue("7");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not silently submit a group removed during user creation", async () => {
    const { rerender } = render(<UserManagementPage groupsVersion={0} />);
    await screen.findByText("River");
    click("Add User");
    change(screen.getByPlaceholderText("username"), "Draft");
    change(screen.getByPlaceholderText("min 8 characters"), "synthetic-only");
    await waitFor(() => expect(screen.getByLabelText("Group")).toBeEnabled());
    change(screen.getByLabelText("Group"), "North");
    api.mockImplementation(async (url: string) => response(url.endsWith("/groups") ? [groups[1]] : users));
    rerender(<UserManagementPage groupsVersion={1} />);
    await screen.findByRole("option", { name: /Group unavailable/ });
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(screen.getByPlaceholderText("username")).toHaveValue("Draft");
    change(screen.getByLabelText("Group"), "South");
    expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
    expect(writes()).toHaveLength(0);
  });

  it("keeps the edit and refreshes just the failed group chooser before saving", async () => {
    render(<UserManagementPage />);
    await screen.findByText("River");
    api.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getAllByTitle("Edit user")[0]);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Group assignments unavailable/);
    expect(screen.getByLabelText("Group assignment")).toBeDisabled();
    change(screen.getByLabelText("Idle logout"), "120");
    click("Refresh groups");
    await waitFor(() => expect(screen.getByLabelText("Group assignment")).toBeEnabled());
    change(screen.getByLabelText("Group assignment"), "");
    change(screen.getByPlaceholderText("Leave blank to keep current"), "short");
    click("Save Changes");
    expect(screen.getByRole("alert")).toHaveTextContent(/at least 8 characters/);
    expect(writes()).toHaveLength(0);
    change(screen.getByPlaceholderText("Leave blank to keep current"), "");
    api.mockResolvedValueOnce(response({ ...users[0], groupId: null, inactivityMinutes: 120 }));
    click("Save Changes");
    await screen.findByText(/River.*updated/);
    expect(JSON.parse(writes()[0][1].body)).toEqual({ groupId: null, inactivityMinutes: 120 });
  });

  it("does not reclassify a committed operation if its sibling refresh rejects", async () => {
    const changed = vi.fn().mockRejectedValue(new Error("raw refresh details"));
    render(<GroupManagementPage onGroupsChanged={changed} />);
    await screen.findByText("North");
    api.mockResolvedValueOnce(response({ success: true }));
    fireEvent.click(screen.getAllByTitle("Delete group")[0]);
    click("Delete");
    expect(await screen.findByRole("alert")).toHaveTextContent(/North.*deleted.*could not refresh/i);
    expect(screen.queryByText("Delete Group")).not.toBeInTheDocument();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(writes()).toHaveLength(1);
  });

  it("does not treat a missing member list as a confirmed empty group", async () => {
    api.mockImplementation(async (url: string) => response(url.endsWith("/users") ? [null] : groups));
    render(<GroupManagementPage />);
    await screen.findByText("North");
    fireEvent.click(screen.getAllByTitle("Delete group")[0]);
    expect(screen.getByText(/membership unavailable/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    api.mockResolvedValueOnce(response(users));
    click("Refresh members");
    await screen.findByText(/This group has 2 users assigned/);
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
    expect(writes()).toHaveLength(0);
  });
});
