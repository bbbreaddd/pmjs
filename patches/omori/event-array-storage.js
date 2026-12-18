'use strict';

(function() {
  var id = 'omori.event-array-storage';
  var isProxy = __pmjsBuiltinRequire('node:util').types.isProxy;
  var getPrototypeOf = Object.getPrototypeOf;
  var getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var isExtensible = Object.isExtensible;
  var isArray = Array.isArray;
  var isInteger = Number.isInteger;
  var getOwnPropertyNames = Object.getOwnPropertyNames;
  var defineProperty = Object.defineProperty;
  var hasOwn = Object.hasOwn;
  var string = String;
  var arrayPrototype = Array.prototype;
  var checked = new WeakSet();
  var hasChecked = Function.prototype.call.bind(WeakSet.prototype.has);
  var markChecked = Function.prototype.call.bind(WeakSet.prototype.add);
  var growths = 0;
  var rebuilds = 0;
  var revisions = new WeakMap();
  var instrumented = false, spawn, restore;
  var sourceOf = Function.prototype.call.bind(Function.prototype.toString);
  function indexed(name) {
    var number = +name;
    return number >= 0 && number < 4294967295 && isInteger(number) && string(number) === name;
  }
  function rebuild(array) {
    if (getPrototypeOf(array) !== arrayPrototype) return;
    var prototype = arrayPrototype;
    while (prototype) {
      if (isProxy(prototype)) return;
      var inherited = getOwnPropertyNames(prototype);
      for (var i = 0; i < inherited.length; i++) if (indexed(inherited[i])) return;
      prototype = getPrototypeOf(prototype);
    }
    var names = getOwnPropertyNames(array), entries = [];
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      if (!indexed(name)) continue;
      var descriptor = getOwnPropertyDescriptor(array, name);
      if (!hasOwn(descriptor, 'value') || !descriptor.writable ||
          !descriptor.enumerable || !descriptor.configurable || entries.length >= 4096) return;
      entries[entries.length] = { name: name, descriptor: {
        __proto__: null, value: descriptor.value, writable: true, enumerable: true, configurable: true
      } };
    }
    var length = array.length;
    var seed = { __proto__: null, value: undefined, writable: true, enumerable: true, configurable: true };
    // The descriptors keep event references alive throughout the in-place rebuild.
    array.length = 0;
    // A low indexed insertion lets an empty dictionary become fast storage again.
    defineProperty(array, 0, seed);
    array.length = length;
    var retainedZero = false;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      defineProperty(array, entry.name, entry.descriptor);
      if (entry.name === '0') retainedZero = true;
    }
    if (!retainedZero) delete array[0];
    rebuilds++;
  }
  PMJS.omoriEventArray = {
    layoutRevision: function(array) {
      if (!instrumented || !PMJS.optimizations.isEnabled(id)) return undefined;
      var prototype = Game_Map.prototype;
      if (!spawn) {
        var currentSpawn = prototype.spawnEvent, currentRestore = prototype.restoreSpawnedEvents;
        if (typeof currentSpawn !== 'function' || typeof currentRestore !== 'function' ||
            !sourceOf(currentSpawn).includes('PMJS.omoriEventArray.prepare(this._events, spawnId)') ||
            !sourceOf(currentRestore).includes('PMJS.omoriEventArray.prepare(pmjsEvents, pmjsIndex)')) return undefined;
        spawn = currentSpawn;
        restore = currentRestore;
      }
      if (prototype.spawnEvent === spawn && prototype.restoreSpawnedEvents === restore)
        return revisions.get(array) || 0;
    },
    prepare: function(array, index) {
      if (isProxy(array) || !isArray(array)) return array;
      revisions.set(array, (revisions.get(array) || 0) + 1);
      if (isInteger(index) &&
          index >= array.length && index < 65536 && isExtensible(array) &&
          getOwnPropertyDescriptor(array, 'length').writable) {
        var prototype = getPrototypeOf(array);
        while (prototype) {
          if (isProxy(prototype) || getOwnPropertyDescriptor(prototype, index)) return array;
          prototype = getPrototypeOf(prototype);
        }
        if (array.length >= 1000 && !hasChecked(checked, array)) {
          markChecked(checked, array);
          rebuild(array);
        }
        // Length growth keeps holes and avoids sparse indexed-growth heuristics.
        array.length = index + 1;
        growths++;
      }
      return array;
    },
    diagnostics: function() { return { growths: growths, rebuilds: rebuilds }; }
  };
  PMJS.optimizations.register({ id: id, owner: 'pmjs-omori', fallback: 'original event insertion' });
  PMJS.phases.on('beforePlugins', id, function() {
    PMJS.plugins.interceptLoad('YEP_EventSpawner', id, function(next) {
      return next(function(source) {
        if (!PMJS.optimizations.isEnabled(id)) return source;
        if (!PMJS.methods.matchesText(source, '389bbf704bd71ba1c26629a2ffb6611a5df8e6e3eb8b898fd7e396377d48a7eb')) {
          PMJS.optimizations.refuse(id, 'unrecognized event spawner', { plugin: 'YEP_EventSpawner' });
          return source;
        }
        instrumented = true;
        return source.replace('this._events[spawnId] = spawnedEvent;',
          'PMJS.omoriEventArray.prepare(this._events, spawnId)[spawnId] = spawnedEvent;')
          .replace('this._events[i + Yanfly.Param.EventSpawnerID] = spawnedEvent;',
            'var pmjsEvents = this._events, pmjsIndex = i + Yanfly.Param.EventSpawnerID;\n' +
            '    PMJS.omoriEventArray.prepare(pmjsEvents, pmjsIndex)[pmjsIndex] = spawnedEvent;');
      });
    });
  });
})();
