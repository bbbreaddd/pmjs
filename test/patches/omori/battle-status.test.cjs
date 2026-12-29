'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadPmjsRuntime, runModule } = require('../../helpers/runtime-context.cjs');

function fixture(reviewed = true) {
  const calls = [], mods = { valid: true };
  class Scene_Battle {}
  class Window_BattleStatus {
    constructor() {
      Object.assign(this, { width: 1, height: 1, padding: 18, opacity: 0, contents: { width: 1, height: 1 } });
    }
    drawItem(i) { calls.push(['draw', i]); return this.drawBasicArea(i); }
    drawBasicArea(i) { return i; }
    processStatusRefresh(i) {
      this.drawItem(i);
      calls.push(['complete', i]);
    }
    refresh() { calls.push('faces'); }
  }
  const scene = new Scene_Battle();
  const target = scene._statusWindow = new Window_BattleStatus();
  const context = loadPmjsRuntime({ Scene_Battle, SceneManager: { _scene: scene }, Window_BattleStatus,
    PMJS: { omori: { sourceIdentity: () => ({ reviewed, mods }) },
      methods: { matchesSource: () => true },
      optimizations: { install: d => d.install(), isEnabled: () => true, refuse() {} } } }, []);
  runModule(context, 'patches/omori/battle-status.js');
  return { target, calls, mods, scene, Window_BattleStatus };
}

test('invisible status rows still finish requests and refresh face windows', () => {
  const { target, calls, Window_BattleStatus } = fixture();
  target.processStatusRefresh(3);
  target.refresh();
  new Window_BattleStatus().processStatusRefresh(1);
  assert.deepEqual(calls, [['complete', 3], 'faces', ['draw', 1], ['complete', 1]]);
});

test('changed layout, target, painter or mod sources preserve ordinary drawing', () => {
  for (const change of [
    f => { f.target.width = 180; },
    f => { f.target.padding = 1; },
    f => { f.target.contents.height = 40; },
    f => { f.scene._statusWindow = null; },
    f => { f.target.drawActorHp = () => {}; },
    f => { f.mods.valid = false; }
  ]) {
    const f = fixture();
    change(f);
    assert.equal(f.target.drawItem(2), 2);
  }
  assert.equal(fixture(false).target.drawItem(3), 3);
});
