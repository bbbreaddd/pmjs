'use strict';

(function() {
  var id = 'omori.tile-point-revisions';
  PMJS.optimizations.register({ id: id, owner: 'pmjs-omori',
    fallback: 'compare live tile coordinates with the retained geometry snapshot' });
  PMJS.phases.on('afterGuestPlugins', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var Constructor = PIXI.tilemap && PIXI.tilemap.RectTileLayer;
    var prototype = Constructor && Constructor.prototype;
    var retained = PMJS.yedRetainedTiles;
    var mismatch = !prototype && { missing: 'PIXI.tilemap.RectTileLayer' } || !retained && { missing: 'yedRetainedTiles' } ||
      PMJS.methods.sourceMismatch('RectTileLayer.addRect', prototype.addRect, '2e5c59a3b525c587fe540426e9440684f8d364f56be4064549958e4825196c99') ||
      PMJS.methods.sourceMismatch('RectTileLayer.clear', prototype.clear, '1860d063bad8a58e030acf6a8915935e4ad02cade3ed624f057a1553be3ee614') ||
      PMJS.methods.sourceMismatch('yedRetainedTiles.flushAnimation', retained.flushAnimation, 'dc59a01520e2211a3b0368eb331beed16c155524927a23e060ab4e374969914a');
    if (mismatch) {
      PMJS.optimizations.refuse(id, 'unrecognized tile writers', mismatch);
      return;
    }
    var digest, modSources;
    try {
      var identity = PMJS.omori.sourceIdentity();
      modSources = identity.mods;
      digest = PMJS.omori.tileSourceDigest();
    } catch (_) {
      PMJS.optimizations.refuse(id, 'tile source identity unavailable');
      return;
    }
    var tileLibraries = {
      v1: '1228449734581dd68791dc0618e353edaa2f324c123fe812ccaf88583beb5c25',
      latest: '74f87d2af9b905189bf23e965b5f7428af39bc6be631241222bec16b8a90a140'
    };
    var edition = identity.retail || identity.dependencies?.tiles;
    if (edition ? digest !== tileLibraries[edition] : ![
      'c9e842cac582436cffadf0cd11983ab5ec37c9dae619ac0473f6f86dc1036832',
      'ebc98404226f51c05b0345fbcbaa0074ca5199fda1912aa0d022708b005e0317',
      '2bc535afc6a46e94647d822258fbefa0ad83171805bb1742f6405f49b236f7ff',
      'fa139f3943f5857b7e194c4bba3081cd2c9a3ecb46da60be96d501cc3a170f2f'
    ].includes(digest)) {
      PMJS.optimizations.refuse(id, edition ? 'tile library mismatch' : 'unverified tile writers', { digest: digest, pluginGraph: identity.digest });
      return;
    }
    var animationWriter = retained.flushAnimation;
    var addRect = prototype.addRect;
    var clear = prototype.clear;
    var records = new WeakMap();
    var refused = new WeakSet();
    function addTrackedRect() {
      if (!records.has(this)) records.set(this, this.pointsBuf);
      try { return addRect.apply(this, arguments); }
      finally { this._pmjsNativeGeneration = (this._pmjsNativeGeneration || 0) + 1; }
    }
    prototype.addRect = addTrackedRect;
    function writersEligible(layer) {
      if (modSources && !modSources.valid) {
        PMJS.optimizations.reportFallback(id, 'mod execution hooks changed');
        return false;
      }
      if (refused.has(layer) || Object.getPrototypeOf(layer) !== prototype ||
          layer.addRect !== addTrackedRect || layer.clear !== clear ||
          PMJS.yedRetainedTiles !== retained || retained.flushAnimation !== animationWriter) return false;
      return true;
    }
    PMJS.pixi4.tilePointRevision = function(layer, points) {
      if (!writersEligible(layer)) return -1;
      var previous = records.get(layer);
      if (previous && previous !== points) {
        refused.add(layer);
        records.delete(layer);
        return -1;
      }
      if (!previous) return -1;
      var generation = layer._pmjsNativeGeneration || 0;
      return Number.isSafeInteger(generation) && generation >= 0 ? generation : -1;
    };
    PMJS.pixi4.tilePointRevision.supports = function(layer) {
      var previous = records.get(layer);
      return writersEligible(layer) && (!previous || previous === layer.pointsBuf);
    };
  });
})();
