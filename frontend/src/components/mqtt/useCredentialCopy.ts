import { useLayoutEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "../../lib/clipboard";

type Field = "username" | "password";

export function useCredentialCopy(credential: Record<Field, string> | null) {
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
  }, [credential]);

  function copy(field: Field) {
    if (!credential || pending.current) return;
    const attempt = new AbortController();
    pending.current = attempt;
    clearTimeout(timer.current);
    setCopied(null);
    setFailed(null);
    setCopying(true);
    copyTextToClipboard(credential[field], attempt.signal).then(() => {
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
    });
  }

  return { copy, copied, copying, error: failed && `Could not copy ${failed}. Select the text and copy it manually.` };
}
