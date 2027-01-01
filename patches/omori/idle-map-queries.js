'use strict';

(function() {
  const id = 'omori.idle-map-queries';
  PMJS.optimizations.register({id, owner: 'pmjs-omori', fallback: 'ordinary map input and movement queries'});
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    let identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) { return; }
    if (!identity.reviewed || identity.mods && !identity.mods.valid) return;

    const map = Game_Map.prototype, character = Game_Player.prototype, scene = Scene_Map.prototype;
    const { isEventRunning, isAnyEventStarting, events } = map;
    const { isRunning } = Game_Interpreter.prototype;
    const { isStarting } = Game_Event.prototype;
    const { canMove, executeEncounter } = character;
    const { updateSlippery, onSlipperyFloor, isMoving } = character;
    const { isSlippery } = map;
    const { updateDestination, isMapTouchOk, processMapTouch, isActive } = scene;
    const { clearDestination } = Game_Temp.prototype;
    const { isTriggered, isCancelled } = TouchInput;
    const tag = globalThis._TDS_?.MapCharacterTag, stops = Yanfly.Stop, regions = Yanfly.RCE;
    const stopMove = tag?.Game_Player_canMove, regionMove = stops?.Game_Player_canMove;
    const baseMove = regions?.Game_Player_canMove;
    const qualification = PMJS.omoriSearchQualification;
    const matches = PMJS.methods.matchesSource;
    if (!matches(isEventRunning, '9a0d3964ad34889357fbfee0b4eb7195f34613a3690d6e1457c85f974c87d3ad') ||
        !matches(isAnyEventStarting, ['aa5b3505b08fcf37ac87cef06c2661e1ecf4e907892d4bbb87807ebe365ce70b',
          '4060b04b96e25c0950bc87618b9d22512762b37bfd404b9255002e975aba9031']) ||
        !matches(events, '506f1ee64fd3bfb33a91e517d0dd955534d0979c8e7696d4cfcb7f3c3b694994') ||
        !matches(isRunning, '986846fde01eccca6182f6555f55f4678548c39ff45bfcf5da3885db8260cc6e') ||
        !matches(isStarting, ['4a995e3fa2429ae7283c2a0a343940e0c27ca7cd54841a6115262f979b736e79',
          '7db62d56bfa9154ea9f027bc32e1fbf611e87c29edf89a97fd6527aeb0e77914'])) {
      PMJS.optimizations.refuse(id, 'unrecognized map event queries');
      return;
    }

    const filter = Array.prototype.filter, some = Array.prototype.some;
    let touch = 0, encounters = 0, sliding = 0, checkedMap, checkedData, reviewedData;
    PMJS.omoriIdleMapQueries = {diagnostics() { return {touch, encounters, sliding}; }};

    function ordinaryMap() {
      const active = globalThis.$gameMap;
      const ordinary = active && Object.getPrototypeOf(active) === map &&
        active.isEventRunning === isEventRunning && active.isAnyEventStarting === isAnyEventStarting &&
        active.events === events && active._interpreter?.isRunning === isRunning &&
        active._events?.filter === filter && Game_Event.prototype.isStarting === isStarting &&
        Array.prototype.filter === filter &&
        Array.prototype.some === some && (!identity.mods || identity.mods.valid);
      if (!ordinary) return false;
      if (active !== checkedMap || globalThis.$dataMap !== checkedData) {
        checkedMap = active;
        checkedData = globalThis.$dataMap;
        reviewedData = qualification?.reviewedEventData(active);
      }
      return reviewedData;
    }

    if (matches(executeEncounter, '2fd3494f3e2c8315505b73ade2b131c3a8d1b0624f10e78cc5e18a7eefcd0421')) {
      character.executeEncounter = function() {
        if (typeof this._encounterCount === 'number' && this._encounterCount > 0 && ordinaryMap()) {
          encounters++;
          return false;
        }
        return executeEncounter.apply(this, arguments);
      };
    }

    if (matches(updateSlippery, '06dd2fb98b10c0daf75a0b52c7a741d31d9f765d0f0a407a1346afafab3b42d9') &&
        matches(onSlipperyFloor, 'e84b925d6533dc53a8ff7ccc62781f5228e94b6bc804144342b2b26eaa8d4c20') &&
        matches(isMoving, 'cf1bd74dfc226ef31c50b443c45fec9e2ae5787fd9f37ddfafd86e51f62e2beb') &&
        matches(isSlippery, ['425386319071765fdcb4f7874c65eb031dbe13f651098a84b1e1ff633505ccbe',
          '9220c78cc01e9b04d875c5fcee47f9a94fdf543f757bf13555a26aa57f551367'])) {
      character.updateSlippery = function() {
        // An in-progress step completes before the next automatic ice step.
        if (this.isMoving === isMoving && this.onSlipperyFloor === onSlipperyFloor &&
            this.isMoving() && globalThis.$gameMap?.isSlippery === isSlippery && ordinaryMap()) {
          sliding++;
          return;
        }
        return updateSlippery.apply(this, arguments);
      };
    }

    if (matches(updateDestination, 'ff09d228c0894af0fd8d4b39079a921fa27a2da058c649f737ae5204cc31eb03') &&
        matches(isMapTouchOk, 'f2b138306a1ac23038b6076f0a38bc4db5129f0690e39551e63df609fa3f8587') &&
        matches(processMapTouch, '6e49fe304c596497b6ecd66ec1b006e6aceae73e89bf25105f2010fec9360215') &&
        matches(isActive, 'd6920fcc9d75369a022008b56e31e39393b1bd61fa48fbcb7d4c049bb21fba3e') &&
        matches(canMove, '835725468bedec0b6ef10de834d063896fd7301ef27d49d6ea3b5a3948198194') &&
        matches(stopMove, '079894c56d52e7466162fa52568530b089a337a7d5fe88a8146effbeba1fe6a9') &&
        matches(regionMove, '6d3f827828d0de9b4f1c2bf940928d94bc07bc98cf9f3315271cef960d92905d') &&
        matches(baseMove, '1df81e92bbf134fd452baca2a18dfa28039f7f86a2800082812a7881957dee17') &&
        matches(clearDestination, '81ffa18d832c5af76539d78f6caf5ab4a6e28c446dc3d0ce6b9e7e7adb71316b') &&
        matches(isTriggered, 'c362338fbd5a147f9d47d1aa1d4480ea4f4fb6b786661b96ae4c85725cdf43d5') &&
        matches(isCancelled, 'aaba887a24e0e497caa077d5175566e0b2cd2370d1306de7cd578b443b6cdd8f')) {
      scene.updateDestination = function() {
        // Either ordinary branch leaves an empty destination and an idle
        // touch counter unchanged when there is no pending touch input.
        const temp = globalThis.$gameTemp, player = globalThis.$gamePlayer;
        if (this._touchCount === 0 && !globalThis.$gameMap?._interpreter?._list &&
            temp?._destinationX === null && temp._destinationY === null &&
            player?._vehicleType === 'walk' &&
            this.isMapTouchOk === isMapTouchOk && this.processMapTouch === processMapTouch && this.isActive === isActive &&
            player.canMove === canMove && _TDS_.MapCharacterTag === tag && Yanfly.Stop === stops && Yanfly.RCE === regions &&
            tag.Game_Player_canMove === stopMove &&
            stops.Game_Player_canMove === regionMove && regions.Game_Player_canMove === baseMove &&
            temp.clearDestination === clearDestination && TouchInput.isTriggered === isTriggered &&
            TouchInput.isCancelled === isCancelled && !TouchInput.isTriggered() && !TouchInput.isCancelled() &&
            ordinaryMap()) {
          touch++;
          return;
        }
        return updateDestination.apply(this, arguments);
      };
    }
  });
})();
