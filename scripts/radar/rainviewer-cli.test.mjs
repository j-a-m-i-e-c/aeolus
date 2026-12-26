import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { INDEX_URL, TILE_HOST } from './rainviewer-api.mjs';
import { pngAt } from './rainviewer-tile.fixture.mjs';

const scenario = process.env.AEOLUS_RADAR_TEST_SCENARIO;
const broker = 'mqtt://127.0.0.1:1';

// Run the actual CLI. Preload this test in the child to supply a synthetic
// RainViewer frame and redirect the collector's MQTT import to the stub below.
function once(mode) {
  const result = spawnSync(process.execPath, ['--import', import.meta.url, 'rainviewer-collector.mjs', '--once'], {
    cwd: import.meta.dirname, encoding: 'utf8', timeout: 5000,
    env: {
      NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
      MQTT_BROKER_URL: broker, RAINVIEWER_DRY_RUN: mode === 'dry' ? '1' : '0',
      AEOLUS_RADAR_TEST_SCENARIO: mode,
    },
  });
  if (result.error) throw result.error;
  return result;
}

if (import.meta.main || !scenario) {
  test('--once waits for a retained QoS 1 publish and closes the client', () => {
    const { status, stdout, stderr } = once('success');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^opening\ncallback\nclosed\nRainViewer: published 1 frames;/);
  });

  test('--once reports publish failure, closes the client and exits unsuccessfully', () => {
    const { status, stdout, stderr } = once('failure');
    assert.equal(status, 1);
    assert.equal(stdout, 'opening\ncallback\nclosed\n');
    assert.match(stderr, /RainViewer radar: publish refused/);
  });

  test('--once closes a failed connection without attempting to publish', () => {
    const { status, stdout, stderr } = once('refused');
    assert.equal(status, 1);
    assert.equal(stdout, 'opening\nclosed\n');
    assert.match(stderr, /RainViewer radar: connection refused/);
  });

  test('--once dry run reports the decoded frame without opening a client', () => {
    const { status, stdout, stderr } = once('dry');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^RainViewer: 1 frames, 0 cells in latest, \d+ bytes; dry run\n$/);
  });

  test('--once identifies a timed-out index request and exits before publishing', () => {
    const { status, stdout, stderr } = once('timeout');
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /RainViewer radar: api\.rainviewer\.com: no answer within 12 s/);
  });
} else {
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'mqtt') return { url: import.meta.url, shortCircuit: true };
      return next(specifier, context);
    },
  });
  globalThis.fetch = async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (scenario === 'timeout') throw new DOMException('timeout', 'TimeoutError');
    if (url !== INDEX_URL) return new Response(pngAt());
    const frame = { time: Math.floor(Date.now() / 1000), path: '/v2/radar/current' };
    return Response.json({ host: TILE_HOST, radar: { past: [frame] } });
  };
}

export default {
  connect(url, options) {
    assert.equal(url, broker);
    assert.equal(options.protocolVersion, 5);
    assert.equal(options.reconnectPeriod, 0);
    console.log('opening');
    const client = new EventEmitter();
    client.publish = (topic, payload, flags, callback) => {
      assert.equal(topic, 'aeolus/local/radar/northern-rivers');
      assert.deepEqual(flags, { qos: 1, retain: true });
      assert.equal(JSON.parse(payload).frames.length, 1);
      setImmediate(() => {
        console.log('callback');
        callback(scenario === 'failure' ? new Error('publish refused') : null);
      });
    };
    client.end = force => { assert.equal(force, true); console.log('closed'); };
    queueMicrotask(() => {
      if (scenario === 'refused') client.emit('error', new Error('connection refused'));
      else client.emit('connect');
    });
    return client;
  },
};
