'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { makeHarness, submitOnly } = require('../helpers/scene-encoder-harness.cjs');

function buildPlainFixture(harness) {
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const inner = new sandbox.PIXI.Container();
  root.addChild(inner);
  inner.addChild(sprite());
  inner.addChild(sprite());
  const deep = new sandbox.PIXI.Container();
  inner.addChild(deep);
  deep.addChild(sprite());
  return root;
}

const EXPECTED_PLAIN_METADATA = [0, 4294967295, 0, 16777215, 0, 0, 0,
  0, 0, 0, 16777215, 0, 0, 0,
  1, 1, 100, 16777215, 0, 0, 0,
  1, 1, 101, 16777215, 0, 0, 0,
  0, 1, 0, 16777215, 0, 0, 0,
  1, 4, 102, 16777215, 0, 0, 0];

const EXPECTED_PLAIN_VALUES = [
  1, 0, 0, 1, 0, 0, 1,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 0, 0, 1, 0, 0, 1,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 0, 0, 1, 0, 0, 1,
  -0, -0, 0, 0, 32, 32, 32, 32,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 0, 0, 1, 0, 0, 1,
  -0, -0, 0, 0, 32, 32, 32, 32,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 0, 0, 1, 0, 0, 1,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 0, 0, 1, 0, 0, 1,
  -0, -0, 0, 0, 32, 32, 32, 32,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

test('plain containers and sprites emit the frozen oracle packet', () => {
  const harness = makeHarness();
  const packet = submitOnly(harness, buildPlainFixture(harness));
  assert.equal(packet.count, 6);
  assert.deepEqual(packet.metadata, EXPECTED_PLAIN_METADATA);
  assert.deepEqual(packet.values, EXPECTED_PLAIN_VALUES);
  assert.deepEqual(harness.counts,
    { filterPlans: 0, rectMasks: 0, alphaMasks: 0 });
  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 0, 1, 1, 0, 1]);
});

test('abandoned scene data cannot leak into reused records with either clear strategy', () => {
  const { sandbox: scene } = makeHarness();
  const local = { a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 6 };
  function writePair() {
    for (const kind of [1, 2]) scene.nativeSceneRecord(0, kind, 7, 0xffffff, 0, local, 1);
  }
  const stride = scene.nativeSceneValueStride;
  const values = scene.nativeSceneValues;
  for (const bulk of [true, false]) {
    scene.PMJS.optimizations.isEnabled = id => id !== 'scene.record-bulk-clear' || bulk;
    scene.resetNativeSceneRecords();
    writePair();
    values.fill(9, 0, 2 * stride);
    scene.resetNativeSceneRecords();
    assert.equal(scene.nativeSceneCount, 0);
    assert.equal(values[stride - 1], bulk ? 0 : 9);
    writePair();
    for (const offset of [0, stride]) {
      assert.deepEqual(Array.from(values.subarray(offset, offset + stride)),
        [1, 0, 0, 1, 5, 6, 1, ...Array(stride - 7).fill(0)]);
    }
  }
});

test('sprite textures accept the shared native raster source capability', () => {
  const harness = makeHarness();
  const { sandbox } = harness;
  const source = {
    width: 40,
    height: 30,
    _nativeCanvas: { handle: 666 },
    _pmjsNativeTextureSource() { return { handle: 777 }; }
  };
  const frame = { x: 0, y: 0, width: 40, height: 30 };
  const texture = { baseTexture: { source, resolution: 1, scaleMode: 0,
      width: 40, height: 30 },
    _frame: frame, frame, orig: frame, trim: null, rotate: 0, width: 40, height: 30 };
  const root = new sandbox.PIXI.Container();
  root.addChild(new sandbox.PIXI.Sprite(texture));

  const packet = submitOnly(harness, root);
  assert.equal(packet.count, 2);
  assert.equal(packet.metadata[7 + 2], 777);
});

test('fixed representation table classifies every leaf without probing', () => {
  const harness = makeHarness();
  const { sandbox } = harness;
  const kinds = vm.runInContext(`({
    container: nativeSceneKind(new PIXI.Container()),
    sprite: nativeSceneKind(new PIXI.Sprite(null)),
    picture: nativeSceneKind(
      Object.assign(new PIXI.Sprite(null), { pluginName: 'picture' })),
    weather: nativeSceneKind(
      Object.assign(new PIXI.Sprite(null), { pluginName: 'weathersprite' })),
    screen: nativeSceneKind(new ScreenSprite()),
    tiling: nativeSceneKind(
      new PIXI.extras.TilingSprite(null, 4, 4)),
    graphics: nativeSceneKind(new PIXI.Graphics()),
    mesh: nativeSceneKind(new PIXI.mesh.Mesh(null)),
    rectLayer: nativeSceneKind({ pointsBuf: [], textures: [] }),
    unknown: nativeSceneKind(
      Object.assign(new PIXI.Sprite(null), { pluginName: 'customPipe' })),
    encoders: [typeof PMJS.pixi4.sceneEncoding.createEmission,
      typeof PMJS.pixi4.sceneEncoding.encode].join(','),
    kinds: PMJS_SCENE_KIND
  })`, sandbox);

  const table = JSON.parse(JSON.stringify(kinds));
  assert.deepEqual(table, { container: 0, sprite: 1, picture: 1, weather: 1,
    screen: 2, tiling: 3, graphics: 4, mesh: 5, rectLayer: 6, unknown: 0,
    encoders: 'function,function',
    kinds: { CONTAINER: 0, SPRITE: 1, SCREEN_SPRITE: 2, TILING_SPRITE: 3,
      GRAPHICS: 4, MESH: 5, RECT_TILE_LAYER: 6 } });
});

test('leaf outputs have independent ownership and reusable outputs discard prior resources', () => {
  const { sandbox, sprite } = makeHarness();
  const encoding = sandbox.PMJS.pixi4.sceneEncoding;
  const first = encoding.createEmission();
  const second = encoding.createEmission();
  const node = sprite();
  encoding.encode(sandbox.PMJS_SCENE_KIND.SPRITE, node, 'sprite', null,
    null, first, 0xff0000, sandbox.nativeSceneSchema);
  encoding.encode(sandbox.PMJS_SCENE_KIND.SPRITE, sprite(), 'sprite', null,
    null, second, 0x00ff00, sandbox.nativeSceneSchema);
  const retained = { resource: second.resource, texture: second.texture, tint: second.tint };
  encoding.encode(sandbox.PMJS_SCENE_KIND.CONTAINER, new sandbox.PIXI.Container(),
    'container', null, null, first, 0xffffff, sandbox.nativeSceneSchema);
  assert.equal(first.kind, 0);
  assert.equal(first.resource, 0);
  assert.equal(first.texture, null);
  assert.equal(first.roundPixelsEligible, false);
  assert.deepEqual({ resource: second.resource, texture: second.texture, tint: second.tint }, retained);
});

test('unknown renderer labels render as containers and log the label', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const custom = sprite();
  custom.pluginName = 'customChaos';
  custom.addChild(sprite());
  root.addChild(custom);
  root.addChild(sprite());
  assert.equal(sandbox.submitNativeScene(root), true);
  assert.equal(harness.submitted.length, 1);
  assert.deepEqual(harness.compatHits,
    [['render.renderer-plugin', 'Sprite:renderer=customchaos:children=1']]);
  assert.deepEqual(harness.submitted[0].metadata.filter((_, index) => index % 7 === 0),
    [0, 0, 1, 1]);
});

test('empty tile layers preserve exact frame accounting without compatibility warnings', () => {
  const harness = makeHarness();
  const { sandbox } = harness;
  const root = new sandbox.PIXI.Container();
  const layer = { pointsBuf: [], textures: [], parent: null,
    visible: true, renderable: true, alpha: 1 };
  root.addChild(layer);
  assert.equal(sandbox.submitNativeScene(root), true);
  assert.deepEqual(harness.compatHits, []);
  sandbox.renderNativeStage(root);
  assert.equal(sandbox.renderNativeStage._framesDegraded || 0, 0);
});

test('nonempty unrealized tile layers still report missing drawing', () => {
  const harness = makeHarness();
  const { sandbox } = harness;
  const root = new sandbox.PIXI.Container();
  root.addChild({ pointsBuf: [0, 0, 0, 0, 16, 16, 0, 0, 0], textures: [],
    visible: true, renderable: true, alpha: 1 });
  assert.equal(sandbox.submitNativeScene(root), true);
  assert.deepEqual(harness.compatHits, [['render.tilemap', 'Object:layer-unrealized']]);
  sandbox.renderNativeStage(root);
  assert.equal(sandbox.renderNativeStage._framesDegraded, 1);
});

test('classifier adds no label reads beyond type resolution', () => {
  const harness = makeHarness();
  const { sandbox } = harness;
  const counts = vm.runInContext(`(() => {
    const plain = new PIXI.Container();
    let pluginValue;
    let typeValue;
    Object.defineProperty(plain, 'pluginName', { configurable: true,
      get() { return pluginValue; }, set(v) { pluginValue = v; } });
    Object.defineProperty(plain, '_pmjsType', { configurable: true,
      get() { return typeValue; }, set(v) { typeValue = v; } });
    let pluginReads = 0;
    let typeReads = 0;
    Object.defineProperty(plain, '__count', { value: 0 });
    const plainPlugin = Object.getOwnPropertyDescriptor(plain, 'pluginName');
    const plainType = Object.getOwnPropertyDescriptor(plain, '_pmjsType');
    Object.defineProperty(plain, 'pluginName', { configurable: true,
      get() { pluginReads++; return plainPlugin.get(); },
      set(v) { plainPlugin.set(v); } });
    Object.defineProperty(plain, '_pmjsType', { configurable: true,
      get() { typeReads++; return plainType.get(); },
      set(v) { plainType.set(v); } });
    const plainKind = nativeSceneKind(plain);
    const plainResult = { pluginReads, typeReads, plainKind };
    const custom = new PIXI.Sprite(null);
    let customPluginReads = 0;
    let customTypeReads = 0;
    Object.defineProperty(custom, 'pluginName', { configurable: true,
      get() { customPluginReads++; return 'customChaos'; } });
    Object.defineProperty(custom, '_pmjsType', { configurable: true,
      get() { customTypeReads++; return undefined; } });
    const customKind = nativeSceneKind(custom);
    return { plainResult, customPluginReads, customTypeReads, customKind };
  })()`, sandbox);
  const result = JSON.parse(JSON.stringify(counts));

  assert.deepEqual(result.plainResult,
    { pluginReads: 1, typeReads: 1, plainKind: 0 });

  assert.equal(result.customPluginReads, 1);
  assert.equal(result.customTypeReads, 0);
  assert.equal(result.customKind, 0);
});

test('tiling, screen, graphics, and mesh leaves emit their packet kinds', () => {
  const harness = makeHarness();
  const { sandbox, sprite, makeTexture } = harness;
  function leafKinds(node) {
    const root = new sandbox.PIXI.Container();
    root.addChild(node);
    return submitOnly(harness, root).metadata
      .filter((_, index) => index % 7 === 0);
  }
  const tiling = new sandbox.PIXI.extras.TilingSprite(
    makeTexture(48, 48), 200, 150);
  assert.deepEqual(leafKinds(tiling), [0, 2]);
  assert.deepEqual(leafKinds(new sandbox.ScreenSprite()), [0, 3]);
  const graphics = new sandbox.PIXI.Graphics();
  graphics.graphicsData = [{ fill: true, fillColor: 0xff0000, fillAlpha: 1,
    lineWidth: 0, holes: [],
    shape: { type: 1, x: 0, y: 0, width: 20, height: 12 } }];
  graphics._localBounds = { x: 0, y: 0, width: 20, height: 12 };
  assert.deepEqual(leafKinds(graphics), [0, 1]);
  assert.deepEqual(leafKinds(new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64))),
    [0, 8]);
  assert.deepEqual(harness.counts,
    { filterPlans: 0, rectMasks: 0, alphaMasks: 0 });
  assert.equal(sprite() instanceof sandbox.PIXI.Sprite, true);
});

test('incompatible scene protocols fail before any submission', () => {
  const changes = [
    host => { host.scene.packetVersion = 29; },
    host => { delete host.scene.schema.nodeFlags; },
    host => { host.scene.schema.version = 29; },
    host => { host.scene.schema.metadataStride = 6; },
    host => { host.scene.schema.valueStride = 40; },
    host => { host.scene.schema.transactionalSubmit = false; },
    host => { host.scene.schema.preparedWorldState = false; },
    ...['clampedTilingSampling', 'atlasTilingSampling', 'floatSpriteUv',
      'repeatSpriteSampling', 'filterCompositeBlend', 'isolatedClearRect'].map(capability =>
      host => { delete host.scene.schema[capability]; }),
    host => { host.scene.schema.floatSpriteUv = false; },
    host => { delete host.scene.schema; },
    host => { delete host.scene; }
  ];
  for (const change of changes) {
    let submissions = 0;
    assert.throws(() => makeHarness({ beforeWriter(sandbox) {
      sandbox.NativeHost.scene.submit = () => { submissions++; };
      change(sandbox.NativeHost);
    } }), /incompatible native scene add-on:.*matching native add-on/);
    assert.equal(submissions, 0);
  }
});

test('scene harnesses keep Pixi prototypes and native submissions separate', () => {
  const first = makeHarness(), second = makeHarness();
  first.sandbox.PIXI.Container.prototype.fixtureMarker = true;
  assert.equal(second.sandbox.PIXI.Container.prototype.fixtureMarker, undefined);
  const stage = new first.sandbox.PIXI.Container();
  stage.addChild(first.sprite());
  first.sandbox.renderNativeStage(stage);
  assert.equal(first.submitted.length, 1);
  assert.equal(second.submitted.length, 0);
});

test('float matrix copies preserve live coefficients and general input fallback', () => {
  const {sandbox, sprite} = makeHarness();
  const node = sprite();
  const values = new Float32Array([.4,.3,.2,.1,-.05, 0,.7,0,0,.1, 0,0,.8,0,0, 0,0,0,1,0]);
  const filter = new sandbox.PIXI.filters.ColorMatrixFilter(values);
  filter.alpha = .6;
  for (const offset of [0,.25]) {
    values[19] = offset;
    const fast = sandbox.nativeSceneFilter(node, [filter]);
    const general = new sandbox.PIXI.filters.ColorMatrixFilter(Array.from(values));
    general.alpha = .6;
    assert.deepEqual(fast, sandbox.nativeSceneFilter(node, [general]));
    assert.equal(fast.groups[0].preservesTransparentBlack, offset === 0);
  }
  assert.equal(sandbox.PMJS.pixi4.floatMatrixCopies(), 2);
  const before = sandbox.PMJS.pixi4.floatMatrixCopies();
  for (const matrix of [new Float64Array(values), new (class extends Float32Array {})(values),
    Object.defineProperty(new Float32Array(values), "length", {value:20})]) {
    filter.matrix = matrix;
    sandbox.nativeSceneFilter(node, [filter]);
    assert.equal(sandbox.PMJS.pixi4.floatMatrixCopies(), before);
  }
  filter.matrix = values;
  values[0] = Infinity;
  sandbox.nativeSceneFilter(node, [filter]);
  assert.equal(sandbox.PMJS.pixi4.floatMatrixCopies(), before);
});
