'use strict';
// The sprite of a map event copies its character's graphic, frame, opacity, effects and position
// through five nested updates, usually to find that only the position on the screen can differ.
// Remember what the last full update read, and only place the sprite while all of it is unchanged.
(function() {
  var id = 'omori.settled-character-sprites';
  PMJS.optimizations.register({ id: id, owner: 'pmjs-omori', fallback: 'ordinary update of every character sprite' });
  PMJS.phases.on('afterGuestPlugins', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var identity;
    try { identity = PMJS.omori.sourceIdentity(); }
    catch (_) { PMJS.optimizations.refuse(id, 'character sprite sources unavailable'); return; }
    if (!identity.reviewed) { PMJS.optimizations.refuse(id, 'unreviewed plugin graph'); return; }
    var sprite = Sprite_Character.prototype, character = Game_Event.prototype, map = Game_Map.prototype;
    var knownSprite = {
      update: 'c162ee865b162b5eb116ffcbc0874fe8dac67178ce5420f246952794430f8f64',
      updateVisibility: '2be69dbd3f7bb089dbb86f5387de11c1f8647007c662cc4c2c78edd02dd14bc4',
      updateAnimationSprites: '30575574c798ac1d0086edb495a72ab561e65d4ae6090978004e1ed1a426a2fd',
      updateBitmap: '71c23e9a8c236d690977d51279a300364e957a20bf49d242f92ac297a9ac85f9',
      isImageChanged: 'eac0bd1a91158ec454d19b0fec02357ef17f76b0d7bd4f0e2ced2e1935cdbeb9',
      updateFrame: 'f9fa3e9e43adcbeea4ed8a637aa167b3d9a6f19eb9b040005345dce9c8619f91',
      updateTileFrame: '37433297b83ed276333dc99a5aec8a20c950ad887a454d018a4cc8ac8140abdc',
      updateCharacterFrame: '61f013f3e685102f24712e68f58e322320f9d8eeff9a2829c9f892eca7385b61',
      characterBlockX: '46a829c6b4265898fc47a2077aa9ef5b91640ea111dc46c5877647085d547994',
      characterBlockY: 'c7a6a1180963924d85e5690fca7d4c3214723a1ba5745819d6ae8c1276a1a1f4',
      characterPatternX: '19ee1460e719357be72cf38ed13dceca5b29a4ba8dd9c42ffd05f7c503d37c09',
      characterPatternY: '6d975bc75b8541627c0d60f094d9dfb073b1451f1b715c16ecad858d69ff89c5',
      patternWidth: 'b1bfbf3b8cf68f9a0affbdebd062f1a2e0678aedc2928a33bbe05ed2d5fcda20',
      patternHeight: 'c7c648b4ac8f4b5099de26a264a516827ca8cc24ba409119c1592dcc0d3c3b67',
      updatePosition: '33d303c624383759b3803f99526bec76e75e95cfb53b9d1834abaf983b8676f1',
      updateAnimation: '6bf92778ec06f407fd365d3b89826150d87c23d36f188a3baf143d41dd455376',
      setupAnimation: 'a1d8332023fb69796552c4bb24b6e7e39203445740898735374c8348a03cc326',
      isAnimationPlaying: 'f141b61a0662614e922f982e34dab974ea4887c2fcec5fa0c64279490141bf39',
      updateBalloon: '83534184b260259d66543b87707ca28b0844ce62ecd491dc98ba0b63b95c8d55',
      setupBalloon: '480fac3e85315d55d399c44a33efba36d80b496cab5ca75d8d78edc31c89b124',
      isBalloonPlaying: '18f92a34954f00c632eed0daa9504bcd80ef2bdb0c800382d6f31fe6a9b269dd',
      updateOther: 'e9c96c8aa36e67085ceb32d432614f20382adae38c63f9a1b288f925fb01f3ae',
      updateMiniLabel: 'f0317bc8a0ca2dca96481bc76e9f6f4f6efb133f7be885476ad52dfda14d55b8',
      updateEventcon: '795314aa64628cd569691d745df181ce7c3fc9ba1c7d9f4938f7bcb06aa9e864',
      setupEventcon: '0dee6ab7a94ea15a477ee9e1dc4313db20154b9f0011d7da23d8433cce4e7d05',
      isEventconPlaying: '5bc49898e9bf5aabdf80dd059f41cd620e4466c85b2bc1aa318edb369a404dda',
      updateBobble: '58c9ab7d718d7b763e88cc3fc4d0f2cbba699a620dc5a61d7d7b64b9e7173210',
      updateInputIcon: 'd2418c5c6aaf6425445d5f14491a9c181eb6c0bce03aaa45afe378166f182a98',
      updateShadow: 'c508c2f16da54203795d4c97083fe8c31acdf03f234375a15014bdaf30463197'
    };
    var knownCharacter = {
      tileId: '481710e9a33ea748bc40ece465f580d4ff00077d83d624a69c031f811a746bf5',
      characterName: 'b58d9b0f6575bdb0705e0ed33b8036a03aa11901972b8eaa0264a6b8d778eeb6',
      characterIndex: '59542fc4ef3e8f9c26e2fd4f04fc80754eb47ceafd6a77c604618db069d4f915',
      isTransparent: '926a0ea244658321b4b6a3fa8620bb996286beb96ba4e757b8802db4da57100b',
      opacity: '4dcb2ae4b3a1553030ea983ffd0c89ce9183be4156164e7ceaedcb0c40cecc72',
      blendMode: '931aa49e6553e52473b52ca64955e1811ce9104fd24dd44c149f21dce817babf',
      bushDepth: '8a4fbfe05d34f416a67d41668d56217bd7155e42736f34e1edda5fb8e3ca92dc',
      animationId: '1bcaa1f38731d3e5f166ca3c1b95b98c282609c0dd951976ecfee38d6fc8fc19',
      balloonId: '6d829ba381f164a748190b055a171b0baa6966931f4b8649132a1ecea9ae7b72',
      endAnimation: '9065933cc8e16535dd5f782b69aab944d2360820514ac4d992aeb275b14a571b',
      endBalloon: '621e0e09cc96adeb02991c4eade244ac0ec0107efc0552692dd40db9b6508b9a',
      eventconId: 'ffb6392b6f0874eef19ee780e0f8f2e5bd5079b5a917ccc41c4384a7fd5b1dfa',
      endEventcon: '0f570b9b75280cfc4beb2bd46fe721bea6dbe30e1874b6b187b418618c015f5b',
      isSingleFrame: 'd82dd1a23f3ec21e623ae5faecdf50410c05b8fe1262cf02e311ba10b0ff51e2',
      isEmfCharacter: '5454731bc7408427dffbdd1209ec84eaa437a3de8b7bc4d4cada019bbdf827d1',
      pattern: 'c1ec40ce7ccbced73dea538719d108ac4a8024ae85029b420a5f603a6f7f1256',
      slipperyPose: '1747a861709d9b5ac1a627b2dca60834ce91da073d54354994b52c02d45b5da9',
      onSlipperyFloor: 'e84b925d6533dc53a8ff7ccc62781f5228e94b6bc804144342b2b26eaa8d4c20',
      direction: 'ff6d019794c6df7de9b2ac7d43dc5cfa37bbcbb9c61d8ff3cb4d5ec8e5364761',
      screenX: '8517fd4aedfb5e85ba70b6448fe8d5fab8da1a0d66f040b191300a407a7571e7',
      screenY: '2bae45de2b216adad1efd63923fd9f4405da46de38c250b6233733386341eca5',
      screenZ: '6b3083948ad6c18eb1a85e36898a89a87937c17bed1028bf0f1a40625739868b',
      spriteOffsetX: 'e41b7e543c5a301dbdff29a51cb3253c8eaafc3281bb8b29f858f11ea340e22b',
      spriteOffsetY: '05b17a4bd276ff1acd9556fa9f5c567b15cf82c38557f13be38a5bb657dee412',
      scrolledX: '5e869b56b7d81491a8ec102d02a6c180f426188e3ed5443f12a5f653403a5753',
      scrolledY: 'b06eeecf1d97d3ce88be0da79cb2fb3511f25d3eddfe48cf29e8e50e593f9aa9',
      shiftY: 'f567fa2a0f50532f855cf925ba7476640529748df18395f6331dc36ea9dba125',
      isObjectCharacter: 'd5d22514ab33dcda260c84235d34e47384e2458766a1e6418f07e3e69376a5b8',
      jumpHeight: 'e74c2dd6d43983d1f83290a2064547101c650eb6a703c0ea66ac76e8e1a6a71a'
    };
    var knownMap = { adjustX: '5aca7df65f6c9d3b02d557874ae15f473de2b38f40cc604c3bc4ddaa3c68ae4e',
      adjustY: '715c6241c81a2f8e085d0846d272f55ca916aa7c976e7901722668906ee6c855',
      isLoopHorizontal: '7409de3936eeb8f67bfc66ed1424fcb7a6daa3b29479beeb6c762b9ec0c8d965',
      isLoopVertical: 'b24925db4326d5453bb1d6cc5200cc8273a4d82ae2e488b49c587d8f04430153',
      tilesetId: 'aa452ce1bffa298841e1a480fb08de4916fa4ed2685ad6aa0bd1c3426f3cfbb8'
    };
    // Other PMJS adapters replace some of these with equivalents; only later changes matter.
    var watched = [[sprite, knownSprite, 'Sprite_Character', ['update', 'updateHalfBodySprites', 'setupMiniLabel', 'updateMiniLabelZoom', 'setFrame',
      'synchronizeHorrorFiltersWithSource', 'updateHorrorEffects', 'updateHorrorNoise', 'updateHorrorGlitch', 'updateHorrorTV']],
    [character, knownCharacter, 'Game_Event', []], [map, knownMap, 'Game_Map', ['displayX', 'displayY', 'tileWidth', 'tileHeight',
      'isSlippery', 'regionId']]];
    for (var group of watched) {
      for (var name of Object.keys(group[1])) {
        var mismatch = PMJS.methods.sourceMismatch(group[2] + '.' + name, group[0][name], group[1][name]);
        if (mismatch) { PMJS.optimizations.refuse(id, 'unrecognized character sprite update', mismatch); return; }
      }
    }

    var stats = { placed: 0, ordinary: 0 };
    var original = sprite.update;
    var active = false, revision = 0, methods = null;
    var tileset, tileWidth, tileHeight, displayX, displayY, direct, slippery;
    function unchanged() {
      if (!methods) {
        methods = [];
        watched.forEach(function(group) {
          Object.keys(group[1]).concat(group[3]).forEach(function(name) { methods.push([group[0], name, group[0][name]]); });
        });
        methods.push([Sprite_Base.prototype, 'update', Sprite_Base.prototype.update],
          [Sprite.prototype, 'update', Sprite.prototype.update]);
      }
      for (var index = 0; index < methods.length; index++) {
        if (methods[index][0][methods[index][1]] !== methods[index][2]) return false;
      }
      return !(identity.mods && !identity.mods.valid);
    }
    function filtered(target) {
      var filters = target._horrorFilters;
      return !!filters && !!(filters.noiseFilter || filters.glitchFilter || filters.tvFilter);
    }
    // Nothing on either side that an update would create, advance or remove.
    function plain(target, source) {
      var label = target._miniLabel;
      return target.children.length === 0 && target._animationSprites.length === 0 && !target._balloonSprite &&
        !target._eventconSprite && !target._inputIconSprite && !target._shadowSprite && !target._upperBody &&
        // Without a label, a started delay means that one is about to be created.
        (label ? label._text === '' && !label.parent : target._labelDelay === undefined) &&
        !(source._animationId > 0) && !(source._balloonId > 0) && !source._animationPlaying && !source._balloonPlaying &&
        !(source._eventIndex > 0) && !source._eventconPlaying && !source._bobble && !source._inputIcon && !source._shadow &&
        source._bushDepth === 0 && target._bushDepth === 0 && !filtered(target) && !filtered(source);
    }
    // Only a slippery floor changes the pattern of a standing character.
    function pattern(source) { return slippery && !source._stepAnime ? source.pattern() : source._pattern; }
    function remember(target, source) {
      var bitmap = target._bitmap, state = target._pmjsSettled;
      if (!bitmap || !bitmap.isReady() || Object.getPrototypeOf(target) !== sprite || Object.getPrototypeOf(source) !== character ||
          source._isEmfCharacter || !plain(target, source)) {
        if (state) state.character = null;
        return;
      }
      if (!state) state = target._pmjsSettled = {};
      var frame = target._frame;
      state.character = source; state.revision = revision; state.tileset = tileset;
      state.bitmap = bitmap; state.width = bitmap.width; state.height = bitmap.height;
      state.tileId = source._tileId; state.name = source._characterName; state.index = source._characterIndex;
      state.pattern = pattern(source); state.direction = source._direction; state.single = source._singleFrame;
      state.frameX = source._customFrameX; state.frameY = source._customFrameY;
      state.frameWidth = source._customFrameWidth; state.frameHeight = source._customFrameHeight;
      state.x = frame.x; state.y = frame.y; state.w = frame.width; state.h = frame.height;
      state.hiding = target._hiding; state.transparent = source._transparent; state.visible = target.visible;
      state.opacity = source._opacity; state.alpha = target.alpha;
      state.blend = source._blendMode; state.priority = source._priorityType; state.z = target.z;
    }
    function settled(target, source, state) {
      var bitmap = state.bitmap, frame = target._frame;
      return state.character === source && state.revision === revision && state.tileset === tileset &&
        state.tileId === source._tileId && state.name === source._characterName && state.index === source._characterIndex &&
        state.direction === source._direction && state.single === source._singleFrame && state.pattern === pattern(source) &&
        state.frameX === source._customFrameX && state.frameY === source._customFrameY &&
        state.frameWidth === source._customFrameWidth && state.frameHeight === source._customFrameHeight &&
        state.transparent === source._transparent && state.opacity === source._opacity && state.blend === source._blendMode &&
        state.priority === source._priorityType && !source._isEmfCharacter &&
        target._bitmap === bitmap && bitmap.width === state.width && bitmap.height === state.height &&
        frame.x === state.x && frame.y === state.y && frame.width === state.w && frame.height === state.h &&
        target._hiding === state.hiding && target.visible === state.visible && target.alpha === state.alpha &&
        target.blendMode === state.blend && target.z === state.z && target.anchor.y === 1 && plain(target, source);
    }
    sprite.update = function() {
      var state = this._pmjsSettled, source = this._character;
      if (active && state && settled(this, source, state)) {
        stats.placed++;
        var offsetX = source._spriteOffsetX, offsetY = source._spriteOffsetY;
        if (direct && source._jumpCount === 0 && offsetX !== undefined && offsetY !== undefined) {
          this.x = Math.round(Math.ceil((source._realX - displayX) * tileWidth + tileWidth / 2) + offsetX);
          this.y = Math.round(Math.ceil((source._realY - displayY) * tileHeight + tileHeight -
            (source._isObjectCharacter ? 0 : 6)) + offsetY);
        } else {
          this.x = source.screenX();
          this.y = source.screenY();
        }
        return;
      }
      stats.ordinary++;
      // omori.offscreen-characters leaves the appearance of a sprite alone while it was more than
      // 96 pixels outside the screen. Only an update that starts nearer has certainly refreshed it.
      var near = this.x >= -96 && this.x <= Graphics.width + 96 && this.y >= -96 && this.y <= Graphics.height + 96;
      var result = original.apply(this, arguments);
      if (active && near && this._character) remember(this, this._character);
      else if (state) state.character = null;
      return result;
    };

    var updateMap = Spriteset_Map.prototype.update;
    Spriteset_Map.prototype.update = function() {
      var previous = active, target = globalThis.$gameMap;
      active = !!target && unchanged();
      if (active) {
        tileset = target.tilesetId();
        tileWidth = target.tileWidth(); tileHeight = target.tileHeight();
        displayX = target.displayX(); displayY = target.displayY();
        slippery = !(PMJS.omoriSettledEvents && !PMJS.omoriSettledEvents.mayBeSlippery(target));
        direct = !target.isLoopHorizontal() && !target.isLoopVertical();
      }
      try { return updateMap.apply(this, arguments); }
      finally { active = previous; }
    };
    // A new page, event or label text may bring a label that no other field shows.
    [[character, 'setupPage'], [sprite, 'refreshMiniLabel'], [sprite, 'setCharacter']].forEach(function(entry) {
      var method = entry[0][entry[1]];
      if (typeof method !== 'function') return;
      entry[0][entry[1]] = function() { revision++; return method.apply(this, arguments); };
    });
    PMJS.omoriSettledCharacterSprites = { diagnostics: function() { return Object.assign({}, stats); } };
  });
})();
