'use strict';

(function() {
  const id = 'omori.call-event-maps';
  PMJS.optimizations.register({id, owner: 'pmjs-omori', fallback: 'ordinary CallEvent map loading'});
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;

    const interpreter = Game_Interpreter.prototype;
    const ordinaryCall = interpreter.callEvent, ordinaryInsert = interpreter.insertCallEventData;
    const process = interpreter.processCallEvent, setupChild = interpreter.setupChild;
    const ordinaryLoad = DataManager.loadCallMapData, loadFile = DataManager.loadDataFile;
    const ordinaryLoaded = DataManager.onLoad, matches = PMJS.methods.matchesSource;
    if (!matches(ordinaryCall, '72b331059e70519affc90237d2e27047a75555bb0b5db3d3422977121e76bf75') ||
        !matches(ordinaryInsert, 'b9f393fc903ad1f205bd69c7de1abe927921ec48bc30f52c50a21c451a56c6b5') ||
        !matches(process, 'eb8a85336de1e109fa1c944ff2e504d3fc6bfa7b65cf741d18cc19e731550303') ||
        !matches(setupChild, '62072e3aea47604bdee04d20e6f934519834bce3439ce0da38873c5bcf18a228') ||
        !matches(ordinaryLoad, 'eb41f2b4e11317bb4b49534ab878ac0e1361ceae87c060108962052f2ffeeb8d') ||
        !matches(loadFile, '01d71aea87cca0086e2413a55861a4bd1bd9dedd840e612af92711ecd3931586') ||
        !matches(ordinaryLoaded, '13170f8d0747dc404764081f830336256d9b29ab2b325837e65e7825ad7c35cf')) {
      PMJS.optimizations.refuse(id, 'unreviewed CallEvent loader or interpreter');
      return;
    }

    const qualification = PMJS.omoriSearchQualification;
    if (!qualification?.reviewedEventData) return;
    const published = new WeakSet();
    const stats = {reads: 0, cached: 0};
    let calling = false, waiting = 0, initial, cache;

    function reviewed(map) {
      // These parallel pages call back into the same authored map.
      return (map?._mapId === 232 || map?._mapId === 233 || map?._mapId === 466) &&
        qualification.reviewedEventData(map) && !globalThis.$gameParty.inBattle() &&
        DataManager.loadDataFile === loadFile && DataManager.onLoad === loaded;
    }

    function call() {
      const previous = calling, map = globalThis.$gameMap;
      calling = reviewed(map) && map._events?.[this._eventId]?._interpreter === this &&
        this.insertCallEventData === insert && this.processCallEvent === process && this.setupChild === setupChild;
      try { return ordinaryCall.apply(this, arguments); }
      finally { calling = previous; }
    }

    function readMap(manager, mapId, source) {
      const result = ordinaryLoad.call(manager, mapId);
      if (mapId > 0) {
        if (!waiting) initial = source;
        else if (initial && (!source || initial.map !== source.map || initial.mapData !== source.mapData)) initial = null;
        waiting++;
        stats.reads++;
      } else {
        initial = null;
      }
      return result;
    }

    function load(mapId) {
      const map = globalThis.$gameMap, mapData = globalThis.$dataMap;
      const sameMap = calling && mapId === map._mapId && mapData;
      if (!sameMap) return readMap(this, mapId, null);

      if (!waiting && cache?.map === map && cache.mapData === mapData) {
        const entry = cache, manager = this, reads = stats.reads;
        function deliver() {
          if (waiting || stats.reads !== reads || globalThis.$gameMap !== map || globalThis.$dataMap !== mapData || !reviewed(map)) {
            readMap(manager, mapId, null);
            return;
          }
          globalThis.$callEventMap = entry.data;
          ordinaryLoaded.call(manager, entry.data);
        }
        // Preserve the ordinary asynchronous request and callback turns.
        if (PMJS.tasks.enqueue(function() {
          Promise.resolve().then(function() { PMJS.tasks.enqueue(deliver, {errorMode: 'uncaught'}); });
        })) {
          stats.cached++;
          return;
        }
      }
      return readMap(this, mapId, {map, mapData});
    }

    function loaded(data) {
      const result = ordinaryLoaded.apply(this, arguments);
      if (!waiting || data !== globalThis.$callEventMap) return result;
      if (--waiting === 0) {
        const source = initial;
        initial = null;
        if (source && source.map === globalThis.$gameMap && source.mapData === globalThis.$dataMap &&
            Array.isArray(data.events) && reviewed(source.map)) {
          // Keep the template independent of the first interpreter's live page.
          const copy = JSON.parse(JSON.stringify(data));
          cache = {map: source.map, mapData: source.mapData, data: copy};
          published.add(copy);
        }
      }
      return result;
    }

    function insert(eventId, pageId) {
      const data = globalThis.$callEventMap;
      if (!data || !published.has(data)) return ordinaryInsert.apply(this, arguments);
      this._callEvent_Running = false;
      const page = data.events[eventId]?.pages[pageId - 1];
      if (page) this.setupChild(JSON.parse(JSON.stringify(page.list)), this.eventId());
    }

    DataManager.loadCallMapData = load;
    DataManager.onLoad = loaded;
    interpreter.callEvent = call;
    interpreter.insertCallEventData = insert;
    PMJS.omoriCallEventMaps = {diagnostics() { return {...stats}; }};
  });
})();
