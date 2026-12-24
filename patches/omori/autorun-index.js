'use strict';
(function() {
  var id = 'omori.autorun-index';
  PMJS.optimizations.register({ id: id, owner: 'pmjs-omori', fallback: 'scan all common events in database order' });
  PMJS.phases.on('afterGuestPlugins', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var original = Game_Map.prototype.setupAutorunCommonEvent;
    if (!PMJS.methods.matchesSource(original,
        'a8a74a9b784ae7ec9e5e6e68d0e005aed7292a1c6228590052921b7bbd4ad56c')) {
      PMJS.optimizations.refuse(id, 'unrecognized autorun selector', 'Game_Map.setupAutorunCommonEvent');
      return;
    }
    var modSources;
    try {
      var identity = PMJS.omori.sourceIdentity();
      var digest = identity.digest;
      modSources = identity.mods;
      if (!identity.reviewed && !identity.dependencies?.autorun && ![
        '84d5cde4540aa73b02d9e60fbaf636d229cc8957f9b9b28c0f00ece295591369',
        '49967111be0f44acf26094e21c3d23bd675a531e42b1b753f3bbaad4ce4b6e47',
        '5957dd220f5c03fae866667f2d804b0ba739a60e2570950777e02c915c7ad9e3'
      ].includes(digest)) {
        PMJS.optimizations.refuse(id, 'unverified common event writers', { digest: digest });
        return;
      }
    } catch (_) {
      PMJS.optimizations.refuse(id, 'common event writer sources unavailable');
      return;
    }
    var database, length = -1, indices = [];
    Game_Map.prototype.setupAutorunCommonEvent = function() {
      if (modSources && !modSources.valid) {
        PMJS.optimizations.reportFallback(id, 'mod execution hooks changed');
        return original.apply(this, arguments);
      }
      var current = $dataCommonEvents;
      if (current !== database || current.length !== length) {
        if (!Array.isArray(current)) return original.apply(this, arguments);
        var next = [];
        for (var i = 0; i < current.length; i++) {
          if (current[i] && current[i].trigger === 1) next.push(i);
        }
        indices = next; database = current; length = current.length;
      }
      for (var index = 0; index < indices.length; index++) {
        var event = current[indices[index]];
        if (event && event.trigger === 1 && $gameSwitches.value(event.switchId)) {
          this._interpreter.setup(event.list);
          return true;
        }
      }
      return false;
    };
  });
})();
