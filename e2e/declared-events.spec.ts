import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test, expect, type APIResponse } from "@playwright/test";
import { API_URL, BACKEND_CONTAINER } from "./constants";
import { adminAuth, ensureAdmin, layoutRevision, projectRevision, withIfMatch } from "./helpers";

const broker = "aeolus-e2e-mosquitto";
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 45_000 }).trim();
const root = API_URL + "/api/automations";
const contracts = (value: object) => ({
  path: "contracts/events.json", content: JSON.stringify({ formatVersion: 1, ...value }),
});
const logic = (body: string) => ({
  path: "logic/index.ts", content: "export default async function run(context: EventContext) { " + body + " }",
});
const producerProject = (changed = false) => ({
  logicEntry: "logic/index.ts", uiEntry: null,
  files: [
    contracts({ publishes: [{ name: "tank.low", version: 1, schema: { type: "number", ...(changed ? { minimum: 0 } : {}) } }] }),
    logic('const result = events.emit("tank.low", 18); state.set("sent", result.dispatched);'),
  ],
});

async function checked(response: APIResponse) {
  expect(response.ok(), response.url() + " " + response.status()).toBeTruthy();
  return response;
}

test("approved local events reach a pane, broker copies never replay as trusted deliveries", async ({ request, page }) => {
  test.setTimeout(150_000);
  // global-setup guards the API. Also guard the actual containers before mutating them.
  for (const container of [BACKEND_CONTAINER, broker]) {
    let project: string;
    try {
      project = docker("inspect", "--format", '{{index .Config.Labels "com.docker.compose.project"}}', container);
    } catch (error) {
      test.skip(!process.env.CI, "Requires the disposable Docker stack");
      throw error;
    }
    expect(project).toBe("aeolus-e2e");
  }
  expect(docker("exec", BACKEND_CONTAINER, "printenv", "AEOLUS_E2E")).toBe("true");
  const auth = await adminAuth(request);
  const id = randomUUID();
  const created: string[] = [];
  async function create(label: string, triggerType: string, project: object, triggerTopic?: string) {
    const response = await checked(await request.post(root, { headers: auth, data: {
      name: label + id, triggerType, triggerTopic, project, ruleType: "script", enabled: true,
    } }));
    const ruleId: string = (await response.json()).id;
    created.push(ruleId);
    return ruleId;
  }
  const read = async (url: string) => (await checked(await request.get(url, { headers: auth }))).json();
  const state = (rule: string) => read(root + "/" + rule + "/state");
  const producer = await create("Tank", "none", producerProject());
  const topic = "aeolus/events/" + producer + "/tank.low";
  const publish = (...args: string[]) => docker("exec", broker, "mosquitto_pub", "-q", "1", "-t", topic, ...args);
  try {
    const consumer = await create("Gauge", "events", {
      logicEntry: "logic/index.ts", uiEntry: "ui/index.tsx",
      files: [
        contracts({ subscribes: [{ alias: "tank", event: "tank.low", version: 1 }] }),
        logic('state.set("count", Number(state.get("count") ?? 0) + 1); state.set("value", context.event?.alias + ":" + context.event?.payload);'),
        { path: "ui/index.tsx", content: 'export default function View(aeolus: CustomComponentProps) { return <div>{String(aeolus.read("value"))}</div>; }' },
      ],
    });
    // A separate legacy trigger proves the broker envelopes actually arrived.
    const witness = await create("Observer", "mqtt", {
      logicEntry: "logic/index.ts", uiEntry: null,
      files: [logic('state.set("seen", context.state.value);')],
    }, topic);
    const base = root + "/" + consumer;
    const subscriptions = base + "/event-subscriptions";
    const alias = subscriptions + "/tank";
    const current = async () => (await read(subscriptions)).aliases[0].subscription;
    const candidates = await read(API_URL + "/api/event-producers?event=tank.low&version=1");
    const expectedDigest = candidates.producers.find((p: { automationId: string }) => p.automationId === producer).digest;
    async function approve() {
      const previous = await current();
      const bound = await checked(await request.put(alias + "/binding", {
        headers: previous ? withIfMatch(auth, previous.revision) : { ...auth, "If-None-Match": "*" },
        data: { producerAutomationId: producer },
      }));
      await checked(await request.post(alias + "/approve", {
        headers: withIfMatch(auth, (await bound.json()).subscription.revision), data: { expectedDigest },
      }));
      expect((await current()).status).toBe("approved");
    }
    async function fire(sent: number, total: number) {
      const result = await checked(await request.post(root + "/" + producer + "/fire", { headers: auth, data: {} }));
      expect((await result.json()).success).toBe(true);
      expect((await state(producer)).sent).toBe(sent);
      await expect.poll(async () => (await state(consumer)).count).toBe(total);
    }
    const createdAt = new Date().toISOString();
    await checked(await request.put(API_URL + "/api/layout", {
      headers: withIfMatch(auth, await layoutRevision(request, auth)),
      data: {
        tabs: [{ id, name: "Tank events", icon: "code", order: 0, pinned: false, createdAt }],
        panes: [{ id: id + "-pane", tabId: id, x: 0, y: 0, w: 12, h: 24, createdAt,
          paneType: "automation", config: { ruleId: consumer, ruleName: "Gauge" + id } }],
      },
    }));
    await ensureAdmin(page);
    await page.goto("/tab/tank-events");
    await approve();
    await fire(1, 1);
    await expect.poll(async () => (await state(consumer)).value).toBe("tank:18");
    await expect(page.frameLocator('iframe[src*="sandbox.html"]').getByText("tank:18")).toBeVisible({ timeout: 20_000 });
    await checked(await request.patch(base + "/toggle", { headers: auth, data: { enabled: false } }));
    await fire(0, 1);
    await checked(await request.patch(base + "/toggle", { headers: auth, data: { enabled: true } }));
    await checked(await request.post(alias + "/withdraw", { headers: withIfMatch(auth, (await current()).revision) }));
    await fire(0, 1);
    await approve();
    function sendBrokerCopy(payload: number) {
      const eventId = randomUUID();
      publish(...(payload === 99 ? ["-r"] : []), "-m", JSON.stringify({
        schema: "aeolus.automation-event.v1", name: "tank.low", payload,
        meta: {
          eventId, traceId: eventId, timestamp: Date.now(), depth: 1,
          source: { kind: "automation", id: producer }, ruleId: producer, executionId: randomUUID(),
        },
      }));
    }
    // Leave a different live value in the observer so persisted state cannot
    // stand in for receiving the retained copy on resubscription.
    for (const payload of [99, 98]) {
      sendBrokerCopy(payload);
      await expect.poll(async () => (await state(witness)).seen).toBe(payload);
      expect((await state(consumer)).count).toBe(1);
    }
    // A fresh subscriber must see the stored copy before the backend restarts.
    const retained = docker("exec", broker, "mosquitto_sub", "-t", topic, "-C", "1", "-W", "5");
    expect(JSON.parse(retained).payload).toBe(99);
    docker("restart", BACKEND_CONTAINER);
    await expect.poll(async () => {
      try { return (await read(API_URL + "/api/health")).e2e; } catch { return false; }
    }, { timeout: 45_000 }).toBe(true);
    // Only the legacy observer should receive the retained message.
    await expect.poll(async () => (await state(witness)).seen, { timeout: 20_000 }).toBe(99);
    expect((await state(consumer)).count).toBe(1);
    await expect.poll(async () => {
      sendBrokerCopy(100);
      return (await state(witness)).seen;
    }, { timeout: 20_000, intervals: [500, 1000] }).toBe(100);
    expect((await current()).status).toBe("approved");
    expect((await state(consumer)).count).toBe(1);
    await fire(1, 2);
    await checked(await request.put(root + "/" + producer + "/project", {
      headers: withIfMatch(auth, await projectRevision(request, producer, auth)), data: producerProject(true),
    }));
    expect((await current()).status).toBe("stale");
    await fire(0, 2);
  } finally {
    publish("-r", "-n");
    for (const rule of created.reverse()) {
      await checked(await request.delete(root + "/" + rule, { headers: withIfMatch(auth, await projectRevision(request, rule, auth)) }));
    }
  }
});
