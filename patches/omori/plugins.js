;(function() {
  var keyFile = PMJS.config.omori && PMJS.config.omori.encryptionKeyFile;
  var encryptionKey;
  if (keyFile) {
    encryptionKey = NativeHost.fs.readText(keyFile);
    if (typeof encryptionKey !== 'string' || !/^[0-9a-f]{32}$/i.test(encryptionKey.trim())) {
      throw new Error('OMORI encryption key file must contain 32 hexadecimal characters');
    }
    encryptionKey = encryptionKey.trim();
    if (!NativeHost.runtime.omoriFiles) PMJS.phases.on('beforePlugins', 'port.omori.encrypted-plugins', function() {
      var ordinaryLoad = PluginManager.loadScript;
      PluginManager.loadScript = function(name) {
          var source = (this._path + name).replace(/\.js$/i, '.OMORI');
          if (!NativeHost.fs.exists(source)) return ordinaryLoad.apply(this, arguments);
          var contents = NativeHost.fs.readBytes(source);
          var crypto = __pmjsBuiltinRequire('node:crypto');
          if (!contents || contents.length < 16) throw new Error('Truncated encrypted plugin: ' + source);
          var bytes = Buffer.from(contents);
          var decipher = crypto.createDecipheriv('aes-256-ctr', encryptionKey, bytes.subarray(0,16));
          var script = document.createElement('script');
          script.src = 'file:///game/' + source;
          script.textContent = Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString('utf8');
          return pmjsExecuteScriptElement(script);
      };
    });
  }

  function decryptIdentity() {
    return function(contents) { return contents; };
  }

  PMJS.plugins.onLoaded('GTP_CoreUpdates', 'port.omori.decrypt', function() {
    if (globalThis.Encryption) {
      if (encryptionKey) Encryption._key = encryptionKey;
      if (NativeHost.runtime.omoriFiles) Encryption.decrypt = NativeHost.runtime.omoriFiles.decodeText;
      else if (!encryptionKey) Encryption.decrypt = decryptIdentity();
    }
  });

  PMJS.plugins.onLoaded('Aries001_AnimationScreenEffects',
    'port.omori.screen-effects-option', function() {
      PMJS.phases.on('afterGuestPlugins', 'port.omori.screen-effects-option',
        function() {
          var spriteset = globalThis.Spriteset_Base && Spriteset_Base.prototype;
          if (!spriteset) return;
          var createFilters = spriteset.createScreenEffectFilters;
          var update = spriteset.update;
          if (typeof createFilters !== 'function' || typeof update !== 'function') return;
          var filterNames = [
            '_ase_blur_filter', '_ase_zblur_filter', '_ase_glow_filter',
            '_ase_wave_filter', '_ase_dist_filter'
          ];
          // Aries creates a private displacement canvas for every spriteset.
          // Pixi's generated cache key otherwise roots it after the filter dies.
          var distortionCanvases = new FinalizationRegistry(function(entry) {
            var base = entry.base.deref();
            if (base && base.source && base.source._pixiId === entry.id &&
                PIXI.utils.BaseTextureCache[entry.id] === base) {
              PIXI.BaseTexture.removeFromCache(entry.id);
            }
          });
          function trackDistortionCanvas(filter) {
            var canvas = filter && filter._canvas;
            var base = filter && filter.texture && filter.texture.baseTexture;
            var id = canvas && canvas._pixiId;
            if (!base || base.source !== canvas || typeof id !== 'string' ||
                !/^canvas_[0-9]+$/.test(id) || !base.textureCacheIds ||
                base.textureCacheIds.length !== 1 || base.textureCacheIds[0] !== id ||
                PIXI.utils.BaseTextureCache[id] !== base) return;
            distortionCanvases.register(filter, { id: id, base: new WeakRef(base) });
          }
          function disableScreenEffects(target) {
            for (var index = 0; index < filterNames.length; index++) {
              var filter = target[filterNames[index]];
              if (filter) filter.enabled = false;
            }
          }
          spriteset.createScreenEffectFilters = function() {
            var result = createFilters.apply(this, arguments);
            trackDistortionCanvas(this._ase_dist_filter);
            if (!ConfigManager.screenEffectsEnabled) disableScreenEffects(this);
            return result;
          };
          spriteset.update = function() {
            var result = update.apply(this, arguments);
            if (!ConfigManager.screenEffectsEnabled) disableScreenEffects(this);
            return result;
          };
        });
    });

  PMJS.methods.own({
    key: 'Encryption.decrypt',
    id: 'port.omori.decrypt',
    getTarget: function() { return globalThis.Encryption || null; },
    method: 'decrypt',
    replace: function(original) {
      if (NativeHost.runtime.omoriFiles) return NativeHost.runtime.omoriFiles.decodeText;
      return encryptionKey ? original : decryptIdentity();
    }
  });
  PMJS.methods.own({
    key: 'Decrypter.decryptArrayBuffer',
    id: 'port.omori.decrypt-assets',
    getTarget: function() { return globalThis.Decrypter || null; },
    method: 'decryptArrayBuffer',
    replace: function(original) {
      var files = NativeHost.runtime.omoriFiles;
      if (!files) return original;
      var decodeMedia = files.decodeMedia;
      var decrypt = function(input) {
        var bytes = files.decodeMedia(input);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      };
      PMJS.images.addRpgmvDecryptor(decrypt, function() {
        return NativeHost.runtime.omoriFiles === files && files.decodeMedia === decodeMedia;
      });
      return decrypt;
    }
  });
  PMJS.methods.own({
    key: 'saveNowYouKnow',
    id: 'port.omori.photo-album-export',
    getTarget: function() { return typeof globalThis.saveNowYouKnow === 'function' ? globalThis : null; },
    method: 'saveNowYouKnow',
    replace: function(original) {
      var files = NativeHost.runtime.omoriFiles;
      if (!files || !String(original).includes('nowyouknow.rpgmvp') || !String(original).includes('decryptRPGMV')) return original;
      return function() {
        window.require('fs').writeFileSync('nowyouknow.png', files.read('img/pictures/nowyouknow.png'));
      };
    }
  });
})();
