'use strict';

(function() {
  var paintingId = 'tilemap.yed-indexed-paint-loops';
  var animationId = 'tilemap.yed-indexed-animation';
  PMJS.plugins.registerOptimization('YED_Tiled', {
    id: paintingId, owner: 'plugins/yed/tiled',
    fallback: 'guest tile preparation and priority-sprite painting'
  });
  PMJS.plugins.registerOptimization('YED_Tiled', {
    id: animationId, owner: 'plugins/yed/tiled',
    fallback: 'guest animation updates with full tile repaint'
  });

  var lowerCase = ''.toLowerCase, arraySort = Array.prototype.sort, bind = Function.prototype.bind;
  PMJS.plugins.optimizeMethod({
    plugin: 'YED_Tiled', id: 'tilemap.yed-half-tile', owner: 'plugins/yed/tiled',
    phaseKey: 'tilemap.yed-half-tile', fallback: 'parse the half-tile parameter on each query',
    getTarget: function() { return typeof Game_Map === 'function' && Game_Map.prototype; },
    method: 'isHalfTile', unavailableReason: 'missing half-tile query',
    recognized: ['d70c76e7841074447fc5ccd4295d0e2a5fb2a71d8a7bdb1860b15ab93fe5ac0b'],
    refusalReason: 'unrecognized half-tile query',
    replace: function(original) {
      var previous, parsed, hits = 0;
      PMJS.plugins.yedHalfTile = Object.freeze({ method: isHalfTile, original: original, get hits() { return hits; } });
      function isHalfTile() {
        // Read the live parameter once, including when supplied by an accessor.
        var value = YED_TiledParameters['Half-tile movement'];
        var lower = value.toLowerCase;
        if (typeof value !== 'string' || lower !== lowerCase)
          return Reflect.apply(lower, value, []) === 'true';
        if (value === previous) {
          hits++;
          return parsed;
        }
        parsed = lowerCase.call(value) === 'true';
        previous = value;
        return parsed;
      }
      return isHalfTile;
    }
  });

  var levelId = 'tilemap.yed-map-level-variable';
  PMJS.plugins.installOptimization('YED_Tiled', {
    id: levelId, owner: 'plugins/yed/tiled',
    fallback: 'parse the map level variable on every query',
    phaseKey: levelId,
    install: function() {
      if (!PMJS.optimizations.isEnabled(levelId) || typeof Game_Map !== 'function') return;
      var prototype = Game_Map.prototype, property;
      for (; prototype; prototype = Object.getPrototypeOf(prototype)) {
        property = Object.getOwnPropertyDescriptor(prototype, 'currentMapLevel');
        if (property) break;
      }
      var original = property?.get;
      if (!property?.configurable ||
          !PMJS.methods.matchesSource(original, 'cd9c0d777cfc22b9405f01ae0b87db05fc8bc5d215aa81e858f0cba04439ef27')) return;
      var parseLevel = globalThis.parseInt, previous, variable;
      if (!/\[native code\]/.test(PMJS.methods.sourceOf(parseLevel))) return;
      function readCurrentMapLevel() {
        var parameters = YED_TiledParameters;
        var parse = globalThis.parseInt;
        var parameter = parameters['Map Level Variable'];
        var id;
        if (parse === parseLevel && typeof parameter === 'string') {
          if (parameter !== previous) {
            variable = parse(parameter);
            previous = parameter;
          }
          id = variable;
        } else id = parse(parameter);
        return id ? $gameVariables.value(id) : this._currentMapLevel;
      }
      Object.defineProperty(prototype, 'currentMapLevel', Object.assign(property, {get: readCurrentMapLevel}));
      PMJS.plugins.yedMapLevel = Object.freeze({method: readCurrentMapLevel, original: original});
      return true;
    }
  });

  var reviewedMethods = {
    _paintAllTiles: '1bba1daa9d6fc8acc867abb2a294246a47aadcbcb5fa218ac22fbd5e1beaa89f',
    _updateLayerPositions: '1a2e2865cc172588e7e32bfbdaee4935dd0049d51c659435981849e370cd43ca',
    _paintObjectLayers: 'cf071947f708471afc2df032e5f90cb7b8e5c7bda22aab6b8030d1138bf025c4',
    _paintTilesLayer: '5deda3d868a70344e8fa64fb4f334b93fa565846d50e6a58306978e6a77b403c',
    _paintTile: '75b4aab273a49dc43676a165418acfff0d94769985666629b8e6bc55d7c7e2ba',
    _paintPriorityTile: '62ddc0287ad5710cb51507fa58ac284c6c172a459aba35325215584ad1588e81',
    _updateAnim: 'b7d03e8e83c836f3c7464014c4784cc4e90982fe660545f6701ceda190471b89',
    updateTransform: '0b7ff0daca0957e3b83d04114304eb6263ab76da0275136f9361ad02b06bbde6',
    _compareChildOrder: 'db07efd07e95b65b3aa502a0d9ae5f75da827d46e64e5449a6347b01ef22aac8',
    _paintTiles: '53df696c0ef8be7331a1a992298d58620b6f302bc38e7d317b087ece941e813a',
    _getTextureId: '040618de07ca6b6897c7765d0990d13f27be85cdc478e534cc3f224c2afb343f',
    _getAnimTileId: '77cb7812f66610870bc0f6b774091f760ea9bed6b4cad7bf2988778d491306c7',
    _getPriority: '8f23b6281737b5f857dde3c2d613244d4c43f3cbb7cf5cbb90febd001d391f57',
    _isPriorityTile: '5e12217040f5abf6272ec5421d73c234cce1f0860371f0cdf89197df0372aa6e',
    _getZIndex: '2fdeac7553ac8ea51ccdf937cde52e16d28ddf1fcea1f2aa6c149c999e06986d',
    _updateAnimFrames: 'bf0d3158238176ad550b6a9360ccccde094c035d5c83ab4def866786fa369379',
    hideOnLevel: 'b34a77a24826714c608486703bf6c0b7e143da74946002bd3a3e672b02752a1a',
    _sortChildren: '31e0ce88f7b3499320e66a5cc868df35b3a02ea9bb5d03927393927a260050d9'
  };
  var contracts = new WeakMap();

  function dataContract(data) {
    if (!data || !Array.isArray(data.layers) || !Array.isArray(data.tilesets)) return 'unreviewed-tiled-data';
    if (data.infinite || data.orientation && data.orientation !== 'orthogonal' ||
        data.layers.some(function(layer) { return !layer || layer.layers || layer.chunks ||
          layer.data !== undefined && !Array.isArray(layer.data) ||
          layer.objects !== undefined && !Array.isArray(layer.objects); })) {
      return 'unreviewed-tiled-layer-geometry';
    }
    if (data.tilesets.some(function(set) { return !set || set.margin || set.spacing ||
        Array.isArray(set.tiles) && set.tiles.some(function(tile, index) { return tile && tile.id !== index; }); })) {
      return 'unreviewed-tiled-tileset-geometry';
    }
    if (data.layers.some(function(layer) {
      return (layer.data || []).some(function(gid) { return (Number(gid) >>> 0) > 0x0fffffff; }) ||
        (layer.objects || []).some(function(object) { return object && (Number(object.gid) >>> 0) > 0x0fffffff; });
    })) return 'unreviewed-tiled-flips';
    return true;
  }

  function rejectActivation(reason, beforeBoot, detail) {
    [paintingId, animationId].forEach(function(id) {
      if (beforeBoot) PMJS.optimizations.refuse(id, reason, detail);
      else PMJS.optimizations.reportFallback(id, reason, detail);
    });
    if (PMJS.maps) PMJS.maps.tiledContract = function() { return reason; };
  }

  function activate(constructor, beforeBoot) {
    if (typeof constructor !== 'function') {
      rejectActivation('tilemap constructor unavailable', beforeBoot);
      return;
    }
    if (contracts.has(constructor)) {
      if (PMJS.maps) PMJS.maps.tiledContract = contracts.get(constructor);
      return;
    }
    var prototype = constructor.prototype;
    var names = Object.keys(reviewedMethods);
    var mismatch = Object.prototype.hasOwnProperty.call(prototype, 'updateTransform') ? 'updateTransform' : null;
    var qualified = !mismatch &&
      names.every(function(name) {
        var recognized = name === '_compareChildOrder' && prototype[name] === undefined ||
          PMJS.methods.matchesSource(prototype[name], reviewedMethods[name]);
        if (!recognized) mismatch = name;
        return recognized;
      });
    if (!qualified) {
      rejectActivation('unrecognized tile preparation composition', beforeBoot, 'TiledTilemap.' + mismatch);
      if (PMJS.maps) PMJS.maps.tiledContract = function() { return 'unreviewed-tiled-methods'; };
      return;
    }
    var original = {};
    names.forEach(function(name) { original[name] = prototype[name]; });
    var effective = Object.assign({}, original);
    var disabled = new WeakSet();
    var retained = PMJS.yedRetainedTiles;
    var checksSupport = retained.checksSupport;
    var painting = PMJS.optimizations.isEnabled(paintingId);
    var animation = painting && PMJS.optimizations.isEnabled(animationId);
    if (!painting && PMJS.optimizations.isEnabled(animationId)) {
      if (beforeBoot) PMJS.optimizations.refuse(animationId, 'requires ' + paintingId);
      else PMJS.optimizations.reportFallback(animationId, 'requires ' + paintingId);
    }

    function methodsUnchanged(instance) {
      for (var index = 0; index < names.length; index++) {
        var name = names[index];
        if (instance[name] !== effective[name]) return false;
      }
      return true;
    }
    function deactivate(instance, reason) {
      if (disabled.has(instance)) return;
      PMJS.optimizations.reportFallback(paintingId, reason);
      if (animation) PMJS.optimizations.reportFallback(animationId, reason);
      disabled.add(instance);
      PMJS.yedPriorityUpdates?.ensureCapacity?.(instance);
      retained.restorePriorityTiles(instance);
      instance._pmjsIndexedAnimation = false;
      instance._pmjsIndexedPaintLoops = false;
      instance._needsRepaint = true;
      instance._needsAnimRepaint = false;
      instance._pmjsChangedAnimKeys = null;
      retained.invalidate(instance);
    }
    function methodsEligible(instance) {
      if (disabled.has(instance)) return false;
      if (!methodsUnchanged(instance)) {
        deactivate(instance, 'tilemap methods changed after installation');
        return false;
      }
      return true;
    }
    function dataEligible(instance) {
      if (!retained.supported(instance)) {
        deactivate(instance, 'tilemap data or instance contract unsupported');
        return false;
      }
      return true;
    }
    function eligible(instance) {
      return methodsEligible(instance) && dataEligible(instance);
    }
    function ownValidation(instance, name) {
      return methodsEligible(instance) &&
        (typeof checksSupport === 'function' && checksSupport(name) || dataEligible(instance));
    }
    function coordinates(instance) {
      var camera = instance.origin;
      return [Math.floor(((instance.roundPixels ? Math.floor(camera.x) : camera.x) - (instance._margin || 0)) / instance._tileWidth),
        Math.floor(((instance.roundPixels ? Math.floor(camera.y) : camera.y) - (instance._margin || 0)) / instance._tileHeight)];
    }
    function prepare(instance, checked) {
      if (!checked && !ownValidation(instance, 'prepare')) return false;
      var window = coordinates(instance);
      if (!retained.prepare(instance, window[0], window[1])) {
        deactivate(instance, 'retained tile preparation rejected');
        return false;
      }
      if (!alreadySorted(instance.children)) instance._sortChildren();
      return true;
    }
    function alreadySorted(children) {
      if (!Array.isArray(children) || children.length < 32 ||
          children.sort !== arraySort || Function.prototype.bind !== bind) return false;
      var child = children[0];
      if (!child) return false;
      var z = child.z || 0, y = child.y || 0, priority = child.priority || 0;
      for (var index = 1; index < children.length; index++) {
        var next = children[index];
        if (!next) return false;
        var nextZ = next.z || 0, nextY = next.y || 0, nextPriority = next.priority || 0;
        var order = z !== nextZ ? z - nextZ : y !== nextY ? y - nextY :
          priority !== nextPriority ? priority - nextPriority : child.spriteId - next.spriteId;
        if (order > 0) return false;
        child = next; z = nextZ; y = nextY; priority = nextPriority;
      }
      return true;
    }
    function wrap(name, operation, check) {
      var guest = original[name];
      check = check || eligible;
      var wrapped = function() {
        if (!check(this)) return guest.apply(this, arguments);
        if (operation.apply(this, arguments) === false) {
          deactivate(this, 'retained tile operation rejected: ' + name);
          return guest.apply(this, arguments);
        }
      };
      wrapped._pmjsYedGuard = true;
      prototype[name] = effective[name] = wrapped;
    }
    if (painting) {
      prototype.hideOnLevel = effective.hideOnLevel = function(level) {
        var layers = this._layers, data = this.tiledData;
        if (Array.isArray(layers) && data && Array.isArray(data.layers)) {
          var index = 0;
          for (; index < layers.length; index++) {
            var meta = layers[index] && data.layers[layers[index].layerId];
            if (!meta || meta.properties &&
                (meta.properties.hasOwnProperty !== Object.prototype.hasOwnProperty ||
                 Object.prototype.hasOwnProperty.call(meta.properties, 'hideOnLevel'))) break;
          }
          if (index === layers.length) return;
        }
        return original.hideOnLevel.call(this, level);
      };
      prototype._paintPriorityTile = effective._paintPriorityTile = function() {
        var index = this._priorityTilesCount;
        if (index === this._priorityTiles.length) PMJS.yedPriorityUpdates?.ensureCapacity?.(this, index + 1);
        var result = original._paintPriorityTile.apply(this, arguments);
        if (this._priorityTilesCount > index) retained.activatePriorityTile(this, this._priorityTiles[index]);
        return result;
      };
      wrap('_paintAllTiles', function(x, y) { return retained.paint(this, x, y); },
        function(instance) { return ownValidation(instance, 'paint'); });
      wrap('_updateLayerPositions', function(x, y) { return retained.updatePositions(this, x, y); });
      if (animation) wrap('_updateAnim', function() { return retained.updateAnimation(this, original._updateAnimFrames); },
        function(instance) { return ownValidation(instance, 'updateAnimation'); });
      wrap('updateTransform', function() {
        if (!prepare(this, true)) return false;
        if (retained.prepareObjectView) retained.prepareObjectView(this, retained.priorityObjects(this));
        PIXI.Container.prototype.updateTransform.call(this);
        return true;
      }, function(instance) { return ownValidation(instance, 'prepare'); });
      prototype._paintAnimTiles = function(pending) {
        if (!ownValidation(this, 'prepare')) return;
        if (pending) this._pmjsChangedAnimKeys = Object.assign(this._pmjsChangedAnimKeys || Object.create(null), pending);
        prepare(this, true);
      };
      prototype._pmjsPrepareTiles = function() { return prepare(this); };
      if (typeof pmjsPixiRenderPreflight !== 'undefined') {
        var containerUpdateTransform = PIXI.Container.prototype.updateTransform;
        pmjsPixiRenderPreflight.registerTransformPreparation(effective.updateTransform,
          prepare, function(instance) { return PIXI.Container.prototype.updateTransform === containerUpdateTransform &&
            methodsEligible(instance) && names.every(function(name) {
            return prototype[name] === effective[name];
          }); }, true);
      }
      prototype._pmjsIndexedPaintLoops = true;
      prototype._pmjsIndexedAnimation = animation;
    }
    var contract = function(data) {
      if (!names.every(function(name) { return prototype[name] === effective[name]; })) return 'tiled-producer-changed';
      return data ? dataContract(data) : true;
    };
    contracts.set(constructor, contract);
    if (PMJS.maps) PMJS.maps.tiledContract = contract;
  }

  var reflectionId = 'tilemap.yed-reflection-sprites';
  var normalCharacters, capturedReflection;
  PMJS.plugins.captureYedReflection = function(constructor) { capturedReflection = constructor; };
  PMJS.phases.on('beforePlugins', reflectionId, function() {
    PMJS.plugins.interceptLoad('YED_Tiled', reflectionId, function(next) {
      return next(function(source) {
        if (!PMJS.optimizations.isEnabled(reflectionId) ||
            !PMJS.methods.matchesText(source, '2d211e706fee1f472553345d14cf976146ca33f6261188d98147094766584075')) return source;
        return source.replace('return Sprite_CharacterReflect;',
          'PMJS.plugins.captureYedReflection(Sprite_CharacterReflect);\n\t    return Sprite_CharacterReflect;');
      });
    });
  });
  PMJS.plugins.onLoading('YED_Tiled', reflectionId, function() {
    normalCharacters = typeof Spriteset_Map === 'function' ? Spriteset_Map.prototype.createCharacters : null;
  });
  PMJS.plugins.installOptimization('YED_Tiled', {
    id: reflectionId, owner: 'plugins/yed/tiled',
    fallback: 'update all reflection sprites',
    phaseKey: reflectionId, order: 'module',
    install: function() {
      if (!PMJS.optimizations.isEnabled(reflectionId)) return;
      var prototype = Spriteset_Map.prototype;
      var create = prototype.createCharacters, update = prototype.update;
      var model = Game_CharacterBase.prototype.updateReflection;
      var query = Game_Map.prototype.isOnReflection;
      var mismatch = PMJS.methods.sourceMismatch('Spriteset_Map.createCharacters', create, '360be50d29482d1126b15bdb08c213765d7caac3dd5572993234b045bb59a841') ||
        PMJS.methods.sourceMismatch('Game_CharacterBase.updateReflection', model, '58b6d640f457bba7552a7af7371bddd327142b4089078210f62bb224cb9f2907') ||
        PMJS.methods.sourceMismatch('Game_Map.isOnReflection', query, '48b319446b732df6e0a5cca07c43886b64e9bd0b2350cf79822312c4f78344d5');
      if (mismatch) {
        PMJS.optimizations.refuse(reflectionId, 'unrecognized reflection composition', mismatch); return;
      }
      var states = new WeakMap(), creationEligible, effectVersion, reflectionConstructor, reflectionType;
      function captureType(constructor) {
        var p = constructor.prototype;
        reflectionConstructor = constructor;
        reflectionType = { prototype: p, update: p.update, reflect: p.updateReflect,
          position: p.updatePosition, initialize: p.initialize, setCharacter: p.setCharacter };
        stats.captured = true;
      }
      var requests = new WeakMap();
      for (var name of ['requestBalloon', 'requestAnimation']) {
        var request = Game_CharacterBase.prototype[name];
        if (typeof request !== 'function') continue;
        Game_CharacterBase.prototype[name] = trackRequest(request);
      }
      function trackRequest(request) {
        return function() {
          var result = request.apply(this, arguments);
          var map = globalThis.$gameMap;
          if (map) requests.set(this, { map: map, id: mapId(map) });
          return result;
        };
      }
      function hasHorrorFilter(target) {
        var filters = target._horrorFilters;
        return !!(filters && (filters.noiseFilter || filters.glitchFilter || filters.tvFilter));
      }
      function effectPending(state, character) {
        var request = requests.get(character);
        return request && request.map === state.map && request.id === state.mapId ||
          character._balloonId > 0 || character._animationId > 0 ||
          character._balloonPlaying || character._animationPlaying || hasHorrorFilter(character);
      }
      var stats = { captured: false, deferred: 0, restored: 0, effectsWithoutMirror: 0, idleScansAvoided: 0 };
      function mapId(map) { return typeof map.mapId === 'function' ? map.mapId() : undefined; }
      function idle(state) {
        var map = globalThis.$gameMap;
        return PMJS.optimizations.isEnabled(reflectionId) && map && map === state.map &&
          mapId(map) === state.mapId && Array.isArray(map._reflection) && map._reflection.length === 0 &&
          Game_CharacterBase.prototype.updateReflection === model && map.isOnReflection === query;
      }
      function typeUnchanged() {
        var type = reflectionType, p = reflectionConstructor && reflectionConstructor.prototype;
        return type && p === type.prototype && p.update === type.update &&
          p.updateReflect === type.reflect && p.updatePosition === type.position &&
          p.initialize === type.initialize && p.setCharacter === type.setCharacter;
      }
      function modelsUnchanged(characters) {
        for (var index = 0; index < characters.length; index++) {
          if (characters[index].updateReflection !== model) return false;
        }
        return true;
      }
      function restore(tilemap, entry, ordered) {
        var sprite = entry.sprite;
        // On a sorted tilemap the reflection follows its ordinary sprite at the same position.
        if (ordered && entry.peer && entry.peer.parent === tilemap &&
            typeof tilemap._compareChildOrder === 'function' && typeof tilemap.addChildAt === 'function') {
          sprite.x = entry.peer.x;
          sprite.y = entry.peer.y;
          sprite.z = entry.peer.z;
          if (sprite.parent === tilemap) tilemap.removeChild(sprite);
          var index = tilemap.children.indexOf(entry.peer) + 1;
          while (index < tilemap.children.length && tilemap._compareChildOrder(sprite, tilemap.children[index]) > 0) {
            index++;
          }
          tilemap.addChildAt(sprite, index);
        } else {
          tilemap.addChild(sprite);
        }
      }
      function reconcile(spriteset, state) {
        if (!state.sprites.length) return;
        var inactive = idle(state);
        for (var i = 0; i < state.sprites.length; i++) {
          var entry = state.sprites[i], sprite = entry.sprite;
          var parent = sprite.parent;
          var character = sprite._character;
          var effect = inactive && character && character === entry.character &&
            (parent === state.holder || parent === spriteset._tilemap) && effectPending(state, character);
          if (effect) requests.delete(character);
          var park = inactive && character && character === entry.character && !effect &&
            sprite.update === entry.update && sprite.updateReflect === entry.reflect &&
            sprite.updatePosition === entry.position && character.updateReflection === model &&
            !sprite._balloonSprite && !(sprite._animationSprites && sprite._animationSprites.length) &&
            !hasHorrorFilter(sprite);
          if (park && parent === spriteset._tilemap) state.holder.addChild(sprite);
          else if (!park && (parent === state.holder)) {
            restore(spriteset._tilemap, entry, effect);
          }
        }
      }
      function register(spriteset) {
        var sprites = spriteset._characterSprites.filter(function(sprite) {
          return PMJS.methods.matchesSource(sprite.update, 'b9bd26e3c58172344a22d937c65c0d79dd2c8832149c89907be766bab18f695d') &&
            PMJS.methods.matchesSource(sprite.updateReflect, 'ecf3960b4fb2252991db3e8e1594db1df648062a46daeaee1c1317131f892fd9') &&
            PMJS.methods.matchesSource(sprite.updatePosition, 'cae2b6425843e61373801fec2a0ed932315e9d727568ff4fddbf105236836a3f');
        }).map(function(sprite) {
          return { sprite: sprite, update: sprite.update, reflect: sprite.updateReflect, position: sprite.updatePosition };
        });
        if (sprites.length) {
          var mirrors = new Set(sprites.map(function(entry) { return entry.sprite; }));
          var peers = new Map();
          for (var sprite of spriteset._characterSprites) {
            if (!mirrors.has(sprite)) peers.set(sprite._character, sprite);
          }
          for (var entry of sprites) {
            entry.character = entry.sprite._character;
            entry.peer = peers.get(entry.character);
          }
          if (!reflectionConstructor) captureType(sprites[0].sprite.constructor);
          var holder = new PIXI.Container();
          holder.visible = false;
          spriteset.addChild(holder);
          var state = { map: globalThis.$gameMap, mapId: mapId($gameMap), tilemap: spriteset._tilemap, holder: holder, sprites: sprites };
          states.set(spriteset, state);
          reconcile(spriteset, state);
        }
      }
      function materialize(spriteset, state, all, target) {
        var counter = Sprite._counter, created = 0;
        for (var index = 0; index < state.characters.length; index++) {
          var character = state.characters[index];
          if (state.slots[index] || target && character !== target ||
              !all && !effectPending(state, character)) continue;
          var sprite = new reflectionConstructor(character);
          sprite.spriteId = state.firstId + index;
          var peer = state.peers.get(character);
          var entry = { sprite: sprite, character: character, peer: peer,
            update: reflectionType.update, reflect: reflectionType.reflect, position: reflectionType.position };
          var next = state.sprites.findIndex(function(existing) { return existing.sprite.spriteId > sprite.spriteId; });
          if (next < 0) {
            state.sprites.push(entry);
            spriteset._characterSprites.push(sprite);
          } else {
            var position = spriteset._characterSprites.indexOf(state.sprites[next].sprite);
            spriteset._characterSprites.splice(position < 0 ? spriteset._characterSprites.length : position, 0, sprite);
            state.sprites.splice(next, 0, entry);
          }
          state.slots[index] = true;
          if (!state.holder) {
            state.holder = new PIXI.Container();
            state.holder.visible = false;
            spriteset.addChild(state.holder);
          }
          state.holder.addChild(sprite);
          created++;
        }
        if (Sprite._counter === counter + created) Sprite._counter = counter;
        stats.restored += created;
        state.deferred = state.sprites.length < state.characters.length;
      }
      // Deferred construction is enabled only for reviewed guest sources.
      var effectMethods;
      var spriteEffectMethods = ['update', 'updateAnimation', 'updateBalloon',
        'setupAnimation', 'setupBalloon', 'startAnimation', 'startBalloon'];
      var modelEffectMethods = ['animationId', 'balloonId', 'startAnimation', 'startBalloon',
        'endAnimation', 'endBalloon'];
      function captureEffectMethods() {
        if (typeof Sprite_Character !== 'function' ||
            !PMJS.methods.matchesSource(Game_CharacterBase.prototype.endAnimation,
            '9065933cc8e16535dd5f782b69aab944d2360820514ac4d992aeb275b14a571b') ||
            !PMJS.methods.matchesSource(Game_CharacterBase.prototype.endBalloon,
            '621e0e09cc96adeb02991c4eade244ac0ec0107efc0552692dd40db9b6508b9a')) return;
        effectMethods = spriteEffectMethods.map(function(name) {
          return Sprite_Character.prototype[name];
        }).concat(modelEffectMethods.map(function(name) { return Game_CharacterBase.prototype[name]; }));
        if (!effectMethods.every(function(method) { return typeof method === 'function'; })) effectMethods = null;
      }
      function effectPeer(spriteset, state, index) {
        if (!effectMethods || state.sprites.length || spriteset._tilemap.update !== state.tileUpdate ||
            state.tilemap._compareChildOrder !== state.compare || typeof state.compare !== 'function') return;
        var character = state.characters[index], peer = state.peers.get(character);
        var balloon = character._balloonId > 0, animation = character._animationId > 0;
        if (balloon === animation || character._balloonPlaying || character._animationPlaying ||
            character._eventIndex > 0 || character._eventconPlaying || character._inputIcon ||
            character._shadow || !peer || peer.constructor !== Sprite_Character || peer._character !== character ||
            peer.parent !== state.tilemap || Object.hasOwn(peer, 'update') ||
            !(balloon ? !peer._balloonSprite : peer._animationSprites && !peer._animationSprites.length)) return;
        for (var key in character._horrorFilters) {
          if (character._horrorFilters[key]) return;
        }
        if (!spriteEffectMethods.every(function(name, i) { return peer[name] === effectMethods[i]; }) ||
            !modelEffectMethods.every(function(name, i) {
              return character[name] === effectMethods[spriteEffectMethods.length + i];
            })) return;
        var children = state.tilemap.children, position = children.indexOf(peer);
        if (position < 0) return;
        var mirrorOrder = { z: peer.z, y: peer.y, spriteId: state.firstId + index };
        // A child between the peer and its mirror can observe the playing flag.
        var next = children[position + 1];
        if (next && state.compare.call(state.tilemap, mirrorOrder, next) > 0) return;
        return { peer: peer, character: character, balloon: balloon };
      }
      function updateWithoutMirror(spriteset, state, effect, args) {
        var peer = effect.peer, character = effect.character, tick = peer.update, completed = false;
        function updatePeer() {
          delete this.update;
          var result = tick.apply(this, arguments);
          if (this._character === character && this.parent === state.tilemap &&
              character._balloonId === 0 && character._animationId === 0 &&
              (effect.balloon ? this._balloonSprite && character._balloonPlaying :
                this._animationSprites.length && character._animationPlaying)) {
            if (effect.balloon) character.endBalloon();
            else character.endAnimation();
            requests.delete(character);
            stats.effectsWithoutMirror++;
            completed = true;
          }
          return result;
        }
        peer.update = updatePeer;
        try {
          var result = update.apply(spriteset, args);
          if (!completed && spriteset._tilemap === state.tilemap && $gameMap === state.map &&
              mapId($gameMap) === state.mapId) {
            materialize(spriteset, state, false, character);
            reconcile(spriteset, state);
            for (var entry of state.sprites) {
              if (entry.character === character && entry.sprite.parent === state.tilemap) entry.sprite.update();
            }
          }
          return result;
        } finally {
          if (peer.update === updatePeer) delete peer.update;
        }
      }
      var emptyModelContext;
      function installEmptyReflectionUpdate() {
        var map = Game_Map.prototype, width = map.tileWidth, height = map.tileHeight;
        var tiled = map.isTiledMap, half = map.isHalfTile;
        if (Game_CharacterBase.prototype.updateReflection !== model ||
            !PMJS.methods.matchesSource(width, '0aa353f6f03bc02574e44c4c6c7aa2ea645d93dd4578d6027fa9a0d8e2ba628e') ||
            !PMJS.methods.matchesSource(height, 'f27df152ff704b10467c3819484deed049e19c8aa6e22ed08155a770d04cc908') ||
            !PMJS.methods.matchesSource(tiled, 'ab604a2024455928bebc39cc9c7d749b6a6149c8df3541e68e1fb73dd5cabb0b') ||
            !PMJS.methods.matchesSource(half, 'd70c76e7841074447fc5ccd4295d0e2a5fb2a71d8a7bdb1860b15ab93fe5ac0b', PMJS.plugins.yedHalfTile)) return;
        var original = model;
        stats.emptyUpdates = 0;
        emptyModelContext = function(current) {
          return current && current.isOnReflection === query && current.tileWidth === width &&
            current.tileHeight === height && current.isTiledMap === tiled && current.isHalfTile === half &&
            current.tiledData && Array.isArray(current._reflection) && !current._reflection.length &&
            creationEligible();
        };
        model = Game_CharacterBase.prototype.updateReflection = function() {
          if (Array.isArray(this.reflections) && !this.reflections.length && emptyModelContext($gameMap)) {
            stats.emptyUpdates++;
            return;
          }
          return original.call(this);
        };
      }
      PMJS.plugins.yedReflectionSprites = {
        canSkipEmptyModels: function(map) {
          return !!emptyModelContext && Game_CharacterBase.prototype.updateReflection === model && emptyModelContext(map);
        },
        deferCreation: function(eligible, version) {
          if (creationEligible || typeof eligible !== 'function' ||
              typeof normalCharacters !== 'function' || typeof Sprite !== 'function') return null;
          creationEligible = eligible;
          effectVersion = typeof version === 'function' ? version : null;
          installEmptyReflectionUpdate();
          captureEffectMethods();
          return { diagnostics: function() { return Object.assign({}, stats); } };
        }
      };
      var wrapped = prototype.createCharacters = function() {
        if (capturedReflection && !reflectionConstructor) captureType(capturedReflection);
        var state = { map: globalThis.$gameMap, mapId: mapId($gameMap), tilemap: this._tilemap };
        var counter = typeof Sprite === 'function' && Object.getOwnPropertyDescriptor(Sprite, '_counter');
        if (creationEligible && creationEligible() && typeUnchanged() && idle(state) &&
            prototype.createCharacters === wrapped && this.createCharacters === wrapped &&
            counter && counter.writable && Number.isSafeInteger(counter.value)) {
          var characters = $gameMap.events().concat($gameMap.vehicles());
          $gamePlayer.followers().reverseEach(function(character) { characters.push(character); });
          characters.push($gamePlayer);
          if (modelsUnchanged(characters) &&
              Number.isSafeInteger(counter.value + characters.length)) {
            normalCharacters.call(this);
            state.characters = characters;
            state.tileUpdate = state.tilemap.update;
            state.compare = state.tilemap._compareChildOrder;
            state.slots = [];
            state.sprites = [];
            state.peers = new Map();
            for (var sprite of this._characterSprites) state.peers.set(sprite._character, sprite);
            state.firstId = Sprite._counter;
            state.deferred = true;
            Sprite._counter += characters.length;
            stats.deferred += characters.length;
            states.set(this, state);
            return;
          }
        }
        var result = create.apply(this, arguments);
        register(this);
        return result;
      };
      prototype.update = function() {
        var state = states.get(this);
        if (state && state.tilemap !== this._tilemap) {
          states.delete(this);
          state = null;
        }
        if (state && state.deferred) {
          var all = !creationEligible() || !typeUnchanged() || !idle(state);
          var pending = -1;
          var version = !all && !state.sprites.length && effectVersion ? effectVersion(state.map) : undefined;
          if (version !== undefined && version === state.idleEffectVersion) {
            stats.idleScansAvoided++;
            return update.apply(this, arguments);
          }
          state.idleEffectVersion = undefined;
          if (!all) {
            for (var i = 0; i < state.characters.length; i++) {
              var character = state.characters[i];
              if (character.updateReflection !== model) {
                all = true;
                break;
              }
              if (pending !== -2 && !state.slots[i] && effectPending(state, character)) {
                pending = pending === -1 ? i : -2;
              }
            }
            if (!all && pending === -1) {
              state.idleEffectVersion = version;
              reconcile(this, state);
              return update.apply(this, arguments);
            }
            var effect = !all && pending >= 0 && effectPeer(this, state, pending);
            if (effect) {
              reconcile(this, state);
              return updateWithoutMirror(this, state, effect, arguments);
            }
          }
          materialize(this, state, all);
        }
        if (state) reconcile(this, state);
        return update.apply(this, arguments);
      };
    }
  });

  var tilesetBatch;
  PMJS.plugins.enableYedTilesetBatch = function(id, source) {
    tilesetBatch = { id: id, source: source };
  };

  PMJS.methods.wrap({
    key: 'Spriteset_Map.loadTileset', id: 'pmjs.yed-map-contract',
    getTarget: function() { return typeof Spriteset_Map === 'function' ? Spriteset_Map.prototype : null; },
    method: 'loadTileset',
    wrap: function(guest) {
      var batch = tilesetBatch && PMJS.optimizations.isEnabled(tilesetBatch.id);
      var mismatch = batch && (!PMJS.maps || typeof PMJS.maps.loadParserTilesets !== 'function' ?
        { missing: 'PMJS.maps.loadParserTilesets' } :
        PMJS.methods.sourceMismatch('Spriteset_Map.loadTileset', guest, tilesetBatch.source));
      if (mismatch) {
        PMJS.optimizations.refuse(tilesetBatch.id, 'unrecognized tileset loader', mismatch);
        batch = false;
      }
      return function() {
        if (this._tilemap && typeof $gameMap !== 'undefined' &&
            typeof $gameMap.isTiledMap === 'function' && $gameMap.isTiledMap()) {
          activate(this._tilemap.constructor);
          if (batch) {
            var tilesets = $gameMap.tiledData.tilesets;
            if (Array.isArray(tilesets)) {
              PMJS.maps.loadParserTilesets(tilesets, this._tilemap.bitmaps);
              this._tilemap.refreshTileset();
              this._tileset = $gameMap.tiledData.tilesets;
              return;
            }
          }
        }
        return guest.apply(this, arguments);
      };
    }
  });
  PMJS.plugins.onLoaded('YED_Tiled', 'pmjs.adapter.yed-tiled', function() {
    PMJS.phases.on('afterGuestPlugins', 'pmjs.adapter.yed-tiled', function() {
      if (typeof globalThis.TiledTilemap === 'function') activate(globalThis.TiledTilemap, true);
    });
  });
})();
