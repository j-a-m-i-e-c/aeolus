import type { Device } from "./types.js";

export function isReportTimeout(seconds: unknown): seconds is number {
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds >= 1 && seconds <= 31_536_000;
}

/** Calculate once for each REST response or Logic run. Never persist a status that ages. */
export function reportingSnapshot(device: Device, now: number) {
  const { reportTimeoutSeconds, lastReportAt } = device;
  if (reportTimeoutSeconds === undefined) return device;
  const reportingStatus = lastReportAt === undefined ? "no-report"
    : now - lastReportAt >= reportTimeoutSeconds * 1000 ? "overdue" : "reporting";
  return { ...device, reportingStatus };
}
