import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pngAt } from './rainviewer-tile.fixture.mjs';
import { REGION, tileCoordinates, tilePoint } from './rainviewer-api.mjs';
import { regionalRadarGrid } from './rainviewer-grid.mjs';

test('coloured RainViewer tile pixels land in the proper region on the SVG grid', () => {
  const target = tilePoint(153.1,-28.8);
  const px = Math.floor((target.x-Math.floor(target.x))*512);
  const py = Math.floor((target.y-Math.floor(target.y))*512);
  const tiles = new Map(tileCoordinates(REGION).map((t)=>[`${t.x},${t.y}`, pngAt(t.x===Math.floor(target.x)&&t.y===Math.floor(target.y) ? {px,py}:null)]));
  const grid = regionalRadarGrid(tiles);
  assert.deepEqual(grid.bounds, [152,-30.2,154.2,-27.7]);
  assert.deepEqual(grid.palette,['0b60ff']);
  assert.ok(grid.occupied>0 && grid.occupied<200);
  assert.equal(Buffer.from(grid.grid,'base64').length,6400);
  assert.throws(()=>regionalRadarGrid(new Map()), /Missing required radar tile/);
});
