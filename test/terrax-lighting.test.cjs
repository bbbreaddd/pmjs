// SPDX-FileCopyrightText: 2016 Terraxz
// SPDX-FileCopyrightText: 2026 PMJS contributors
// SPDX-License-Identifier: MIT
// Portions derived from TerraxLighting; see third_party/terrax.LICENSE.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { reviewedFunctionFixture } = require('./helpers/reviewed-function-fixture.cjs');
const { loadPmjsRuntime, runModule } = require('./helpers/runtime-context.cjs');
const terraxSource = fs.readFileSync(require.resolve('../js/pmjs-plugins/terrax/lighting.js'), 'utf8');

function runtime(extra) {
  const context = loadPmjsRuntime({ __pmjsBuiltinRequire: require, ...extra });
  runModule(context, 'js/pmjs-web/canvas.js');
  runModule(context, 'js/pmjs-web/canvas-primitives.js');
  return context;
}

const knownAddSprite = function(x, y, bitmap) {
  var sprite = new Sprite(this.viewport); // eslint-disable-line no-undef
  sprite.bitmap = bitmap;
  sprite.blendMode = 2;
  sprite.x = x;
  sprite.y = y;
  this._sprites.push(sprite);
  this.addChild(sprite);
};

const knownRemoveSprite = function() {
  var sprite = this._sprites.pop();
  this.removeChild(sprite);
};

function defineKnownCreateLightmask(SpritesetMap, createState) {
  function Lightmask() {
    Object.assign(this, { _updateMask: knownUpdateMask }, createState());
  }
  SpritesetMap.prototype.addChild = function() {};
  SpritesetMap.prototype.createLightmask = function() {
    this._lightmask = new Lightmask();
    this.addChild(this._lightmask);
  };
}

const knownUpdateMask = function() {
  var context = this._maskBitmap._context;
  context.fillStyle = '#000000';
  context.globalCompositeOperation = 'source-over';
  context.fillRect(0, 0, 64, 48);
  context.fillStyle = { _pmjsStyle: 'radial-gradient', nativeConcentric: true,
    x0: 20, y0: 20, r0: 0, r1: 10,
    stops: [{ offset: 0, color: '#ffffff' },
      { offset: 1, color: '#000000' }] };
  context.globalCompositeOperation = 'lighter';
  context.fillRect(10, 10, 20, 20);
};

const factoryFixture = { prototype: {} };
defineKnownCreateLightmask(factoryFixture, () => ({}));
const fixtureSource = reviewedFunctionFixture(terraxSource, {
  isKnownTerraxCreateLightmask: factoryFixture.prototype.createLightmask,
  isKnownTerraxAddSprite: knownAddSprite,
  isKnownTerraxRemoveSprite: knownRemoveSprite,
  isKnownTerraxUpdateMask: knownUpdateMask,
});

function install(SpritesetMap, extra) {
  const context = runtime({ Spriteset_Map: SpritesetMap, ...extra });
  vm.runInContext(fixtureSource, context);
  context.PMJS.phases.emit('afterGuestPlugins');
  return context;
}

test('native Terrax adapter retains one mask sprite', () => {
  function Sprite() {}
  function SpritesetMap() {}
  defineKnownCreateLightmask(SpritesetMap, function() {
    return {
      _sprites: [],
      added: 0,
      addChild() { this.added++; },
      removeChild() {},
      _addSprite: knownAddSprite,
      _removeSprite: knownRemoveSprite
    };
  });
  const context = install(SpritesetMap, { Sprite });
  assert.ok(context.PMJS.optimizations.ids().includes('terrax.native-lighting'));
  const spriteset = new context.Spriteset_Map();
  spriteset.createLightmask();
  const mask = spriteset._lightmask;
  mask._addSprite(1, 2, { id: 1 });
  const retained = mask._sprites[0];
  mask._removeSprite();
  mask._addSprite(3, 4, { id: 2 });

  assert.equal(mask.added, 1);
  assert.equal(mask._sprites[0], retained);
  assert.equal(retained.visible, true);
  assert.equal(retained.x, 3);
  assert.equal(retained.bitmap.id, 2);
});

function lighting({ config = {}, incomplete = false } = {}) {
  const updates = [];
  const warnings = [];
  function Sprite() {}
  function SpritesetMap() {}
  const canvas = { width: 64, height: 48, getContext() { return context2d; } };
  const context2d = {
    _transform: [1, 0, 0, 1, 0, 0],
    fillStyle: '#000000', globalAlpha: 1,
    globalCompositeOperation: 'source-over', cpuFills: 0,
    save() {}, restore() {},
    fillRect() { this.cpuFills++; },
    fill() {},
  };
  const bitmap = { width: 64, height: 48, _canvas: canvas, _context: context2d,
    destroy() {} };
  defineKnownCreateLightmask(SpritesetMap, function() {
    return {
      _sprites: [], _maskBitmap: bitmap, addChild() {}, removeChild() {},
      _addSprite: knownAddSprite, _removeSprite: knownRemoveSprite,
      _updateMask: knownUpdateMask,
    };
  });
  let surfaces = 0;
  const render = {
    createPrimitiveSurface() {
      surfaces++;
      return { handle: 42, image: { handle: 84, width: 64, height: 48 } };
    },
    renderPrimitiveSurface(handle, clear, records) {
      updates.push([handle, clear.slice(), records.slice()]);
    },
    releasePrimitiveSurface() { return true; },
  };
  if (incomplete) delete render.renderPrimitiveSurface;
  const context = install(SpritesetMap, {
    console: { warn(message) { warnings.push(message); } },
    Sprite, PMJS_GAME_CONFIG: config,
    NativeHost: { runtime: { env() { return ''; } }, render },
    colorWithGlobalAlpha(color) { return color === '#ffffff' ? 0xffffffff : 0x000000ff; },
  });
  const spriteset = new SpritesetMap();
  spriteset.createLightmask();
  return { mask: spriteset._lightmask, context, updates, warnings, canvas, context2d,
    get surfaces() { return surfaces; } };
}

test('native Terrax adapter records supported mask draws into one GPU layer', () => {
  const { mask, context, updates, warnings, canvas, context2d } = lighting();
  mask._updateMask();

  assert.equal(updates.length, 1);
  assert.equal(updates[0][0], 42);
  assert.deepEqual(Array.from(updates[0][1]), [0, 0, 0, 1]);
  assert.equal(updates[0][2].length, 26);
  assert.equal(context2d.cpuFills, 0);
  assert.equal(canvas._nativeImage.handle, 84);
  assert.deepEqual(warnings, []);
  context.PMJS.optimizations.finalize();
  const submit = context.NativeHost.render.renderPrimitiveSurface;
  context.NativeHost.render.renderPrimitiveSurface = () => { throw new Error('GPU allocation failed'); };
  context2d.setTransform = function() {};
  mask._updateMask();
  mask._updateMask();
  assert.equal(context2d.cpuFills, 4);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /terrax.native-lighting refused for this use: native primitive submission failed \(GPU allocation failed\)/);
  assert.equal(context.PMJS.optimizations.isEnabled('terrax.native-lighting'), true);
  context.NativeHost.render.renderPrimitiveSurface = submit;
  mask._updateMask();
  assert.equal(updates.length, 2);
  assert.equal(canvas._nativeImage.handle, 84);
});

test('incomplete primitive support keeps the authored Canvas draws', () => {
  const h = lighting({ incomplete: true });
  h.mask._updateMask();
  assert.equal(h.surfaces, 0);
  assert.equal(h.context2d.cpuFills, 2);
});

test('Terrax adapter preserves unknown per-instance sprite methods', () => {
  const warnings = [];
  function SpritesetMap() {}
  function customAddSprite() { this.customAdd = true; }
  function customRemoveSprite() { this.customRemove = true; }
  defineKnownCreateLightmask(SpritesetMap, function() {
    return {
      _sprites: [],
      addChild() {},
      _addSprite: customAddSprite,
      _removeSprite: customRemoveSprite
    };
  });
  const context = install(SpritesetMap, { console: { warn(message) { warnings.push(message); } } });
  const spriteset = new context.Spriteset_Map();
  spriteset.createLightmask();
  assert.equal(spriteset._lightmask._addSprite, customAddSprite);
  assert.equal(spriteset._lightmask._removeSprite, customRemoveSprite);
  spriteset.createLightmask();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /terrax.native-lighting refused for this use: unrecognized lightmask instance method: _addSprite/);
});

test('Terrax token-shaped factories retain their authored behavior', () => {
  function SpritesetMap() {}
  function customCreateLightmask() {
    // _lightmask new Lightmask addChild
    this.customCalls = (this.customCalls || 0) + 1;
    return 'custom result';
  }
  SpritesetMap.prototype.createLightmask = customCreateLightmask;
  const context = runtime({ Spriteset_Map: SpritesetMap });
  vm.runInContext(terraxSource, context);
  context.PMJS.phases.emit('afterGuestPlugins');
  assert.equal(SpritesetMap.prototype.createLightmask, customCreateLightmask);
  assert.match(context.PMJS.optimizations.reason('terrax.native-lighting'), /unrecognized Terrax createLightmask/);
  const spriteset = new SpritesetMap();
  assert.equal(spriteset.createLightmask(), 'custom result');
  assert.equal(spriteset.customCalls, 1);
});

test('Terrax refuses a wrapper around a reviewed factory', () => {
  function SpritesetMap() {}
  defineKnownCreateLightmask(SpritesetMap, () => ({}));
  const original = SpritesetMap.prototype.createLightmask;
  function wrappedCreateLightmask() {
    // _lightmask new Lightmask addChild
    this.wrapperCalls = (this.wrapperCalls || 0) + 1;
    return original.apply(this, arguments);
  }
  SpritesetMap.prototype.createLightmask = wrappedCreateLightmask;
  install(SpritesetMap);
  assert.equal(SpritesetMap.prototype.createLightmask, wrappedCreateLightmask);
  const spriteset = new SpritesetMap();
  spriteset.createLightmask();
  assert.equal(spriteset.wrapperCalls, 1);
});

for (const method of ['_addSprite', '_removeSprite', '_updateMask']) {
  test('Terrax preserves a custom ' + method + ' without partially patching the mask', () => {
    let calls = 0;
    function SpritesetMap() {}
    function customMethod() {
      // new Sprite _sprites.push addChild bitmap blendMode _sprites.pop removeChild _maskBitmap fillRect
      calls++;
      return 'custom result';
    }
    const methods = { _addSprite: knownAddSprite, _removeSprite: knownRemoveSprite,
      _updateMask: knownUpdateMask, [method]: customMethod };
    defineKnownCreateLightmask(SpritesetMap, () => ({ _sprites: [], ...methods }));
    install(SpritesetMap, { console: { warn() {} } });
    const spriteset = new SpritesetMap();
    spriteset.createLightmask();
    const mask = spriteset._lightmask;
    for (const name of Object.keys(methods)) assert.equal(mask[name], methods[name]);
    assert.equal(mask[method](), 'custom result');
    assert.equal(calls, 1);
    assert.equal(mask._pmjsMaskSprite, undefined);
  });
}

test('Terrax retains ordinary behavior when implementation verification is unavailable', () => {
  function SpritesetMap() {}
  defineKnownCreateLightmask(SpritesetMap, () => ({}));
  const original = SpritesetMap.prototype.createLightmask;
  const context = install(SpritesetMap, { __pmjsBuiltinRequire: undefined });
  assert.equal(SpritesetMap.prototype.createLightmask, original);
  assert.equal(context.PMJS.optimizations.isEnabled('terrax.native-lighting'), false);
});

test('disabling Terrax keeps the reviewed sprite and Canvas methods intact', () => {
  const h = lighting({ config: { disableOptimizations: ['terrax.native-lighting'] } });
  assert.equal(h.mask._addSprite, knownAddSprite);
  assert.equal(h.mask._removeSprite, knownRemoveSprite);
  assert.equal(h.mask._updateMask, knownUpdateMask);
  h.mask._updateMask();
  assert.equal(h.surfaces, 0);
  assert.equal(h.context2d.cpuFills, 2);
});

function recorderHarness() {
  const renders = [];
  const fallbacks = [];
  const releases = [];
  const registrations = new Set();
  class Registry {
    constructor(callback) { this.callback = callback; }
    register(_target, held, token) { registrations.add(token); }
    unregister(token) { registrations.delete(token); }
  }
  const context = runtime({ FinalizationRegistry: Registry,
    NativeHost: { render: {
      createPrimitiveSurface() { return { handle: 42, image: { handle: 84 } }; },
      renderPrimitiveSurface(handle, clear, records) { renders.push([handle, Array.from(clear), Array.from(records)]); },
      releasePrimitiveSurface(handle) { releases.push(handle); },
    } },
  });
  const canvas = { width: 64, height: 48, getContext() { return drawing; } };
  const drawing = new context.CanvasContext2D(canvas);
  const cpu = [];
  drawing.fillRect = function(...args) {
    cpu.push({ args, style: this.fillStyle, transform: Array.from(this._transform),
      clips: this._clipPaths.length });
  };
  drawing.fill = function() { cpu.push({ fill: true }); };
  const bitmap = { _canvas: canvas, destroy() { return 'guest destroyed'; } };
  const originalFillRect = drawing.fillRect;
  function SpritesetMap() {}
  defineKnownCreateLightmask(SpritesetMap, () => ({ _maskBitmap: bitmap, _sprites: [], _addSprite: knownAddSprite, _removeSprite: knownRemoveSprite }));
  context.Spriteset_Map = SpritesetMap;
  context.PMJS.optimizations.reportFallback = (_id, reason, detail) => fallbacks.push({ reason, detail });
  const update = function() { return this._recordFrame(); };
  const create = SpritesetMap.prototype.createLightmask;
  SpritesetMap.prototype.createLightmask = function() {
    create.call(this);
    this._lightmask._updateMask = update;
  };
  const adapted = reviewedFunctionFixture(fixtureSource, {
    isKnownTerraxCreateLightmask: SpritesetMap.prototype.createLightmask,
    isKnownTerraxUpdateMask: update
  });
  vm.runInContext(adapted, context);
  context.PMJS.phases.emit('afterGuestPlugins');
  const scene = new SpritesetMap();
  scene.createLightmask();
  const mask = scene._lightmask;
  const recorder = { record(callback) {
    mask._recordFrame = callback;
    return mask._updateMask();
  } };
  return { context, canvas, drawing, bitmap, recorder, renders, releases, registrations, cpu, originalFillRect, fallbacks };
}

test('Canvas recorder replays supported rectangles before an unsupported draw and can recover next frame', () => {
  const h = recorderHarness();
  const result = h.recorder.record(() => {
    h.drawing.fillStyle = '#ffffff';
    h.drawing.fillRect(1, 2, 3, 4);
    h.drawing.rotate(0.5);
    h.drawing.fillStyle = '#000000';
    h.drawing.fillRect(5, 6, 7, 8);
    return 'guest result';
  });
  assert.equal(result, 'guest result');
  assert.equal(h.renders.length, 0);
  assert.deepEqual(h.cpu.map(op => op.args), [[1, 2, 3, 4], [5, 6, 7, 8]]);
  assert.equal(h.cpu[0].style, '#ffffff');
  assert.equal(h.fallbacks[0].reason, 'primitive update lacks a full opaque initial fill');
  assert.deepEqual(h.cpu[0].transform, [1, 0, 0, 1, 0, 0]);
  h.drawing.resetTransform();
  h.recorder.record(() => h.drawing.fillRect(0, 0, 64, 48));
  assert.equal(h.renders.length, 1);
  assert.equal(h.canvas._nativeImage.handle, 84);
});

test('Canvas recorder falls back on native submission failure and preserves drawing exceptions', () => {
  const h = recorderHarness();
  h.context.NativeHost.render.renderPrimitiveSurface = () => { throw new Error('GPU failed'); };
  h.recorder.record(() => h.drawing.fillRect(0, 0, 64, 48));
  assert.equal(h.cpu.length, 1);
  assert.equal(h.canvas._nativeImage, undefined);
  assert.equal(h.fallbacks.length, 1);
  assert.equal(h.fallbacks[0].reason, 'native primitive submission failed');
  assert.equal(h.fallbacks[0].detail.message, 'GPU failed');
  const error = new Error('guest failed');
  assert.throws(() => h.recorder.record(() => {
    h.drawing.fillRect(5, 6, 7, 8);
    throw error;
  }), thrown => thrown === error);
  assert.equal(h.cpu.length, 2);
});

test('Bitmap destruction releases its Canvas surface once and restores ordinary drawing', () => {
  const h = recorderHarness();
  h.recorder.record(() => h.drawing.fillRect(0, 0, 64, 48));
  assert.equal(h.registrations.size, 1);
  assert.equal(h.bitmap.destroy(), 'guest destroyed');
  assert.equal(h.bitmap.destroy(), 'guest destroyed');
  assert.deepEqual(h.releases, [42]);
  assert.equal(h.registrations.size, 0);
  assert.equal(h.canvas._nativeImage, undefined);
  assert.equal(h.drawing.fillRect, h.originalFillRect);
  h.recorder.record(() => h.drawing.fillRect(0, 0, 64, 48));
  assert.equal(h.renders.length, 1);
  assert.equal(h.cpu.length, 2, 'Destroy preserves pixels in the surviving Canvas owner before ordinary drawing');
});

test('Canvas recorder keeps clipped or resized drawing on the ordinary path', () => {
  for (const change of [
    h => { h.drawing._clipPaths = [{}]; },
    h => { h.canvas.width = 128; },
  ]) {
    const h = recorderHarness();
    change(h);
    h.recorder.record(() => h.drawing.fillRect(0, 0, 64, 48));
    assert.equal(h.renders.length, 0);
    assert.equal(h.cpu.length, 1);
  }
});

test('fallback replay does not apply a later clip to earlier recorded rectangles', () => {
  const h = recorderHarness();
  h.recorder.record(() => {
    h.drawing.fillRect(0, 0, 64, 48);
    h.drawing.beginPath();
    h.drawing.rect(1, 1, 2, 2);
    h.drawing.clip();
    h.drawing.fillRect(0, 0, 8, 8);
  });
  assert.deepEqual(h.cpu.map(op => op.clips), [0, 1]);
});

test('ordinary drawing after an accelerated frame preserves that frame through replay', () => {
  const h = recorderHarness();
  h.recorder.record(() => h.drawing.fillRect(0, 0, 64, 48));
  h.drawing.fillRect(1, 2, 3, 4);
  assert.deepEqual(h.cpu.map(op => op.args), [[0, 0, 64, 48], [1, 2, 3, 4]]);
  assert.equal(h.canvas._nativeImage, undefined);
});
