'use strict';

const { loadPmjsRuntime, runModule } = require('../../helpers/runtime-context.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');

function fixture(enabled = true) {
  const options = new WeakMap();
  class Scene_Battle {
    createDisplayObjects(value) { this.created = value; return value; }
  }
  const original = Scene_Battle.prototype.createDisplayObjects;
  const context = loadPmjsRuntime({
    console: { log() {}, error() {} }, Scene_Battle,
    PMJS_GAME_CONFIG: enabled ? {} : { disableOptimizations: ['omori.battle-pixi-transforms'] },
  });
  context.PMJS.pixi4 = {
    getStageRenderOptions: scene => options.get(scene),
    setStageRenderOptions: (scene, value) => options.set(scene, { ...value }),
  };
  runModule(context, 'patches/omori/battle-pixi-transforms.js');
  context.PMJS.phases.emit('afterGuestPlugins');
  context.PMJS.optimizations.finalize();
  return { Scene_Battle, original, options, pmjs: context.PMJS };
}

test('battle rendering selects authored Pixi transforms after display construction', () => {
  const f = fixture(), scene = new f.Scene_Battle();
  assert.equal(scene.createDisplayObjects(42), 42);
  assert.equal(scene.created, 42);
  assert.deepEqual(f.options.get(scene), { worldState: 'pixi', plainSpriteSegments: false });
});

test('battle transform selection preserves another stage policy and its ownership', () => {
  const f = fixture(), scene = new f.Scene_Battle();
  const existing = { worldState: 'native', plainSpriteSegments: false };
  f.options.set(scene, existing);
  scene.createDisplayObjects(1);
  assert.equal(f.options.get(scene), existing);
});

test('reviewed battles resume the empty cache path after live caches are released', () => {
  const { Scene_Battle, pmjs, options } = fixture();
  let count = 1;
  const mods = { valid: true };
  pmjs.pixi4.activeBitmapCaches = () => count;
  pmjs.omori = { sourceIdentity: () => ({ reviewed: true, mods }) };
  const scene = new Scene_Battle();
  scene._actorCommandWindow = {};
  scene.createDisplayObjects();
  const { bitmapCacheProducers: policy, canCullWindow } = options.get(scene);
  assert.equal(canCullWindow(scene._actorCommandWindow), true);
  assert.equal(canCullWindow({}), false);
  assert.equal(policy.nodes.length, 0);
  assert.equal(policy.valid(), false);
  for (count of [0, 2, 1, 0]) assert.equal(policy.valid(), count === 0);
  mods.valid = false;
  assert.equal(policy.valid(), false);
  assert.equal(canCullWindow(scene._actorCommandWindow), false);
});

test('unknown battle writers retain the full scan and authored Pixi transforms', () => {
  const { Scene_Battle, pmjs, options } = fixture();
  class CustomBattle extends Scene_Battle {}
  pmjs.pixi4.activeBitmapCaches = () => 0;
  for (const scene of [new Scene_Battle(), new CustomBattle()]) {
    pmjs.omori = { sourceIdentity: () => ({ reviewed: scene instanceof CustomBattle }) };
    scene.createDisplayObjects();
    assert.deepEqual(options.get(scene), { worldState: 'pixi', plainSpriteSegments: false });
  }
});

test('disabled battle transform optimization leaves display construction unchanged', () => {
  const f = fixture(false);
  assert.equal(f.Scene_Battle.prototype.createDisplayObjects, f.original);
  const scene = new f.Scene_Battle();
  assert.equal(scene.createDisplayObjects(42), 42);
  assert.equal(f.options.has(scene), false);
});
