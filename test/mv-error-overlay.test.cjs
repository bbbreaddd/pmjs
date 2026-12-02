'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadPmjsRuntime, runModule } = require('./helpers/runtime-context.cjs');

function setupMvGraphics({ includePrintFullError = false, originalFailure = null, paintFailure = false } = {}) {
  const listeners = {};
  let retries = 0;
  const errors = [];
  const operations = [];
  let syncs = 0;

  const upperCanvas = {
    width: 320,
    height: 240,
    style: { opacity: 0 },
    getContext() {
      return {
        font: '',
        fillStyle: '',
        textBaseline: '',
        textAlign: '',
        clearRect(x, y, w, h) { operations.push(['clear', x, y, w, h]); },
        fillRect(x, y, w, h) { operations.push(['rect', this.fillStyle, x, y, w, h]); },
        measureText(value) { return { width: String(value).length * 10 }; },
        fillText(value, x, y) { if (paintFailure) throw new Error('font failed'); operations.push(['text', this.fillStyle, value, x, y]); }
      };
    }
  };

  const Graphics = {
    width: 320,
    height: 240,
    _width: 320,
    _height: 240,
    _errorShowed: false,
    _loadingCount: 0,
    _upperCanvas: upperCanvas,
    _errorPrinter: { innerHTML: '', appendChild() {} },
    _renderer: { _pmjsSyncPresentation() { syncs++; } },
    _makeErrorHtml(name, message) { return name + ': ' + message; },
    _applyCanvasFilter() {},
    _clearUpperCanvas() {
      upperCanvas.getContext('2d').clearRect(0, 0, this._width, this._height);
    },
    startLoading() { this._loadingCount = 0; },
    _updateUpperCanvas() { upperCanvas.width = this.width; upperCanvas.height = this.height; this._clearUpperCanvas(); },
    _paintUpperCanvas() { this._clearUpperCanvas(); operations.push(['loading-paint']); },
    printError(name, message) {
      if (originalFailure) throw originalFailure;
      this._errorShowed = true;
      this._errorPrinter.innerHTML = this._makeErrorHtml(name, message);
      this._applyCanvasFilter();
      this._clearUpperCanvas();
    },
    printLoadingError(url) {
      if (!this._errorShowed) {
        this._errorPrinter.innerHTML = url;
        this._loadingCount = -Infinity;
      }
    },
    eraseLoadingError() {
      if (!this._errorShowed) {
        this._errorPrinter.innerHTML = '';
        this.startLoading();
      }
    }
  };

  if (includePrintFullError) {
    Graphics.printFullError = function(name, message, stack) {
      this._errorPrinter.innerHTML = name + '\n' + message + '\n' + stack;
      this._applyCanvasFilter();
      this._clearUpperCanvas();
    };
  }

  const context = loadPmjsRuntime({
    Graphics,
    document: { addEventListener(type, handler) { listeners[type] = handler; } },
    Input: { gamepadMapper: { 0: 'ok' } },
    PMJS: { web: { input: { addEventListener(type, handler) { listeners[type] = handler; } } } },
    ResourceHandler: { retry() { retries++; Graphics.eraseLoadingError(); } },
    console: { log() {}, warn() {}, error: message => errors.push(String(message)) }
  });
  runModule(context, 'js/pmjs-web/fallback-font.js');
  runModule(context, 'js/pmjs-rpgmaker/error-overlay.js');
  runModule(context, 'js/pmjs-mv/graphics.js');
  context.PMJS.methods.install();

  return {
    Graphics: context.Graphics,
    errors,
    listeners,
    retryCount: () => retries,
    operations,
    upperCanvas,
    syncCount: () => syncs
  };
}

test('MV printError logs to console and paints _upperCanvas after clearing it', () => {
  const env = setupMvGraphics();
  env.Graphics.printError('UnknownError', 'battle script threw string');

  assert.equal(env.errors.length, 1);
  assert.match(env.errors[0], /Graphics\.printError UnknownError: battle script threw string/);
  assert.equal(env.upperCanvas.style.opacity, 1);
  assert.equal(env.syncCount(), 1);
  assert.ok(env.operations.some(op => op[0] === 'rect' && op[1] === 'rgba(0,0,0,0.9)'));
  const drawnText = env.operations.filter(op => op[0] === 'text').map(op => op[2]).join('');
  assert.match(drawnText, /UnknownError: battle script threw string/);
});

test('MV optional printFullError wraps guest plugin overrides cleanly and skips when absent', () => {
  const withoutFull = setupMvGraphics({ includePrintFullError: false });
  assert.equal(withoutFull.Graphics.printFullError, undefined);

  const withFull = setupMvGraphics({ includePrintFullError: true });
  withFull.Graphics.printFullError('TypeError', 'cannot read foo', 'at Scene_Battle.update');

  assert.equal(withFull.errors.length, 1);
  assert.match(withFull.errors[0], /Graphics\.printFullError TypeError: cannot read foo/);
  assert.equal(withFull.upperCanvas.style.opacity, 1);
  assert.equal(withFull.syncCount(), 1);
  assert.ok(withFull.operations.some(op => op[0] === 'text' && /at Scene_Battle\.update/.test(op[2])));
});

test('MV loading errors are preserved across _paintUpperCanvas until eraseLoadingError', () => {
  const env = setupMvGraphics();
  env.Graphics.printLoadingError('img/pictures/missing.png');
  assert.equal(env.errors.length, 1);
  assert.match(env.errors[0], /Graphics\.printLoadingError Failed to load: img\/pictures\/missing\.png/);
  const drawnText = env.operations.filter(op => op[0] === 'text').map(op => op[2]).join('');
  assert.match(drawnText, /Failed to load: img\/pictures\/missing\.png/);

  env.operations.length = 0;
  env.Graphics._paintUpperCanvas();
  assert.ok(!env.operations.some(op => op[0] === 'loading-paint'));
  assert.equal(env.operations.length, 0, 'unchanged error stays rasterized');

  env.Graphics.eraseLoadingError();
  assert.equal(env.upperCanvas.style.opacity, 0);
  assert.ok(env.operations.some(op => op[0] === 'clear'));
  assert.equal(env.syncCount(), 2);
  env.operations.length = 0;
  env.Graphics._paintUpperCanvas();
  assert.ok(env.operations.some(op => op[0] === 'loading-paint'));
});

test('paintErrorCanvas falls back cleanly when font measurement throws', () => {
  const context = vm.createContext({ console });
  runModule(context, 'js/pmjs-web/fallback-font.js');
  runModule(context, 'js/pmjs-rpgmaker/error-overlay.js');

  const pixels = [];
  const canvas = {
    width: 120,
    height: 80,
    getContext() {
      return {
        font: '',
        fillStyle: '',
        textBaseline: '',
        textAlign: '',
        clearRect() {},
        fillRect(x, y, w, h) { pixels.push([this.fillStyle, x, y, w, h]); },
        measureText() { throw new Error('font unavailable'); },
        fillText() { throw new Error('fillText should use fallback'); }
      };
    }
  };
  context.PMJS.rpgmaker.paintErrorCanvas(canvas, 120, 80, 'Error\nFail');
  assert.ok(pixels.some(entry => entry[0] === '#ffffff' && entry[3] === 1 && entry[4] === 1));
});


test('MV Retry accepts pointer, touch, keyboard and controller and stops after erasure', () => {
  for (const kind of ['mousedown', 'touchstart', 'keydown', 'snapshot']) {
    const env = setupMvGraphics();
    env.Graphics.printLoadingError('missing.png');
    assert.ok(env.operations.some(op => op[0] === 'text' && op[2] === 'Retry'));
    const pointer = { pageX: 160, pageY: 190, preventDefault() {}, stopPropagation() {} };
    const event = kind === 'snapshot' ? { snapshot: { gamepads: [{ buttonsPressed: [0] }] } } :
      kind === 'keydown' ? { keyCode: 13, preventDefault() {} } :
        kind === 'touchstart' ? { ...pointer, changedTouches: [pointer] } : pointer;
    env.listeners[kind](event);
    assert.equal(env.retryCount(), 1, kind);
    env.listeners[kind](event);
    assert.equal(env.retryCount(), 1, kind + ' after erase');
  }
});

test('MV plugin retry handler runs once even when it retains the loading view', () => {
  const env = setupMvGraphics();
  let pluginRetries = 0;
  env.Graphics._errorPrinter.children = [{ tagName: 'BUTTON', onmousedown() { pluginRetries++; } }];
  env.Graphics.printLoadingError('missing.png');
  env.listeners.keydown({ keyCode: 13, preventDefault() {} });
  assert.equal(pluginRetries, 1);
  assert.equal(env.retryCount(), 0);
});

test('Yanfly fatal errors survive loading error and cleanup without _errorShowed', () => {
  const env = setupMvGraphics({ includePrintFullError: true });
  env.Graphics.printFullError('Fatal', 'original failure', 'stack');
  assert.equal(env.Graphics._errorShowed, false);
  env.Graphics.printLoadingError('missing.png');
  env.Graphics.eraseLoadingError();
  assert.equal(env.upperCanvas.style.opacity, 1);
  env.operations.length = 0;
  env.Graphics.width = 640;
  env.Graphics._updateUpperCanvas();
  assert.equal(env.upperCanvas.width, 640);
  assert.ok(env.operations.some(op => op[0] === 'text' && /original failure/.test(op[2])));
  assert.ok(!env.operations.some(op => op[0] === 'text' && /Retry|missing.png/.test(op[2])));
});

test('MV logs before a guest handler throws and preserves its original exception', () => {
  const failure = new Error('guest handler failed');
  const env = setupMvGraphics({ originalFailure: failure, paintFailure: true });
  assert.throws(() => env.Graphics.printError('Fatal', 'first failure'), error => error === failure);
  assert.match(env.errors[0], /first failure/);
});

test('shared error painter bounds long diagnostics and tolerates a missing context', () => {
  const context = vm.createContext({ console });
  runModule(context, 'js/pmjs-rpgmaker/error-overlay.js');
  assert.equal(context.PMJS.rpgmaker.paintErrorCanvas({ getContext() { return null; } }, 320, 240, 'Error'), null);
  let measurements = 0;
  context.PMJS.rpgmaker.paintErrorCanvas({ getContext() { return {
    clearRect() {}, fillRect() {}, fillText() {},
    measureText(value) { measurements++; return { width: value.length * 10 }; }
  }; } }, 320, 240, 'x'.repeat(100000));
  assert.ok(measurements < 150, 'wrapping uses bounded text and binary search');
});


test('MZ logging and the original exception survive failed diagnostic presentation', () => {
  const errors = [];
  const failure = new Error('guest error handler');
  const context = loadPmjsRuntime({
    Graphics: { width: 320, height: 240, _canvas: {}, printError() { throw failure; } },
    console: { error(message) { errors.push(message); } },
    document: { addEventListener() {}, createElement() { return { getContext() { throw new Error('canvas failed'); } }; } },
    PMJS: { web: { input: { addEventListener() {} }, presentation: {
      setLayers() {}, setHitRegion() {}, sync() { throw new Error('presentation failed'); }
    } } }
  });
  runModule(context, 'js/pmjs-rpgmaker/error-overlay.js');
  runModule(context, 'js/pmjs-mz/graphics.js');
  context.PMJS.methods.install();
  assert.throws(() => context.Graphics.printError('Fatal', 'initial failure'), error => error === failure);
  assert.match(errors[0], /initial failure/);
  assert.match(errors[1], /overlay failed/);
});


test('failed presentation cleanup does not interrupt MV resource recovery', () => {
  const env = setupMvGraphics();
  env.Graphics.printLoadingError('missing.png');
  env.Graphics._renderer._pmjsSyncPresentation = () => { throw new Error('display unavailable'); };
  assert.doesNotThrow(() => env.listeners.keydown({ keyCode: 13, preventDefault() {} }));
  assert.equal(env.retryCount(), 1);
  assert.equal(env.upperCanvas.style.opacity, 0);
  assert.match(env.errors.at(-1), /cleanup failed/);
});
