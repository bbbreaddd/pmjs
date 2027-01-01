'use strict';

(function () {
  const id = 'omori.step-prop-batches';
  PMJS.optimizations.register({id, owner: 'pmjs-omori', fallback: 'ordinary character sprites'});
  PMJS.phases.on('beforeBoot', id, function () {
    if (!PMJS.optimizations.isEnabled(id)) return;
    let identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) { return; }
    if (!identity.reviewed || identity.mods && !identity.mods.valid ||
        !PIXI.tilemap?.RectTileLayer || typeof ensureNativeRectTileLayer !== 'function') return;

    const spritesets = new WeakMap(), layers = new WeakMap();
    const parked = new WeakMap(), stats = {batches: 0, sprites: 0, staticSprites: 0, aboveSprites: 0, frames: 0, fallbacks: 0};
    const spriteUpdate = Sprite_Character.prototype.update;
    const updateSpriteset = Spriteset_Map.prototype.update;
    const priorTileWindow = PMJS.pixi4.tileWindow;
    PMJS.pixi4.tileWindow = function (rect) {
      return layers.get(rect) || (priorTileWindow && priorTileWindow(rect));
    };

    function phase(entry, pattern) {
      return ((pattern - entry.pattern) * entry.direction + entry.period) % entry.period;
    }

    function frameX(entry, phaseIndex) {
      if (entry.period === 1) return entry.u;
      const pattern = (entry.pattern + entry.direction * phaseIndex + entry.period) % entry.period;
      return entry.u + (pattern < 3 ? pattern : 1) * entry.width;
    }

    function describe(sprite) {
      const event = sprite._character;
      if (sprite.constructor !== Sprite_Character || sprite.update !== spriteUpdate ||
          !(event instanceof Game_Event) || event.isEmfCharacter?.() ||
          (event._priorityType !== 0 && event._priorityType !== 2) ||
          sprite.z !== event._priorityType * 2 + 1 || event._moveType !== 0 || event._trigger > 2 ||
          event._moveRouteForcing || event._interpreter || event._starting || event.isMoving() ||
          event.isJumping() || event.onSlipperyFloor?.() || event._chasePlayer || event._fleePlayer ||
          event._returnPhase || event._chaseRange || event._fleeRange ||
          !Number.isInteger(event._realX) || !Number.isInteger(event._realY) || event.bushDepth() ||
          event.opacity() !== 255 || event.isTransparent() || event.tileId() || !event.characterName() ||
          event.balloonId() || event.animationId() || event._balloonPlaying || event._animationPlaying ||
          event._inputIcon || event._shadow || event._bobble || event._eventIndex > 0 ||
          event._customFrameAnimation || event._customFrameX != null || event._customFrameY != null ||
          event._customFrameWidth != null || event._customFrameHeight != null ||
          sprite._balloonSprite || sprite._animationSprites?.length ||
          sprite._miniLabel && (sprite._miniLabel.parent || sprite._miniLabel._text) ||
          sprite._eventconSprite || sprite._inputIconSprite || sprite._shadowSprite ||
          sprite._colorTone?.some(Boolean) || sprite._blendColor?.some(Boolean) ||
          event._horrorFilters && Object.values(event._horrorFilters).some(Boolean) ||
          !sprite.visible || !sprite.renderable || sprite.alpha !== 1 || sprite.blendMode ||
          sprite.tint !== 0xffffff || sprite.mask || sprite.shader || sprite._filters?.length ||
          sprite.children.length || !sprite.bitmap?.isReady() ||
          sprite.anchor.x !== 0.5 || sprite.anchor.y !== 1 ||
          sprite.scale.x !== 1 || sprite.scale.y !== 1 || sprite.rotation ||
          sprite.texture.baseTexture.scaleMode !== PIXI.tilemap.TileRenderer.SCALE_MODE) return null;

      const stepping = event.hasStepAnime(), behavior = event._stepAnimationBehavior;
      if (stepping ? !['LEFT TO RIGHT', 'RIGHT TO LEFT', 'LOOP'].includes(behavior) :
          !event.isOriginalPattern()) return null;
      const period = !stepping ? 1 : behavior === 'LOOP' ? 4 : 3;
      const wait = stepping ? event.animationWait() : 0;
      const frame = sprite.texture._frame;
      if (stepping && (!Number.isInteger(wait) || wait < 1 || !Number.isInteger(event._animationCount) ||
          event._animationCount < 0 || event._animationCount >= wait ||
          !Number.isInteger(event._pattern) || event._pattern < 0 || event._pattern >= period) ||
          !frame.width || !frame.height || frame.width !== sprite.patternWidth() ||
          frame.height !== sprite.patternHeight() || sprite.x !== event.screenX() ||
          sprite.y !== event.screenY() || !Number.isInteger(event.spriteOffsetX?.() ?? 0) ||
          !Number.isInteger(event.spriteOffsetY?.() ?? 0)) return null;

      // Offscreen sprites can still hold an earlier pattern or facing.
      const column = sprite.characterBlockX() + (stepping ? 0 : sprite.characterPatternX());
      const row = sprite.characterBlockY() + sprite.characterPatternY();
      return {sprite, event, period, wait, direction: behavior === 'RIGHT TO LEFT' ? -1 : 1,
        pattern: event._pattern, counter: stepping ? event._animationCount : 0, behavior,
        x: sprite.x, y: sprite.y, realX: event._realX, realY: event._realY,
        offsetX: event._spriteOffsetX, offsetY: event._spriteOffsetY,
        page: event._pageIndex, facing: event._direction, index: event._characterIndex,
        priority: event._priorityType, z: sprite.z,
        texture: sprite.texture, name: event.characterName(), width: frame.width, height: frame.height,
        u: column * frame.width, v: row * frame.height};
    }

    function compileRun(state, entries) {
      const first = entries[0], last = entries.at(-1), container = new PIXI.Container();
      container.z = first.sprite.z;
      container.priority = first.sprite.priority;
      container.spriteId = first.sprite.spriteId;
      container.y = first.y;
      const tail = {z: last.sprite.z, priority: last.sprite.priority, spriteId: last.sprite.spriteId, y: last.y};
      const run = {state, entries, container, tail, layers: [], current: null, first};
      state.runs.push(run);
      (state.runsByDepth[container.z] ||= []).push(run);
      const textures = Array.from(new Set(entries.map(entry => entry.texture.baseTexture)));
      const spriteTextures = textures.map(base => entries.find(entry => entry.texture.baseTexture === base).texture);
      for (let index = 0; index < first.period; index++) {
        const rect = new PIXI.tilemap.RectTileLayer(0, spriteTextures);
        run.layers.push(rect);
        for (const entry of entries) {
          rect.addRect(textures.indexOf(entry.texture.baseTexture),
            frameX(entry, index), entry.v,
            entry.x - entry.width / 2, entry.y - first.y - entry.height, entry.width, entry.height);
        }
        const handle = ensureNativeRectTileLayer(rect);
        if (!handle) return false;
        layers.set(rect, {handle});
      }
      return true;
    }

    function restoreRun(run, refreshSprites, fallback) {
      if (!run || run.restoring) return;
      run.restoring = true;
      const {state} = run;
      state.runs.splice(state.runs.indexOf(run), 1);
      const depth = state.runsByDepth[run.container.z];
      depth.splice(depth.indexOf(run), 1);
      if (!depth.length) delete state.runsByDepth[run.container.z];
      if (!state.runs.length) state.active = false;
      const parent = run.container.parent;
      let index = parent ? parent.children.indexOf(run.container) : 0;
      if (parent) parent.removeChild(run.container);
      for (const entry of run.entries) {
        parked.delete(entry.event);
        parked.delete(entry.sprite);
        if (parent && !entry.sprite.parent && !entry.sprite._destroyed) {
          parent.addChildAt(entry.sprite, index++);
          if (refreshSprites) entry.sprite.update();
        }
      }
      for (const rect of run.layers) {
        layers.delete(rect);
        pmjsReleaseNativeGeometry(rect, 'tile');
        rect.destroy();
      }
      run.container.destroy();
      if (fallback) {
        stats.fallbacks++;
        stats.lastFallback = {mapId: state.mapId, reason: fallback};
      }
    }

    function dispose(state, fallback) {
      if (!state || !state.active) return;
      while (state.runs.length) restoreRun(state.runs.at(-1), false, fallback);
    }

    function reconcile(state) {
      const lead = state.runs[0].first;
      const dx = lead.event.screenX() - lead.x, dy = lead.event.screenY() - lead.y;
      for (let index = 0; index < state.runs.length;) {
        const run = state.runs[index];
        const first = run.first, stepping = first.period > 1;
        const current = stepping ? phase(first, first.event._pattern) : 0;
        const counter = first.event._animationCount;
        let changed = null;
        for (const entry of run.entries) {
          const event = entry.event;
          if (event._stepAnime !== stepping || (stepping ?
              event._animationCount !== counter || event._pattern < 0 || event._pattern >= entry.period ||
              phase(entry, event._pattern) !== current : event._pattern !== entry.pattern) ||
              event._pageIndex !== entry.page || event._priorityType !== entry.priority ||
              event._direction !== entry.facing || event._characterName !== entry.name ||
              event._characterIndex !== entry.index || event._realX !== entry.realX ||
              event._realY !== entry.realY || event._stepAnimationBehavior !== entry.behavior ||
              event._spriteOffsetX !== entry.offsetX || event._spriteOffsetY !== entry.offsetY ||
              entry.sprite.z !== entry.z || entry.sprite.parent || !entry.sprite.visible || !entry.sprite.renderable) {
            changed = event;
            break;
          }
        }
        if (changed) {
          restoreRun(run, true, 'prop changed: ' + changed._eventId);
          continue;
        }
        const rect = run.layers[current];
        if (run.current !== rect) {
          if (run.current) run.container.removeChild(run.current);
          run.container.addChild(rect);
          run.current = rect;
        }
        run.container.position.set(dx, first.y + dy);
        run.tail.y = run.entries.at(-1).y + dy;
        index++;
      }
      const compare = state.tilemap._compareChildOrder;
      let recheck;
      do {
        recheck = false;
        checkOrder:
        for (const child of state.tilemap.children) {
          const depth = state.runsByDepth[child.z];
          if (!depth) continue;
          for (const run of depth) {
            if (child === run.container) continue;
            if (compare.call(state.tilemap, run.container, child) <= 0 &&
                compare.call(state.tilemap, child, run.tail) < 0) {
              restoreRun(run, true, 'draw order changed: ' +
                (child._character?._eventId ?? child.spriteId));
              // Restored sprites can now intersect the ordering interval of another run.
              recheck = true;
              break checkOrder;
            }
          }
        }
      } while (recheck && state.active);
      stats.frames++;
    }

    function admit(spriteset, previousDelay) {
      const map = $gameMap, tilemap = spriteset._tilemap;
      if (!tilemap || map.isLoopHorizontal() || map.isLoopVertical() || !map.tiledData ||
          spriteUpdate !== Sprite_Character.prototype.update) return;
      const state = {map, mapId: map._mapId, tilemap, runs: [], runsByDepth: Object.create(null), active: true};
      spritesets.set(spriteset, state);
      tilemap._sortChildren();
      const available = new Set(spriteset._characterSprites);
      const runs = [];
      let run = [], labelDelay = 0;
      function endRun() {
        if (run.length > 1) runs.push(run);
        run = [];
      }
      for (const child of tilemap.children) {
        const entry = available.has(child) ? describe(child) : null;
        if (!entry) { endRun(); continue; }
        if (child._labelDelay > 0) {
          labelDelay = Math.max(labelDelay, child._labelDelay);
          endRun();
          continue;
        }
        const first = run[0];
        if (first && (entry.wait !== first.wait || entry.counter !== first.counter ||
            entry.period !== first.period || entry.sprite.z !== first.sprite.z)) endRun();
        run.push(entry);
      }
      endRun();
      if (labelDelay && (previousDelay === undefined || labelDelay < previousDelay)) {
        state.active = false;
        state.waitTicks = labelDelay;
        state.labelDelay = labelDelay;
        return;
      }
      if (!runs.length) { state.active = false; return; }
      try {
        for (const entries of runs) if (!compileRun(state, entries)) {
          dispose(state);
          return;
        }
        for (const batch of state.runs) {
          tilemap.addChildAt(batch.container, tilemap.children.indexOf(batch.first.sprite));
          for (const entry of batch.entries) {
            tilemap.removeChild(entry.sprite);
            parked.set(entry.sprite, batch);
            parked.set(entry.event, batch);
            if (entry.period === 1) stats.staticSprites++;
            if (entry.sprite.z === 5) stats.aboveSprites++;
          }
          stats.sprites += batch.entries.length;
        }
        stats.batches += state.runs.length;
        reconcile(state);
      } catch (error) {
        dispose(state, 'batch construction failed');
        PMJS.optimizations.refuse(id, String(error.message || error));
      }
    }

    Spriteset_Map.prototype.update = function () {
      const state = spritesets.get(this);
      if (state?.active && (state.map !== $gameMap || state.tilemap !== this._tilemap ||
          Sprite_Character.prototype.update !== spriteUpdate)) dispose(state, 'spriteset changed');
      const result = updateSpriteset.apply(this, arguments);
      if (state?.active) reconcile(state);
      else if (!state && ImageManager.isReady()) admit(this);
      else if (state?.waitTicks > 0 && --state.waitTicks === 0) admit(this, state.labelDelay);
      return result;
    };
    function watch(owner, names) {
      for (const name of names) {
        const original = owner[name];
        if (typeof original !== 'function') continue;
        owner[name] = function () {
          restoreRun(parked.get(this), false, name);
          return original.apply(this, arguments);
        };
      }
    }
    watch(Game_Event.prototype, ['setupPage', 'setupSpriteOffsets', 'erase']);
    watch(Game_CharacterBase.prototype, ['setImage', 'setTileImage', 'setPosition', 'moveStraight',
      'moveDiagonally', 'jump', 'requestAnimation', 'requestBalloon', 'setDirection', 'setPattern',
      'setOpacity', 'setBlendMode', 'setTransparent', 'setPriorityType', 'setMoveSpeed', 'setStepAnime',
      'setBobble', 'startCustomFrameAnimation', 'setupInputIcon', 'setupShadow', 'setupEventcon',
      'createHorrorEffect', 'setHorrorEffectToValue', 'setCustomFrameXY', 'setCustomFrameWH', 'setCustomFrameXYWH']);
    watch(Game_Character.prototype, ['forceMoveRoute']);
    const hide = Sprite_Character.prototype.hide;
    Sprite_Character.prototype.hide = function () {
      const run = parked.get(this);
      if (run) {
        const index = run.layers.indexOf(run.current);
        if (index >= 0) {
          for (const entry of run.entries) {
            entry.sprite.x = entry.x + run.container.x;
            entry.sprite.y = entry.y + run.container.y - run.first.y;
            entry.sprite.setFrame(frameX(entry, index), entry.v, entry.width, entry.height);
          }
        }
        restoreRun(run, false, 'hide');
      }
      return hide.apply(this, arguments);
    };
    watch(Sprite_Character.prototype, ['setCharacter', 'addChild', 'addChildAt', 'refreshMiniLabel',
      'startAnimation', 'startBalloon', 'setColorTone', 'setBlendColor', 'createHorrorNoise', 'createHorrorGlitch', 'createHorrorTV', 'destroy']);
    const terminate = Scene_Map.prototype.terminate;
    Scene_Map.prototype.terminate = function () {
      dispose(spritesets.get(this._spriteset));
      return terminate.apply(this, arguments);
    };
    PMJS.omoriStepPropBatches = {diagnostics() { return {...stats}; }};
  });
})();
