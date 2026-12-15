'use strict';

module.exports = function filterPixelScene(native, gameRoot, windowTitle) {
  const size = 16;
  native.initialize({
    gameRoot,
    assetRoot: '',
    width: size,
    height: size,
    windowTitle,
  });
  native.render.setClearColor(0, 0, 0, 0);

  const schema = native.scene.schema;
  const noParent = 0xffffffff;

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

  function submit(entries) {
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
    return before;
  }

  function captureScene() {
    const capture = native.canvas.captureScene();
    let pixels;
    try {
      pixels = Uint8Array.from(native.canvas.readPixels(
        capture.handle, 0, 0, size, size));
    } finally {
      native.canvas.release(capture.handle);
    }
    const center = (size / 2 * size + size / 2) * 4;
    return { pixels, sceneCenter: Array.from(pixels.subarray(center, center + 4)) };
  }

  return { size, canvas, record, sprite, submit, captureScene };
};
