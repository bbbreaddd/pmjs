'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const native = require(path.resolve(process.argv[2]));
native.initialize({ gameRoot: path.resolve(process.argv[3]), width: 256, height: 256,
  windowTitle: 'sprite byte precision' });
let image;
try {
  const schema = native.scene.schema;
  image = native.canvas.create(256, 1);
  const pixels = new Uint8Array(256 * 4);
  for (let byte = 0; byte < 256; byte++) pixels.set([byte, byte, byte, 255], byte * 4);
  native.canvas.writePremultipliedPixels(image.handle, 0, 0, 256, 1, pixels);
  for (const region of [false, true]) {
    const metadata = new Uint32Array(256 * schema.metadataStride);
    const values = new Float32Array(256 * schema.valueStride);
    for (let opacity = 0; opacity < 256; opacity++) {
      const color = (opacity << 24) | (opacity << 16) | (opacity << 8) | opacity;
      metadata.set([1, 0xffffffff, image.handle, color, 1, 8 | 2048 | (region ? (1 << 13) | (1 << 10) : 0), 0],
        opacity * schema.metadataStride);
      values.set([1, 0, 0, 1, 0, opacity, 1], opacity * schema.valueStride);
      values.set([0, 0, 256, 1, 256, 1], opacity * schema.valueStride + 9);
    }
    native.render.setClearColor(144 / 255, 144 / 255, 144 / 255, 1);
    native.beginFrame();
    native.scene.submit(schema.version, metadata, values, 256);
    native.renderScene();
    const actual = Buffer.from(native.canvas.captureSceneRawPremultiplied());
    for (let opacity = 0; opacity < 256; opacity++) for (let byte = 0; byte < 256; byte++) {
      const expected = Math.min(255, 144 + Math.floor((byte * opacity + 127) / 255));
      const offset = (opacity * 256 + byte) * 4;
      assert.deepEqual(Array.from(actual.subarray(offset, offset + 4)),
        [expected, expected, expected, 255], `${region ? 'region' : 'sprite'} sample ${byte}, opacity ${opacity}`);
    }
  }
  native.render.setClearColor(0, 0, 0, 0);
  native.beginFrame();
  const clippedSprite = new Float32Array(schema.valueStride);
  clippedSprite.set([1, 0, 0, 1, -0.75, 0, 1]);
  clippedSprite.set([64, 0, 4, 1, 4, 1], 9);
  native.scene.submit(schema.version,
    new Uint32Array([1, 0xffffffff, image.handle, 0xffffff, 0, 8 | 256, 0]), clippedSprite, 1);
  native.renderScene();
  assert.deepEqual([...native.canvas.captureSceneRawPremultiplied().slice(0, 4)], [64, 64, 64, 255]);

  // Pixi 4 rectangle sprites round premultiplied RGB but truncate alpha.
  native.render.setClearColor(0, 0, 0, 0);
  for (const [tint, opacity, expected] of [
    [0xffffff, 15.725, [16, 16, 16, 15]],
    [0xffffff, 47.175, [47, 47, 47, 47]],
    [0xdf5b11, 15.725, [14, 6, 1, 15]],
  ]) for (const projection of [null, [0.5, 0, 0, 0.5, 40, 60]]) {
    const metadata = new Uint32Array([3, 0xffffffff, 0, tint, 0, 0, 0]);
    const values = new Float32Array(schema.valueStride);
    values.set([1, 0, 0, 1, 0, 0, opacity / 255]);
    native.beginFrame();
    if (projection) native.render.setSceneProjection(projection);
    native.scene.submit(schema.version, metadata, values, 1);
    native.renderScene();
    const actual = Buffer.from(native.canvas.captureSceneRawPremultiplied());
    for (const offset of [0, (128 * 256 + 128) * 4, actual.length - 4]) {
      assert.deepEqual(Array.from(actual.subarray(offset, offset + 4)), expected,
        `screen tint ${tint.toString(16)}, opacity ${opacity}, byte ${offset}`);
    }
  }
} finally {
  try { if (image) native.canvas.release(image.handle); }
  finally { native.runtime.quit(); }
}
