'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../../../patches/omori/map-refresh.js'), 'utf8');

function fixture() {
  const context = vm.createContext({
    __pmjsBuiltinRequire: require,
    PMJS: {
      optimizations: { register() {}, isEnabled: () => true, refuse() {} },
      phases: { on(_phase, _id, install) { install(); } },
      methods: { matchesSource: method => typeof method === 'function' },
      omori: { sourceIdentity: () => ({ reviewed: true }) }
    }
  });
  vm.runInContext(`
    function Game_Map() {
      this._mapId = 1;
      this._commonEvents = [];
      this.fullRefreshes = 0;
      this._events = [null, new Game_Event(1), new Game_Event(2), new Game_Event(3)];
    }
    Game_Map.prototype.events = function() { return this._events.filter(Boolean); };
    Game_Map.prototype.requestRefresh = function() { this._needsRefresh = true; };
    Game_Map.prototype.refreshIfNeeded = function() { if (this._needsRefresh) this.refresh(); };
    Game_Map.prototype.refreshTileEvents = function() {};
    Game_Map.prototype.refresh = function() {
      this.fullRefreshes++;
      for (const event of this.events()) event.refresh();
      this.refreshTileEvents();
      this._needsRefresh = false;
    };
    function Game_Event(id) {
      this._mapId = 1;
      this._eventId = id;
      this._pageIndex = 0;
      this.refreshes = 0;
    }
    Game_Event.prototype.event = function() {
      return this._copiedEvent ? copied : $dataMap.events[this._eventId];
    };
    Game_Event.prototype.isTile = function() { return false; };
    Game_Event.prototype.findProperPageIndex = function() {
      return this.event().pages.findLastIndex(page => this.meetsConditions(page));
    };
    Game_Event.prototype.meetsConditions = function(page) {
      const c = page.conditions;
      return (!c.selfSwitchValid || $gameSelfSwitches._data[[this._mapId, this._eventId, c.selfSwitchCh]]) &&
        (!c.variableValid || $gameVariables._data[c.variableId] >= c.variableValue);
    };
    Game_Event.prototype.refresh = function() {
      this.refreshes++;
      this._pageIndex = this.findProperPageIndex();
    };
    function Game_Variables() { this._data = {}; }
    function Game_Switches() { this._data = {}; }
    function Game_SelfSwitches() { this._data = {}; }
    for (const type of [Game_Variables, Game_Switches, Game_SelfSwitches]) {
      type.prototype.setValue = function(key, value) { this._data[key] = value; this.onChange(); };
      type.prototype.onChange = function() { $gameMap.requestRefresh(); };
    }
    function page(conditions = {}) { return { conditions }; }
    function record(...pages) { return { pages, note: '' }; }
    var $dataMap = { events: [null, record(page(), page({selfSwitchValid: true, selfSwitchCh: 'A'})),
      record(page()), record(page(), page({variableValid: true, variableId: 2, variableValue: 1}))] };
    var copied = record(page(), page({variableValid: true, variableId: 7, variableValue: 1}));
    var $gameMap = new Game_Map(), $gameVariables = new Game_Variables();
    var $gameSelfSwitches = new Game_SelfSwitches();
    $gameMap._events[2]._copiedEvent = true;
  `, context);
  vm.runInContext(source, context);
  return context;
}

test('copied events refresh while other pages follow the changed key', () => {
  const c = fixture();
  const [, self, copy, variable] = c.$gameMap._events;
  c.$gameVariables.setValue(7, 1);
  c.$gameMap.refreshIfNeeded();
  vm.runInContext(`$gameSelfSwitches.setValue([1, 1, 'A'], true)`, c);
  c.$gameMap.refreshIfNeeded();
  assert.equal(c.$gameMap.fullRefreshes, 1);
  assert.deepEqual([self._pageIndex, copy._pageIndex, variable._pageIndex], [1, 1, 0]);
  assert.deepEqual([self.refreshes, copy.refreshes, variable.refreshes], [2, 2, 1]);
});

test('replacement copied data and custom self-switch keys retain full refresh', () => {
  const c = fixture();
  c.$gameVariables.setValue(7, 1);
  c.$gameMap.refreshIfNeeded();
  vm.runInContext(`copied = record(page()); $gameVariables.setValue(2, 1)`, c);
  c.$gameMap.refreshIfNeeded();
  assert.equal(c.$gameMap.fullRefreshes, 2);
  assert.deepEqual([c.$gameMap._events[2]._pageIndex, c.$gameMap._events[3]._pageIndex], [0, 1]);
  vm.runInContext(`$gameSelfSwitches.setValue({toString() { return '1,1,A'; }}, true)`, c);
  c.$gameMap.refreshIfNeeded();
  assert.equal(c.$gameMap.fullRefreshes, 3);
  assert.equal(c.$gameMap._events[1]._pageIndex, 1);
});
