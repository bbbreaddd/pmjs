// Stock MV JsonEx deletes temporary metadata, leaving V8 objects in dictionary
// mode. Encode a detached wire graph and rebuild parsed objects to keep live
// objects fast; graphs with serialization hooks use stock behavior on originals.
var PMJS_JSONEX_STOCK = {
  stringify: ['f828473f50eb89841799e5931d5afb03a48be61ecce223823b432ed4ddf8d8a0'],
  parse: ['73b2d0010667280feea4478bee3525547e336af3be36433872315e100c95204f'],
  _encode: ['250424483d8681b975cd188c4f6636664db6101c532d9058b240ce623c151255'],
  _decode: ['a72730ac0df340c3bc74223ab1ac52461dc14bb04fb67d038a13c88b2161cdc5'],
  _cleanMetadata: ['8f5fa23992a701049c8f7309049c70e12480df3e616b452c4da89f51cb6266d2'],
  _generateId: ['4c9a57207fe56570b60f49dac5c8f88abd883596e18a4fa5b1c778d8fdb44ea2'],
  _restoreCircularReference: ['ed4778a641450f2ea7cfa4a163019ff7c3ef43bec7caa8311b93760dcef24063'],
  _linkCircularReference: ['c38de3cdcdeab65a3df36b7b71a6a62c1759471c29677582fe691bbab8dd55be'],
  _getConstructorName: ['99e080a5df92817913e65bcfc037249b66c80a6dade7fe52058966ae3b5be888'],
  _resetPrototype: ['21188628e16c1de249324501336e80828670528e7c72944020ea81919321dcd3']
};

// Capture these before game scripts can replace serialization hooks.
var PMJS_JSONEX_INTRINSICS = {
  parse: JSON.parse, stringify: JSON.stringify,
  objectTag: Object.prototype.toString,
  dateJSON: Date.prototype.toJSON, dateValue: Date.prototype.valueOf,
  dateISO: Date.prototype.toISOString, datePrimitive: Date.prototype[Symbol.toPrimitive],
  numberValue: Number.prototype.valueOf, numberString: Number.prototype.toString,
  stringValue: String.prototype.valueOf, stringString: String.prototype.toString,
  fnHasInstance: Function.prototype[Symbol.hasInstance],
  arrayPush: Array.prototype.push, arrayForEach: Array.prototype.forEach,
  typedTag: (function() {
    var d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag);
    return d && d.get;
  })(),
  fromEntries: Object.fromEntries,
  hasOwn: Object.prototype.hasOwnProperty, setPrototypeOf: Object.setPrototypeOf
};

function installNativeJsonEx() {
  var JsonEx = globalThis.JsonEx;
  if (!JsonEx || typeof JsonEx.stringify !== 'function' || JsonEx._pmjsFastObjects) return;
  var id = 'storage.jsonex-fast-objects';
  PMJS.optimizations.register({ id: id, owner: 'pmjs-mv',
    fallback: 'Stock JsonEx serializes and decodes game objects in place' });
  for (var name in PMJS_JSONEX_STOCK) {
    if (!PMJS.methods.matchesSource(JsonEx[name], PMJS_JSONEX_STOCK[name])) {
      PMJS.optimizations.refuse(id, 'JsonEx.' + name + ' is not the stock MV 1.6 source');
      return;
    }
  }
  if (!PMJS.optimizations.isEnabled(id)) return;

  var methods = {};
  for (var name in PMJS_JSONEX_STOCK) methods[name] = JsonEx[name];
  var native = PMJS_JSONEX_INTRINSICS;
  var utilTypes = __pmjsBuiltinRequire('util').types;
  var isProxy = utilTypes.isProxy;
  var getProto = Object.getPrototypeOf;
  var getDesc = Object.getOwnPropertyDescriptor;
  var unsupported = {};
  var opaqueChecks = [
    utilTypes.isMap, utilTypes.isSet, utilTypes.isWeakMap, utilTypes.isWeakSet,
    utilTypes.isRegExp, utilTypes.isAnyArrayBuffer, utilTypes.isArrayBufferView,
    utilTypes.isPromise, utilTypes.isSymbolObject
  ];

  function reject(reason, path) {
    throw { marker: unsupported, reason: reason, path: path };
  }

  function checkBuiltinPrototypes(path) {
    var globals = [Object.prototype, Array.prototype];
    var globalKeys = ['toJSON', '@', '@c', '@a', '@r', Symbol.toStringTag];
    for (var gi = 0; gi < globals.length; gi++) {
      for (var ki = 0; ki < globalKeys.length; ki++) {
        if (getDesc(globals[gi], globalKeys[ki])) {
          reject('global prototype hook ' + String(globalKeys[ki]), path);
        }
      }
    }
    var primProtos = [Number.prototype, String.prototype, Boolean.prototype];
    var primKeys = ['@', '@c', '@a', '@r', Symbol.toStringTag];
    for (var pi = 0; pi < primProtos.length; pi++) {
      for (var pki = 0; pki < primKeys.length; pki++) {
        if (getDesc(primProtos[pi], primKeys[pki])) {
          reject('primitive prototype hook ' + String(primKeys[pki]), path);
        }
      }
    }
    var metaKeys = ['@', '@c', '@a', '@r'];
    for (var mki = 0; mki < metaKeys.length; mki++) {
      if (getDesc(Symbol.prototype, metaKeys[mki]) ||
          (typeof BigInt === 'function' && getDesc(BigInt.prototype, metaKeys[mki]))) {
        reject('primitive prototype hook ' + metaKeys[mki], path);
      }
    }
    var symTag = getDesc(Symbol.prototype, Symbol.toStringTag);
    if (!symTag || !native.hasOwn.call(symTag, 'value') || symTag.value !== 'Symbol') {
      reject('primitive prototype tag', path);
    }
    var bigTag = typeof BigInt === 'function' && getDesc(BigInt.prototype, Symbol.toStringTag);
    if (bigTag && (!native.hasOwn.call(bigTag, 'value') || bigTag.value !== 'BigInt')) {
      reject('primitive prototype tag', path);
    }
  }

  function fromPrivateEntries(entries, count) {
    // Use a null-prototype iterable and pair records so Object.fromEntries
    // cannot observe modified Array/Map iterators or prototype index setters.
    var iterable = Object.create(null);
    iterable[Symbol.iterator] = function() {
      var index = 0;
      var step = Object.create(null);
      step.done = false;
      var iter = Object.create(null);
      iter.next = function() {
        if (index >= count) {
          step.done = true;
          step.value = undefined;
          return step;
        }
        step.value = entries[index++];
        return step;
      };
      return iter;
    };
    return native.fromEntries(iterable);
  }

  function encodeGraph(root, maxDepth) {
    var ids = new Map();
    var chains = new Map();
    var nextId = 1;

    function chain(value, path) {
      var proto = getProto(value);
      var info = chains.get(proto);
      if (info) return info;
      var props = new Map();
      var ancestors = Object.create(null);
      var ancestorCount = 0;
      var normalArray = false;
      for (var p = proto; p; p = getProto(p)) {
        if (isProxy(p)) reject('proxy prototype', path);
        ancestors[ancestorCount++] = p;
        if (p === Array.prototype) normalArray = true;
        var keys = Reflect.ownKeys(p);
        for (var i = 0; i < keys.length; i++) {
          if (!props.has(keys[i])) props.set(keys[i], getDesc(p, keys[i]));
        }
      }
      info = { props: props, normalArray: normalArray, ancestors: ancestors, ancestorCount: ancestorCount };
      chains.set(proto, info);
      return info;
    }

    function check(value, depth, path) {
      if (depth >= maxDepth) reject('depth limit', path);
      if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        if (typeof value === 'bigint') reject('BigInt', path);
        return { data: false };
      }
      if (isProxy(value)) reject('proxy', path);
      var c = chain(value, path);
      function prop(k) { return getDesc(value, k) || c.props.get(k); }
      function valueOf(k) {
        var d = prop(k);
        if (d && !native.hasOwn.call(d, 'value')) reject('accessor ' + String(k), path);
        return d && d.value;
      }
      var tagDesc = prop(Symbol.toStringTag);
      if (tagDesc && !native.hasOwn.call(tagDesc, 'value') &&
          !(utilTypes.isTypedArray(value) && tagDesc.get === native.typedTag)) {
        reject('custom object tag', path);
      }
      var kind = native.objectTag.call(value);
      var hook = valueOf('toJSON');
      if (typeof value === 'function') {
        if (kind === '[object Object]' || kind === '[object Array]' || typeof hook === 'function' ||
            (depth === 1 && (getDesc(value, '@') || getDesc(value, '@c')))) {
          reject('function serialization hook or root metadata', path);
        }
        return { data: false };
      }
      if (prop('@') || prop('@c')) reject('existing metadata', path);
      if (kind === '[object Date]' && utilTypes.isDate(value)) {
        if (valueOf('toJSON') !== native.dateJSON || valueOf('valueOf') !== native.dateValue ||
            valueOf('toISOString') !== native.dateISO ||
            valueOf(Symbol.toPrimitive) !== native.datePrimitive) {
          reject('modified Date hook', path);
        }
        var dateKeys = Object.keys(value);
        for (var i = 0; i < dateKeys.length; i++) {
          var dk = dateKeys[i];
          var dd = getDesc(value, dk);
          if (!dd || !dd.enumerable) continue;
          if (!native.hasOwn.call(dd, 'value') || typeof dd.value === 'bigint' ||
              (dd.value !== null && (typeof dd.value === 'object' || typeof dd.value === 'function'))) {
            reject('Date own fields', path + '.' + dk);
          }
        }
        return { data: false };
      }
      if (kind !== '[object Object]' && kind !== '[object Array]') {
        if (Array.isArray(value)) reject('tagged array', path);
        if (typeof hook === 'function') reject('opaque toJSON', path);
        if (utilTypes.isNumberObject(value)) {
          if (prop(Symbol.toPrimitive)) reject('boxed primitive conversion', path);
          if (valueOf('valueOf') !== native.numberValue || valueOf('toString') !== native.numberString) {
            reject('modified boxed hook', path);
          }
        } else if (utilTypes.isStringObject(value)) {
          if (prop(Symbol.toPrimitive)) reject('boxed primitive conversion', path);
          if (valueOf('valueOf') !== native.stringValue || valueOf('toString') !== native.stringString) {
            reject('modified boxed hook', path);
          }
        } else if (!utilTypes.isBooleanObject(value)) {
          var knownOpaque = false;
          for (var i = 0; i < opaqueChecks.length; i++) {
            if (opaqueChecks[i](value)) { knownOpaque = true; break; }
          }
          if (!knownOpaque) reject('unreviewed opaque object', path);
        }
        var opaqueKeys = Object.keys(value);
        for (var i = 0; i < opaqueKeys.length; i++) {
          var okKey = opaqueKeys[i];
          var od = getDesc(value, okKey);
          if (!od || !od.enumerable) continue;
          if (!native.hasOwn.call(od, 'value') || typeof od.value === 'bigint' ||
              (od.value !== null && (typeof od.value === 'object' || typeof od.value === 'function'))) {
            reject('opaque enumerable state', path + '.' + okKey);
          }
        }
        return { data: false };
      }
      if (tagDesc) reject('custom object tag', path);
      if (typeof hook === 'function') reject('toJSON', path);
      if (!Object.isExtensible(value)) reject('nonextensible object', path);
      if (valueOf('hasOwnProperty') !== native.hasOwn) reject('custom hasOwnProperty', path);
      var ctor = valueOf('constructor');
      if (typeof ctor !== 'function' || isProxy(ctor)) reject('constructor', path);
      var nameDesc = getDesc(ctor, 'name');
      if (!nameDesc || typeof nameDesc.value !== 'string') reject('constructor name', path);
      var array = Array.isArray(value);
      if (array !== c.normalArray) reject('unusual array prototype', path);
      if (array) {
        c.props.forEach(function(_, key) {
          if (typeof key === 'string' && /^(0|[1-9][0-9]*)$/.test(key)) {
            reject('inherited array index', path);
          }
        });
      }
      return {
        data: true,
        array: array,
        name: nameDesc.value,
        keys: array ? Object.getOwnPropertyNames(value) : Object.keys(value),
        length: array ? value.length : 0
      };
    }

    function seenId(value, path) {
      if (ids.has(value)) return ids.get(value);
      if (isProxy(value)) reject('proxy', path);
      if (getDesc(value, '@c')) reject('existing metadata', path);
      var c = chain(value, path);
      if (c.props.has('@c')) reject('existing metadata', path);
      for (var i = 0; i < c.ancestorCount; i++) {
        if (ids.has(c.ancestors[i])) return ids.get(c.ancestors[i]);
      }
      return undefined;
    }

    function project(value, depth, path) {
      var q = check(value, depth, path);
      if (!q.data) return value;
      var objId = nextId++;
      ids.set(value, objId);
      var out = q.array ?
        Object.setPrototypeOf(new Array(q.length), null) :
        Object.create(null);
      for (var i = 0; i < q.keys.length; i++) {
        var key = q.keys[i];
        var d = getDesc(value, key);
        if (!d || !d.enumerable) {
          if (q.array && /^(0|[1-9][0-9]*)$/.test(key)) {
            reject('non-enumerable array index', path + '.' + key);
          }
          continue;
        }
        var p = path + '.' + key;
        if (!native.hasOwn.call(d, 'value')) reject('enumerable accessor', p);
        var v = d.value;
        if (/^@./.test(key)) {
          if (typeof v === 'bigint' || (v !== null && typeof v === 'object')) {
            reject('reserved metadata key', p);
          }
          if (typeof v !== 'function') out[key] = v;
          continue;
        }
        if (v !== null && typeof v === 'object' && !d.writable) reject('readonly object field', p);
        var ref = v !== null && typeof v === 'object' ? seenId(v, p) : undefined;
        var result;
        if (ref !== undefined) {
          result = { '@r': ref };
        } else {
          var body = project(v, depth + 2, p);
          result = Array.isArray(v) ? { '@c': ids.get(v), '@a': body } : body;
        }
        out[key] = result;
      }
      if (!q.array) {
        out['@c'] = objId;
        if (q.name !== 'Object' && q.name !== 'Array') out['@'] = q.name;
      }
      return out;
    }

    try {
      checkBuiltinPrototypes('$');
      var fnHasInst = getDesc(Function.prototype, Symbol.hasInstance);
      if (getDesc(Array, Symbol.hasInstance) || !fnHasInst || fnHasInst.value !== native.fnHasInstance) {
        reject('custom array instanceof', '$');
      }
      return { ok: true, encoded: project(root, 1, '$'), nextId: nextId };
    } catch (e) {
      if (e && e.marker === unsupported) return { ok: false, reason: e.reason, path: e.path };
      throw e;
    }
  }

  function decodeGraph(raw) {
    var registry = new Map();
    var links = Object.create(null);
    var linkCount = 0;
    var checked = new Set();

    function checkProto(proto, path) {
      for (var p = proto; p; p = getProto(p)) {
        if (checked.has(p)) break;
        if (isProxy(p)) reject('proxy prototype', path);
        var keys = ['@', '@c', '@a', '@r', 'hasOwnProperty', Symbol.toStringTag];
        for (var i = 0; i < keys.length; i++) {
          var key = keys[i];
          var d = getDesc(p, key);
          if (!d) continue;
          if (key !== 'hasOwnProperty' || !native.hasOwn.call(d, 'value') || d.value !== native.hasOwn) {
            reject('prototype metadata or hook ' + String(key), path);
          }
        }
        checked.add(p);
      }
    }

    function ctorProto(name, path) {
      var d;
      for (var p = globalThis; p; p = getProto(p)) {
        if (isProxy(p)) reject('proxy constructor namespace', path);
        d = getDesc(p, name);
        if (d) break;
      }
      if (!d) return Object.prototype;
      if (!native.hasOwn.call(d, 'value')) reject('constructor getter', path);
      if (!d.value) return Object.prototype;
      if (typeof d.value !== 'function' || isProxy(d.value)) reject('unreviewed constructor', path);
      var protoDesc = getDesc(d.value, 'prototype');
      if (!protoDesc || !protoDesc.value || typeof protoDesc.value !== 'object' || isProxy(protoDesc.value)) {
        reject('unreviewed prototype', path);
      }
      checkProto(protoDesc.value, path);
      return protoDesc.value;
    }

    function validId(value, path) {
      if (!Number.isSafeInteger(value) || value <= 0) reject('invalid identity', path);
      return value;
    }

    function register(n, out, path) {
      if (n === undefined) return;
      if (registry.has(n)) reject('duplicate ID', path);
      registry.set(n, out);
    }

    function child(value, path) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        if (native.hasOwn.call(value, '@r')) {
          if (Object.keys(value).length !== 1) reject('noncanonical reference', path);
          return { ref: validId(value['@r'], path) };
        }
        if (native.hasOwn.call(value, '@a')) {
          if (Object.keys(value).length !== 2 || !native.hasOwn.call(value, '@c') || !Array.isArray(value['@a'])) {
            reject('noncanonical array wrapper', path);
          }
          return { value: visit(value['@a'], path, validId(value['@c'], path)) };
        }
      }
      return { value: visit(value, path) };
    }

    function visit(value, path, arrayId) {
      if (value === null || typeof value !== 'object') return value;
      if (Array.isArray(value)) {
        checkProto(Array.prototype, path);
        var out = new Array(value.length);
        native.setPrototypeOf(out, null);
        register(arrayId, out, path);
        for (var i = 0; i < value.length; i++) {
          var c = child(value[i], path + '.' + i);
          if (native.hasOwn.call(c, 'ref')) {
            out[i] = undefined;
            links[linkCount++] = { object: out, key: String(i), ref: c.ref };
          } else {
            out[i] = c.value;
          }
        }
        native.setPrototypeOf(out, Array.prototype);
        return out;
      }
      checkProto(Object.prototype, path);
      if (native.hasOwn.call(value, '@a') || native.hasOwn.call(value, '@r')) reject('noncanonical object', path);
      if (native.hasOwn.call(value, '@') && typeof value['@'] !== 'string') reject('noncanonical constructor', path);
      if (native.hasOwn.call(value, 'hasOwnProperty')) reject('own hasOwnProperty', path);
      var proto = native.hasOwn.call(value, '@') && value['@'] ? ctorProto(value['@'], path) : Object.prototype;
      var n = native.hasOwn.call(value, '@c') ? validId(value['@c'], path) : undefined;
      var entries = Object.create(null);
      var entryCount = 0;
      var delayed = Object.create(null);
      var delayedCount = 0;
      var keys = Object.keys(value);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (key === '@' || key === '@c') continue;
        if (/^@./.test(key)) reject('noncanonical metadata', path + '.' + key);
        var c = child(value[key], path + '.' + key);
        var pair = Object.create(null);
        pair[0] = key;
        if (native.hasOwn.call(c, 'ref')) {
          pair[1] = undefined;
          delayed[delayedCount++] = { key: key, ref: c.ref };
        } else {
          pair[1] = c.value;
        }
        entries[entryCount++] = pair;
      }
      // Object.fromEntries uses CreateDataProperty and preserves shared fast maps.
      var out = fromPrivateEntries(entries, entryCount);
      native.setPrototypeOf(out, proto);
      register(n, out, path);
      for (var i = 0; i < delayedCount; i++) {
        links[linkCount++] = { object: out, key: delayed[i].key, ref: delayed[i].ref };
      }
      return out;
    }

    try {
      checkBuiltinPrototypes('$');
      var result = visit(raw, '$');
      for (var i = 0; i < linkCount; i++) {
        var link = links[i];
        link.object[link.key] = registry.get(link.ref);
      }
      return { ok: true, value: result };
    } catch (e) {
      if (e && e.marker === unsupported) return { ok: false, reason: e.reason, path: e.path };
      throw e;
    }
  }

  function unchanged(receiver) {
    var hasOwn = Object.getOwnPropertyDescriptor(Object.prototype, 'hasOwnProperty');
    if (receiver !== JsonEx || typeof window === 'undefined' || window !== globalThis ||
        JSON.parse !== native.parse || JSON.stringify !== native.stringify ||
        Object.prototype.toString !== native.objectTag ||
        Array.prototype.push !== native.arrayPush || Array.prototype.forEach !== native.arrayForEach ||
        !hasOwn || !('value' in hasOwn) || hasOwn.value !== native.hasOwn ||
        Object.setPrototypeOf !== native.setPrototypeOf) return false;
    for (var name in methods) {
      if (name === 'parse' || name === 'stringify') continue;
      var descriptor = Object.getOwnPropertyDescriptor(JsonEx, name);
      if (!descriptor || descriptor.value !== methods[name]) return false;
    }
    return true;
  }

  function fallback(operation, receiver, input, reason, detail) {
    PMJS.optimizations.reportFallback(id, operation + ': ' + reason, detail);
    return methods[operation].call(receiver, input);
  }

  JsonEx.stringify = function(object) {
    var depth = Object.getOwnPropertyDescriptor(JsonEx, 'maxDepth');
    var counter = Object.getOwnPropertyDescriptor(JsonEx, '_id');
    if (!unchanged(this) || !depth || typeof depth.value !== 'number' ||
        !counter || !('value' in counter) || !counter.writable ||
        typeof counter.value !== 'number') {
      return fallback('stringify', this, object, 'modified serializer');
    }
    var result = encodeGraph(object, depth.value);
    if (!result.ok) {
      return fallback('stringify', this, object, result.reason, result.path);
    }
    JsonEx._id = result.nextId;
    return native.stringify(result.encoded);
  };
  JsonEx.parse = function(json) {
    if (!unchanged(this) || typeof json !== 'string') {
      return fallback('parse', this, json, 'modified serializer or non-string input');
    }
    var raw = native.parse(json);
    var result = decodeGraph(raw);
    if (!result.ok) {
      return fallback('parse', this, json, result.reason, result.path);
    }
    return result.value;
  };
  JsonEx._pmjsFastObjects = true;
}
