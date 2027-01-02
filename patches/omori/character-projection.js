'use strict';

(function() {
  const id = 'omori.character-projection';
  PMJS.optimizations.register({ id, owner: 'pmjs-omori', fallback: 'ordinary character screen coordinates' });
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    let source;
    try { source = PMJS.omori.sourceIdentity(); } catch (_) { return; }
    if (!source.reviewed || source.mods && !source.mods.valid) return;

    const event = Game_Event.prototype, character = Object.getPrototypeOf(event);
    const map = Game_Map.prototype, offset = globalThis.Yanfly?.EvSpOf;
    const camera = globalThis.Galv?.CC;
    const tileParams = typeof YED_TiledParameters !== 'undefined' && YED_TiledParameters;
    if (!camera || !tileParams || ['screenX','screenY','screenZ'].some(name => Object.hasOwn(event, name))) return;
    const checks = [];
    function verify(owner, name, hash, replacement) {
      const method = owner?.[name];
      if (!PMJS.methods.matchesSource(method, hash, replacement)) {
        PMJS.optimizations.refuse(id, 'unrecognized character projection method', name);
        return false;
      }
      checks.push({ owner, name, method });
      return true;
    }
    const eventMethods = {
      screenX: '8517fd4aedfb5e85ba70b6448fe8d5fab8da1a0d66f040b191300a407a7571e7',
      screenY: '2bae45de2b216adad1efd63923fd9f4405da46de38c250b6233733386341eca5',
      screenZ: '6b3083948ad6c18eb1a85e36898a89a87937c17bed1028bf0f1a40625739868b',
      scrolledX: '5e869b56b7d81491a8ec102d02a6c180f426188e3ed5443f12a5f653403a5753',
      scrolledY: 'b06eeecf1d97d3ce88be0da79cb2fb3511f25d3eddfe48cf29e8e50e593f9aa9',
      spriteOffsetX: 'e41b7e543c5a301dbdff29a51cb3253c8eaafc3281bb8b29f858f11ea340e22b',
      spriteOffsetY: '05b17a4bd276ff1acd9556fa9f5c567b15cf82c38557f13be38a5bb657dee412',
      jumpHeight: 'e74c2dd6d43983d1f83290a2064547101c650eb6a703c0ea66ac76e8e1a6a71a',
      shiftY: 'f567fa2a0f50532f855cf925ba7476640529748df18395f6331dc36ea9dba125',
      isObjectCharacter: 'd5d22514ab33dcda260c84235d34e47384e2458766a1e6418f07e3e69376a5b8'
    };
    const mapMethods = {
      displayX: 'ede46212ba7f7c408937e3bf1e86a6f52371c73e7d69319dd4c288c479211a97',
      displayY: '9d436081c9f04142bcecc062332bfbf4ad317a562b759a1feefc1db80f9f7134',
      adjustX: '5aca7df65f6c9d3b02d557874ae15f473de2b38f40cc604c3bc4ddaa3c68ae4e',
      adjustY: '715c6241c81a2f8e085d0846d272f55ca916aa7c976e7901722668906ee6c855',
      tileWidth: '0aa353f6f03bc02574e44c4c6c7aa2ea645d93dd4578d6027fa9a0d8e2ba628e',
      tileHeight: 'f27df152ff704b10467c3819484deed049e19c8aa6e22ed08155a770d04cc908',
      isLoopHorizontal: '7409de3936eeb8f67bfc66ed1424fcb7a6daa3b29479beeb6c762b9ec0c8d965',
      isLoopVertical: 'b24925db4326d5453bb1d6cc5200cc8273a4d82ae2e488b49c587d8f04430153'
    };
    if (!Object.entries(eventMethods).every(([name, hash]) => verify(character, name, hash)) ||
        !Object.entries(mapMethods).every(([name, hash]) => verify(map, name, hash)) ||
        !verify(map, 'isHalfTile', 'd70c76e7841074447fc5ccd4295d0e2a5fb2a71d8a7bdb1860b15ab93fe5ac0b', PMJS.plugins.yedHalfTile) ||
        !verify(offset, 'Game_CharacterBase_screenX', '067d04bd6e75623d2ae8cef6b3629796012cb0f2fb09860e296e916283a9c14b') ||
        !verify(offset, 'Game_CharacterBase_screenY', '8362c742666c86072ff653ede44b9b9adc7f3f622152b9e2dc51e1cda53df8b5')) return;

    const { scrolledX, scrolledY, spriteOffsetX, spriteOffsetY, jumpHeight, shiftY, isObjectCharacter } = character;
    const update = Tilemap.prototype.update, round = Math.round, ceil = Math.ceil;
    const getPrototypeOf = Object.getPrototypeOf;
    let projection = null, projected = 0;
    let paired = 0;
    PMJS.omoriCharacterProjection = {
      diagnostics() { return { projected, paired }; },
      projectXY(target, point) {
        const p = projection;
        if (!sameMap(p, target) || target.screenX !== screenX || target.screenY !== screenY ||
            !validX(p, target) || !validY(p, target)) return false;
        point.x = projectX(p, target);
        point.y = projectY(p, target);
        projected += 2;
        paired++;
        return true;
      }
    };

    Tilemap.prototype.update = function() {
      const previous = projection, current = globalThis.$gameMap;
      projection = null;
      if (current && this === globalThis.SceneManager?._scene?._spriteset?._tilemap &&
          getPrototypeOf(current) === map && getPrototypeOf(event) === character &&
          globalThis.Galv?.CC === camera && globalThis.Yanfly?.EvSpOf === offset &&
          Math.round === round && Math.ceil === ceil &&
          !(source.mods && !source.mods.valid) && checks.every(check =>
            check.owner[check.name] === check.method && (check.owner !== map || current[check.name] === check.method)) &&
          !current.isLoopHorizontal() && !current.isLoopVertical() && current.tiledData) {
        projection = { map: current, width: current.tileWidth(), height: current.tileHeight(),
          x: current.displayX(), y: current.displayY(), rawX: current._displayX, rawY: current._displayY,
          cameraSize: camera.size, tiled: current.tiledData, half: tileParams['Half-tile movement'],
          bottom: parseInt(tileParams['Z - Below Player']), center: parseInt(tileParams['Z - Player']),
          top: parseInt(tileParams['Z - Above Player']) };
      }
      try { return update.apply(this, arguments); }
      finally { projection = previous; }
    };

    function inherited(target, name) {
      // A later inherited override must behave as though this specialization were absent.
      return Reflect.get(getPrototypeOf(event), name, target).call(target);
    }
    function sameMap(p, target) {
      return p && p.map === globalThis.$gameMap && getPrototypeOf(target) === event &&
        p.cameraSize === camera.size && p.tiled === p.map.tiledData && p.half === tileParams['Half-tile movement'];
    }
    function validX(p, target) {
      return p.rawX === p.map._displayX && target.scrolledX === scrolledX &&
        target.spriteOffsetX === spriteOffsetX && typeof target._spriteOffsetX === 'number';
    }
    function validY(p, target) {
      return p.rawY === p.map._displayY && target.scrolledY === scrolledY &&
        target.spriteOffsetY === spriteOffsetY && target.jumpHeight === jumpHeight &&
        target.shiftY === shiftY && target.isObjectCharacter === isObjectCharacter &&
        target._jumpCount === 0 && target._jumpPeak === 0 && typeof target._spriteOffsetY === 'number';
    }
    function projectX(p, target) {
      return round(ceil((target._realX - p.x) * p.width + p.width / 2) + target._spriteOffsetX);
    }
    function projectY(p, target) {
      return round(ceil((target._realY - p.y) * p.height + p.height -
        (target._isObjectCharacter ? 0 : 6)) + target._spriteOffsetY);
    }
    function screenX() {
      const p = projection;
      if (!sameMap(p, this) || !validX(p, this)) return inherited(this, 'screenX');
      projected++;
      return projectX(p, this);
    }
    function screenY() {
      const p = projection;
      if (!sameMap(p, this) || !validY(p, this)) return inherited(this, 'screenY');
      projected++;
      return projectY(p, this);
    }
    event.screenX = screenX;
    event.screenY = screenY;
    event.screenZ = function() {
      const p = projection;
      if (!sameMap(p, this)) return inherited(this, 'screenZ');
      return this._priorityType == 0 ? p.bottom : this._priorityType == 2 ? p.top : p.center;
    };
  });
})();
