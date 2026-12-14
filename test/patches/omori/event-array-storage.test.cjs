'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const crypto = require('node:crypto');
const source = fs.readFileSync(require.resolve('../../../patches/omori/event-array-storage.js'), 'utf8');
function harness(plugin, enabled = true) {
  let intercept;
  const c = vm.createContext({ __pmjsBuiltinRequire: require, PMJS: {
    plugins: { interceptLoad(name, id, fn) { intercept = fn; } },
    phases: { on(phase, id, fn) { fn(); } },
    optimizations: { register() {}, isEnabled() { return enabled; }, refuse() {} },
    methods: { matchesText(text, hash) {
      return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex') === hash;
    } }
  } });
  const hash = crypto.createHash('sha256').update(plugin || '').digest('hex');
  vm.runInContext(source.replace(/'389bbf[0-9a-f]+'/,
    JSON.stringify(plugin === undefined ? 'unrecognized' : hash)), c);
  return { c, transform(text) { return intercept(fn => fn(text)); } };
}

test('insertion preserves array identity, holes, event identities and property descriptors', () => {
  const { c } = harness();
  const event = {}, first = {}, original = [], candidate = [];
  original[2] = candidate[2] = first;
  original[1001] = event;
  assert.equal(c.PMJS.omoriEventArray.prepare(candidate, 1001), candidate);
  candidate[1001] = event;
  assert.deepEqual(Object.getOwnPropertyDescriptors(candidate), Object.getOwnPropertyDescriptors(original));
  assert.equal(candidate[2], first);
  assert.equal(1000 in candidate, false);
  assert.equal(c.PMJS.omoriEventArray.diagnostics().growths, 1);
});

test('setters and proxy traps observe the original insertion, without preliminary length mutation', () => {
  const { c } = harness();
  for (const kind of ['inherited-setter', 'array-proxy', 'prototype-proxy']) {
    function run(prepare) {
      const trace = [], a = [];
      let array = a;
      if (kind === 'inherited-setter') {
        const prototype = Object.create(Array.prototype);
        Object.defineProperty(prototype, 1001, { set(value) { trace.push(['setter', this.length, value]); } });
        Object.setPrototypeOf(a, prototype);
      } else if (kind === 'array-proxy') {
        array = new Proxy(a, { get(target, key) { trace.push(['get', key]); return Reflect.get(target, key); },
          set(target, key, value) { trace.push(['set', key]); return Reflect.set(target, key, value); } });
      } else {
        Object.setPrototypeOf(a, new Proxy(Array.prototype, { getOwnPropertyDescriptor(target, key) {
          trace.push(['descriptor', key]); return Reflect.getOwnPropertyDescriptor(target, key);
        } }));
      }
      prepare(array, 1001)[1001] = 7;
      return { trace, length: a.length };
    }
    assert.deepEqual(run(c.PMJS.omoriEventArray.prepare), run(a => a), kind);
  }
});

test('locked arrays and very large indices retain ordinary writes and failures', () => {
  const { c } = harness();
  for (const make of [() => Object.preventExtensions([]), () => Object.freeze([]),
    () => Object.defineProperty([], 'length', { writable: false })]) {
    const a = make();
    assert.equal(c.PMJS.omoriEventArray.prepare(a, 1001), a);
    assert.equal(a.length, 0);
    assert.throws(() => { a[1001] = 1; }, TypeError);
  }
  const a = [];
  assert.equal(c.PMJS.omoriEventArray.prepare(a, 1000000), a);
  assert.equal(a.length, 0);
});

test('source transform inserts preparation after construction and preserves restore evaluation order', () => {
  const plugin = `
    var Game_Map = function() {};
    Game_Map.prototype.spawn = function(spawnId) {
      var spawnedEvent = construct();
      this._events[spawnId] = spawnedEvent;
    };
    Game_Map.prototype.restore = function(i, spawnedEvent) {
      this._events[i + Yanfly.Param.EventSpawnerID] = spawnedEvent;
    };`;
  const { c, transform } = harness(plugin);
  const transformed = transform(plugin);
  assert.notEqual(transformed, plugin);
  const trace = [], array = [], event = {};
  c.construct = () => { trace.push(['construct', array.length]); return event; };
  c.Yanfly = { Param: { get EventSpawnerID() { trace.push(['index', array.length]); return 1000; } } };
  vm.runInContext(transformed, c);
  const map = new c.Game_Map();
  Object.defineProperty(map, '_events', { get() { trace.push(['events', array.length]); return array; } });
  map.spawn(1001);
  assert.deepEqual(trace, [['construct', 0], ['events', 0]]);
  trace.length = 0;
  map.restore(2, event);
  assert.deepEqual(trace, [['events', 1002], ['index', 1002]]);
  assert.equal(array[1002], event);
  c.construct = () => { throw new Error('construction failed'); };
  assert.throws(() => map.spawn(2000), /construction failed/);
  assert.equal(array.length, 1003);
});

test('unrecognized and disabled plugin sources remain unchanged', () => {
  const plugin = 'this._events[spawnId] = spawnedEvent;';
  assert.equal(harness().transform(plugin), plugin);
  assert.equal(harness(plugin, false).transform(plugin), plugin);
});

test('a long-array rebuild preserves holes, zero, symbols and non-index properties', () => {
  const { c } = harness();
  vm.runInContext(`
    globalThis.array = new Array(1002);
    array[2] = { id: 2 }; array[1001] = { id: 1001 };
    array[Symbol.for('marker')] = 7;
    Object.defineProperty(array, 'note', { get() { throw Error('getter executed'); } });
    globalThis.before = Object.getOwnPropertyDescriptors(array);
    PMJS.omoriEventArray.prepare(array, 1002);
    globalThis.after = Object.getOwnPropertyDescriptors(array);
  `, c);
  c.before.length.value = 1003;
  assert.deepEqual(c.after, c.before);
  assert.equal(0 in c.array, false);
  assert.equal(c.PMJS.omoriEventArray.diagnostics().rebuilds, 1);
  vm.runInContext('array[0] = undefined; PMJS.omoriEventArray.prepare(array, 1003);', c);
  assert.equal(Object.hasOwn(c.array, 0), true);
  assert.equal(c.PMJS.omoriEventArray.diagnostics().rebuilds, 1);
});

test('non-default indexed descriptors prevent rebuilding without executing accessors', () => {
  for (const attributes of ['get() { throw Error("getter executed"); }, configurable: true',
    'value: {}, writable: false, enumerable: true, configurable: true',
    'value: {}, writable: true, enumerable: false, configurable: true',
    'value: {}, writable: true, enumerable: true, configurable: false']) {
    const { c } = harness();
    vm.runInContext('globalThis.array = new Array(1002); Object.defineProperty(array, 900, {' + attributes + '});', c);
    const before = Object.getOwnPropertyDescriptor(c.array, 900);
    c.PMJS.omoriEventArray.prepare(c.array, 1002);
    assert.deepEqual(Object.getOwnPropertyDescriptor(c.array, 900), before);
    assert.equal(c.PMJS.omoriEventArray.diagnostics().rebuilds, 0);
  }
});

test('rebuilding retains an existing zero slot and limits work on populated arrays', () => {
  const { c } = harness();
  vm.runInContext(`
    globalThis.array = new Array(1002); array[0] = undefined; array[1001] = {};
    globalThis.original = Object.getOwnPropertyDescriptors(array);
    PMJS.omoriEventArray.prepare(array, 1002);
    globalThis.restored = Object.getOwnPropertyDescriptors(array);
  `, c);
  c.original.length.value = 1003;
  assert.deepEqual(c.restored, c.original);
  assert.equal(Object.hasOwn(c.array, 0), true);
  assert.equal(c.PMJS.omoriEventArray.diagnostics().rebuilds, 1);
  vm.runInContext(`
    globalThis.dense = new Array(5000).fill(null);
    PMJS.omoriEventArray.prepare(dense, 5000);
  `, c);
  assert.equal(c.dense.length, 5001);
  assert.equal(c.dense[0], null);
  assert.equal(c.PMJS.omoriEventArray.diagnostics().rebuilds, 1);
});

test('inherited descriptor get/set fields cannot observe or interrupt rebuilding', () => {
  for (const key of ['get', 'set']) for (const kind of ['accessor', 'undefined-data']) {
    const { c } = harness();
    c.key = key; c.kind = kind;
    vm.runInContext(`
      var array = new Array(1002); array[2] = {}; array[1001] = {};
      var before = Object.getOwnPropertyDescriptors(array), observed = [];
      var pollution = kind === 'accessor'
        ? { __proto__: null, configurable: true, get: function() { observed.push(array.length); return undefined; } }
        : { __proto__: null, configurable: true, value: undefined };
      Object.defineProperty(Object.prototype, key, pollution);
      try { PMJS.omoriEventArray.prepare(array, 1002); }
      finally { delete Object.prototype[key]; }
      var after = Object.getOwnPropertyDescriptors(array);
      before.length.value = 1003;
    `, c);
    assert.deepEqual(c.after, c.before, key + ': ' + kind);
    assert.equal(c.observed.length, 0);
    assert.equal(c.PMJS.omoriEventArray.diagnostics().rebuilds, 1);
  }
});

test('later WeakSet method replacements cannot mutate the array during preparation', () => {
  const { c } = harness();
  vm.runInContext(`
    var array = new Array(1002); array[2] = {}; array[1001] = {};
    var before = Object.getOwnPropertyDescriptors(array), calls = 0;
    var savedHas = WeakSet.prototype.has, savedAdd = WeakSet.prototype.add;
    WeakSet.prototype.has = function(value) { calls++; Object.preventExtensions(value); return false; };
    WeakSet.prototype.add = function(value) { calls++; Object.freeze(value); return this; };
    try { PMJS.omoriEventArray.prepare(array, 1002); }
    finally { WeakSet.prototype.has = savedHas; WeakSet.prototype.add = savedAdd; }
    var after = Object.getOwnPropertyDescriptors(array);
    before.length.value = 1003;
  `, c);
  assert.equal(c.calls, 0);
  assert.equal(Object.isExtensible(c.array), true);
  assert.deepEqual(c.after, c.before);
  assert.equal(c.PMJS.omoriEventArray.diagnostics().rebuilds, 1);
});

test('prepared insertion matches ordinary assignment in strict and non-strict callers', () => {
  const cases = {
    sparse: '',
    zero: 'array[0] = undefined;',
    nonextensible: 'Object.preventExtensions(array);',
    frozen: 'Object.freeze(array);',
    lockedLength: 'Object.defineProperty(array, "length", { writable: false });',
    ownSetter: 'Object.defineProperty(array, 1002, { set(value) { trace.push("set:" + value.id); }, configurable: true });',
    inheritedSetter: 'var proto = Object.create(Array.prototype); Object.defineProperty(proto, 1002, { set(value) { trace.push("set:" + value.id); } }); Object.setPrototypeOf(array, proto);',
    indexedGetter: 'Object.defineProperty(array, 900, { get() { trace.push("get:900"); return seed; }, configurable: true });',
    readonlySlot: 'Object.defineProperty(array, 900, { value: seed, writable: false, enumerable: true, configurable: true });',
    proxy: 'receiver = new Proxy(array, { get(target, key, owner) { trace.push("get:" + String(key)); return Reflect.get(target, key, owner); }, set(target, key, value, owner) { trace.push("set:" + String(key)); return Reflect.set(target, key, value, owner); } });',
    proxyPrototype: 'Object.setPrototypeOf(array, new Proxy(Array.prototype, { getOwnPropertyDescriptor(target, key) { trace.push("descriptor:" + String(key)); return Reflect.getOwnPropertyDescriptor(target, key); } }));',
    revokedProxy: 'var proxy = Proxy.revocable(array, {}); receiver = proxy.proxy; proxy.revoke();',
    stringKey: 'index = "1002";',
    fractionalKey: 'index = 1002.5;',
    negativeKey: 'index = -1;',
    symbolKey: 'index = Symbol.for("slot");',
    coercibleKey: 'index = { [Symbol.toPrimitive](hint) { trace.push("coerce:" + hint); return "1002"; } };',
    aboveLimit: 'index = 65536;',
    nonArray: 'array = Object.create(null); receiver = array; Object.defineProperty(array, "length", { get() { trace.push("length"); throw Error("length read"); } });',
    undefinedValue: 'value = undefined;'
  };
  for (const [name, setup] of Object.entries(cases)) for (const strict of [false, true]) {
    const { c } = harness();
    c.setup = setup; c.strict = strict;
    vm.runInContext(`
      var seed = { id: 2 }, payload = { id: 1002 };
      function run(candidate) {
        var array = new Array(1002), receiver = array, index = 1002, value = payload, trace = [];
        array[2] = seed; array[1001] = seed;
        eval(setup);
        var body = (strict ? '"use strict";' : '') + (candidate
          ? 'return prepare(receiver, index)[index] = value;'
          : 'return receiver[index] = value;');
        var write = Function('prepare', 'receiver', 'index', 'value', body);
        var result, error = null;
        try { result = write(PMJS.omoriEventArray.prepare, receiver, index, value); }
        catch (failure) { error = failure.name; }
        var calls = trace.slice();
        var descriptors = Object.getOwnPropertyDescriptors(array);
        var state = Reflect.ownKeys(descriptors).map(function(key) {
          var d = descriptors[key], item = { key: String(key), enumerable: d.enumerable, configurable: d.configurable };
          if (Object.hasOwn(d, 'value')) {
            item.writable = d.writable;
            item.value = d.value === seed ? 'seed' : d.value === payload ? 'payload' : d.value;
          } else {
            item.get = d.get && Function.prototype.toString.call(d.get);
            item.set = d.set && Function.prototype.toString.call(d.set);
          }
          return item;
        });
        return { error: error, result: result === payload ? 'payload' : result, calls: calls, state: state };
      }
      globalThis.ordinary = run(false);
      globalThis.prepared = run(true);
    `, c);
    assert.deepEqual(c.prepared, c.ordinary, name + ': strict=' + strict);
  }
});

test('insertion during active iterations preserves visits and length behavior', () => {
  for (const mode of ['filter', 'forEach', 'forOf', 'forIn']) {
    const { c } = harness(); c.mode = mode;
    vm.runInContext(`
      function run(candidate) {
        var array = new Array(1002); array[2] = { id: 2 }; array[1001] = { id: 1001 };
        var ids = [], inserted = false;
        function visit(event) {
          if (event && event.id === 2 && !inserted) {
            inserted = true;
            if (candidate) PMJS.omoriEventArray.prepare(array, 1002)[1002] = { id: 1002 };
            else array[1002] = { id: 1002 };
          }
          if (event) ids.push(event.id);
          return !!event;
        }
        if (mode === 'filter') array.filter(visit);
        else if (mode === 'forEach') array.forEach(visit);
        else if (mode === 'forOf') { for (var event of array) visit(event); }
        else { for (var key in array) visit(array[key]); }
        return { ids: ids, length: array.length, keys: Object.keys(array) };
      }
      globalThis.ordinary = run(false); globalThis.prepared = run(true);
    `, c);
    assert.deepEqual(c.prepared, c.ordinary, mode);
  }
});

test('writer coverage tracks same-length inserts and refuses replaced writers', () => {
  const plugin = `
    var Game_Map = function() {};
    Game_Map.prototype.spawnEvent = function(spawnId, spawnedEvent) {
      this._events[spawnId] = spawnedEvent;
    };
    Game_Map.prototype.restoreSpawnedEvents = function(i, spawnedEvent) {
      this._events[i + Yanfly.Param.EventSpawnerID] = spawnedEvent;
    };`;
  const { c, transform } = harness(plugin);
  vm.runInContext(transform(plugin), c);
  c.Yanfly = { Param: { EventSpawnerID: 2 } };
  const map = new c.Game_Map();
  map._events = new Array(4);
  const storage = c.PMJS.omoriEventArray;
  assert.equal(storage.layoutRevision(map._events), 0);
  map.spawnEvent(2, {});
  assert.equal(map._events.length, 4);
  assert.equal(storage.layoutRevision(map._events), 1);
  map.restoreSpawnedEvents(0, {});
  assert.equal(map._events.length, 4);
  assert.equal(storage.layoutRevision(map._events), 2);
  c.Game_Map.prototype.spawnEvent = () => {};
  assert.equal(storage.layoutRevision(map._events), undefined);
});
