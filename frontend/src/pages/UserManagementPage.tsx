// frontend/src/pages/UserManagementPage.tsx — Admin user management UI

import { useState } from "react";
import { Users, Plus, Pencil, Trash2, X, Loader2, Shield, User } from "lucide-react";
import { useAccountChange, useAccountList } from "./account-requests";
import { useReadOnlyDemo } from "../hooks/useReadOnlyDemo";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface UserRecord {
  id: string;
  username: string;
  role: "admin" | "user";
  groupId: string | null;
  createdAt: number;
  sessionDays: number;
  inactivityMinutes: number;
}

interface GroupRecord {
  id: string;
  name: string;
}

function SessionPolicyFields({ days, idle, onDays, onIdle }: {
  days: number; idle: number; onDays: (n: number) => void; onIdle: (n: number) => void;
}) {
  return <div className="flex flex-wrap gap-3 text-xs text-[#9AA6B2]">
    <label>Session lifetime
      <select aria-label="Session lifetime" className="ml-2 bg-background border border-[#2A3441] rounded p-1" value={days} onChange={e => onDays(Number(e.target.value))}>
        <option value={1}>1 day</option><option value={7}>7 days</option><option value={30}>30 days</option>
      </select>
    </label>
    <label>Idle logout
      <select aria-label="Idle logout" className="ml-2 bg-background border border-[#2A3441] rounded p-1" value={idle} onChange={e => onIdle(Number(e.target.value))}>
        <option value={0}>Disabled</option><option value={30}>30 minutes</option>
        <option value={120}>2 hours</option><option value={480}>8 hours</option>
      </select>
    </label>
    <p className="w-full text-[10px]">Access tokens stay short-lived. Idle time tracks user interaction, not background refreshes. Policy changes take effect at the next refresh.</p>
  </div>;
}

// ---------------------------------------------------------------------------
// User Management Page
// ---------------------------------------------------------------------------

const validUser = (u: UserRecord) =>
  typeof u.username === "string" && (u.role === "admin" || u.role === "user")
  && (u.groupId === null || typeof u.groupId === "string") && Number.isFinite(u.createdAt)
  && (u.sessionDays == null || [1, 7, 30].includes(u.sessionDays))
  && (u.inactivityMinutes == null || [0, 30, 120, 480].includes(u.inactivityMinutes));
const validGroup = (g: GroupRecord) => typeof g.name === "string";

export function UserManagementPage({ groupsVersion, onUsersChanged }: { groupsVersion?: number; onUsersChanged?: () => void }) {
  const readOnly = useReadOnlyDemo();
  const list = useAccountList("users", validUser, groupsVersion);
  const related = useAccountList("groups", validGroup, groupsVersion);
  const users = list.rows ?? [];
  const groups = related.rows ?? [];
  const change = useAccountChange("users", list.refresh, onUsersChanged);
  const unavailableGroup = (id: string) => !!id && !groups.some(group => group.id === id);
  const invalidSelection = (id: string) => !!id && (related.status !== "ready" || unavailableGroup(id));
  const locked = readOnly || change.busy || list.status !== "ready";
  const listWarning = list.warning("Failed to fetch users", "users");
  const creating = change.saving === "create";
  const saving = change.saving === "update";
  const deleting = change.saving === "delete";

  // Create form state
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createUsername, setCreateUsername] = useState("");
  const [createPassword, setCreatePassword] = useState("");
  const [createGroupId, setCreateGroupId] = useState<string>("");
  const [createSessionDays, setCreateSessionDays] = useState(7);
  const [createIdleMinutes, setCreateIdleMinutes] = useState(0);
  const [createRole, setCreateRole] = useState<"admin" | "user">("user");
  const [createError, setCreateError] = useState<string | null>(null);

  // Edit modal state
  const [editUser, setEditUser] = useState<UserRecord | null>(null);
  const [editGroupId, setEditGroupId] = useState<string>("");
  const [editRole, setEditRole] = useState<"admin" | "user">("user");
  const [editSessionDays, setEditSessionDays] = useState(7);
  const [editIdleMinutes, setEditIdleMinutes] = useState(0);
  const [editPassword, setEditPassword] = useState("");
  const [editError, setEditError] = useState<string | null>(null);

  // Delete confirmation state
  const [deleteUser, setDeleteUser] = useState<UserRecord | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  const getGroupName = (groupId: string | null): string => {
    if (!groupId) return "No access";
    const group = groups.find((g) => g.id === groupId);
    return group?.name ?? "Unknown";
  };

  const formatDate = (timestamp: number): string => {
    return new Date(timestamp).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  };

  // ---------------------------------------------------------------------------
  // Create user
  // ---------------------------------------------------------------------------

  const closeCreate = () => {
    change.dismiss("create");
    setShowCreateForm(false);
    setCreateUsername("");
    setCreatePassword("");
    setCreateGroupId("");
    setCreateRole("user");
    setCreateSessionDays(7);
    setCreateIdleMinutes(0);
    setCreateError(null);
  };

  const handleCreate = () => {
    if (locked || invalidSelection(createGroupId)) return;
    if (!createUsername.trim()) return setCreateError("Username is required");
    if (createPassword.length < 8) return setCreateError("Password must be at least 8 characters");
    setCreateError(null);
    change.write({
      action: "create", name: createUsername.trim(), close: closeCreate, refuse: setCreateError,
      body: {
        username: createUsername.trim(), password: createPassword, groupId: createGroupId || null,
        role: createRole, sessionDays: createSessionDays, inactivityMinutes: createIdleMinutes,
      },
    });
  };

  const openEditModal = (user: UserRecord) => {
    related.refresh();
    change.dismiss("update");
    setEditUser(user);
    setEditGroupId(user.groupId ?? "");
    setEditRole(user.role);
    setEditPassword("");
    setEditSessionDays(user.sessionDays ?? 7);
    setEditIdleMinutes(user.inactivityMinutes ?? 0);
    setEditError(null);
  };

  const closeEdit = () => {
    change.dismiss("update");
    setEditUser(null);
    setEditPassword("");
  };

  const handleEdit = () => {
    if (!editUser || locked || (editGroupId !== (editUser.groupId ?? "") && invalidSelection(editGroupId))) return;
    if (editPassword && editPassword.length < 8) return setEditError("Password must be at least 8 characters");
    setEditError(null);
    const updates: Record<string, unknown> = {};
    if (editGroupId !== (editUser.groupId ?? "")) updates.groupId = editGroupId || null;
    if (editRole !== editUser.role) updates.role = editRole;
    if (editSessionDays !== (editUser.sessionDays ?? 7)) updates.sessionDays = editSessionDays;
    if (editIdleMinutes !== (editUser.inactivityMinutes ?? 0)) updates.inactivityMinutes = editIdleMinutes;
    if (editPassword) updates.password = editPassword;
    if (!Object.keys(updates).length) return closeEdit();

    change.write({
      action: "update", id: editUser.id, name: editUser.username, body: updates,
      close: closeEdit, refuse: setEditError,
    });
  };

  const closeDelete = () => {
    change.dismiss("delete");
    setDeleteUser(null);
    setDeleteError(null);
  };

  const handleDelete = () => {
    if (!deleteUser || locked) return;
    setDeleteError(null);
    change.write({
      action: "delete", id: deleteUser.id, name: deleteUser.username,
      close: closeDelete, refuse: setDeleteError,
    });
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  if (!list.rows && list.status === "loading") {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 size={20} className="animate-spin text-[#6B7785]" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {change.notice}
      {!editUser && !deleteUser && listWarning}
      {!editUser && related.warning("Group assignments unavailable.", "groups")}
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Users size={16} className="text-primary" />
          <h2 className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">Users</h2>
        </div>
        <button
          onClick={() => {
            if (showCreateForm) return closeCreate();
            related.refresh();
            setShowCreateForm(true);
          }}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors"
        >
          <Plus size={12} />
          Add User
        </button>
      </div>

      {/* Create user form */}
      {showCreateForm && (
        <div className="bg-surface border border-[#2A3441] rounded-xl p-4 space-y-3">
          <h3 className="text-sm font-medium text-[#E6EDF3]">Create User</h3>

          <fieldset disabled={creating} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className="block text-[10px] text-[#6B7785] uppercase mb-1">Username</label>
                <input
                  type="text"
                  value={createUsername}
                  onChange={(e) => setCreateUsername(e.target.value)}
                  placeholder="username"
                  className="w-full px-3 py-2 text-sm bg-background border border-[#2A3441] rounded-lg text-[#E6EDF3] placeholder-[#6B7785] focus:outline-none focus:border-primary transition-colors"
                />
              </div>
              <div>
                <label className="block text-[10px] text-[#6B7785] uppercase mb-1">Password</label>
                <input
                  type="password"
                  value={createPassword}
                  onChange={(e) => setCreatePassword(e.target.value)}
                  placeholder="min 8 characters"
                  className="w-full px-3 py-2 text-sm bg-background border border-[#2A3441] rounded-lg text-[#E6EDF3] placeholder-[#6B7785] focus:outline-none focus:border-primary transition-colors"
                />
              </div>
              <div>
                <label className="block text-[10px] text-[#6B7785] uppercase mb-1">Role</label>
                <select
                  aria-label="Role"
                  value={createRole}
                  onChange={(e) => setCreateRole(e.target.value as "admin" | "user")}
                  className="w-full px-3 py-2 text-sm bg-background border border-[#2A3441] rounded-lg text-[#E6EDF3] focus:outline-none focus:border-primary transition-colors"
                >
                  <option value="user">User</option>
                  <option value="admin">Admin</option>
                </select>
                {createRole === "admin" && (
                  <p className="mt-1 text-[10px] text-[#6B7785]">Admins have full system-wide access and bypass tab permissions.</p>
                )}
              </div>
              <div>
                <label className="block text-[10px] text-[#6B7785] uppercase mb-1">Group</label>
                <select
                  aria-label="Group"
                  disabled={related.status !== "ready"}
                  value={createGroupId}
                  onChange={(e) => setCreateGroupId(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-background border border-[#2A3441] rounded-lg text-[#E6EDF3] focus:outline-none focus:border-primary transition-colors"
                >
                  <option value="">None (no tab access)</option>
                  {unavailableGroup(createGroupId) && <option value={createGroupId} disabled>Group unavailable — choose another</option>}
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>{g.name}</option>
                  ))}
                </select>
                {!createGroupId && createRole !== "admin" && (
                  <p className="mt-1 text-[10px] text-[#6B7785]">User will not have access to any tabs until assigned a group.</p>
                )}
              </div>
            </div>

            <SessionPolicyFields days={createSessionDays} idle={createIdleMinutes} onDays={setCreateSessionDays} onIdle={setCreateIdleMinutes} />
          </fieldset>
          {createError && (
            <p role="alert" className="text-xs text-[#EF4444]">{createError}</p>
          )}

          <div className="flex gap-2">
            <button
              onClick={handleCreate}
              disabled={locked || invalidSelection(createGroupId)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/20 text-primary hover:bg-primary/30 transition-colors disabled:opacity-50"
            >
              {creating && <Loader2 size={12} className="animate-spin" />}
              {readOnly ? "Demo preview · not saved" : "Create"}
            </button>
            <button
              onClick={closeCreate}
              className="px-3 py-1.5 text-xs font-medium rounded-lg text-[#6B7785] hover:text-[#9AA6B2] hover:bg-elevated/50 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* User list table */}
      <div className="bg-surface border border-[#2A3441] rounded-xl overflow-hidden">
        {!list.rows ? null : users.length === 0 ? (
          <div className="text-center py-8 text-[#6B7785] text-sm">No users found</div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[#2A3441]">
                <th className="text-left px-4 py-3 text-[10px] text-[#6B7785] uppercase font-semibold tracking-wider">User</th>
                <th className="text-left px-4 py-3 text-[10px] text-[#6B7785] uppercase font-semibold tracking-wider">Role</th>
                <th className="text-left px-4 py-3 text-[10px] text-[#6B7785] uppercase font-semibold tracking-wider">Group</th>
                <th className="text-left px-4 py-3 text-[10px] text-[#6B7785] uppercase font-semibold tracking-wider">Created</th>
                <th className="text-right px-4 py-3 text-[10px] text-[#6B7785] uppercase font-semibold tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#2A3441]/50">
              {users.map((u) => (
                <tr key={u.id} className="hover:bg-elevated/30 transition-colors">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      {u.role === "admin" ? (
                        <Shield size={14} className="text-primary shrink-0" />
                      ) : (
                        <User size={14} className="text-[#6B7785] shrink-0" />
                      )}
                      <span className="text-[#E6EDF3] font-medium">{u.username}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <span className={`text-xs px-2 py-0.5 rounded-full ${
                      u.role === "admin"
                        ? "bg-primary/20 text-primary"
                        : "bg-[#2A3441] text-[#9AA6B2]"
                    }`}>
                      {u.role}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-[#9AA6B2]">
                    {u.groupId ? (
                      getGroupName(u.groupId)
                    ) : (
                      <span className="text-[#6B7785] italic">No access</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-[#6B7785]">{formatDate(u.createdAt)}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1">
                      <button
                        onClick={() => openEditModal(u)}
                        className="p-1.5 rounded-lg text-[#6B7785] hover:text-primary hover:bg-primary/10 transition-colors"
                        disabled={change.lockedId === u.id || list.status !== "ready"}
                        title="Edit user"
                      >
                        <Pencil size={14} />
                      </button>
                      {!readOnly && (
                        <button
                          onClick={() => { closeDelete(); setDeleteUser(u); }}
                          className="p-1.5 rounded-lg text-[#6B7785] hover:text-[#EF4444] hover:bg-[#EF4444]/10 transition-colors"
                          disabled={change.lockedId === u.id || list.status !== "ready"}
                          title="Delete user"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Edit user modal */}
      {editUser && (
        <div role="dialog" aria-label="Edit user" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="bg-surface border border-[#2A3441] rounded-xl p-6 w-full max-w-md shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-[#E6EDF3]">Edit User: {editUser.username}</h3>
              <button
                onClick={closeEdit}
                className="text-[#6B7785] hover:text-[#E6EDF3] transition-colors"
              >
                <X size={18} />
              </button>
            </div>

            <fieldset disabled={saving} className="space-y-3">
              <div>
                <label className="block text-[10px] text-[#6B7785] uppercase mb-1">Role</label>
                <select
                  aria-label="Role"
                  value={editRole}
                  onChange={(e) => setEditRole(e.target.value as "admin" | "user")}
                  className="w-full px-3 py-2 text-sm bg-background border border-[#2A3441] rounded-lg text-[#E6EDF3] focus:outline-none focus:border-primary transition-colors"
                >
                  <option value="user">User</option>
                  <option value="admin">Admin</option>
                </select>
                {editRole === "admin" && (
                  <p className="mt-1 text-[10px] text-[#6B7785]">Admins have full system-wide access and bypass tab permissions.</p>
                )}
              </div>

              <div>
                <label className="block text-[10px] text-[#6B7785] uppercase mb-1">Group Assignment</label>
                <select
                  aria-label="Group assignment"
                  disabled={related.status !== "ready"}
                  value={editGroupId}
                  onChange={(e) => setEditGroupId(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-background border border-[#2A3441] rounded-lg text-[#E6EDF3] focus:outline-none focus:border-primary transition-colors"
                >
                  <option value="">None (no tab access)</option>
                  {unavailableGroup(editGroupId) && <option value={editGroupId} disabled>Group unavailable — choose another</option>}
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>{g.name}</option>
                  ))}
                </select>
                {!editGroupId && editRole !== "admin" && (
                  <p className="mt-1 text-[10px] text-[#6B7785]">User will not have access to any tabs.</p>
                )}
              </div>

              <div>
                <label className="block text-[10px] text-[#6B7785] uppercase mb-1">Reset Password</label>
                <input
                  type="password"
                  value={editPassword}
                  onChange={(e) => setEditPassword(e.target.value)}
                  placeholder="Leave blank to keep current"
                  className="w-full px-3 py-2 text-sm bg-background border border-[#2A3441] rounded-lg text-[#E6EDF3] placeholder-[#6B7785] focus:outline-none focus:border-primary transition-colors"
                />
              </div>

              <SessionPolicyFields days={editSessionDays} idle={editIdleMinutes} onDays={setEditSessionDays} onIdle={setEditIdleMinutes} />
            </fieldset>
            {related.warning("Group assignments unavailable.", "groups")}
            {listWarning}
            {editError && (
              <p role="alert" className="text-xs text-[#EF4444]">{editError}</p>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={closeEdit}
                className="px-4 py-2 text-xs font-medium rounded-lg text-[#6B7785] hover:text-[#9AA6B2] hover:bg-elevated/50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleEdit}
                disabled={locked || (editGroupId !== (editUser.groupId ?? "") && invalidSelection(editGroupId))}
                className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-primary/20 text-primary hover:bg-primary/30 transition-colors disabled:opacity-50"
              >
                {saving && <Loader2 size={12} className="animate-spin" />}
                {readOnly ? "Demo preview · not saved" : "Save Changes"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirmation modal */}
      {deleteUser && (
        <div role="dialog" aria-label="Delete user" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="bg-surface border border-[#2A3441] rounded-xl p-6 w-full max-w-sm shadow-2xl space-y-4">
            <h3 className="text-base font-semibold text-[#E6EDF3]">Delete User</h3>
            <p className="text-sm text-[#9AA6B2]">
              Are you sure you want to delete <span className="text-[#E6EDF3] font-medium">{deleteUser.username}</span>?
              This action cannot be undone.
            </p>

            {listWarning}
            {deleteError && (
              <p role="alert" className="text-xs text-[#EF4444]">{deleteError}</p>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={closeDelete}
                className="px-4 py-2 text-xs font-medium rounded-lg text-[#6B7785] hover:text-[#9AA6B2] hover:bg-elevated/50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleDelete}
                disabled={locked}
                className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-[#EF4444]/20 text-[#EF4444] hover:bg-[#EF4444]/30 transition-colors disabled:opacity-50"
              >
                {deleting && <Loader2 size={12} className="animate-spin" />}
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
