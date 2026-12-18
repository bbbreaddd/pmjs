'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../js/pmjs-mv/event-start-query.js'), 'utf8');

function fixture(recognized = true, beforeBoot = '') {
  let install;
  const context = vm.createContext({
    __pmjsBuiltinRequire: require,
    PMJS: {
      methods: { matchesSource: () => recognized },
      optimizations: { register() {}, isEnabled: () => true, refuse() {} },
      phases: { on(_phase, _id, callback) { install = callback; } }
    }
  });
  vm.runInContext(`
    function Game_Event(starting) { this._starting = starting; }
    Game_Event.prototype.isStarting = function () { return this._starting; };
    function Game_Map() {}
    Game_Map.prototype.events = function() { return this._events.filter(event => !!event); };
    Game_Map.prototype.isAnyEventStarting = function() { return this.events().some(event => event.isStarting()); };
    var original = Game_Map.prototype.isAnyEventStarting;
    var map = new Game_Map();
    map._events = [, new Game_Event(false), null, new Game_Event(true)];
  `, context);
  require('./helpers/runtime-context.cjs').loadMethodsWithOverrides(context);
  vm.runInContext(source, context);
  vm.runInContext(beforeBoot, context);
  install();
  return { context, run: text => vm.runInContext(text, context) };
}

test('the reviewed query reads live starting flags across holes, removals and spawns', () => {
  const { run, context } = fixture();
  assert.equal(run('map.isAnyEventStarting()'), true);
  assert.equal(run('delete map._events[3]; map.isAnyEventStarting()'), false);
  assert.equal(run('map._events[9] = new Game_Event(true); map.isAnyEventStarting()'), true);
  assert.equal(context.PMJS.mv.eventStartQuery.diagnostics().hits, 3);
});

test('custom event predicates and collections retain the guest snapshot query', () => {
  const { run, context } = fixture();
  assert.equal(run('map._events[1].isStarting = () => true; map.isAnyEventStarting()'), true);
  assert.equal(run('map.events = () => []; map.isAnyEventStarting()'), false);
  assert.equal(context.PMJS.mv.eventStartQuery.diagnostics().hits, 0);
});

test('unknown methods stay on the guest implementation', () => {
  assert.equal(fixture(false).run('map.isAnyEventStarting === original'), true);
});

test('array subclasses retain their custom filter behavior', () => {
  const { run, context } = fixture();
  assert.equal(run(`
    class Events extends Array { filter() { return []; } }
    map._events = Events.from(map._events);
    map.isAnyEventStarting();
  `), false);
  assert.equal(context.PMJS.mv.eventStartQuery.diagnostics().hits, 0);
});

test('guest patches to array methods preserve the guest query', () => {
  const { run, context } = fixture(true, 'Array.prototype.some = () => false;');
  assert.equal(run('map.isAnyEventStarting()'), false);
  assert.equal(context.PMJS.mv.eventStartQuery.diagnostics().hits, 0);
});
