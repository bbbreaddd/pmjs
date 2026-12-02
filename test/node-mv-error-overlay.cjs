'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { createHostContext } = require('./helpers/mz-host-context.cjs');
const { makeHarness } = require('./helpers/scene-encoder-harness.cjs');
const { runModule } = require('./helpers/runtime-context.cjs');
const native = require(path.resolve(process.argv[2]));
process.env.PMJS_WINDOW_SIZE = '320x240';
native.initialize({ gameRoot: path.resolve(process.argv[3]), width: 320, height: 240,
  windowTitle: 'MV error recovery' });
try {
  const c = createHostContext(native, { graphics: false });
  c.PIXI = makeHarness().sandbox.PIXI;
  c.PIXI.RENDERER_TYPE = { WEBGL: 1 };
  c.PIXI.Texture.EMPTY = { baseTexture: {} };
  c.PIXI.Matrix = class {
    identity() { this.a = this.d = 1; this.b = this.c = this.tx = this.ty = 0; return this; }
  };
  c.PIXI.WebGLRenderer = class {};
  c.PIXI.WebGLRenderer.__plugins = {};
  runModule(c, 'js/pmjs-pixi4/renderer-managers.js');
  runModule(c, 'js/pmjs-pixi4/renderer-facade.js');
  const canvas = c.document.createElement('canvas');
  canvas.width = 320; canvas.height = 240;
  const upper = c.document.createElement('canvas');
  upper.width = 320; upper.height = 240; upper.style.opacity = 0;
  c.document.body.appendChild(canvas);
  c.document.body.appendChild(upper);
  const g = c.Graphics = {
    width: 320, height: 240, _canvas: canvas, _upperCanvas: upper,
    _errorPrinter: c.document.createElement('div'),
    _clearUpperCanvas() { upper.getContext('2d').clearRect(0, 0, upper.width, upper.height); },
    printLoadingError(url) {
      this._errorPrinter.innerHTML = url;
      const button = c.document.createElement('button');
      button.onmousedown = () => c.ResourceHandler.retry();
      this._errorPrinter.appendChild(button);
    },
    eraseLoadingError() { this._errorPrinter.innerHTML = ''; },
    _paintUpperCanvas() { this._clearUpperCanvas(); }
  };
  g._renderer = c.createNativePixiRenderer(320, 240);
  let retries = 0;
  c.ResourceHandler = { retry() { retries++; g.eraseLoadingError(); } };
  runModule(c, 'js/pmjs-mv/graphics.js');
  c.PMJS.methods.install();
  const presented = () => {
    native.beginFrame(); native.renderFrame();
    const capture = native.canvas.captureDrawable();
    try { return Array.from(native.canvas.readPixels(capture.handle, 0, 0, capture.width, capture.height)); }
    finally { native.canvas.release(capture.handle); }
  };
  g._renderer._pmjsSyncPresentation();
  const baseline = presented();
  for (const input of ['pointer', 'controller']) {
    g.printLoadingError('missing.png');
    const overlay = presented();
    assert.notDeepEqual(overlay, baseline);
    assert.ok(overlay.some((value, i) => i % 4 === 0 && value === 255 &&
      overlay[i + 1] === 255 && overlay[i + 2] === 255), 'diagnostic glyphs reach the display');
    c.__pmjsReceiveInput(input === 'pointer' ? {
      pointerEvents: [{ type: 'mousedown', x: 160, y: 190, button: 0 }], gamepads: []
    } : { pointerEvents: [], gamepads: [{ buttonsPressed: [0] }] });
    assert.equal(retries, input === 'pointer' ? 1 : 2);
    assert.deepEqual(presented(), baseline, 'erasure restores display without another loading paint');
  }
} finally { native.runtime.quit(); }
