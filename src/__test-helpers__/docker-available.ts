import { execFileSync } from "node:child_process";

/** Leave Docker cases to the serial job, including in mixed SQLite/MQTT files. */
export function dockerAvailable(): boolean {
  if (process.env.AEOLUS_TEST_DOCKER === "skip") return false;
  try {
    execFileSync("docker", ["version"], { stdio: "pipe", timeout: 10_000 });
    return true;
  } catch (cause) {
    if (process.env.AEOLUS_TEST_DOCKER === "required") {
      throw new Error("Integration tests require a reachable Docker daemon", { cause });
    }
    return false;
  }
}
