'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { prepareAssets } = require('../../runner/preparation/index.cjs');
const { validate } = require('../../runner/config.cjs');
const { parse } = require('../../runner/cli.cjs');
const { PNG, fixture } = require('./fixtures.cjs');

test('palette policy partitions preparation caches and reaches the processor', async () => {
  const f = fixture(), original = f.native.assets.processImage, policies = [];
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => { policies.push(args[5].allowPalettes); return original(...args); };
  assert.equal((await prepareAssets(f)).generated, 1);
  assert.equal((await prepareAssets(f)).hits, 1);
  assert.equal((await prepareAssets({ ...f, allowPalettes: true })).generated, 1);
  assert.equal((await prepareAssets({ ...f, allowPalettes: true })).hits, 1);
  assert.equal((await prepareAssets(f)).generated, 1);
  assert.deepEqual(policies, [false, true, false]);
});

test('workspace limits reach capable processors without invalidating cached output', async () => {
  const f = fixture(), original = f.native.assets.processImage;
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => {
    assert.equal(args[4], null);
    assert.deepEqual(args[5], { workspaceBytes: 0, allowPalettes: false, allowAstc: false, astcQuality: 'medium' });
    return original(...args);
  };
  const cold = await prepareAssets({ ...f, workspaceBytes: 0 });
  assert.equal(cold.generated, 1);
  const warm = await prepareAssets({ ...f, workspaceBytes: 128 * 1024 * 1024 });
  assert.equal(warm.generated, 0);
  assert.equal(warm.hits, 1);
  for (const workspaceBytes of [-1, 1.5, 268435457, NaN, '64'])
    await assert.rejects(prepareAssets({ ...f, workspaceBytes }), /workspaceBytes must be an integer/);
});

test('workspace-constrained cache entries are reconsidered after the budget increases', async () => {
  const f = fixture(), original = f.native.assets.processImage;
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => {
    const descriptor = await original(...args);
    return { ...descriptor, workspaceConstrained: args[5].workspaceBytes === 0 };
  };
  assert.equal((await prepareAssets({ ...f, workspaceBytes: 0 })).generated, 1);
  const improved = await prepareAssets({ ...f, workspaceBytes: 128 * 1024 * 1024 });
  assert.equal(improved.generated, 1);
  assert.equal(f.jobs, 2);
  assert.equal((await prepareAssets({ ...f, workspaceBytes: 128 * 1024 * 1024 })).generated, 0);
  assert.equal(f.jobs, 2);
});

test('a failed workspace upgrade keeps and installs the prior validated output', async () => {
  const f = fixture(), processImage = f.native.assets.processImage;
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => ({ ...await processImage(...args), workspaceConstrained: args[5].workspaceBytes === 0 });
  const first = await prepareAssets({ ...f, workspaceBytes: 0 });
  const previousDirectory = first.entries[0].directory;
  f.native.assets.processImage = async () => { throw new Error('simulated allocation failure'); };
  const upgrade = await prepareAssets({ ...f, workspaceBytes: 128 * 1024 * 1024 });
  assert.equal(upgrade.failedFiles, 0);
  assert.equal(upgrade.generated, 0);
  assert.equal(upgrade.installed, 1);
  assert.equal(upgrade.entries[0].directory, previousDirectory);
  assert.ok(fs.existsSync(path.join(previousDirectory, 'page-0.png')));
  const { prepareGameAssets } = require('../../runner/preparation/index.cjs');
  const repeated = await prepareGameAssets({ ...f, workspaceBytes: 128 * 1024 * 1024 });
  repeated.releaseCacheLease?.();
  assert.equal(repeated.outcomeCounts['reused-local'], 1);
});

test('workspace recovery retains packaged source and page storage metadata', async () => {
  const f = fixture(), processImage = f.native.assets.processImage;
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => ({ ...await processImage(...args), workspaceConstrained: true });
  const first = await prepareAssets({ ...f, workspaceBytes: 0 });
  const storage = { version: 1, width: 1, height: 1, channels: 4, paletteBits: 0,
    source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] };
  const descriptor = { ...first.entries[0].descriptor, workspaceConstrained: false,
    pages: first.entries[0].descriptor.pages.map(page => ({ ...page, storage })) };
  const checksum = crypto.createHash('sha256').update(PNG).digest('hex');
  const portableIndex = { images: [{ source: f.source, sourceHash: checksum, recipe: null,
    encryptionSettingsSha256: null, descriptor, storage,
    outputs: [{ path: 'assets/images/' + path.basename(first.entries[0].directory) + '/page-0.png', hash: checksum }] }] };
  let installedStorage;
  f.native.assets.installImageStorage = entries => {
    installedStorage = entries;
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  f.native.assets.processImage = async () => { throw new Error('simulated allocation failure'); };
  const recovered = await prepareAssets({ ...f, workspaceBytes: 128 * 1024 * 1024, portableIndex });
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.installed, 1);
  assert.equal(recovered.entries[0].directory, first.entries[0].directory);
  assert.deepEqual(installedStorage[0].storage, storage);
  assert.deepEqual(recovered.entries[0].descriptor.pages[0].storage, storage);
});

for (const value of [undefined, 0, {}, { accepted: [], rejected: null }])
  test('unexpected image installer response fails preparation: ' + JSON.stringify(value), async () => {
    const f = fixture();
    f.native.assets.installPrepared = () => value;
    const result = await prepareAssets(f);
    assert.match(result.error, /invalid prepared images installation report/);
    assert.equal(result.installed, 0);
  });

test('workspace-limited negative decisions are reconsidered when the budget increases', async () => {
  const f = fixture(), processImage = f.native.assets.processImage;
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => args[5].workspaceBytes === 0
    ? { resultVersion: 1, descriptor: null, workspaceConstrained: true }
    : processImage(...args);
  const constrained = await prepareAssets({ ...f, workspaceBytes: 0 });
  assert.equal(constrained.fallback, 1);
  assert.equal(constrained.generated, 1);
  const improved = await prepareAssets({ ...f, workspaceBytes: 128 * 1024 * 1024 });
  assert.equal(improved.installed, 1);
  assert.equal(improved.generated, 1);
  assert.equal(f.jobs, 1);
});

test('portable constrained layouts generated with a larger budget remain reusable on smaller devices', async () => {
  const f = fixture(), original = f.native.assets.processImage, layouts = [];
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => { layouts.push(args[4]); return original(...args); };
  const stage = path.join(f.root, 'portable-stage'); fs.mkdirSync(stage);
  const descriptor = await original(f.source, stage);
  descriptor.workspaceConstrained = true;
  const portableIndex = { images: [{ source: f.source,
    sourceHash: crypto.createHash('sha256').update(PNG).digest('hex'), recipe: null,
    encryptionSettingsSha256: null, descriptor, outputs: [],
    resolvedSettings: { allowPalettes: false, allowAstc: false, astcQuality: null, pageCodec: 'png', workspaceBytes: 0 } }] };
  await prepareAssets({ ...f, workspaceBytes: 0, portableIndex });
  assert.equal(layouts[0], descriptor);
});

test('explicit runtime policies override portable defaults and change the effective cache key', async () => {
  const f = fixture(), observed = [], original = f.native.assets.processImage;
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => { observed.push({ recipe: args[2], options: args[5] }); return original(...args); };
  const packaged = { policies: { [f.source]: { recipe: { grid: [1, 1], backdrop: [0, 0, 0, 0] }, astc: { enabled: true }, lossless: true } }, images: [] };
  await prepareAssets({ ...f, astc: { enabled: false }, losslessPrefixes: [],
    recipes: [{ source: f.source, sourceHash: crypto.createHash('sha256').update(PNG).digest('hex'),
      grid: [1, 1], backdrop: [1, 0, 0, 255] }], portableIndex: packaged });
  assert.deepEqual(observed[0].recipe.grid, [1, 1]);
  assert.deepEqual(observed[0].recipe.backdrop, [1, 0, 0, 255]);
  assert.equal(observed[0].options.allowAstc, false);
  await prepareAssets({ ...f, astc: { enabled: true }, losslessPrefixes: [], recipes: [], portableIndex: packaged });
  assert.equal(observed.length, 2, 'changed effective settings regenerate the prepared result');
  assert.equal(observed[1].options.allowAstc, true);
  assert.deepEqual(observed[1].recipe.grid, [1, 1], 'an omitted per-asset runtime recipe leaves the packaged recipe as its default');
});

test('runner resolves default cache, config-relative recipes and explicit CLI overrides', () => {
  const f = fixture();
  const cfg = path.join(f.root, 'config.json');
  const recipesFile = path.join(f.root, 'recipes.json');
  fs.writeFileSync(recipesFile, '[]');
  fs.writeFileSync(cfg, JSON.stringify({ assetPreparation: { enabled: false, cacheRoot: 'cache-near-config', recipes: 'recipes.json' } }));
  const base = { addon: 'a', bootstrap: 'b', gameRoot: f.gameRoot, saveRoot: path.join(f.root, 'save') };
  assert.equal(validate(base).assetPreparation.cacheRoot, path.join(f.root, 'save/asset-cache'));
  assert.equal(validate(base).assetPreparation.verifyHashes, false);
  assert.equal(validate({ ...base, assetPreparation: { verifyHashes: true } }).assetPreparation.verifyHashes, true);
  assert.throws(() => validate({ ...base, assetPreparation: { verifyHashes: 'yes' } }), /verifyHashes must be a boolean/);
  const configured = validate({ ...base, config: cfg });
  assert.equal(configured.assetPreparation.enabled, false);
  assert.equal(configured.assetPreparation.cacheRoot, path.join(f.root, 'cache-near-config'));
  const cli = parse(['--asset-preparation', 'on', '--asset-cache-root', f.cacheRoot, '--asset-recipes', recipesFile]);
  assert.equal(validate({ ...base, config: cfg, ...cli }).assetPreparation.enabled, true);
  assert.equal(validate({ ...base, config: cfg, ...cli }).assetPreparation.cacheRoot, f.cacheRoot);
  assert.throws(() => validate({ ...base, assetPreparation: 'maybe' }), /on or off/);
});
