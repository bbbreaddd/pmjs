'use strict';

const {loadPmjsRuntime, runModule} = require('../../helpers/runtime-context.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');

function fixture(identity, disabled = false) {
  class Weather {
    _updateAllSprites() { this.fallback = true; }
    _updateSprite(sprite) { sprite.fallback = true; }
    _getMaxSpriteCount() { return 10; }
    _addSprite() { this._sprites.push(new Sprite_Weather()); }
    _rebornSprite(sprite) { sprite.ay = 10; }
    _updateRainSprite() {}
    _updateStormSprite() {}
  }
  class Sprite { calculateVertices() {} }
  class Sprite_Weather extends Sprite {
    update() {}
    getVelocity() {}
  }
  const c = loadPmjsRuntime({
    Weather, Sprite_Weather, Aries: {P003_WCT: {RainSpeed: 3, StormSpeed: 6}}, PIXI: {Sprite},
    PMJS_GAME_CONFIG: disabled ? {disableOptimizations: ['omori.weather-sprites']} : {}
  });
  const layers = new WeakMap();
  c.PMJS.pixi4 = {uniformSpriteLayers: layers};
  c.PMJS.omori = {sourceIdentity: () => identity};
  c.PMJS.methods.matchesSource = () => !!identity.motion;
  runModule(c, 'patches/omori/weather.js');
  c.PMJS.phases.emit('beforeBoot');
  return {layer: layers.get(Weather.prototype), Weather, Sprite_Weather};
}

test('only reviewed weather opts into uniform sprite encoding', () => {
  const {layer, Sprite_Weather} = fixture({reviewed: true});
  assert.equal(layer.spritePrototype, Sprite_Weather.prototype);
  assert.equal(fixture({reviewed: false}).layer, undefined);
  assert.equal(fixture({reviewed: true, mods: {valid: false}}).layer, undefined);
  assert.equal(fixture({reviewed: true}, true).layer, undefined);
});

test('motion ramps one drop at a time and uses the current weather even for surviving rain', () => {
  const {Weather, Sprite_Weather, layer} = fixture({reviewed: true, motion: true});
  const drop = Object.assign(new Sprite_Weather(), {
    setUpDone: true, _type: 'rain', _anglev: 0, ax: 5, ay: -3, alpha: 0,
    _lifetime: 1, _alpha: 54, _size: 1.2, scale: {}, _randomSeed: 4
  });
  const w = Object.assign(new Weather(), {
    _sprites: [drop], origin: {x: 1, y: 2}, type: 'storm', _stormBitmap: {}
  });
  w._updateAllSprites();
  assert.equal(w._sprites.length, 2);
  assert.equal(w._sprites[1].fallback, true);
  assert.equal(drop.bitmap, w._stormBitmap);
  assert.deepEqual([drop.x, drop.y, drop._randomSeed, drop._lifetime, drop.alpha], [4, 1, 3, 0, 54 / 255]);
  assert.deepEqual(drop.scale, {x: 1.2, y: 1.2});
  w._updateAllSprites();
  assert.equal(drop.y, 8); // Respawn before applying origin.
  assert.equal(layer.ticks, 2);
  drop.update = () => {};
  w._updateAllSprites();
  assert.equal(drop.fallback, true);
});

test('unrecognized motion, changed plugins and other weather keep ordinary dispatch', () => {
  for (const reason of ['source', 'mods', 'method', 'snow']) {
    const mods = {valid: true};
    const {Weather} = fixture({reviewed: true, mods, motion: reason !== 'source'});
    const w = new Weather();
    w.type = reason === 'snow' ? 'snow' : 'rain';
    if (reason === 'method') w._updateRainSprite = () => {};
    if (reason === 'mods') mods.valid = false;
    w._updateAllSprites();
    assert.equal(w.fallback, true, reason);
  }
});

function packedFixture() {
  class Particle {
    constructor() {
      Object.assign(this, {
        _type: 'rain', setUpDone: true, visible: true, renderable: true, tint: 0xffffff,
        ax: 5, ay: -3, alpha: 0, rotation: 0, children: [],
        _size: 1.2, _lifetime: 1, _alpha: 54, _anglev: 0, _randomSeed: 4,
        scale: {x: 1, y: 1}, pivot: {}, skew: {}, anchor: {}
      });
    }
    setUp() {
      this._lifetime = 3;
      this._randomSeed = 42;
      this._anglev = 10;
      this.scale.x = this.scale.y = 1;
    }
    update() {}
    updateTransform() {}
    getVelocity() {}
  }
  const s = new Particle(), dimmer = {};
  const bitmap = {width: 3, height: 100, isReady: () => true};
  class Weather {
    constructor() { this.initialize(); }
    initialize() {
      Object.assign(this, {
        _sprites: [], _dimmerSprite: dimmer, children: [dimmer],
        origin: {x: 1, y: 2}, type: 'rain', _rainBitmap: bitmap, _stormBitmap: bitmap,
        worldAlpha: 1, worldTransform: {a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0}
      });
    }
    _getMaxSpriteCount() { return 1; }
    _addSprite() { this._sprites.push(s); this.children.push(s); }
    _removeSprite() { this._sprites.pop(); }
    _rebornSprite(s) { s.ax = 11; s.ay = 10; s.setUp(this.type, 3, 1.2, 10, 54); s.blendMode = 0; }
  }
  const spriteset = {};
  const randomCalls = [];
  const testMath = Object.create(Math);
  testMath.randomInt = max => {
    randomCalls.push(max);
    return max === 16777216 ? 42 : 0;
  };
  const context = loadPmjsRuntime({
    Math: testMath, SceneManager: {_scene: {_spriteset: spriteset}},
    Aries: {P003_WCT: {RainSpeed: 3, StormSpeed: 6}}
  });
  const layer = {frames: 0, sprites: 0, ticks: 0, prepared: 0, packedFrames: 0, packedTicks: 0};
  let packet;
  context.PMJS.omori = {};
  context.PMJS.pixi4 = {
    uniformSpriteScreen: () => ({width: 640, height: 480}),
    prepareOwnedUniformSprites(_owner, batch) { packet = batch; return true; }
  };
  context.PMJS.methods.matchesSource = method => typeof method === 'function';
  runModule(context, 'patches/omori/weather-particles.js');
  const particles = context.PMJS.omori.createWeatherParticles(layer, Weather.prototype, Particle.prototype, {});
  const owner = spriteset._weather = new Weather();
  return {context, particles, owner, s, layer, randomCalls, packet: () => packet};
}

test('packed rain sprites emit their world quad and publish live state when the guest reads the list', () => {
  const {particles, owner, s, layer, randomCalls, packet} = packedFixture();
  assert.equal(particles.advance(owner), true);
  assert.equal(particles.prepare(owner), true);
  assert.equal(packet().count, 1);
  assert.equal(packet().start, 1);
  assert.deepEqual(Array.from(packet().data.slice(0, 9)),
    Array.from(new Float32Array([4, -2, 7.6, -2, 7.6, 118, 4, 118, 54 / 255])));
  assert.equal(layer.packedTicks, 1);

  owner.type = 'storm';
  assert.equal(particles.advance(owner), true);
  assert.equal(owner._sprites[0], s);
  assert.deepEqual([s.x, s.y, s.alpha, s._lifetime, s._randomSeed, s.rotation, s.scale.x],
    [10, 8, 6 / 255, 3, 42, 0, 1]);
  assert.deepEqual([s._type, s._snowSpeed, s._size, s._anglev, s._alpha], ['storm', 0, 1.2, 10, 54]);
  assert.deepEqual(randomCalls, [0.75, 16777216]);
  assert.equal(particles.advance(owner), false);
});

test('a child list retained before rain exposes live particles and retires the active batch', () => {
  const {particles, owner, s} = packedFixture();
  const children = owner.children;
  assert.equal(children.length, 1);
  assert.equal(particles.advance(owner), true);
  assert.equal(particles.prepare(owner), true);
  assert.equal(children.length, 2);
  const particle = children[1];
  assert.equal(particle, s);
  assert.deepEqual([particle.alpha, particle._lifetime, particle._randomSeed], [54 / 255, 0, 3]);
  particle.visible = false;
  assert.equal(particles.prepare(owner), false);
  assert.equal(particles.advance(owner), false);
  assert.equal(owner.children, children);
  assert.equal(owner.children[1].visible, false);
});

test('a custom child writer cannot retain sprites from a packed pool expansion', () => {
  const {particles, owner} = packedFixture();
  owner.addChild = function() {};
  assert.equal(particles.advance(owner), false);
  delete owner.addChild;
  assert.equal(particles.advance(owner), false);
});

test('a different render target materializes the current motion before ordinary drawing', () => {
  const {context, particles, owner, s} = packedFixture();
  assert.equal(particles.advance(owner), true);
  context.PMJS.pixi4.uniformSpriteScreen = () => null;
  assert.equal(particles.prepare(owner), false);
  assert.deepEqual([s.x, s.y, s.alpha, s._lifetime, s._randomSeed], [4, -2, 54 / 255, 0, 3]);
  assert.equal(particles.advance(owner), true);
});
