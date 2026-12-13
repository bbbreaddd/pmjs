'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPmjsRuntime, runModule } = require('../../helpers/runtime-context.cjs');
function fixture({ qualified = true, disabled = [], available = true } = {}) {
  const mods = { valid: true }, callbacks = [], refused = [], diagnostics = { diagnostics: () => ({}) };
  const owner = available ? { deferCreation(eligible) { callbacks.push(eligible); return diagnostics; } } : null;
  const context = loadPmjsRuntime({ PMJS: {
    omori: { sourceIdentity: () => ({ reviewed:qualified,digest: qualified ? '48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a' : 'unknown', mods }) },
    yedPriorityUpdates: owner, plugins: { yedReflectionSprites: owner },
    optimizations: { register() {}, isEnabled: id => !disabled.includes(id), refuse: id => refused.push(id) },
    phases: { on(_phase,_id,install) { install(); } }
  } }, []);
  runModule(context,'patches/omori/tiled-sprites.js');
  return { context, mods, callbacks, refused, diagnostics };
}
test('one source qualification configures both shared sprite lifecycles with live invalidation', () => {
  const h = fixture();assert.equal(h.callbacks.length,2);
  assert.equal(h.context.PMJS.omoriPriorityPool,h.diagnostics);
  assert.equal(h.context.PMJS.omoriReflectionSprites,h.diagnostics);
  assert.ok(h.callbacks.every(eligible => eligible()));
  h.mods.valid=false;assert.ok(h.callbacks.every(eligible => !eligible()));
});
test('unknown packages and missing shared lifecycles retain eager construction', () => {
  for(const options of [{qualified:false},{available:false}]) {
    const h=fixture(options);assert.equal(h.callbacks.length,0);assert.equal(h.refused.length,2);
    assert.equal(h.context.PMJS.omoriPriorityPool,undefined);
    assert.equal(h.context.PMJS.omoriReflectionSprites,undefined);
  }
});
test('construction policies can still be disabled independently', () => {
  const h=fixture({disabled:['omori.priority-pool']});assert.equal(h.callbacks.length,1);
  assert.equal(h.context.PMJS.omoriPriorityPool,undefined);
  assert.equal(h.context.PMJS.omoriReflectionSprites,h.diagnostics);
});

test('guest transform selection checks both map owners, live methods and source validity', () => {
  class Spriteset_Map { updateTransform() {} }
  class Scene_Map {
    constructor() { this._spriteset = new Spriteset_Map(); }
    updateTransform() {}
  }
  const mods = { valid: true };
  let guard;
  const context = loadPmjsRuntime({
    Scene_Map, Spriteset_Map,
    pmjsPixiRenderPreflight: { registerGuestMapTransforms(accept) { guard = accept; } },
    PMJS: {
      omori: { sourceIdentity: () => ({ reviewed: true, mods }) },
      plugins: {},
      optimizations: { register() {}, isEnabled: () => true, refuse() {} },
      phases: { on(_phase, _id, install) { install(); } }
    }
  }, []);
  runModule(context, 'patches/omori/tiled-sprites.js');
  const scene = new Scene_Map();
  assert.equal(guard(scene), true);
  assert.equal(guard({ _spriteset: scene._spriteset }), false);
  scene._spriteset.updateTransform = function() {};
  assert.equal(guard(scene), false);
  delete scene._spriteset.updateTransform;
  mods.valid = false;
  assert.equal(guard(scene), false);
});
