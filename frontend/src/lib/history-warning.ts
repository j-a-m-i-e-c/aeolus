// No receipt, device identifiers or error text cross this boundary.
export const HISTORY_INCOMPLETE = "aeolus:history-incomplete";

export function checkCommandHistory(body: unknown): void {
  if (body && typeof body === "object" && "commandHistoryRecorded" in body && body.commandHistoryRecorded === false) {
    window.dispatchEvent(new Event(HISTORY_INCOMPLETE));
  }
}

/** Inspect only the result of an operator-initiated automation fire. */
export async function checkExecutionHistory(response: Response): Promise<boolean | undefined> {
  const body = await response.json();
  if (body?.historyRecorded === false) {
    window.dispatchEvent(new Event(HISTORY_INCOMPLETE));
  }
  return typeof body?.success === "boolean" ? body.success : undefined;
}
