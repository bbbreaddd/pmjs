'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../../patches/omori/event-page-refresh.js'), 'utf8');

// A reduced engine: the methods the patch names, with their game behavior.
const engine = `
function Store() { this._data = {}; }
function store(fallback) {
  function Type() { this._data = {}; }
  Type.prototype.value = function(key) { return fallback === false ? !!this._data[key] : this._data[key] || 0; };
  Type.prototype.setValue = function(key, value) { this._data[key] = value; this.onChange(); };
  Type.prototype.onChange = function() { $gameMap.requestRefresh(); };
  return Type;
}
var Game_Switches = store(false), Game_Variables = store(0), Game_SelfSwitches = store(false), Game_SelfVariables = store(0);
function Game_Event(mapId, id, pages) { this._mapId = mapId; this._eventId = id; this.pages = pages; this._pageIndex = -2; this.refresh(); }
Game_Event.prototype.event = function() { return { pages: this.pages }; };
Game_Event.prototype.refresh = function() { evaluations++; this._pageIndex = this._erased ? -1 : this.findProperPageIndex(); };
Game_Event.prototype.findProperPageIndex = function() {
  for (var i = this.pages.length - 1; i >= 0; i--) if (this.meetsConditions(this.pages[i])) return i;
  return -1;
};
Game_Event.prototype.meetsConditions = function(page) {
  var c = page.conditions;
  if (c.switch1Valid && !$gameSwitches.value(c.switch1Id)) return false;
  if (c.switch2Valid && !$gameSwitches.value(c.switch2Id)) return false;
  if (c.variableValid && $gameVariables.value(c.variableId) < c.variableValue) return false;
  if (c.selfSwitchValid && !$gameSelfSwitches.value([this._mapId, this._eventId, c.selfSwitchCh])) return false;
  if (c.selfVariableValid && $gameSelfVariables.value([this._mapId, this._eventId, c.selfVariableId]) < c.selfVariableValue) return false;
  if (c.scriptValid && !scriptCondition()) return false;
  return true;
};
function Game_CommonEvent(data) { this.data = data; this.refresh(); }
Game_CommonEvent.prototype.event = function() { return this.data; };
Game_CommonEvent.prototype.isActive = function() { return this.data.trigger === 2 && $gameSwitches.value(this.data.switchId); };
Game_CommonEvent.prototype.refresh = function() { this.active = !!this.isActive(); };
function Game_Map() { this._events = []; this._commonEvents = []; this._needsRefresh = false; }
Game_Map.prototype.setup = function(events, commons) { this._events = events; this._commonEvents = commons; this._needsRefresh = true; };
Game_Map.prototype.requestRefresh = function() { this._needsRefresh = true; };
Game_Map.prototype.refresh = function() {
  this._events.forEach(event => event.refresh()); this._commonEvents.forEach(event => event.refresh()); this._needsRefresh = false;
};
Game_Map.prototype.refreshIfNeeded = function() { if (this._needsRefresh) this.refresh(); };
var evaluations = 0, scriptCondition = () => false;
var $gameSwitches = new Game_Switches(), $gameVariables = new Game_Variables();
var $gameSelfSwitches = new Game_SelfSwitches(), $gameSelfVariables = new Game_SelfVariables();
var $gameMap = new Game_Map();
`;

function world({ patched = true, mismatch = null, mods = null, enabled = true } = {}) {
  const refused = [];
  let install;
  const context = vm.createContext({ PMJS: {
    omori: { sourceIdentity: () => ({ mods }) }, methods: { sourceMismatch: () => mismatch },
    optimizations: { register() {}, isEnabled: () => enabled, refuse(_id, reason) { refused.push(reason); } },
    phases: { on(_phase, _id, callback) { install = callback; } } } });
  vm.runInContext(engine, context);
  if (patched) { vm.runInContext(source, context); install(); }
  const run = code => vm.runInContext(code, context);
  return { run, refused, context,
    setup(events, commons = []) {
      context.spec = { events, commons };
      run(`$gameMap.setup(spec.events.map((pages, index) => new Game_Event(1, index + 1, pages)),
        spec.commons.map(data => new Game_CommonEvent(data))); $gameMap.refreshIfNeeded(); evaluations = 0;`);
    },
    state: () => JSON.stringify(run('[$gameMap._events.map(event => event._pageIndex), $gameMap._commonEvents.map(event => event.active)]')) };
}
const page = conditions => ({ conditions });

test('writes that keep the value or that no page depends on do not refresh the events', () => {
  const w = world();
  w.setup([[page({}), page({ switch1Valid: true, switch1Id: 5 })], [page({ variableValid: true, variableId: 3, variableValue: 2 })],
    [page({}), page({ selfSwitchValid: true, selfSwitchCh: 'A' })]], [{ trigger: 2, switchId: 8 }]);
  const evaluations = code => { w.run('evaluations = 0;' + code + ';$gameMap.refreshIfNeeded();'); return w.run('evaluations'); };
  assert.equal(evaluations('$gameSwitches.setValue(6, true); $gameVariables.setValue(4, 9)'), 0);
  assert.equal(evaluations("$gameSelfSwitches.setValue([2, 3, 'A'], true); $gameSelfSwitches.setValue([1, 3, 'B'], true)"), 0);
  assert.equal(evaluations('$gameSwitches.setValue(5, false)'), 0);
  assert.equal(evaluations('$gameSwitches.setValue(5, true)'), 3);
  assert.equal(evaluations('$gameSwitches.setValue(5, true)'), 0);
  assert.equal(evaluations('$gameVariables.setValue(3, 7)'), 3);
  assert.equal(evaluations("$gameSelfSwitches.setValue([1, 3, 'A'], true)"), 3);
  assert.equal(evaluations('$gameSwitches.setValue(8, true)'), 3);
  assert.equal(w.state(), '[[1,0,1],[true]]');
  // Arrays are changed in place, so writing the same one again says nothing about its contents.
  assert.equal(evaluations('var list = []; $gameVariables.setValue(3, list)'), 3);
  assert.equal(evaluations('$gameVariables.setValue(3, list)'), 3);
});

test('an outstanding request is never dropped', () => {
  const w = world();
  w.setup([[page({ switch1Valid: true, switch1Id: 5 })]]);
  w.run('$gameMap.requestRefresh(); $gameSwitches.setValue(99, true)');
  assert.equal(w.run('$gameMap._needsRefresh'), true);
});

test('loaded, rebuilt and scripted maps refresh as before', () => {
  const w = world();
  w.setup([[page({ switch1Valid: true, switch1Id: 5 })]]);
  w.run('var loaded = new Game_Map(); loaded._events = $gameMap._events; loaded._commonEvents = []; $gameMap = loaded; $gameSwitches.setValue(99, true);');
  assert.equal(w.run('$gameMap._needsRefresh'), true);
  w.run('$gameMap.refreshIfNeeded(); $gameSwitches.setValue(98, true)');
  assert.equal(w.run('$gameMap._needsRefresh'), false);
  w.run('$gameMap._events = $gameMap._events.slice(); $gameSwitches.setValue(97, true)');
  assert.equal(w.run('$gameMap._needsRefresh'), true);
  w.setup([[page({ scriptValid: true })]]);
  w.run('$gameSwitches.setValue(96, true)');
  assert.equal(w.run('$gameMap._needsRefresh'), true);
});

test('changed sources, changed mods and the disabled state keep every refresh', () => {
  for (const options of [{ mismatch: { method: 'x' } }, { mods: { valid: false } }, { enabled: false }]) {
    const w = world(options);
    w.setup([[page({ switch1Valid: true, switch1Id: 5 })]]);
    w.run('$gameSwitches.setValue(99, true)');
    assert.equal(w.run('$gameMap._needsRefresh'), true);
  }
});

test('random stories give every event the same page as the original', () => {
  let seed = 7;
  const random = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const condition = () => {
    const c = {};
    if (random(2)) { c.switch1Valid = true; c.switch1Id = random(12); }
    if (!random(4)) { c.switch2Valid = true; c.switch2Id = random(12); }
    if (!random(3)) { c.variableValid = true; c.variableId = random(12); c.variableValue = random(4); }
    if (!random(3)) { c.selfSwitchValid = true; c.selfSwitchCh = 'AB'[random(2)]; }
    if (!random(5)) { c.selfVariableValid = true; c.selfVariableId = random(3); c.selfVariableValue = random(3); }
    return page(c);
  };
  const pages = () => Array.from({ length: 1 + random(4) }, condition);
  let dropped = 0;
  for (let story = 0; story < 30; story++) {
    const a = world(), b = world({ patched: false });
    const events = Array.from({ length: 6 }, pages), commons = Array.from({ length: 3 }, () => ({ trigger: 1 + random(2), switchId: random(12) }));
    a.setup(events, commons); b.setup(events, commons);
    for (let step = 0; step < 150; step++) {
      const both = code => { a.run(code); b.run(code); };
      const kind = random(40);
      if (kind === 0) { a.context.more = b.context.more = pages(); both('$gameMap._events[2].pages = more; $gameMap._events[2].findProperPageIndex(); $gameMap._events[2].refresh()'); }
      else if (kind === 1) { a.context.more = b.context.more = pages(); both('$gameMap._events.push(new Game_Event(1, $gameMap._events.length + 1, more))'); }
      else if (kind === 2) both(`$gameMap._events[${random(6)}]._erased = true; $gameMap.requestRefresh()`);
      else if (kind < 14) both(`$gameSwitches.setValue(${random(20)}, ${!!random(2)})`);
      else if (kind < 26) both(`$gameVariables.setValue(${random(20)}, ${random(5)})`);
      else if (kind < 34) both(`$gameSelfSwitches.setValue([1, ${1 + random(8)}, '${'AB'[random(2)]}'], ${!!random(2)})`);
      else both(`$gameSelfVariables.setValue([1, ${1 + random(8)}, ${random(3)}], ${random(4)})`);
      if (random(3)) { both('$gameMap.refreshIfNeeded()'); assert.equal(a.state(), b.state(), 'story ' + story + ' step ' + step); }
    }
    dropped += a.run('PMJS.omoriEventPageRefresh.diagnostics().dropped');
  }
  assert.ok(dropped > 1000);
});
