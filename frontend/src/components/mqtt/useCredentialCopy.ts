import { useClipboardCopy } from "../../hooks/useClipboardCopy";

type Field = "username" | "password";

export function useCredentialCopy(credential: Record<Field, string> | null) {
  const { copy, copied, copying, failed } = useClipboardCopy(credential);
  return { copy, copied, copying, error: failed && `Could not copy ${failed}. Select the text and copy it manually.` };
}
