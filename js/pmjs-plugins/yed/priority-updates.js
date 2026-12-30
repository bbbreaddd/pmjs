'use strict';

(function() {
  var stats = { skipped: 0, ordinary: 0 };
  var installed = false;
  var canDefer = function() { return false; };
  function install() {
    if (installed) return true;
    if (!PMJS.optimizations.isEnabled('tilemap.yed-indexed-paint-loops') ||
        typeof Tilemap !== 'function' || typeof Sprite_Base !== 'function' ||
        typeof Sprite !== 'function' || !globalThis.Olivia || !Olivia.HorrorEffects) return false;
    var base = Sprite_Base.prototype, sprite = Sprite.prototype;
    var methods = [
      [base, 'update', 'fd9d2f86de93fece0c102aac5e1bb5aec263509403dc05be6d099db79a97f263'],
      [base, 'updateVisibility', '2c3e4c95bd9c9c047755085370a835ac99d5eee56c5a30e10512d80f95efa1c7'],
      [base, 'updateAnimationSprites', '30575574c798ac1d0086edb495a72ab561e65d4ae6090978004e1ed1a426a2fd'],
      [sprite, 'update', 'afc0c175fbd5adfb4ffc57345ca0aea27ec1338fe74789c2c3599dca1c001594'],
      [sprite, 'synchronizeHorrorFiltersWithSource', 'e97a11a96fdaba2f99bfc3e769ab7dd15f7d9c152062c59a2654576da596b7ea'],
      [sprite, 'updateHorrorEffects', '9260befd5b45556ad2fa3d618ba31a782c7b84396828aad1f27a2839d2f270fe'],
      [sprite, 'updateHorrorNoise', ['5886848c86d64f40d6342cd985179c8d0f328e8d4231011f044ebcd3b8c2d686', '39ecec355e2ba9f146be450dc1db0e3383f1f8145e99bae4aa607fcb3427d751']],
      [sprite, 'updateHorrorGlitch', ['1dfffbc540671e82481f9d99431290422c72a8c1b036a25c68e52708457b406c', 'e9cd9bde2e143ff995b921da4afdaf4f1f580f2fa6340888a36e7536f5e20ea6']],
      [sprite, 'updateHorrorTV', ['f5469ca6d318fe389e00824aa5daf6f698f3e4a300b21a79372910c5434f2254', '16f0ea220202863bd97b9004f9e0645091724d5c16fd1872c1fb04057b56bd50']],
      [Olivia.HorrorEffects, '___Sprite_update___', 'ed434d771eafc138202664abed6f2c0f86e3142910c285bf9ca7efdbabf4d4ef']
    ];
    var original = Tilemap.prototype.update;
    if (!PMJS.methods.matchesSource(original, '2eeca0f4f55a476574b190fb2617db7f37a2a38df7657325ce551dc3e92164e7') ||
        !methods.every(function(entry) {
          return PMJS.methods.matchesSource(entry[0][entry[1]], entry[2],
            PMJS.plugins && PMJS.plugins.oliviaSpriteUpdate);
        })) return false;
    methods.forEach(function(entry) { entry[3] = entry[0][entry[1]]; });
    function idle(child) {
      return child.layerId === -1 && child._hiding === true && child.visible === false && quiet(child);
    }
    // An update of such a tile, shown or not, would leave it as it is.
    function quiet(child) {
      var filters = child._horrorFilters;
      return child.visible === !child._hiding &&
        child.children && child.children.length === 0 &&
        Array.isArray(child._animationSprites) && child._animationSprites.length === 0 &&
        !child._horrorFiltersSource && (!filters || !filters.noiseFilter && !filters.glitchFilter && !filters.tvFilter) &&
        child.update === methods[0][3] && child.updateVisibility === methods[1][3] &&
        child.updateAnimationSprites === methods[2][3] && child.synchronizeHorrorFiltersWithSource === methods[4][3] &&
        child.updateHorrorEffects === methods[5][3] && child.updateHorrorNoise === methods[6][3] &&
        child.updateHorrorGlitch === methods[7][3] && child.updateHorrorTV === methods[8][3];
    }
    canDefer = function(child) {
      return globalThis.Olivia && Olivia.HorrorEffects === methods[9][0] &&
        methods.every(function(entry) { return entry[0][entry[1]] === entry[3]; }) && idle(child);
    };
    var startAnimation = base.startAnimation;
    if (typeof startAnimation === 'function') {
      base.startAnimation = function() {
        if (PMJS.yedRetainedTiles) PMJS.yedRetainedTiles.wakePriorityTile(this);
        return startAnimation.apply(this, arguments);
      };
    }
    var pools = new WeakMap();
    Tilemap.prototype.update = function() {
      var pool = this._priorityTiles;
      if (!Array.isArray(pool) || !Array.isArray(this.children) || !Array.isArray(this.bitmaps) ||
          Sprite.prototype !== sprite || Sprite_Base.prototype !== base ||
          !globalThis.Olivia || Olivia.HorrorEffects !== methods[9][0] ||
          !PMJS.optimizations.isEnabled('tilemap.yed-indexed-paint-loops') ||
          !methods.every(function(entry) { return entry[0][entry[1]] === entry[3]; })) {
        if (PMJS.yedRetainedTiles) PMJS.yedRetainedTiles.restorePriorityTiles(this);
        return original.apply(this, arguments);
      }
      if (PMJS.yedRetainedTiles) PMJS.yedRetainedTiles.restorePriorityTiles(this, idle);
      var entry = pools.get(pool);
      if (!entry || entry.length !== pool.length) {
        var members = new WeakSet();
        for (var memberIndex = 0; memberIndex < pool.length; memberIndex++) {
          if (pool[memberIndex] && typeof pool[memberIndex] === 'object') members.add(pool[memberIndex]);
        }
        entry = { length: pool.length, members: members };
        pools.set(pool, entry);
      }
      this.animationCount++;
      this.animationFrame = Math.floor(this.animationCount / 30);
      var count = this.children.length;
      for (var index = 0; index < count; index++) {
        var child = this.children[index];
        if (!child) continue;
        if (child.layerId !== undefined && entry.members.has(child) && quiet(child)) {
          stats.skipped++;
        } else if (child.update) { stats.ordinary++; child.update(); }
      }
      var bitmapCount = this.bitmaps.length;
      for (var bitmapIndex = 0; bitmapIndex < bitmapCount; bitmapIndex++) {
        if (this.bitmaps[bitmapIndex]) this.bitmaps[bitmapIndex].touch();
      }
    };
    installed = true;
    return true;
  }
  var creationConfigured = false;
  function deferCreation(eligible) {
    if (creationConfigured || typeof eligible !== 'function') return null;
    if (typeof Tilemap !== 'function' || typeof Sprite !== 'function' ||
        typeof Sprite_Base !== 'function') return null;
    creationConfigured = true;
    var initialize = Tilemap.prototype.initialize;
    var installedPrototypes = new WeakSet(), deferred = new WeakMap();
    var parameters = PluginManager.parameters('YED_Tiled');
    var creationStats = { installed: 0, deferred: 0, grown: 0, omittedSprites: 0, paintedSlots: 0 };
    PMJS.yedPriorityUpdates.ensureCapacity = function(map, count) {
      var grow = deferred.get(map);
      if (grow) grow(count);
    };
    function installPool(map) {
      var prototype = Object.getPrototypeOf(map);
      if (installedPrototypes.has(prototype)) return;
      var create = prototype._createPriorityTiles;
      var methods = {
        _isPriorityTile: '5e12217040f5abf6272ec5421d73c234cce1f0860371f0cdf89197df0372aa6e',
        _getPriority: '8f23b6281737b5f857dde3c2d613244d4c43f3cbb7cf5cbb90febd001d391f57',
        _getZIndex: '2fdeac7553ac8ea51ccdf937cde52e16d28ddf1fcea1f2aa6c149c999e06986d'
      };
      if (!PMJS.methods.matchesSource(create, '59f1474108f9e83becfbf65329cf0448fd555d3e60a23895ccdf5cc7fd43543e') ||
          !Object.keys(methods).every(function(key) {
            return PMJS.methods.matchesSource(prototype[key], methods[key]);
          })) return;
      var priority = prototype._isPriorityTile, getPriority = prototype._getPriority;
      var getZ = prototype._getZIndex;
      function supported(instance) {
        return eligible() && instance._isPriorityTile === priority &&
          instance._getPriority === getPriority && instance._getZIndex === getZ;
      }
      function noDemand(instance) {
        var layers = instance.tiledData && instance.tiledData.layers;
        if (!Array.isArray(layers)) return false;
        var playerZ = parseInt(parameters['Z - Player']);
        return layers.every(function(layer) {
          if (!layer || layer.layers || layer.chunks) return false;
          if (layer.type === 'objectgroup') return Array.isArray(layer.objects) &&
            !layer.objects.some(function(object) { return object.visible && object.gid; });
          if (layer.type !== 'tilelayer') return false;
          var properties = layer.properties;
          return !properties || !(parseInt(properties.priority) > 0 && parseInt(properties.zIndex) === playerZ);
        });
      }
      prototype._createPriorityTiles = function() {
        var previous = deferred.get(this);
        if (previous) {
          previous();
          return create.apply(this, arguments);
        }
        var pool = this._priorityTiles, size = parseInt(parameters['Priority Tiles Limit']);
        var zIndex = parseInt(parameters['Z - Player']);
        var descriptor = Object.getOwnPropertyDescriptor(Sprite, '_counter');
        if (!Array.isArray(pool) || pool.length || !supported(this) ||
            !Number.isInteger(size) || size < 0 || size > 65536 || !Number.isFinite(zIndex) ||
            !descriptor || !descriptor.writable || !Number.isSafeInteger(descriptor.value) ||
            !Number.isSafeInteger(descriptor.value + size)) return create.apply(this, arguments);
        var empty = noDemand(this);
        if (!empty && !PMJS.optimizations.isEnabled('tilemap.yed-indexed-paint-loops')) {
          return create.apply(this, arguments);
        }
        var instance = this, firstId = Sprite._counter, SpriteBase = Sprite_Base;
        Sprite._counter += size;
        creationStats.deferred++;
        creationStats.omittedSprites += size;
        function assign(value) {
          deferred.delete(instance);
          Object.defineProperty(instance, '_priorityTiles', {
            configurable: true, enumerable: true, writable: true, value: value
          });
        }
        function grow(count) {
          var limit = count === undefined ? size : Math.min(count, size);
          if (limit === size) assign(pool);
          var counter = Sprite._counter, start = pool.length;
          // Reconstruct the original pool, even if plugin settings changed while it was deferred.
          for (var index = start; index < limit; index++) {
            var sprite = new SpriteBase();
            sprite.spriteId = firstId + index;
            sprite.z = sprite.zIndex = zIndex;
            sprite.layerId = -1;
            sprite.hide();
            instance.addChild(sprite);
            pool.push(sprite);
          }
          if (Sprite._counter === counter + (limit - start)) Sprite._counter = counter;
          if (limit === size) creationStats.grown++;
          if (count !== undefined) creationStats.paintedSlots += limit - start;
          return pool;
        }
        deferred.set(instance, grow);
        Object.defineProperty(instance, '_priorityTiles', {
          configurable: true, enumerable: true,
          get: function() {
            return supported(instance) && (empty ? noDemand(instance) : instance._pmjsIndexedPaintLoops) &&
              parseInt(parameters['Priority Tiles Limit']) === size &&
              parseInt(parameters['Z - Player']) === zIndex ? pool : grow();
          },
          set: assign
        });
      };
      installedPrototypes.add(prototype);
      creationStats.installed++;
    }
    Tilemap.prototype.initialize = function() {
      if (this.tiledData && this._priorityTiles) installPool(this);
      return initialize.apply(this, arguments);
    };
    return { diagnostics: function() { return Object.assign({}, creationStats); } };
  }
  PMJS.yedPriorityUpdates = { install: install, deferCreation: deferCreation, canDefer: function(child) { return canDefer(child); }, diagnostics: function() {
    return { installed: installed, skipped: stats.skipped, ordinary: stats.ordinary };
  } };
  PMJS.phases.on('beforeBoot', 'pmjs.yed-priority-updates', install);
})();
