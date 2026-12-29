'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function fixture(schema = true) {
  const loading = new Map(), loaded = new Map();
  const scope = { Window_PartyCommand: function() {}, PMJS: { plugins: {
    interceptLoad() {},
    onLoading(name, owner, callback) { loading.set(name, callback); },
    onLoaded(name, owner, callback) {
      const previous = loaded.get(name);
      loaded.set(name, previous ? () => { previous(); callback(); } : callback);
    }
  } }, NativeHost: { runtime: { omoriBackports: schema ? { generalOptionsSchema: true } : {} } } };
  const context = vm.createContext(scope);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../../patches/omori/v1-compatibility.js'), 'utf8'), context);
  return { scope, context, loading, loaded };
}

test('Continue rebuilds missing save metadata from readable player slots without loading or rewriting them', () => {
  const f = fixture();
  const slots = new Map([[0, '{broken'], [1, 'healthy contents'], [2, 'damaged contents'], [44, 'hidden contents']]);
  const originalParty = {};
  const writes = [], reads = [];
  const title = { continued: false };
  const map = { displayName: 'Recovered location' };
  const contents = {
    system: { _framesOnSave: 600 }, screen: {}, timer: {}, switches: {}, variables: {},
    selfSwitches: {}, selfVariables: {}, actors: {}, party: {}, map: { mapId: () => 87 }, player: {}
  };
  f.scope.NativeHost.storage = { stat(name) {
    assert.ok(['file1.rpgsave', 'file6.rpgsave'].includes(name));
    return { mtimeMs: 12345 };
  } };
  f.scope.StorageManager = {
    exists: slot => slots.has(slot),
    localFilePath: slot => '/save/file' + slot + '.rpgsave',
    load(slot) { reads.push(slot); return slots.get(slot); }
  };
  f.scope.JsonEx = { parse(value) {
    if (value === 'healthy contents') return contents;
    throw new Error('invalid slot data');
  } };
  f.scope.Graphics = { frameCount: 17 };
  f.scope.$gameParty = originalParty;
  f.scope.$dataMap = null;
  f.scope.readGameBytes = name => {
    assert.equal(name, 'data/Map087.json');
    return Buffer.from(JSON.stringify(map));
  };
  f.scope.Buffer = Buffer;
  f.scope.gameReadPath = name => name;
  f.scope.writablePath = name => name.slice('/save/'.length);
  f.scope.Scene_Battle = function() {};
  f.scope.Scene_OmoriTitleScreen = function() {};
  f.scope.Scene_OmoriTitleScreen.prototype.commandContinue = function() { this.continued = true; };
  f.scope.console = { warn() {} };
  vm.runInContext('globalThis.DataManager = { loadGlobalInfo() { return JSON.parse(StorageManager.load(0)); } };', f.context);
  f.scope.DataManager.makeSavefileInfo = () => {
    assert.equal(f.scope.$gameParty, contents.party);
    assert.equal(f.scope.Graphics.frameCount, 600);
    return { actorData: { faceName: 'face', faceIndex: 0 }, location: f.scope.$dataMap.displayName };
  };
  f.scope.DataManager.saveGlobalInfo = index => {
    writes.push(index);
    slots.set(0, JSON.stringify(index));
  };

  f.loaded.get('GTP_OmoriFixes')();
  f.scope.Scene_OmoriTitleScreen.prototype.commandContinue.call(title);
  assert.equal(title.continued, true);
  assert.equal(f.scope.$gameParty, originalParty);
  assert.equal(f.scope.$dataMap, null);
  assert.equal(f.scope.Graphics.frameCount, 17);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0][1], {
    actorData: { faceName: 'face', faceIndex: 0 }, location: 'Recovered location', timestamp: 12345
  });
  assert.equal(writes[0][2], undefined);
  assert.equal(reads.includes(44), false);
  assert.deepEqual([...slots].slice(1), [[1, 'healthy contents'], [2, 'damaged contents'], [44, 'hidden contents']]);
  f.scope.Scene_OmoriTitleScreen.prototype.commandContinue.call(title);
  assert.equal(writes.length, 1);
  assert.equal(reads.filter(slot => slot === 1).length, 1);
  slots.set(6, 'healthy contents');
  slots.delete(0);
  f.scope.Scene_OmoriTitleScreen.prototype.commandContinue.call(title);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1][1], writes[0][1]);
  assert.deepEqual(writes[1][6], writes[0][1]);
});

test('party command scrolling tolerates missing row methods and preserves normal calculations', () => {
  const f = fixture();
  const inheritedMaxTopRow = function() { return this.maxRows() - 1; };
  const prototype = f.scope.Window_PartyCommand.prototype;
  Object.setPrototypeOf(prototype, { maxTopRow: inheritedMaxTopRow });
  f.scope.BattleManager = { selectPreviousCommand() {} };
  f.loaded.get('Omori Battle System')();
  assert.equal(prototype.maxTopRow.call({}), 0);
  assert.equal(prototype.maxTopRow.call({ maxRows: () => 4 }), 3);
  const guarded = prototype.maxTopRow;
  f.loaded.get('Omori Battle System')();
  assert.equal(prototype.maxTopRow, guarded);
});

test('text skip controls the captured message handler and survives config round trips and reset', () => {
  const f = fixture(), shared = { volume: 90 };
  f.scope.Window_Message = function() {};
  f.scope.Window_Message.prototype.updateShowFast = function() { this._showFast = true; return 'fast'; };
  f.scope.ConfigManager = {
    makeData: () => shared,
    applyData(config) { this.volume = config.volume; return 'applied'; },
    restoreDefaultConfig() { this.savedDefault = this.textSkip; return 'restored'; }
  };
  f.loading.get('TDDP_NoFastForward')();
  vm.runInContext('Window_Message.prototype.updateShowFast = function() { if ($.isTextFfDisabled()) return false; };', f.context);
  f.loaded.get('TDDP_NoFastForward')();
  f.loaded.get('Omori BASE')();
  const config = f.scope.ConfigManager, message = new f.scope.Window_Message();
  assert.equal(message.updateShowFast(), false);
  assert.equal(message._showFast, undefined);
  assert.equal(config.applyData(Object.freeze({ volume: 50, textSkip: true })), 'applied');
  assert.equal(message.updateShowFast(), 'fast');
  assert.equal(message._showFast, true);
  const saved = config.makeData();
  assert.equal(saved.textSkip, true);
  assert.equal(saved.volume, 90);
  assert.deepEqual(shared, { volume: 90 });
  config.textSkip = false; config.applyData(saved);
  assert.equal(config.textSkip, true);
  assert.equal(config.restoreDefaultConfig(), 'restored');
  assert.equal(config.textSkip, false);
  assert.equal(config.savedDefault, false);
  config.applyData({ volume: 20 });
  assert.equal(config.textSkip, false);
  assert.equal(f.scope.PMJS.omori.backports.textSkip, true);
});

test('six-row options route text, battle speed and movement to their own settings', () => {
  const f = fixture(), originalCalls = [];
  f.scope.ConfigManager = {};
  f.scope.Window_OmoMenuOptionsGeneral = function() {};
  f.scope.Window_OmoMenuOptionsGeneral.prototype.processOptionCommand = function() { originalCalls.push(this.index()); return 'base'; };
  f.loaded.get('Omori Main Menu - Scene Options')();
  const window = new f.scope.Window_OmoMenuOptionsGeneral();
  window._optionsList = Array.from({ length: 6 }, () => ({ index: 0 }));
  let index = 2; window.index = () => index;
  assert.equal(window.processOptionCommand(), 'base');
  assert.deepEqual(originalCalls, [2]);
  index = 3; window.processOptionCommand();
  assert.equal(f.scope.ConfigManager.textSkip, true);
  index = 4; window._optionsList[4].index = 2; window.processOptionCommand();
  assert.equal(f.scope.ConfigManager.battleLogSpeed, 2);
  index = 5; window.processOptionCommand();
  assert.equal(f.scope.ConfigManager.alwaysDash, true);
  assert.equal(f.scope.ConfigManager.textSkip, true);
});

test('legacy title creates one hint sprite and refreshes localized labels and icons', () => {
  const f = fixture(), draws = [], children = [];
  f.scope.Scene_OmoriTitleScreen = function() {};
  f.scope.Scene_OmoriTitleScreen.prototype.create = function() {
    this.created = true;
    this._controlOptionsWindow = { _keyPromptWindow: { close() { draws.push('close'); } } };
    return 42;
  };
  f.scope.Scene_OmoriTitleScreen.prototype.addChild = child => children.push(child);
  f.scope.Graphics = { boxWidth: 640, boxHeight: 480 };
  f.scope.Bitmap = function(width, height) { this.width = width; this.height = height; };
  Object.assign(f.scope.Bitmap.prototype, { clear() { draws.push('clear'); },
    drawInputIcon(key) { draws.push(key); }, drawText(label) { draws.push(label); }, measureTextWidth: () => 50 });
  f.scope.Sprite = function(bitmap) { this.bitmap = bitmap; this.width = bitmap.width; this.position = { set(x, y) { this.x = x; this.y = y; } }; };
  const labels = { confirm: 'CONFIRM', cancel: 'CANCEL' };
  f.scope.LanguageManager = { languageData: () => ({ text: { System: { plugins: { optionsMenu: { buttonHints: labels } } } } }) };
  f.loaded.get('Omori Title Screen')();
  const title = new f.scope.Scene_OmoriTitleScreen();
  assert.equal(title.create(), 42);
  assert.equal(title.created, true);
  title.createCommandHints();
  assert.equal(children.length, 1);
  labels.confirm = 'VALIDER'; title.refreshCommandHints();
  assert.deepEqual(draws.slice(-5), ['clear', 'ok', 'VALIDER', 'escape', 'CANCEL']);
  assert.equal(title._commandHints.position.x, 640 - title._commandHints.width);
  assert.equal(f.scope.PMJS.omori.backports.titleCommandHints, true);
  f.scope.SceneManager = { _scene: title };
  title._controlOptionsWindow._keyPromptWindow.close();
  assert.deepEqual(draws.slice(-6), ['close', 'clear', 'ok', 'VALIDER', 'escape', 'CANCEL']);
  f.scope.Window_OmoMenuOptionsGeneral = function() {};
  f.scope.Window_OmoMenuOptionsGeneral.prototype.processOptionCommand = function() {};
  f.loaded.get('Omori Main Menu - Scene Options')();
  const before = draws.length;
  f.scope.Window_OmoMenuOptionsGeneral.prototype.processOptionCommand.call({ index: () => 2, _optionsList: [{}, {}, { index: 1 }] });
  assert.equal(draws.length, before + 5);
  f.scope.LanguageManager.languageData = () => ({ text: { System: { plugins: { optionsMenu: {} } } } });
  title.refreshCommandHints();
  assert.deepEqual(draws.slice(-5), ['clear', 'ok', 'CONFIRM', 'escape', 'CANCEL']);
});

test('battle cancellation clears the pending action only after returning to actor input', () => {
  const f = fixture(); let clears = 0;
  f.scope.BattleManager = { getActorInputOrder() {}, clearInputtingAction() { clears++; },
    selectPreviousCommand() {
      this.getActorInputOrder();
      this._actorCommandIndex = this.first || this.leave ? 0 : 1;
      this._actorIndex = this.leave ? -1 : this._actorCommandIndex;
      return 'previous';
    } };
  f.loaded.get('Omori Battle System')();
  assert.equal(f.scope.BattleManager.selectPreviousCommand(), 'previous');
  assert.equal(clears, 1);
  f.scope.BattleManager.first = true; f.scope.BattleManager.selectPreviousCommand();
  assert.equal(clears, 2);
  f.scope.BattleManager.leave = true; f.scope.BattleManager.selectPreviousCommand();
  assert.equal(clears, 2);
  assert.equal(f.scope.PMJS.omori.backports.battleInputCleanup, true);
});

test('modern options, title hints and battle cleanup retain their implementations', () => {
  const f = fixture(false), ordinary = () => {};
  f.scope.ConfigManager = { makeData: ordinary };
  f.scope.Window_OmoMenuOptionsGeneral = function() {};
  f.scope.Window_OmoMenuOptionsGeneral.prototype.processOptionCommand = ordinary;
  f.scope.Scene_OmoriTitleScreen = function() {};
  f.scope.Scene_OmoriTitleScreen.prototype.refreshCommandHints = ordinary;
  const previous = function() { this.clearInputtingAction(); };
  f.scope.BattleManager = { selectPreviousCommand: previous };
  for (const name of ['Omori BASE', 'Omori Main Menu - Scene Options', 'Omori Title Screen', 'Omori Battle System']) f.loaded.get(name)();
  assert.equal(f.scope.ConfigManager.makeData, ordinary);
  assert.equal(f.scope.Window_OmoMenuOptionsGeneral.prototype.processOptionCommand, ordinary);
  assert.equal(f.scope.Scene_OmoriTitleScreen.prototype.refreshCommandHints, ordinary);
  assert.equal(f.scope.BattleManager.selectPreviousCommand, previous);
});

test('the map Game Over check handles OMORI at zero HP and preserves ordinary party defeat', () => {
  const { scope, context, loaded } = fixture();
  vm.runInContext(`
    function Scene_Base() {}
    function Scene_Battle() {}
    function Scene_Gameover() {}
    Scene_Base.prototype.checkGameover = function() {
      if ($gameParty.isAllDead()) {
        SceneManager.goto(Scene_Gameover);
      }
    };
  `, context);
  let count = 0, inBattle = false, allDead = false, index = 0, hp = 0, dead = false;
  scope.SceneManager = { goto(scene) { assert.equal(scene, scope.Scene_Gameover); count++; } };
  scope.$gameParty = { inBattle: () => inBattle, isAllDead: () => allDead };
  scope.$gameActors = { actor: () => ({ hp, index: () => index, isDead: () => dead }) };
  const scene = new scope.Scene_Base();
  scene.checkGameover();
  assert.equal(count, 0);
  loaded.get('GTP_OmoriFixes')();
  scene.checkGameover();
  assert.equal(count, 1);
  index = -1;
  scene.checkGameover();
  index = 0;
  inBattle = true;
  scene.checkGameover();
  inBattle = false;
  hp = 1;
  scene.checkGameover();
  assert.equal(count, 1);
  dead = true;
  scene.checkGameover();
  index = -1;
  allDead = true;
  scene.checkGameover();
  assert.equal(count, 3);
});

test('v1 validates title worlds and updates imported title metadata on subsequent saves', () => {
  const { scope, context, loaded } = fixture();
  let files = {};
  scope.NativeHost.storage = { exists: name => Object.hasOwn(files, name) };
  scope.DataManager = {
    readFromFile: name => files[name],
    writeToFile(value, name) { files[name] = String(value); }
  };
  vm.runInContext(`
    function Scene_OmoriTitleScreen() {}
    Scene_OmoriTitleScreen.prototype.initialize = function() {
      this._worldType = parseInt(DataManager.readFromFile("File"));
    };
  `, context);
  loaded.get('Omori Title Screen')();
  loaded.get('YIN_OmoriFixes')();
  const title = new scope.Scene_OmoriTitleScreen();
  scope.NativeHost.runtime.omoriBackports.sixSaveSlots = true;
  scope.PMJS.omori.syncBackports();
  scope.StorageManager = { exists: id => id === 6 };
  title.initialize();
  assert.equal(title._canContinue, true);
  for (const [input, expected] of [
    [{}, 0], [{ File: '444' }, 444], [{ File: 'garbage' }, 0],
    [{ File: '100' }, 0], [{ File: '444', TITLEDATA: '448' }, 448],
    [{ File: '444', TITLEDATA: 'unknown' }, 0]
  ]) {
    files = input;
    title.initialize();
    assert.equal(title._worldType, expected);
  }
  files = { File: '444', TITLEDATA: '445' };
  scope.DataManager.writeToFile(448, 'File');
  title.initialize();
  assert.equal(title._worldType, 448);
  assert.deepEqual(files, { File: '448', TITLEDATA: '448' });
  files = {};
  scope.DataManager.writeToFile(0, 'File');
  assert.deepEqual(files, { File: '0' });
});

test('equipment cancel closes the currently displayed actor and retains the selection without an actor', () => {
  const { scope, context, loaded } = fixture();
  vm.runInContext(`
    function Scene_OmoMenuEquip() {}
    Scene_OmoMenuEquip.prototype.onActorEquipWindowCancel = function() {
      this.hideActorEquipWindow(this._selectedIndex);
    };
  `, context);
  loaded.get('Omori Main Menu - Scene Equip')();
  const scene = new scope.Scene_OmoMenuEquip();
  let actor = { index: () => 2 };
  const closed = [];
  scene._selectedIndex = 0;
  scene._actorEquipWindow = { actor: () => actor };
  scene.hideActorEquipWindow = index => closed.push(index);
  scene.onActorEquipWindowCancel();
  actor = null;
  scene.onActorEquipWindowCancel();
  assert.deepEqual(closed, [2, 2]);
});

test('the menu fades to black only before Game Over and keeps its original stop behavior', () => {
  const { scope, loaded } = fixture();
  const calls = [];
  let nextScene;
  scope.Scene_Battle = function() {};
  scope.Scene_Gameover = function() {};
  scope.SceneManager = { isNextScene: scene => nextScene === scene };
  scope.Scene_OmoMenuBase = function() {};
  scope.Scene_OmoMenuBase.prototype.stop = function() { calls.push('stop'); return 'stopped'; };
  loaded.get('GTP_OmoriFixes')();
  const menu = new scope.Scene_OmoMenuBase();
  menu.startFadeOut = frames => calls.push(frames);
  assert.equal(menu.stop(), 'stopped');
  nextScene = scope.Scene_Gameover;
  assert.equal(menu.stop(), 'stopped');
  assert.deepEqual(calls, ['stop', 30, 'stop']);
});

test('follow-up checks skip battle log waits only during active skill actions', () => {
  const { scope, loaded } = fixture();
  scope.Scene_Battle = function() {};
  scope.Window_BattleLog = class {
    updateWaitCount() {
      if (!this._waitCount) return false;
      this._waitCount--;
      return true;
    }
  };
  const item = { id: 46, skill: true };
  scope.DataManager = { isSkill: value => value.skill };
  scope.BattleManager = { _phase: 'action', _action: { _item: { object: () => item } } };
  loaded.get('GTP_OmoriFixes')();
  const log = new scope.Window_BattleLog();
  function wait(id, skill = true) {
    Object.assign(item, { id, skill });
    log._waitCount = 8;
    return [log.updateWaitCount(), log._waitCount];
  }
  for (const id of [46, 49, 52, 86, 89, 92, 126, 129, 132, 168, 171, 174]) {
    assert.deepEqual(wait(id), [false, 0]);
  }
  assert.deepEqual(wait(47), [true, 7]);
  assert.deepEqual(wait(46, false), [true, 7]);
  scope.BattleManager._phase = 'battleEnd';
  assert.deepEqual(wait(46), [true, 7]);
  scope.BattleManager._phase = 'action';
  scope.BattleManager._action = null;
  assert.deepEqual(wait(46), [true, 7]);
});

test('Humphrey retry restores only the original first layer before setup and clears it on other encounters', () => {
  const { scope, loaded } = fixture();
  let layers = ['original', 'sky'];
  scope.Scene_Battle = function() {};
  scope.$gameTemp = {};
  scope.$gameTroop = { isHumphreyBattle() { return this.id === 436; } };
  scope.$gameMap = {
    battleback1Name: () => layers[0], battleback2Name: () => layers[1],
    changeBattleback(first, second) { layers = [first, second]; }
  };
  const manager = scope.BattleManager = {
    setup(id) { scope.$gameTroop.id = id; return layers; },
    processRetry() { return this.setup(scope.$gameTroop.id); }
  };
  loaded.get('GTP_OmoriFixes')();
  manager.setup(436);
  layers = ['changed', 'water'];
  assert.deepEqual(manager.processRetry(), ['original', 'water']);
  manager.setup(441);
  assert.equal(scope.$gameTemp._bb1Name, undefined);
  layers = ['other', 'sky'];
  assert.deepEqual(manager.processRetry(), ['other', 'sky']);
});

test('loading corrects only the displaced first follower and preserves the existing load hook', () => {
  const { scope, loaded } = fixture();
  let first;
  scope.Scene_Battle = function() {};
  scope.Game_System = class { onAfterLoad() { return 'loaded'; } };
  scope.$gamePlayer = { _followers: { follower: index => index === 0 && first } };
  loaded.get('GTP_OmoriFixes')();
  const system = new scope.Game_System();
  assert.equal(system.onAfterLoad(), 'loaded');
  first = { _spriteOffsetX: 32, _spriteOffsetY: 6 };
  system.onAfterLoad();
  assert.equal(first._spriteOffsetX, 32);
  first._spriteOffsetY = -18;
  system.onAfterLoad();
  assert.deepEqual(first, { _spriteOffsetX: 0, _spriteOffsetY: 0 });
});
