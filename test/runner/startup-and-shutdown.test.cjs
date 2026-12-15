'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { parse } = require('../../runner/cli.cjs');
const { run } = require('../../runner/index.cjs');
const { resolveDefaults } = require('../../runner/config.cjs');
const { fixture, writeAddon } = require('./fixtures.cjs');

test('importing the runner preserves the embedding process code-cache compatibility', () => {
  const runner = JSON.stringify(path.resolve(__dirname, '../../runner/index.cjs'));
  childProcess.execFileSync(require('node:process').execPath, ['-e', `
    const assert = require('node:assert/strict');
    const v8 = require('node:v8');
    const before = v8.cachedDataVersionTag();
    require(${runner});
    assert.equal(v8.cachedDataVersionTag(), before);
  `]);
});

test('script transforms use effective virtual source and retain the script filename', async () => {
  const options = fixture(`
    (function() {
    const assert = __pmjsBuiltinRequire('node:assert/strict');
    NativeHost.runtime.readGameScript = name => {
      assert.equal(name, 'virtual-plugin.js');
      return 'throw new Error("before transform");';
    };
    assert.throws(() => NativeHost.runtime.loadScript('virtual-plugin.js', source =>
      source.replace('before transform', 'after transform')), error => {
      assert.equal(error.message, 'after transform');
      assert.ok(error.stack.includes('virtual-plugin.js'));
      assert.ok(!error.stack.includes('inline-script.js'));
      return true;
    });
    NativeHost.runtime.readGameScript = () => null;
    assert.throws(() => NativeHost.runtime.loadScript('missing.js', () => {
      assert.fail('missing source must not be transformed');
    }), /cannot load script: missing.js/);
    globalThis.__pmjsTick = () => {};
    globalThis.__pmjsRender = () => {};
    })();
  `);
  options.assetPreparation = 'off'; options.mapPreparation = 'off';
  await run(options);
});

test('saved frame limit reaches the guest timing configuration at boot', async () => {
  const options = fixture(`
    if (__pmjsTimingConfig.renderHz !== 30) throw new Error('saved limit not applied');
    globalThis.__pmjsTick = () => {};
    globalThis.__pmjsRender = () => {};
  `);
  options.assetPreparation = 'off'; options.mapPreparation = 'off';
  fs.mkdirSync(path.join(options.saveRoot, 'runtime-settings'), { recursive: true });
  fs.writeFileSync(path.join(options.saveRoot, 'runtime-settings/settings.json'),
    JSON.stringify({ scale: 'default', frameRate: 30 }));
  await run(options);
});

test('filesystem replacements retain identity and restore host-scoped methods', async t => {
  const previous = globalThis.PMJS;
  t.after(() => { globalThis.PMJS = previous; });
  const options = fixture(`
    const assert = __pmjsBuiltinRequire('node:assert/strict');
    const hostCalls = [];
    globalThis.PMJS = { tasks: {
      runHost(fn, receiver, args) { hostCalls.push(fn); return fn.apply(receiver, args); },
      runFrame(fn) { return Promise.resolve(fn()); },
      stop() {}
    } };
    NativeHost.storage.writeText('source.txt', 'source');
    for (const service of [NativeHost.fs, NativeHost.storage]) {
      hostCalls.length = 0;
      const original = service.readText;
      assert.equal(service.readText, original);
      assert.equal(original('source.txt'), 'source');
      const patched = function(name) { return original(name) + ' patched'; };
      service.readText = patched;
      assert.equal(service.readText, patched);
      assert.equal(service.readText('source.txt'), 'source patched');
      if (service.readText === patched) service.readText = original;
      assert.equal(service.readText, original);
      assert.equal(service.readText('source.txt'), 'source');
      assert.equal(hostCalls.length, 3);
      assert(!hostCalls.includes(patched));
    }
    globalThis.__pmjsTick = () => {};
    globalThis.__pmjsRender = () => {};
  `);
  options.assetPreparation = 'off'; options.mapPreparation = 'off';
  const host = require(options.addon);
  host.fs.readText = function(name) {
    assert.equal(this, host.fs);
    assert.equal(name, 'source.txt');
    return 'source';
  };
  await run(options);
});

test('settings captures controller input while game frames continue', async () => {
  const clock = require('node:perf_hooks').performance;
  const oldNow = Object.getOwnPropertyDescriptor(clock, 'now');
  let now = 0, polls = 0;
  Object.defineProperty(clock, 'now', { configurable: true, value: () => now });
  const options = fixture(`
    globalThis.__settingsInputs = [];
    globalThis.__settingsRates = [];
    globalThis.__settingsTicks = 0;
    globalThis.__pmjsReceiveInput = value => __settingsInputs.push(value);
    globalThis.__pmjsTick = () => { __settingsTicks++; __settingsRates.push(__pmjsTimingConfig.renderHz); };
    globalThis.__pmjsRender = () => {};
  `);
  options.assetPreparation = 'off'; options.mapPreparation = 'off';
  const host = require(options.addon);
  host.pollEvents = () => ++polls <= 12;
  let snapshots = 0;
  host.input.snapshot = () => {
    now += 1000;
    snapshots++;
    const pressed = snapshots === 8 ? [13] : snapshots === 9 ? [15] : [];
    return { gamepads: [{ connected: true, index: 0, instance: 7,
      buttonsDown: [16, 0], buttonsPressed: pressed, axes: [0.5, 0] }] };
  };
  let shown = 0;
  host.runtime.settingsOverlay = () => ({ hasFont: true });
  host.runtime.settingsPresent = visible => { if (visible) shown++; };
  try {
    await run(options);
    assert(shown > 0);
    assert.equal(globalThis.__settingsTicks, globalThis.__settingsInputs.length);
    assert(globalThis.__settingsInputs.some(input => input.gamepads[0].buttonsDown.length === 0));
    assert(globalThis.__settingsTicks >= 7);
    assert(globalThis.__settingsRates.includes(30));
  } finally {
    if (oldNow) Object.defineProperty(clock, 'now', oldNow);
    else delete clock.now;
    delete globalThis.__settingsInputs;
    delete globalThis.__settingsTicks;
    delete globalThis.__settingsRates;
    delete globalThis.__pmjsReceiveInput;
  }
});

test('normal shutdown waits for pending preparation invalidation persistence', async t => {
  const options = fixture('globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};');
  options.assetCacheRoot = path.join(options.gameRoot, 'cache');
  fs.mkdirSync(path.join(options.gameRoot, 'img/pictures'), { recursive: true });
  fs.writeFileSync(path.join(options.gameRoot, 'img/pictures/test.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64'));
  const host = require(options.addon);
  host.assets.processImage = () => null;
  host.assets.installPrepared = () => ({ accepted: [], rejected: [] });
  let reported = false, failuresConsumed = false;
  host.assets.consumePreparationInvalidations = () => reported ? 0 : (reported = true, 1);
  host.assets.consumePreparationFailures = () => (failuresConsumed = true, ['img/pictures/test.png']);
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  let releaseWrite;
  const writeGate = new Promise(resolve => { releaseWrite = resolve; });
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (failuresConsumed && path.basename(path.dirname(String(to))) === 'invalidations') {
      failuresConsumed = false;
      signalStarted();
      await writeGate;
    }
    return rename(from, to);
  });
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  t.mock.method(console, 'warn', () => {});
  const running = run(options);
  await started;
  let finished = false;
  running.then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  releaseWrite();
  await running;
  assert.equal(finished, true);
});

test('runner loads its addon and bootstrap while allowing Node jobs to finish', async () => {
  const options = fixture('globalThis.__pmjsTick=()=>{};globalThis.__pmjsRender=()=>{};');
  const job = new Promise(resolve => setImmediate(resolve));
  await run(options);
  await job;
  assert.deepEqual(globalThis.NativeHost.runtime.platform(),
    { platform: process.platform, arch: process.arch });
  assert.deepEqual(globalThis.__pmjsGameInfo,
    { title: 'Test', width: 320, height: 240, displayWidth: 640, displayHeight: 480 });
  assert.equal(globalThis.NativeHost.render.setLogicalSize, undefined);
});

test('runner loads an explicit Greenworks module in the host before bootstrap', async () => {
  const options = fixture(`
    if (!NativeHost.greenworks.hostProcess) throw new Error('backend loaded with guest process');
    if (NativeHost.greenworks.initAPI() !== false) throw new Error('changed backend result');
    globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};
  `);
  options.assetPreparation = 'off'; options.mapPreparation = 'off';
  options.greenworksModule = path.join(options.gameRoot, 'greenworks.cjs');
  fs.writeFileSync(options.greenworksModule, `module.exports = {
    hostProcess: process === require('node:process'),
    initAPI() { return false; }, isSteamRunning() { return false; }
  };`);
  await run(options);
  assert.equal(globalThis.NativeHost.greenworks, require(options.greenworksModule));
});

test('missing, malformed and unloadable Greenworks modules fail before native initialization', async () => {
  const options = fixture('throw new Error("bootstrap should not run");');
  const host = require(options.addon);
  let initializations = 0;
  host.initialize = () => { initializations++; };
  options.greenworksModule = path.join(options.gameRoot, 'missing.cjs');
  await assert.rejects(run(options), error => error.code === 'MODULE_NOT_FOUND');
  options.greenworksModule = path.join(options.gameRoot, 'invalid.cjs');
  fs.writeFileSync(options.greenworksModule, 'module.exports = null;');
  await assert.rejects(run(options), /must export initAPI and isSteamRunning/);
  options.greenworksModule = path.join(options.gameRoot, 'invalid.node');
  fs.writeFileSync(options.greenworksModule, 'not a native addon');
  await assert.rejects(run(options), error => error.code === 'ERR_DLOPEN_FAILED');
  assert.equal(initializations, 0);
});

test('runner closes the initialized host when storage setup fails', async () => {
  const options = fixture('throw new Error("bootstrap should not run");');
  const host = require(options.addon);
  let quits = 0;
  host.runtime.quit = () => { quits++; };
  fs.writeFileSync(options.saveRoot, 'a file cannot be a save directory');
  await assert.rejects(run(options), /EEXIST|ENOTDIR/);
  assert.equal(quits, 1);
});

test('runner closes the host on frame failure and preserves the original error', async () => {
  const options = fixture('globalThis.__pmjsTick=()=>{};globalThis.__pmjsRender=()=>{};');
  const host = require(options.addon);
  const failure = new Error('frame failed');
  let polls = 0;
  host.pollEvents = () => { if (polls++ === 0) return true; throw failure; };
  let quits = 0;
  host.runtime.quit = () => { quits++; throw new Error('shutdown failed'); };
  await assert.rejects(run(options), error => error === failure);
  assert.equal(quits, 1);
});

test('bootstrap and tick failures reject the run', async () => {
  const clock = require('node:perf_hooks').performance;
  const oldNow = Object.getOwnPropertyDescriptor(clock, 'now');
  let now = 0;
  Object.defineProperty(clock, 'now', { configurable: true, value: () => (now += 100) });
  try {
    const bootstrap = fixture('throw new Error("bootstrap failure")');
    bootstrap.assetPreparation = 'off'; bootstrap.mapPreparation = 'off';
    await assert.rejects(run(bootstrap), /bootstrap failure/);
    const tick = fixture('globalThis.__pmjsTick=()=>{throw new Error("tick failure")};globalThis.__pmjsRender=()=>{};');
    tick.assetPreparation = 'off'; tick.mapPreparation = 'off';
    tick.addon = writeAddon(tick.gameRoot, [true, true]);
    await assert.rejects(run(tick), /tick failure/);
  } finally {
    if (oldNow) Object.defineProperty(clock, 'now', oldNow);
    else delete clock.now;
  }
});

test('runner uses configured launch arguments unless the command line replaces them', async () => {
  const options = fixture('globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};');
  options.assetPreparation = 'off';
  options.config = path.join(options.gameRoot, 'config.json');
  fs.writeFileSync(options.config, JSON.stringify({ launchArguments: ['--example', 'value with spaces'] }));
  await run(options);
  assert.deepEqual(require(options.addon).runtime.arguments, ['--example', 'value with spaces']);
  const cli = parse(['--', '--replacement']);
  assert.deepEqual(resolveDefaults({ ...options, ...cli }).guestArguments, ['--replacement']);
  assert.deepEqual(resolveDefaults({ ...options, ...parse(['--']) }).guestArguments, []);
  assert.deepEqual(resolveDefaults({ ...options, ...parse([]) }).guestArguments, ['--example', 'value with spaces']);
});

test('program cache uses the writable preparation root during native initialization', async () => {
  for (const configured of [false, true]) {
    const options = fixture('globalThis.__pmjsTick = () => {}; globalThis.__pmjsRender = () => {};');
    options.assetPreparation = 'off'; options.mapPreparation = 'off';
    if (configured) options.assetCacheRoot = path.join(options.saveRoot, 'custom-cache');
    fs.appendFileSync(options.addon,
      '\nmodule.exports.initialize = options => { module.exports.initialization = options; };');
    await run(options);
    assert.equal(require(options.addon).initialization.programCacheRoot,
      path.join(options.assetCacheRoot || path.join(options.saveRoot, 'asset-cache'), 'programs'));
  }
});
