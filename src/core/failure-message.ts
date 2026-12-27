// A rejected promise need not carry an Error. Never stringify an unknown
// rejection into the command record or let a throwing getter mask the failure.
export function failureMessage(reason: unknown, fallback: string): string {
  try {
    const message = (reason as { message?: unknown } | null | undefined)?.message;
    if (typeof message === "string" && message.length > 0) return message;
  } catch {
    // A connector may provide a custom error object.
  }
  return fallback;
}
