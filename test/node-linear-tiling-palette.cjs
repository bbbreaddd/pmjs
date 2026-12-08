'use strict';
process.env.PMJS_GRAPHICS_DIAGNOSTICS = '1';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { png } = require('./helpers/png.cjs');
const { spritePacket, drawPacket } = require('./helpers/sparse-palette.cjs');
const native = require(path.resolve(process.argv[2]));
const root = temporaryDirectory('linear-tiling-');
const opaquePixels = Buffer.alloc(47 * 31 * 4);
for (let y = 0; y < 31; y++) for (let x = 0; x < 47; x++) {
  const r = x % 32, g = y * 2, b = r;
  opaquePixels.set([r * 8 + (r >> 2), g * 4 + (g >> 4), b * 8 + (b >> 2), 255], (y * 47 + x) * 4);
}
fs.writeFileSync(path.join(root, 'opaque-prepared.png'), png(47, 31, opaquePixels));
native.initialize({ imagePalettization: true, gameRoot: root, width: 64, height: 48,
  windowTitle: 'Linear tiling storage', imageWarmCacheBytes: 0 });
const pixels = Buffer.alloc(64 * 64 * 4);
for (let i = 0; i < 64 * 64; i++) {
  const c = i % 7, gray = c * 31;
  pixels.set([gray, gray, gray, c * 37], i * 4);
}
const bytes = png(64, 64, pixels);
const reference = native.images.loadBytes(bytes);
const owner = image => native.images.memory(100).largest.find(entry => entry.handle === image.handle);
let comparisons = 0;
try {
  drawPacket(native, spritePacket(native, reference, { mipmap: true }));
  for (const nearest of [false, true]) for (const clamped of [false, true]) for (const offset of [-1.25, 0, 3.375]) {
    const indexed = native.images.loadBytes(bytes);
    try {
      assert.equal(owner(indexed).palette, false, 'images use ordinary texture storage');
      function packet(image) {
        const p = spritePacket(native, image, { nearest, crop: [0.25, 0.5, 48, 36], scale: 0.875 });
        p.metadata[0] = 2;
        p.metadata[5] &= ~(1 << 17);
        if (clamped) p.metadata[5] |= 1 << 15;
        p.values[4] = offset;
        return p;
      }
      assert.deepEqual(drawPacket(native, packet(indexed)), drawPacket(native, packet(reference)),
        'tiling pixels differ from independent ordinary RGBA backing');
      assert.equal(owner(indexed).palette, false, 'tiling does not create indexed storage');
      assert.ok(owner(indexed).gpuBytes >= 64 * 64 * 4, 'ordinary RGBA storage');
      const uploads = native.images.memory().textureUploadBytes;
      drawPacket(native, packet(indexed));
      assert.equal(native.images.memory().textureUploadBytes, uploads, 'stable tiling must not upload again');
      comparisons++;
    } finally { native.images.release(indexed.handle); }
  }
  const opaque = native.images.loadBytes(png(47, 31, opaquePixels));
  const canvas = native.canvas.create(47, 31);
  try {
    native.canvas.writePixels(canvas.handle, 0, 0, 47, 31, opaquePixels);
    for (const nearest of [false, true]) for (const offset of [-1.25, 0, 46.75]) for (const alpha of [1, 0.63]) {
      function packet(image) {
        const p = spritePacket(native, image, { nearest, crop: [offset, 30.75, 64, 48], scale: 0.875 });
        p.metadata[0] = 2;
        p.metadata[5] = (nearest ? 8 : 0) | (1 << 15);
        p.values[6] = alpha;
        return p;
      }
      const before = native.render.stats().clampedTilingDrawCalls;
      const opaqueBefore = native.render.stats().opaqueTilingDrawCalls;
      const actual = drawPacket(native, packet(opaque));
      assert.equal(native.render.stats().opaqueTilingDrawCalls - opaqueBefore, alpha === 1 ? 1 : 0);
      assert.ok(native.render.stats().clampedTilingDrawCalls > before, 'straight tiling uses its specialized shader');
      const after = native.render.stats().clampedTilingDrawCalls;
      assert.deepEqual(actual, drawPacket(native, packet(canvas)), 'opaque straight and premultiplied tiling agree at seams');
      assert.equal(native.render.stats().clampedTilingDrawCalls, after, 'premultiplied sampling keeps the ordinary shader');
      comparisons++;
    }
    function layered(image) {
      const back = spritePacket(native, image, { nearest: false, crop: [46.75, 30.75, 64, 48] });
      back.metadata[0] = 2; back.metadata[5] = 1 << 15; back.values[6] = 1;
      const front = spritePacket(native, canvas, { nearest: false, crop: [0, 0, 24, 20] });
      const metadata = new Uint32Array(back.metadata.length + front.metadata.length);
      const values = new Float32Array(back.values.length + front.values.length);
      metadata.set(back.metadata); metadata.set(front.metadata, back.metadata.length);
      values.set(back.values); values.set(front.values, back.values.length);
      return { metadata, values, count: 2 };
    }
    const source = 'opaque-prepared.png';
    const page = Buffer.alloc(49 * 33 * 4);
    for (let y = 0; y < 33; y++) for (let x = 0; x < 49; x++) {
      const from = (Math.min(30, Math.max(0, y - 1)) * 47 + Math.min(46, Math.max(0, x - 1))) * 4;
      opaquePixels.copy(page, (y * 49 + x) * 4, from, from + 4);
    }
    fs.writeFileSync(path.join(root, 'opaque-page.png'), png(49, 33, page));
    assert.equal(native.assets.installPrepared([{ source, directory: root,
      sourceIdentity: native.assets.sourceIdentity(source),
      descriptor: { version: 1, width: 47, height: 31, halo: 1,
        pages: [{ path: 'opaque-page.png', width: 49, height: 33 }],
        cells: [{ rect: [0, 0, 47, 31], crop: [0, 0, 47, 31],
          atlas: [1, 1, 47, 31], page: 0, fill: [0, 0, 0, 0] }] } }]), 1);
    const prepared = native.images.load(source);
    try {
      const beforePrepared = native.render.stats().opaqueTilingDrawCalls;
      assert.deepEqual(drawPacket(native, layered(prepared)), drawPacket(native, layered(canvas)),
        'fresh prepared storage preserves opaque tiling pixels');
      assert.equal(native.render.stats().opaqueTilingDrawCalls - beforePrepared, 1,
        'prepared texture opacity needs no separate pixel inspection');
    } finally { native.images.release(prepared.handle); }
    const referenceLayers = drawPacket(native, layered(canvas));
    const beforeLayers = native.render.stats().opaqueTilingDrawCalls;
    assert.deepEqual(drawPacket(native, layered(opaque)), referenceLayers,
      'opaque tiling restores blending before translucent sprites');
    assert.equal(native.render.stats().opaqueTilingDrawCalls - beforeLayers, 1);
  } finally {
    native.images.release(opaque.handle);
    native.canvas.release(canvas.handle);
  }
  console.log(JSON.stringify({ comparisons }));
} finally {
  native.images.release(reference.handle); native.runtime.quit();
}
