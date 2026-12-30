'use strict';
// Every switch, variable and self-switch write asks for a map refresh, which evaluates the page
// conditions of every event on the map again, even when the value stayed the same or no page
// depends on it. Remember what the pages of the current map depend on, and drop such requests.
(function() {
  var id = 'omori.event-page-refresh';
  PMJS.optimizations.register({ id: id, owner: 'pmjs-omori', fallback: 'refresh every event after every switch or variable write' });
  PMJS.phases.on('afterGuestPlugins', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var known = [
      ['Game_Map', {
        refresh: '3664145d545d8756b0fa79bdd38413307aeb885ae443396eba2b8c3a0d5855a8',
        requestRefresh: '9cd6fb46ef84236ec896cfaf9b0174e94407958b1e837ac023558ade968bcd02',
        refreshIfNeeded: 'c797e1562d9ea6922b46e0262f65a928ef5c777bf6647f42ea300d8a9686498e'
      }],
      ['Game_Event', {
        findProperPageIndex: '6e33450283197bd84122a4a4ea98802f4177b7e5523bf8caa4b2deb77fbcb34e',
        meetsConditions: 'cee10b157ab6b6d7a0a94583f8abc920c9e1a1ca14c8f9646214fd231acadc28'
      }],
      ['Game_CommonEvent', {
        refresh: 'e1b6471efb91f2071351eb37d18521e9df5870c94ba52fd17c92ec046dbef86f',
        isActive: 'b3f817dddcc57c9d2b4de272cec6938bfa0cae7ceb8cf8549dc03cc2af0b0038'
      }],
      ['Game_Switches', {
        value: '252e9a77de26cd3a0bd55fec35c6873544ebd8114e7280ce5685556d00dfac87',
        setValue: '2e5161cce5a6d8748a2d039f14da8ac245e9a343b74071c140ca8858ba5fd28d',
        onChange: 'e2504e4282257889f53096fbcd1a662adb603620f88cf590f1cb927ed38e1227'
      }],
      ['Game_Variables', {
        value: 'fb9ad36786c6527747a0ae927380a8987ca2ab1ecb347a241096105e2ba76afd',
        setValue: ['116d5b5ce6bdb05988715afd00b71379968ba272204c57e6cd667b060fa9eb20',
          '07e25170bbcc014e969fba9a3f12d459ab48a4e374688e47e0f8534fda348236'],
        onChange: 'e2504e4282257889f53096fbcd1a662adb603620f88cf590f1cb927ed38e1227'
      }],
      ['Game_SelfSwitches', {
        value: '45c9c84a8c87d9bb8ed4ec61f012761d57e0b5ba99f29c473168ddc5438822ea',
        setValue: 'bd366addb4d8dad0fdd16489b59c4a084810c0ec5d7a20fa58c7e1d219537fdf',
        onChange: 'e2504e4282257889f53096fbcd1a662adb603620f88cf590f1cb927ed38e1227'
      }],
      ['Game_SelfVariables', {
        value: 'cbd81a6b6a75e96189d77ae2a02b894dcad1139e54085abacc99475cf907c6ac',
        setValue: '8ce6c6f809a694cc6710520f4c1cf4fcddc93acc4fe1d5564c284a542aa10f6f',
        onChange: 'e2504e4282257889f53096fbcd1a662adb603620f88cf590f1cb927ed38e1227'
      }]
    ];
    for (var entry of known) {
      var owner = globalThis[entry[0]], prototype = owner && owner.prototype;
      for (var method in entry[1]) {
        var mismatch = PMJS.methods.sourceMismatch(entry[0] + '.' + method, prototype && prototype[method], entry[1][method]);
        if (mismatch) { PMJS.optimizations.refuse(id, 'unrecognized event page conditions', mismatch); return; }
      }
    }
    var mods;
    try { mods = PMJS.omori.sourceIdentity().mods; }
    catch (_) { PMJS.optimizations.refuse(id, 'event sources unavailable'); return; }

    var stats = { refreshes: 0, dropped: 0 };
    var map = null, events = null, scripted = false, watched = new Set(), recorded = new WeakMap();
    function reset() { watched.clear(); recorded = new WeakMap(); scripted = false; }

    // Every event evaluates its pages here when it is created, copied, morphed or refreshed.
    var findProperPageIndex = Game_Event.prototype.findProperPageIndex;
    Game_Event.prototype.findProperPageIndex = function() {
      var pages = this.event().pages;
      if (recorded.get(this) !== pages) {
        recorded.set(this, pages);
        for (var page of pages) {
          var c = page.conditions, self = this._mapId + ',' + this._eventId + ',';
          if (c.switch1Valid) watched.add('switch,' + c.switch1Id);
          if (c.switch2Valid) watched.add('switch,' + c.switch2Id);
          if (c.variableValid) watched.add('variable,' + c.variableId);
          if (c.selfSwitchValid) watched.add('selfSwitch,' + self + c.selfSwitchCh);
          if (c.selfVariableValid) watched.add('selfVariable,' + self + c.selfVariableId);
          if (c.scriptValid) scripted = true;
        }
      }
      return findProperPageIndex.apply(this, arguments);
    };

    // Requests are only dropped for a map whose current events have all been through one refresh.
    var refresh = Game_Map.prototype.refresh;
    Game_Map.prototype.refresh = function() {
      if (map !== this || events !== this._events) reset();
      map = null;
      stats.refreshes++;
      var result = refresh.apply(this, arguments);
      for (var common of this._commonEvents) {
        var data = common.event();
        if (data.trigger === 2) watched.add('switch,' + data.switchId);
      }
      map = this; events = this._events;
      return result;
    };

    function same(before, after) {
      return before === after && (after === null || typeof after !== 'object' && typeof after !== 'function');
    }
    function filter(owner, kind, current) {
      var setValue = owner.prototype.setValue;
      owner.prototype.setValue = function(key) {
        var target = $gameMap;
        if (this !== current() || target !== map || target._events !== events || target._needsRefresh || scripted ||
            mods && !mods.valid) return setValue.apply(this, arguments);
        var before = this.value(key);
        var result = setValue.apply(this, arguments);
        if (target._needsRefresh === true && target === $gameMap &&
            (same(before, this.value(key)) || !watched.has(kind + ',' + key))) {
          target._needsRefresh = false;
          stats.dropped++;
        }
        return result;
      };
    }
    filter(Game_Switches, 'switch', function() { return $gameSwitches; });
    filter(Game_Variables, 'variable', function() { return $gameVariables; });
    filter(Game_SelfSwitches, 'selfSwitch', function() { return $gameSelfSwitches; });
    filter(Game_SelfVariables, 'selfVariable', function() { return $gameSelfVariables; });
    PMJS.omoriEventPageRefresh = { diagnostics: function() { return Object.assign({ watched: watched.size }, stats); } };
  });
})();
