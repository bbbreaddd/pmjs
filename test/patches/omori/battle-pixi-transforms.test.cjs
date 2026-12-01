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
  return { Scene_Battle, original, options };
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

test('disabled battle transform optimization leaves display construction unchanged', () => {
  const f = fixture(false);
  assert.equal(f.Scene_Battle.prototype.createDisplayObjects, f.original);
  const scene = new f.Scene_Battle();
  assert.equal(scene.createDisplayObjects(42), 42);
  assert.equal(f.options.has(scene), false);
});
