// frontend/src/pages/MqttSecurityPage.tsx — MQTT security level management page

import { useEffect, useLayoutEffect, useState } from "react";
import { useReadOnlyDemo } from "../hooks/useReadOnlyDemo";
import { useAuthStore } from "../store/auth-store";
import { Shield, Loader2 } from "lucide-react";
import { useMqttProvisioningStore } from "../store/mqtt-provisioning-store";
import SecurityLevelSelector from "../components/mqtt/SecurityLevelSelector";
import SharedPasswordPanel from "../components/mqtt/SharedPasswordPanel";
import DeviceCredentialList from "../components/mqtt/DeviceCredentialList";

export default function MqttSecurityPage() {
  const user = useAuthStore(state => state.user?.id);
  const preview = useReadOnlyDemo();
  return <SecuritySettings key={`${user}:${preview}`} preview={preview} />;
}

function SecuritySettings({ preview }: { preview: boolean }) {
  const { level, brokerManagementAvailable, fetchStatus, leavePanel, status,
    pendingChange, credentialWritePending, unconfirmedChange } = useMqttProvisioningStore();
  const [failed, setFailed] = useState(false);
  const [entered, setEntered] = useState(false);

  // The previous panel owns the cached snapshot until layout cleanup runs.
  // Never mount a credential list from the preceding user's final render.
  useLayoutEffect(() => {
    setEntered(true);
    return leavePanel;
  }, [leavePanel]);
  useEffect(() => {
    if (status === "idle" && !pendingChange && !credentialWritePending) {
      fetchStatus(preview).catch(() => setFailed(true));
    }
  }, [status, pendingChange, credentialWritePending, fetchStatus, preview]);

  if (entered && (status === "error" || failed)) {
    return (
      <div role="alert" className="space-y-3 rounded-xl border border-amber-500/30 p-4 text-sm text-amber-200">
        <p>{unconfirmedChange
          ? `Could not confirm ${unconfirmedChange}. The change may have been saved.`
          : "Could not load the MQTT security status."}</p>
        <p>Refresh the saved settings before making another change.</p>
        <button className="underline" onClick={() => {
          setFailed(false);
          fetchStatus(preview).catch(() => setFailed(true));
        }}>Refresh status</button>
      </div>
    );
  }

  if (!entered || status !== "ready") {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 size={20} className="animate-spin text-muted" />
        <span role="status" className="sr-only">{pendingChange ? "Updating MQTT security…" : "Loading MQTT security…"}</span>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <Shield size={18} className="text-primary" />
        <h1 className="text-lg font-semibold text-primary">MQTT Security</h1>
      </div>

      {unconfirmedChange && (
        <p role="status" className="text-sm text-amber-200">
          Showing saved settings. Live broker confirmation is unavailable for the previous {unconfirmedChange}.
        </p>
      )}

      <div className="bg-surface border border-border rounded-xl p-5">
        <SecurityLevelSelector />
      </div>

      {!brokerManagementAvailable && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
          This runtime is not connected to Aeolus&apos; managed Mosquitto configuration. The standard Docker Compose
          deployment includes this integration automatically.
        </div>
      )}

      {!preview && brokerManagementAvailable && level === "shared_password" && (
        <div className="bg-surface border border-border rounded-xl p-5">
          <SharedPasswordPanel />
        </div>
      )}

      {!preview && brokerManagementAvailable && level === "per_device" && (
        <div className="bg-surface border border-border rounded-xl p-5">
          <DeviceCredentialList />
        </div>
      )}
    </div>
  );
}
