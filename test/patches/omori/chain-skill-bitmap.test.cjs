'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../../../patches/omori/chain-skill-bitmap.js'), 'utf8');

function fixture(reviewed = true) {
  const calls = [];
  function Scene_Battle() {}
  function Window_ChainSkillList() {
    this.contents = { clear: () => calls.push('clear') };
    Object.assign(this, { y: 100, visible: true, openness: 255, _enabled: true,
      _chainInput: 'old', _skill: {}, pivot: { y: 0 }, skew: { y: 0 }, scale: { y: 1 } });
  }
  const window = Window_ChainSkillList.prototype;
  window.refresh = function() {
    if (this._enabled) this._chainInput = null;
    calls.push('ordinary');
  };
  window.updateTransform = () => calls.push('transform');
  window.drawBackgroundColor = () => calls.push('background');
  window.drawChainSkillTitle = () => calls.push('title');
  window.drawChainSkills = () => calls.push('choices');
  const scene = new Scene_Battle();
  scene.worldTransform = { b: 0, d: 1, ty: 0 };
  const target = scene._activeChainSkillWindow = new Window_ChainSkillList();
  target.parent = scene;
  function Window_BattleLog() {}
  Window_BattleLog.prototype.showChainSkillList = function(y) {
    target.refresh();
    assert.equal(target._chainInput, null);
    target.y = y;
  };
  Window_BattleLog.prototype.updateChainkSkillInput = function() {
    target._enabled = false;
    target._chainInput = 'up';
    target.refresh();
  };
  const PMJS = { omori: { sourceIdentity: () => ({ reviewed }) },
    optimizations: { install: definition => definition.install(), isEnabled: () => true, refuse() {} },
    methods: { matchesSource: () => true },
    pixi4: { getStageRenderOptions: () => ({ worldState: 'pixi' }) } };
  const context = vm.createContext({ PMJS, Window_ChainSkillList, Window_BattleLog, Scene_Battle,
    SceneManager: { _scene: scene }, BattleManager: { _activeChainSkillWindow: target }, Graphics: { height: 480 } });
  require('../../helpers/runtime-context.cjs').loadMethodsWithOverrides(context);
  vm.runInContext(source, context);
  return { calls, log: new Window_BattleLog(), target, scene };
}

test('offscreen refresh preserves input and draws before the first visible transform', () => {
  const { calls, log, target } = fixture();
  log.showChainSkillList(480);
  log.updateChainkSkillInput();
  assert.equal(target._chainInput, 'up');
  target.updateTransform();
  assert.deepEqual(calls, ['transform']);
  target.y = 100;
  target.updateTransform();
  target.updateTransform();
  assert.deepEqual(calls, ['transform', 'clear', 'background', 'title', 'choices', 'transform', 'transform']);
});

test('visible setup draws immediately and unreviewed setup retains ordinary refresh', () => {
  const visible = fixture();
  visible.log.showChainSkillList(100);
  assert.deepEqual(visible.calls, ['clear', 'background', 'title', 'choices']);
  const unreviewed = fixture(false);
  unreviewed.log.showChainSkillList(480);
  assert.deepEqual(unreviewed.calls, ['ordinary']);
});

test('a transformed battle that brings the list onscreen draws it', () => {
  const { calls, log, target, scene } = fixture();
  log.showChainSkillList(480);
  scene.worldTransform.ty = -40;
  target.updateTransform();
  assert.deepEqual(calls, ['clear', 'background', 'title', 'choices', 'transform']);
});
