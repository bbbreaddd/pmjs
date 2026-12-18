'use strict';
(function() {
  var id = 'mv.event-start-query';
  var filter = Array.prototype.filter, some = Array.prototype.some;
  PMJS.optimizations.register({ id: id, owner: 'pmjs-mv', fallback: 'ordinary event-start query' });
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var prototype = Game_Map.prototype;
    var original = prototype.isAnyEventStarting, events = prototype.events;
    var isStarting = Game_Event.prototype.isStarting;
    var mismatch = PMJS.methods.sourceMismatch('Game_Map.isAnyEventStarting', original, 'aa5b3505b08fcf37ac87cef06c2661e1ecf4e907892d4bbb87807ebe365ce70b') ||
      PMJS.methods.sourceMismatch('Game_Map.events', events, '506f1ee64fd3bfb33a91e517d0dd955534d0979c8e7696d4cfcb7f3c3b694994') ||
      PMJS.methods.sourceMismatch('Game_Event.isStarting', isStarting, [
          '4a995e3fa2429ae7283c2a0a343940e0c27ca7cd54841a6115262f979b736e79',
          '7db62d56bfa9154ea9f027bc32e1fbf611e87c29edf89a97fd6527aeb0e77914'
        ]);
    if (mismatch) {
      PMJS.optimizations.refuse(id, 'unrecognized event-start methods', mismatch);
      return;
    }
    var isProxy = __pmjsBuiltinRequire('node:util').types.isProxy;
    var hits = 0;
    PMJS.mv = PMJS.mv || {};
    PMJS.mv.eventStartQuery = { diagnostics: function() { return { hits: hits }; } };
    prototype.isAnyEventStarting = function() {
      var list = this._events;
      if (this.events !== events || Game_Event.prototype.isStarting !== isStarting ||
          !Array.isArray(list) || isProxy(list) || Object.getPrototypeOf(list) !== Array.prototype ||
          list.constructor !== Array || list.filter !== filter || Array.prototype.some !== some) return original.apply(this, arguments);
      for (var index = 0, length = list.length; index < length; index++) {
        var event = list[index];
        if (!event) continue;
        if (event.isStarting !== isStarting) return original.apply(this, arguments);
        if (event._starting) { hits++; return true; }
      }
      hits++;
      return false;
    };
  });
})();
