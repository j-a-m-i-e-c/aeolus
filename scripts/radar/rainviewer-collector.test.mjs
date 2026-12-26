import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INDEX_URL, TILE_HOST } from './rainviewer-api.mjs';
import { createCollector } from './rainviewer-collector.mjs';
import { pngAt } from './rainviewer-tile.fixture.mjs';

const start = 1_800_000_000_000;
const tick = 10 * 60_000;
const tile = pngAt();
function index(...times) {
  const past = times.map(at => ({ time: at / 1000, path: '/v2/radar/' + at }));
  return Response.json({ host: TILE_HOST, radar: { past } });
}

test('backfills four frames, suppresses unchanged snapshots and fetches only new tiles', async () => {
  let now = start;
  const tiles = [];
  const sent = [];
  const run = createCollector({
    now: () => now,
    fetch: async url => {
      if (url === INDEX_URL) return index(now, now - tick, now - 2 * tick, now - 3 * tick);
      tiles.push(url);
      return new Response(tile);
    },
    publish: payload => sent.push(JSON.parse(payload)),
  });
  await run();
  await run();
  assert.equal(tiles.length, 8);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].product, 'RAINVIEWER');
  assert.deepEqual(sent[0].frames.map(f => f.capturedAt), [start - 3 * tick, start - 2 * tick, start - tick, start]);
  assert.equal(Buffer.from(sent[0].frames[0].grid, 'base64').length, 6400);

  now += tick;
  await run();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].frames.slice(0, 3), sent[0].frames.slice(1));
  assert.equal(sent[1].frames[3].capturedAt, now);
  assert.equal(tiles.length, 10);
  for (const url of tiles.slice(-2)) assert.ok(url.startsWith(TILE_HOST + '/v2/radar/' + now + '/'));
});

test('checks freshness when the index arrives and skips overlapping polls', async () => {
  const pending = Promise.withResolvers();
  let now = start;
  let requests = 0;
  const run = createCollector({
    now: () => now,
    fetch: () => { requests++; return pending.promise; },
    publish: () => assert.fail('no stale snapshot'),
  });
  const active = run();
  const overlap = run();
  assert.equal(requests, 1);
  now += 1;
  pending.resolve(index(start - 120 * 60_000));
  await assert.rejects(active, /No recent radar frames/);
  await overlap;
  assert.equal(requests, 1);
});

test('a failed tile leaves the snapshot unpublished and the next cycle can complete it', async () => {
  const sent = [];
  let tiles = 0;
  const run = createCollector({
    now: () => start,
    fetch: async url => {
      if (url === INDEX_URL) return index(start - tick, start);
      tiles++;
      return tiles === 4 ? new Response(null, { status: 503 }) : new Response(tile);
    },
    publish: payload => sent.push(JSON.parse(payload)),
  });
  await assert.rejects(run(), /HTTP 503/);
  assert.equal(sent.length, 0);
  await run();
  assert.equal(tiles, 6);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].frames.map(f => f.capturedAt), [start - tick, start]);
});

test('a failed publish stays eligible until delivery succeeds, then duplicates stop', async () => {
  const attempts = [];
  const run = createCollector({
    now: () => start,
    fetch: async url => url === INDEX_URL ? index(start) : new Response(tile),
    publish: async payload => {
      attempts.push(payload);
      if (attempts.length === 1) throw new Error('broker unavailable');
    },
  });
  await assert.rejects(run(), /broker unavailable/);
  await run();
  await run();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], attempts[0]);
});

test('dry run measures the prepared snapshot without contacting MQTT', async () => {
  const run = createCollector({
    dryRun: true,
    now: () => start,
    fetch: async url => url === INDEX_URL ? index(start) : new Response(tile),
    publish: () => assert.fail('unexpected publish'),
  });
  const { frames, bytes } = await run();
  assert.equal(frames.length, 1);
  assert.equal(bytes, Buffer.byteLength(JSON.stringify({ product: 'RAINVIEWER', frames })));
  assert.equal(await run(), undefined);
});

test('rejects an oversized index from either the declared or actual length before decoding', async () => {
  for (const response of [
    new Response('{}', { headers: { 'content-length': '100001' } }),
    new Response(' '.repeat(100001), { headers: { 'content-length': '2' } }),
  ]) {
    const run = createCollector({ fetch: () => response, publish: () => assert.fail('unexpected publish') });
    await assert.rejects(run(), /Oversized radar response/);
  }
});
