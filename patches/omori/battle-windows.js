'use strict';

(function() {
  var id = 'omori.battle-windows';
  PMJS.optimizations.install({
    id: id, owner: 'pmjs-omori', fallback: 'refresh each window part during initial layout',
    phaseKey: id,
    install: function() {
      if (!PMJS.optimizations.isEnabled(id)) return;
      var identity = PMJS.omori.sourceIdentity();
      var base = globalThis._TDS_?.OmoriBASE, initialize = base?.Window_Base_initialize;
      var p = Window_Base.prototype, listener = Bitmap.prototype.addLoadListener;
      function setter(object, key) {
        for (; object; object = Object.getPrototypeOf(object)) {
          var field = Object.getOwnPropertyDescriptor(object, key);
          if (field) return field.set;
        }
      }
      var skin = setter(p, 'windowskin'), padding = setter(p, 'padding');
      var known = PMJS.methods.matchesSource;
      if (!identity.reviewed || typeof p._roundWhUp !== 'function' ||
          !known(initialize, '1a9c22df54cf47565d0a0a77ac6f7e56bd3efcaf8b48fb7b67f63eb2236b2198') ||
          !known(p.loadWindowskin, '8afa8b2c22aa237e6327b97d243387f95025acfc7dab3ad9d0fbdcb1e1a0a73c') ||
          !known(p.move, 'c0306284e944095423890d55117271a403f23eece0f7eb42067818bf46b21c4b') ||
          !known(p.updatePadding, '2f2305cb03d1c618b71aa3a7e146819e1be790e187843c43dcf32da971397e73') ||
          !known(p._onWindowskinLoad, '2db378eda2b4e691d2951588f3610432cf5a65db83f5a379ea2b170e7579a5b7') ||
          !known(listener, 'c92f712481e900604e44b473c49104193d7cd29cb99a702398b04b58ee96fe6c') ||
          !known(skin, '79602e9ba553291c5c49ab87ded86d63ff7539e419a24fda4daadd09806f30d3') ||
          !known(padding, '7285712b22cefa155b6c5f101e1f3fff6096ade49a964476a6697df2a919972a')) {
        PMJS.optimizations.refuse(id, 'unrecognized initial window layout');
        return;
      }

      var methods = ['loadWindowskin', '_onWindowskinLoad', 'move', 'updatePadding', '_roundWhUp',
        '_refreshAllParts', '_refreshBack', '_refreshFrame', '_refreshCursor', '_refreshContents',
        '_refreshArrows', '_refreshPauseSign'].map(key => [key, p[key]]);
      var stats = { layouts: 0, readySkins: 0 };
      PMJS.omori.battleWindows = { diagnostics: () => Object.assign({}, stats) };
      base.Window_Base_initialize = function(x, y, width, height) {
        if (!(SceneManager._scene instanceof Scene_Battle) || (identity.mods && !identity.mods.valid) ||
            !methods.every(pair => this[pair[0]] === pair[1]) ||
            setter(this, 'windowskin') !== skin || setter(this, 'padding') !== padding) {
          return initialize.apply(this, arguments);
        }
        Window.prototype.initialize.call(this);
        // A ready skin would immediately paint at zero size. Pending loads
        // still need the normal listener to repaint once the image arrives.
        var bitmap = ImageManager.loadSystem('Window');
        if (bitmap.addLoadListener === listener && bitmap.isReady()) {
          this._windowskin = bitmap;
          stats.readySkins++;
        } else this.windowskin = bitmap;
        this.x = x || 0;
        this.y = y || 0;
        this._width = width || 0;
        this._height = height || 0;
        this._roundWhUp();
        // The padding setter refreshes every part at the final dimensions.
        this.updatePadding();
        this.updateBackOpacity();
        this.updateTone();
        this.createContents();
        this._opening = false;
        this._closing = false;
        this._dimmerSprite = null;
        stats.layouts++;
      };
    }
  });
})();
