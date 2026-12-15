'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { makeHarness, packetNode, preparedHarness, submitOnly, maskSprite } =
  require('../helpers/scene-encoder-harness.cjs');

test('prepared masks consume effective world state without repeating transform hooks', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container(), mask = sprite();
  stage.x = -2.25; stage.addChild(mask); mask.x = 0.6;
  const predecessor = sandbox.PIXI.Container.prototype.updateTransform;
  let calls = 0, observed;
  mask.updateTransform = function() {
    calls++; predecessor.call(this);
    this.worldTransform.tx = 7.25; this.worldAlpha = 0.375;
  };
  const encode = sandbox.submitNativeScene;
  sandbox.submitNativeScene = function(root, background) {
    observed = [sandbox.nativeMaskWorldTransform(mask), sandbox.nativeMaskWorldAlpha(mask)];
    return encode(root, background);
  };
  sandbox.renderNativeStage(stage, {a:2,b:0,c:0,d:2,tx:3,ty:5});
  assert.equal(calls,1);
  assert.equal(observed[0].tx,17.5);
  assert.equal(observed[1],0.375);
  sandbox.renderNativeStage(stage, {a:1,b:0,c:0,d:1,tx:0,ty:0},1,false,true);
  assert.equal(calls,1);
  assert.equal(observed[0].tx,7.25);
  assert.equal(observed[1],0.375);
});

test('an empty WindowLayer preserves non-window drawing without mask callbacks', () => {
  const harness = makeHarness(), { sandbox, sprite } = harness;
  const layer = new sandbox.WindowLayer();
  layer._maskWindow = () => { throw new Error('empty window mask was called'); };
  layer.filterArea = { x: 4, y: 6, width: 26, height: 26 };
  layer.addChild(sprite());
  const packet = submitOnly(harness, layer);
  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0), [0, 1]);
});

test('WindowLayer invokes effective masks and composites before non-window children', () => {
  const harness = makeHarness(), { sandbox, sprite } = harness;
  sandbox.NativeHost.scene.schema.isolatedClearRect = true;
  const layer = new sandbox.WindowLayer();
  layer.filterArea = { x: 12, y: 8, width: 100, height: 100 };
  layer._windowRect = {};
  const calls = [];
  layer._maskWindow = function(child, shift) {
    calls.push([child.x, shift.x, shift.y]);
    Object.assign(this._windowRect, { x: 12 + shift.x + child.x, y: 8 + shift.y,
      width: child.width, height: child.height * child._openness / 255 });
  };
  for (const x of [0, 20]) {
    const window = new sandbox.Window();
    Object.assign(window, { _isWindow: true, _openness: 128, x, width: 40, height: 20 });
    window.addChild(sprite()); layer.addChild(window);
  }
  layer.addChild(sprite());
  const packet = submitOnly(harness, layer);
  assert.deepEqual(calls, [[0, -12, -8], [20, -12, -8]]);
  const kinds = packet.metadata.filter((_, index) => index % 7 === 0);
  assert.deepEqual(kinds, [6, 0, 10, 0, 1, 10, 0, 1, 7, 1]);
  assert.equal(packet.values[2 * 41 + 7], 12);
  assert.equal(packet.values[5 * 41 + 7], 32);
});

test('WindowLayer rejects filter depth overflow before submitting partial drawing', () => {
  const harness = makeHarness(), { sandbox, sprite } = harness;
  const layer = new sandbox.WindowLayer();
  layer.filterArea = { x: 0, y: 0, width: 80, height: 80 };
  layer._maskWindow = () => { throw new Error('a clear cannot target an enclosing buffer'); };
  const window = new sandbox.Window();
  Object.assign(window, { _isWindow: true, _openness: 255, width: 40, height: 40 });
  window.addChild(sprite()); layer.addChild(window); layer.addChild(sprite());
  let root = layer;
  sandbox.nativeSceneFilter = () => ({ groups: [{ kind: 20 }], blur: null });
  for (let depth = 0; depth < 4; ++depth) {
    const parent = new sandbox.PIXI.Container();
    parent._filters = [{}]; parent.addChild(root); root = parent;
  }
  assert.throws(() => sandbox.submitNativeScene(root), /render.filter-depth/);
  assert.equal(harness.submitted.length, 0);
  assert.ok(harness.compatHits.some(hit => hit[0] === 'render.filter-depth'));
});

test('active rectangle mask resolves to a scissor without alpha work', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const masked = sprite();
  const mask = new sandbox.PIXI.Graphics();
  mask.graphicsData = [{ fill: true, fillColor: 0xffffff, fillAlpha: 1,
    lineWidth: 0, holes: [],
    shape: new sandbox.PIXI.Rectangle(4, 4, 40, 30) }];
  mask._localBounds = { x: 4, y: 4, width: 40, height: 30 };
  masked.mask = mask;
  root.addChild(masked);
  const packet = submitOnly(harness, root);
  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 1, alphaMasks: 0 });

  assert.equal(packetNode(packet, 1).flags & 1, 1);
});

function fillMask(harness, mask) {
  const { sandbox } = harness;
  const source = new sandbox.CanvasElement();
  source.width = mask.texture.baseTexture.width;
  source.height = mask.texture.baseTexture.height;
  source.__pmjsContentRevision = 0;
  source._pmjsContentChanged = () => { source.__pmjsContentRevision++; };
  const context = new sandbox.CanvasContext2D(source);
  context.fillStyle = 'white';
  sandbox.NativeHost.canvas.fillRect = () => {};
  mask.texture.baseTexture.source = source;
  sandbox.PMJS.web.canvas.trackMaskFill(context, 0, 0, source.width, source.height,
    'white', () => context.fillRect(0, 0, source.width, source.height));
}

test('proven full-frame Sprite mask resolves to a scissor without alpha work', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const masked = sprite();
  const mask = sprite(100, 92);
  fillMask(harness, mask);
  mask.x = 7;
  mask.y = 25;
  masked.mask = mask;
  root.addChild(masked);
  const packet = submitOnly(harness, root);
  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 1, alphaMasks: 0 });
  assert.equal(packetNode(packet, 1).flags & 1, 1);
  assert.deepEqual(packet.values.slice(1 * 41 + 17, 1 * 41 + 21),
    [7, 25, 107, 117]);
});

test('uncertain Sprite masks retain the alpha-mask path', () => {
  const cases = [
    mask => { mask.texture.baseTexture.source.__pmjsContentRevision++; },
    mask => { mask.alpha = 0.5; },
    mask => { mask.texture.trim = { x: 0, y: 0, width: 100, height: 92 }; },
    mask => { mask.texture.rotate = 2; },
    mask => { mask.x = 0.5; }
  ];
  for (const change of cases) {
    const harness = makeHarness();
    const { sandbox, sprite } = harness;
    const root = new sandbox.PIXI.Container();
    const masked = sprite();
    const mask = sprite(100, 92);
    fillMask(harness, mask);
    change(mask);
    masked.mask = mask;
    root.addChild(masked);
    submitOnly(harness, root);
    assert.deepEqual(harness.counts,
      { filterPlans: 1, rectMasks: 1, alphaMasks: 1 });
  }
});

test('Sprite rectangle masks resolve anchor, negative scale, and another parent branch', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const faceLayer = new sandbox.PIXI.Container();
  const maskLayer = new sandbox.PIXI.Container();
  const masked = sprite();
  const mask = sprite(100, 92);
  fillMask(harness, mask);
  mask.anchor = { x: 0.5, y: 0.5 };
  mask.transform.localTransform = { a: -1, b: 0, c: 0, d: 1, tx: 107, ty: 71 };
  mask.transform.updateLocalTransform = function() {};
  maskLayer.transform.localTransform = { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 20 };
  maskLayer.transform.updateLocalTransform = function() {};
  maskLayer.addChild(mask);
  faceLayer.addChild(masked);
  root.addChild(maskLayer);
  root.addChild(faceLayer);
  masked.mask = mask;
  submitOnly(harness, root);
  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 1, alphaMasks: 0 });
});

test('disabled Sprite rectangle lowering retains the alpha-mask path', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  sandbox.PMJS.optimizations.isEnabled = id => id !== 'scene.solid-sprite-mask-clip';
  const root = new sandbox.PIXI.Container();
  const masked = sprite();
  const mask = sprite(100, 92);
  fillMask(harness, mask);
  masked.mask = mask;
  root.addChild(masked);
  submitOnly(harness, root);
  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 1, alphaMasks: 1 });
});

function directPacket(harness, node, clip, mask) {
  harness.sandbox.__node = node;
  harness.sandbox.__clip = clip || null;
  harness.sandbox.__mask = mask || null;
  const result = vm.runInContext(`(() => {
    nativeSceneCount = 0;
    nativeSceneFilterDepth = 0;
    writeNativeSceneNode(__node, 0xffffffff, __clip, __mask);
    return { count: nativeSceneCount,
      kinds: Array.from(nativeSceneMetadata.slice(0, nativeSceneCount * 7))
        .filter((_, index) => index % 7 === 0),
      metadata: Array.from(nativeSceneMetadata.slice(0, nativeSceneCount * 7)),
      values: Array.from(nativeSceneValues.slice(0, nativeSceneCount * 41)) };
  })()`, harness.sandbox);
  delete harness.sandbox.__node;
  delete harness.sandbox.__clip;
  delete harness.sandbox.__mask;
  return JSON.parse(JSON.stringify(result));
}

test('alpha masks travel as filter markers', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const masked = sprite();
  masked.mask = sprite();
  root.addChild(masked);
  const packet = submitOnly(harness, root);
  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 1, alphaMasks: 1 });
  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 6, 1, 7]);
});

test('nested filter and mask stack both markers', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const nested = sprite();
  nested._filters = [new sandbox.PIXI.filters.BlurFilter(4, 1)];
  const mask = new sandbox.PIXI.Graphics();
  mask.graphicsData = [{ fill: true, fillColor: 0xffffff, fillAlpha: 1,
    lineWidth: 0, holes: [],
    shape: new sandbox.PIXI.Rectangle(0, 0, 40, 30) }];
  mask._localBounds = { x: 0, y: 0, width: 40, height: 30 };
  nested.mask = mask;
  root.addChild(nested);
  const packet = submitOnly(harness, root);

  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 0, alphaMasks: 1 });
  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 6, 6, 1, 7, 7]);
});

test('forced clip and mask thread through traversal', () => {
  const harness = makeHarness();
  const { sprite } = harness;
  const clipped = directPacket(harness, sprite(),
    { left: 1, top: 2, right: 3, bottom: 4 }, null);
  assert.deepEqual(clipped.kinds, [1]);
  assert.equal(clipped.metadata[0 * 7 + 5] & 1, 1);
  assert.deepEqual(
    [clipped.values[17], clipped.values[18], clipped.values[19],
      clipped.values[20]],
    [1, 2, 3, 4]);
  const masked = directPacket(harness, sprite(), null,
    { handle: 555, transform: [1, 0, 0, 1, 5, 6], frame: [0, 0, 4, 4],
      alpha: 0.5, usesRed: true, rotation: 0, size: [4, 4] });
  assert.deepEqual(masked.kinds, [6, 1, 7]);
  assert.equal(masked.metadata[0 * 7 + 2], 555);
});

test('window children render unclipped like stock WindowLayer', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const layer = new sandbox.WindowLayer();
  const dialog = new sandbox.Window();
  dialog._isWindow = true;
  dialog.visible = true;
  dialog._openness = 255;

  dialog._updateCursor = () => {};
  dialog._updateArrows = () => {};
  dialog._updatePauseSign = () => {};
  dialog._updateContents = () => {};
  dialog.width = 400;
  dialog.height = 150;
  dialog.x = 100;
  dialog.y = 400;
  const bust = sprite();
  bust.x = -60;
  bust.y = -220;
  dialog.addChild(bust);
  layer.addChild(dialog);
  const packet = submitOnly(harness, layer);
  const flags = packet.metadata.filter((_, index) => index % 7 === 5);
  assert.ok(flags.length >= 2);
  for (const flag of flags) {
    assert.equal(flag & 1, 0);
  }
});

function trySubmitMaskStage(harness, stage) {
  harness.submitted.length = 0;
  harness.compatHits.length = 0;
  const result = harness.sandbox.submitNativeScene(stage);
  return { ok: result === true, packet: harness.submitted[0] || null,
    hits: harness.compatHits.slice() };
}

function alphaMaskGroups(packet) {
  const groups = [];
  for (let index = 0; index < packet.metadata.length; index += 7) {
    if (packet.metadata[index] === 6 && packet.metadata[index + 4] === 3) {
      groups.push(index / 7);
    }
  }
  return groups;
}

test('nested alpha masks stack without fallback', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container();
  const maskA = maskSprite(harness);
  const maskB = maskSprite(harness);
  stage.addChild(maskA);
  stage.addChild(maskB);
  const outer = sprite();
  outer.mask = maskA;
  stage.addChild(outer);
  const inner = sprite();
  inner.mask = maskB;
  outer.addChild(inner);
  const result = trySubmitMaskStage(harness, stage);
  assert.equal(result.ok, true);
  assert.deepEqual(result.hits, []);
  assert.equal(alphaMaskGroups(result.packet).length, 2);
});

test('rotated mask node stays on the alpha path', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container();
  const mask = maskSprite(harness);
  mask.x = 10;
  mask.y = 20;
  mask.transform.updateLocalTransform = function() {
    this.localTransform = { a: 0, b: 1, c: -1, d: 0, tx: 10, ty: 20 };
  };
  stage.addChild(mask);
  const masked = sprite();
  masked.mask = mask;
  stage.addChild(masked);
  const result = trySubmitMaskStage(harness, stage);
  assert.equal(result.ok, true);
  assert.deepEqual(result.hits, []);
  assert.equal(alphaMaskGroups(result.packet).length, 1);
});

test('mask and blur share one node without fallback', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container();
  const mask = maskSprite(harness);
  stage.addChild(mask);
  const masked = sprite();
  masked.mask = mask;
  masked._filters = [new sandbox.PIXI.filters.BlurFilter(4, 1)];
  stage.addChild(masked);
  const result = trySubmitMaskStage(harness, stage);
  assert.equal(result.ok, true);
  assert.deepEqual(result.hits, []);
  assert.equal(alphaMaskGroups(result.packet).length, 1);
});

test('one mask shared by sibling sprites emits per node', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container();
  const mask = maskSprite(harness);
  stage.addChild(mask);
  const first = sprite();
  first.mask = mask;
  stage.addChild(first);
  const second = sprite();
  second.mask = mask;
  stage.addChild(second);
  const result = trySubmitMaskStage(harness, stage);
  assert.equal(result.ok, true);
  assert.deepEqual(result.hits, []);
  assert.equal(alphaMaskGroups(result.packet).length, 2);
});

test('mask without pixels hides the node, not the frame', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container();
  const empty = new sandbox.PIXI.Sprite(null);
  empty.visible = true;
  stage.addChild(empty);
  const masked = sprite();
  masked.mask = empty;
  stage.addChild(masked);
  const result = trySubmitMaskStage(harness, stage);
  assert.equal(result.ok, true);
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0][0], 'render.mask');
  assert.equal(alphaMaskGroups(result.packet).length, 0);
});

test('rotated window children render unclipped', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const layer = new sandbox.WindowLayer();
  const dialog = new sandbox.Window();
  dialog._isWindow = true;
  dialog.visible = true;
  dialog._openness = 255;
  dialog._updateCursor = () => {};
  dialog._updateArrows = () => {};
  dialog._updatePauseSign = () => {};
  dialog._updateContents = () => {};
  dialog.width = 400;
  dialog.height = 150;
  dialog.x = 100;
  dialog.y = 400;
  dialog.transform.updateLocalTransform = function() {
    this.localTransform = { a: 0, b: 1, c: -1, d: 0, tx: 100, ty: 400 };
  };
  const bust = sprite();
  bust.x = -60;
  bust.y = -220;
  dialog.addChild(bust);
  layer.addChild(dialog);
  const packet = submitOnly(harness, layer);
  const flags = packet.metadata.filter((_, index) => index % 7 === 5);
  assert.ok(flags.length >= 2);
  for (const flag of flags) {
    assert.equal(flag & 1, 0);
  }
  assert.equal(alphaMaskGroups(packet).length, 0);
});

test('rectangular mask with colorMatrix filter preserves scissor and avoids alphaMask', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container();
  const masked = sprite();
  const mask = new sandbox.PIXI.Graphics();
  mask.graphicsData = [{ fill: true, fillColor: 0xffffff, fillAlpha: 1,
    lineWidth: 0, holes: [],
    shape: new sandbox.PIXI.Rectangle(0, 0, 100, 50) }];
  mask._localBounds = { x: 0, y: 0, width: 100, height: 50 };
  masked.mask = mask;

  const matrix = [
    0.5, 0, 0, 0, 0,
    0, 0.5, 0, 0, 0,
    0, 0, 0.5, 0, 0,
    0, 0, 0, 1, 0
  ];
  masked._filters = [new sandbox.PIXI.filters.ColorMatrixFilter(matrix)];
  stage.addChild(masked);
  const packet = submitOnly(harness, stage);

  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 1, alphaMasks: 0 });

  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 6, 1, 7]);

  assert.equal(packet.metadata[1 * 7 + 4], 25);

  assert.equal(packetNode(packet, 2).flags & 1, 1);

  assert.equal(alphaMaskGroups(packet).length, 0);
});

test('rectangular mask with colorMatrix acquiring alpha (m19 !== 0) stays on alphaMask path', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container();
  const masked = sprite();
  const mask = new sandbox.PIXI.Graphics();
  mask.graphicsData = [{ fill: true, fillColor: 0xffffff, fillAlpha: 1,
    lineWidth: 0, holes: [],
    shape: new sandbox.PIXI.Rectangle(0, 0, 100, 50) }];
  mask._localBounds = { x: 0, y: 0, width: 100, height: 50 };
  masked.mask = mask;

  const matrix = [
    1, 0, 0, 0, 0,
    0, 1, 0, 0, 0,
    0, 0, 1, 0, 0,
    0, 0, 0, 1, 0.5
  ];
  masked._filters = [new sandbox.PIXI.filters.ColorMatrixFilter(matrix)];
  stage.addChild(masked);
  const packet = submitOnly(harness, stage);

  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 0, alphaMasks: 1 });

  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 6, 6, 1, 7, 7]);
  assert.equal(alphaMaskGroups(packet).length, 1);
});

test('disjoint clip intersection normalizes to a zero-area clip without rejection', () => {
  const harness = makeHarness();
  const { sprite } = harness;
  const stage = sprite();
  const leftClip = { left: 0, top: 0, right: 50, bottom: 50 };
  const rightClip = { left: 100, top: 100, right: 150, bottom: 150 };
  const intersected = harness.sandbox.nativeIntersectClip(leftClip, rightClip);
  assert.equal(intersected.left, 100);
  assert.equal(intersected.top, 100);
  assert.equal(intersected.right, 100);
  assert.equal(intersected.bottom, 100);

  const packet = directPacket(harness, stage, intersected, null);
  assert.equal(packetNode(packet, 0).flags & 1, 1);
  assert.deepEqual(
    [packet.values[17], packet.values[18], packet.values[19], packet.values[20]],
    [100, 100, 100, 100]);
});
