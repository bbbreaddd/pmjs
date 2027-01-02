'use strict';

(function() {
  const id = 'omori.offscreen-characters';
  PMJS.optimizations.register({id, owner: 'pmjs-omori', fallback: 'ordinary character sprite updates'});
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    let graph;
    try { graph = PMJS.omori.sourceIdentity(); } catch (_) { return; }
    if (!graph.reviewed || graph.mods && !graph.mods.valid) return;

    const base = globalThis._TDS_?.OmoriBASE;
    const icons = globalThis.Liquid?.Eventcons, labels = globalThis.Yanfly?.EML;
    const update = base?.Sprite_Character_update;
    const matches = PMJS.methods.matchesSource;
    if (!matches(update, '5bebc9d6a4ccde89a51b6ee701a617e5ea660d35eac86f554913226bd7abafef') ||
        !matches(icons?.Sprite_Character_update, '2e8ea74d504f805f8f13702d8e268f95b4c9fc6f0ca25645830bfe475165f03d') ||
        !matches(labels?.Sprite_Character_update, '6bffe01ec98ab0ec3a3033cda99e348aaca341a2e26584cd4689a4d2a2615251')) return;

    const iconUpdate = icons.Sprite_Character_update, labelUpdate = labels.Sprite_Character_update;
    let skipped = 0, scanning = null, owner = null, readDistant, fused = false;
    const distant = [], screenPoint = {x: 0, y: 0};
    PMJS.omoriOffscreenCharacters = {
      diagnostics() { return {skipped, fused: !!fused}; },
      watchTilemap() {
        if (readDistant) return readDistant;
        const update = Tilemap.prototype.update;
        Tilemap.prototype.update = function() {
          const previous = scanning;
          if (this === SceneManager._scene?._spriteset?._tilemap) {
            distant.length = 0;
            owner = scanning = this;
          }
          try { return update.apply(this, arguments); }
          finally { scanning = previous; }
        };
        readDistant = map => {
          if (map && owner === map) return distant;
          owner = null;
          distant.length = 0;
          return null;
        };
        return readDistant;
      }
    };

    function active(filters) {
      return filters && (filters.noiseFilter || filters.glitchFilter || filters.tvFilter);
    }

    const prototype = Sprite_Character.prototype;
    const bobble = prototype.updateBobble, inputIcon = prototype.updateInputIcon, shadow = prototype.updateShadow;
    function updateDistant(outer) {
      const c = this._character, width = Graphics.width, height = Graphics.height;
      if (!c || c.constructor !== Game_Event || this.constructor !== Sprite_Character ||
          this.x >= -96 && this.x <= width + 96 && this.y >= -96 && this.y <= height + 96 ||
          this.children.length || this._animationSprites.length || c._animationId || c._animationPlaying ||
          this._balloonSprite || this._balloonDuration > 0 || c._balloonId || c._balloonPlaying ||
          this._eventconSprite || c._eventIndex > 0 || c._eventconPlaying || this._miniLabel || this._labelDelay >= 0 ||
          this._bushDepth || c._bushDepth || this._upperBody || this._lowerBody ||
          c.reflections?.length || $gameMap._reflection?.length ||
          this._filters?.length || active(this._horrorFilters) || active(c._horrorFilters) ||
          this._horrorFiltersSource && this._horrorFiltersSource !== c ||
          this._tileId || c._tileId || !this._characterName || c._characterName !== this._characterName ||
          c._characterIndex !== this._characterIndex || this._tilesetId !== $gameMap._tilesetId ||
          this._refreshFrame || !this.bitmap || c._bobble || c._shadow || c._inputIcon ||
          this._shadowSprite || this._inputIconSprite || c._customFrameWidth !== null || c._customFrameHeight !== null ||
          this.rotation || this.skew.x || this.skew.y || this.pivot.x || this.pivot.y ||
          this.anchor.x !== 0.5 || this.anchor.y !== 1 || $gameScreen._zoomScale !== 1 || $gameScreen._shake ||
          graph.mods && !graph.mods.valid || icons.Sprite_Character_update !== iconUpdate ||
          labels.Sprite_Character_update !== labelUpdate ||
          outer && (base.Sprite_Character_update !== update || this.updateBobble !== bobble ||
            this.updateInputIcon !== inputIcon || this.updateShadow !== shadow)) return false;

      const frame = this._frame;
      if (!(frame.width > 0 && frame.height > 0)) return false;
      const projected = PMJS.omoriCharacterProjection?.projectXY(c, screenPoint);
      const x = projected ? screenPoint.x : c.screenX();
      const y = projected ? screenPoint.y : c.screenY();
      const mx = Math.max(96, Math.abs(frame.width * this.scale.x));
      const my = Math.max(96, Math.abs(frame.height * this.scale.y));
      if (!(x < -mx || x > width + mx || y < -my || y > height + my)) return false;

      this.x = x;
      this.y = y;
      this.z = c.screenZ();
      if (scanning && this.parent === scanning && this.visible) distant.push(this);
      skipped++;
      return true;
    }

    // The ordinary update restores the appearance before a sprite comes back
    // into the screen margin. The event's simulation keeps running.
    fused = PMJS.omoriEmptyCharacterSprites?.specializeDistantUpdate(function(outer) {
      if (!matches(outer, 'c162ee865b162b5eb116ffcbc0874fe8dac67178ce5420f246952794430f8f64') ||
          !matches(bobble, '58c9ab7d718d7b763e88cc3fc4d0f2cbba699a620dc5a61d7d7b64b9e7173210') ||
          !matches(inputIcon, 'd2418c5c6aaf6425445d5f14491a9c181eb6c0bce03aaa45afe378166f182a98') ||
          !matches(shadow, 'c508c2f16da54203795d4c97083fe8c31acdf03f234375a15014bdaf30463197')) return null;
      return function(sprite) { return updateDistant.call(sprite, true); };
    });
    if (!fused) {
      base.Sprite_Character_update = function() {
        if (!updateDistant.call(this, false)) return update.call(this);
      };
    }
  });
})();
