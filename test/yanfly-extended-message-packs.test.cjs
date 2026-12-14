'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { loadPmjsRuntime } = require('./helpers/runtime-context.cjs');

const adapter = fs.readFileSync(require.resolve('../js/pmjs-plugins/yanfly/extended-message-packs.js'), 'utf8');
const plugin = 'YEP_X_ExtMesPack2';
const id = 'plugins.yanfly.yep_x_extmespack2-plain-text';
const source = String.raw`
Window_Base.prototype.convertItemQuantitiesCodes = function(text) {
  passes++;
  return text.replace(/\x1bQI\[(\d+)\]/gi, (_, id) => 'item ' + id);
};
Window_Base.prototype.convertEnemyParameterCodes = function(text) {
  if (!$gameParty.inBattle()) return text;
  enemyPasses++;
  return text.replace(/\x1bEHP\[1\]/gi, '42');
};
Window_Base.prototype.convertActorParameterCodes = function(text) {
  passes++;
  return text.replace(/\x1bALVL\[1\]/gi, '19');
};
Window_Base.prototype.convertColorCompare = function(text) {
  passes++;
  return text;
};
Window_Base.prototype.convertCaseText = function(text) {
  passes++;
  return text;
};
`;
const fingerprint = crypto.createHash('sha256').update(source).digest('hex');

function load({ input = source, disabled = false } = {}) {
  const ctx = loadPmjsRuntime({
    __pmjsBuiltinRequire: require,
    PMJS_GAME_CONFIG: { disableOptimizations: disabled ? [id] : [] }
  });
  vm.runInContext(`
    function Window_Base() {}
    var passes = 0, enemyPasses = 0, battleReads = 0, inBattle = true;
    var $gameParty = { inBattle() { battleReads++; return inBattle; } };
  `, ctx);
  vm.runInContext(adapter.replace('20bb275cd21d77eb5cdfe9fb5430338c4197d215528c9daf6ebf3ce66cd1c70b', fingerprint), ctx);
  ctx.PMJS.phases.emit('beforePlugins');
  const c = ctx.PMJS.plugins;
  c.snapshotEffectiveManifest([{ name: plugin, status: true }]);
  c.execute(plugin, () => c.loadScript(plugin, plugin + '.js', transform => {
    vm.runInContext(transform ? transform(input) : input, ctx);
  }));
  c.finish();
  return ctx;
}

test('recognized pack skips plain-text replacement while retaining codes and battle-state reads', () => {
  const ctx = load({ input: source.replace(/\n/g, '\r\n') });
  const window = new ctx.Window_Base();
  for (const name of ['convertItemQuantitiesCodes', 'convertActorParameterCodes',
    'convertEnemyParameterCodes', 'convertColorCompare', 'convertCaseText']) {
    assert.equal(window[name]('plain text'), 'plain text');
    assert.equal(window[name]('\x1bC[2]\x1bN[1]'), '\x1bC[2]\x1bN[1]');
  }
  assert.equal(ctx.passes, 0);
  assert.equal(ctx.enemyPasses, 0);
  assert.equal(ctx.battleReads, 2);
  assert.equal(window.convertItemQuantitiesCodes('\x1bqi[2]'), 'item 2');
  assert.equal(window.convertItemQuantitiesCodes(new String('boxed')), 'boxed');
  assert.equal(window.convertActorParameterCodes('\x1bC[2]\x1bAlVl[1]'), '\x1bC[2]19');
  assert.equal(ctx.passes, 3);
  assert.equal(window.convertEnemyParameterCodes('\x1behp[1]'), '42');
  ctx.inBattle = false;
  assert.equal(window.convertEnemyParameterCodes('\x1bEHP[1]'), '\x1bEHP[1]');
  assert.equal(ctx.enemyPasses, 1);
  assert.equal(ctx.battleReads, 4);
});

test('an incomplete escape code preserves the previous regular expression match', () => {
  const ctx = load();
  assert.equal(vm.runInContext(String.raw`
    /previous/.test('previous');
    new Window_Base().convertActorParameterCodes('\x1bALVL');
    RegExp.lastMatch;
  `, ctx), 'previous');
});

test('disabled and unrecognized packs retain the authored method', () => {
  for (const options of [{ disabled: true }, { input: source + '// custom pack' }]) {
    const ctx = load(options);
    assert.equal(new ctx.Window_Base().convertItemQuantitiesCodes('plain text'), 'plain text');
    assert.equal(ctx.passes, 1);
    assert.equal(ctx.PMJS.optimizations.isEnabled(id), false);
  }
});
