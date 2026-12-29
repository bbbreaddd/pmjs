'use strict';

(function() {
  var layer = PIXI.tilemap && PIXI.tilemap.RectTileLayer;
  if (!layer || typeof pmjsPixiRenderPreflight === 'undefined') return;
  var previous;
  PMJS.plugins.onLoading('UltraMode7', 'pmjs.ultra-mode7.tiles', function() {
    previous = layer.prototype.renderWebGL;
  });
  PMJS.plugins.onLoaded('UltraMode7', 'pmjs.ultra-mode7.tiles', function() {
    var method = layer.prototype.renderWebGL;
    if (!PMJS.methods.matchesSource(method,
        '76c5692fbd35b54d0bebab4245efd11128bd149c216121beaaffe68bead735f9')) return;
    // The plugin wraps every map, but only projects tiles on opted-in maps.
    pmjsPixiRenderPreflight.registerRenderDelegate(layer.prototype, method, previous, function() {
      return !globalThis.$gameMap || !$gameMap.useUltraMode7;
    });
  });
})();
