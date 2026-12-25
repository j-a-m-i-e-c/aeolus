// Optional companion for local showcase OR a permitted small-community deployment.
// Fetch RainViewer tile PNGs outside the Aeolus iframe, render them to a bounded
// geographic colour grid, publish one retained MQTT message containing four frames.
// The custom UI draws its own SVG. Never put radar URLs or images in the UI.
import net from 'node:net';
import { regionalRadarGrid } from './rainviewer-grid.mjs';
import { INDEX_URL, describeFetchError, selectFrames, tileCoordinates, tileURL } from './rainviewer-api.mjs';

const TOPIC = 'aeolus/local/radar/northern-rivers';
const INTERVAL_MS = 10 * 60_000;
const MAX_IMAGE_BYTES = 2_000_000;
const MAX_MESSAGE_BYTES = 57_000;

async function getBytes(request, url, maxBytes = MAX_IMAGE_BYTES) {
  let response;
  try {
    response = await request(url, { signal: AbortSignal.timeout(12_000), redirect: 'error',
      headers: { 'User-Agent': 'Aeolus-RegionalConditions/0.1 (+https://aeolus.com.au)' } });
  } catch (error) {
    throw new Error(describeFetchError(url, error));
  }
  if (!response.ok) throw new Error(`RainViewer request returned HTTP ${response.status}`);
  if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Oversized radar response');
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > maxBytes) throw new Error('Oversized radar response');
  return data;
}

async function loadFrame(request, frame) {
  const tiles = tileCoordinates();
  const entries = await Promise.all(tiles.map(async (tile) =>
    [`${tile.x},${tile.y}`, await getBytes(request, tileURL(frame.path, tile))]));
  const values = regionalRadarGrid(new Map(entries));
  return { capturedAt: frame.capturedAt, ...values };
}

async function publishMqtt(payload) {
  const { default: mqtt } = await import('mqtt');
  const client = mqtt.connect(process.env.MQTT_BROKER_URL || 'mqtt://127.0.0.1:1883', {
    username: process.env.MQTT_USERNAME, password: process.env.MQTT_PASSWORD,
    reconnectPeriod: 0, connectTimeout: 5000, protocolVersion: 5,
  });
  try {
    await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
    await new Promise((resolve, reject) => client.publish(TOPIC, payload, { qos: 1, retain: true },
      (error) => error ? reject(error) : resolve()));
  } finally { client.end(true); }
}

// One cache and in-flight guard per collector. Only the CLI owns the timer.
export function createCollector({ fetch: request, publish, now = Date.now, dryRun = false }) {
  const cached = new Map();
  let lastPublished = '';
  let running = false;

  async function collect() {
    const index = JSON.parse((await getBytes(request, INDEX_URL, 100_000)).toString('utf8'));
    const available = selectFrames(index, now());
    if (!available.length) throw new Error('No recent radar frames in RainViewer index');
    const keys = new Set(available.map((f) => f.capturedAt));
    for (const key of cached.keys()) if (!keys.has(key)) cached.delete(key);
    // One frame at a time to avoid unnecessary requests and keep third-party load low.
    // On first run backfill four frames, so the map animates immediately.
    for (const frame of available) {
      if (!cached.has(frame.capturedAt)) cached.set(frame.capturedAt, await loadFrame(request, frame));
    }
    const frames = available.map((f) => cached.get(f.capturedAt));
    const payload = JSON.stringify({ product: 'RAINVIEWER', frames });
    const bytes = Buffer.byteLength(payload);
    if (bytes > MAX_MESSAGE_BYTES) throw new Error('Radar MQTT message exceeds safety cap');
    if (payload === lastPublished) return undefined;
    if (!dryRun) await publish(payload);
    lastPublished = payload;
    return { frames, bytes };
  }

  return async function run() {
    if (running) return undefined;
    running = true;
    try { return await collect(); }
    finally { running = false; }
  };
}

if (import.meta.main) {
  // RainViewer is served from Germany, more than 250 ms away from Australia. When DNS
  // returns both an IPv4 and an IPv6 address, Node tries them in turn and gives each
  // connection attempt only 250 ms by default. On a Pi with no IPv6 route that cut the
  // IPv4 attempt off before its handshake finished, then failed IPv6 with ENETUNREACH,
  // and every fetch failed with ETIMEDOUT. Give each attempt 2.5 s; the whole request
  // is still bounded by the 12 s timeout below.
  net.setDefaultAutoSelectFamilyAttemptTimeout(2500);

  const once = process.argv.includes('--once');
  const dryRun = process.env.RAINVIEWER_DRY_RUN === '1';
  const collect = createCollector({ fetch, publish: publishMqtt, dryRun });
  async function run() {
    try {
      const result = await collect();
      if (!result) return;
      const { frames, bytes } = result;
      if (dryRun) {
        console.log(`RainViewer: ${frames.length} frames, ${frames.at(-1).occupied} cells in latest, ${bytes} bytes; dry run`);
      } else {
        console.log(`RainViewer: published ${frames.length} frames; latest ${new Date(frames.at(-1).capturedAt).toISOString()}`);
      }
    } catch (error) {
      console.error('RainViewer radar: ' + (error instanceof Error ? error.message : String(error)));
      if (once) process.exitCode = 1;
    }
  }

  await run();
  if (!once) setInterval(run, INTERVAL_MS);
}
