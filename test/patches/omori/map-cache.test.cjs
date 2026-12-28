'use strict';

const {loadPmjsRuntime, runModule} = require('../../helpers/runtime-context.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');

function fixture(reviewed = true, count = () => 0) {
  class Scene_Map { createDisplayObjects() { return 37; } }
  const mods = {valid: true}, options = new WeakMap();
  const c = loadPmjsRuntime({Scene_Map});
  c.PMJS.pixi4 = {
    activeBitmapCaches: count,
    getStageRenderOptions: scene => options.get(scene),
    setStageRenderOptions: (scene, value) => options.set(scene, value)
  };
  c.PMJS.omori = {sourceIdentity: () => ({reviewed, mods})};
  runModule(c, 'patches/omori/map-cache.js');
  c.PMJS.phases.emit('beforeBoot');
  return {Scene_Map, options, mods};
}

test('maps created during caching can resume empty cache traversal repeatedly', () => {
  let count = 1;
  const {Scene_Map, options} = fixture(true, () => count);
  const map = new Scene_Map();
  assert.equal(map.createDisplayObjects(), 37);
  const policy = options.get(map).bitmapCacheProducers;
  assert.equal(policy.nodes.length, 0);
  assert.equal(policy.valid(), false);
  for (count of [0, 2, 1, 0]) assert.equal(policy.valid(), count === 0);
});

test('unavailable tracking leaves the ordinary cache scan in place', () => {
  const {Scene_Map, options} = fixture(true, null);
  const map = new Scene_Map();
  map.createDisplayObjects();
  assert.equal(options.has(map), false);
});

test('unknown maps, changed mods and existing stage policies keep their own traversal', () => {
  for (const reviewed of [false, true]) {
    const {Scene_Map, options, mods} = fixture(reviewed);
    const map = new Scene_Map(), original = {worldState:'local'};
    options.set(map, original);
    map.createDisplayObjects();
    assert.equal(options.get(map), original);
    const second = new Scene_Map();
    second.createDisplayObjects();
    assert.equal(options.has(second), reviewed);
    if (reviewed) {
      mods.valid = false;
      assert.equal(options.get(second).bitmapCacheProducers.valid(), false);
    }
  }
});
