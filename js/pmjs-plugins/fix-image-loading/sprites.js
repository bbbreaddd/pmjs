'use strict';

(function() {
  if (typeof Sprite !== 'function' || typeof pmjsPixiRenderPreflight === 'undefined') return;
  var previous;
  PMJS.plugins.onLoading('FixImageLoading', 'pmjs.fix-image-loading.sprites', function() {
    previous = Sprite.prototype._renderWebGL;
  });
  PMJS.plugins.onLoaded('FixImageLoading', 'pmjs.fix-image-loading.sprites', function() {
    var method = Sprite.prototype._renderWebGL;
    var loading = Sprite.prototype.isExistLoadingBitmap;
    if (!PMJS.methods.matchesSource(method,
        '630bc9477c9b0cb7b4e88c6dc010e958cd55b9342f1267d68ce2ed7fe3a388be') ||
        !PMJS.methods.matchesSource(loading,
        '4eee971e88215e9cef83e1df857d59242be5629488db682e2b132e715613009e')) return;
    pmjsPixiRenderPreflight.registerSpriteRenderer(Sprite.prototype, method, previous, function(node) {
      if (node.isExistLoadingBitmap !== loading) return null;
      if (node.bitmap) node.bitmap.touch();
      if (!loading.call(node)) return 'current';
      if (node._isPicture && node.isVideoPicture && node.isVideoPicture()) return 'skip';
      return 'retained';
    });
  });
})();
