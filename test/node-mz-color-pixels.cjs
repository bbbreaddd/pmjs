'use strict';

process.env.PMJS_GRAPHICS_DIAGNOSTICS = '1';

const assert = require('node:assert/strict');
const path = require('node:path');

const native = require(path.resolve(process.argv[2]));
const { canvas, record, sprite, submit, captureScene } = require('./helpers/filter-pixel-scene.cjs')(
  native, path.resolve(process.argv[3]), 'pmjs MZ color pixels');

function filterBegin(values) {
  const entry = record(6, 0, 30);
  entry.values.set(values.slice(0, 10), 7);
  entry.values[33] = 1;
  return entry;
}

function render(entries) {
  const before = submit(entries);
  const scene = captureScene();
  const after = native.render.stats();
  return {
    ...scene,
    filterPasses: after.filterApplications[30] - before.filterApplications[30],
  };
}

const neutral = [0, 0, 0, 0, 0, 0, 0, 0, 0, 255];
const fixtures = [
  { color: [255, 0, 0, 255], params: [120, ...neutral.slice(1)], expected: [0, 255, 0, 255] },
  { color: [255, 0, 0, 255], params: [-120, ...neutral.slice(1)], expected: [0, 0, 255, 255] },
  { color: [255, 0, 0, 255], params: [0, 0, 0, 0, 255, 0, 0, 0, 0, 255], expected: [128, 128, 128, 255] },
  { color: [100, 120, 140, 255], params: [0, -20, 30, 40, 0, 0, 0, 0, 0, 255], expected: [80, 150, 180, 255] },
  { color: [255, 0, 0, 128], params: [120, ...neutral.slice(1)], expected: [0, 255, 0, 128] },
  { color: [0, 0, 0, 128], params: [0, 0, 0, 0, 0, 255, 128, 0, 255, 255], expected: [255, 128, 0, 128] },
  { color: [200, 100, 50, 255], params: [0, 0, 0, 0, 0, 0, 0, 0, 0, 128], expected: [100, 50, 25, 255] },
  { color: [0, 0, 0, 0], params: [120, 255, 255, 255, 0, 255, 255, 255, 255, 255], expected: [0, 0, 0, 0] },
];
for (const fixture of fixtures) {
  const image = canvas(fixture.color);
  try {
    const result = render([filterBegin(fixture.params), sprite(image), record(7)]);
    result.sceneCenter.forEach((value, channel) => {
      assert.ok(Math.abs(value - fixture.expected[channel]) <= 2,
        JSON.stringify({ fixture, actual: result.sceneCenter, channel }));
    });
    assert.equal(result.filterPasses, 1);
  } finally {
    native.canvas.release(image.handle);
  }
}
const validationImage = canvas([100, 120, 140, 255]);
try {
  for (const mode of [-1, 0.5, 4, NaN, Infinity]) {
    const begin = filterBegin(neutral);
    begin.values[34] = mode;
    assert.throws(() => render([begin, sprite(validationImage), record(7)]),
      /invalid native scene packet/);
  }
} finally {
  native.canvas.release(validationImage.handle);
}
console.log('MZ ColorFilter native pixel and composite validation fixtures passed');
