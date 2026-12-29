'use strict';

(function() {
  var id = 'omori.battle-pixi-transforms';
  function battleOptions(scene) {
    var options = { worldState: 'pixi', plainSpriteSegments: false };
    var pixi = PMJS.pixi4;
    if (scene.constructor !== Scene_Battle || !pixi.activeBitmapCaches) return options;
    var identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) { return options; }
    // Only reviewed plugins are known to use the public cacheAsBitmap setter.
    // A live cache anywhere restores the full scan until the last one leaves.
    if (identity.reviewed) {
      var valid = () => PMJS.optimizations.isEnabled(id) && !(identity.mods && !identity.mods.valid);
      options.bitmapCacheProducers = {
        nodes: [],
        valid: () => pixi.activeBitmapCaches() === 0 && valid()
      };
      // Command windows slide below the screen between selections. The renderer
      // still checks the live quads, including the list backing above its window.
      options.canCullWindow = win => (win === scene._partyCommandWindow ||
        win === scene._actorCommandWindow || win === scene._enemyWindow ||
        win === scene._skillWindow || win === scene._itemWindow) && valid();
    }
    return options;
  }

  PMJS.optimizations.install({
    id: id, owner: 'pmjs-omori', fallback: 'ordinary battle transform selection',
    phaseKey: id,
    install: function() {
      if (!PMJS.optimizations.isEnabled(id)) return;
      var create = Scene_Battle.prototype.createDisplayObjects;
      Scene_Battle.prototype.createDisplayObjects = function() {
        var result = create.apply(this, arguments);
        if (!PMJS.pixi4.getStageRenderOptions(this)) {
          PMJS.pixi4.setStageRenderOptions(this, battleOptions(this));
        }
        return result;
      };
    }
  });
})();
