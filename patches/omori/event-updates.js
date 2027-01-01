'use strict';

(function() {
  var id = 'omori.settled-event-updates';
  PMJS.optimizations.register({ id: id, owner: 'pmjs-omori', fallback: 'ordinary event updates' });
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var source = PMJS.omoriSearchQualification;
    var reflection = PMJS.plugins.yedReflectionSprites;
    var event = Game_Event.prototype, map = Game_Map.prototype;
    var types = {
      event: event, map: map, character: Game_Character.prototype, base: Game_CharacterBase.prototype,
      ecp: globalThis.Yanfly?.ECP, routes: globalThis.Yanfly?.MoveRoute, stop: globalThis.Yanfly?.Stop,
      graphics: globalThis._TDS_?.CharacterMovementGraphics, omori: globalThis._TDS_?.OmoriBASE,
      slip: globalThis.Yanfly?.Slip, emf: globalThis.ModernAlgebra?.EMF
    };
    if (!source?.reviewedEventData || !reflection?.canSkipEmptyModels) {
      PMJS.optimizations.refuse(id, 'authored event or reflection contract unavailable');
      return;
    }

    // These methods supply the clocks and side effects bypassed for a settled event.
    var expected = {
      event: {
        update: 'b64f788327d8e66b6d3c146b3ffc4ed9835248099e44fde27021fcc9ece62c37',
        updateStop: '19a88e3dfe47ab368a9f01038747e9fb69a8de3175fe22f47bdab4c673e1b7a9',
        updateSelfMovement: '6334f079f450a2a40771068406015ddf3bf88ef14aeb35098f15b4e953f10abc',
        preventSelfMovement: '663905fd7a1efadbf98376df27009964bf0817cd08138c23042cdaa954749593',
        checkEventTriggerAuto: '80f7c77412c37bb9f98c8b6e7038acefc59308d7ae4b517b02576b919652d906',
        updateParallel: '1c1f22722f25124ec7d4357e7d743fb97a582de11d00fa683de102dc473c568a',
        updateAlert: '0c15b7ef382ffd0c80c766e73d5bf45c4f683aa3febad7f7dca70801aa49eeb4',
        alertConditions: '48581d9494c5f96789ba3064698d5dea179266ba590a10036dd9d422873b488f',
        updateReturnPhase: '9cddf6367a1c2e411853ab59357aa0ca484490eaccdf9c13b7e7807ccace8db1',
        isOriginalPattern: '594fda96e2c2309176bfe416dad56e8140501ac0fff8a2d3548dd25fa7281dbd',
        isDashing: 'feb57cf5786befc3fbd78772a52a8d3fa3a3350e9df674ddf5ea9319f2f9c834'
      },
      character: {
        update: '8280e5c2fc1b188006daf52f8cb5e21afd1e8b5c445a78fb89e83e9b59b5e19a',
        updateStop: '5c2cfe8a00304c356adcab68ba2ebf1df83ef4b2a067ccce4d607a515f2cb2a4',
        isMoveRouteForcing: '13eb7d2c649d704f0e17223dba0e7ade19b03c2e9db60304037a823f3bb8850b'
      },
      base: {
        update: '8280e5c2fc1b188006daf52f8cb5e21afd1e8b5c445a78fb89e83e9b59b5e19a',
        updateStop: '9bc390327a3c7b8f4b26ddf56d8495e54aab633f9f9f00460becf318081eca46',
        updateAnimation: '96665833f2a3f531d8ee44c93b340c112855f560e062862d068f4c3050d7d025',
        updateAnimationCount: '43bb11349a7e597c9ee4e255813a575b6cd4a0bce101e8e28dc2a94185a7095c',
        animationWait: '88476174c45e853ce09dbdd097122acaff3cbb83f0ac883c905eab25b0ce67ac',
        realMoveSpeed: 'f968a978bf969a20fcfdaa7683eacfbfa8d90bdb0ba1ec705f7391a99d3cf851',
        isStopping: '75cee58c0e49b4acd3bb658afbfe8cea891f718288ee2def3cc7097d39cbfc9c',
        isMoving: 'cf1bd74dfc226ef31c50b443c45fec9e2ae5787fd9f37ddfafd86e51f62e2beb',
        isJumping: '20488f73c7ee50e6df935c99fb8639bb1d3d24f0754ff88aedb3707b50c84427',
        canUpdateMovementGraphics: '35bc93732e24921f154b99e1ae0d99f1ae63b1862b5093ee3dc176c90b49e831',
        updateMovementGraphics: '9385418e1257f0cc71ed0863ed0a369224a6b9fe55b80fe831181147c62e28ad',
        updateToast: '1cd9917899a79ea0458ce64a84fb949a9f1d0ea8457326d7867ff7294e6d7553',
        movementGraphicsSource: '2cb2d66696a3fc463c134dfa224f11bd27b8d2a35b3ce4880a784d37284bc5e9',
        updateSpinning: '85900d5112c9639fb5fb357d7781a60c8bcef45cb31335e9f2103f64afec92f6',
        updateCustomFrameAnimation: 'e83901a1a2557f6b8f1077587b2f58c48494f37db9f35782460e7c9af3fdacf3',
        onSlipperyFloor: 'e84b925d6533dc53a8ff7ccc62781f5228e94b6bc804144342b2b26eaa8d4c20',
        slipperyPose: '1747a861709d9b5ac1a627b2dca60834ce91da073d54354994b52c02d45b5da9',
        pattern: 'c1ec40ce7ccbced73dea538719d108ac4a8024ae85029b420a5f603a6f7f1256',
        isEmfCharacter: '5454731bc7408427dffbdd1209ec84eaa437a3de8b7bc4d4cada019bbdf827d1'
      },
      map: {
        updateEvents: '4361d539120ee4f5cabb14f357ea4e6c9a0d8284fe1c625dc1a2f2af0d3e3d2c',
        events: '506f1ee64fd3bfb33a91e517d0dd955534d0979c8e7696d4cfcb7f3c3b694994',
        isSlippery: '9220c78cc01e9b04d875c5fcee47f9a94fdf543f757bf13555a26aa57f551367',
        regionId: '7c2e048eb034b94157ac4be179311d604d867ff30bb2d9dc6a81a797ff69af6a',
        tileWidth: '0aa353f6f03bc02574e44c4c6c7aa2ea645d93dd4578d6027fa9a0d8e2ba628e',
        tileHeight: 'f27df152ff704b10467c3819484deed049e19c8aa6e22ed08155a770d04cc908',
        width: '534c56c5ec894a95f7b3f04087821e890f7ce5942c767b710ccbeffbf5e881b0',
        height: 'e73277cb4abb04863468ebe53d5a74c11abee87eb73f1c69141807c0be572955',
        isValid: '2cf19d9703caeaed1463afffd690e44303a523a2d8b3494c9c00ac657ace1f9b',
        isTiledMap: 'ab604a2024455928bebc39cc9c7d749b6a6149c8df3541e68e1fb73dd5cabb0b'
      },
      ecp: {
        Game_Event_update: '7670bb37a4c9ff075102e942a4bf646bb185ba99f772d3482b57659a50179933',
        Game_Event_updateSelfMovement: '4f2704c70facb7162bd80c71dcdd87d37f5daeabed248d7663d45496439166ec'
      },
      routes: {
        Game_Event_updateSelfMovement: 'd22847e9ca8298d23329cc6403eb01140a855ef35787ab1ed71406fb735d5c04'
      },
      stop: {
        Game_Event_updateSelfMovement: '3eaf7f62763071cfee84c947adeacc3df391cff42438fbfc162c60afb3bdd473'
      },
      graphics: {
        Game_CharacterBase_update: '727ea098b2e6f479fbd19ac8fda39917f22ab6d3e0d1cae101620337fbe5cd13'
      },
      omori: {
        Game_CharacterBase_update: '574db45418fcfc28567d11f4f8bfac07cd998ac47b317a5425a0fda170cea2b1'
      },
      slip: {
        Game_CharacterBase_realMoveSpeed: '151790edaa7b5ce2d01685d47ffb89c8c2a4fa3bbc8bc28dcf1a7fd70490f4d3',
        Game_CharacterBase_pattern: '4b9e45f52b70f43eb98db0564e6e701ca5fd328358930da286ed9d0c0c7b41e0'
      },
      emf: {
        GameCharacterBase_animationWait: '3bb92acc76f2c1000be9ea92bcb18a3b7bc4f54cf4c4f51fbfbdd2c18e46b973',
        GameCharacterBase_pattern: 'f448c2f4006cf1441205392c63fe405784c375bd947ae83f444e78c285f87910'
      }
    };
    var watched = [], eventMethods = new Map();
    for (var group of Object.keys(expected)) {
      var owner = types[group];
      for (var name of Object.keys(expected[group])) {
        var method = owner?.[name];
        if (!PMJS.methods.matchesSource(method, expected[group][name])) {
          PMJS.optimizations.refuse(id, 'unrecognized event update method', group + '.' + name);
          return;
        }
        watched.push({owner: owner, name: name, method: method});
        if (name !== 'update' && event[name] === method &&
            (group === 'event' || group === 'character' || group === 'base'))
          eventMethods.set(name, method);
      }
    }

    var exportedHalf = PMJS.plugins.yedHalfTile;
    var halfTile = map.isHalfTile, tileset = map.tileset, inBattle = globalThis.Game_Unit?.prototype.inBattle;
    var hasStepAnime = types.base.hasStepAnime;
    var getter = Object.prototype.__lookupGetter__;
    var levelGetter = getter.call(map, 'currentMapLevel');
    var tiledGetter = getter.call(map, 'tiledData');
    var validTileLookup =
      PMJS.methods.matchesSource(halfTile, 'd70c76e7841074447fc5ccd4295d0e2a5fb2a71d8a7bdb1860b15ab93fe5ac0b', exportedHalf) &&
      PMJS.methods.matchesSource(tileset, '83062238a79ce3b5ac490dfcb6b5987ea9875872fbd19b91c48ef5adb0ac111b') &&
      PMJS.methods.matchesSource(hasStepAnime, '43a833e9c3b77f857bcf3ecb10be2c79ae5f33fcb1a5f8b6acbb7a475154a707') &&
      PMJS.methods.matchesSource(inBattle, 'fe8f5f174c6bc3fd6a9fa9d7481d7051b9c73d69d74f80633dbb474a6fb5e5a2') &&
      PMJS.methods.matchesSource(levelGetter,
        'cd9c0d777cfc22b9405f01ae0b87db05fc8bc5d215aa81e858f0cba04439ef27', PMJS.plugins.yedMapLevel) &&
      PMJS.methods.matchesSource(tiledGetter, 'e687609b1430802d1ccfad336b7fdfb9c13a5a0747799b335420b2b4b4534beb') &&
      PMJS.methods.matchesSource(Array.prototype.contains, 'c8973dbd38a3d5da461ca1d9e5292a6f120b88595b65888819c5e70f95a3ccac');
    var terrainMethods = [
      ['terrainTag', 'c486790fa3a2b6c29178f7ba022359887fbb889cc1e5c0288e57cde42241ea57'],
      ['layeredTiles', '3022b0dfce3d969db2d6bce417c7054c35790aff4d352c7f0be77d7e7b5564d8'],
      ['tileId', '2ac59a6abab4d58c850ce7c6875d13a0248b7e888ae81c868bee5f17b8adf753'],
      ['tilesetFlags', '5d06ceb950ca2bd749025c9bd0f6cedc55303c744b8a647e45bf6c211a834bd6']
    ];
    for (var entry of terrainMethods) {
      if (!PMJS.methods.matchesSource(map[entry[0]], entry[1])) validTileLookup = false;
      entry[1] = map[entry[0]];
    }
    var stockContains = Array.prototype.contains, stockIndexOf = Array.prototype.indexOf, stockPush = Array.prototype.push;
    var countAnimation = types.base.updateAnimationCount, moving = types.base.isMoving;
    var originalPattern = event.isOriginalPattern, pattern = types.base.pattern, slipperyPose = types.base.slipperyPose;
    var noSlipperyTerrain = null, directCounts = 0;
    function prepareTerrain(candidate) {
      if (!validTileLookup || candidate.isHalfTile !== halfTile || candidate.tileset !== tileset ||
          Object.hasOwn(candidate, 'tiledData') || Object.hasOwn(candidate, 'currentMapLevel') ||
          getter.call(map, 'tiledData') !== tiledGetter || getter.call(map, 'currentMapLevel') !== levelGetter ||
          globalThis.$gameParty?.inBattle !== inBattle || Array.prototype.contains !== stockContains ||
          Array.prototype.indexOf !== stockIndexOf || Array.prototype.push !== stockPush) return null;
      for (var pair of terrainMethods) if (candidate[pair[0]] !== pair[1]) return null;
      var data = candidate.tiledData, set = candidate.tileset(), tags = set?.slippery;
      if (!data || !Array.isArray(tags) || tags.length || tags.contains !== stockContains ||
          tags.indexOf !== stockIndexOf) return null;
      var half = candidate.isHalfTile(), factor = half ? 2 : 1;
      return {data: data, set: set, tags: tags, columns: data.width, rows: data.height,
        width: data.width * factor, height: data.height * factor, party: globalThis.$gameParty,
        halfParam: YED_TiledParameters['Half-tile movement']};
    }
    function countSettledAnimation(target) {
      if (!noSlipperyTerrain || target.updateAnimationCount !== countAnimation ||
          target.hasStepAnime !== hasStepAnime || target.isMoving !== moving ||
          target.isOriginalPattern !== originalPattern || target.pattern !== pattern ||
          target.slipperyPose !== slipperyPose || target._isEmfCharacter) return false;
      if (target._stepAnime) {
        target._animationCount++;
        directCounts++;
        return true;
      }
      var terrain = noSlipperyTerrain, x = target._x, y = target._y, onIce = false;
      if (terrain.tags.length || terrain.set.slippery !== terrain.tags ||
          globalThis.$dataTilesets[active._tilesetId] !== terrain.set || active.tiledData !== terrain.data ||
          globalThis.$gameParty !== terrain.party || terrain.data.width !== terrain.columns ||
          terrain.data.height !== terrain.rows || YED_TiledParameters['Half-tile movement'] !== terrain.halfParam ||
          !Number.isInteger(x) || !Number.isInteger(y)) return false;
      if (!globalThis.$gameParty._inBattle && x >= 0 && y >= 0 && x < terrain.width && y < terrain.height) {
        var region = Yanfly.Param.SlipRegion;
        if (region !== 0) {
          var grid = active._regions[active.currentMapLevel];
          if (!grid) return false;
          onIce = grid[x + terrain.width * y] === region;
        }
      }
      var visiblePattern = onIce ? Yanfly.Param.SlipFrame : target._pattern < 3 ? target._pattern : 1;
      if (visiblePattern !== target._originalPattern) target._animationCount++;
      directCounts++;
      return true;
    }

    var ordinaryEventUpdate = event.update, ordinaryMapUpdate = map.updateEvents;
    var ordinaryReflection = event.updateReflection;
    var admitted = new WeakSet(), active = null, updates = 0, deferredWaits = 0, parallelUpdates = 0;
    var gameArrayPrototype = Array.prototype;
    PMJS.omoriSettledEventUpdates = {
      diagnostics: function() {
        return { updates: updates, deferredWaits: deferredWaits, directCounts: directCounts, parallelUpdates: parallelUpdates };
      }
    };

    function unchanged(candidate) {
      if (!source.reviewedEventData(candidate) || !reflection.canSkipEmptyModels(candidate)) return false;
      for (var entry of watched) {
        if (entry.owner[entry.name] !== entry.method ||
            entry.owner === map && candidate[entry.name] !== entry.method) return false;
      }
      return true;
    }

    function admissible(target) {
      for (var [name, method] of eventMethods) {
        if (target[name] !== method) return false;
      }
      if (target.updateReflection !== ordinaryReflection) return false;
      admitted.add(target);
      return true;
    }

    function updateAnimation(target) {
      if (target.animationWait !== event.animationWait || target.realMoveSpeed !== event.realMoveSpeed ||
          target.isDashing !== event.isDashing || target.isEmfCharacter !== event.isEmfCharacter ||
          target.onSlipperyFloor !== event.onSlipperyFloor) return target.updateAnimation();
      if (!countSettledAnimation(target)) target.updateAnimationCount();
      var speed = target._moveSpeed, slip = Yanfly.Param.SlipSpeed;
      if (!target._isEmfCharacter && typeof speed === 'number' && typeof slip === 'number' &&
          target._animationCount < (9 - Math.max(speed, slip)) * 3) {
        deferredWaits++;
        return;
      }
      if (target._animationCount >= target.animationWait()) {
        target.updatePattern();
        target._animationCount = 0;
      }
    }

    function updateSettled() {
      if (!active || active !== globalThis.$gameMap || active._reflection?.length !== 0 ||
          Object.getPrototypeOf(this) !== event ||
          this._moveType !== 0 || this._isAlwaysUpdateMovement === undefined ||
          this._locked || this._moveRouteForcing || this._target || this._targetX != null ||
          this._jumpCount > 0 || this._x !== this._realX || this._y !== this._realY ||
          this._trigger === 3 || this._returnPhase || this._alertPlayer ||
          this._chasePlayer || this._fleePlayer || !(this._chaseRange <= 0 && this._fleeRange <= 0) ||
          this._staggerCount > 0 || this._spinCount > 0 || this._customFrameAnimation ||
          !Array.isArray(this.reflections) || this.reflections.length ||
          this.updateStop !== event.updateStop || this.updateAnimation !== event.updateAnimation ||
          this.canUpdateMovementGraphics !== event.canUpdateMovementGraphics ||
          this.updateMovementGraphics !== event.updateMovementGraphics ||
          this.updateToast !== event.updateToast || this.movementGraphicsSource !== event.movementGraphicsSource ||
          this.updateSpinning !== event.updateSpinning || this.updateCustomFrameAnimation !== event.updateCustomFrameAnimation ||
          this.updateReflection !== ordinaryReflection || this.updateParallel !== event.updateParallel ||
          this.checkEventTriggerAuto !== event.checkEventTriggerAuto || this.updateAlert !== event.updateAlert ||
          this.alertConditions !== event.alertConditions ||
          this.updateReturnPhase !== event.updateReturnPhase ||
          !admitted.has(this) && !admissible(this)) return ordinaryEventUpdate.apply(this, arguments);

      // Update both clocks and the live animation before leaving the event loop.
      this._stopCount++;
      updateAnimation(this);
      if (this._trigger === 3 || this._interpreter) {
        this.checkEventTriggerAuto();
        this.updateParallel();
        // A parallel command can start a chase or change the event page during this tick.
        this.updateAlert();
        this.updateReturnPhase();
        parallelUpdates++;
      } else if (!this._erased) this._alertLock--;
      updates++;
    }
    event.update = updateSettled;
    watched.find(function(entry) { return entry.owner === event && entry.name === 'update'; }).method = updateSettled;
    map.updateEvents = function() {
      var previous = active, previousTerrain = noSlipperyTerrain;
      active = this === globalThis.$gameMap && Object.getPrototypeOf(this) === map &&
        Array.isArray(this._events) && Object.getPrototypeOf(this._events) === gameArrayPrototype &&
        unchanged(this) ? this : null;
      noSlipperyTerrain = active && prepareTerrain(active);
      try { return ordinaryMapUpdate.apply(this, arguments); }
      finally { active = previous; noSlipperyTerrain = previousTerrain; }
    };
    watched.find(function(entry) { return entry.owner === map && entry.name === 'updateEvents'; }).method = map.updateEvents;
  });
})();
