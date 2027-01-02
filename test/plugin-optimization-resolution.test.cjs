'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadPmjsRuntime, runModule } = require('./helpers/runtime-context.cjs');

const adapters = [
  ['yanfly/core-engine', 'YEP_CoreEngine', ['plugins.yanfly.core-native-text', 'plugins.yanfly.core-number-format']],
  ['yanfly/message-core', 'YEP_MessageCore', ['plugins.yanfly.message-word-wrap-measure']],
  ['yanfly/event-mini-label', 'YEP_EventMiniLabel', ['plugins.yanfly.event-mini-label']],
  ['yanfly/call-event', 'YEP_CallEvent', ['plugins.yanfly.call-event-maps']],
  ['yanfly/event-copier', 'YEP_EventCopier', ['plugins.yanfly.event-copier-preload']],
  ['yanfly/passive-auras', 'YEP_X_PassiveAuras', ['plugins.yanfly.passive-auras']],
  ['yanfly/slippery-tiles', 'YEP_SlipperyTiles', ['plugins.yanfly.slippery-tiles']],
  ['yanfly/visual-atb-gauge', 'YEP_X_VisualATBGauge', ['plugins.yanfly.enemy-atb-refresh']],
  ['yed/tiled', 'YED_Tiled', ['tilemap.yed-indexed-paint-loops', 'tilemap.yed-indexed-animation', 'tilemap.yed-reflection-sprites', 'tilemap.yed-half-tile']],
  ['olivia/horror-effects', 'Olivia_HorrorEffects', ['plugins.olivia.horror-effects']],
  ['terrax/lighting', 'Terrax_Lighting', ['terrax.native-lighting']],
];

for (const state of ['unloaded', 'failed', 'disabled', 'not discovered']) {
  test('shared plugin policy refuses an unavailable guest: ' + state, () => {
    const ctx = loadPmjsRuntime({ console: { log() {}, error() {} } });
    ctx.PMJS.plugins.registerOptimization('TestGuest', {
      id: 'test.guest', owner: 'test', fallback: 'original',
    });
    ctx.PMJS.plugins.snapshotEffectiveManifest(state === 'not discovered'
      ? [] : [{ name: 'TestGuest', status: state !== 'disabled' }]);
    if (state === 'failed') {
      assert.throws(() => ctx.PMJS.plugins.execute('TestGuest',
        () => { throw new Error('guest load failed'); }), /guest load failed/);
    }
    ctx.PMJS.plugins.finish();
    ctx.PMJS.optimizations.finalize();
    assert.equal(ctx.PMJS.optimizations.isEnabled('test.guest'), false);
    assert.match(ctx.PMJS.optimizations.reason('test.guest'),
      new RegExp('required guest plugin .* unavailable: ' + state));
  });
}

for (const policy of ['configuration', 'PMJS_DISABLE_OPT']) {
  test('shared plugin policy preserves disable policy when the guest is unavailable: ' + policy, () => {
    const ctx = loadPmjsRuntime({
      console: { log() {}, error() {} },
      PMJS_GAME_CONFIG: policy === 'configuration' ? { disableOptimizations: ['test.guest'] } : {},
      NativeHost: { runtime: { env: name => policy === 'PMJS_DISABLE_OPT' && name === 'PMJS_DISABLE_OPT' ? 'test.guest' : undefined } },
    });
    ctx.PMJS.plugins.registerOptimization('TestGuest', {
      id: 'test.guest', owner: 'test', fallback: 'original',
    });
    ctx.PMJS.plugins.snapshotEffectiveManifest([]);
    ctx.PMJS.plugins.finish();
    ctx.PMJS.optimizations.finalize();
    assert.equal(ctx.PMJS.optimizations.reason('test.guest'), 'disabled by ' + policy);
  });
}

function resolveAdapter(adapter, plugin) {
  const context = loadPmjsRuntime({ console: { log() {}, error() {} } });
  runModule(context, 'js/pmjs-plugins/' + adapter + '.js');
  const { plugins, optimizations } = context.PMJS;
  plugins.snapshotEffectiveManifest(plugin ? [{ name: plugin, status: true }] : []);
  if (plugin) plugins.execute(plugin, () => {});
  plugins.finish();
  optimizations.finalize();
  return optimizations;
}

for (const [adapter, plugin, ids] of adapters) {
  test(adapter + ' registers its guest dependency with the shared optimization registry', () => {
    const unavailable = resolveAdapter(adapter);
    const available = resolveAdapter(adapter, plugin);
    for (const id of ids) {
      assert.equal(unavailable.isEnabled(id), false);
      assert.match(unavailable.reason(id), /required guest plugin .* unavailable/);
      assert.equal(available.isEnabled(id), true);
    }
  });
}

test('successful guest resolution preserves enabled state and normalizes plugin names', () => {
  const ctx = loadPmjsRuntime({ console: { log() {}, error() {} } });
  ctx.PMJS.plugins.registerOptimization('Guest.js', {
    id: 'test.guest', owner: 'test', fallback: 'original guest method',
  });
  ctx.PMJS.plugins.snapshotEffectiveManifest([{ name: 'GUEST' }]);
  ctx.PMJS.plugins.execute('guest', () => {});
  assert.equal(ctx.PMJS.plugins.finish(), true);
  assert.equal(ctx.PMJS.plugins.finish(), false);
  ctx.PMJS.optimizations.finalize();
  assert.equal(ctx.PMJS.optimizations.reason('test.guest'), 'enabled');
  assert.throws(() => ctx.PMJS.plugins.registerOptimization('guest', {
    id: 'test.late', owner: 'test', fallback: 'original',
  }), /registration after resolution/);
});
