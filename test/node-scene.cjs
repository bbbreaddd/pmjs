'use strict';

process.env.PMJS_GRAPHICS_DIAGNOSTICS = '1';

// Scene-only: renderScene/captureScene, no window presentation.
const path = require('node:path');
const assert = require('node:assert/strict');
const native = require(path.resolve(process.argv[2]));
native.initialize({
  gameRoot: path.resolve(process.argv[3]),
  assetRoot: '',
  width: 64,
  height: 64,
  windowTitle: 'pmjs test',
});

const schema = native.scene.schema;
assert.deepEqual(schema.nodeFlags, require('./helpers/scene-node-flags.cjs'));
assert.ok(Object.isFrozen(schema.nodeFlags));
if (schema.version !== native.scene.packetVersion ||
    schema.metadataStride !== 7 || schema.valueStride !== 41 ||
    schema.transactionalSubmit !== true) {
  throw new Error('native scene schema is incomplete');
}

for (const capability of ['clampedTilingSampling', 'atlasTilingSampling', 'floatSpriteUv',
  'repeatSpriteSampling', 'filterCompositeBlend', 'isolatedClearRect']) {
  assert.equal(schema[capability], true, 'required native scene capability: ' + capability);
}

const canvas = native.canvas.create(1, 1);
const rgba = new Uint8ClampedArray([12, 34, 56, 255]);
native.canvas.writePixels(canvas.handle, 0, 0, 1, 1, rgba);
const readback = native.canvas.readPixels(canvas.handle, 0, 0, 1, 1);
if (!readback.every((value, index) => value === rgba[index])) {
  throw new Error('canvas pixel round trip failed');
}
native.canvas.release(canvas.handle);

const image = native.images.load('fixture.png');
const metadata = new Uint32Array([
  1, 0xffffffff, image.handle, 0xffffff, 0, 0, 0,
]);
const values = new Float32Array(schema.valueStride);
values.set([1, 0, 0, 1, 8, 8, 1], 0);
values.set([0, 0, 2, 2], 9);
values.set([2, 2], 13);

native.beginFrame();
native.scene.submit(schema.version, metadata, values, 1);
native.renderScene();
const frame = native.canvas.captureScene();
if ((native.canvas.pixel(frame.handle, 8, 8) >>> 8) === 0) {
  throw new Error('submitted sprite was not rendered');
}
native.canvas.release(frame.handle);

const stats1 = native.render.stats();
if (stats1.frames !== 1 || stats1.commands !== 1 || stats1.drawCalls !== 1 || stats1.retainedFrames !== 0) {
  throw new Error(`unexpected renderer statistics frame 1: ${JSON.stringify(stats1)}`);
}

// Frame 2: begin and render without submitting scene packet -> should retain previous scene
native.beginFrame();
native.renderScene();
const frame2 = native.canvas.captureScene();
if ((native.canvas.pixel(frame2.handle, 8, 8) >>> 8) === 0) {
  throw new Error('previous scene frame was not retained when no scene submitted');
}
native.canvas.release(frame2.handle);

// Frame 3: queue a scene that fails validation during build() -> sceneSubmittedThisFrame must be restored to false
const invalidMetadata = new Uint32Array([
  1, 0xffffffff, image.handle, 0xffffff, 0, 0, 0,
  1, 1, image.handle, 0xffffff, 0, 0, 0,
]);
const invalidValues = new Float32Array(schema.valueStride * 2);
invalidValues.set([1, 0, 0, 1, 8, 8, 1], 0);
invalidValues.set([0, 0, 2, 2], 9);
invalidValues.set([2, 2], 13);
invalidValues.set([1, 0, 0, 1, 8, 8, 1], schema.valueStride);
invalidValues.set([0, 0, 2, 2], schema.valueStride + 9);
invalidValues.set([2, 2], schema.valueStride + 13);

native.beginFrame();
let rejected = false;
try {
  native.scene.submit(schema.version, invalidMetadata, invalidValues, 2);
} catch {
  rejected = true;
}
if (!rejected) {
  throw new Error('invalid scene packet was unexpectedly accepted');
}
native.renderScene();
const frame3 = native.canvas.captureScene();
if ((native.canvas.pixel(frame3.handle, 8, 8) >>> 8) === 0) {
  throw new Error('frame was cleared to black after rejected scene submission');
}
native.canvas.release(frame3.handle);

// Frame 4: explicitly submit empty scene (nodeCount = 0) -> should clear scene to black
native.beginFrame();
native.scene.submit(schema.version, new Uint32Array(0), new Float32Array(0), 0);
native.renderScene();
const frame4 = native.canvas.captureScene();
if ((native.canvas.pixel(frame4.handle, 8, 8) >>> 8) !== 0) {
  throw new Error('explicitly submitted empty scene was not cleared to black');
}
native.canvas.release(frame4.handle);


const stats = native.render.stats();
if (stats.frames !== 4 || stats.retainedFrames !== 2 || stats.commands !== 1 || stats.drawCalls !== 1) {
  throw new Error(`unexpected renderer statistics: ${JSON.stringify(stats)}`);
}


// World vertices describe a leaf Sprite, including its authored anchor and hooks.
const vertexMetadata = new Uint32Array([1, 0xffffffff, image.handle, 0xffffff, 0, 4096, 0]);
const vertexValues = new Float32Array(schema.valueStride);
vertexValues.set([8, 8, 10, 8, 10, 10, 1], 0);
vertexValues.set([0, 0, 2, 2], 9);
vertexValues.set([2, 2, 8, 10], 13);
native.beginFrame();
native.scene.submit(schema.version, vertexMetadata, vertexValues, 1);
native.renderScene();
const vertexFrame = native.canvas.captureScene();
if ((native.canvas.pixel(vertexFrame.handle, 8, 8) >>> 8) === 0 ||
    (native.canvas.pixel(vertexFrame.handle, 10, 10) >>> 8) !== 0) {
  throw new Error('Sprite Float32 world vertices were not presented at their exact bounds');
}
native.canvas.release(vertexFrame.handle);
const parentMetadata = new Uint32Array([...vertexMetadata, 1, 0, image.handle, 0xffffff, 0, 0, 0]);
const parentValues = new Float32Array(schema.valueStride * 2);
parentValues.set(vertexValues);
parentValues.set(values, schema.valueStride);
let verticesParentRejected = false;
try { native.scene.submit(schema.version, parentMetadata, parentValues, 2); }
catch { verticesParentRejected = true; }
if (!verticesParentRejected) throw new Error('Sprite world vertices were accepted as a parent transform');
const expected = Buffer.from(native.canvas.captureSceneRawPremultiplied());
for (const index of [0, 6, 9]) for (const invalid of [NaN, Infinity, -Infinity]) {
  const malformed = new Float32Array(vertexValues);
  malformed[index] = invalid;
  native.beginFrame();
  assert.throws(() => native.scene.submit(schema.version, vertexMetadata, malformed, 1),
    /invalid native scene packet/);
  native.renderScene();
  assert.deepEqual(Buffer.from(native.canvas.captureSceneRawPremultiplied()), expected,
    'rejected nonfinite packet changed the retained frame');
}
native.images.release(image.handle);
