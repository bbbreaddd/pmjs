'use strict';

function coordinateImage(native) {
  const image = native.canvas.create(48, 48);
  native.canvas.writePixels(image.handle, 0, 0, 48, 48,
    new Uint8Array(48 * 48 * 4).fill(255));
  return image;
}

function coordinatePlan(native, program) {
  return native.render.createFilterPlan({ frame: [4, 4, 56, 56], resolutions: [1, 1],
    passes: [{ program: program.handle, input: 0, output: 1, clear: false,
      blend: 0, uniforms: [], samplers: [] }] });
}

function captureCoordinates(native, image, plan) {
  const schema = native.scene.schema;
  const metadata = new Uint32Array([
    6, 0xffffffff, plan.handle, 0xffffff, 31, 0, 0,
    1, 0, image.handle, 0xffffff, 0, 0, 0,
    7, 0, 0, 0xffffff, 0, 0, 0,
  ]);
  const values = new Float32Array(schema.valueStride * 3);
  for (let index = 0; index < 3; index++) values.set([1, 0, 0, 1, 0, 0, 1], index * schema.valueStride);
  values.set([8, 8], schema.valueStride + 4);
  values.set([0, 0, 48, 48, 48, 48], schema.valueStride + 9);
  native.beginFrame();
  native.scene.submit(schema.version, metadata, values, 3);
  native.renderScene();
  return Buffer.from(native.canvas.captureSceneRawPremultiplied());
}

module.exports = { coordinateImage, coordinatePlan, captureCoordinates };
