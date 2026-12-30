'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { makeHarness, packetNode, preparedHarness, submitOnly } =
  require('../helpers/scene-encoder-harness.cjs');

test('particle children upload sprite fields without dispatch', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const container = new sandbox.PIXI.particles.ParticleContainer();
  container.addChild(sprite());
  root.addChild(container);
  const packet = submitOnly(harness, root);
  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 0, 1]);
  assert.deepEqual(harness.counts,
    { filterPlans: 0, rectMasks: 0, alphaMasks: 0 });
});

test('particle batches use container blending independently of child blend modes', () => {
  for (const mode of [0, 1, 2, 3]) {
    const harness = makeHarness(), {sandbox, sprite} = harness;
    const root = new sandbox.PIXI.Container();
    const container = new sandbox.PIXI.particles.ParticleContainer();
    container.blendMode = mode;
    const child = sprite(); child.blendMode = (mode + 1) % 4;
    container.addChild(child); root.addChild(container);
    const packet = submitOnly(harness, root);
    assert.equal(packet.metadata[2 * 7 + 4], mode);
  }
});

test('particle children carry tone and blend colors regardless of attachment timing', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const container = new sandbox.PIXI.particles.ParticleContainer();

  const childBefore = sprite();
  childBefore._colorTone = [68, -34, 0, 255];
  childBefore._blendColor = [255, 0, 0, 128];
  container.addChild(childBefore);

  const childAfter = sprite();
  container.addChild(childAfter);
  childAfter._colorTone = [-100, 50, 0, 64];
  childAfter._blendColor = [0, 255, 0, 64];

  root.addChild(container);
  const packet = submitOnly(harness, root);

  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 0, 1, 1]);
  assert.equal(packetNode(packet, 2).flags & 16, 16);
  assert.equal(packetNode(packet, 3).flags & 16, 16);
  assert.deepEqual(
    [2 * 41 + 33, 2 * 41 + 34, 2 * 41 + 35, 2 * 41 + 36, 2 * 41 + 37, 2 * 41 + 40].map(offset =>
      packet.values[offset]),
    [68, -34, 0, 255, 255, 128].map(value => Math.fround(value / 255)));
  assert.deepEqual(
    [3 * 41 + 33, 3 * 41 + 34, 3 * 41 + 35, 3 * 41 + 36, 3 * 41 + 37, 3 * 41 + 40].map(offset =>
      packet.values[offset]),
    [-100, 50, 0, 64, 0, 64].map(value => Math.fround(value / 255)));
});

test('stage sprite-segment policy preserves transformed, tinted packets and respects the registry', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  for (let i = 0; i < 6; i++) {
    const child = sprite(16 + i, 24 + i);
    child.x = i * 7;
    child.y = i * 3;
    child.alpha = 0.5 + i * 0.05;
    child.tint = 0xabcdef;
    root.addChild(child);
  }
  let probes = 0;
  const binding = sandbox.nativePlainSpriteBinding;
  sandbox.nativePlainSpriteBinding = function(node) { probes++; return binding(node); };
  function render(options) {
    sandbox.PMJS.pixi4.setStageRenderOptions(root, options);
    probes = 0;
    sandbox.renderNativeStage(root, undefined, 1, false, false, null,
      sandbox.PMJS.pixi4.getStageRenderOptions(root));
    return harness.submitted.at(-1);
  }
  const baseline = render();
  assert.ok(probes > 0, 'unspecified policy retains sprite segments');
  assert.deepEqual(render({ worldState: 'native', plainSpriteSegments: false }), baseline);
  assert.equal(probes, 0, 'stage opt-out skips segment lookahead entirely');
  assert.equal(sandbox.nativeScenePlainSpriteSegments, true);
  assert.deepEqual(render({ worldState: 'native', plainSpriteSegments: true }), baseline);
  assert.ok(probes > 0);
  sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment';
  assert.deepEqual(render({ worldState: 'native', plainSpriteSegments: true }), baseline);
  assert.equal(probes, 0, 'stage opt-in does not override registry disable');
  assert.throws(() => render({ plainSpriteSegments: false }), /worldState/);
  assert.throws(() => render({ worldState: 'native', plainSpriteSegments: 'false' }), /plainSpriteSegments/);
});

test('sprite segments keep live blend colors and fall back for tone and CPU tint', () => {
  const harness = makeHarness();
  const {sandbox, sprite} = harness;
  const root = new sandbox.PIXI.Container();
  const children = Array.from({length:6}, () => sprite(16,24));
  for (const child of children) {
    child._blendColor = [31.5, 128, 300, 255];
    root.addChild(child);
  }
  function render(enabled) {
    sandbox.renderNativeStage(root, undefined, 1, false, false, null,
      {worldState:'pixi', plainSpriteSegments:enabled});
    return harness.submitted.at(-1);
  }
  assert.ok(sandbox.nativePlainSpriteBinding(children[0]));
  assert.deepEqual(render(true),render(false));
  children[1]._blendColor = [255,0,32,101];
  children[2]._colorTone = [1,0,0,0];
  children[3]._tintTexture = children[3].texture.baseTexture;
  assert.equal(sandbox.nativePlainSpriteBinding(children[2]),null);
  assert.equal(sandbox.nativePlainSpriteBinding(children[3]),null);
  assert.deepEqual(render(true),render(false));
});

test('reused sprite bindings stay private during nested writes and release guest references', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const outer = new sandbox.PIXI.Container(), inner = new sandbox.PIXI.Container();
  for (let i = 0; i < 6; i++) {
    outer.addChild(sprite(12 + i, 18));
    inner.addChild(sprite(32, 24 + i));
  }
  const expected = submitOnly(harness, outer);
  const pooled = new Set(sandbox.nativeFreeSpriteBindings);
  assert.equal(pooled.size, 6);
  const write = sandbox.writeNativePlainSpriteSegment;
  let nested = false;
  sandbox.writeNativePlainSpriteSegment = function(bindings, parent) {
    if (!nested) {
      nested = true;
      assert.ok(bindings.every(binding => pooled.has(binding)));
      sandbox.renderNativeStage(inner);
    }
    return write(bindings, parent);
  };
  harness.submitted.length = 0;
  sandbox.renderNativeStage(outer);
  assert.equal(harness.submitted.length, 2);
  assert.deepEqual(harness.submitted[1], expected);
  assert.equal(nested, true);
  for (const binding of sandbox.nativeFreeSpriteBindings) {
    assert.ok(Object.values(binding).every(value => value === null || typeof value === 'number'));
  }
});

test('nested stage rendering restores the outer sprite-segment policy', () => {
  const harness = preparedHarness();
  const { sandbox, sprite } = harness;
  const outer = new sandbox.PIXI.Container(), inner = new sandbox.PIXI.Container();
  for (let index = 0; index < 6; index++) { outer.addChild(sprite()); inner.addChild(sprite()); }
  const probes = [];
  const binding = sandbox.nativePlainSpriteBinding;
  sandbox.nativePlainSpriteBinding = function(node) {
    probes.push(node.parent === inner ? 'inner' : 'outer');
    return binding(node);
  };
  let innerEnabled = true;
  const prepare = outer.children[0].updateTransform;
  outer.children[0].updateTransform = function() {
    prepare.call(this);
    sandbox.renderNativeStage(inner, undefined, 1, false, false, null,
      { plainSpriteSegments: innerEnabled });
  };
  sandbox.renderNativeStage(outer, undefined, 1, false, false, null,
    { plainSpriteSegments: false });
  assert.deepEqual(probes, Array(6).fill('inner'));
  probes.length = 0;
  innerEnabled = false;
  sandbox.renderNativeStage(outer, undefined, 1, false, false, null,
    { plainSpriteSegments: true });
  assert.deepEqual(probes, Array(6).fill('outer'));
  assert.equal(sandbox.nativeScenePlainSpriteSegments, true);
});

test('stage sprite-segment opt-out preserves strict hook rejection and failure cleanup', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  sandbox.NativeHost.runtime.env = name => name === 'PMJS_STRICT_COMPAT' ? '1' : undefined;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../..',
    'js/pmjs-core/compatibility.js'), 'utf8'), sandbox);
  const parent = new sandbox.PIXI.Container();
  const root = parent.addChild(new sandbox.PIXI.Container());
  for (let index = 0; index < 6; index++) root.addChild(sprite());
  root.children[3]._renderWebGL = function() {};
  assert.throws(() => sandbox.renderNativeStage(root, undefined, 1, false, false, null,
    { plainSpriteSegments: false }), /unsupported native capability: render\.render-method/);
  assert.equal(harness.submitted.length, 0);
  assert.equal(root.parent, parent);
  assert.equal(sandbox.nativeScenePlainSpriteSegments, true);
});

test('sprite segments preserve Text preparation and later text changes', () => {
  const harness = makeHarness();
  const { sandbox, sprite, makeTexture } = harness;
  class Text extends sandbox.PIXI.Sprite {
    constructor() {
      super(makeTexture(8, 8));
      this.resolution = 1;
      this.dirty = true;
      this.nextTexture = makeTexture(40, 16);
      this.prepared = [];
    }
    updateText(respectDirty) {
      this.prepared.push([this.resolution, this.dirty, respectDirty]);
      if (this.dirty) this.texture = this.nextTexture;
      this.dirty = false;
    }
  }
  sandbox.PIXI.Text = Text;
  const root = new sandbox.PIXI.Container();
  const label = new Text();
  root.addChild(label);
  for (let i = 0; i < 4; i++) root.addChild(sprite());
  sandbox.nativeSceneFilterResolution = 2;
  let packet = submitOnly(harness, root);
  assert.deepEqual(label.prepared, [[2, true, true]]);
  assert.equal(packet.metadata[7 + 2], label.nextTexture.baseTexture.source._nativeImage.handle);
  assert.equal(packet.values[41 + 13], 40);

  label.nextTexture = makeTexture(72, 16);
  label.dirty = true;
  packet = submitOnly(harness, root);
  assert.equal(label.prepared.length, 2);
  assert.equal(packet.values[41 + 13], 72);
  sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment';
  assert.deepEqual(submitOnly(harness, root), packet);
});

test('sprite segments honor bitmap cache activation and removal', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const cached = root.addChild(sprite(16, 16));
  for (let i = 0; i < 4; i++) root.addChild(sprite());
  submitOnly(harness, root);
  const snapshot = sprite(64, 48);
  cached._cacheAsBitmap = true;
  cached._cacheData = { sprite: snapshot };
  const packet = submitOnly(harness, root);
  const handles = packet.metadata.filter((_, index) => index % 7 === 2);
  assert.ok(handles.includes(snapshot.texture.baseTexture.source._nativeImage.handle));
  assert.ok(!handles.includes(cached.texture.baseTexture.source._nativeImage.handle));
  sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment';
  assert.deepEqual(submitOnly(harness, root), packet);
  cached._cacheAsBitmap = false;
  const ordinary = submitOnly(harness, root);
  sandbox.PMJS.optimizations.isEnabled = () => true;
  assert.deepEqual(submitOnly(harness, root), ordinary);
});

test('scene submission asks the video owner for diagnostics only on failure', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  root.addChild(sprite());
  const snapshot = [{ media: 7, image: 8, readyState: 4, paused: false }];
  let requests = 0;
  sandbox.PMJS.web = { video: { diagnostics() { requests++; return snapshot; } } };
  const errors = [];
  sandbox.console = { log() {}, error(message) { errors.push(message); } };
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  assert.equal(requests, 0);
  const error = new Error('native submission failed');
  sandbox.NativeHost.scene.submit = () => { throw error; };
  assert.throws(() => sandbox.renderNativeStage(root), thrown => thrown === error);
  assert.equal(requests, 1);
  assert.ok(errors[0].endsWith('videos=' + JSON.stringify(snapshot)));
});

test('hidden children between plain sprites encode like the visible children alone', () => {
  for (const segmented of [true, false]) {
    const harness = makeHarness();
    const { sandbox, sprite } = harness;
    sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment' || segmented;
    const visible = [];
    const mixed = new sandbox.PIXI.Container();
    for (let i = 0; i < 9; i++) {
      const child = sprite(16 + i, 24 + i);
      child.x = i * 7;
      child.y = i * 3;
      child.tint = 0xabcdef;
      mixed.addChild(child);
      visible.push(child);
      const hidden = sprite(8, 8);
      if (i % 3 === 0) hidden.visible = false;
      else if (i % 3 === 1) hidden.renderable = false;
      else hidden.alpha = 0;
      mixed.addChild(hidden);
    }
    const withHidden = submitOnly(harness, mixed);
    const plain = new sandbox.PIXI.Container();
    for (const child of visible) plain.addChild(child);
    assert.deepEqual(submitOnly(harness, plain), withHidden, segmented ? 'segmented' : 'ordinary');
  }
});

test('empty leaves retain transform servicing and reappear when they gain content', () => {
  const harness = preparedHarness(), { sandbox, sprite, makeTexture } = harness;
  const root = new sandbox.PIXI.Container(), empty = new sandbox.PIXI.Container();
  const blank = sprite(); blank.texture.frame.width = 0;
  const visible = sprite();
  root.addChild(empty); root.addChild(blank); root.addChild(visible);
  let updates = 0;
  const update = empty.updateTransform;
  empty.updateTransform = function() { updates++; return update.call(this); };
  sandbox.renderNativeStage(root);
  assert.equal(updates, 1);
  assert.equal(harness.submitted.at(-1).count, 2);
  empty.addChild(sprite()); blank.texture = makeTexture(32, 32);
  sandbox.renderNativeStage(root);
  const packet = harness.submitted.at(-1);
  assert.equal(updates, 2);
  assert.equal(packet.count, 5);
  assert.deepEqual([0, 1, 2, 3, 4].map(index => packetNode(packet, index).parent),
    [0xffffffff, 0, 1, 0, 0]);
});

test('empty sprite leaves do not split prepared sprite segments or alter their packets', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  for (let index = 0; index < 6; index++) {
    const visible = sprite(16 + index, 24 + index);
    visible.x = index * 7; visible.y = index * 3; visible.alpha = 0.5;
    root.addChild(visible);
    const empty = sprite(); empty.texture.frame.width = 0;
    root.addChild(empty);
  }
  let skips = 0;
  const original = sandbox.nativePlainSpriteBinding;
  sandbox.nativePlainSpriteBinding = function(node) {
    const binding = original(node);
    if (binding === sandbox.nativeSceneEmptySpriteBinding) skips++;
    return binding;
  };
  sandbox.renderNativeStage(root);
  const segmented = harness.submitted.at(-1);
  assert.equal(skips, 6);
  sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment';
  sandbox.renderNativeStage(root);
  assert.deepEqual(harness.submitted.at(-1), segmented);
});

test('empty sprite segment probes retain transformed leaves and new graphics', () => {
  const harness = preparedHarness(), { sandbox, sprite, makeTexture } = harness;
  const root = new sandbox.PIXI.Container(), empty = sprite();
  empty.texture.frame.width = 0;
  root.addChild(empty);
  for (let index = 0; index < 5; index++) root.addChild(sprite());
  let transforms = 0;
  const original = empty.updateTransform;
  empty.updateTransform = function() { transforms++; return original.call(this); };
  sandbox.renderNativeStage(root);
  assert.equal(transforms, 1);
  assert.equal(harness.submitted.at(-1).count, 6);
  empty.texture = makeTexture(32, 32);
  sandbox.renderNativeStage(root);
  assert.equal(transforms, 2);
  assert.equal(harness.submitted.at(-1).count, 7);
});

test('empty sprite segments cannot conceal render hooks or advanced effects', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  for (let index = 0; index < 6; index++) root.addChild(sprite());
  const empty = root.children[2]; empty.texture.frame.width = 0;
  empty._renderWebGL = function() {};
  assert.throws(() => sandbox.renderNativeStage(root), /render.render-method/);
  delete empty._renderWebGL;
  empty._filters = [new sandbox.PIXI.filters.BlurFilter(4, 1)];
  sandbox.renderNativeStage(root);
  const segmented = harness.submitted.at(-1);
  sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment';
  sandbox.renderNativeStage(root);
  assert.deepEqual(harness.submitted.at(-1), segmented);
});

test('short plain sprite runs before a container keep ordinary packets without repeated probes', () => {
  const h = makeHarness(), c = h.sandbox, root = new c.PIXI.Container();
  for (let i = 0; i < 3; i++) root.addChild(h.sprite(16 + i, 24 + i));
  root.addChild(new c.PIXI.Container());
  root.addChild(h.sprite());
  const original = c.nativePlainSpriteBinding, visits = new Map();
  c.nativePlainSpriteBinding = function(node) {
    visits.set(node, (visits.get(node) || 0) + 1);
    return original(node);
  };
  c.submitNativeScene(root);
  const candidate = h.submitted.at(-1);
  for (const node of root.children.slice(0, 3)) assert.equal(visits.get(node), 1);
  c.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment';
  c.submitNativeScene(root);
  assert.deepEqual(h.submitted.at(-1), candidate);
});

test('uniform sprite layers preserve each transformed quad and abandon changed members', () => {
  const {sandbox: c, submitted, makeTexture} = preparedHarness(function() {
    const {tx, ty} = this.worldTransform;
    this.vertexData = new Float32Array([tx, ty, tx+2, ty+1, tx-4, ty+100, tx-6, ty+99]);
  });
  class Layer extends c.PIXI.Container {}
  const root = new Layer(), texture = makeTexture(2, 100);
  const proto = c.PIXI.Sprite.prototype;
  root.addChild(new c.ScreenSprite());
  for (let i = 0; i < 9; i++) {
    const child = root.addChild(new c.PIXI.Sprite({...texture}));
    child.pluginName = 'sprite';
    child.x = 2.5 * i;
    child.y = i - 7;
    child.alpha = i === 4 ? 0 : 1 - i / 10;
    child.tint = i * 0x10203;
  }
  const layer = {spritePrototype: proto, frames: 0, sprites: 0};
  const layers = c.PMJS.pixi4.uniformSpriteLayers;
  function render(renderer) {
    c.renderNativeStage(root, undefined, 1, false, false, null, {worldState: 'pixi', screen: true, renderer});
    return submitted.at(-1);
  }
  function compare(expectedFrames) {
    layers.delete(Layer.prototype);
    const expected = render();
    layers.set(Layer.prototype, layer);
    assert.deepEqual(render({screen: {width: 640, height: 480}, bindTexture() {}}), expected);
    assert.equal(layer.frames, expectedFrames);
  }
  root.children[1].x = -80;
  compare(1);
  assert.equal(layer.sprites, 8);
  root.children[1].x = 0;
  const changed = root.children[6];
  changed.alpha = 0.35;
  changed.texture = makeTexture(2, 100);
  compare(1);
  changed.texture = texture;
  changed._filters = [];
  compare(1);
  changed._filters = null;
  changed._colorTone = [1, 0, 0, 0];
  compare(1);
  changed._colorTone = null;
  changed.x = 99;
  c.PMJS.optimizations.isEnabled = id => id !== 'scene.record-bulk-clear';
  compare(2);
});

test('prepared uniform sprites preserve rounded transforms, alpha and geometry across changes', () => {
  const {sandbox: c, submitted, makeTexture} = preparedHarness(function() {
    const {tx, ty} = this.worldTransform;
    this.vertexData = new Float32Array([tx, ty, tx+2, ty, tx+2, ty+100, tx, ty+100]);
  });
  const {Container, Sprite} = c.PIXI;
  const layer = {spritePrototype: Sprite.prototype, frames: 0, sprites: 0, prepared: 0};
  const pixi = c.PMJS.pixi4;
  const transform = Sprite.prototype.updateTransform = function() {
    Container.prototype.updateTransform.call(this);
    this.worldTransform.tx = Math.floor(this.worldTransform.tx);
    this.worldTransform.ty = Math.floor(this.worldTransform.ty);
  };
  class Layer extends Container {
    updateTransform() {
      this._boundsID++;
      this.transform.updateTransform(this.parent.transform);
      this.worldAlpha = this.alpha * this.parent.worldAlpha;
      if (!pixi.prepareFlooredSprites(this, 0, transform)) {
        for (const child of this.children) if (child.visible) child.updateTransform();
      }
    }
  }
  const root = new Layer(), texture = makeTexture(2, 100);
  root.alpha = 0.7;
  for (let i = 0; i < 9; i++) {
    const s = root.addChild(new Sprite({...texture}));
    s.pluginName = 'sprite';
    s.x = i * 1.5;
    s.y = -2.1;
    s.alpha = i === 3 ? 0 : 1 - i / 10;
  }
  function render(renderer) {
    c.renderNativeStage(root, undefined, 1, false, false, null, {worldState: 'pixi', screen: true, renderer});
    return submitted.at(-1);
  }
  function compare(count) {
    pixi.uniformSpriteLayers.delete(Layer.prototype);
    const expected = render();
    pixi.uniformSpriteLayers.set(Layer.prototype, layer);
    assert.deepEqual(render({screen: {width: 640, height: 480}, bindTexture() {}}), expected);
    assert.equal(layer.prepared, count);
  }
  compare(1);
  assert.equal(root.children[5].worldTransform.tx, 7);
  assert.equal(root.children[5].vertexData[1], -3);
  const s = root.children[6];
  s.x = 34.9;
  s.alpha = 0.4;
  root.children[0].visible = false;
  compare(2);
  s._filters = [];
  compare(2);
  s._filters = null;
  s.updateTransform = function() { transform.call(this); this.worldTransform.tx += 5; };
  compare(2);
  assert.equal(s.worldTransform.tx, 39);
  delete s.updateTransform;
  s.texture = makeTexture(2, 100);
  compare(2);
  s.texture = texture;
  compare(3);
  root.children[1].x = -80;
  compare(4);
  root.children[1].x = 1.5;
  compare(5);
});

test('prepared sprite leaves follow live frames, effects and render methods', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container(), child = root.addChild(sprite());
  child.pluginName = 'sprite';
  child.anchor.x = 0.5;
  child._colorTone = [32, 0, -64, 0];
  const leaf = sandbox.writeNativeSpriteLeaf;
  let handled;
  function render(direct) {
    handled = false;
    sandbox.writeNativeSpriteLeaf = function(node, parent) {
      return handled = direct && leaf(node, parent);
    };
    sandbox.renderNativeStage(root, undefined, 1, false, false, null,
      { worldState: 'pixi', screen: true, plainSpriteSegments: false });
    return harness.submitted.at(-1);
  }

  for (const width of [0, 16, 32]) {
    child.texture.frame.width = width;
    child.x += 5;
    child.alpha *= 0.75;
    const ordinary = render(false);
    assert.deepEqual(render(true), ordinary);
    assert.equal(handled, true);
  }
  child.filters = [];
  assert.deepEqual(render(false), render(true));
  assert.equal(handled, false);
  child.filters = null;
  child._renderWebGL = function() {};
  assert.throws(() => render(true), /render-method/);
});

test('a child attached during vertex calculation appears in the current packet', () => {
  const { sandbox, sprite, submitted } = preparedHarness();
  const root = new sandbox.PIXI.Container(), parent = root.addChild(sprite());
  parent.pluginName = 'sprite';
  parent.calculateVertices = function() { this.addChild(sprite()); };
  sandbox.renderNativeStage(root, undefined, 1, false, false, null,
    { worldState: 'pixi', screen: true, plainSpriteSegments: false });
  assert.equal(parent.children.length, 1);
  assert.equal(submitted.at(-1).count, 3);
  assert.equal(packetNode(submitted.at(-1), 2).parent, 1);
});

test('screen segments omit only fully outside quads and keep texture and vertex updates', () => {
  let vertices = 0;
  const { sandbox: c, sprite, submitted } = preparedHarness(function() {
    vertices++;
    const {tx, ty} = this.worldTransform;
    this.vertexData = new Float32Array([tx, ty, tx+5, ty, tx+7, ty+9, tx+2, ty+9]);
  });
  const root = new c.PIXI.Container();
  const bound = new Set();
  const renderer = {screen: {width: 32, height: 32}, bindTexture(base) { bound.add(base); }};
  for (const [x, y] of [[-12,0], [-6,0], [33,0], [36,0], [0,-12], [0,35]]) {
    const s = root.addChild(sprite());
    s.x = x;
    s.y = y;
    s.pluginName = 'sprite';
  }
  function draw(screen) {
    c.renderNativeStage(root, undefined, 1, false, false, null, {worldState: 'pixi', screen, renderer});
    return submitted.at(-1).metadata.length / 7;
  }
  assert.equal(draw(true), 3);
  assert.equal(vertices, 6);
  assert.equal(root.children[0].vertexData[0], -12);
  assert.ok(bound.has(root.children[0].texture.baseTexture));
  root.children[0].x = 0;
  assert.equal(draw(true), 4);
  assert.equal(draw(false), 7);
  root._filters = [new c.PIXI.filters.BlurFilter(8, 1)];
  draw(true);
  const kinds = submitted.at(-1).metadata.filter((_, index) => index % 7 === 0);
  assert.deepEqual(kinds, [6, 0, 1, 1, 1, 1, 1, 1, 7]);
});
