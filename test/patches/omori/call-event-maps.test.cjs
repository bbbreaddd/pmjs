'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../../../patches/omori/call-event-maps.js'), 'utf8');

function fixture() {
  const context = vm.createContext({
    PMJS: {
      optimizations: {register() {}, isEnabled: () => true, refuse() {}},
      methods: {matchesSource: method => typeof method === 'function'},
      phases: {on(_phase, _id, callback) { callback(); }},
      omoriSearchQualification: {reviewedEventData: map => map.reviewed}
    }
  });
  vm.runInContext(`
    var tasks = [], reads = [], loads = 0, $callEventMap;
    var $dataMap = {}, $gameParty = {inBattle() { return false; }};
    var $gameMap = {_mapId: 232, reviewed: true, _events: []};
    PMJS.tasks = {enqueue(task) { tasks.push(task); return true; }};
    var DataManager = {
      loadCallMapData(id) {
        if (id > 0) {
          reads.push(id);
          tasks.push(() => {
            $callEventMap = {events: [null, {pages: [{list: [{value: id}]}]}]};
            this.onLoad($callEventMap);
          });
        }
      },
      loadDataFile() {},
      onLoad() { loads++; }
    };
    function Game_Interpreter(id) { this._eventId = id; }
    Game_Interpreter.prototype.eventId = function() { return this._eventId; };
    Game_Interpreter.prototype.callEvent = function(id) {
      $callEventMap = undefined;
      this._callEvent_Running = true;
      DataManager.loadCallMapData(id);
      this.processCallEvent();
    };
    Game_Interpreter.prototype.processCallEvent = function() {
      if ($callEventMap) this.insertCallEventData(1, 1);
    };
    Game_Interpreter.prototype.insertCallEventData = function(event, page) {
      this._callEvent_Running = false;
      this.setupChild($callEventMap.events[event].pages[page - 1].list);
    };
    Game_Interpreter.prototype.setupChild = function(list) { this.list = list; };
    var parallel = new Game_Interpreter(1);
    var other = new Game_Interpreter(2);
    $gameMap._events[1] = {_interpreter: parallel};
    $gameMap._events[2] = {_interpreter: other};
  `, context);
  vm.runInContext(source, context);
  return context;
}

test('same-map parallel calls get independent page lists after both asynchronous turns', async () => {
  const c = fixture();
  c.parallel.callEvent(232);
  c.other.callEvent(232);
  assert.equal(c.reads.length, 2);
  assert.equal(c.$callEventMap, undefined);
  c.tasks.shift()();
  c.tasks.shift()();
  c.parallel.processCallEvent();
  c.parallel.list[0].value = 100;
  c.parallel.callEvent(232);
  assert.equal(c.reads.length, 2);
  assert.equal(c.$callEventMap, undefined);
  assert.equal(c.parallel._callEvent_Running, true);
  c.tasks.shift()();
  await Promise.resolve();
  assert.equal(c.$callEventMap, undefined);
  c.tasks.shift()();
  c.parallel.processCallEvent();
  assert.equal(c.parallel.list[0].value, 232);
  c.parallel.list[0].value = 200;
  c.other.processCallEvent();
  assert.equal(c.other.list[0].value, 232);
  assert.equal(c.loads, 3);
  assert.equal(c.PMJS.omoriCallEventMaps.diagnostics().cached, 1);
});

test('map-data replacement, foreground calls and other maps use ordinary loading', () => {
  const c = fixture();
  c.parallel.callEvent(232);
  c.tasks.shift()();
  c.$dataMap = {};
  c.parallel.callEvent(232);
  c.tasks.shift()();
  c.$gameMap._events[1]._interpreter = null;
  c.parallel.callEvent(232);
  c.tasks.shift()();
  c.other.callEvent(300);
  c.tasks.shift()();
  assert.equal(Array.from(c.reads).join(','), '232,232,232,300');
  assert.equal(c.PMJS.omoriCallEventMaps.diagnostics().cached, 0);
});

test('an intervening cross-map load keeps a queued cache reply on the ordinary path', async () => {
  const c = fixture();
  c.parallel.callEvent(232);
  c.tasks.shift()();
  c.parallel.callEvent(232);
  c.other.callEvent(233);
  c.tasks.shift()();
  await Promise.resolve();
  assert.equal(c.$callEventMap, undefined);
  c.tasks.shift()();
  c.other.processCallEvent();
  assert.equal(c.other.list[0].value, 233);
  c.tasks.shift()();
  assert.equal(Array.from(c.reads).join(','), '232,233,232');
});
