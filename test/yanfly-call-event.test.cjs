'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadPmjsRuntime, runModule } = require('./helpers/runtime-context.cjs');

// The reviewed YEP_CallEvent 1.01 methods, on an interpreter reduced to what they use.
const guest = `
var $callEventMap;
var $gameMap = { mapId: () => 1 };
var DataManager = {
  loadDataFile(name, src) {
    reads.push(src);
    pending.push(() => { globalThis[name] = JSON.parse(files[src]); DataManager.onLoad(globalThis[name]); });
  },
  onLoad(object) { loaded.push(object); },
  loadCallMapData(mapId) { this.loadDataFile('$callEventMap', 'Map' + mapId + '.json'); }
};
function Game_Interpreter() { this._index = 0; this.waits = 0; this.children = []; }
Game_Interpreter.prototype.wait = function() { this.waits++; };
Game_Interpreter.prototype.eventId = function() { return 0; };
Game_Interpreter.prototype.setupChild = function(list) { this.children.push(list); };
Game_Interpreter.prototype.callEvent = function(line) {
  if (this._callEvent_Running) return this.processCallEvent();
  if (line.match(/(\\d+),[ ](.*)/i)) {
    var eventId = parseInt(RegExp.$1);
    var line = String(RegExp.$2);
    if (line.match(/PAGE[ ](\\d+)/i)) {
      var pageId = parseInt(RegExp.$1);
    } else {
      var pageId = 1;
    }
    if (line.match(/MAP[ ](\\d+)/i)) {
      var mapId = parseInt(RegExp.$1);
    } else {
      var mapId = $gameMap.mapId();
    }
  } else {
    var eventId = parseInt(line);
    if (!eventId) return;
    var pageId = 1;
    var mapId = $gameMap.mapId();
  }
  $callEventMap = undefined;
  DataManager.loadCallMapData(mapId);
  this._callEvent_EventId = eventId;
  this._callEvent_PageId = pageId;
  this._callEvent_Running = true;
  this.processCallEvent();
};
Game_Interpreter.prototype.processCallEvent = function() {
  if ($callEventMap) {
    this.insertCallEventData(this._callEvent_EventId, this._callEvent_PageId);
  } else {
    this.wait(1);
    this._index--;
  }
};
Game_Interpreter.prototype.insertCallEventData = function(eventId, pageId) {
  this._callEvent_Running = false;
  var ev = $callEventMap.events[eventId];
  if (!ev) return;
  var page = ev.pages[pageId - 1];
  if (!page) return;
  var list = page.list;
  this.setupChild(list, this.eventId());
};
`;

const mapFile = tag => JSON.stringify({ data: [1, 2], events: [null, null,
  { id: 2, pages: [{ list: [{ code: 1, parameters: [tag + '-1'] }] }, { list: [{ code: 1, parameters: [tag + '-2'] }] }] }] });

function fixture({ enabled = true, changed = false } = {}) {
  const context = loadPmjsRuntime({
    __pmjsBuiltinRequire: require, console: { log() {}, warn() {}, error() {} },
    PMJS_GAME_CONFIG: { disableOptimizations: enabled ? [] : ['plugins.yanfly.call-event-maps'] },
    reads: [], pending: [], loaded: [],
    files: { 'Map1.json': mapFile('one'), 'Map2.json': mapFile('two'), 'Map3.json': mapFile('three') }
  });
  runModule(context, 'js/pmjs-plugins/yanfly/call-event.js');
  context.PMJS.plugins.snapshotEffectiveManifest([{ name: 'YEP_CallEvent', status: true }]);
  context.PMJS.plugins.execute('YEP_CallEvent', () => vm.runInContext(guest +
    (changed ? 'Game_Interpreter.prototype.processCallEvent = function() { this.custom = true; };' : ''), context));
  context.PMJS.plugins.finish();
  context.PMJS.phases.emit('afterGuestPlugins');
  return {
    context,
    interpreter: () => vm.runInContext('new Game_Interpreter()', context),
    text: list => list[0].parameters[0],
    async frame() {
      for (const complete of context.pending.splice(0)) complete();
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}

test('repeated calls read a map once and still wait a frame', async () => {
  const h = fixture();
  const a = h.interpreter();
  a.callEvent('2, Page 2');
  assert.equal(a.waits, 1);
  await h.frame();
  a.callEvent('2, Page 2');
  assert.equal(h.text(a.children[0]), 'one-2');
  assert.equal(h.context.loaded.length, 1);

  a.callEvent('2, Page 1');
  assert.equal(a.waits, 2);
  assert.equal(a.children.length, 1);
  await h.frame();
  a.callEvent('2, Page 1');
  assert.equal(h.text(a.children[1]), 'one-1');
  assert.deepEqual([...h.context.reads], ['Map1.json']);
  assert.deepEqual(Object.keys(h.context).filter(key => key.startsWith('$pmjsCallEventMap')), []);
});

test('a command list edited by its interpreter does not reach later calls', async () => {
  const h = fixture();
  const a = h.interpreter();
  for (let call = 0; call < 3; call++) {
    a.callEvent('2');
    await h.frame();
    a.callEvent('2');
    assert.equal(h.text(a.children[call]), 'one-1');
    a.children[call][0].parameters[0] = 'edited';
    a.children[call].length = 1;
    a.children[call].push('extra');
    assert.equal(a.children[call].length, 2);
  }
});

test('overlapping calls to different maps each receive their own map', async () => {
  const h = fixture();
  const a = h.interpreter(), b = h.interpreter();
  for (let round = 0; round < 2; round++) {
    a.callEvent('2, Map 2');
    b.callEvent('2, Map 3');
    await h.frame();
    a.callEvent('2, Map 2');
    b.callEvent('2, Map 3');
    assert.equal(h.text(a.children[round]), 'two-1');
    assert.equal(h.text(b.children[round]), 'three-1');
  }
  assert.equal(h.context.reads.length, 2);
});

test('only the two most recent maps are kept', async () => {
  const h = fixture();
  const a = h.interpreter();
  for (const map of [1, 2, 3, 2, 1]) {
    a.callEvent('2, Map ' + map);
    await h.frame();
    a.callEvent('');
  }
  assert.deepEqual([...h.context.reads], ['Map1.json', 'Map2.json', 'Map3.json', 'Map1.json']);
});

test('missing events and pages are skipped', async () => {
  const h = fixture();
  const a = h.interpreter();
  for (const line of ['9', '1', '2, Page 7']) {
    a.callEvent(line);
    await h.frame();
    a.callEvent(line);
    assert.equal(a._callEvent_Running, false);
  }
  assert.equal(a.children.length, 0);
});

test('an interpreter restored mid-call uses the shared map without damaging it', async () => {
  const h = fixture();
  const a = h.interpreter(), restored = h.interpreter();
  Object.assign(restored, { _callEvent_Running: true, _callEvent_EventId: 2, _callEvent_PageId: 2 });
  restored.callEvent('2, Page 2');
  assert.equal(restored.waits, 1);
  a.callEvent('2');
  await h.frame();
  restored.callEvent('2, Page 2');
  assert.equal(h.text(restored.children[0]), 'one-2');
  restored.children[0][0].parameters[0] = 'edited';
  a.callEvent('2');
  a.callEvent('2, Page 2');
  await h.frame();
  a.callEvent('2, Page 2');
  assert.equal(h.text(a.children[1]), 'one-2');
});

for (const options of [{ enabled: false }, { changed: true }]) {
  test('original reads remain when ' + (options.changed ? 'the plugin is modified' : 'disabled'), async () => {
    const h = fixture(options);
    const a = h.interpreter();
    for (let call = 0; call < 2; call++) {
      a.callEvent('2');
      await h.frame();
      a.callEvent('2');
      a._callEvent_Running = false;
    }
    assert.equal(h.context.reads.length, 2);
    assert.equal(h.context.PMJS.optimizations.isEnabled('plugins.yanfly.call-event-maps'), false);
  });
}
