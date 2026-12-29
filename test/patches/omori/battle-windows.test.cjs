'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadPmjsRuntime, runModule } = require('../../helpers/runtime-context.cjs');

function fixture(ready = true) {
  const calls = [], mods = { valid: true };
  class Scene_Battle {}
  class Bitmap {
    isReady() { return ready; }
    addLoadListener(fn) {
      if (this.isReady()) fn();
      else this.notify = fn;
    }
  }
  const bitmap = new Bitmap();
  class Window {
    initialize() { this._width = this._height = 0; this._padding = 18; }
    _roundWhUp() { this._width = Math.ceil(this._width); this._height = Math.ceil(this._height); }
    _refreshAllParts() {
      this._roundWhUp();
      calls.push([this._width, this._height, this._padding, this._windowskin.isReady()]);
    }
    _onWindowskinLoad() { this._refreshAllParts(); }
    set windowskin(value) {
      this._windowskin = value;
      value.addLoadListener(this._onWindowskinLoad.bind(this));
    }
    set padding(value) { this._padding = value; this._refreshAllParts(); }
    move() { throw Error('unexpected move'); }
  }
  class Window_Base extends Window {
    loadWindowskin() { this.windowskin = bitmap; }
    updatePadding() { assert.equal(this._width, 61); this.padding = 4; }
    updateBackOpacity() { calls.push('opacity'); }
    updateTone() { calls.push('tone'); }
    createContents() { calls.push('contents'); }
  }
  const base = { Window_Base_initialize() { calls.push('ordinary'); return 10; } };
  const manager = { _scene: new Scene_Battle() };
  const context = loadPmjsRuntime({ _TDS_: { OmoriBASE: base }, Window, Window_Base, Bitmap,
    Scene_Battle, SceneManager: manager, ImageManager: { loadSystem: () => bitmap },
    PMJS: { omori: { sourceIdentity: () => ({ reviewed: true, mods }) },
      methods: { matchesSource: () => true },
      optimizations: { install: d => d.install(), isEnabled: () => true, refuse() {} } } }, []);
  runModule(context, 'patches/omori/battle-windows.js');
  const target = new Window_Base();
  return { calls, target, mods, manager, load() { ready = true; bitmap.notify(); },
    init: () => base.Window_Base_initialize.call(target, 7, 8, 60.1, 34.5) };
}

test('ready battle skin paints only at rounded dimensions and final padding', () => {
  const f = fixture();
  f.init();
  assert.deepEqual(f.calls, [[61, 35, 4, true], 'opacity', 'tone', 'contents']);
  const w = f.target;
  assert.deepEqual([w.x, w.y, w._opening, w._closing, w._dimmerSprite], [7, 8, false, false, null]);
});

test('pending battle skin repaints when loaded', () => {
  const f = fixture(false);
  f.init();
  f.load();
  assert.deepEqual(f.calls, [[61, 35, 4, false], 'opacity', 'tone', 'contents', [61, 35, 4, true]]);
});

test('other scenes and custom layout hooks retain ordinary initialization', () => {
  for (const change of [
    f => { f.manager._scene = {}; },
    f => { f.mods.valid = false; },
    f => { f.target._refreshFrame = () => {}; },
    f => { f.target.move = () => {}; },
    f => Object.defineProperty(f.target, 'padding', { set() {} }),
    f => Object.defineProperty(f.target, 'windowskin', { set() {} })
  ]) {
    const f = fixture();
    change(f);
    assert.equal(f.init(), 10);
    assert.deepEqual(f.calls, ['ordinary']);
  }
});
