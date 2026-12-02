'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const root = temporaryDirectory('sprite-gray-tone-');
const { png } = require('./helpers/png.cjs');
const bytes = new Uint8ClampedArray(16 * 16 * 4);
for (let pixel = 0; pixel < 256; pixel++) {
  const red = (pixel * 73 + 41) % 256;
  const monochrome = pixel % 2 === 0 || pixel === 255;
  bytes.set([red, monochrome ? red : (pixel * 31 + 11) % 256,
    monochrome ? red : (pixel * 137 + 81) % 256, pixel], pixel * 4);
}
for (let y = 8; y < 16; y++) for (let x = 8; x < 16; x++) {
  if (x < 10 || x >= 14 || y < 10 || y >= 14) bytes.fill(0, (y * 16 + x) * 4, (y * 16 + x) * 4 + 4);
}
fs.writeFileSync(path.join(root, 'source.png'), png(16, 16, Buffer.from(bytes)));
const { createHostContext } = require('./helpers/mz-host-context.cjs');
const native = require(path.resolve(process.argv[2]));
native.initialize({ gameRoot: root, assetRoot: '', width: 16, height: 16, windowTitle: 'sprite grayscale tone' });
native.render.configurePixiFragmentPrecision('highp');
native.render.setClearColor(0, 0, 0, 0);
async function main() {
try {
  const context = createHostContext(native, { graphics: false });
  const source = context.document.createElement('canvas'); source.width = source.height = 16;
  source.getContext('2d').putImageData(new context.ImageData(bytes, 16, 16), 0, 0);
  const directory = path.join(root, 'prepared'); fs.mkdirSync(directory);
  const descriptor = await native.assets.processImage('source.png', directory, { grid: [2, 2], backdrop: [0, 0, 0, 0] });
  assert.ok(descriptor);
  native.assets.installPrepared([{ source: 'source.png', directory, descriptor,
    sourceIdentity: native.assets.sourceIdentity('source.png') }]);
  const prepared = await native.images.loadAsync('source.png');
  native.beginFrame();
  const cacheBefore = native.images.memory(0).preparedRegionCacheBytes;
  assert.equal(native.images.prepareGrayFrames(prepared.handle, [[0, 0, 8, 8], [8, 8, 8, 8]], -17), 2);
  assert.equal(native.images.memory(0).preparedRegionCacheBytes - cacheBefore, 2 * 8 * 8 * 2,
    'grayscale variants account for two stored channels per pixel');
  const builds = native.images.memory(0).preparedColorFrameBuilds;
  assert.equal(native.images.prepareGrayFrames(prepared.handle, [[0, 0, 8, 8], [8, 8, 8, 8]], -17), 2);
  assert.equal(native.images.memory(0).preparedColorFrameBuilds, builds, 'preparation reuses existing variants');
  assert.equal(native.images.prepareGrayFrames(source._nativeCanvas.handle, [[0, 0, 8, 8]], -17), 0);
  assert.equal(native.images.prepareGrayFrames(prepared.handle, [[0, 0, 16384, 16384]], -17), 0);
  assert.throws(() => native.images.prepareGrayFrames(prepared.handle, [[0, 0, -8, 8]], -17), /invalid grayscale frame/);
  assert.throws(() => native.images.prepareGrayFrames(prepared.handle, [[0, 0, 8, 8]], -17.5), /invalid grayscale offset/);
  native.renderScene();
  const schema = native.scene.schema;
  function draw(handle, offset, gray, nearest, alpha, packed, cropped, scale) {
    const colorByte = Math.round(alpha * 255), alphaByte = Math.floor(alpha * 255);
    const tint = packed ? ((alphaByte << 24) | (colorByte << 16) | (colorByte << 8) | colorByte) >>> 0 : 0xffffff;
    const metadata = new Uint32Array([1, 0xffffffff, handle, tint, 0,
      (gray === null ? 1024 : 16) | (nearest ? 8 : 0) | (packed ? 2048 : 0), 0]);
    const values = new Float32Array(schema.valueStride);
    values.set([scale, 0, 0, scale, offset, offset, alpha]);
    values.set(cropped ? [gray === null ? 0 : 8, gray === null ? 0 : 8, 8, 8, 8, 8] : [0, 0, 16, 16, 16, 16], 9);
    if (gray !== null) values.set([gray / 255, gray / 255, gray / 255, 1], 33);
    native.beginFrame(); native.scene.submit(schema.version, metadata, values, 1); native.renderScene();
    return Buffer.from(native.canvas.captureSceneRawPremultiplied());
  }
  try {
    for (const tone of [0, -17, -68, -255]) for (const cropped of [false, true]) {
      const size = cropped ? 8 : 16, origin = cropped ? 8 : 0;
      const target = context.document.createElement('canvas'); target.width = target.height = size;
      try {
        const paint = target.getContext('2d');
        paint.globalCompositeOperation = 'copy'; paint.drawImage(source, origin, origin, size, size, 0, 0, size, size);
        paint.globalCompositeOperation = 'saturation'; paint.fillStyle = 'white'; paint.fillRect(0, 0, 16, 16);
        paint.globalCompositeOperation = 'lighter'; paint.fillStyle = 'black'; paint.fillRect(0, 0, 16, 16);
        paint.globalCompositeOperation = 'difference'; paint.fillStyle = 'white'; paint.fillRect(0, 0, 16, 16);
        paint.globalCompositeOperation = 'lighter'; paint.fillStyle = `rgb(${-tone},${-tone},${-tone})`; paint.fillRect(0, 0, 16, 16);
        paint.globalCompositeOperation = 'difference'; paint.fillStyle = 'white'; paint.fillRect(0, 0, 16, 16);
        paint.globalCompositeOperation = 'destination-in'; paint.drawImage(source, origin, origin, size, size, 0, 0, size, size);
        for (const offset of [0, 0.25]) for (const nearest of [false, true])
          for (const alpha of [1, 0.5]) for (const packed of [false, true])
            for (const scale of [1, 0.75]) {
            const reference = draw(target._nativeCanvas.handle, offset, null, nearest, alpha, packed, cropped, scale);
            const actual = draw(prepared.handle, offset, tone, nearest, alpha, packed, cropped, scale);
            const differences = actual.map((value, index) => Math.abs(value - reference[index]));
            const max = Math.max(...differences);
            assert.ok(max <= 1, `grayscale ${tone}/${offset}/${nearest}/${alpha}/${packed}/${cropped}/${scale}: max byte delta ${max}`);
          }
      } finally { target._releaseNativeCanvas(); }
    }
    draw(prepared.handle, 0, -17, true, 1, true, true, 1);
    assert.ok(native.images.memory().preparedColorRegions > 0, 'prepared color path activated');
    draw(prepared.handle, 0, -17, true, 1, true, true, 1);
    const created = native.images.memory().textureCreates;
    draw(prepared.handle, 0, -17, true, 1, true, true, 1);
    assert.equal(native.images.memory().textureCreates, created, 'unchanged grayscale reuses the prepared color frame');
    draw(prepared.handle, 0, -68, true, 1, true, true, 1);
    assert.equal(native.images.memory().textureCreates, created, 'a transient offset retains the shader path');
    draw(prepared.handle, 0, -68, true, 1, true, true, 1);
    assert.ok(native.images.memory().textureCreates > created, 'a changed grayscale offset replaces the prepared color frame');
    const left = draw(prepared.handle, 0, -17, true, 1, false, true, 1);
    const right = draw(prepared.handle, 0, -68, true, 1, false, true, 1);
    const metadata = new Uint32Array(2 * schema.metadataStride);
    const values = new Float32Array(2 * schema.valueStride);
    for (let index = 0; index < 2; index++) {
      metadata.set([1, 0xffffffff, prepared.handle, 0xffffff, 0, 16 | 8, 0], index * schema.metadataStride);
      values.set([1, 0, 0, 1, index * 8, 0, 1], index * schema.valueStride);
      values.set([8, 8, 8, 8, 8, 8], index * schema.valueStride + 9);
      values.set(Array(3).fill((index ? -68 : -17) / 255).concat(1), index * schema.valueStride + 33);
    }
    native.beginFrame(); native.scene.submit(schema.version, metadata, values, 2); native.renderScene();
    const paired = Buffer.from(native.canvas.captureSceneRawPremultiplied());
    for (let y = 0; y < 8; y++) for (let x = 0; x < 16; x++) for (let channel = 0; channel < 4; channel++)
      assert.ok(Math.abs(paired[(y * 16 + x) * 4 + channel] -
        (x < 8 ? left : right)[(y * 16 + x % 8) * 4 + channel]) <= 1,
      'queued sprites with different tones retain independent prepared color frames');
    const untinted = native.canvas.create(16, 16);
    try {
      native.canvas.drawImage(untinted.handle, prepared.handle, 0, 0, 16, 16, 0, 0, 16, 16, 1, false);
      assert.deepEqual(native.canvas.readPremultipliedPixels(untinted.handle, 0, 0, 16, 16),
        native.canvas.readPremultipliedPixels(source._nativeCanvas.handle, 0, 0, 16, 16),
        'prepared color variants leave the caller-owned source pixels unchanged');
    } finally { native.canvas.release(untinted.handle); }

  } finally { native.images.release(prepared.handle); source._releaseNativeCanvas(); }
} finally { native.runtime.quit(); }

}
main().catch(error => { console.error(error); process.exitCode = 1; });
