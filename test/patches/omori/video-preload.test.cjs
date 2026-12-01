'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('failed video preloads are evicted without clearing pending or healthy entries', () => {
  const cache = new Map();
  function loadVideo(name) {
    if (!cache.has(name)) {
      cache.set(name, { baseTexture: { source: new EventTarget(), hasLoaded: false } });
    }
    return cache.get(name);
  }
  const player = {
    loadVideo,
    newVideo: name => ({ texture: loadVideo(name) }),
    releaseVideo: name => cache.delete(name),
    isReady: () => [...cache.values()].every(texture => texture.baseTexture.hasLoaded),
  };
  const warnings = [];
  const script = path.join(__dirname, '../../../patches/omori/video-preload.js');
  vm.runInNewContext(fs.readFileSync(script, 'utf8'), {
    PMJS: { plugins: { optimizeMethod() {}, onLoaded(name, id, install) {
      assert.equal(name, 'YSP_VideoPlayer');
      install();
    } } },
    ysp: { VideoPlayer: player },
    console: { warn: (...args) => warnings.push(args) },
  });

  const failed = player.loadVideo('missing.webm');
  const valid = player.newVideo('credits.webm').texture;
  failed.baseTexture.source.dispatchEvent(new Event('error'));
  assert.equal(cache.has('missing.webm'), false);
  assert.equal(player.isReady(), false);
  valid.baseTexture.hasLoaded = true;
  valid.baseTexture.source.dispatchEvent(new Event('canplay'));
  assert.equal(player.isReady(), true);
  assert.equal(warnings.length, 1);

  const stale = player.loadVideo('retry.webm');
  player.releaseVideo('retry.webm');
  const current = player.loadVideo('retry.webm');
  stale.baseTexture.source.dispatchEvent(new Event('error'));
  assert.equal(cache.get('retry.webm'), current);
  current.baseTexture.source.dispatchEvent(new Event('error'));
  assert.equal(player.isReady(), true);
});

function readinessFixture(qualified = true) {
  const { loadPmjsRuntime, runModule } = require('../../helpers/runtime-context.cjs');
  let ready = false, calls = 0;
  function Interpreter() {}
  const original = function() {
    calls++;
    this._branch[this._indent] = ready;
    if (!ready) this._index += 3;
    return true;
  };
  Interpreter.prototype.command111 = original;
  const player = { isReady: () => ready, loadVideo() {}, newVideo() {}, releaseVideo() {} };
  const ctx = loadPmjsRuntime({ Game_Interpreter: Interpreter, ysp: { VideoPlayer: player },
    console: { log() {}, warn() {}, error() {} } });
  ctx.PMJS.methods.matchesSource = (fn, expected) => {
    assert.deepEqual(Array.from(expected), ['34ed9fdd7e33f8bc839cefd56f609e895d77aa3fd482c037b1aa45551c455a32']);
    return qualified && fn === original;
  };
  runModule(ctx, 'patches/omori/video-preload.js');
  ctx.PMJS.plugins.snapshotEffectiveManifest([{ name: 'YEP_CoreEngine', status: true }, { name: 'YSP_VideoPlayer', status: true }]);
  ctx.PMJS.plugins.execute('YEP_CoreEngine', () => {});
  ctx.PMJS.plugins.execute('YSP_VideoPlayer', () => {});
  ctx.PMJS.plugins.finish(); ctx.PMJS.phases.emit('afterGuestPlugins'); ctx.PMJS.methods.install();
  const interpreter = new Interpreter(), waits = [];
  interpreter._list = [[112,0], [111,1], [113,2], [0,2], [412,1], [0,1], [413,0]]
    .map(([code, indent]) => ({ code, indent }));
  interpreter._params = [12, 'ysp.VideoPlayer.isReady()'];
  interpreter._index = 1; interpreter._indent = 1; interpreter._branch = {};
  interpreter.wait = n => waits.push(n);
  return { ctx, interpreter, player, waits, calls: () => calls, ready: value => { ready = value; } };
}

test('pending video loop yields after the original branch and preserves its index change', () => {
  const h = readinessFixture();
  assert.equal(h.interpreter.command111(), true);
  assert.equal(h.calls(), 1); assert.equal(h.interpreter._branch[1], false);
  assert.equal(h.interpreter._index, 4); assert.deepEqual(h.waits, [1]);
  h.interpreter._index = 1; h.ready(true);
  h.interpreter.command111();
  assert.equal(h.interpreter._branch[1], true); assert.deepEqual(h.waits, [1]);
});

test('ordinary branches, changed predicates and loops with additional work retain ordinary timing', () => {
  for (const change of [h => { h.interpreter._list[2].code = 355; },
    h => { h.interpreter._params[1] = 'otherPredicate()'; },
    h => { h.player.isReady = () => false; }]) {
    const h = readinessFixture(); change(h); h.interpreter.command111();
    assert.equal(h.calls(), 1); assert.deepEqual(h.waits, []);
  }
});

test('unrecognized conditional handler retains ordinary timing', () => {
  const h = readinessFixture(false); h.interpreter.command111();
  assert.equal(h.calls(), 1); assert.deepEqual(h.waits, []);
  assert.equal(h.ctx.PMJS.optimizations.dump().find(x => x.id === 'omori.video-ready-wait').enabled, false);
});
