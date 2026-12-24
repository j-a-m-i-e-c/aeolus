import { useCallback, useRef, useState } from "react";
import { publishMqtt } from "../lib/api-client";

// The API acknowledges the publish call. It cannot confirm device delivery.
export function useManualPublish() {
  const inFlight = useRef(false);
  const revision = useRef(0);
  const [publishing, setPublishing] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);

  const edited = useCallback(() => { revision.current++; }, []);

  async function publish(topic: string, payload: string, onConfirmed: () => void) {
    if (inFlight.current || !topic.trim()) return;
    inFlight.current = true;
    const submitted = revision.current;
    setPublishing(true);
    setWarning(null);
    try {
      const receipt = await publishMqtt(topic, payload);
      if (receipt?.success !== true || receipt.topic !== topic.trim()) throw new Error("Unconfirmed publish");
      if (submitted === revision.current) onConfirmed();
    } catch {
      setWarning("Could not confirm the previous publish. Check delivery before sending again.");
    } finally {
      inFlight.current = false;
      setPublishing(false);
    }
  }

  return {
    publish, publishing, warning,
    pending: () => inFlight.current,
    edited,
  };
}
