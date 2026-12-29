'use strict';

(function () {
  const id = 'omori.weather-sprites';
  PMJS.optimizations.register({id, owner: 'pmjs-omori', fallback: 'ordinary weather update and encoding'});
  PMJS.phases.on('beforeBoot', id, function () {
    if (!PMJS.optimizations.isEnabled(id) || typeof Sprite_Weather !== 'function' ||
        typeof Weather !== 'function' || !PMJS.pixi4?.uniformSpriteLayers) return;
    let identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) { return; }
    if (!identity.reviewed || identity.mods && !identity.mods.valid) return;

    const layer = { spritePrototype: Sprite_Weather.prototype, frames: 0, sprites: 0, ticks: 0, prepared: 0 };
    PMJS.pixi4.uniformSpriteLayers.set(Weather.prototype, layer);
    PMJS.omoriWeather = {
      diagnostics() { return { frames: layer.frames, sprites: layer.sprites, ticks: layer.ticks, prepared: layer.prepared }; }
    };

    if (PMJS.pixi4.prepareFlooredSprites && typeof PIXI !== 'undefined' && PIXI.Container) {
      installTransforms();
    }
    function installTransforms() {
      const update = Weather.prototype.updateTransform;
      const drop = Sprite_Weather.prototype.updateTransform;
      if (update !== PIXI.Container.prototype.updateTransform ||
          globalThis.Yanfly?.Core?.Sprite_updateTransform !== update ||
          !PMJS.methods.matchesSource(drop,
            '866ba21d861bf698e1a5ef3d034a58f8453b55fe618be6596beb29cd6b473429',
            PMJS.plugins?.yanflySpriteTransform)) return;

      // Apply the reviewed leaf transform in one loop. Keep Pixi's transform
      // generations and the engine's integer world position visible to scripts.
      Weather.prototype.updateTransform = function() {
        const children = this.children;
        if (children.length < 5 || children[0] !== this._dimmerSprite || identity.mods && !identity.mods.valid ||
            Yanfly.Core.Sprite_updateTransform !== update) return update.call(this);
        this._boundsID++;
        const parent = this.transform;
        parent.updateTransform(this.parent.transform);
        this.worldAlpha = this.alpha * this.parent.worldAlpha;
        if (children[0].visible) children[0].updateTransform();
        if (!PMJS.pixi4.prepareFlooredSprites(this, 1, drop)) {
          for (let i = 1; i < children.length; i++) {
            if (children[i].visible) children[i].updateTransform();
          }
        }
      };
    }

    const weather = Weather.prototype;
    const drop = Sprite_Weather.prototype;
    const updateAll = weather._updateAllSprites;
    const updateOne = weather._updateSprite;
    const rain = weather._updateRainSprite;
    const storm = weather._updateStormSprite;
    const update = drop.update;
    const velocity = drop.getVelocity;
    const matches = PMJS.methods.matchesSource;
    if (typeof Aries === 'undefined' ||
        !matches(updateAll, '63d181991d003a7c2947a7837e4985a70b444b4c7984f09ad2d10e9a053a9957') ||
        !matches(updateOne, '5e5e1f4001f88fc49cb36f9681db6f55add919d0d5b6473e381e4b5e6b49f5c4') ||
        !matches(rain, 'ceaf7cda5986267302ce38a3e6e7fa6a0122dff6675f207cfb8fdb51b37e3b06') ||
        !matches(storm, '3b48f3bac4ee072d5e256a620df0459d319c7454ada9574e3be077e71b2b8aff') ||
        !matches(update, 'e683c06de66ab5fb52e874941cadea377c254620021f076ace72674564681efb') ||
        !matches(velocity, '10c908196619c8547b965810909e500f59e46deece5b6400884e4ddb23b08a45')) return;

    const { min, max, sin, cos, PI } = Math;
    const radians = PI / 180;
    const getPrototypeOf = Object.getPrototypeOf;
    weather._updateAllSprites = function () {
      const isRain = this.type === 'rain';
      if (identity.mods && !identity.mods.valid || (!isRain && this.type !== 'storm') || this._updateSprite !== updateOne ||
          this._updateStormSprite !== storm || this._updateRainSprite !== rain ||
          drop.update !== update || drop.getVelocity !== velocity) return updateAll.call(this);

      // Keep the plugin's one-drop ramp and its respawn order, including on type changes.
      const count = this._getMaxSpriteCount();
      const sprites = this._sprites;
      if (sprites.length < count) this._addSprite();
      if (sprites.length > count) this._removeSprite();
      const bitmap = isRain ? this._rainBitmap : this._stormBitmap;
      const speed = isRain ? Aries.P003_WCT.RainSpeed : Aries.P003_WCT.StormSpeed;
      const origin = this.origin;
      for (let i = 0, n = sprites.length; i < n; i++) {
        const s = sprites[i];
        if (getPrototypeOf(s) !== drop || s.update !== update || s.getVelocity !== velocity ||
            (s._type !== 'rain' && s._type !== 'storm')) {
          this._updateSprite(s);
        } else {
          if (s.setUpDone === true) {
            if (s._lifetime > 0) {
              s.alpha = min(255, max(0, min(s.alpha * 255 + 72, s._alpha))) / 255;
              s.scale.x = s._size;
              s.scale.y = s._size;
              s._lifetime -= 1;
              s._randomSeed -= 1;
            } else {
              s.alpha = min(255, max(0, s.alpha * 255 - 48)) / 255;
            }
          }
          if (s._bitmap !== bitmap) s.bitmap = bitmap;
          const angle = s._anglev * radians;
          s.rotation = angle;
          s.ax += -speed * sin(angle);
          s.ay += speed * cos(angle);
          if (s._lifetime <= 0 && s.alpha * 255 <= 6) this._rebornSprite(s);
        }
        s.x = s.ax - origin.x;
        s.y = s.ay - origin.y;
      }
      layer.ticks++;
    };
  });
})();
