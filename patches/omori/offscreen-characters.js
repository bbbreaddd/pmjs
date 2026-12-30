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
    let skipped = 0;
    PMJS.omoriOffscreenCharacters = {diagnostics() { return {skipped}; }};

    function active(filters) {
      return filters && (filters.noiseFilter || filters.glitchFilter || filters.tvFilter);
    }

    // Keep OMORI's outer update and the event simulation live. The ordinary
    // path refreshes the frame and appearance before the sprite comes back.
    base.Sprite_Character_update = function() {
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
          labels.Sprite_Character_update !== labelUpdate) return update.call(this);

      const frame = this._frame;
      if (!(frame.width > 0 && frame.height > 0)) return update.call(this);
      const x = c.screenX(), y = c.screenY();
      const mx = Math.max(96, Math.abs(frame.width * this.scale.x));
      const my = Math.max(96, Math.abs(frame.height * this.scale.y));
      if (!(x < -mx || x > width + mx || y < -my || y > height + my)) return update.call(this);

      this.x = x;
      this.y = y;
      this.z = c.screenZ();
      skipped++;
    };
  });
})();
