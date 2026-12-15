'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { prepareGameAssets } = require('../../runner/preparation/index.cjs');
const { openPreparation } = require('../../runner/preparation/state.cjs');
const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
const { fixture, PNG, hash } = require('./fixtures.cjs');

test('completed startup catalog restores without inventory, and invalidations force preparation', async () => {
  const f = fixture(), assets = f.options.native.assets;
  assets.installPrepared = (entries, capture) => {
    for (const entry of entries) if (capture) entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  let activated;
  assets.installPreparedCatalog = entries => { activated = entries; return { accepted: entries.map(entry => entry.source), rejected: [] }; };
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, fastStartup: true };
  const cold = await prepareGameAssets(options);
  assert.equal(cold.catalogSaved, true);
  cold.releaseCacheLease();
  const inventory = f.options.native.fs = { inventory() { throw new Error('inventory must not run'); } };
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const warm = await loadCatalog(options);
  assert.ok(warm?.images.catalogHit);
  assert.equal(activated.length, 1);
  warm.releaseCacheLease();
  const installCatalog = assets.installPreparedCatalog;
  assets.installPreparedCatalog = () => undefined;
  assert.equal(await loadCatalog(options), null, 'an invalid installer response cannot authorize the fast path');
  assert.ok(f.warnings.at(-1).includes('invalid image catalog installation report'));
  assets.installPreparedCatalog = () => { throw Object.assign(new Error('fixture missing prepared page'), { code: 'ENOENT' }); };
  assert.equal(await loadCatalog(options), null);
  assert.ok(f.warnings.at(-1).includes('fixture missing prepared page'));
  assets.installPreparedCatalog = installCatalog;
  assert.equal(await loadCatalog({ ...options, pageCodec: 'lz4' }), null, 'configuration changes reject the catalog');
  assert.equal(await loadCatalog({ ...options, virtualFiles: { overrides: { data: { '.json': '.pack' } } } }),
    null, 'file override changes reject the catalog');
  await warm.invalidate('img/pictures/a.png');
  assert.equal(await loadCatalog(options), null, 'observed failures force a fresh preparation');
  delete f.options.native.fs;
  assert.ok(inventory);
  const rebuilt = await prepareGameAssets({ ...options, verifyHashes: true, forceRebuild: true });
  assert.equal(rebuilt.catalogSaved, true, 'an explicit full verification produces a new catalog');
  assert.equal(f.jobs.length, 2, 'changed source is prepared again');
  rebuilt.releaseCacheLease();
  const afterRebuild = await loadCatalog(options);
  assert.ok(afterRebuild?.images.catalogHit);
  afterRebuild.releaseCacheLease();
  let cancelled = false;
  const interrupted = await prepareGameAssets({ ...options, shouldCancel: () => cancelled,
    onProgress: () => { cancelled = true; } });
  assert.equal(interrupted.cancelled, true);
  const afterCancellation = await loadCatalog(options);
  assert.ok(afterCancellation?.images.catalogHit);
  afterCancellation.releaseCacheLease();
  const compressedState = Buffer.from([0x1f, 0x8b, 0x08, 0x00]);
  fs.writeFileSync(path.join(cold.root, 'preparation-state.json'), compressedState);
  await afterCancellation.invalidate('img/pictures/a.png');
  const recovered = await prepareGameAssets(options);
  recovered.releaseCacheLease();
  assert.equal(recovered.catalogSaved, true);
  const afterRecovery = await loadCatalog(options);
  assert.ok(afterRecovery?.images.catalogHit);
  afterRecovery.releaseCacheLease();
});

test('incomplete preparation and malformed catalogs never authorize the fast path', async () => {
  const f = fixture(), assets = f.options.native.assets;
  assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  assets.processImage = async () => { throw new Error('processor failed'); };
  const options = { ...f.options, fastStartup: true };
  const failed = await prepareGameAssets(options);
  failed.releaseCacheLease();
  assert.equal(failed.catalogSaved, false);
  assert.equal(await loadCatalog(options), null);
  fs.writeFileSync(path.join(failed.root, 'startup-catalog.json'), '{invalid');
  assert.equal(await loadCatalog(options), null);
});

test('catalogs retain unchanged image decode failures and retry changed, removed or repaired sources', async () => {
  const f = fixture(), assets = f.options.native.assets, processImage = assets.processImage;
  assets.installPrepared = (entries, capture) => {
    for (const entry of entries) if (capture) entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const broken = path.join(f.gameRoot, 'img/pictures/broken.png');
  const removed = path.join(f.gameRoot, 'img/pictures/removed.png');
  fs.writeFileSync(broken, 'bad image'); fs.writeFileSync(removed, 'bad image');
  let attempts = 0;
  assets.processImage = async (source, ...args) => {
    attempts++;
    if (!fs.readFileSync(path.join(f.gameRoot, source)).equals(PNG))
      throw Object.assign(new Error('invalid preparation PNG'), { code: 'PMJS_IMAGE_DECODE' });
    return processImage(source, ...args);
  };
  const options = { ...f.options, fastStartup: true };
  const cold = await f.run({ fastStartup: true });
  assert.equal(cold.images.failedFiles, 2);
  assert.equal(cold.catalogSaved, true);
  const warm = await loadCatalog(options);
  assert.ok(warm?.images.catalogHit);
  assert.equal(warm.images.failedFiles, 2);
  warm.releaseCacheLease();
  assert.equal(attempts, 3, 'unchanged decode failures do not rerun preparation');
  const relocated = path.join(path.dirname(f.gameRoot), 'relocated.png');
  fs.copyFileSync(broken, relocated);
  const originalResolve = assets.sourcePath;
  assets.sourcePath = source => source === 'img/pictures/broken.png' ? relocated :
    originalResolve ? originalResolve(source) : path.join(f.gameRoot, source);
  const relocatedCatalog = await loadCatalog(options);
  assert.ok(relocatedCatalog?.images.catalogHit, 'identical fallback dependencies can move between layers');
  assert.equal(relocatedCatalog.images.ordinaryFailures.find(item => item.source.endsWith('/broken.png')).dependencies[0].file,
    relocated);
  relocatedCatalog.releaseCacheLease();
  fs.appendFileSync(relocated, 'changed');
  assert.equal(await loadCatalog(options), null, 'different bytes at the relocated path invalidate the fallback');
  if (originalResolve) assets.sourcePath = originalResolve;
  else delete assets.sourcePath;
  const stat = fs.statSync(broken);
  fs.utimesSync(broken, stat.atime, new Date(stat.mtimeMs + 1000));
  const metadataOnly = await loadCatalog(options);
  assert.ok(metadataOnly?.images.catalogHit, 'identity changes recheck failed source bytes before invalidating');
  metadataOnly.releaseCacheLease();
  fs.appendFileSync(broken, 'changed');
  assert.equal(await loadCatalog(options), null);
  assert.equal((await f.run({ fastStartup: true })).catalogSaved, true);
  fs.unlinkSync(removed);
  assert.equal(await loadCatalog(options), null);
  const fewer = await f.run({ fastStartup: true });
  assert.equal(fewer.images.failedFiles, 1);
  assert.equal(fewer.catalogSaved, true);
  fs.writeFileSync(broken, PNG);
  assert.equal(await loadCatalog(options), null);
  const repaired = await f.run({ fastStartup: true });
  assert.equal(repaired.images.failedFiles, 0);
  assert.equal(repaired.images.installed, 2);
  assert.equal(repaired.catalogSaved, true);
});

test('startup catalogs survive unrelated runner edits and explain incompatible versions and settings', async () => {
  const f = fixture(), assets = f.options.native.assets;
  assets.installPrepared = (entries, capture) => {
    for (const entry of entries) if (capture) entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  assets.preparationVersion = { processor: 'fixture-v1' };
  const options = { ...f.options, fastStartup: true };
  const cold = await prepareGameAssets(options);
  cold.releaseCacheLease();
  assert.equal(cold.catalogSaved, true);

  const runner = path.join(f.root, 'runner');
  fs.cpSync(path.join(__dirname, '../../runner'), runner, { recursive: true });
  for (const name of ['preparation/assets.cjs', 'preparation/maps.cjs', 'preparation/catalog.cjs'])
    fs.appendFileSync(path.join(runner, name), '\n// Formatting-only change.\n');
  const { loadCatalog: loadUpdatedCatalog } = require(path.join(runner, 'preparation/catalog.cjs'));
  const warm = await loadUpdatedCatalog(options);
  assert.ok(warm?.images.catalogHit, 'compatible code updates reuse the existing catalog');
  warm.releaseCacheLease();
  assert.equal(f.jobs.length, 1);

  for (const [moduleName, revision, value, component] of [
    ['preparation/asset-format.cjs', 'CACHE_VERSION', 999, 'imageFormat'],
    ['preparation/map-demand.cjs', 'COMPILER_VERSION', 'fixture-map-compiler', 'mapCompiler'],
  ]) {
    const revisedRunner = path.join(f.root, component);
    fs.cpSync(runner, revisedRunner, { recursive: true });
    fs.appendFileSync(path.join(revisedRunner, moduleName), `\nmodule.exports.${revision} = ${JSON.stringify(value)};\n`);
    const revised = require(path.join(revisedRunner, 'preparation/catalog.cjs'));
    assert.equal(await revised.loadCatalog(options), null);
    assert.ok(f.warnings.at(-1).includes('catalog signature changed: ' + component));
  }

  assert.equal(await loadUpdatedCatalog({ ...options, pageCodec: 'lz4' }), null);
  assert.ok(f.warnings.at(-1).includes('catalog signature changed: pageCodec'));
  assert.ok(f.warnings.at(-1).includes('pageCodec:'));
  assert.equal(await loadUpdatedCatalog({ ...options, processorIdentity: { processor: 'override' } }), null);
  assert.ok(f.warnings.at(-1).includes('catalog signature changed: imageProcessor'));
  assets.preparationVersion = { processor: 'fixture-v2' };
  assert.equal(await loadUpdatedCatalog(options), null);
  assert.ok(f.warnings.at(-1).includes('catalog signature changed: imageProcessor'));
  assets.preparationVersion = { processor: 'fixture-v1' };
  const restored = await loadUpdatedCatalog(options);
  assert.ok(restored?.images.catalogHit);
  restored.releaseCacheLease();

  const filename = path.join(cold.root, 'startup-catalog.json');
  const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
  fs.writeFileSync(filename, JSON.stringify(record, null, 2));
  const formatted = await loadUpdatedCatalog(options);
  assert.ok(formatted?.images.catalogHit);
  formatted.releaseCacheLease();
  fs.writeFileSync(filename, JSON.stringify({ ...record, data: { ...record.data, imageSettingsHash: 'changed' } }));
  assert.equal(await loadUpdatedCatalog(options), null);
  assert.ok(f.warnings.at(-1).includes('catalog checksum mismatch'));
  record.version = 1;
  record.data.signature = '0'.repeat(64);
  record.checksum = hash(JSON.stringify(record.data));
  fs.writeFileSync(filename, JSON.stringify(record));
  assert.equal(await loadUpdatedCatalog(options), null);
  assert.ok(f.warnings.at(-1).includes('catalog format version changed'));
  assert.ok(fs.existsSync(cold.images.entries[0].directory), 'catalog rejection preserves prepared outputs');
  const migrated = await prepareGameAssets(options);
  migrated.releaseCacheLease();
  assert.equal(migrated.catalogSaved, true);
  assert.equal(migrated.images.generated, 0, 'catalog migration reuses compatible prepared outputs');
  assert.equal(f.jobs.length, 1);
});

test('processor changes replace obsolete outputs rather than retaining a second cache configuration', async () => {
  const f = fixture(), assets = f.options.native.assets;
  assets.preparationVersion = { processor: 'fixture-v1' };
  const first = await f.run();
  const originalDirectory = first.images.entries[0].directory;
  assets.preparationVersion = { processor: 'fixture-v2' };
  const updated = await f.run();
  assert.equal(updated.images.generated, 1);
  assert.equal(fs.existsSync(originalDirectory), false);
  assert.equal(Object.keys(updated.records).length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(updated.root, 'preparation-state.json')));
  assert.ok(Object.keys(state.data.files).every(file => fs.existsSync(file)), 'obsolete output receipts are removed in images-only preparation');
  assert.equal(fs.existsSync(updated.images.entries[0].directory), true);
  const warm = await f.run();
  assert.equal(warm.images.generated, 0);
  assert.equal(f.jobs.length, 2);
});

test('publication relocates only declared image, map and port output receipts', async t => {
  const f = fixture();
  const session = await openPreparation({ ...f.options });
  t.after(() => session.close());
  for (const [parent, key, outputs, declared] of [
    ['entries', 'image', { 'source.png': hash(PNG), 'page-0.png': hash(PNG) }, ['source.png', 'page-0.png']],
    ['maps/entries', 'map', [{ path: 'tiles-0.png', hash: hash(PNG) }], ['tiles-0.png']],
    ['port/sample', 'port', { 'data.pma1': hash(PNG) }, ['data.pma1']],
  ]) {
    const stage = session.newDirectory(parent, key), destination = stage + '-published';
    await fs.promises.mkdir(stage, { recursive: true });
    for (const name of [...declared, 'unlisted.tmp']) fs.writeFileSync(path.join(stage, name), PNG);
    for (const name of [...declared, 'unlisted.tmp']) await session.files.hash(path.join(stage, name));
    session.writeManifest(stage, { key, outputs });
    await fs.promises.rename(stage, destination);
    session.files.publishManifest(stage, destination);
    for (const name of declared) assert.ok(session.files.receipts[path.join(destination, name)]);
    assert.ok(session.files.receipts[path.join(stage, 'unlisted.tmp')], 'unlisted receipt stays outside the published result');
    for (const name of declared) assert.equal(session.files.receipts[path.join(stage, name)], undefined);
  }
});

test('a failed catalog replacement leaves the last published catalog usable', async t => {
  const f = fixture(), assets = f.options.native.assets;
  const install = assets.installPrepared;
  assets.installPrepared = (entries, capture) => {
    if (capture) for (const entry of entries) entry.pageIdentities = ['page-id'];
    return install(entries);
  };
  assets.installPreparedCatalog = install;
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, fastStartup: true };
  const first = await f.run({ fastStartup: true });
  assert.equal(first.catalogSaved, true);
  const catalog = path.join(first.root, 'startup-catalog.json');
  const committed = fs.readFileSync(catalog);
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === catalog) throw new Error('fixture catalog publication failure');
    return rename(from, to);
  });
  const source = path.join(f.gameRoot, 'img/pictures/a.png');
  fs.appendFileSync(source, 'changed');
  const second = await f.run({ fastStartup: true });
  assert.notEqual(second.catalogSaved, true);
  assert.equal(second.images.installed, 1);
  assert.notEqual(second.images.entries[0].directory, first.images.entries[0].directory);
  assert.ok(fs.existsSync(first.images.entries[0].directory));
  assert.deepEqual(fs.readFileSync(catalog), committed);
  fs.writeFileSync(source, PNG);
  const warm = await loadCatalog(options);
  assert.ok(warm?.images.catalogHit);
  warm.releaseCacheLease();
});

test('catalog cleanup failure preserves installed resources', async t => {
  const f = fixture(), first = await f.run();
  const catalog = path.join(first.root, 'startup-catalog.json');
  const remove = fs.promises.rm;
  t.mock.method(fs.promises, 'rm', async (file, options) => {
    if (file === catalog) throw new Error('fixture catalog removal failure');
    return remove(file, options);
  });
  const result = await f.run();
  assert.equal(result.images.installed, 1);
  assert.equal(result.images.error, undefined);
  assert.ok(f.warnings.some(message => message.includes('preparation cleanup deferred: fixture catalog removal failure')));
});

test('warm startup catalog skips reading and hashing unchanged portable asset index', async t => {
  const { prepareStartupAssets } = require('../../runner/preparation/startup.cjs');
  const f = fixture(), assets = f.options.native.assets;
  assets.installPrepared = (entries, capture) => {
    for (const entry of entries) if (capture) entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  f.options.native.storage = { readText: () => null, writeText: () => {}, remove: () => {} };
  f.options.native.runtime = { memory: { snapshot: () => null } };
  f.options.native.pollEvents = () => true;
  const indexFile = path.join(f.root, 'asset-index.json');
  fs.writeFileSync(indexFile, JSON.stringify({
    schema: 3, kind: 'pmjs-asset-index', sections: { images: 1 },
    processor: assets.preparationVersion, pageCodec: 'png', pageCodecVersion: null,
    images: [], maps: null
  }));
  const runOptions = {
    gameRoot: f.gameRoot,
    saveRoot: path.join(f.root, 'save'),
    assetIndex: indexFile,
    width: 816,
    height: 624,
    assetPreparation: {
      enabled: true,
      cacheRoot: f.options.cacheRoot,
      recipes: [],
      pageCodec: 'png',
      workspaceBytes: 64 * 1024 * 1024,
      maps: false
    }
  };
  const cold = await prepareStartupAssets(runOptions, f.options.native, null);
  assert.equal(cold.cancelled, false);
  assert.ok(fs.existsSync(path.join(f.options.cacheRoot, 'asset-index-receipt.json')));

  let indexReads = 0;
  const origOpenSync = fs.openSync;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (path.resolve(String(file)) === path.resolve(indexFile)) indexReads++;
    return origOpenSync(file, ...rest);
  });
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (path.resolve(String(file)) === path.resolve(indexFile)) indexReads++;
    return origReadFileSync(file, ...rest);
  });
  const warm = await prepareStartupAssets(runOptions, f.options.native, null);
  assert.equal(warm.cancelled, false);
  assert.equal(indexReads, 0);
});

test('catalog image eligibility follows sideview plugin metadata without invalidating unrelated scripts', async () => {
  const f = fixture(), assets = f.options.native.assets;
  const { png } = require('../helpers/png.cjs');
  for (const name of ['js/plugins', 'data', 'img/sv_actors']) fs.mkdirSync(path.join(f.gameRoot, name), { recursive: true });
  fs.writeFileSync(path.join(f.gameRoot, 'data/Actors.json'), JSON.stringify([null, { note: '<Sideview Battler: hero>' }]));
  fs.writeFileSync(path.join(f.gameRoot, 'img/sv_actors/hero.png'), png(4, 2, Buffer.alloc(32, 255)));
  const manifest = width => 'var $plugins=' + JSON.stringify([{ name: 'YED_SideviewBattler', status: true,
    parameters: { 'Default Frame Width': String(width), 'Default Frame Height': '1' } }]) + ';';
  fs.writeFileSync(path.join(f.gameRoot, 'js/plugins.js'), manifest(2));
  assets.processImage = async (source, directory, recipe, input) => {
    f.jobs.push(source);
    const bytes = fs.readFileSync(input || path.join(f.gameRoot, source));
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    fs.writeFileSync(path.join(directory, 'page-0.png'), bytes);
    return { version: 1, width, height, pages: [{ path: 'page-0.png', width, height }],
      cells: [{ rect: [0,0,width,height], crop: [0,0,width,height], page: 0, atlas: [0,0,width,height], fill: [0,0,0,0] }] };
  };
  assets.installPrepared = (entries, capture) => {
    for (const entry of entries) if (capture) entry.pageIdentities = ['page-id'];
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, fastStartup: true };
  const first = await prepareGameAssets(options); first.releaseCacheLease();
  assert.equal(first.catalogSaved, true);
  fs.writeFileSync(path.join(f.gameRoot, 'js/plugins/Unrelated.js'), '// unrelated');
  assert.ok((await loadCatalog(options)).images.catalogHit);
  fs.writeFileSync(path.join(f.gameRoot, 'js/plugins.js'), manifest(1));
  assert.equal(await loadCatalog(options), null);
  const updated = await prepareGameAssets(options); updated.releaseCacheLease();
  assert.equal(updated.images.generated, 1);
  assert.equal(f.jobs.at(-1), 'img/sv_actors/hero.png');
});

test('warm catalogs discover newly added images in existing and newly created directories', async t => {
  const f = fixture(), assets = f.options.native.assets;
  assets.installPrepared = (entries, capture) => {
    for (const entry of entries) if (capture) entry.pageIdentities = ['page-id'];
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, fastStartup: true };
  const first = await prepareGameAssets(options); first.releaseCacheLease();
  const pictures = path.join(f.gameRoot, 'img/pictures');
  const originalStat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (file, options) => {
    const value = await originalStat(file, options);
    return file === pictures && options?.bigint ? { ...value, ino: value.ino + 1n } : value;
  });
  const filesystem = t.mock.method(fs, 'statfsSync', () => ({ type: 0x65735546 }));
  const warm = await loadCatalog(options);
  assert.equal(warm?.images.catalogHit, true, 'FUSE inode drift preserves the catalog');
  warm.releaseCacheLease();
  filesystem.mock.mockImplementation(() => ({ type: 0xef53 }));
  assert.equal(await loadCatalog(options), null, 'inode drift on a non-FUSE filesystem invalidates the catalog');
  filesystem.mock.mockImplementation(() => ({ type: 0x65735546 }));
  fs.writeFileSync(path.join(pictures, 'new.png'), PNG);
  assert.equal(await loadCatalog(options), null);
  const second = await prepareGameAssets(options); second.releaseCacheLease();
  assert.equal(second.images.generated, 1);
  fs.mkdirSync(path.join(f.gameRoot, 'img/new-directory'));
  fs.writeFileSync(path.join(f.gameRoot, 'img/new-directory/another.png'), PNG);
  assert.equal(await loadCatalog(options), null);
  const third = await prepareGameAssets(options); third.releaseCacheLease();
  assert.equal(third.images.generated, 1);
});
