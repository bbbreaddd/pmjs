'use strict';

(function() {
  var id = 'omori.battle-pixi-transforms';
  PMJS.optimizations.install({
    id: id, owner: 'pmjs-omori', fallback: 'ordinary battle transform selection',
    phaseKey: id,
    install: function() {
      if (!PMJS.optimizations.isEnabled(id)) return;
      var create = Scene_Battle.prototype.createDisplayObjects;
      Scene_Battle.prototype.createDisplayObjects = function() {
        var result = create.apply(this, arguments);
        if (!PMJS.pixi4.getStageRenderOptions(this)) {
          PMJS.pixi4.setStageRenderOptions(this, { worldState: 'pixi', plainSpriteSegments: false });
        }
        return result;
      };
    }
  });
})();
