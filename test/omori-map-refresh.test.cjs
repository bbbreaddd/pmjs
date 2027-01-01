'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPmjsRuntime } = require('./helpers/runtime-context.cjs');

function fixture({withEventData = true} = {}) {
  const calls = [];
  class Game_Map {
    _mapId = 1;
    _events = [];
    _commonEvents = [{refresh() { calls.push('common'); }}];
    events() { return this._events.filter(Boolean); }
    requestRefresh() { calls.push('request'); this._needsRefresh = true; }
    refreshIfNeeded() { if (this._needsRefresh) this.refresh(); }
    refreshTileEvents() { calls.push('tiles'); }
    refresh() {
      for (const e of this.events()) e.refresh();
      for (const e of this._commonEvents) e.refresh();
      this.refreshTileEvents();
      this._needsRefresh = false;
    }
  }
  const map = new Game_Map(), records = [];
  class Game_Event {
    constructor(id, ...conditions) {
      this._mapId = 1;
      this._eventId = id;
      records[id] = {pages: conditions.map(c => ({conditions: c}))};
      map._events[id] = this;
    }
    event() { return records[this._eventId]; }
    isTile() { return false; }
    meetsConditions(c) {
      return (!c.variableValid || variables.values[c.variableId] >= 5) &&
        (!c.switch1Valid || switches.values[c.switch1Id]) && (!c.switch2Valid || switches.values[c.switch2Id]);
    }
    findProperPageIndex() { return this.event().pages.findLastIndex(p => this.meetsConditions(p.conditions)); }
    refresh() {
      calls.push(this._eventId);
      this._pageIndex = this.findProperPageIndex();
      this.after?.();
    }
  }
  class Game_Variables {
    values = [];
    setValue(key, value) { this.values[key] = value; this.onChange(); }
    onChange() { map.requestRefresh(); }
  }
  class Game_Switches {
    values = [];
    setValue(key, value) { this.values[key] = value; this.onChange(); }
    onChange() { map.requestRefresh(); }
  }
  class Game_SelfSwitches {
    values = {};
    setValue(key, value) { this.values[key] = value; this.onChange(); }
    onChange() { map.requestRefresh(); }
  }
  const variables = new Game_Variables(), switches = new Game_Switches();
  const icons = {};
  const PMJS = {
    omori: {sourceIdentity: () => ({reviewed: true})},
    phases: {on(phase, id, fn) { fn(); }},
    methods: {matchesSource: () => true},
    optimizations: {register() {}, isEnabled: () => true}
  };
  loadPmjsRuntime({PMJS, __pmjsBuiltinRequire: require, Game_Map, Game_Event, Game_Variables, Game_Switches, Game_SelfSwitches,
    $dataMap: {events: records}, $eventData: withEventData ? {_data: {eventcon: icons}} : undefined}, ['patches/omori/map-refresh.js']);
  new Game_Event(1, {}, {variableValid: true, variableId: 4});
  new Game_Event(3, {switch1Valid: true, switch1Id: 4, switch2Valid: true, switch2Id: 8});
  new Game_Event(5, {});
  function tick() {
    variables.setValue(17, 0);
    map.refreshIfNeeded();
    return calls.splice(0);
  }
  tick();
  return {map, variables, switches, calls, tick, Game_Event, icons};
}

test('writes notify normally and refresh the union of page dependencies in event order', () => {
  const {map, variables, switches, calls, tick} = fixture();
  assert.deepEqual(tick(), ['request', 'common']);
  variables.setValue(17, 3);
  switches.setValue(8, true);
  switches.setValue(4, true);
  variables.setValue(4, 5);
  map.refreshIfNeeded();
  assert.deepEqual(calls.splice(0), ['request','request','request','request',1,3,'common','tiles']);
  assert.equal(map._events[1]._pageIndex, 1);
  assert.equal(map._events[3]._pageIndex, 0);
  variables.setValue(4, 6);
  map.refreshIfNeeded();
  assert.deepEqual(calls, ['request',1,'common']);
  assert.equal(map._needsRefresh, false);
});

test('direct refresh and unattributed requests take precedence over pending writes', () => {
  const {map, variables, calls, tick} = fixture();
  variables.setValue(4, 8);
  map.requestRefresh();
  assert.deepEqual(tick(), ['request','request','request',1,3,5,'common','tiles']);
  tick();
  map.refresh();
  assert.deepEqual(calls, [1,3,5,'common','tiles']);
});

test('replacement, spawning, page replacement and custom methods invalidate the snapshot', () => {
  const {map, tick, Game_Event} = fixture();
  new Game_Event(3, {});
  const full = ['request',1,3,5,'common','tiles'];
  assert.deepEqual(tick(), full);
  map._events[1].event().pages = [{conditions: {scriptValid: true}}];
  assert.deepEqual(tick(), full);
  assert.deepEqual(tick(), full);
  map._events[1].event().pages = [{conditions: {}}];
  tick();
  map._events[3]._spawned = true;
  assert.deepEqual(tick(), full);
  map._events[3]._spawned = false;
  tick();
  map._events[1].meetsConditions = () => false;
  assert.deepEqual(tick(), full);
});

test('party and indicator callbacks stay active, nested requests preserve the remaining order', () => {
  const {map, tick, Game_Event, icons} = fixture();
  new Game_Event(6, {actorValid: true});
  new Game_Event(7, {itemValid: true});
  icons['1,3'] = ['icon', 1];
  tick();
  assert.deepEqual(tick(), ['request',3,6,7,'common']);
  map._events[3].after = () => map.requestRefresh();
  assert.deepEqual(tick(), ['request',3,'request',5,6,7,'common','tiles']);
});

test('multiple pages watching one variable select each dependent event once', () => {
  const {map, variables, calls, tick, Game_Event} = fixture();
  const condition = {variableValid: true, variableId: 1050};
  new Game_Event(52, condition);
  new Game_Event(54, condition, condition, condition);
  tick();
  variables.setValue(1050, 1);
  map.refreshIfNeeded();
  assert.deepEqual(calls.splice(0), ['request',52,54,'common']);
  variables.setValue(1050, 5);
  map.refreshIfNeeded();
  assert.deepEqual(calls, ['request',52,54,'common','tiles']);
  assert.equal(map._events[54]._pageIndex, 2);
});

test('a new map on the same owner and a replaced notification hook use ordinary refresh', () => {
  const {map, variables, tick} = fixture();
  const full = ['request',1,3,5,'common','tiles'];
  map._mapId++;
  map._events = map._events.slice();
  assert.deepEqual(tick(), full);
  const notify = variables.onChange;
  let callbacks = 0;
  variables.onChange = function() { callbacks++; notify.call(this); };
  assert.deepEqual(tick(), full);
  assert.equal(callbacks, 1);
});

test('nested switch writes restore the outer variable even before indicator data loads', () => {
  const {map, variables, switches, calls} = fixture({withEventData: false});
  Object.defineProperty(variables.values, 4, {
    set() { switches.setValue(8, true); },
    get() { return 5; }
  });
  variables.setValue(4, 5);
  map.refreshIfNeeded();
  assert.deepEqual(calls, ['request', 'request', 1, 3, 'common', 'tiles']);
});
