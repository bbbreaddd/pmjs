'use strict';

// YEP_CallEvent reads, decodes and parses a whole map file for every call, even for the map in
// play. Parallel events that call in a loop repeat that several times a second. Map files do not
// change while the game runs, so the last few parsed maps are kept and each call receives its own
// copy of the one event it runs: interpreters edit command lists in place.
(function() {
  var id = 'plugins.yanfly.call-event-maps';
  var KNOWN = {
    callEvent: '72b331059e70519affc90237d2e27047a75555bb0b5db3d3422977121e76bf75',
    processCallEvent: 'eb8a85336de1e109fa1c944ff2e504d3fc6bfa7b65cf741d18cc19e731550303',
    insertCallEventData: 'b9f393fc903ad1f205bd69c7de1abe927921ec48bc30f52c50a21c451a56c6b5'
  };
  var LIMIT = 2;

  function install() {
    if (!PMJS.optimizations.isEnabled(id)) return false;
    var proto = typeof Game_Interpreter !== 'undefined' && Game_Interpreter.prototype;
    if (!proto || typeof DataManager === 'undefined' || typeof DataManager.loadDataFile !== 'function') {
      PMJS.optimizations.refuse(id, 'map data loader unavailable');
      return false;
    }
    for (var name in KNOWN) {
      var mismatch = PMJS.methods.sourceMismatch('Game_Interpreter.' + name, proto[name], KNOWN[name]);
      if (mismatch) {
        PMJS.optimizations.refuse(id, 'unrecognized Yanfly call event method composition', mismatch);
        return false;
      }
    }

    var maps = new Map();
    var requests = new WeakMap();
    var stats = { loads: 0, hits: 0 };
    var caller = null, sequence = 0;
    var callEvent = proto.callEvent;
    var processCallEvent = proto.processCallEvent;
    var loadDataFile = DataManager.loadDataFile;

    function keep(src, map) {
      maps.delete(src);
      maps.set(src, map);
      if (maps.size > LIMIT) maps.delete(maps.keys().next().value);
    }

    // The original loader stores its result in a global it is given by name. A name per request
    // tells which file a result belongs to when several calls overlap.
    function load(manager, src, request, rest) {
      var slot = '$pmjsCallEventMap' + ++sequence;
      var value;
      stats.loads++;
      Object.defineProperty(globalThis, slot, {
        configurable: true,
        get: function() { return value; },
        set: function(map) {
          value = map;
          $callEventMap = map;
          request.map = map;
          if (map && Array.isArray(map.events)) keep(src, map);
          Promise.resolve().then(function() { delete globalThis[slot]; });
        }
      });
      return loadDataFile.apply(manager, [slot, src].concat(rest));
    }

    DataManager.loadDataFile = function(name, src) {
      if (name !== '$callEventMap' || !caller) return loadDataFile.apply(this, arguments);
      var request = { map: null };
      requests.set(caller, request);
      var map = maps.get(src);
      if (!map) return load(this, src, request, Array.prototype.slice.call(arguments, 2));
      stats.hits++;
      keep(src, map);
      // A call never completes in the frame that makes it.
      Promise.resolve().then(function() { request.map = map; });
    };

    proto.callEvent = function() {
      var previous = caller;
      caller = this;
      try { return callEvent.apply(this, arguments); }
      finally { caller = previous; }
    };

    function copyFor(map, eventId) {
      if (!Array.isArray(map.events)) return map;
      var events = [];
      var event = map.events[eventId];
      if (event) events[eventId] = JSON.parse(JSON.stringify(event));
      return Object.assign({}, map, { events: events });
    }

    proto.processCallEvent = function() {
      var shared = $callEventMap;
      var request = requests.get(this);
      // An interpreter restored from a save has no request and uses the shared map, as before.
      var map = request ? request.map : shared;
      if (request && map) requests.delete(this);
      $callEventMap = map ? copyFor(map, this._callEvent_EventId) : undefined;
      try { return processCallEvent.apply(this, arguments); }
      finally { $callEventMap = map || shared; }
    };

    PMJS.plugins.callEventMaps = stats;
    return true;
  }

  PMJS.plugins.installOptimization('YEP_CallEvent', {
    id: id,
    owner: 'plugins/yanfly/call-event',
    fallback: 'read and parse the map file for every call',
    phaseKey: 'pmjs.adapter.yanfly-call-event',
    install: install
  });
})();
