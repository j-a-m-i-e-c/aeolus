export const MAX_REPORT_TIMEOUT_SECONDS = 31_536_000;

export function isReportTimeout(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_REPORT_TIMEOUT_SECONDS;
}
