'use strict';
(function() {
  var tilesetLoading = 'omori.tileset-loading';
  PMJS.optimizations.register({ id: tilesetLoading, owner: 'pmjs-omori', fallback: 'ordinary tileset loading' });
  if (PMJS.plugins && PMJS.plugins.enableYedTilesetBatch) {
    PMJS.plugins.enableYedTilesetBatch(tilesetLoading,
      'c781bcae7395f63ce89a5a5014c90fad8349449230db93bfbb092224fdafee33');
  }
  var policies = [
    { id: 'omori.priority-pool', scope: 'priority', fallback: 'eager priority sprite pool',
      owner: function() { return PMJS.yedPriorityUpdates; }, diagnostics: 'omoriPriorityPool' },
    { id: 'omori.reflection-sprites', scope: 'reflection', fallback: 'ordinary reflection sprite construction',
      owner: function() { return PMJS.plugins.yedReflectionSprites; }, diagnostics: 'omoriReflectionSprites' }
  ];
  policies.forEach(function(policy) {
    PMJS.optimizations.register({ id: policy.id, owner: 'pmjs-omori', fallback: policy.fallback });
  });
  var guestTransforms = 'omori.guest-map-transforms';
  PMJS.optimizations.register({ id: guestTransforms, owner: 'pmjs-omori', fallback: 'ordinary transform planning' });

  function reflectionEffectVersion() {
    var qualification = PMJS.omoriSearchQualification;
    if (!qualification?.reviewedEventData) return;
    var changes = 0, checkedMap, checkedData, reviewed, writers;
    function track(original) {
      return function() {
        changes++;
        return original.apply(this, arguments);
      };
    }
    function install() {
      var effects = ['createHorrorEffect', 'setHorrorEffectToValue', 'clearHorrorEffects', 'removeHorrorEffect'];
      var hooks = [
        [Game_CharacterBase.prototype, ['requestAnimation', 'requestBalloon'].concat(effects)],
        [Game_Player.prototype, ['refresh'].concat(effects)],
        [Game_Follower.prototype, ['refresh'].concat(effects)],
        [Game_Character.prototype, ['doDetected']]
      ];
      var entries = [];
      for (var [prototype, names] of hooks) {
        for (var name of names) {
          var method = prototype[name];
          if (typeof method !== 'function' || !PMJS.methods.canReplace(prototype, name)) return null;
          entries.push({prototype: prototype, name: name, method: track(method)});
        }
      }
      for (var entry of entries) entry.prototype[entry.name] = entry.method;
      return entries;
    }
    return function(map) {
      if (map !== checkedMap || globalThis.$dataMap !== checkedData) {
        checkedMap = map;
        checkedData = globalThis.$dataMap;
        reviewed = qualification.reviewedEventData(map);
      }
      if (!reviewed) return;
      if (writers === undefined) writers = install();
      if (!writers) return;
      for (var entry of writers) if (entry.prototype[entry.name] !== entry.method) return;
      // The authored balloon detector writes its ID directly in doDetected.
      // The other effect writers enter through the animation and horror methods.
      return changes;
    };
  }

  PMJS.phases.on('beforeBoot', 'omori.tiled-sprites', function() {
    var identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) {}
    if (identity?.reviewed && PMJS.yedRetainedTiles) {
      var stage = 'img/tilesets/DW_SweetheartStage';
      var verified = new WeakMap();
      function stageTile(map, layerId, material) {
        if ($gameMap.mapId() !== 171 || layerId !== 5 ||
            material.set.image !== '../' + stage + '.png' ||
            material.set.tilewidth !== 32 || material.set.tileheight !== 32 ||
            map._tileWidth !== 32 || map._tileHeight !== 32 || map.horizontalWrap || map.verticalWrap ||
            material.set.tiles?.[material.local]?.animation || identity.mods && !identity.mods.valid) return false;
        var bitmap = map.bitmaps[material.texture];
        if (!bitmap || !bitmap.isReady()) return false;
        if (!verified.has(bitmap)) {
          var crypto = __pmjsBuiltinRequire('node:crypto');
          var files = [
            ['.png', '5553ef806bacaf426b090c11ac9557ab09a3f4e246ab9a0483ac998b0188b9ae'],
            ['.rpgmvp', '286ce2ad2263ec78bfdc49db911e1c6242acfa5a49f6d26a6f26864d899787b8']
          ];
          var match = false;
          for (var [extension, hash] of files) {
            try {
              match = crypto.createHash('sha256').update(readGameBytes(stage + extension)).digest('hex') === hash;
              break;
            } catch (_) {}
          }
          verified.set(bitmap, match);
        }
        return verified.get(bitmap);
      }
      PMJS.yedRetainedTiles.prioritySpan = function(map, layerId, material) {
        return material.local === 1 && material.uv[0] === 32 && material.uv[1] === 0 &&
          stageTile(map, layerId, material) ? 32 : 0;
      };
      PMJS.yedRetainedTiles.priorityRowPolicy = function(map, candidates) {
        if (!PIXI.tilemap?.RectTileLayer || !map.roundPixels || map.horizontalWrap || map.verticalWrap ||
            identity.mods && !identity.mods.valid) return;
        var bands = new Map();
        for (var candidate of candidates) {
          if (!candidate.priority) continue;
          var id = candidate.layerId, band = bands.get(id);
          if (band === undefined) {
            var layer = map.tiledData.layers[id], properties = layer?.properties;
            band = layer?.type === 'tilelayer' && properties &&
              !Object.hasOwn(properties, 'hideOnLevel') && !layer.offsetx && !layer.offsety &&
              map._getZIndex(id) === 3 && map._getPriority(id) > 0 ? 0 : -1;
          }
          var material = candidate.material, set = material.set, bitmap = map.bitmaps[material.texture];
          if (band < 0 || !candidate.rect ||
              set.tilewidth !== map._tileWidth || set.tileheight !== map._tileHeight ||
              set.tiles?.[material.local]?.animation || !bitmap?.isReady()) bands.set(id, -1);
          else bands.set(id, band + (candidate.span || 1));
        }
        var selected, count = 24;
        for (var [id, band] of bands) {
          if (band > count) { selected = id; count = band; }
        }
        return selected;
      };
    }
    if (PMJS.optimizations.isEnabled(guestTransforms) && identity && identity.reviewed &&
        typeof Scene_Map === 'function' && typeof Spriteset_Map === 'function') {
      var sceneTransform = Scene_Map.prototype.updateTransform;
      var spritesetTransform = Spriteset_Map.prototype.updateTransform;
      pmjsPixiRenderPreflight.registerGuestMapTransforms(function(stage) {
        var spriteset = stage._spriteset;
        return stage.constructor === Scene_Map && stage.updateTransform === sceneTransform &&
          spriteset && spriteset.constructor === Spriteset_Map && spriteset.updateTransform === spritesetTransform &&
          PMJS.optimizations.isEnabled(guestTransforms) && !(identity.mods && !identity.mods.valid);
      });
    }
    policies.forEach(function(policy) {
      if (!PMJS.optimizations.isEnabled(policy.id)) return;
      if (!identity || !identity.reviewed && !identity.dependencies?.[policy.scope]) {
        PMJS.optimizations.refuse(policy.id, 'unrecognized sprite writer sources', identity ? { pluginGraph: identity.digest } : 'plugin graph unavailable');
        return;
      }
      var owner = policy.owner();
      var diagnostics = owner && typeof owner.deferCreation === 'function' && owner.deferCreation(function() {
        return PMJS.optimizations.isEnabled(policy.id) && !(identity.mods && !identity.mods.valid);
      }, policy.scope === 'reflection' && identity.reviewed ? reflectionEffectVersion() : undefined);
      if (diagnostics) PMJS[policy.diagnostics] = diagnostics;
      else PMJS.optimizations.refuse(policy.id, 'sprite lifecycle unavailable',
        !owner ? 'missing sprite provider' : 'deferCreation unavailable or declined');
    });
  });
})();
