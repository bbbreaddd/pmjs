'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { makeHarness, packetNode, preparedHarness, submitOnly } =
  require('../helpers/scene-encoder-harness.cjs');

test('particle children upload sprite fields without dispatch', () => {  const harness = makeHarness();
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

test('registry disable selects ordinary sprite encoding with the same packet', () => {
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
  const optimized = submitOnly(harness, root);
  sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment';
  const ordinary = submitOnly(harness, root);
  assert.deepEqual(ordinary, optimized);
});

test('stage sprite-segment policy preserves packets and respects the registry', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  for (let index = 0; index < 6; index++) root.addChild(sprite(16 + index, 24 + index));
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
