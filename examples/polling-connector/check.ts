import { checkPollingFixture } from "@aeolus/connector-sdk/testing";
import { example } from "./index.js";

const fixture = example(async () => { throw new Error("Unexpected write during discovery"); });
const config = { name: "Desk lamp", token: "dummy" };
await checkPollingFixture(fixture, config);

const session = fixture.create({ instanceId: "demo", config });
try {
  await session.connect();
  const readings = await session.discover(new AbortController().signal);
  console.log(session.health());
  for (const { key, state, actions } of readings) console.log(key, state, actions ?? []);
} finally {
  try { await session.disconnect(); } finally { await session.dispose(); }
}
