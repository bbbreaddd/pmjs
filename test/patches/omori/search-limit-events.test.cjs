'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(require.resolve('../../../patches/omori/search-limit.js'), 'utf8');
const fields = source.slice(source.indexOf('function field('), source.indexOf('function descriptor('));
const events = source.slice(source.indexOf('function eventFields('), source.indexOf('function followersReady('));

function Game_Event() {
  this._x = 0; this._y = 0; this._through = false; this._priorityType = 1;
}
const positionGetters = [function() { return this._x; }, function() { return this._y; }];
Object.defineProperty(Game_Event.prototype, 'x', { get: positionGetters[0] });
Object.defineProperty(Game_Event.prototype, 'y', { get: positionGetters[1] });
const names = ['pos', 'posNt', 'isThrough', 'isNormalPriority', 'isWithinHitboxes'];
for (const name of names) Game_Event.prototype[name] = function() {};
function check(array, admitted) {
  const context = vm.createContext({ array, admitted, qualificationStats: {eventHits:0,eventLayouts:0}, Game_Event, eventPosition: Game_Event.prototype.pos, positionGetters, descriptor: Object.getOwnPropertyDescriptor,
    known: () => true, method: (object,name) => object[name], hasOwn: Object.hasOwn, lookupGetter: Object.prototype.__lookupGetter__,
    isProxy: require('node:util').types.isProxy,
    sets: new Map(names.map(name => [name, new Set([Game_Event.prototype[name]])])) });
  return vm.runInContext('var unsafe = {};\n' + fields + '\n' + events + '\neventFields(array, admitted)', context);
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
