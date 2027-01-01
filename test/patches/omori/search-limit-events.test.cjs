'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(require.resolve('../../../patches/omori/search-limit.js'), 'utf8');
const fields = source.slice(source.indexOf('function field('), source.indexOf('function descriptor('));
const events = source.slice(source.indexOf('function liveEventFields('), source.indexOf('function followersReady('));

function Game_Event() {
  this._x = 0; this._y = 0; this._through = false; this._priorityType = 1;
}
const positionGetters = [function() { return this._x; }, function() { return this._y; }];
Object.defineProperty(Game_Event.prototype, 'x', { get: positionGetters[0] });
Object.defineProperty(Game_Event.prototype, 'y', { get: positionGetters[1] });
const names = ['pos', 'posNt', 'isThrough', 'isNormalPriority', 'isWithinHitboxes'];
for (const name of names) Game_Event.prototype[name] = function() {};
function check(array, admitted, revision, eventRecords) {
  const context = vm.createContext({ array, admitted, revision, eventRecords, qualificationStats: {eventHits:0,eventLayouts:0,eventArrayHits:0,eventArrayAudits:0}, Game_Event, eventPosition: Game_Event.prototype.pos, positionGetters, descriptor: Object.getOwnPropertyDescriptor,
    known: () => true, method: (object,name) => object[name], hasOwn: Object.hasOwn, lookupGetter: Object.prototype.__lookupGetter__,
    isProxy: require('node:util').types.isProxy,
    sets: new Map(names.map(name => [name, new Set([Game_Event.prototype[name]])])) });
  return vm.runInContext('var unsafe = {};\n' + fields + '\n' + events + '\neventFields(array, admitted, revision)', context);
}

test('holes are skipped while non-enumerable events and invalid replacements are checked', () => {
  const array = new Array(10002), valid = new Game_Event();
  array[2] = valid;
  Object.defineProperty(array, 9000, { value: valid, writable: true, enumerable: false });
  assert.equal(check(array), true);
  array[9000] = {};
  assert.equal(check(array), false);
  array[9000] = valid;
  assert.equal(check(array), true);
});

test('owned and inherited indexed getters reject admission without invoking the getter', () => {
  for (const inherited of [false, true]) {
    const array = new Array(1002), target = inherited ? Object.create(Array.prototype) : array;
    if (inherited) Object.setPrototypeOf(array, target);
    let calls = 0;
    Object.defineProperty(target, 900, { get() { calls++; throw new Error('getter executed'); } });
    assert.equal(check(array), false);
    assert.equal(calls, 0);
  }
});

test('new slots and getters are rechecked after an earlier successful admission', () => {
  const array = new Array(1002);
  array[2] = new Game_Event();
  assert.equal(check(array), true);
  array[950] = {};
  assert.equal(check(array), false);
  array[950] = new Game_Event();
  assert.equal(check(array), true);
  let calls = 0;
  Object.defineProperty(array[950], '_x', { get() { calls++; throw Error('getter executed'); } });
  assert.equal(check(array), false);
  assert.equal(calls, 0);
});

test('non-index properties do not become event candidates', () => {
  const array = new Array(1002);
  array.extra = {};
  array['01'] = {};
  array[-1] = {};
  assert.equal(check(array), true);
});

function reader() {
  const unsafe = {};
  const declaration = source.match(/      function field\(object, name\) \{[\s\S]*?(?=      function descriptor)/)[0];
  const field = vm.runInNewContext('(' + declaration.trim() + ')', {
    unsafe, isProxy: require('node:util').types.isProxy, hasOwn: Object.hasOwn, lookupGetter: Object.prototype.__lookupGetter__
  });
  return { field, unsafe };
}
test('qualification reads own data and distinguishes missing and inherited properties', () => {
  const { field, unsafe } = reader();
  const object = Object.assign(Object.create({ inherited: 7 }), { value: 0, empty: undefined });
  assert.equal(field(object, 'value'), 0);
  assert.equal(field(object, 'empty'), undefined);
  assert.equal(field(object, 'missing'), undefined);
  assert.equal(field(object, 'inherited'), unsafe);
  assert.equal(field(Object.assign(Object.create(null), { value: 3 }), 'value'), 3);
});
test('qualification does not execute getters or proxy traps', () => {
  const { field, unsafe } = reader();
  let observed = 0;
  const object = Object.create({ get inherited() { observed++; return 1; } });
  Object.defineProperty(object, 'own', { get() { observed++; return 2; } });
  assert.equal(field(object, 'own'), unsafe);
  assert.equal(field(object, 'inherited'), unsafe);
  assert.equal(field(new Proxy({}, { getOwnPropertyDescriptor() { observed++; return undefined; } }), 'x'), unsafe);
  assert.equal(observed, 0);
  Object.defineProperty(object, 'inherited', { value: 4 });
  assert.equal(field(object, 'inherited'), 4);
  assert.equal(observed, 0);
});
test('setter-only properties have an inert undefined read', () => {
  const { field } = reader();
  let writes = 0;
  const object = {};
  Object.defineProperty(object, 'x', { set() { writes++; } });
  assert.equal(field(object, 'x'), undefined);
  assert.equal(writes, 0);
});

test('qualification rejects proxy prototypes without executing their traps', () => {
  const { field, unsafe } = reader();let observed=0;
  const prototype=new Proxy({}, {has(){observed++;return false;},getPrototypeOf(){observed++;return null;},getOwnPropertyDescriptor(){observed++;return undefined;}});
  assert.equal(field(Object.create(prototype),'missing'),unsafe);assert.equal(observed,0);
});


test('admitted events retain live collision fields and still reject changed instance callbacks', () => {
  const event = new Game_Event(), array = [event], admitted = new WeakSet();
  assert.equal(check(array, admitted), true); assert.equal(admitted.has(event), true);
  event._x = 12; event._through = true; event._priorityType = 0;
  event._addedHitboxUp = 3; event._addedHitboxDown = 1; event._addedHitboxLeft = 2; event._addedHitboxRight = 0;
  assert.equal(check(array, admitted), true);
  event._priorityType = 'invalid'; assert.equal(check(array, admitted), false); event._priorityType = 1;
  event.posNt = function changed() {}; assert.equal(check(array, admitted), false); delete event.posNt;
  array.push({}); assert.equal(check(array, admitted), false);
});

test('reviewed maps reuse method qualification while other searches recheck it', () => {
  const start = source.indexOf('PMJS.mv.pathfinding.isPureSearch = function');
  const end = source.indexOf("if (!playerSearch && (method(mover, 'isCollidedWithCharacters')", start);
  const firstActorLookup = function actor() {};
  let actorLookup = firstActorLookup;
  let recognizedMethods = true;
  let revoked = false;
  let audits = 0;
  const reviewedMap = {};
  const pathfinding = {};
  const qualificationStats = { methodHits: 0 };
  vm.runInNewContext('var qualifiedActorLookup;\n' + source.slice(start, end) + 'return true; };', {
    id: 'search-limit',
    PMJS: { mv: { pathfinding }, optimizations: { isEnabled: () => true } },
    Game_Follower: function Game_Follower() {},
    method: () => actorLookup,
    lifecycleEnabled: () => !revoked,
    dataReviewed: map => map === reviewedMap,
    queryMethodsReady: () => { audits++; return recognizedMethods; },
    qualificationStats,
    reject: () => false
  });

  assert.equal(pathfinding.isPureSearch({}, reviewedMap, 15), true);
  assert.equal(pathfinding.isPureSearch({}, reviewedMap, 15), true);
  assert.equal(audits, 1);
  assert.equal(qualificationStats.methodHits, 1);

  recognizedMethods = false;
  assert.equal(pathfinding.isPureSearch({}, {}, 15), false);
  assert.equal(pathfinding.isPureSearch({}, reviewedMap, 15, true), false);
  actorLookup = function changedActor() {};
  assert.equal(pathfinding.isPureSearch({}, reviewedMap, 15), false);
  actorLookup = firstActorLookup;
  revoked = true;
  assert.equal(pathfinding.isPureSearch({}, reviewedMap, 15), false);
  assert.equal(audits, 5);
});

test('reviewed party methods reuse inherited lookups and check instance overrides', () => {
  const start = source.indexOf('function partyMethod(');
  const end = source.indexOf('function known(', start);
  const unsafe = {};
  let inheritedLookups = 0;
  const lookup = vm.runInNewContext(
    'var partyMethods = new WeakMap();\n(' + source.slice(start, end) + ')',
    {
      unsafe,
      hasOwn: Object.hasOwn,
      isProxy: require('node:util').types.isProxy,
      lookupGetter: Object.prototype.__lookupGetter__,
      method(prototype, name) {
        inheritedLookups++;
        return prototype[name];
      }
    }
  );
  function ordinaryActor() {}
  const prototype = { actor: ordinaryActor };
  const first = Object.create(prototype), second = Object.create(prototype);
  assert.equal(lookup(first, 'actor'), ordinaryActor);
  assert.equal(lookup(second, 'actor'), ordinaryActor);
  assert.equal(inheritedLookups, 1);

  function replacementActor() {}
  second.actor = replacementActor;
  assert.equal(lookup(second, 'actor'), replacementActor);
  Object.setPrototypeOf(first, { actor: replacementActor });
  assert.equal(lookup(first, 'actor'), replacementActor);
  assert.equal(inheritedLookups, 2);
  Object.defineProperty(second, 'actor', { get() { throw Error('getter executed'); } });
  assert.equal(lookup(second, 'actor'), unsafe);
});

test('reviewed event layouts retain live fields and recheck same-length slot writes', () => {
  const event = new Game_Event();
  const array = [event];
  const admitted = new WeakSet(), records = new WeakMap();
  assert.equal(check(array, admitted, 0, records), true);
  event._x = 3;
  assert.equal(check(array, admitted, 0, records), true);
  event._through = null;
  assert.equal(check(array, admitted, 0, records), false);
  event._through = false;
  array[0] = {};
  assert.equal(check(array, admitted, 1, records), false);
  let calls = 0;
  Object.defineProperty(array, 0, { get() { calls++; return event; } });
  assert.equal(check(array, admitted, 2, records), false);
  assert.equal(calls, 0);
});

test('party readiness checks live values and rejects changed actor selection', () => {
  const start = source.indexOf('function livePartyCharacter(');
  const end = source.indexOf('function partyReady(', start);
  const follower = { _x: 1, _y: 1, _through: false, _memberIndex: 1 };
  const followers = { _visible: true, _data: [follower] };
  const player = { _x: 2, _y: 1, _through: false, _followers: followers };
  const actor = { _hidden: false, _farawayActorId: 2 };
  const party = { _actors: [1] }, actors = { _data: [null, actor] };
  const switches = { _data: [] }, definitions = [null, {}];
  const context = { $gameParty: party, $gameActors: actors, $gameSwitches: switches, $dataActors: definitions };
  const ready = vm.runInNewContext(source.slice(start, end) + '\npartyRecordReady', context);
  const record = {
    player, followers, data: followers._data, members: [follower], party,
    ids: party._actors, actorIds: [1], actors, actorData: actors._data,
    definitions, switches, switchData: switches._data, faraway: undefined,
    bindings: [{ id: 1, actor, definition: definitions[1], replacement: 2 }]
  };

  follower._x = 4;
  actor._hidden = true;
  assert.equal(ready(record, player), true);
  switches._data[7] = true;
  assert.equal(ready(record, player), false);
  delete switches._data[7];
  actors._data[1] = undefined;
  assert.equal(ready(record, player), false);
  actors._data[1] = actor;
  party._actors[0] = 2;
  assert.equal(ready(record, player), false);
  party._actors[0] = 1;
  follower._addedHitboxUp = 1;
  assert.equal(ready(record, player), false);
});

test('uninitialized restrictions require live zero regions including unwrapped edge reads', () => {
  const start = source.indexOf('var width = gameMap.width()', source.indexOf('PMJS.mv.pathfinding.isPureSearch ='));
  const end = source.indexOf('\n      };', start);
  const context = vm.createContext({
    isProxy: require('node:util').types.isProxy, field: (object, key) => object[key],
    lookupGetter: Object.prototype.__lookupGetter__, reject: () => false,
    level: 0, limit: 1, mover: {x: 0, y: 2}, missingRegions: true,
    terrainRecords: new WeakMap(), qualificationStats: {terrainHits: 0, terrainAudits: 0},
    $dataMap: {}, tileData: {}
  });
  vm.runInContext(`
    const cells = Array(20).fill(0);
    const gameMap = {
      width: () => 4, height: () => 5, isLoopHorizontal: () => true, isLoopVertical: () => false,
      _regions: [cells], _collisionMap: [Array(20).fill(0)], _arrowCollisionMap: [Array(20).fill(15)]
    };
    function qualify(lifetime) { ${source.slice(start, end)} }
  `, context);
  const cells = vm.runInContext('cells', context);
  assert.equal(context.qualify(true), true);
  // Moving left from (0,2) lands at (3,2), but the region lookup reads index 7.
  cells[7] = 20;
  assert.equal(context.qualify(true), false);
  assert.equal(context.qualificationStats.terrainHits, 1);
  assert.equal(context.qualify(false), false);
  cells[7] = 0;
  delete cells[9];
  assert.equal(context.qualify(false), false);
  Object.defineProperty(cells, 9, {get() { throw new Error('region getter ran'); }});
  assert.equal(context.qualify(true), false);
});

test('boot admits the reviewed late YED replacements and retains unknown method guards', () => {
  const start = source.indexOf("PMJS.phases.on('beforeBoot'");
  const boot = source.slice(start, source.indexOf('if (!lifecycleEnabled()) return;', start));
  const lookup = source.slice(source.indexOf('function descriptor('), source.indexOf('function array('));
  const original = () => false, replacement = () => true, other = () => true;
  for (const [installed, captured] of [
    [original, original], [replacement, original], [other, original], [replacement, other]
  ]) {
    function Game_Map() {}
    Game_Map.prototype.isHalfTile = installed;
    Object.defineProperty(Game_Map.prototype, 'currentMapLevel', {get: installed});
    const methods = [[Game_Map.prototype, 'isHalfTile', original]];
    const getters = [undefined, original];
    const sets = new Map([['isHalfTile', new Set([original])]]);
    const context = vm.createContext({
      Game_Map, methods, sets, getters, id: 'search-limit',
      isProxy: require('node:util').types.isProxy, hasOwn: Object.hasOwn,
      lookupGetter: Object.prototype.__lookupGetter__, unsafe: {},
      PMJS: { plugins: { yedHalfTile: { method: replacement, original: captured },
        yedMapLevel: { method: replacement, original: captured } },
        optimizations: { isEnabled: () => true }, phases: { on: (_, __, callback) => callback() } }
    });
    vm.runInContext(lookup + boot + '});', context);
    const map = new Game_Map();
    const accepted = installed === replacement && captured === original;
    assert.equal(methods[0][2], accepted ? replacement : original);
    assert.equal(getters[1], accepted ? replacement : original);
    assert.equal(context.known(map, ['isHalfTile']), installed === original || accepted);
    map.isHalfTile = other;
    assert.equal(context.known(map, ['isHalfTile']), false);
  }
});
