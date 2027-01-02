'use strict';

(function() {
  const stride = 16, capacity = 1024;
  const x = 0, y = 1, opacity = 2, scaleX = 3, scaleY = 4, drawCosine = 5, drawSine = 6;
  const lifetime = 7, seed = 8, rotation = 9, speedX = 10, speedY = 11;
  const angle = 12, cosine = 13, sine = 14, heading = 15;

  PMJS.omori.createWeatherParticles = function(layer, weather, drop, identity) {
    const pixi = PMJS.pixi4;
    if (!pixi.uniformSpriteScreen || !pixi.prepareOwnedUniformSprites || typeof Proxy !== 'function') return null;
    const initialize = weather.initialize;
    if (!PMJS.methods.matchesSource(initialize, '140aad550e476a301fce2738323ddc5bbefc4c57b16c727e070f3a294537f207')) return null;
    const writers = [
      [weather, '_addSprite', 'd17ccac96f7e8562ecbc8a5a0ca4d1e410f50c3e9f754ee5de0b3feeb32e197e'],
      [weather, '_removeSprite', '9e7dab5050626359d0771ac51a96132a773ff3758e8d676926a97e20c59dfd34'],
      [weather, '_rebornSprite', '1622343ca6492e4a9fadce36312b0bfc5994ba7bb8679707b812784167ed04dd'],
      [weather, '_getMaxSpriteCount', '265c962bfdc593956d772d72ed269912aa4de4375653ce173efa455b82cf2d1c'],
      [drop, 'setUp', 'b16ece13971bad995403ecf7f7a7b7fa9b0ace911d9e769f0ccbffe8832624bf']
    ];
    for (const writer of writers) {
      const method = writer[0][writer[1]];
      if (!PMJS.methods.matchesSource(method, writer[2])) return null;
      writer[2] = method;
    }
    const [add, remove, reborn, maxCount, setup] = writers.map(writer => writer[2]);
    const update = drop.update, transform = drop.updateTransform, velocity = drop.getVelocity;
    const SpriteWeather = globalThis.Sprite_Weather;
    const particleInitialize = drop.initialize, spriteInitialize = globalThis.Sprite?.prototype.initialize;
    const addChild = weather.addChild, removeChild = weather.removeChild, childrenChanged = weather.onChildrenChange;
    const { cos, floor, min, max, sin, PI } = Math, radians = PI / 180;
    const pools = new WeakMap(), states = new WeakMap(), directions = new Map();
    const {indexOf, pop} = Array.prototype;

    function expose(owner, pool) {
      pool.exposed = true;
      const state = states.get(owner);
      if (state) release(owner, state);
      else if (owner._pmjsOwnedUniformBatch === pool.view) owner._pmjsOwnedUniformBatch = null;
    }

    function watchList(owner, pool, list, start) {
      const readsParticle = key => typeof key === 'string' && key !== 'length' &&
        Number.isInteger(+key) && +key >= start && String(+key) === key;
      const privateIndexOf = indexOf.bind(list), privatePop = pop.bind(list);
      return new Proxy(list, {
        get(target, key, receiver) {
          if (readsParticle(key)) expose(owner, pool);
          const value = Reflect.get(target, key, receiver);
          // Stock removal looks up the child by identity and pops the model list.
          if (pool.removing && key === 'indexOf' && start === 1 && value === indexOf) return privateIndexOf;
          if (pool.removing && key === 'pop' && start === 0 && value === pop) return privatePop;
          return value;
        },
        getOwnPropertyDescriptor(target, key) {
          if (readsParticle(key)) expose(owner, pool);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        set(target, key, value, receiver) {
          if (pool.writing) return Reflect.set(target, key, value);
          expose(owner, pool);
          return Reflect.set(target, key, value, receiver);
        },
        deleteProperty(target, key) {
          if (!pool.writing) expose(owner, pool);
          return Reflect.deleteProperty(target, key);
        },
        defineProperty(target, key, descriptor) {
          expose(owner, pool);
          return Reflect.defineProperty(target, key, descriptor);
        },
        setPrototypeOf(target, prototype) {
          expose(owner, pool);
          return Reflect.setPrototypeOf(target, prototype);
        }
      });
    }

    weather.initialize = function() {
      initialize.apply(this, arguments);
      const children = this.children, sprites = this._sprites;
      if (Object.getPrototypeOf(this) !== weather || !Array.isArray(sprites) || sprites.length ||
          !Array.isArray(children) || children.length !== 1 || children[0] !== this._dimmerSprite) return;
      const pool = {children, sprites, exposed: false, writing: false, removing: false};
      this.children = pool.publicChildren = watchList(this, pool, children, 1);
      this._sprites = pool.publicSprites = watchList(this, pool, sprites, 0);
      pool.view = {children: pool.publicChildren, ownedChildren: children};
      this._pmjsOwnedUniformBatch = pool.view;
      pools.set(this, pool);
    };

    function setDirection(values, at, degrees, speed) {
      const turn = degrees * radians;
      let direction = !Object.is(turn, -0) && directions.get(turn);
      if (!direction) {
        direction = { sin: sin(turn), cos: cos(turn) };
        if (!Object.is(turn, -0) && directions.size < 512) directions.set(turn, direction);
      }
      values[at + speedX] = -speed * direction.sin;
      values[at + speedY] = speed * direction.cos;
      values[at + angle] = turn;
      values[at + cosine] = direction.cos;
      values[at + sine] = direction.sin;
      values[at + heading] = degrees;
    }

    function readParticle(state, index, speed) {
      const s = state.sprites[index], at = index * stride, a = state.values;
      a[at + x] = s.ax; a[at + y] = s.ay; a[at + opacity] = s.alpha;
      a[at + lifetime] = s._lifetime; a[at + seed] = s._randomSeed;
      a[at + rotation] = s.rotation; a[at + scaleX] = s.scale.x; a[at + scaleY] = s.scale.y;
      state.sizes[index] = s._size; state.alphas[index] = s._alpha;
      state.maxScale = max(state.maxScale, Math.abs(s.scale.x), Math.abs(s.scale.y), Math.abs(s._size));
      setDirection(a, at, s._anglev, speed);
    }

    function applyParticle(state, index) {
      const s = state.sprites[index], at = index * stride, a = state.values;
      s.ax = a[at + x]; s.ay = a[at + y]; s.alpha = a[at + opacity];
      s._lifetime = a[at + lifetime]; s._randomSeed = a[at + seed];
      s.rotation = a[at + rotation]; s.scale.x = a[at + scaleX]; s.scale.y = a[at + scaleY];
      s.x = s.ax - state.originX; s.y = s.ay - state.originY;
      if (s._bitmap !== state.bitmap) s.bitmap = state.bitmap;
    }

    function materialize(state) {
      if (!state.dirty) return;
      for (let index = 0, count = min(state.count, state.sprites.length); index < count; index++)
        applyParticle(state, index);
      state.dirty = false;
    }

    function release(owner, state) {
      states.delete(owner);
      const updatingScreen = state.batch.pass !== 0;
      state.batch.pass = 0;
      const pool = pools.get(owner);
      if (owner._pmjsOwnedUniformBatch === state.batch)
        owner._pmjsOwnedUniformBatch = pool.exposed ? null : pool.view;
      materialize(state);
      if (updatingScreen && owner.parent) {
        for (const s of state.sprites) if (s.visible) s.updateTransform();
      }
    }

    function ordinary(s) {
      const tone = s._colorTone;
      return Object.getPrototypeOf(s) === drop && s.update === update && s.updateTransform === transform &&
        s.getVelocity === velocity && s.setUp === setup && s.setUpDone === true &&
        (s._type === 'rain' || s._type === 'storm') && s.visible && s.renderable &&
        !s.children.length && !s._mask && !s._filters && !s._cacheAsBitmap && !s.shader &&
        s.scale.x === s.scale.y && !s.anchor.x && !s.anchor.y && !s.pivot.x && !s.pivot.y &&
        !s.skew.x && !s.skew.y && !s.blendMode && s.tint === 0xffffff &&
        !(s._blendColor?.[3] > 0) && !(tone && (tone[0] || tone[1] || tone[2] || tone[3]));
    }

    function setSpawn(type, life, size, degrees, alpha) {
      this.type = type;
      this.lifetime = life + Math.randomInt(life * 0.25);
      this.size = size;
      this.degrees = degrees;
      this.alpha = alpha;
      this.seed = Math.randomInt(16777216);
    }

    function claim(owner, pool) {
      const sprites = pool.sprites;
      if (sprites.length >= capacity || !sprites.every(ordinary)) return null;
      const state = { sprites, count: 0, dirty: false, maxScale: 1,
        values: new Float64Array(capacity * stride),
        sizes: new Float64Array(capacity), alphas: new Float64Array(capacity),
        spawn: { ax: 0, ay: 0, blendMode: 0, type: '', lifetime: 0, size: 0,
          degrees: 0, alpha: 0, seed: 0, setUp: setSpawn },
        batch: { firstChild: 1, children: pool.publicChildren, ownedChildren: pool.children,
          data: new Float32Array(capacity * 9), colors: new Uint32Array(capacity),
          pass: 0, afterDraw: function(count) {
            layer.frames++; layer.sprites += count; layer.prepared++; layer.packedFrames++;
          },
          restore: function() {
            materialize(state);
            for (const s of state.sprites) if (s.visible) s.updateTransform();
          }
        }
      };
      states.set(owner, state);
      owner._pmjsOwnedUniformBatch = state.batch;
      return state;
    }

    function resize(owner, pool, count, state) {
      const sprites = pool.sprites;
      if (sprites.length === count) return;
      pool.writing = true;
      try {
        if (sprites.length < count) owner._addSprite();
        if (sprites.length > count) {
          const last = sprites.length - 1;
          if (state?.dirty && last < state.count) applyParticle(state, last);
          pool.removing = true;
          owner._removeSprite();
        }
      } finally {
        pool.writing = pool.removing = false;
      }
    }

    function ownsPoolChanges(owner) {
      return owner.addChild === addChild && owner.removeChild === removeChild &&
        owner.onChildrenChange === childrenChanged && globalThis.Sprite_Weather === SpriteWeather &&
        drop.initialize === particleInitialize && globalThis.Sprite?.prototype.initialize === spriteInitialize;
    }

    function advance(owner) {
      let state = states.get(owner);
      const pool = pools.get(owner);
      const rain = owner.type === 'rain';
      const active = !identity.mods || identity.mods.valid;
      if (!active || !rain && owner.type !== 'storm' || Object.getPrototypeOf(owner) !== weather ||
          SceneManager._scene?._spriteset?._weather !== owner ||
          owner._addSprite !== add ||
          owner._removeSprite !== remove || owner._rebornSprite !== reborn ||
          owner._getMaxSpriteCount !== maxCount || drop.setUp !== setup || drop.update !== update ||
          drop.getVelocity !== velocity || drop.updateTransform !== transform ||
          !pool || pool.exposed || owner.children !== pool.publicChildren || owner._sprites !== pool.publicSprites) {
        if (state) release(owner, state);
        return false;
      }
      const count = owner._getMaxSpriteCount();
      const speed = rain ? Aries.P003_WCT.RainSpeed : Aries.P003_WCT.StormSpeed;
      if (pool.sprites.length !== count && !ownsPoolChanges(owner)) {
        expose(owner, pool);
        return false;
      }
      if (!(count >= 0 && count < capacity) || !Number.isFinite(speed)) {
        if (state) release(owner, state);
        return false;
      }
      state = state || claim(owner, pool);
      if (!state) return false;
      const sprites = state.sprites;
      resize(owner, pool, count, state);
      const length = sprites.length, a = state.values, sizes = state.sizes, alphas = state.alphas;
      if (pool.exposed || length > state.count && !ordinary(sprites[length - 1])) {
        // The guest already adjusted the pool. Leave this tick to the
        // ordinary update without running its add/remove step a second time.
        expose(owner, pool);
        for (const s of sprites) {
          owner._updateSprite(s);
          s.x = s.ax - owner.origin.x;
          s.y = s.ay - owner.origin.y;
        }
        return true;
      }
      state.bitmap = rain ? owner._rainBitmap : owner._stormBitmap;
      state.originX = owner.origin.x; state.originY = owner.origin.y;
      const previous = state.count;
      for (let index = previous; index < length; index++) readParticle(state, index, speed);
      if (!Object.is(state.speed, speed)) {
        state.speed = speed;
        for (let at = 0; at < min(previous, length) * stride; at += stride)
          setDirection(a, at, a[at + heading], speed);
      }
      state.count = length;
      for (let index = 0, at = 0; index < length; index++, at += stride) {
        const alpha = a[at + opacity] * 255;
        if (a[at + lifetime] > 0) {
          a[at + opacity] = min(255, max(0, min(alpha + 72, alphas[index]))) / 255;
          a[at + lifetime]--; a[at + seed]--;
          a[at + scaleX] = a[at + scaleY] = sizes[index];
        } else a[at + opacity] = min(255, max(0, alpha - 48)) / 255;
        a[at + rotation] = a[at + angle];
        a[at + drawCosine] = a[at + cosine]; a[at + drawSine] = a[at + sine];
        a[at + x] += a[at + speedX]; a[at + y] += a[at + speedY];
        if (a[at + lifetime] <= 0 && a[at + opacity] * 255 <= 6) {
          // The reviewed rain and storm branches only reset ordinary
          // sprite styling. Let Aries select the new pose and RNG draws.
          const spawn = state.spawn;
          reborn.call(owner, spawn);
          const s = sprites[index];
          s._type = spawn.type;
          s._snowSpeed = 0;
          sizes[index] = s._size = spawn.size;
          alphas[index] = s._alpha = spawn.alpha;
          s._anglev = spawn.degrees;
          a[at + x] = spawn.ax; a[at + y] = spawn.ay;
          a[at + lifetime] = spawn.lifetime; a[at + seed] = spawn.seed;
          a[at + scaleX] = a[at + scaleY] = 1;
          state.maxScale = max(state.maxScale, Math.abs(spawn.size));
          setDirection(a, at, spawn.degrees, speed);
        }
      }
      state.dirty = true;
      layer.ticks++; layer.packedTicks++;
      return true;
    }

    function prepareQuads(state, width, height, world, screen, alpha) {
      const a = state.values, batch = state.batch, data = batch.data, colors = batch.colors;
      const tx = world.tx, ty = world.ty, ox = state.originX, oy = state.originY;
      const right = screen.width + 1, bottom = screen.height + 1;
      const extent = state.maxScale * (width + height) + 1;
      let count = 0, first = -1, offset = 0;
      for (let index = 0, at = 0; index < state.count; index++, at += stride) {
        const weight = a[at + opacity] * alpha;
        if (!(weight > 0)) continue;
        const px = floor(a[at + x] - ox + tx), py = floor(a[at + y] - oy + ty);
        if (!Number.isFinite(px) || !Number.isFinite(py) ||
            px < -extent || px > right + extent || py < -extent || py > bottom + extent) continue;
        const c = a[at + drawCosine], s = a[at + drawSine];
        const dx = c * a[at + scaleX] * width, dy = s * a[at + scaleX] * width;
        const ex = -s * a[at + scaleY] * height, ey = c * a[at + scaleY] * height;
        if (px + max(0, dx) + max(0, ex) < -1 || px + min(0, dx) + min(0, ex) > right ||
            py + max(0, dy) + max(0, ey) < -1 || py + min(0, dy) + min(0, ey) > bottom) continue;
        if (first < 0) first = index;
        colors[count++] = ((weight * 255) << 24) | (floor(weight * 255 + 0.5) * 65793);
        data[offset++] = px; data[offset++] = py;
        data[offset++] = dx + px; data[offset++] = dy + py;
        data[offset++] = dx + ex + px; data[offset++] = dy + ey + py;
        data[offset++] = ex + px; data[offset++] = ey + py;
        data[offset++] = weight;
      }
      return {first, count};
    }

    function prepare(owner) {
      const state = states.get(owner);
      if (!state) return false;
      const pool = pools.get(owner), children = pool.children;
      state.batch.pass = 0;
      const screen = pixi.uniformSpriteScreen(owner), world = owner.worldTransform, bitmap = state.bitmap;
      if (!screen || !bitmap?.isReady() || owner.worldAlpha > 1 ||
          world.a !== 1 || world.d !== 1 || world.b || world.c ||
          owner.children !== pool.publicChildren || children.length !== state.count + 1 ||
          children[0] !== owner._dimmerSprite) {
        materialize(state);
        return false;
      }

      const batch = state.batch, width = bitmap.width, height = bitmap.height;
      const {first, count} = prepareQuads(state, width, height, world, screen, owner.worldAlpha);
      if (first >= 0) {
        applyParticle(state, first);
        state.sprites[first].updateTransform();
      }
      batch.start = first + 1; batch.count = count; batch.width = width; batch.height = height;
      batch.screenWidth = screen.width; batch.screenHeight = screen.height;
      if (pixi.prepareOwnedUniformSprites(owner, batch)) return true;
      materialize(state);
      return false;
    }

    return {
      advance,
      prepare,
      active: owner => states.has(owner),
      resize(owner, count) {
        const pool = pools.get(owner);
        if (!pool || pool.exposed || owner._addSprite !== add || owner._removeSprite !== remove ||
            owner._sprites !== pool.publicSprites || owner.children !== pool.publicChildren) return null;
        if (pool.sprites.length !== count && !ownsPoolChanges(owner)) {
          expose(owner, pool);
          return null;
        }
        resize(owner, pool, count);
        return pool.sprites;
      },
      children(owner) {
        const pool = pools.get(owner);
        if (pool && owner.children === pool.publicChildren) return pool.children;
      },
      materialize(owner) {
        const state = states.get(owner);
        if (state) materialize(state);
      },
      leave(owner) {
        const state = states.get(owner);
        if (state) release(owner, state);
      }
    };
  };
})();
