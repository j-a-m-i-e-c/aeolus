// frontend/src/components/mqtt/SecurityLevelSelector.tsx — Radio-card UI for MQTT security level selection

import { useEffect, useState } from "react";
import { Key, Shield, Unlock } from "lucide-react";
import { m as motion } from "framer-motion";
import {
  useMqttProvisioningStore,
  type SecurityLevel,
} from "../../store/mqtt-provisioning-store";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";

interface LevelOption {
  level: SecurityLevel;
  icon: typeof Unlock;
  title: string;
  description: string;
}

const LEVEL_OPTIONS: LevelOption[] = [
  {
    level: "open",
    icon: Unlock,
    title: "Open",
    description: "No broker login. Appropriate on a trusted/private LAN; never expose the broker port to an untrusted network.",
  },
  {
    level: "shared_password",
    icon: Key,
    title: "Shared Password",
    description: "One generated credential shared by all MQTT devices. Blocks anonymous connections.",
  },
  {
    level: "per_device",
    icon: Shield,
    title: "Per-Device",
    description: "Unique credential for each MQTT device, with independent revocation.",
  },
];

/** Modes that have active credentials which become inactive on switch */
const MODES_WITH_CREDENTIALS: SecurityLevel[] = [
  "shared_password",
  "per_device",
];

function getConfirmationMessage(currentLevel: SecurityLevel): string {
  if (currentLevel === "per_device") {
    return "Switching away from Per-Device mode will make existing per-device credentials inactive. Continue?";
  }
  if (currentLevel === "shared_password") {
    return "Switching away from Shared Password mode will make the shared credential inactive. Continue?";
  }
  return "";
}

export default function SecurityLevelSelector() {
  const readOnly = useReadOnlyDemo();
  const { level, setLevel, loading, brokerManagementAvailable } = useMqttProvisioningStore();
  const [failed, setFailed] = useState(false);
  const [previewLevel, setPreviewLevel] = useState<SecurityLevel>(level);

  useEffect(() => setPreviewLevel(level), [level]);
  const displayedLevel = readOnly ? previewLevel : level;

  const handleSelect = (newLevel: SecurityLevel) => {
    if (newLevel === displayedLevel || loading || failed) return;

    if (readOnly) {
      setPreviewLevel(newLevel);
      return;
    }
    if (!brokerManagementAvailable && newLevel !== "open") return;

    if (MODES_WITH_CREDENTIALS.includes(displayedLevel)) {
      const message = getConfirmationMessage(displayedLevel);
      if (!window.confirm(message)) return;
    }

    setLevel(newLevel).catch(() => setFailed(true));
  };

  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
      {failed && <p role="alert">Could not confirm the security level. Reopen MQTT Security to check the status.</p>}
      {LEVEL_OPTIONS.map(({ level: optionLevel, icon: Icon, title, description }) => {
        const isActive = optionLevel === displayedLevel;
        const needsBrokerManagement = !brokerManagementAvailable && optionLevel !== "open";
        const isDisabled = loading || failed || (needsBrokerManagement && !readOnly);

        return (
          <motion.button
            key={optionLevel}
            type="button"
            disabled={isDisabled}
            aria-pressed={isActive}
            onClick={() => handleSelect(optionLevel)}
            className={`relative flex flex-col items-start gap-2 p-4 rounded-xl border-2 transition-colors duration-200 text-left ${
              isActive
                ? "border-[#3BA4FF] bg-surface ring-1 ring-[#3BA4FF]/30"
                : "border-[#2A3441] bg-surface hover:border-[#3BA4FF]/40"
            } ${isDisabled ? "opacity-60 cursor-not-allowed" : "cursor-pointer"}`}
            whileHover={!isDisabled ? { y: -1 } : undefined}
            whileTap={!isDisabled ? { scale: 0.98 } : undefined}
            transition={{ duration: 0.15, ease: "easeOut" }}
          >
            <Icon
              size={20}
              className={isActive ? "text-[#3BA4FF]" : "text-[#6B7785]"}
            />
            <div className="flex flex-col gap-0.5">
              <span className="text-sm font-medium text-primary">{title}</span>
              <span className="text-xs text-secondary">{description}</span>
              {needsBrokerManagement && !readOnly && (
                <span className="text-xs font-medium text-amber-400">Broker management unavailable in this runtime</span>
              )}
              {readOnly && optionLevel !== level && isActive && (
                <span className="text-xs font-medium text-[#72B7E6]">Demo preview · not applied</span>
              )}
            </div>

            {isActive && (
              <motion.div
                className="absolute top-3 right-3 w-2 h-2 rounded-full bg-[#3BA4FF]"
                initial={{ scale: 0 }}
                animate={{ scale: 1 }}
                transition={{ duration: 0.2, ease: "easeOut" }}
              />
            )}
          </motion.button>
        );
      })}
    </div>
  );
}
