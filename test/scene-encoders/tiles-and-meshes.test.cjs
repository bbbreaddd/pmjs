'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { makeHarness, packetNode, preparedHarness, submitOnly } =
  require('../helpers/scene-encoder-harness.cjs');

function setTriangleBitmap(sandbox, mesh, values, options = {}) {
  sandbox.PMJS.plugins.mpp.setTriangleBitmap(mesh, {
    points: [values.slice(0,2), values.slice(2,4), values.slice(4,6)], sourceBounds: values.slice(6,10),
    stroke: { color: values.slice(10,13), alpha: values[13], width: values[14], miterLimit: values[15] },
    strokeSamples: 0, clipCoverage: 'area', ...options
  });
}

test('blank tile retains its canvas owner for later layer compilations', () => {
  const { sandbox } = makeHarness();
  const handle = sandbox.nativeBlankTile();
  assert.ok(handle);
  assert.ok(sandbox.nativeBlankTileCanvas);
  assert.equal(sandbox.nativeBlankTileCanvas._ensureNativeCanvas().handle, handle);
  assert.equal(sandbox.nativeBlankTile(), handle);
});

test('picture tiling includes anchor UVs while ordinary tiling keeps its explicit anchor mode', () => {
  const harness = makeHarness(), { sandbox, makeTexture } = harness;
  class PictureTilingSprite extends sandbox.PIXI.extras.TilingSprite {}
  sandbox.PIXI.extras.PictureTilingSprite = PictureTilingSprite;
  for (const [SpriteType, respectAnchor, expectedX, expectedY] of [
    [PictureTilingSprite, false, -816, -624],
    [sandbox.PIXI.extras.TilingSprite, false, -408, -312],
    [sandbox.PIXI.extras.TilingSprite, true, -816, -624],
  ]) {
    const stage = new sandbox.PIXI.Container();
    const node = new SpriteType(makeTexture(816, 624), 816, 624);
    Object.assign(node.anchor, { x: 0.5, y: 0.5 });
    node.x = 408; node.y = 312; node.origin = { x: -408, y: -312 };
    node.uvRespectAnchor = respectAnchor;
    stage.addChild(node);
    const packet = submitOnly(harness, stage);
    assert.deepEqual(packet.values.slice(41 + 9, 41 + 13), [expectedX, expectedY, 816, 624]);
    assert.deepEqual(packet.values.slice(41 + 7, 41 + 9), [-408, -312]);
    assert.deepEqual(node.anchor, { x: 0.5, y: 0.5 });
    assert.equal(node.uvRespectAnchor, respectAnchor);
  }
});

test('tiled origins use the prepared rounding and sampling scale, including mirrored sampling', () => {
  const harness = makeHarness(), { sandbox, makeTexture } = harness;
  for (const scale of [2, -2]) {
    const stage = new sandbox.PIXI.Container();
    const node = new sandbox.PIXI.extras.TilingSprite(makeTexture(16, 12), 32, 24);
    node.origin = { x: 0.5, y: -0.5 };
    node.tileScale = { x: scale, y: scale };
    stage.addChild(node);
    const packet = submitOnly(harness, stage);
    assert.equal(Math.abs(packet.values[41 + 9]), 0);
    assert.equal(packet.values[41 + 10], -1 / scale);
    assert.deepEqual(packet.values.slice(41 + 11, 41 + 13), [32 / scale, 24 / scale]);
    assert.equal(node.origin.x, 0.5);
    assert.equal(node.origin.y, -0.5);
  }
});

test('tiling prepares pivot sampling and retains finite small scales', () => {
  const harness = makeHarness(), { sandbox, makeTexture } = harness;
  const root = new sandbox.PIXI.Container();
  const node = new sandbox.PIXI.extras.TilingSprite(makeTexture(4, 4), 20, 16);
  node.tileScale = { x: 2, y: 0.5 };
  node.tileTransform.pivot = { x: 1.5, y: 2 };
  root.addChild(node);
  assert.deepEqual(submitOnly(harness, root).values.slice(41 + 9, 41 + 13), [1.5, 2, 10, 32]);
  node.tileScale.x = 1 / 1048576;
  assert.deepEqual(submitOnly(harness, root).values.slice(41 + 9, 41 + 13), [1.5, 2, 20971520, 32]);
  assert.equal(node.tileScale.x, 1 / 1048576);
  assert.deepEqual(node.tileTransform.pivot, { x: 1.5, y: 2 });
});

test('undefined tiling sampling collapses UVs and preserves visible children', () => {
  for (const scale of [NaN, Infinity, 1e-40]) {
    const harness = makeHarness(), { sandbox, makeTexture, sprite } = harness;
    const root = new sandbox.PIXI.Container();
    const node = new sandbox.PIXI.extras.TilingSprite(makeTexture(4, 4), 20, 16);
    node.tileScale.x = scale; node.addChild(sprite()); root.addChild(node);
    const packet = submitOnly(harness, root);
    assert.deepEqual(packet.metadata.filter((_, i) => i % 7 === 0), [0, Number.isFinite(scale) ? 0 : 2, 1]);
    assert.ok(packet.values.every(Number.isFinite));
    if (!Number.isFinite(scale)) assert.deepEqual(packet.values.slice(41 + 9, 41 + 13), [0, 0, 0, 0]);
    assert.ok(Object.is(node.tileScale.x, scale));
  }
});

test('tiling reports rotated sampling and custom clamps without losing children', () => {
  for (const setup of [node => { node.tileTransform.rotation = 0.25; },
    node => { node.uvTransform = { clampMargin: 0, clampOffset: 0 }; }]) {
    const harness = makeHarness(), { sandbox, makeTexture, sprite } = harness;
    const root = new sandbox.PIXI.Container();
    const node = new sandbox.PIXI.extras.TilingSprite(makeTexture(4, 4), 20, 16);
    setup(node); node.addChild(sprite()); root.addChild(node);
    assert.equal(sandbox.submitNativeScene(root), true);
    const packet = harness.submitted[0];
    assert.deepEqual(packet.metadata.filter((_, i) => i % 7 === 0), [0, 0, 1]);
    assert.equal(harness.compatHits.length, 1);
    assert.match(harness.compatHits[0][0], /^render.tiling-/);
  }
});

test('tiling clamps NPOT and cropped repeats while preserving full POT repeat sampling', () => {
  const harness = makeHarness(), { sandbox, makeTexture } = harness;
  for (const [width, height, cropped, expected] of [[4, 4, false, 0], [3, 5, false, 32768], [4, 4, true, 32768]]) {
    const texture = makeTexture(width, height);
    if (cropped) texture._frame.width = 3;
    // Crop rasterization is covered by real-addon rendering fixtures.
    if (cropped) sandbox.ensureNativeTilingTexture = () => ({ handle: 300, resolution: 1 });
    const root = new sandbox.PIXI.Container();
    root.addChild(new sandbox.PIXI.extras.TilingSprite(texture, 20, 16));
    const packet = submitOnly(harness, root);
    assert.equal(packet.metadata[7 + 5] & 32768, expected);
  }
});

test('untrimmed atlas tiling retains the live base image and leaves cropped variants separate', () => {
  const harness = makeHarness(), { sandbox, makeTexture } = harness;
  sandbox.NativeHost.scene.schema.atlasTilingSampling = true;
  const texture = makeTexture(8, 8);
  texture._frame = texture.frame = { x: 2, y: 2, width: 3, height: 3 };
  texture.orig = { x: 0, y: 0, width: 3, height: 3 };
  texture.width = texture.height = 3;
  const root = new sandbox.PIXI.Container();
  const node = root.addChild(new sandbox.PIXI.extras.TilingSprite(texture, 20, 16));
  const first = submitOnly(harness, root);
  assert.ok(first.metadata[7 + 5] & 1048576);
  assert.equal(first.metadata[7 + 2], texture.baseTexture.source._nativeImage.handle);
  assert.equal(texture.__pmjsTilingCanvas, undefined);
  // Replacement and reframing are read at submission, without a crop-cache revision.
  texture.baseTexture.source._nativeImage.handle = 900;
  texture._frame.x = 3;
  const replaced = submitOnly(harness, root);
  assert.equal(replaced.metadata[7 + 2], 900);
  assert.equal(replaced.values[41 + 34], 3 / 8);
  assert.equal(texture.__pmjsTilingCanvas, undefined);
  assert.deepEqual(node.tileScale, { x: 1, y: 1 });
  sandbox.ensureNativeTilingTexture = () => ({ handle: 300, resolution: 1 });
  for (const variant of [{ rotate: 2 }, { trim: { x: 0, y: 0, width: 3, height: 3 } },
    { orig: { x: 0, y: 0, width: 4, height: 4 } }]) {
    node.texture = { ...texture, ...variant };
    const cropped = submitOnly(harness, root);
    assert.equal(cropped.metadata[7 + 5] & 1048576, 0);
    assert.equal(cropped.metadata[7 + 2], 300);
  }
});

test('ordinary Pixi meshes upload live vertex changes without revision counters', () => {
  const harness = makeHarness();
  const { sandbox, makeTexture } = harness;
  const uploads = [], released = [];
  sandbox.NativeHost.render.createMesh = function(_image, vertices) {
    uploads.push(vertices);
    return 500 + uploads.length;
  };
  sandbox.NativeHost.render.releaseMesh = function(handle) { released.push(handle); };
  const root = new sandbox.PIXI.Container();
  const mesh = new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64));
  root.addChild(mesh);
  submitOnly(harness, root);
  mesh.vertices[0] = 17;
  submitOnly(harness, root);
  mesh.vertices = new Float32Array([23, 0, 10, 0, 0, 10]);
  submitOnly(harness, root);
  assert.deepEqual(uploads.map(vertices => vertices[0]), [0, 17, 23]);
  assert.deepEqual(released, [501, 502]);
  assert.equal(mesh.dirty, 0);
  assert.equal(mesh.indexDirty, 0);

});

test('PMJS mesh post-tint overlay changes scene state on ordinary meshes', () => {
  const harness = makeHarness();
  const { sandbox, makeTexture } = harness;
  const root = new sandbox.PIXI.Container();
  const mesh = new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64));
  mesh._blendColor = [255, 64, 0, 128];
  root.addChild(mesh);
  assert.equal(submitOnly(harness, root).metadata[7 + 5] & 512, 0);
  sandbox.PMJS.pixi4.setMeshPostTintOverlay(mesh, [255, 64, 0, 128]);
  const packet = submitOnly(harness, root);
  assert.equal(packet.metadata[7 + 5] & 512, 512);
  assert.equal(packet.metadata[7 + 5] & 16, 0);
  const overlay = packet.values.slice(41 + 37, 41 + 41);
  assert.equal(overlay[0], 1);
  assert.ok(Math.abs(overlay[1] - 64 / 255) < 0.000001);
  assert.equal(overlay[2], 0);
  assert.ok(Math.abs(overlay[3] - 128 / 255) < 0.000001);
  sandbox.PMJS.pixi4.setMeshPostTintOverlay(mesh, [255, 64, 0, 64]);
  const next = submitOnly(harness, root);
  assert.ok(Math.abs(next.values[41 + 40] - 64 / 255) < 0.000001);
});

test('Pixi mesh draw modes keep strip and independent triangles distinct', () => {
  const harness = makeHarness();
  const { sandbox, makeTexture } = harness;
  const modes = [];
  sandbox.NativeHost.render.createMesh = function(_image, _vertices, _uvs,
      _indices, drawMode) {
    modes.push(drawMode);
    return 500 + modes.length;
  };
  const root = new sandbox.PIXI.Container();
  const strip = new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64));
  strip.drawMode = sandbox.PIXI.mesh.Mesh.DRAW_MODES.TRIANGLE_MESH;
  const triangles = new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64));
  triangles.drawMode = sandbox.PIXI.mesh.Mesh.DRAW_MODES.TRIANGLES;
  root.addChild(strip);
  root.addChild(triangles);
  submitOnly(harness, root);
  assert.deepEqual(modes, [0, 1]);
});

test('rect tile layers bypass rejection with retained records', () => {
  const harness = makeHarness();
  const { sandbox, makeTexture } = harness;
  sandbox.PIXI.tilemap.TileRenderer = { SCALE_MODE: sandbox.PIXI.SCALE_MODES.NEAREST };
  const parent = new sandbox.PIXI.Container();
  parent.animationFrame = 1;
  parent._tileWidth = 48;
  parent._tileHeight = 48;
  const layer = { pointsBuf: new Array(18).fill(0), textures: [makeTexture(32, 32)],
    parent, visible: false, renderable: false, alpha: 0 };
  const root = new sandbox.PIXI.Container();
  root.addChild(parent);
  parent.addChild(layer);
  const packet = submitOnly(harness, root);

  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 0, 4]);
  assert.equal(packetNode(packet, 2).flags & 8, 8);
  sandbox.PIXI.tilemap.TileRenderer.SCALE_MODE = sandbox.PIXI.SCALE_MODES.LINEAR;
  assert.equal(submitOnly(harness, root).metadata[2 * 7 + 5] & 8, 0);
});

test('prepared tile windows inherit the composite transform and retain animated draw order', () => {
  const harness = preparedHarness(), { sandbox } = harness;
  class CompositeRectTileLayer extends sandbox.PIXI.Container {}
  class RectTileLayer extends sandbox.PIXI.Container {}
  Object.assign(sandbox.PIXI.tilemap, {
    CompositeRectTileLayer, RectTileLayer,
    TileRenderer: { SCALE_MODE: sandbox.PIXI.SCALE_MODES.NEAREST }
  });
  const root = new sandbox.PIXI.Container();
  const composite = new CompositeRectTileLayer();
  const rect = new RectTileLayer();
  const animated = {parent: composite};
  Object.assign(root, {x: 8, alpha: 0.5});
  Object.assign(composite, {x: 15, y: 21, alpha: 0.5, layerId: 1, texPerChild: 4});
  Object.assign(rect, {x: 7, alpha: 0.5});
  root.addChild(composite);
  composite.addChild(rect);
  const layers = new Map([[rect, {layer: composite, handle: 10, animatedLayer: animated}],
    [animated, {handle: 11}]]);
  sandbox.PMJS.pixi4.tileWindow = layer => layers.get(layer);

  sandbox.renderNativeStage(root, undefined, 1, false, false, null, {screen: true, worldState: 'pixi'});
  const fast = harness.submitted.at(-1);
  assert.equal(fast.count, 3);
  assert.deepEqual([1, 2].map(i => packetNode(fast, i)).map(node =>
    [node.kind, node.parent, node.resource, node.x, node.y, node.alpha]),
  [[4, 0, 10, 23, 21, 0.25], [4, 0, 11, 23, 21, 0.25]]);

  // Offscreen captures continue to emit the composite as a separate record.
  sandbox.renderNativeStage(root, undefined, 1, false, false, null, {worldState: 'pixi'});
  const ordinary = harness.submitted.at(-1);
  assert.equal(ordinary.count, 4);
  assert.equal(packetNode(ordinary, 2).parent, 1);
  assert.equal(packetNode(ordinary, 3).parent, 1);
});

test('priority rows use the ordinary renderer after a middle tile or render hook changes', () => {
  const harness = preparedHarness(), { sandbox, makeTexture } = harness;
  class RectTileLayer extends sandbox.PIXI.Container {}
  Object.assign(sandbox.PIXI.tilemap, {
    RectTileLayer, TileRenderer: { SCALE_MODE: sandbox.PIXI.SCALE_MODES.NEAREST }
  });
  const root = new sandbox.PIXI.Container();
  root._priorityTiles = [];
  const textures = [makeTexture(32, 32)];
  const rows = [0, 1, 2].map(i => {
    const row = Object.assign(new sandbox.PIXI.Container(), { y: i * 16, spriteId: i });
    row.tile = Object.assign(new RectTileLayer(), {
      textures, visible: false, pointsBuf: [0, 0, 0, -16, 16, 16, 0, 0, 0]
    });
    row.addChild(row.tile);
    root.addChild(row);
    return row;
  });
  sandbox.PMJS.pixi4.priorityTileRows = new WeakMap([[root, { nodes: new Set(rows), groups: new Map() }]]);
  const uploads = [];
  const upload = sandbox.NativeHost.render.createTileLayer;
  sandbox.NativeHost.render.createTileLayer = (points, images) => {
    uploads.push(Array.from(points));
    return upload(points, images);
  };
  const render = () => {
    sandbox.renderNativeStage(root, undefined, 1, false, false, null, {screen: true, worldState: 'pixi'});
    return harness.submitted.at(-1);
  };
  assert.equal(render().count, 2);
  assert.equal(uploads[0].length, 27);
  render();
  assert.equal(uploads.length, 1);

  rows[1].tile.pointsBuf[0] = 13;
  assert.ok(render().count > 2);
  assert.ok(uploads.slice(1).some(points => points[0] === 13));

  rows[1].tile.pointsBuf[0] = 0;
  rows[1].tile.renderWebGL = function customRender() {};
  assert.throws(render, /render\.render-method/);
});

test('retained triangle material leaves scene fields available and can be cleared', () => {
  const harness = makeHarness();
  const { sandbox, makeTexture } = harness;
  const root = new sandbox.PIXI.Container();
  const mesh = new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64));
  const paint = [0, 0, 12, 0, 0, 12, -2, -2, 14, 14, 1, 1, 1, 0.5, 4, 10];
  setTriangleBitmap(sandbox, mesh, paint);
  sandbox.PMJS.pixi4.retainMeshGeometry(mesh);
  root.addChild(mesh);
  const first = submitOnly(harness, root);
  assert.equal(first.metadata[12] & 1024, 0);
  assert.equal(mesh._pmjsMppTriangleBitmap.length, 30);
  const resource = first.metadata[9];
  sandbox.PMJS.pixi4.setMeshPostTintOverlay(mesh, [255, 0, 0, 128]);
  const flashed = submitOnly(harness, root);
  assert.equal(flashed.metadata[9], resource);
  assert.equal(flashed.metadata[12] & (1024 | 512), 512);
  sandbox.PMJS.plugins.mpp.setTriangleBitmap(mesh, null);
  assert.equal(mesh._pmjsMppTriangleBitmap, undefined);
  const cleared = submitOnly(harness, root);
  assert.notEqual(cleared.metadata[9], resource);
  assert.throws(() => setTriangleBitmap(sandbox, mesh, [NaN]), /finite points/);
});

test('MV bitmap flash retains its material and rejects ambiguous generic overlays', () => {
  const harness = makeHarness();
  const { sandbox, makeTexture } = harness;
  const root = new sandbox.PIXI.Container();
  const mesh = new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64));
  sandbox.PMJS.pixi4.retainMeshGeometry(mesh);
  root.addChild(mesh);
  sandbox.PMJS.mv.setBitmapMeshBlend(mesh, [0, 0, 0, 0], [2, 3, 15, 20]);
  const first = submitOnly(harness, root);
  sandbox.PMJS.mv.setBitmapMeshBlend(mesh, [255, 0, 0, 128]);
  const flashed = submitOnly(harness, root);
  assert.equal(flashed.metadata[9], first.metadata[9]);
  assert.equal(flashed.metadata[12] & (512 | 16384), 16384);
  assert.throws(() => sandbox.PMJS.pixi4.setMeshPostTintOverlay(mesh, [255, 0, 0, 128]), /MV blend operation/);
  sandbox.PMJS.mv.setBitmapMeshBlend(mesh, null);
  const cleared = submitOnly(harness, root);
  assert.equal(cleared.metadata[12] & 512, 0);
  assert.equal(cleared.metadata[9], first.metadata[9]);
});

test('Pixi owns exactly one specialized mesh material claim', () => {
  const { sandbox, makeTexture } = makeHarness();
  const mesh = new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64));
  const paint = [0, 0, 12, 0, 0, 12, -2, -2, 14, 14, 1, 1, 1, 0.5, 4, 10];
  setTriangleBitmap(sandbox, mesh, paint);
  assert.equal(sandbox.PMJS.pixi4.meshNativeMaterialOwner(mesh), 'mpp-triangle-bitmap');
  assert.throws(() => sandbox.PMJS.mv.setBitmapMeshBlend(mesh, [255, 0, 0, 128],
    [2, 3, 15, 20]), /owned by mpp-triangle-bitmap/);
  assert.equal(sandbox.PMJS.mv.hasBitmapMesh(mesh), false, 'rejected MV claim leaves no MV state');
  sandbox.PMJS.plugins.mpp.setTriangleBitmap(mesh, null);
  assert.equal(sandbox.PMJS.pixi4.meshNativeMaterialOwner(mesh), null);
  sandbox.PMJS.mv.setBitmapMeshBlend(mesh, [255, 0, 0, 128], [2, 3, 15, 20]);
  assert.equal(sandbox.PMJS.pixi4.meshNativeMaterialOwner(mesh), 'mv-bitmap');
  assert.throws(() => setTriangleBitmap(sandbox, mesh, paint), /owned by mv-bitmap/);
  assert.throws(() => sandbox.PMJS.plugins.mpp.setTriangleBitmap(mesh, null), /owned by mv-bitmap/);
  assert.equal(mesh._pmjsMppTriangleBitmap, undefined, 'rejected MPP claim leaves no MPP state');
  assert.throws(() => sandbox.PMJS.pixi4.setMeshNativeMaterial(mesh, 'unknown', {}), /Unknown mesh material owner/);
});

test('MPP clearing delegates texture validation and resolution to Pixi', () => {
  const { sandbox } = makeHarness();
  const calls = [];
  sandbox.NativeHost.plugins.mpp.clearBackgroundTriangles = (...args) => calls.push(args);
  const texture = { baseTexture: { __pmjsGpuGenerated: true, __pmjsPremultiplied: true,
    source: { _nativeImage: { handle: 91 } } } };
  const shared = { baseTexture: texture.baseTexture };
  const points = [0, 0, 4, 0, 0, 4];
  sandbox.PMJS.plugins.mpp.clearBackground(texture, points);
  sandbox.PMJS.plugins.mpp.clearBackground(shared, points);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 91);
  assert.deepEqual(Array.from(calls[0][1]), points);
  assert.equal(calls[0][3].length, 6);
  for (const invalid of [null, {}, { baseTexture: { source: texture.baseTexture.source } }]) {
    assert.throws(() => sandbox.PMJS.plugins.mpp.clearBackground(invalid, points), /premultiplied GPU-generated/);
  }
  delete texture.baseTexture.source._nativeImage;
  assert.throws(() => sandbox.PMJS.plugins.mpp.clearBackground(shared, points), /live native texture/);
  assert.equal(calls.length, 2, 'invalid resource ownership never reaches native mutation');
});

test('background fill is explicit per scene submission and never persists into offscreen encoding', () => {
  const harness = makeHarness();
  const root = new harness.sandbox.PIXI.Container();
  harness.sandbox.submitNativeScene(root, 0);
  assert.equal(harness.submitted[0].metadata[0], 3, 'black screen clear is an opaque fill');
  harness.sandbox.submitNativeScene(root);
  assert.equal(harness.submitted[1].metadata[0], 0, 'offscreen submission starts with content');
  harness.sandbox.submitNativeScene(root, 0x102030);
  assert.equal(harness.submitted[2].metadata[0], 3, 'following screen can explicitly clear');
  assert.equal(harness.submitted[2].metadata[3], 0x102030);
});

test('triangle stroke coverage is retained material state with validated sample count', () => {
  const { sandbox, makeTexture } = makeHarness();
  const mesh = new sandbox.PIXI.mesh.Mesh(makeTexture(64, 64));
  const paint = [0, 0, 12, 0, 0, 12, -2, -2, 14, 14, 1, 1, 1, 0.5, 4, 10];
  setTriangleBitmap(sandbox, mesh, paint);
  const bevels = mesh._pmjsMppTriangleBitmap[29];
  setTriangleBitmap(sandbox, mesh, paint, { strokeSamples: 4 });
  assert.equal(mesh._pmjsMppTriangleBitmap[29], bevels | 8);
  assert.equal(mesh._pmjsMppTriangleBitmap.length, 30);
  setTriangleBitmap(sandbox, mesh, paint, { strokeSamples: 0 });
  assert.equal(mesh._pmjsMppTriangleBitmap[29], bevels);
  setTriangleBitmap(sandbox, mesh, paint,
    { strokeSamples: 4, clipCoverage: 'canvas-crop' });
  assert.equal(mesh._pmjsMppTriangleBitmap[29], bevels | 24);
  for (const clipCoverage of ['unknown', null, '']) {
    assert.throws(() => setTriangleBitmap(sandbox, mesh, paint, { clipCoverage }),
      /Triangle clip coverage/);
  }
  for (const strokeSamples of [2, NaN, null]) {
    assert.throws(() => setTriangleBitmap(sandbox, mesh, paint, { strokeSamples }),
      /Triangle stroke samples/);
  }
});

test('animated tile subsets stay adjacent to their static layer in the scene packet', () => {
  const harness = makeHarness();
  const { sandbox, makeTexture } = harness;
  sandbox.PIXI.tilemap.TileRenderer = { SCALE_MODE: sandbox.PIXI.SCALE_MODES.NEAREST };
  const root = new sandbox.PIXI.Container();
  const parent = new sandbox.PIXI.Container();
  root.addChild(parent);
  const layer = { pointsBuf: [], textures: [makeTexture(32, 32)], parent };
  const animatedLayer = { pointsBuf: [0, 0, 0, 0, 16, 16, 0, 0, 0], textures: layer.textures, parent };
  parent.children.push(layer);
  sandbox.PMJS.pixi4.tileWindow = node => node === layer ? { handle: 900, animatedLayer } : null;
  const packet = submitOnly(harness, root);
  const kinds = packet.metadata.filter((_, index) => index % 7 === 0);
  assert.deepEqual(kinds, [0, 0, 4, 4]);
  assert.equal(packet.metadata[2 * 7 + 2], 900);
  assert.notEqual(packet.metadata[3 * 7 + 2], 900);
});

test('qualified map stages use the guest tile transform and keep explicit planning available', () => {
  const h = preparedHarness(), s = h.sandbox;
  const root = new s.PIXI.Container(), spriteset = root.addChild(new s.PIXI.Container());
  const tilemap = spriteset.addChild(new s.PIXI.Container());
  root._spriteset = spriteset;
  spriteset._tilemap = tilemap;
  tilemap.addChild(h.sprite());
  let guest = 0, native = 0;
  const stock = tilemap.updateTransform;
  tilemap.updateTransform = function() { guest++; return stock.call(this); };
  s.pmjsPixiRenderPreflight.registerTransformPreparation(tilemap.updateTransform, () => { native++; }, () => true, true);
  let reviewed = true;
  s.pmjsPixiRenderPreflight.registerGuestMapTransforms(stage => reviewed && stage === root);

  s.renderNativeStage(root);
  assert.equal(s.PMJS.pixi4.getStageRenderState(root).transformTraversal, 'guest-map');
  assert.deepEqual([guest, native], [1, 0]);
  s.renderNativeStage(root, undefined, 1, false, false, null, { worldState: 'native' });
  assert.equal(s.PMJS.pixi4.getStageRenderState(root).transformTraversal, 'plan');
  assert.deepEqual([guest, native], [1, 1]);
  assert.deepEqual(h.submitted[0], h.submitted[1]);

  reviewed = false;
  s.renderNativeStage(root);
  assert.equal(s.PMJS.pixi4.getStageRenderState(root).transformTraversal, 'plan');
  reviewed = true;
  tilemap.updateTransform = stock;
  s.renderNativeStage(root);
  assert.equal(s.PMJS.pixi4.getStageRenderState(root).transformTraversal, 'plan');
});
