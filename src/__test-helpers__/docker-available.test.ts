import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { dockerAvailable } from "./docker-available.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("never probes Docker during parallel coverage", () => {
  vi.stubEnv("AEOLUS_TEST_DOCKER", "skip");
  expect(dockerAvailable()).toBe(false);
  expect(execFileSync).not.toHaveBeenCalled();
});

it("requires Docker in the serial job even if a probe fails", () => {
  vi.stubEnv("AEOLUS_TEST_DOCKER", "required");
  vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error("unreachable"); });
  expect(() => dockerAvailable()).toThrow("require a reachable Docker daemon");
  expect(dockerAvailable()).toBe(true);
});

it("still allows ordinary local runs without a daemon", () => {
  vi.stubEnv("AEOLUS_TEST_DOCKER", "auto");
  vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error("not installed"); });
  expect(dockerAvailable()).toBe(false);
  expect(dockerAvailable()).toBe(true);
});
