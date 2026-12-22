import type { Config, Definition } from "./index.js";

/** For deterministic simulated transports only. Never sends a command. */
export async function checkPollingFixture(definition: Definition, config: Config): Promise<void> {
  if (definition.validate(config).length) throw new Error("Invalid fixture config");
  async function sample(instanceId: string) {
    const session = definition.create({ instanceId, config: structuredClone(config) });
    try {
      await session.connect();
      const aborted = AbortSignal.abort();
      try {
        await session.discover(aborted);
        throw new Error("Discovery ignored cancellation");
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) throw error;
      }
      const readings = await session.discover(new AbortController().signal);
      const keys = new Set<string>();
      for (const reading of readings) {
        if (!reading.key.trim() || keys.has(reading.key)) throw new Error("Invalid fixture keys");
        keys.add(reading.key);
        if (reading.access === "control" && (!reading.actions.length || typeof reading.execute !== "function")) {
          throw new Error("Missing control contract");
        }
      }
      if (!keys.size || session.health().status !== "connected") throw new Error("Fixture unavailable");
      return JSON.stringify([...keys].sort());
    } finally {
      try { await session.disconnect(); } finally { await session.dispose(); }
    }
  }
  const first = await sample("alpha");
  if (await sample("beta") !== first || await sample("alpha") !== first) {
    throw new Error("Expected stable local keys for identical simulated devices");
  }
}
