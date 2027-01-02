'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadPmjsRuntime, runModule } = require('../../helpers/runtime-context.cjs');

function fixture({ enabled = true, before = '' } = {}) {
  const context = loadPmjsRuntime({ console: { log() {}, warn() {}, error() {} },
    PMJS_GAME_CONFIG: { disableOptimizations: enabled ? [] : ['omori.background-blur'] } });
  vm.runInContext(`
    var blurs = [], next = 0;
    class Bitmap {
      constructor() { this.id = ++next; }
      static snap() { return new Bitmap(); }
      blur() { blurs.push(this.id); }
    }
    class Base {
      static snap() { return Bitmap.snap(); }
      static snapForBackground() { this._backgroundBitmap = this.snap(); this._backgroundBitmap.blur(); }
      static backgroundBitmap() { return this._backgroundBitmap; }
    }
    Base._backgroundBitmap = null;
    var SceneManager = class extends Base {
      static snapForBackground(blur = true) { this._backgroundBitmap = this.snap(); if (blur) this._backgroundBitmap.blur(); }
    };
    globalThis.SceneManager = SceneManager; globalThis.Bitmap = Bitmap;
    var reviewed = {
      'SceneManager.snapForBackground': SceneManager.snapForBackground,
      'SceneManager.snap': SceneManager.snap,
      'Bitmap.snap': Bitmap.snap
    }; ${before}`, context);
  context.PMJS.methods.sourceMismatch = (name, method) => context.reviewed[name] === method ? null : { name };
  runModule(context, 'patches/omori/background-blur.js');
  context.PMJS.phases.emit('afterGuestPlugins');
  const run = code => vm.runInContext(code, context);
  return { run, blurs: () => [...run('blurs')], state: () => context.PMJS.optimizations.reason('omori.background-blur') };
}

test('a snapshot nobody reads is never blurred, one that is read is blurred once', () => {
  const h = fixture();
  h.run('SceneManager.snapForBackground(); SceneManager.snapForBackground()');
  assert.deepEqual(h.blurs(), []);
  assert.equal(h.run('SceneManager.backgroundBitmap().id'), 2);
  assert.deepEqual(h.blurs(), [2]);
  h.run('SceneManager.backgroundBitmap()');
  assert.deepEqual(h.blurs(), [2]);
});

test('direct reads get the blurred bitmap and later blurs are immediate', () => {
  const h = fixture();
  h.run('SceneManager.snapForBackground()');
  assert.equal(h.run('SceneManager._backgroundBitmap.id'), 1);
  assert.deepEqual(h.blurs(), [1]);
  h.run('SceneManager._backgroundBitmap.blur()');
  assert.deepEqual(h.blurs(), [1, 1]);
  assert.equal(h.run('Object.keys(SceneManager._backgroundBitmap).join()'), 'id');
});

test('unblurred snapshots and plain snapshots stay as they are', () => {
  const h = fixture();
  h.run('SceneManager.snapForBackground(false); SceneManager.backgroundBitmap(); SceneManager.snap().blur()');
  assert.deepEqual(h.blurs(), [2]);
});

test('a snapshot method that exposes the background through another reference keeps immediate blur', () => {
  const h = fixture({ before: `
    SceneManager.snapForBackground = function() { const bitmap = this.snap(); bitmap.blur(); this.extra = this._backgroundBitmap = bitmap; };` });
  h.run('SceneManager.snapForBackground()');
  assert.match(h.state(), /unreviewed background snapshot method/);
  assert.deepEqual(h.blurs(), [1]);
  assert.equal(h.run("Object.hasOwn(SceneManager.extra, 'blur')"), false);
});

test('a late bitmap snapshot override keeps immediate blur', () => {
  const h = fixture();
  h.run('Bitmap.snap = function() { return new Bitmap(); }; SceneManager.snapForBackground()');
  assert.deepEqual(h.blurs(), [1]);
});

test('the disabled state and unknown managers keep immediate blurs', () => {
  const off = fixture({ enabled: false });
  off.run('SceneManager.snapForBackground()');
  assert.deepEqual(off.blurs(), [1]);
  const odd = fixture({ before: "Object.defineProperty(SceneManager, '_backgroundBitmap', { get() { return null; }, set() {} });" });
  assert.match(odd.state(), /unavailable/);
});
