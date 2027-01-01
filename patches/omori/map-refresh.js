'use strict';
(function() {
  const id = 'omori.map-refresh';
  PMJS.optimizations.register({ id, owner: 'pmjs-omori', fallback: 'ordinary map refresh' });
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    let identity;
    try { identity = PMJS.omori.sourceIdentity(); }
    catch (_) { return PMJS.optimizations.refuse(id, 'map refresh sources unavailable'); }
    const map = Game_Map.prototype, event = Game_Event.prototype;
    const variables = Game_Variables.prototype, switches = Game_Switches.prototype;
    const selfSwitches = Game_SelfSwitches.prototype;
    const change = 'e2504e4282257889f53096fbcd1a662adb603620f88cf590f1cb927ed38e1227';
    const methods = [
      [map, 'refresh', '3664145d545d8756b0fa79bdd38413307aeb885ae443396eba2b8c3a0d5855a8'],
      [map, 'refreshIfNeeded', 'c797e1562d9ea6922b46e0262f65a928ef5c777bf6647f42ea300d8a9686498e'],
      [map, 'requestRefresh', '9cd6fb46ef84236ec896cfaf9b0174e94407958b1e837ac023558ade968bcd02'],
      [map, 'refreshTileEvents', 'f8c6bb52a6d26e73f7b18676309c613a3f5a5874b69da56839202299279df8a3'],
      [map, 'events', '506f1ee64fd3bfb33a91e517d0dd955534d0979c8e7696d4cfcb7f3c3b694994'],
      [event, 'refresh', '072acbfb05147a6a7ae58d64336fe9808d3010f400bb886bc2cc2bb289e27c70'],
      [event, 'meetsConditions', 'cee10b157ab6b6d7a0a94583f8abc920c9e1a1ca14c8f9646214fd231acadc28'],
      [event, 'findProperPageIndex', '6e33450283197bd84122a4a4ea98802f4177b7e5523bf8caa4b2deb77fbcb34e'],
      [event, 'event', '809bc533a36c9679553a0b8f36a4ca353415c0d353ee1d3e9041f855ece6b429'],
      [event, 'isTile', '8bc79e7bcdc2a5c2932a7e898c226b7bab9692d676948fed4cc183dbc96045e9'],
      [variables, 'setValue', '07e25170bbcc014e969fba9a3f12d459ab48a4e374688e47e0f8534fda348236'],
      [switches, 'setValue', '2e5161cce5a6d8748a2d039f14da8ac245e9a343b74071c140ca8858ba5fd28d'],
      [selfSwitches, 'setValue', 'bd366addb4d8dad0fdd16489b59c4a084810c0ec5d7a20fa58c7e1d219537fdf'],
      [variables, 'onChange', change], [switches, 'onChange', change], [selfSwitches, 'onChange', change]
    ];
    const mismatch = methods.find(([owner, name, hash]) => !PMJS.methods.matchesSource(owner[name], hash));
    if (!identity.reviewed || mismatch) {
      PMJS.optimizations.refuse(id, 'unrecognized map refresh methods', mismatch?.[1]);
      return;
    }

    const indexes = new WeakMap();
    const initial = new WeakSet();
    let writerTable, writerKey, indexed = 0, skipped = 0;
    PMJS.omoriMapRefresh = { diagnostics() { return { indexed, skipped }; } };
    const { refresh, requestRefresh, refreshIfNeeded, refreshTileEvents, events } = map;
    const { refresh: refreshEvent, event: data, meetsConditions, findProperPageIndex, isTile } = event;

    function watch(table, key, entry) {
      const list = table.get(key);
      if (!list) table.set(key, [entry]);
      else if (list[list.length - 1] !== entry) list.push(entry);
    }

    function build(owner) {
      const list = owner._events;
      if (!Array.isArray(list) || list.length > 4096) return;
      const icons = globalThis.$eventData?._data?.eventcon;
      const index = { list, mapId: owner._mapId, database: $dataMap, entries: new Array(list.length),
        switches: new Map(), variables: new Map(), selfSwitches: new Map(),
        pending: false, count: 0, selected: [] };
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (!e) continue;
        if (!ordinary(e)) return;
        const record = e.event();
        const copied = e._copiedEvent === true;
        if (!record || !copied && record !== $dataMap.events[i] ||
            e._eventId !== i || !Array.isArray(record.pages)) return;
        const entry = { event: e, slot: i, mapId: e._mapId, record, pages: record.pages, length: record.pages.length, page: e._pageIndex,
          erased: e._erased, tile: e.isTile(), dirty: false, copied, always: copied };
        index.entries[i] = entry;
        index.count++;
        for (const page of record.pages) {
          const c = page.conditions;
          if (!c || c.scriptValid) return;
          if (c.itemValid || c.actorValid || c.selfVariableValid) entry.always = true;
          if (c.switch1Valid) watch(index.switches, c.switch1Id, entry);
          if (c.switch2Valid) watch(index.switches, c.switch2Id, entry);
          if (c.variableValid) watch(index.variables, c.variableId, entry);
          if (c.selfSwitchValid) watch(index.selfSwitches, e._mapId + ',' + e._eventId + ',' + c.selfSwitchCh, entry);
        }
        // Liquid refreshes indicators independently of page conditions.
        if (icons?.[e._mapId + ',' + e._eventId] || /INDICATOR:/i.test(record.note))
          entry.always = true;
      }
      indexes.set(owner, index);
    }

    function ordinary(e) {
      return !e._spawned && !e._morphed && (!e._copiedEvent || e._copiedEvent === true) && e.event === data &&
        e.refresh === refreshEvent && e.meetsConditions === meetsConditions &&
        e.findProperPageIndex === findProperPageIndex && e.isTile === isTile;
    }

    function current(owner, index) {
      const list = owner._events;
      if (index.list !== list || list.length !== index.entries.length ||
          index.mapId !== owner._mapId || index.database !== $dataMap) return false;
      index.selected.length = 0;
      for (let i = 0; i < list.length; i++) {
        const e = list[i], entry = index.entries[i];
        if (!e && !entry) continue;
        if (!entry || entry.event !== e || !ordinary(e) || e._eventId !== i || e._mapId !== entry.mapId ||
            entry.copied !== (e._copiedEvent === true) ||
            entry.record !== (entry.copied ? e.event() : $dataMap.events[i]) ||
            entry.pages !== entry.record.pages || entry.pages.length !== entry.length || entry.page !== e._pageIndex ||
            entry.erased !== e._erased || entry.tile !== e.isTile()) return false;
        if (entry.dirty || entry.always) index.selected.push(entry);
      }
      return true;
    }

    function track(proto, table) {
      const { setValue, onChange } = proto;
      proto.setValue = function(key) {
        const previousTable = writerTable, previousKey = writerKey;
        let tracked = null;
        if (this.onChange === onChange) {
          if (table === 'selfSwitches') tracked = selfSwitchKey(key);
          else if (Number.isInteger(key)) tracked = key;
        }
        writerTable = tracked === null ? null : table;
        writerKey = tracked;
        try { return setValue.apply(this, arguments); }
        finally {
          writerTable = previousTable;
          writerKey = previousKey;
        }
      };
    }
    const arrayToString = Array.prototype.toString, arrayJoin = Array.prototype.join;
    const isProxy = __pmjsBuiltinRequire('node:util').types.isProxy;
    function selfSwitchKey(key) {
      if (!Array.isArray(key) || isProxy(key) || Object.getPrototypeOf(key) !== Array.prototype ||
          key.length !== 3 || Object.hasOwn(key, 'toString') || Object.hasOwn(key, 'join') ||
          Array.prototype.toString !== arrayToString || Array.prototype.join !== arrayJoin) return null;
      const mapId = Object.getOwnPropertyDescriptor(key, '0')?.value;
      const eventId = Object.getOwnPropertyDescriptor(key, '1')?.value;
      const name = Object.getOwnPropertyDescriptor(key, '2')?.value;
      return Number.isInteger(mapId) && Number.isInteger(eventId) && typeof name === 'string' ?
        mapId + ',' + eventId + ',' + name : null;
    }
    track(variables, 'variables');
    track(switches, 'switches');
    track(selfSwitches, 'selfSwitches');

    map.requestRefresh = function() {
      const index = indexes.get(this);
      if (!index) {
        if (!writerTable) initial.delete(this);
        else if (!this._needsRefresh) initial.add(this);
      } else {
        if (!writerTable || (this._needsRefresh && !index.pending)) indexes.delete(this);
        else {
          index.pending = true;
          const watchers = index[writerTable].get(writerKey);
          if (watchers) for (const entry of watchers) entry.dirty = true;
        }
      }
      return requestRefresh.apply(this, arguments);
    };

    const trackedRequest = map.requestRefresh;
    map.refresh = function() {
      initial.delete(this);
      indexes.delete(this);
      return refresh.apply(this, arguments);
    };
    const direct = map.refresh;
    map.refreshIfNeeded = function() {
      if (!this._needsRefresh) return;
      if (this.refresh !== direct || this.requestRefresh !== trackedRequest ||
          this.events !== events || this.refreshTileEvents !== refreshTileEvents ||
          (identity.mods && !identity.mods.valid)) {
        indexes.delete(this);
        return refreshIfNeeded.apply(this, arguments);
      }
      const index = indexes.get(this);
      if (!index?.pending || !current(this, index)) {
        const eligible = index?.pending || initial.has(this);
        this.refresh();
        if (eligible) build(this);
        return;
      }
      index.pending = false;
      indexed++;
      let changed = false, visited = 0;
      for (const entry of index.selected) {
        entry.dirty = false;
        const e = entry.event;
        e.refresh();
        visited++;
        if (entry.page !== e._pageIndex || entry.tile !== e.isTile()) {
          changed = true;
          entry.page = e._pageIndex;
          entry.tile = e.isTile();
        }
        // Page setup can request another refresh. Finish the original snapshot in order.
        if (!indexes.has(this)) {
          for (let i = entry.slot + 1; i < index.entries.length; i++) {
            if (index.entries[i]) {
              index.entries[i].event.refresh();
              visited++;
            }
          }
          break;
        }
      }
      skipped += index.count - visited;
      for (const common of this._commonEvents) common.refresh();
      if (changed || !indexes.has(this)) this.refreshTileEvents();
      this._needsRefresh = false;
    };
  });
})();
