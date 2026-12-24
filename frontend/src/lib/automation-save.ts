// A successful create starts at revision 1. An update advances the submitted
// If-Match revision exactly once. Only that receipt can retire a local draft.
export function isAutomationSaveReceipt(
  value: unknown, id: string | null, revision: number | null,
): value is { success: true; id: string; revision: number } {
  if (!value || typeof value !== "object" || !("success" in value) || value.success !== true ||
      !("id" in value) || typeof value.id !== "string" || !value.id.trim() ||
      !("revision" in value) || !Number.isSafeInteger(value.revision)) return false;
  if (id === null) return value.revision === 1;
  return value.id === id && revision !== null && revision >= 1 && value.revision === revision + 1;
}
