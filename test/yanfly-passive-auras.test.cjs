'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadPmjsRuntime, runModule } = require('./helpers/runtime-context.cjs');

function fixture(unknown) {
  class Game_BattlerBase {
    states() {}
    passiveStates() {}
    sortPassiveStates() {}
    getAuraStateTypeId(type) { this.calls++; return [type]; }
  }
  class Game_Actor extends Game_BattlerBase { passiveStatesRaw() {} }
  class Game_Enemy extends Game_BattlerBase { passiveStatesRaw() {} }
  const c = loadPmjsRuntime({
    Game_BattlerBase, Game_Actor, Game_Enemy,
    Yanfly: { APS: { Game_BattlerBase_states() {} } },
    DataManager: { isAuraState() {} },
    $dataStates: [null, { aura: { all: [], party: [8] } }, { aura: { all: [] } }]
  });
  // Supply the admitted method set independently of the plugin fingerprints.
  c.PMJS.methods.sourceMismatch = name => name === unknown ? { method: name } : null;
  runModule(c, 'js/pmjs-plugins/yanfly/passive-auras.js');
  c.PMJS.plugins.execute('YEP_X_PassiveAuras', () => {});
  c.PMJS.phases.emit('afterGuestPlugins');
  const actor = Object.assign(new Game_Actor(), { calls: 0, _states: [1], _passiveStatesRaw: [2] });
  return { actor, c };
}

test('empty aura queries read both live lists and return independent arrays', () => {
  const { actor, c } = fixture();
  const first = actor.getAuraStateTypeId('all');
  first.push(4);
  assert.equal(actor.getAuraStateTypeId('all').length, 0);
  assert.equal(actor.calls, 0);
  assert.deepEqual(actor.getAuraStateTypeId('party'), ['party']);
  c.$dataStates[2].aura.all.push(5);
  assert.deepEqual(actor.getAuraStateTypeId('all'), ['all']);
  actor._passiveStatesRaw = [];
  assert.equal(actor.getAuraStateTypeId('all').length, 0);
  actor._states.push(2);
  assert.deepEqual(actor.getAuraStateTypeId('all'), ['all']);
});

test('refresh and changed plugin methods run the original lookup', () => {
  const { actor } = fixture();
  actor._passiveStatesRaw = undefined;
  assert.deepEqual(actor.getAuraStateTypeId('all'), ['all']);
  actor._passiveStatesRaw = [];
  actor.states = () => [];
  assert.deepEqual(actor.getAuraStateTypeId('all'), ['all']);
  assert.deepEqual(fixture('sortPassiveStates').actor.getAuraStateTypeId('all'), ['all']);
});
