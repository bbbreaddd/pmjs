'use strict';

// Every scene that leaves a map takes a snapshot of it and blurs it for a possible menu background.
// After a map transfer nothing reads that snapshot, and the blur is a large part of the transfer.
// Remember the blur instead and perform it when something reads SceneManager._backgroundBitmap,
// directly or through backgroundBitmap(). Nothing can see the bitmap before that.
(function() {
  var id = 'omori.background-blur';
  PMJS.optimizations.install({
    id: id, owner: 'pmjs-omori',
    fallback: 'blur every scene background snapshot at once',
    phaseKey: id, install: function() {
      if (!PMJS.optimizations.isEnabled(id)) return;
      var manager = globalThis.SceneManager;
      var missing = !manager ? 'SceneManager' :
        ['snap', 'snapForBackground'].find(function(name) { return typeof manager[name] !== 'function'; }) ||
        (!globalThis.Bitmap || typeof Bitmap.prototype.blur !== 'function' ? 'Bitmap.blur' : null);
      var slot = manager && Object.getOwnPropertyDescriptor(manager, '_backgroundBitmap');
      if (!missing && slot && (!slot.configurable || !('value' in slot))) missing = '_backgroundBitmap';
      if (missing) { PMJS.optimizations.refuse(id, 'scene background methods unavailable', { missing: missing }); return; }

      var pending = new WeakMap(), taking = null, background = manager._backgroundBitmap;
      Object.defineProperty(manager, '_backgroundBitmap', {
        configurable: true, enumerable: true,
        get: function() {
          if (background && !taking && pending.has(background)) perform(background);
          return background;
        },
        set: function(bitmap) { background = bitmap; }
      });
      function postpone() { pending.set(this, (pending.get(this) || 0) + 1); }

      var snap = manager.snap;
      manager.snap = function() {
        var bitmap = snap.apply(this, arguments);
        if (taking && bitmap && bitmap.blur === Bitmap.prototype.blur) {
          bitmap.blur = postpone;
          taking.push(bitmap);
        }
        return bitmap;
      };
      var snapForBackground = manager.snapForBackground;
      manager.snapForBackground = function() {
        var enclosing = taking, bitmaps = taking = [];
        try { return snapForBackground.apply(this, arguments); }
        finally {
          taking = enclosing;
          bitmaps.forEach(function(bitmap) {
            if (bitmap.blur === postpone) delete bitmap.blur;
            if (bitmap !== background) perform(bitmap);
          });
        }
      };
      function perform(bitmap) {
        var count = pending.get(bitmap) || 0;
        pending.delete(bitmap);
        while (count-- > 0) bitmap.blur();
      }
    }
  });
})();
