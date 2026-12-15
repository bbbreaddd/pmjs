'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { parse } = require('../../runner/cli.cjs');
const { run } = require('../../runner/index.cjs');
const { validate, resolveDefaults } = require('../../runner/config.cjs');
const { temporaryDirectory } = require('../helpers/temp.cjs');
const { fixture, writeAddon } = require('./fixtures.cjs');

test('CLI parses the documented options including --config', () => {
  const value = parse(['--addon','a','--game-root','g','--bootstrap','b','--save-root','s',
    '--config','my-config.json','--width','640','--height','480','--image-warm-cache-bytes','1024',
    '--prepared-frame-cache-bytes','2097152',
    '--greenworks-module','steam/greenworks.js']);
  assert.equal(value.width, 640); assert.equal(value.height, 480);
  assert.equal(value.config, 'my-config.json');
  assert.equal(value.imageWarmCacheBytes, 1024);
  assert.equal(value.preparedFrameCacheBytes, 2097152);
  assert.equal(value.greenworksModule, 'steam/greenworks.js');
});

test('prepared page split threshold accepts the legacy configuration and environment', () => {
  const options = fixture('');
  const previous = process.env.PMJS_PREPARED_FRAME_CACHE_BYTES;
  try {
    delete process.env.PMJS_PREPARED_FRAME_CACHE_BYTES;
    assert.equal(validate(options).preparedPageSplitThresholdBytes, 33554432);
    for (const budget of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1,
      'invalid', null, true, {}]) {
      assert.throws(() => validate({ ...options, preparedFrameCacheBytes: budget }),
        /preparedFrameCacheBytes must be a non-negative safe integer/);
    }
    process.env.PMJS_PREPARED_FRAME_CACHE_BYTES = '2097152';
    assert.equal(validate(options).preparedPageSplitThresholdBytes, 2097152);
    assert.equal(validate({ ...options, preparedFrameCacheBytes: 0 }).preparedPageSplitThresholdBytes, 0);
    const config = path.join(options.gameRoot, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ preparedFrameCacheBytes: 4194304 }));
    assert.equal(validate({ ...options, config }).preparedPageSplitThresholdBytes, 4194304);
    assert.equal(validate({ ...options, config, preparedFrameCacheBytes: 0 }).preparedPageSplitThresholdBytes, 0);
    assert.equal(validate({ ...options, config, preparedPageSplitThresholdBytes: 8192 }).preparedPageSplitThresholdBytes, 8192);
    assert.throws(() => validate({ ...options, preparedPageSplitThresholdBytes: -1 }), /preparedPageSplitThresholdBytes/);
    process.env.PMJS_PREPARED_FRAME_CACHE_BYTES = '-1';
    assert.throws(() => validate(options), /preparedFrameCacheBytes/);
  } finally {
    if (previous === undefined) delete process.env.PMJS_PREPARED_FRAME_CACHE_BYTES;
    else process.env.PMJS_PREPARED_FRAME_CACHE_BYTES = previous;
  }
});

test('runner forwards the prepared page split threshold to native initialization', async () => {
  const options = fixture('globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};');
  options.assetPreparation = 'off';
  options.preparedFrameCacheBytes = 2097152;
  const host = require(options.addon);
  let initialized;
  host.initialize = value => { initialized = value; };
  await run(options);
  assert.equal(initialized.preparedPageSplitThresholdBytes, 2097152);
  delete options.preparedFrameCacheBytes;
  await run(options);
  assert.equal(initialized.preparedPageSplitThresholdBytes, 33554432);
});

test('prepared rendering controls are independent and enabled by default', async () => {
  const options = fixture('globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};');
  options.assetPreparation = 'off';
  for (const name of ['preparedCompactSampling', 'preparedCropUploads']) {
    assert.equal(validate(options)[name], true);
    for (const value of [null, 0, 'false']) {
      assert.throws(() => validate({ ...options, [name]: value }), /must be a boolean/);
    }
  }
  const config = path.join(options.gameRoot, 'render-config.json');
  fs.writeFileSync(config, JSON.stringify({ preparedCompactSampling: false, preparedCropUploads: true }));
  assert.equal(validate({ ...options, config }).preparedCompactSampling, false);
  assert.equal(validate({ ...options, config, preparedCompactSampling: true }).preparedCompactSampling, true);
  const host = require(options.addon);
  let initialized;
  host.initialize = value => { initialized = value; };
  await run({ ...options, preparedCompactSampling: false, preparedCropUploads: true });
  assert.equal(initialized.preparedCompactSampling, false);
  assert.equal(initialized.preparedCropUploads, true);
  await run({ ...options, preparedCompactSampling: true, preparedCropUploads: false });
  assert.equal(initialized.preparedCompactSampling, true);
  assert.equal(initialized.preparedCropUploads, false);
});

test('memory reducer configuration preserves the default and accepts an input override', () => {
  const options = fixture('');
  assert.equal(resolveDefaults(options).memoryReducer, undefined);
  const config = path.join(options.gameRoot, 'memory-config.json');
  fs.writeFileSync(config, JSON.stringify({ memoryReducer: false }));
  assert.equal(validate({ ...options, config }).memoryReducer, false);
  assert.equal(validate({ ...options, config, memoryReducer: true }).memoryReducer, true);
  assert.throws(() => resolveDefaults({ ...options, memoryReducer: 'false' }), /memoryReducer must be a boolean/);
});

test('image palettization defaults off and passes explicit opt-in to rendering and preparation', async () => {
  const options = fixture('globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};');
  options.assetPreparation = 'off';
  assert.equal(validate(options).imagePalettization, false);
  assert.equal(validate(options).assetPreparation.allowPalettes, false);
  assert.throws(() => validate({ ...options, imagePalettization: 'true' }), /must be a boolean/);
  const config = path.join(options.gameRoot, 'palette-config.json');
  fs.writeFileSync(config, JSON.stringify({ imagePalettization: true }));
  assert.equal(validate({ ...options, config }).imagePalettization, true);
  assert.equal(validate({ ...options, config }).assetPreparation.allowPalettes, true);
  assert.equal(validate({ ...options, config, imagePalettization: false }).imagePalettization, false);
  const host = require(options.addon);
  let initialized;
  host.initialize = value => { initialized = value; };
  await run(options);
  assert.equal(initialized.imagePalettization, false);
  await run({ ...options, config });
  assert.equal(initialized.imagePalettization, true);
});

test('validation rejects missing paths and invalid dimensions', () => {
  assert.throws(() => validate({}), /addon is required/);
  assert.throws(() => validate({ addon:'a', gameRoot:'g', bootstrap:'b', saveRoot:'s', width:0, height:1 }), /width/);
  assert.throws(() => validate({ addon:'a', gameRoot:'g', bootstrap:'b', saveRoot:'s', width:1, height:1,
    imageWarmCacheBytes: -1 }), /imageWarmCacheBytes/);
  assert.equal(Object.hasOwn(validate({ addon:'a', gameRoot:'g', bootstrap:'b', saveRoot:'s',
    width:1, height:1 }), 'imageWarmCacheBytes'), false);
  assert.equal(validate({ addon:'a', gameRoot:'g', bootstrap:'b', saveRoot:'s', width:1, height:1,
    imageWarmCacheBytes: 0 }).imageWarmCacheBytes, 0);
});

test('image warm cache supports game configuration with environment and explicit overrides', t => {
  const root = temporaryDirectory('pmjs-warm-config-');
  const config = path.join(root, 'config.json');
  const input = { addon: 'a', gameRoot: root, bootstrap: 'b', saveRoot: 's', config };
  const previous = process.env.PMJS_IMAGE_WARM_CACHE_BYTES;
  t.after(() => {
    if (previous === undefined) delete process.env.PMJS_IMAGE_WARM_CACHE_BYTES;
    else process.env.PMJS_IMAGE_WARM_CACHE_BYTES = previous;
  });
  delete process.env.PMJS_IMAGE_WARM_CACHE_BYTES;
  fs.writeFileSync(config, JSON.stringify({ imageWarmCacheBytes: 0 }));
  assert.equal(validate(input).imageWarmCacheBytes, 0);
  process.env.PMJS_IMAGE_WARM_CACHE_BYTES = '8192';
  assert.equal(validate(input).imageWarmCacheBytes, 8192);
  assert.equal(validate({ ...input, imageWarmCacheBytes: 4096 }).imageWarmCacheBytes, 4096);
  process.env.PMJS_IMAGE_WARM_CACHE_BYTES = 'invalid';
  assert.throws(() => validate(input), /imageWarmCacheBytes/);
});

test('validation auto-detects title and dimensions from config or package.json', () => {
  const tempDir = temporaryDirectory('pmjs-runner-config-');
  const configJson = path.join(tempDir, 'config.json');
  fs.writeFileSync(configJson, JSON.stringify({
    title: 'JSON Title',
    display: { width: 1280, height: 720 }
  }));
  const v1 = validate({ addon: 'a', gameRoot: tempDir, bootstrap: 'b', saveRoot: 's', config: configJson });
  assert.equal(v1.title, 'JSON Title');
  assert.equal(v1.width, 1280);
  assert.equal(v1.height, 720);

  const pkgDir = temporaryDirectory('pmjs-runner-pkg-');
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: 'Package Name',
    window: { title: 'Package Window Title', width: 960, height: 540 }
  }));
  const v2 = validate({ addon: 'a', gameRoot: pkgDir, bootstrap: 'b', saveRoot: 's' });
  assert.equal(v2.title, 'Package Window Title');
  assert.equal(v2.width, 960);
  assert.equal(v2.height, 540);

  const emptyDir = temporaryDirectory('pmjs-runner-empty-');
  const v3 = validate({ addon: 'a', gameRoot: emptyDir, bootstrap: 'b', saveRoot: 's' });
  assert.equal(v3.title, 'PMJS');
  assert.equal(v3.width, 816);
  assert.equal(v3.height, 624);

  const sysDir = temporaryDirectory('pmjs-runner-sys-');
  fs.mkdirSync(path.join(sysDir, 'data'));
  fs.writeFileSync(path.join(sysDir, 'data', 'System.json'), JSON.stringify({
    gameTitle: 'System Game Title'
  }));
  fs.writeFileSync(path.join(sysDir, 'package.json'), JSON.stringify({
    name: 'Package Name',
    window: { title: 'Package Window Title', width: 960, height: 720 }
  }));
  const v4 = validate({ addon: 'a', gameRoot: sysDir, bootstrap: 'b', saveRoot: 's' });
  assert.equal(v4.title, 'System Game Title');
  assert.equal(v4.width, 960);
  assert.equal(v4.height, 720);

  const pkgNameDir = temporaryDirectory('pmjs-runner-pkgname-');
  fs.writeFileSync(path.join(pkgNameDir, 'package.json'), JSON.stringify({
    name: 'Only Package Name'
  }));
  const v5 = validate({ addon: 'a', gameRoot: pkgNameDir, bootstrap: 'b', saveRoot: 's' });
  assert.equal(v5.title, 'Only Package Name');
});

test('validation rejects missing or malformed explicit config', () => {
  assert.throws(() => validate({
    addon: 'a', gameRoot: 'g', bootstrap: 'b', saveRoot: 's',
    config: '/nonexistent-config-file.json'
  }), /config file not found/);

  const tempDir = temporaryDirectory('pmjs-runner-bad-');
  const badJson = path.join(tempDir, 'bad.json');
  fs.writeFileSync(badJson, '{ bad json');
  assert.throws(() => validate({
    addon: 'a', gameRoot: tempDir, bootstrap: 'b', saveRoot: 's',
    config: badJson
  }), /invalid JSON in config file/);

  const badJs = path.join(tempDir, 'bad.js');
  fs.writeFileSync(badJs, 'throw new Error("bad config eval");');
  assert.throws(() => validate({
    addon: 'a', gameRoot: tempDir, bootstrap: 'b', saveRoot: 's',
    config: badJs
  }), /invalid JSON in config file/);
});

test('validation rejects malformed disableOptimizations but keeps well-formed configuration', () => {
  const tempDir = temporaryDirectory('pmjs-runner-opt-');
  const bad = path.join(tempDir, 'bad.json');
  fs.writeFileSync(bad, JSON.stringify({ disableOptimizations: ['terrax.native-lighting', 7] }));
  assert.throws(() => validate({
    addon: 'a', gameRoot: 'g', bootstrap: 'b', saveRoot: 's', config: bad,
  }), /disableOptimizations/);

  const good = path.join(tempDir, 'good.json');
  fs.writeFileSync(good, JSON.stringify({ disableOptimizations: ['terrax.native-lighting'] }));
  const value = validate({
    addon: 'a', gameRoot: 'g', bootstrap: 'b', saveRoot: 's', config: good,
  });
  assert.equal(value.title, 'PMJS');
});

test('unknown configuration optimization IDs fail the run at startup', async () => {
  const tempDir = temporaryDirectory('pmjs-runner-unknown-opt-');
  const config = path.join(tempDir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ disableOptimizations: ['terrax.nativeLight'] }));
  const modules = [
    'js/pmjs-core/config.js',
    'js/pmjs-core/optimizations.js',
    'js/pmjs-core/methods.js',
    'js/pmjs-rpgmaker/lifecycle.js',
    'js/pmjs-rpgmaker/plugins.js',
      'js/pmjs-rpgmaker/bootstrap.js',
      'js/pmjs-core/intl-warmup.js',
    'js/pmjs-mv/plugin-loader.js',
  ];
  const bootstrap = path.join(tempDir, 'bootstrap.js');
  fs.writeFileSync(bootstrap,
    `globalThis.PMJS_GAME_CONFIG = ${fs.readFileSync(config, 'utf8')};\n` +
    modules.map(module => fs.readFileSync(path.join(__dirname, '../..', module), 'utf8'))
      .join('\n'));
  // Standard boot initializes plugins, runs the last registration seam
  // (beforeBoot), then finalizes before game boot; finalization rejects
  // the requested-but-unregistered ID. Mirrors bootstrap.js ordering.
  fs.appendFileSync(bootstrap,
    '\npmjsMvInitializePlugins();\nPMJS.phases.emit(\'beforeBoot\');\nPMJS.optimizations.finalize();\n');
  const options = { addon: path.join(tempDir, 'addon.node'), gameRoot: tempDir,
    bootstrap, saveRoot: path.join(tempDir, 'save'), width: 320, height: 240,
    title: 'Test', config };
  options.addon = writeAddon(tempDir);
  require(options.addon).pollEvents = () => true;
  await assert.rejects(run(options), /Unknown PMJS optimization: terrax\.nativeLight/);
});

test('preparation workspace accepts bounded byte limits', () => {
  const options = fixture('');
  assert.equal(validate(options).assetPreparation.pageCodec, 'lz4');
  assert.equal(validate({ ...options, assetPreparation: { pageCodec: 'png' } }).assetPreparation.pageCodec, 'png');
  assert.equal(validate({ ...options, assetPreparation: { pageCodec: 'lz4' } }).assetPreparation.pageCodec, 'lz4');
  assert.throws(() => validate({ ...options, assetPreparation: { pageCodec: 'lz4hc3' } }), /pageCodec must be png or lz4/);
  assert.equal(validate(options).assetPreparation.workspaceBytes, 256 * 1024 * 1024);
  assert.equal(validate({ ...options, assetPreparation: null }).assetPreparation.workspaceBytes, 256 * 1024 * 1024);
  for (const workspaceBytes of [0, 64 * 1024 * 1024, 128 * 1024 * 1024, 256 * 1024 * 1024])
    assert.equal(validate({ ...options, assetPreparation: { workspaceBytes } }).assetPreparation.workspaceBytes, workspaceBytes);
  for (const workspaceBytes of [-1, 0.5, 268435457, NaN, '64'])
    assert.throws(() => validate({ ...options, assetPreparation: { workspaceBytes } }), /workspaceBytes must be an integer/);
});

test('CLI preserves guest arguments after the separator', () => {
  const options = parse(['--game-root', 'game', '--', 'test', '--custom', 'value']);
  assert.deepEqual(options.guestArguments, ['test', '--custom', 'value']);
});

test('launch arguments require an array of strings', () => {
  const options = fixture('');
  options.config = path.join(options.gameRoot, 'config.json');
  for (const launchArguments of ['--example', null, [42]]) {
    fs.writeFileSync(options.config, JSON.stringify({ launchArguments }));
    assert.throws(() => resolveDefaults(options), /launchArguments must be an array of strings/);
  }
});
