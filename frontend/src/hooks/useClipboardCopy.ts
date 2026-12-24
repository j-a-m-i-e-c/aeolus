import { useLayoutEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "../lib/clipboard";

// Keep values stable until the selection changes. A native clipboard write
// cannot be recalled, but it must never start a fallback after dismissal.
export function useClipboardCopy<Field extends string>(values: Record<Field, string> | null, clearFailureAfterMs?: number) {
  const [copied, setCopied] = useState<Field | null>(null);
  const [failed, setFailed] = useState<Field | null>(null);
  const [copying, setCopying] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useLayoutEffect(() => {
    setCopied(null);
    setFailed(null);
    setCopying(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
      clearTimeout(timer.current);
    };
  }, [values]);

  function copy(field: Field) {
    if (!values || pending.current) return;
    const attempt = new AbortController();
    pending.current = attempt;
    clearTimeout(timer.current);
    setCopied(null);
    setFailed(null);
    setCopying(true);
    copyTextToClipboard(values[field], attempt.signal).then(() => {
      if (attempt.signal.aborted) return;
      pending.current = null;
      setCopying(false);
      setCopied(field);
      timer.current = setTimeout(() => setCopied(null), 2000);
    }).catch(() => {
      if (attempt.signal.aborted) return;
      pending.current = null;
      setCopying(false);
      setFailed(field);
      if (clearFailureAfterMs) timer.current = setTimeout(() => setFailed(null), clearFailureAfterMs);
    });
  }

  return { copy, copied, copying, failed };
}
