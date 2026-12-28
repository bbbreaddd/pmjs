'use strict';
(function() {
  const id = 'omori.map-cache';
  PMJS.optimizations.register({id, owner: 'pmjs-omori', fallback: 'full map bitmap cache traversal'});
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id) || typeof Scene_Map !== 'function' ||
        !PMJS.pixi4?.setStageRenderOptions || !PMJS.pixi4.activeBitmapCaches ||
        typeof Scene_Map.prototype.createDisplayObjects !== 'function') return;
    let identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) { return; }
    if (!identity.reviewed || identity.mods && !identity.mods.valid) return;

    const pixi = PMJS.pixi4;
    const create = Scene_Map.prototype.createDisplayObjects;
    // Install even if a previous scene still owns a cache. The renderer
    // checks the count on every frame and re-admits the stage at zero.
    const valid = () => pixi.activeBitmapCaches() === 0 &&
      PMJS.optimizations.isEnabled(id) && !(identity.mods && !identity.mods.valid);
    Scene_Map.prototype.createDisplayObjects = function() {
      const value = create.apply(this, arguments);
      if (this.constructor === Scene_Map && !pixi.getStageRenderOptions(this)) {
        pixi.setStageRenderOptions(this, {
          worldState: 'pixi', bitmapCacheProducers: {nodes: [], valid}
        });
      }
      return value;
    };
  });
})();
