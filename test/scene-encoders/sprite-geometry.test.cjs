'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { makeHarness, packetNode, preparedHarness, submitOnly, maskSprite } =
  require('../helpers/scene-encoder-harness.cjs');

test('trim, rotation, and scale modes encode sprite variants', () => {
  const harness = makeHarness();
  const { sandbox, sprite, makeTexture } = harness;
  function leafPacket(node) {
    const root = new sandbox.PIXI.Container();
    root.addChild(node);
    return submitOnly(harness, root);
  }
  const trimmed = sprite();
  trimmed.texture.trim = { x: 2, y: 3, width: 20, height: 12 };
  trimmed.texture.orig = { width: 32, height: 32 };
  const trimValues = leafPacket(trimmed).values;
  assert.deepEqual(
    [trimValues[41 + 7], trimValues[41 + 8], trimValues[41 + 13],
      trimValues[41 + 14]],
    [2, 3, 20, 12]);
  const rotated = sprite();
  rotated.texture.rotate = 2;
  assert.equal(leafPacket(rotated).metadata[1 * 7 + 5] & 32, 32);
  const nearest = sprite();
  nearest.texture.baseTexture.scaleMode = 1;
  assert.equal(leafPacket(nearest).metadata[1 * 7 + 5] & 8, 8);
  assert.equal(makeTexture(1, 1).width, 1);
});

test('tone and blend colors ride the sprite record', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const toned = sprite();
  toned._colorTone = [68, -34, 0, 255];
  toned._blendColor = [255, 0, 0, 128];
  root.addChild(toned);
  const packet = submitOnly(harness, root);
  assert.equal(packetNode(packet, 1).flags & 16, 16);
  assert.deepEqual(
    [41 + 33, 41 + 34, 41 + 35, 41 + 36, 41 + 37, 41 + 40].map(offset =>
      packet.values[offset]),
    [68, -34, 0, 255, 255, 128].map(value => Math.fround(value / 255)));
});

test('Sprite world hooks and packed color are consumed before Float32 scene serialization', () => {
  const harness = makeHarness(), { sandbox, sprite } = harness;
  Object.defineProperty(sandbox.PIXI.Container.prototype, 'worldTransform', {
    get() { return this.transform.worldTransform; } });
  sandbox.PIXI.Sprite.prototype.updateTransform = function() {
    this.transformCalls = (this.transformCalls || 0) + 1;
    this.worldTransform.tx = Math.floor(this.x); this.worldTransform.ty = Math.floor(this.y);
    this.worldAlpha = this.parent.worldAlpha * this.alpha;
  };
  const root = new sandbox.PIXI.Container(); root.worldAlpha = 1;
  sandbox.PMJS.pixi4.setStageRenderOptions(root, {worldState:'pixi'});
  root.updateTransform = function() { this.children.forEach(child => child.updateTransform()); };
  for (let index = 0; index < 5; index++) {
    const child = sprite(); child.x = 90.75; child.y = -28.55;
    child.alpha = 0.19999999999999996; child.texture.baseTexture.__pmjsPremultiplied = true;
    root.addChild(child);
  }
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  const packet = harness.submitted.at(-1);
  for (let index = 1; index <= 5; index++) {
    assert.equal(packet.values[index * 41 + 4], 90);
    assert.equal(packet.values[index * 41 + 5], -29);
    assert.equal(packet.metadata[index * 7 + 3], 0x32333333);
    assert.equal(packet.metadata[index * 7 + 5] & 3072, 3072);
  }
  assert.equal(root.children[0].x, 90.75);
  for (const child of root.children) assert.equal(child.transformCalls, 1);
  sandbox.renderNativeStage(root, undefined, undefined, undefined, true);
  for (const child of root.children) assert.equal(child.transformCalls, 1);
  const skipped = harness.submitted.at(-1);
  for (let index = 1; index <= 5; index++) {
    assert.equal(skipped.values[index * 41 + 4], 90);
    assert.equal(skipped.values[index * 41 + 5], -29);
    assert.equal(skipped.metadata[index * 7 + 3], 0x32333333);
  }
});

test('Sprite vertex packets preserve Pixi Float32 corners and logical GPU bitmap views', () => {
  const harness = makeHarness(), { sandbox, sprite } = harness;
  Object.defineProperty(sandbox.PIXI.Container.prototype, 'worldTransform', {
    get() { return this.transform.worldTransform; } });
  sandbox.PIXI.Sprite.prototype.updateTransform = function() { this.worldAlpha = this.alpha; };
  const vertices = new Float32Array([3.125, 4.375, 19.75, 5.5, 18.25, 23.625, 1.625, 22.5]);
  sandbox.PIXI.Sprite.prototype.calculateVertices = function() { this.vertexData = vertices; };
  const root = new sandbox.PIXI.Container();
  sandbox.PMJS.pixi4.setStageRenderOptions(root, {worldState:'pixi'});
  root.updateTransform = function() { this.children.forEach(child => child.updateTransform()); };
  for (let index = 0; index < 5; index++) {
    const child = sprite(); child.texture.baseTexture.__pmjsPremultiplied = true;
    child.texture.__pmjsStandaloneBitmapRegion = true;
    root.addChild(child);
  }
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  const packet = harness.submitted.at(-1);
  for (let index = 1; index <= 5; index++) {
    const offset = index * 41;
    assert.deepEqual(Array.from(packet.values.slice(offset, offset + 6)), Array.from(vertices.slice(0, 6)));
    assert.deepEqual(Array.from(packet.values.slice(offset + 15, offset + 17)), Array.from(vertices.slice(6)));
    assert.equal(packet.metadata[index * 7 + 5] & 12288, 12288);
  }
});

test('nonfinite leaf quads preserve sibling packets and recover without guest mutation', () => {
  for (const segmented of [true, false]) {
    for (const invalid of [NaN, Infinity, -Infinity, undefined, 1e40]) {
      const harness = preparedHarness(), { sandbox, sprite } = harness;
      sandbox.PMJS.optimizations.isEnabled = id =>
        id !== 'scene.plain-sprite-segment' || segmented;
      sandbox.PIXI.Sprite.prototype.calculateVertices = function() {
        this.vertexData = new Float32Array([
          this.worldTransform.tx, 2, this.worldTransform.tx + 8, 2,
          this.worldTransform.tx + 8, 10, this.worldTransform.tx, 10]);
      };
      const root = new sandbox.PIXI.Container();
      for (let index = 0; index < 5; index++) root.addChild(sprite()).x = index * 10;
      const subject = root.children[2];
      sandbox.renderNativeStage(root);
      const baseline = harness.submitted.at(-1);
      const prepare = subject.updateTransform;
      subject.updateTransform = function() {
        prepare.call(this);
        this.worldTransform.tx = invalid;
      };
      sandbox.renderNativeStage(root);
      const packet = harness.submitted.at(-1);
      assert.ok(packet.values.every(Number.isFinite), 'submitted Float32 values remain finite');
      assert.deepEqual(packet.metadata, baseline.metadata, 'record and parent identities stay stable');
      for (let index = 0; index < 6; index++) {
        const actual = packet.values.slice(index * 41, (index + 1) * 41);
        if (index !== 3) {
          assert.deepEqual(actual, baseline.values.slice(index * 41, (index + 1) * 41));
        } else {
          for (const offset of [0, 1, 2, 3, 4, 5, 15, 16]) assert.equal(actual[offset], 0);
        }
      }
      assert.ok(Object.is(subject.worldTransform.tx, invalid), 'guest world state is unchanged');
      assert.ok(!Number.isFinite(subject.vertexData[0]), 'guest vertices are unchanged');
      assert.equal(subject.x, 20);
      subject.updateTransform = prepare;
      sandbox.renderNativeStage(root);
      assert.deepEqual(harness.submitted.at(-1), baseline, 'the same objects recover next frame');
    }
  }
});

test('leaf quad validation includes Float32 overflow after target projection', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const child = sprite();
  child.calculateVertices = function() {
    this.vertexData = new Float32Array([2, 2, 10, 2, 10, 10, 2, 10]);
  };
  const root = new sandbox.PIXI.Container(); root.addChild(child);
  sandbox.renderNativeStage(root, { a: 1e38, b: 0, c: 0, d: 1, tx: 0, ty: 0 });
  const packet = harness.submitted.at(-1);
  assert.ok(packet.values.every(Number.isFinite));
  for (const offset of [0, 1, 2, 3, 4, 5, 15, 16]) assert.equal(packet.values[41 + offset], 0);
  assert.deepEqual(Array.from(child.vertexData), [2, 2, 10, 2, 10, 10, 2, 10]);
});

test('nonfinite leaf quads retain enclosing masks, filters and sibling traversal', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const masked = sprite(); masked.mask = maskSprite(harness);
  masked._filters = [new sandbox.PIXI.filters.BlurFilter(4, 1)];
  root.addChild(masked);
  const subject = masked.addChild(sprite());
  subject.calculateVertices = function() {
    this.vertexData = new Float32Array([NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN]);
  };
  masked.addChild(sprite()); root.addChild(sprite());
  sandbox.renderNativeStage(root);
  const packet = harness.submitted.at(-1);
  assert.ok(packet.values.every(Number.isFinite));
  const kinds = packet.metadata.filter((_, index) => index % 7 === 0);
  assert.equal(kinds.filter(kind => kind === 1).length, 4, 'all sprite records remain reachable');
  assert.equal(kinds.filter(kind => kind === 6).length, 2);
  assert.equal(kinds.filter(kind => kind === 7).length, 2);
  assert.equal(sandbox.nativeSceneFilterDepth, 0);
});

test('skipped Sprite world vertices receive the explicit render root transform once', () => {
  const harness = makeHarness(), { sandbox, sprite } = harness;
  const child = sprite(); child.worldAlpha = 0.5;
  const vertices = new Float32Array([3.125,4.375,19.75,5.5,18.25,23.625,1.625,22.5]);
  child.calculateVertices = function() { this.vertexData = vertices; };
  let updates = 0;
  const root = new sandbox.PIXI.Container(); root.addChild(child);
  root.updateTransform = () => { updates++; };
  const transform = {a:2,b:0.25,c:-0.5,d:3,tx:11,ty:-7};
  sandbox.renderNativeStage(root, transform, 2, false, true);
  const packet = harness.submitted.at(-1);
  for (let corner = 0; corner < 4; corner++) {
    const x=vertices[corner*2], y=vertices[corner*2+1], offset=41+(corner<3?corner*2:15);
    assert.equal(packet.values[offset], Math.fround(2*x-.5*y+11));
    assert.equal(packet.values[offset+1], Math.fround(.25*x+3*y-7));
  }
  assert.equal(updates,0);
  assert.deepEqual(Array.from(vertices), [3.125,4.375,19.75,5.5,18.25,23.625,1.625,22.5]);
  assert.equal(packet.metadata[12]&4096,4096);
});

test('target resolution preserves guest transform generations and logical coordinates', () => {
  const { sandbox } = makeHarness();
  sandbox.nativeTransformParent.transform._worldID = 0;
  const root = new sandbox.PIXI.Container();
  let parentGeneration = 0, resolvedX = 100;
  root.updateTransform = function() {
    const parent = this.parent.transform;
    if (parentGeneration !== parent._worldID) {
      resolvedX = parent.worldTransform.a * 100 + parent.worldTransform.tx;
      parentGeneration = parent._worldID;
    }
  };
  const render = scale => sandbox.renderNativeStage(root,
    {a:scale,b:0,c:0,d:scale,tx:0,ty:0},scale,false,false,null,{worldState:'pixi'});
  render(0.5); assert.equal(resolvedX,100);
  render(0.75); assert.equal(resolvedX,100);
  render(1); assert.equal(resolvedX,100);
  assert.equal(parentGeneration,0);
  assert.equal(root.parent,null);
});

test('nonfinite container world state preserves packet scopes and finite descendant overrides', () => {
  for (const invalid of [NaN, Infinity, -Infinity, undefined, 1e40]) {
    const harness = preparedHarness(), { sandbox, sprite } = harness;
    const root = new sandbox.PIXI.Container();
    const container = root.addChild(new sandbox.PIXI.Container());
    const child = container.addChild(sprite());
    const sibling = root.addChild(sprite()); sibling.x = 40;
    sandbox.renderNativeStage(root);
    const baseline = harness.submitted.at(-1);
    const prepare = container.updateTransform;
    container.updateTransform = function() {
      prepare.call(this);
      this.worldTransform.tx = invalid;
    };
    sandbox.renderNativeStage(root);
    const packet = harness.submitted.at(-1);
    assert.ok(packet.values.every(Number.isFinite));
    assert.deepEqual(packet.metadata, baseline.metadata);
    assert.deepEqual(packet.values.slice(41, 47), [0, 0, 0, 0, 0, 0]);
    assert.ok(Object.is(container.worldTransform.tx, invalid));
    assert.equal(child.worldTransform.tx, 0);
    assert.deepEqual(packet.values.slice(82), baseline.values.slice(82));
    container.updateTransform = prepare;
    sandbox.renderNativeStage(root);
    assert.deepEqual(harness.submitted.at(-1), baseline);
  }
});

test('exceptional alpha retains Pixi packed colors and recovers on the same objects', () => {
  for (const segmented of [true, false]) for (const alpha of [NaN, undefined, Infinity]) {
    const harness = preparedHarness(), { sandbox, sprite } = harness;
    sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.plain-sprite-segment' || segmented;
    const root = new sandbox.PIXI.Container();
    const child = root.addChild(sprite());
    child.tint = 0x804020;
    sandbox.renderNativeStage(root);
    const baseline = harness.submitted.at(-1);
    child.alpha = alpha;
    sandbox.renderNativeStage(root);
    const packet = harness.submitted.at(-1);
    assert.ok(packet.values.every(Number.isFinite));
    assert.equal(packet.metadata[7 + 3], alpha === Infinity ? 0xff804020 : 0x00804020);
    assert.equal(packet.metadata[7 + 5] & 2048, 2048);
    assert.ok(Object.is(child.alpha, alpha));
    child.alpha = 1;
    sandbox.renderNativeStage(root);
    assert.deepEqual(harness.submitted.at(-1), baseline);
  }
});

test('picture renderer sprites keep floating-point texture coordinates', () => {
  const { sandbox, sprite, submitted } = makeHarness();
  const root = new sandbox.PIXI.Container();
  root.addChild(Object.assign(sprite(), { pluginName: 'sprite' }));
  root.addChild(Object.assign(sprite(), { pluginName: 'sprite', _isPicture: true }));
  root.addChild(Object.assign(sprite(), { pluginName: 'picture' }));
  for (let i = 0; i < 3; i++) root.addChild(sprite());
  sandbox.renderNativeStage(root);
  const packet = submitted.at(-1);
  assert.deepEqual([1, 2, 3].map(index => packetNode(packet, index).flags & 131072),
    [0, 131072, 131072]);
});

test('grayscale preparation resolves the current texture source without changing it', () => {
  const { sandbox } = makeHarness();
  let current = { handle: 41 }, calls = [];
  const source = { _pmjsNativeTextureSource() { return current; } };
  const texture = { baseTexture: { source } }, frames = [[0, 0, 8, 8]];
  sandbox.NativeHost.images = { prepareGrayFrames(...args) { calls.push(args); return 1; } };
  assert.equal(sandbox.PMJS.pixi4.prepareGrayFrames(texture, frames, -17), 1);
  assert.equal(calls[0][0], 41);
  assert.equal(calls[0][1], frames);
  current = { handle: 42 };
  sandbox.PMJS.pixi4.prepareGrayFrames(texture, frames, -17);
  assert.equal(calls[1][0], 42);
  assert.equal(texture.baseTexture.source, source);
  assert.equal(sandbox.PMJS.pixi4.prepareGrayFrames(null, frames, -17), 0);
});
