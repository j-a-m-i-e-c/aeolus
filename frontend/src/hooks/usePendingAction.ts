import { useRef, useState } from "react";

// React may batch two submits before a disabled control reaches the DOM.
// Admit one action per mounted form or button, including during that gap.
export function usePendingAction() {
  const active = useRef(false);
  const [pending, setPending] = useState(false);

  function run(action: () => Promise<void>, reportError: (error: unknown) => void) {
    if (active.current) return;
    active.current = true;
    setPending(true);

    async function execute() {
      try {
        await action();
      } catch (error) {
        reportError(error);
      } finally {
        active.current = false;
        setPending(false);
      }
    }

    void execute();
  }

  return { pending, run };
}
