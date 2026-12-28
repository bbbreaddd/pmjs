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
