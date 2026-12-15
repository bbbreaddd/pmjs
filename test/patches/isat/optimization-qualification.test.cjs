'use strict';

const { loadPmjsRuntime } = require('../../helpers/runtime-context.cjs');

const installPatch = require('./test-fixtures/install-patch.cjs');
const assert = require('node:assert/strict');
const test = require('node:test');
const methodHash = require('./test-fixtures/method-hash.cjs')();

for (const name of ['choice-width', 'static-events', 'blank-characters', 'loop-recovery',
  'plain-word-measure', 'screen-effects']) {
  test(`${name} requires successful source qualification before inspecting methods`, () => {
    for (const qualification of [undefined, { verified: false }]) {
      const context = loadPmjsRuntime({
        console: { log() {}, error() {} },
        Bitmap: function() {},
      });
      if (qualification !== undefined) context.PMJS.isatSourceQualification = qualification;
      const unexpectedCheck = () => { throw Error('must qualify sources first'); };
      context.PMJS.methods.matchesSource = unexpectedCheck;
      context.PMJS.isatMethodHash = unexpectedCheck;
      installPatch(context, name);
      const refused = context.PMJS.optimizations.dump().filter(entry => entry.refusalReason);
      assert.equal(refused.length, 1);
      assert.match(refused[0].refusalReason, /unqualified/);
    }
  });
}

test('screen-effects refuses method lookalikes and retains authored side effects', () => {
  function Spriteset() {}
  let calls = 0;
  Spriteset.prototype.createScreenEffectFilters = function() {
    this._ase_blur_filter = this._ase_zblur_filter = this._ase_glow_filter =
      this._ase_wave_filter = this._ase_dist_filter = {};
    calls++;
  };
  Spriteset.prototype.updateScreenEffects = Spriteset.prototype.createScreenEffectFilters;
  Spriteset.prototype.update = function() { calls++; };
  const originals = { ...Spriteset.prototype };
  const context = loadPmjsRuntime({
    console: { log() {}, error() {} },
    Spriteset_Base: Spriteset,
  });
  context.PMJS.isatSourceQualification = { verified: true };
  context.PMJS.isatMethodHash = methodHash;
  installPatch(context, 'screen-effects');
  const refused = context.PMJS.optimizations.dump().filter(entry => entry.refusalReason);
  assert.equal(refused.length, 1);
  assert.deepEqual({ ...Spriteset.prototype }, originals);
  const spriteset = new Spriteset();
  for (const method of Object.keys(originals)) spriteset[method]();
  assert.equal(calls, Object.keys(originals).length);
});
