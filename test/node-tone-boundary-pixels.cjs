'use strict';

process.env.PMJS_GRAPHICS_DIAGNOSTICS = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { matrix, colors, cases } = require('./filter-boundary-cases.cjs');

const native = require(path.resolve(process.argv[2]));
const size = 16;
native.initialize({
  gameRoot: path.resolve(process.argv[3]),
  assetRoot: '',
  width: size,
  height: size,
  windowTitle: 'pmjs tone boundary pixels',
});
native.render.setClearColor(0, 0, 0, 0);

const schema = native.scene.schema;
const noParent = 0xffffffff;
const reference = JSON.parse(fs.readFileSync(path.join(__dirname, 'assets/reference/pixi-filter-boundary.json'), 'utf8'));
assert.equal(reference.version, '4.8.9');
const compared = new Set();

function compareReference(name, deferred, materialized) {
  const expected = reference.cases[name];
  assert.ok(expected, 'missing reference case: ' + name);
  for (const [label, result] of [['deferred', deferred], ['materialized', materialized]]) {
    const rgb = result.drawableCenter.slice(0, 3);
    assert.ok(rgb.every((value, index) => Math.abs(value - expected[index]) <= 3),
      name + ' ' + label + ' drawable: ' + rgb + ' expected ' + expected);
    const scene = result.sceneCenter;
    const premultiplied = scene.slice(0, 3).map(value => Math.round(value * scene[3] / 255));
    assert.ok(premultiplied.every((value, index) => Math.abs(value - expected[index]) <= 3),
      name + ' ' + label + ' scene: ' + premultiplied + ' expected ' + expected);
  }
  compared.add(name);
}

function canvas(rgba, width = size, height = size) {
  const image = native.canvas.create(width, height);
  const pixels = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels.set(rgba, offset);
  }
  native.canvas.writePixels(image.handle, 0, 0, width, height, pixels);
  return image;
}

function record(kind, resource = 0, blend = 0, alpha = 1) {
  const values = new Float32Array(schema.valueStride);
  values.set([1, 0, 0, 1, 0, 0, alpha]);
  return { metadata: [kind, noParent, resource, 0xffffff, blend, 0, 0], values };
}

function sprite(image, alpha = 1, blend = 0) {
  const entry = record(1, image.handle, blend, alpha);
  entry.values.set([0, 0, image.width, image.height], 9);
  entry.values.set([image.width, image.height], 13);
  return entry;
}

function tone(values, alpha = 1) {
  const entry = record(5, 0, 0, alpha);
  entry.values.set(values, 7);
  return entry;
}

function filterBegin(values) {
  const entry = record(6, 0, 25);
  entry.values.set(values.slice(0, 10), 7);
  entry.values.set(values.slice(10), 22);
  entry.values[32] = 1;
  entry.values[33] = 1;
  return entry;
}

function render(entries) {
  const metadata = new Uint32Array(entries.length * schema.metadataStride);
  const values = new Float32Array(entries.length * schema.valueStride);
  entries.forEach((entry, index) => {
    metadata.set(entry.metadata, index * schema.metadataStride);
    values.set(entry.values, index * schema.valueStride);
  });
  const before = native.render.stats();
  native.beginFrame();
  native.scene.submit(schema.version, metadata, values, entries.length);
  native.renderFrame();
  const placement = native.render.presentation();
  const drawable = native.canvas.captureDrawable();
  let drawableCenter;
  try {
    const packed = native.canvas.pixel(drawable.handle,
      Math.floor(placement.viewportX + placement.viewportWidth / 2),
      Math.floor(placement.viewportY + placement.viewportHeight / 2)) >>> 0;
    drawableCenter = [(packed >>> 24) & 255, (packed >>> 16) & 255,
      (packed >>> 8) & 255, packed & 255];
  } finally {
    native.canvas.release(drawable.handle);
  }
  const capture = native.canvas.captureScene();
  let pixels;
  try {
    pixels = Uint8Array.from(native.canvas.readPixels(
      capture.handle, 0, 0, size, size));
  } finally {
    native.canvas.release(capture.handle);
  }
  const after = native.render.stats();
  const centerOffset = (8 * size + 8) * 4;
  return {
    pixels,
    sceneCenter: Array.from(pixels.subarray(centerOffset, centerOffset + 4)),
    drawableCenter,
    deferred: after.toneComposedPresentationFrames -
      before.toneComposedPresentationFrames,
    materialized: after.toneAdjustDrawCalls - before.toneAdjustDrawCalls,
    matrixPasses: after.filterApplications[25] - before.filterApplications[25],
  };
}

const transparent = canvas([0, 0, 0, 0], 1, 1);
const white = canvas(colors.white);
const red = canvas(colors.red);
const pictures = { white, red };

for (const item of cases) {
  const background = canvas(item.source);
  try {
    const scene = [sprite(background), tone(item.tone, item.toneAlpha ?? 1),
      ...item.pictures.map(([name, alpha]) => sprite(pictures[name], alpha))];
    const deferred = render(scene);
    const materialized = render([...scene, sprite(transparent, 1, 1)]);
    assert.equal(deferred.deferred, 1, `${item.name}: deferred path not used`);
    assert.equal(deferred.materialized, 0, `${item.name}: tone was materialized`);
    assert.equal(materialized.deferred, 0,
      `${item.name}: deferred path used for reference`);
    assert.equal(materialized.materialized, 1,
      `${item.name}: reference tone was not materialized`);
    let maxDelta = 0;
    for (let index = 0; index < deferred.pixels.length; index++) {
      maxDelta = Math.max(maxDelta, Math.abs(deferred.pixels[index] -
        materialized.pixels[index]));
    }
    assert.ok(maxDelta <= 2, `${item.name}: max channel delta ${maxDelta}`);
    const drawableDelta = Math.max(...deferred.drawableCenter.slice(0, 3).map((value, index) =>
      Math.abs(value - materialized.drawableCenter[index])));
    assert.ok(drawableDelta <= 2,
      `${item.name}: drawable center delta ${drawableDelta}, deferred ` +
      `${deferred.drawableCenter}, materialized ${materialized.drawableCenter}`);
    if (item.expected) {
      const offset = (8 * size + 8) * 4;
      for (const [label, result] of [['deferred', deferred],
        ['materialized', materialized]]) {
        const actual = Array.from(result.pixels.subarray(offset, offset + 4));
        assert.ok(actual.every((value, index) =>
          Math.abs(value - item.expected[index]) <= 2),
        `${item.name} ${label}: ${actual} expected ${item.expected}`);
        assert.ok(result.drawableCenter.slice(0, 3).every((value, index) =>
          Math.abs(value - item.expected[index]) <= 2),
        `${item.name} ${label} drawable: ${result.drawableCenter} expected ${item.expected}`);
      }
    }
    if (item.expectedDrawable) {
      for (const [label, result] of [['deferred', deferred],
        ['materialized', materialized]]) {
        assert.ok(result.drawableCenter.slice(0, 3).every((value, index) =>
          Math.abs(value - item.expectedDrawable[index]) <= 2),
        `${item.name} ${label} drawable: ${result.drawableCenter} expected ${item.expectedDrawable}`);
      }
    }
    console.log(`${item.name}: scene delta ${maxDelta}, drawable delta ${drawableDelta}`);
    compareReference(item.name, deferred, materialized);
    if (process.env.PMJS_TONE_BOUNDARY_JSON) {
      console.log('PMJS_TONE_BOUNDARY_RESULT=' + JSON.stringify({
        name: item.name,
        deferred: deferred.drawableCenter,
        materialized: materialized.drawableCenter,
        deferredScene: deferred.sceneCenter,
        materializedScene: materialized.sceneCenter,
      }));
    }
  } finally {
    native.canvas.release(background.handle);
  }
}

const backdrop = canvas([200, 100, 50, 255]);
const foreground = canvas([102, 153, 204, 128]);
const inlineMatrix = matrix([-1, -1, -1]);
const inlineScene = [sprite(backdrop), filterBegin(inlineMatrix),
  sprite(foreground), record(7), sprite(white, 0.5)];
const inline = render(inlineScene);
const separate = render([sprite(backdrop), filterBegin(inlineMatrix),
  sprite(foreground), sprite(transparent), record(7), sprite(white, 0.5)]);
assert.equal(inline.matrixPasses, 0);
assert.equal(separate.matrixPasses, 1);
let inlineDelta = 0;
for (let index = 0; index < inline.pixels.length; index++) {
  inlineDelta = Math.max(inlineDelta, Math.abs(inline.pixels[index] -
    separate.pixels[index]));
}
assert.ok(inlineDelta <= 2, `inline color matrix scene delta ${inlineDelta}`);
const inlineDrawableDelta = Math.max(...inline.drawableCenter.slice(0, 3)
  .map((value, index) => Math.abs(value - separate.drawableCenter[index])));
assert.ok(inlineDrawableDelta <= 2,
  `inline color matrix drawable delta ${inlineDrawableDelta}`);
console.log(`inline color matrix: scene delta ${inlineDelta}, drawable delta ${inlineDrawableDelta}, pixel ${inline.drawableCenter}`);
compareReference('inline color matrix', inline, separate);
if (process.env.PMJS_TONE_BOUNDARY_JSON) {
  console.log('PMJS_TONE_BOUNDARY_RESULT=' + JSON.stringify({
    name: 'inline color matrix',
    deferred: inline.drawableCenter,
    materialized: separate.drawableCenter,
    deferredScene: inline.sceneCenter,
    materializedScene: separate.sceneCenter,
  }));
}
for (const alpha of [0, 1, 64, 128, 254, 255]) {
  const source = canvas([91, 177, 213, alpha]);
  const transform = matrix();
  transform[0] = 0.4; transform[1] = 0.3; transform[2] = 0.2;
  transform[3] = 0.1; transform[4] = -0.05;
  transform[6] = 0.7; transform[9] = 0.1;
  const fast = render([filterBegin(transform), sprite(source, 0.6), record(7)]);
  const reference = render([filterBegin(transform), sprite(source, 0.6), sprite(transparent), record(7)]);
  assert.equal(fast.matrixPasses, 0);
  assert.equal(reference.matrixPasses, 1);
  let delta = 0;
  for (let index = 0; index < fast.pixels.length; index += 4) {
    delta = Math.max(delta, Math.abs(fast.pixels[index + 3] - reference.pixels[index + 3]));
    for (let channel = 0; channel < 3; channel++)
      delta = Math.max(delta, Math.abs(
        Math.round(fast.pixels[index + channel] * fast.pixels[index + 3] / 255) -
        Math.round(reference.pixels[index + channel] * reference.pixels[index + 3] / 255)));
  }
  assert.ok(delta <= 2, `alpha-preserving matrix alpha=${alpha}, delta=${delta}`);
  native.canvas.release(source.handle);
}
const alphaCreatingMatrix = matrix();
alphaCreatingMatrix[4] = 0.8;
alphaCreatingMatrix[19] = 0.5;
const visibleFromZero = render([filterBegin(alphaCreatingMatrix), sprite(transparent), record(7)]);
assert.ok(visibleFromZero.sceneCenter[3] >= 127, 'matrix alpha offset keeps a transparent input draw');
const distributiveMatrix = matrix();
distributiveMatrix[0] = distributiveMatrix[6] = distributiveMatrix[12] = 0.5;
const multiSpriteFilter = [filterBegin(distributiveMatrix), sprite(backdrop),
  sprite(foreground, 0.5), record(7)];
const multiSpriteInline = render(multiSpriteFilter);
const multiSpriteFallback = render([...multiSpriteFilter.slice(0, -1),
  sprite(transparent, 1, 1), record(7)]);
assert.equal(multiSpriteInline.matrixPasses, 0,
  'eligible multi-sprite color matrix should remain inline');
assert.equal(multiSpriteFallback.matrixPasses, 1,
  'additive transparent draw should force the reference filter pass');
let multiSpriteDelta = 0;
for (let index = 0; index < multiSpriteInline.pixels.length; index++) {
  multiSpriteDelta = Math.max(multiSpriteDelta, Math.abs(
    multiSpriteInline.pixels[index] - multiSpriteFallback.pixels[index]));
}
assert.ok(multiSpriteDelta <= 2,
  `multi-sprite inline color matrix pixel delta ${multiSpriteDelta}`);
console.log(`multi-sprite inline color matrix pixel delta ${multiSpriteDelta}`);

assert.ok(native.render.stats().colorMatrixSpriteDrawCalls > 0, 'direct color-matrix sprite path activated');
assert.equal(compared.size, cases.length + 1);
assert.deepEqual([...compared].sort(), Object.keys(reference.cases).sort());

native.canvas.release(backdrop.handle);
native.canvas.release(foreground.handle);
native.canvas.release(transparent.handle);
native.canvas.release(white.handle);
native.canvas.release(red.handle);
