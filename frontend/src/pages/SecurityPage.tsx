// frontend/src/pages/SecurityPage.tsx — Unified Security page with section tabs

import { useState } from "react";
import { Network, Shield, Users } from "lucide-react";
import { useAuthStore } from "../store/auth-store";
import { PUBLIC_DEMO } from "../lib/env";
import { AutomationNetworking } from "./AutomationNetworking";
import MqttSecurityPage from "./MqttSecurityPage";
import { AccountManagement } from "./UsersPage";

type SecuritySection = "mqtt" | "users" | "networking";

const SECTIONS: { id: SecuritySection; label: string; icon: typeof Shield }[] = [
  { id: "users", label: "Users & Groups", icon: Users },
  { id: "mqtt", label: "MQTT", icon: Shield },
  { id: "networking", label: "Automation networking", icon: Network },
];

export default function SecurityPage() {
  const user = useAuthStore((s) => s.user);
  const isAdmin = user?.role === "admin";
  const canManageNetworking = isAdmin && !PUBLIC_DEMO;
  const [activeSection, setActiveSection] = useState<SecuritySection>("users");

  // Public-demo sessions get a read-only view of the security model; the
  // underlying pages render without mutating controls (useReadOnlyDemo) and the
  // backend serves the reads scrubbed (real usernames/credentials masked).
  if (!isAdmin && !PUBLIC_DEMO) {
    return (
      <div className="flex items-center justify-center h-full min-h-[60vh]">
        <div className="text-[#6B7785] text-sm">Access denied — admin only</div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Page header */}
      <div>
        <h1 className="text-2xl font-bold text-[#E6EDF3] mb-1">Security</h1>
        <p className="text-sm text-secondary">
          {canManageNetworking ? "Manage dashboard access, MQTT security and automation networking."
            : "Manage dashboard access and MQTT broker authentication."}
        </p>
        {PUBLIC_DEMO && !isAdmin && <p className="mt-1 text-xs text-[#72B7E6]">Public demo: open the editors and change fields freely. Account, group and broker changes cannot be saved.</p>}
      </div>

      {/* Section tabs */}
      <div className="flex flex-wrap gap-1 border-b border-[#2A3441]">
        {SECTIONS.filter(section => section.id !== "networking" || canManageNetworking).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            aria-pressed={activeSection === id}
            onClick={() => setActiveSection(id)}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium transition-colors relative ${
              activeSection === id
                ? "text-[#E6EDF3]"
                : "text-[#6B7785] hover:text-[#9AA6B2]"
            }`}
          >
            <Icon size={15} />
            {label}
            {activeSection === id && (
              <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-[#3BA4FF] rounded-full" />
            )}
          </button>
        ))}
      </div>

      {/* Section content */}
      {activeSection === "networking" && canManageNetworking && <AutomationNetworking key={user.id} />}
      {activeSection === "mqtt" && <MqttSecurityPage />}
      {activeSection === "users" && (
        <div className="space-y-8">
          <AccountManagement />
        </div>
      )}
    </div>
  );
}
