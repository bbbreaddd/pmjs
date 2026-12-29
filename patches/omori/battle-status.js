'use strict';

(function() {
  var id = 'omori.battle-status';
  PMJS.optimizations.install({
    id: id, owner: 'pmjs-omori', fallback: 'draw standard party status rows',
    phaseKey: id,
    install: function() {
      if (!PMJS.optimizations.isEnabled(id)) return;
      var identity = PMJS.omori.sourceIdentity();
      var status = globalThis.Window_BattleStatus?.prototype;
      if (!identity.reviewed || !status || !PMJS.methods.matchesSource(status.drawItem,
          '72122f119f48341882724dafc74c4f97c39ed92119ed870fb302021aa8aad409')) {
        PMJS.optimizations.refuse(id, 'unrecognized battle status drawing');
        return;
      }

      // The battle plugin keeps a 1x1 selector and draws the party in separate
      // face windows. Leave the selector's refresh requests and cursor intact.
      var drawItem = status.drawItem;
      var painters = ['drawBasicArea', 'drawGaugeArea', 'drawActorName', 'drawActorIcons',
        'drawActorHp', 'drawActorMp', 'drawActorTp', 'drawGaugeAreaWithTp', 'drawGaugeAreaWithoutTp',
        '_updateContents'].map(function(key) { return [key, status[key]]; });
      status.drawItem = function() {
        var scene = SceneManager._scene;
        if (scene instanceof Scene_Battle && scene._statusWindow === this &&
            Object.getPrototypeOf(this) === status && !(identity.mods && !identity.mods.valid) &&
            this.width === 1 && this.height === 1 && this.padding === 18 && this.opacity === 0 &&
            this.contents?.width === 1 && this.contents.height === 1 &&
            painters.every(pair => this[pair[0]] === pair[1])) return;
        return drawItem.apply(this, arguments);
      };
    }
  });
})();
