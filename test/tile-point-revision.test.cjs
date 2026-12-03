'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeHarness } = require('./helpers/scene-encoder-harness.cjs');
function fixture() {
  const { sandbox, makeTexture } = makeHarness();
  const layer = { pointsBuf: [0,0,0,0,16,16,0,0,0], textures: [makeTexture(32,32)], version: 0 };
  sandbox.PMJS.pixi4.tilePointRevision = target => target === layer ? layer.version : -1;
  const builds = [];
  sandbox.NativeHost.render.createTileLayer = points => { builds.push(Array.from(points)); return builds.length; };
  return { sandbox, layer, builds, makeTexture, draw: () => sandbox.ensureNativeRectTileLayer(layer) };
}
test('unchanged admitted revisions reuse geometry, changed revisions rebuild changed coordinates', () => {
  const { layer, draw, builds } = fixture();
  draw();
  draw(); assert.equal(builds.length, 1);
  layer.pointsBuf[0] = 16; layer.version++;
  draw(); assert.equal(builds.length, 2); assert.equal(builds[1][0], 16);
});
test('declined providers and replacement arrays preserve coordinate comparison', () => {
  const { layer, draw, builds } = fixture();
  draw(); layer.version = -1;
  layer.pointsBuf[0] = 8; draw(); assert.equal(builds[1][0], 8);
  layer.version = 0; layer.pointsBuf = layer.pointsBuf.slice(); layer.pointsBuf[0] = 16;
  draw(); assert.equal(builds[2][0], 16);
});
test('binding replacement is checked independently of coordinate revisions', () => {
  const { sandbox, layer, draw, builds } = fixture();
  draw();
  layer.textures[0] = { baseTexture: { source: { _nativeImage: { handle: 999, width: 32, height: 32 } } } };
  draw(); assert.equal(builds.length, 2);
  assert.ok(sandbox.PMJS.pixi4.tilePointRevision(layer, layer.pointsBuf) >= 0);
});

test('legacy composite overflow selects the last atlas without changing authored points', () => {
  for (const bulk of [false, true]) {
    const { sandbox, layer, builds, makeTexture, draw } = fixture();
    const enabled = sandbox.PMJS.optimizations.isEnabled;
    sandbox.PMJS.optimizations.isEnabled = name => name === 'tilemap.bulk-layer-transfer' ? bulk : enabled(name);
    layer.textures = Array.from({ length: 16 }, () => makeTexture(32, 32));
    layer.parent = { texPerChild: 16, children: [layer, {}] };
    layer.pointsBuf = [0,0,0,0,16,16,0,0,15, 32,64,16,0,16,16,0,0,16, 0,0,32,0,16,16,0,0,19];
    const authored = layer.pointsBuf.slice();
    draw();
    assert.deepEqual([builds[0][8], builds[0][17], builds[0][26]], [15, 12, 15]);
    assert.deepEqual(layer.pointsBuf, authored);
    draw();
    assert.equal(builds.length, 1);
  }
});

test('composite changes invalidate cached atlas selection without point changes', () => {
  const { layer, builds, makeTexture, draw } = fixture();
  layer.textures = Array.from({ length: 16 }, () => makeTexture(32, 32));
  layer.pointsBuf[8] = 16;
  const composite = layer.parent = { texPerChild: 16, children: [layer] };
  draw(); assert.equal(builds.at(-1)[8], 16);
  composite.children.push({});
  draw(); assert.equal(builds.length, 2); assert.equal(builds.at(-1)[8], 12);
  composite.children.reverse();
  draw(); assert.equal(builds.length, 3); assert.equal(builds.at(-1)[8], 16);
  composite.children.reverse();
  draw(); assert.equal(builds.at(-1)[8], 12);
  composite.texPerChild = 4;
  draw(); assert.equal(builds.at(-1)[8], 16);
  layer.parent = { texPerChild: 16, children: [layer, {}] };
  draw(); assert.equal(builds.at(-1)[8], 12);
  layer.parent = null;
  draw(); assert.equal(builds.at(-1)[8], 16);
  assert.equal(layer.pointsBuf[8], 16);
});
