'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { parse } = require('../../runner/cli.cjs');
const { run } = require('../../runner/index.cjs');
const { validate, resolveDefaults } = require('../../runner/config.cjs');
const { temporaryDirectory } = require('../helpers/temp.cjs');
const { fixture } = require('./fixtures.cjs');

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
    for (const budget of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, 'invalid', null]) {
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

function renderingFixture() {
  return { ...fixture('globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};'), assetPreparation: 'off' };
}

async function initialize(options) {
  let initialized;
  require(options.addon).initialize = value => { initialized = value; };
  await run(options);
  return initialized;
}

test('runner forwards the prepared page split threshold to native initialization', async () => {
  const options = renderingFixture();
  options.preparedFrameCacheBytes = 2097152;
  assert.equal((await initialize(options)).preparedPageSplitThresholdBytes, 2097152);
  delete options.preparedFrameCacheBytes;
  assert.equal((await initialize(options)).preparedPageSplitThresholdBytes, 33554432);
});

test('prepared rendering controls are independent and enabled by default', async () => {
  const options = renderingFixture();
  for (const name of ['preparedCompactSampling', 'preparedCropUploads']) {
    assert.equal(validate(options)[name], true);
    assert.throws(() => validate({ ...options, [name]: 'false' }), /must be a boolean/);
  }
  const config = path.join(options.gameRoot, 'render-config.json');
  fs.writeFileSync(config, JSON.stringify({ preparedCompactSampling: false, preparedCropUploads: true }));
  assert.equal(validate({ ...options, config }).preparedCompactSampling, false);
  assert.equal(validate({ ...options, config, preparedCompactSampling: true }).preparedCompactSampling, true);
  const cropOnly = await initialize({ ...options, preparedCompactSampling: false, preparedCropUploads: true });
  assert.equal(cropOnly.preparedCompactSampling, false);
  assert.equal(cropOnly.preparedCropUploads, true);
  const compactOnly = await initialize({ ...options, preparedCompactSampling: true, preparedCropUploads: false });
  assert.equal(compactOnly.preparedCompactSampling, true);
  assert.equal(compactOnly.preparedCropUploads, false);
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
  const options = renderingFixture();
  assert.equal(validate(options).imagePalettization, false);
  assert.equal(validate(options).assetPreparation.allowPalettes, false);
  assert.throws(() => validate({ ...options, imagePalettization: 'true' }), /must be a boolean/);
  const config = path.join(options.gameRoot, 'palette-config.json');
  fs.writeFileSync(config, JSON.stringify({ imagePalettization: true }));
  assert.equal(validate({ ...options, config }).imagePalettization, true);
  assert.equal(validate({ ...options, config }).assetPreparation.allowPalettes, true);
  assert.equal(validate({ ...options, config, imagePalettization: false }).imagePalettization, false);
  assert.equal((await initialize(options)).imagePalettization, false);
  assert.equal((await initialize({ ...options, config })).imagePalettization, true);
});

test('validation rejects missing paths and invalid dimensions', () => {
  assert.throws(() => validate({}), /addon is required/);
  const input = { addon: 'a', gameRoot: 'g', bootstrap: 'b', saveRoot: 's', width: 1, height: 1 };
  assert.throws(() => validate({ ...input, width: 0 }), /width/);
  assert.throws(() => validate({ ...input, imageWarmCacheBytes: -1 }), /imageWarmCacheBytes/);
  assert.equal(Object.hasOwn(validate(input), 'imageWarmCacheBytes'), false);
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
  const gameRoot = temporaryDirectory('pmjs-runner-bad-');
  const config = path.join(gameRoot, 'config.json');
  const input = { addon: 'a', gameRoot, bootstrap: 'b', saveRoot: 's', config };
  assert.throws(() => validate(input), /config file not found/);
  fs.writeFileSync(config, '{ bad json');
  assert.throws(() => validate(input), /invalid JSON in config file/);
  const script = path.join(gameRoot, 'config.js');
  fs.writeFileSync(script, 'throw new Error("config executed");');
  assert.throws(() => validate({ ...input, config: script }), /invalid JSON in config file/);
});

test('disableOptimizations accepts only string IDs', () => {
  const gameRoot = temporaryDirectory('pmjs-runner-opt-');
  const config = path.join(gameRoot, 'config.json');
  const input = { addon: 'a', gameRoot, bootstrap: 'b', saveRoot: 's', config };
  fs.writeFileSync(config, JSON.stringify({ disableOptimizations: ['terrax.native-lighting', 7] }));
  assert.throws(() => validate(input), /disableOptimizations/);
  fs.writeFileSync(config, JSON.stringify({ disableOptimizations: ['terrax.native-lighting'] }));
  assert.doesNotThrow(() => validate(input));
});

test('unknown configuration optimization IDs fail the run at startup', async () => {
  const options = fixture('');
  options.config = path.join(options.gameRoot, 'config.json');
  const { config } = options;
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
  const { bootstrap } = options;
  fs.writeFileSync(bootstrap,
    `globalThis.PMJS_GAME_CONFIG = ${fs.readFileSync(config, 'utf8')};\n` +
    modules.map(module => fs.readFileSync(path.join(__dirname, '../..', module), 'utf8'))
      .join('\n'));
  // Standard boot initializes plugins, runs the last registration seam
  // (beforeBoot), then finalizes before game boot; finalization rejects
  // the requested-but-unregistered ID. Mirrors bootstrap.js ordering.
  fs.appendFileSync(bootstrap,
    '\npmjsMvInitializePlugins();\nPMJS.phases.emit(\'beforeBoot\');\nPMJS.optimizations.finalize();\n');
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
  for (const workspaceBytes of [0, 64 * 1024 * 1024, 256 * 1024 * 1024])
    assert.equal(validate({ ...options, assetPreparation: { workspaceBytes } }).assetPreparation.workspaceBytes, workspaceBytes);
  for (const workspaceBytes of [-1, 0.5, 268435457, '64'])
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

test('map override respects the master preparation switch', () => {
  const input = { addon: 'a', bootstrap: 'b', gameRoot: 'g', saveRoot: 's' };
  const maps = overrides => validate({ ...input, ...overrides }).assetPreparation.maps;
  assert.equal(maps(), true);
  assert.equal(maps({ assetPreparation: { maps: false }, mapPreparation: 'on' }), true);
  assert.equal(maps(parse(['--map-preparation', 'off'])), false);
  assert.throws(() => maps({ mapPreparation: 'maybe' }), /mapPreparation/);
  assert.equal(maps({ assetPreparation: 'off', mapPreparation: 'on' }), false);
});

test('runner resolves default cache, config-relative recipes and explicit CLI overrides', () => {
  const root = temporaryDirectory('pmjs-recipes-');
  const cfg = path.join(root, 'config.json');
  const recipesFile = path.join(root, 'recipes.json');
  fs.writeFileSync(recipesFile, '[]');
  fs.writeFileSync(cfg, JSON.stringify({ assetPreparation: { enabled: false, cacheRoot: 'cache-near-config', recipes: 'recipes.json' } }));
  const base = { addon: 'a', bootstrap: 'b', gameRoot: root, saveRoot: path.join(root, 'save') };
  assert.equal(validate(base).assetPreparation.cacheRoot, path.join(root, 'save/asset-cache'));
  assert.equal(validate(base).assetPreparation.verifyHashes, false);
  assert.equal(validate({ ...base, assetPreparation: { verifyHashes: true } }).assetPreparation.verifyHashes, true);
  assert.throws(() => validate({ ...base, assetPreparation: { verifyHashes: 'yes' } }), /verifyHashes must be a boolean/);
  const configured = validate({ ...base, config: cfg });
  assert.deepEqual(configured.assetPreparation.recipes, []);
  assert.equal(configured.assetPreparation.enabled, false);
  assert.equal(configured.assetPreparation.cacheRoot, path.join(root, 'cache-near-config'));
  const cli = parse(['--asset-preparation', 'on', '--asset-cache-root', path.join(root, 'cache'), '--asset-recipes', recipesFile]);
  assert.equal(validate({ ...base, config: cfg, ...cli }).assetPreparation.enabled, true);
  assert.equal(validate({ ...base, config: cfg, ...cli }).assetPreparation.cacheRoot, path.join(root, 'cache'));
  assert.throws(() => validate({ ...base, assetPreparation: 'maybe' }), /on or off/);
});
