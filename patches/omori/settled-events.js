'use strict';
// An event that stands still without a move route passes through nine nested update methods to
// advance its stop, animation and alert counters. Do that arithmetic directly while the reviewed
// methods are in place, and run the ordinary update for every event that has anything else to do.
(function() {
  var id = 'omori.settled-events';
  PMJS.optimizations.register({ id: id, owner: 'pmjs-omori', fallback: 'ordinary update of every map event' });
  PMJS.phases.on('afterGuestPlugins', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var identity;
    try { identity = PMJS.omori.sourceIdentity(); }
    catch (_) { PMJS.optimizations.refuse(id, 'event sources unavailable'); return; }
    if (!identity.reviewed) { PMJS.optimizations.refuse(id, 'unreviewed plugin graph'); return; }
    var known = {
      update: 'b64f788327d8e66b6d3c146b3ffc4ed9835248099e44fde27021fcc9ece62c37',
      updateStop: '19a88e3dfe47ab368a9f01038747e9fb69a8de3175fe22f47bdab4c673e1b7a9',
      isStopping: '75cee58c0e49b4acd3bb658afbfe8cea891f718288ee2def3cc7097d39cbfc9c',
      isMoving: 'cf1bd74dfc226ef31c50b443c45fec9e2ae5787fd9f37ddfafd86e51f62e2beb',
      isJumping: '20488f73c7ee50e6df935c99fb8639bb1d3d24f0754ff88aedb3707b50c84427',
      isMoveRouteForcing: '13eb7d2c649d704f0e17223dba0e7ade19b03c2e9db60304037a823f3bb8850b',
      updateSelfMovement: '6334f079f450a2a40771068406015ddf3bf88ef14aeb35098f15b4e953f10abc',
      preventSelfMovement: '663905fd7a1efadbf98376df27009964bf0817cd08138c23042cdaa954749593',
      updateAnimation: '96665833f2a3f531d8ee44c93b340c112855f560e062862d068f4c3050d7d025',
      updateAnimationCount: '43bb11349a7e597c9ee4e255813a575b6cd4a0bce101e8e28dc2a94185a7095c',
      hasStepAnime: '43a833e9c3b77f857bcf3ecb10be2c79ae5f33fcb1a5f8b6acbb7a475154a707',
      hasWalkAnime: '0b26e9ab41f431c1d6eb0603f1c58298769e5f36fba215bc96863547abfe2a23',
      isOriginalPattern: '594fda96e2c2309176bfe416dad56e8140501ac0fff8a2d3548dd25fa7281dbd',
      pattern: 'c1ec40ce7ccbced73dea538719d108ac4a8024ae85029b420a5f603a6f7f1256',
      slipperyPose: '1747a861709d9b5ac1a627b2dca60834ce91da073d54354994b52c02d45b5da9',
      onSlipperyFloor: 'e84b925d6533dc53a8ff7ccc62781f5228e94b6bc804144342b2b26eaa8d4c20',
      animationWait: '88476174c45e853ce09dbdd097122acaff3cbb83f0ac883c905eab25b0ce67ac',
      realMoveSpeed: 'f968a978bf969a20fcfdaa7683eacfbfa8d90bdb0ba1ec705f7391a99d3cf851',
      isDashing: 'feb57cf5786befc3fbd78772a52a8d3fa3a3350e9df674ddf5ea9319f2f9c834',
      isEmfCharacter: '5454731bc7408427dffbdd1209ec84eaa437a3de8b7bc4d4cada019bbdf827d1',
      updateMovementGraphics: '9385418e1257f0cc71ed0863ed0a369224a6b9fe55b80fe831181147c62e28ad',
      canUpdateMovementGraphics: '35bc93732e24921f154b99e1ae0d99f1ae63b1862b5093ee3dc176c90b49e831',
      movementGraphicsSource: '2cb2d66696a3fc463c134dfa224f11bd27b8d2a35b3ce4880a784d37284bc5e9',
      updateToast: '1cd9917899a79ea0458ce64a84fb949a9f1d0ea8457326d7867ff7294e6d7553',
      updateSpinning: '85900d5112c9639fb5fb357d7781a60c8bcef45cb31335e9f2103f64afec92f6',
      updateCustomFrameAnimation: 'e83901a1a2557f6b8f1077587b2f58c48494f37db9f35782460e7c9af3fdacf3',
      checkEventTriggerAuto: '80f7c77412c37bb9f98c8b6e7038acefc59308d7ae4b517b02576b919652d906',
      updateParallel: '1c1f22722f25124ec7d4357e7d743fb97a582de11d00fa683de102dc473c568a',
      updateAlert: '0c15b7ef382ffd0c80c766e73d5bf45c4f683aa3febad7f7dca70801aa49eeb4',
      alertConditions: '48581d9494c5f96789ba3064698d5dea179266ba590a10036dd9d422873b488f',
      updateReturnPhase: '9cddf6367a1c2e411853ab59357aa0ca484490eaccdf9c13b7e7807ccace8db1'
    };
    // Other PMJS adapters replace these with equivalents; only later changes matter.
    var names = Object.keys(known).concat('updateReflection', 'updatePattern');
    var event = Game_Event.prototype, map = Game_Map.prototype;
    for (var name of Object.keys(known)) {
      var mismatch = PMJS.methods.sourceMismatch('Game_Event.' + name, event[name], known[name]);
      if (mismatch) { PMJS.optimizations.refuse(id, 'unrecognized event update', mismatch); return; }
    }

    var stats = { settled: 0, ordinary: 0 };
    var original = event.update, active = false, reflecting = true, slippery = true, slipSpeed = 0;
    var methods = null, isSlippery, isOnReflection, regionId;
    function unchanged() {
      if (!methods) {
        methods = names.map(function(name) { return event[name]; });
        isSlippery = map.isSlippery; isOnReflection = map.isOnReflection; regionId = map.regionId;
      }
      for (var index = 0; index < names.length; index++) {
        if (event[names[index]] !== methods[index]) return false;
      }
      return map.isSlippery === isSlippery && map.isOnReflection === isOnReflection && map.regionId === regionId &&
        !(identity.mods && !identity.mods.valid);
    }

    // The region grids are built once, while a map is set up.
    var grids = null, gridRegion, gridSlippery = true;
    function mayBeSlippery(target) {
      var region = Yanfly.Param.SlipRegion, regions = target._regions, tileset = target.tileset();
      if (!Array.isArray(regions) || !tileset || !Array.isArray(tileset.slippery) || tileset.slippery.length) return true;
      if (grids !== regions || gridRegion !== region) {
        grids = regions; gridRegion = region;
        gridSlippery = regions.some(function(grid) { return !Array.isArray(grid) || grid.indexOf(region) >= 0; });
      }
      return gridSlippery;
    }

    function updateSettled() {
      if (!active || this._moveType !== 0 || this._moveRouteForcing || this._locked ||
          this._realX !== this._x || this._realY !== this._y || this._jumpCount > 0 || this._trigger === 3 ||
          this._target || this._targetX != null || this._isEmfCharacter || this._spinCount > 0 ||
          this._customFrameAnimation || this._isAlwaysUpdateMovement === undefined ||
          Object.getPrototypeOf(this) !== event) {
        stats.ordinary++;
        return original.apply(this, arguments);
      }
      stats.settled++;
      this._stopCount++;
      if (this._stepAnime || (slippery ? !this.isOriginalPattern() :
          (this._pattern < 3 ? this._pattern : 1) !== this._originalPattern)) this._animationCount++;
      // No wait is shorter than the one at the faster of both possible speeds.
      if (this._animationCount >= (9 - (this._moveSpeed > slipSpeed ? this._moveSpeed : slipSpeed)) * 3 &&
          this._animationCount >= this.animationWait()) {
        this.updatePattern();
        this._animationCount = 0;
      }
      if (reflecting || !this.reflections || this.reflections.length) this.updateReflection();
      if (this._interpreter) this.updateParallel();
      if (this._chasePlayer || this._fleePlayer || this._alertPlayer) this.updateAlert();
      else if (!this._erased) this._alertLock--;
      if (this._returnPhase) this._returnFrames--;
    }
    event.update = updateSettled;

    var updateEvents = map.updateEvents;
    map.updateEvents = function() {
      var previous = active;
      active = unchanged();
      if (active) {
        reflecting = !Array.isArray(this._reflection) || this._reflection.length > 0;
        slippery = mayBeSlippery(this);
        slipSpeed = Yanfly.Param.SlipSpeed;
      }
      try { return updateEvents.apply(this, arguments); }
      finally { active = previous; }
    };
    PMJS.omoriSettledEvents = { mayBeSlippery: mayBeSlippery, diagnostics: function() {
      return { settled: stats.settled, ordinary: stats.ordinary, slippery: slippery };
    } };
  });
})();
