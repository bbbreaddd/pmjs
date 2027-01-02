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
      var bitmapType = globalThis.Bitmap;
      var methods = [
        ['SceneManager.snapForBackground', manager && manager.snapForBackground, [
          '14b403a62ef6764be1f5116883ab81722af88f6eceeb61fb3cb71ed45de483e2',
          '28bb05acfd5069899c648571ff3f9df83849f8cdb7900750609c20f9b44425b8'
        ]],
        ['SceneManager.snap', manager && manager.snap, '72be5cbc2dd6ecc38179d43feda826ffa121681a659c41da0dd5dee8c7a91519'],
        ['Bitmap.snap', bitmapType && bitmapType.snap, '0c118df4ef81758820d8d3a73666f7148b2a6ccf4a381cb96845f5866ac756c0']
      ];
      for (var method of methods) {
        var mismatch = PMJS.methods.sourceMismatch(method[0], method[1], method[2]);
        if (mismatch) {
          PMJS.optimizations.refuse(id, 'unreviewed background snapshot method', mismatch);
          return;
        }
      }
      var slot = manager && Object.getOwnPropertyDescriptor(manager, '_backgroundBitmap');
      if (typeof bitmapType.prototype.blur !== 'function' || slot && (!slot.configurable || !slot.writable)) {
        PMJS.optimizations.refuse(id, 'scene background methods unavailable');
        return;
      }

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
      var bitmapSnap = bitmapType.snap;
      function capture() {
        var bitmap = snap.apply(this, arguments);
        if (taking && bitmap && globalThis.Bitmap === bitmapType && bitmapType.snap === bitmapSnap &&
            manager.snap === capture && bitmap.blur === bitmapType.prototype.blur) {
          bitmap.blur = postpone;
          taking.push(bitmap);
        }
        return bitmap;
      }
      manager.snap = capture;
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
