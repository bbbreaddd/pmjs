'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readDatabase } = require('../helpers/preparation-db.cjs');
const { prepareGameAssets } = require('../../runner/preparation/index.cjs');
const { openPreparation } = require('../../runner/preparation/state.cjs');
const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
const { fixture, catalogFixture, PNG, hash } = require('./fixtures.cjs');

test('completed startup catalog restores without inventory, and invalidations force preparation', async () => {
  const f = catalogFixture(), assets = f.options.native.assets;
  let activated;
  assets.installPreparedCatalog = entries => { activated = entries; return { accepted: entries.map(entry => entry.source), rejected: [] }; };
  const { options } = f;
  const cold = await prepareGameAssets(options);
  assert.equal(cold.catalogSaved, true);
  cold.releaseCacheLease();
  const database = path.join(cold.root, 'preparation.sqlite');
  fs.renameSync(database, database + '.saved');
  fs.mkdirSync(database);
  const inventory = f.options.native.fs = { inventory() { throw new Error('inventory must not run'); } };
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const warm = await loadCatalog(options);
  assert.ok(warm?.images.catalogHit);
  assert.equal(activated.length, 1);
  fs.rmdirSync(database);
  fs.renameSync(database + '.saved', database);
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
  fs.writeFileSync(path.join(cold.root, 'preparation.sqlite'), compressedState);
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
  const f = catalogFixture(), assets = f.options.native.assets, processImage = assets.processImage;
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
  const { options } = f;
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
  const f = catalogFixture(), assets = f.options.native.assets;
  assets.preparationVersion = { processor: 'fixture-v1' };
  assets.installTileSetCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, maps: true };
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
  const state = readDatabase(updated.root);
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
    let stage;
    const { directory: destination } = await session.produce(parent, key, async directory => {
      stage = directory;
      for (const name of [...declared, 'unlisted.tmp']) fs.writeFileSync(path.join(stage, name), PNG);
      for (const name of [...declared, 'unlisted.tmp']) await session.files.hash(path.join(stage, name));
      return { key, outputs };
    });
    for (const name of declared) {
      assert.ok(session.store.receipt(path.join(destination, name)));
      assert.equal(session.store.receipt(path.join(stage, name)), undefined);
    }
    assert.equal(session.store.receipt(path.join(stage, 'unlisted.tmp')), undefined);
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
  const f = catalogFixture(), assets = f.options.native.assets;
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
  let recipeReads = 0;
  f.options.native.fs = { readBytes(source) {
    if (source === 'js/plugins.js') ++recipeReads;
    return null;
  } };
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
  const cold = await prepareStartupAssets(runOptions, f.options.native, null);
  assert.equal(cold.cancelled, false);
  assert.equal(recipeReads, 1);
  assert.ok(fs.existsSync(path.join(f.options.cacheRoot, 'asset-index-receipt.json')));

  assert.equal(indexReads, 1, 'the cold index read supplies both the receipt and the portable contents');
  indexReads = 0;
  const writable = path.join(runOptions.saveRoot, 'game-files/files');
  fs.mkdirSync(writable, { recursive: true });
  fs.writeFileSync(path.join(writable, 'notes.txt'), 'irrelevant');
  const warm = await prepareStartupAssets(runOptions, f.options.native, null);
  assert.ok(warm.preparation.catalogHit);
  assert.equal(warm.cancelled, false);
  assert.equal(indexReads, 0);
});

test('quick catalog recovery reuses images without presenting a loading screen', async t => {
  const { prepareStartupAssets } = require('../../runner/preparation/startup.cjs');
  const f = catalogFixture(), { native, cacheRoot } = f.options;
  const options = { gameRoot: f.gameRoot, saveRoot: path.join(f.root, 'save'), rebuildRequest: null,
    assetPreparation: { enabled: true, maps: false, pageCodec: 'png', cacheRoot } };
  t.mock.method(require('node:perf_hooks').performance, 'now', () => 0);
  const draw = t.mock.fn();
  native.runtime = { preparationProgress: draw };
  native.pollEvents = () => true;
  const cold = await prepareStartupAssets(options, native, null);
  assert.equal(cold.preparation.generated, 1);
  assert.ok(draw.mock.callCount() > 0);
  draw.mock.resetCalls();

  const root = path.join(cacheRoot, 'preparation-v1');
  fs.unlinkSync(path.join(root, fs.readdirSync(root)[0], 'startup-catalog.json'));
  const recovery = await prepareStartupAssets(options, native, null);
  assert.equal(recovery.preparation.hits, 1);
  assert.equal(draw.mock.callCount(), 0);
  const warm = await prepareStartupAssets(options, native, null);
  assert.ok(warm.preparation.catalogHit);
});

test('catalog image eligibility follows sideview plugin metadata without invalidating unrelated scripts', async () => {
  const f = catalogFixture(), assets = f.options.native.assets;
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
  const { options } = f;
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
  const f = catalogFixture();
  const { options } = f;
  const first = await prepareGameAssets(options); first.releaseCacheLease();
  const pictures = path.join(f.gameRoot, 'img/pictures');
  fs.writeFileSync(path.join(f.gameRoot, 'img/.DS_Store'), 'junk');
  fs.writeFileSync(path.join(pictures, 'Thumbs.db'), 'junk');
  const originalStat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (file, options) => {
    const value = await originalStat(file, options);
    if (file === pictures && options?.bigint) ++value.ino;
    return value;
  });
  const filesystem = t.mock.method(fs, 'statfsSync', () => ({ type: 0x65735546 }));
  const warm = await loadCatalog(options);
  assert.equal(warm?.images.catalogHit, true, 'FUSE inode drift preserves the catalog');
  warm.releaseCacheLease();
  filesystem.mock.mockImplementation(() => ({ type: 0xef53 }));
  const recovered = await loadCatalog(options);
  assert.ok(recovered?.images.catalogHit, 'matching inventory recovers ordinary filesystem inode changes');
  recovered.releaseCacheLease();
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

test('empty directories and notes do not invalidate assets, but the first image in an empty directory does', async () => {
  const f = catalogFixture();
  const pictures = path.join(f.gameRoot, 'img/pictures');
  const before = path.join(pictures, 'before'), after = path.join(pictures, 'after');
  fs.mkdirSync(before);
  await f.run();
  fs.mkdirSync(after);
  fs.writeFileSync(path.join(pictures, 'readme.txt'), 'notes');
  const warm = await loadCatalog(f.options);
  assert.ok(warm?.images.catalogHit);
  warm.releaseCacheLease();
  for (const directory of [before, after]) {
    fs.writeFileSync(path.join(directory, 'new.png'), PNG);
    assert.equal(await loadCatalog(f.options), null);
    assert.equal((await f.run()).images.generated, 1);
  }
});

test('catalog publication cannot claim images added after discovery', async () => {
  const f = catalogFixture();
  const stale = await f.run({ onPhaseComplete(stage) {
    if (stage === 'images') fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/late.png'), PNG);
  } });
  assert.equal(stale.images.installed, 1);
  assert.notEqual(stale.catalogSaved, true);
  assert.equal(await loadCatalog(f.options), null);
  const repaired = await f.run();
  assert.equal(repaired.images.installed, 2);
  assert.equal(repaired.images.generated, 1);
  assert.equal(repaired.catalogSaved, true);
});

test('backup files matter when they can override game assets', async () => {
  const f = catalogFixture();
  const options = { ...f.options, virtualFiles: { overrides: { data: { '.json': '.bak' } } } };
  const directory = path.join(f.gameRoot, 'data');
  fs.mkdirSync(directory);
  await f.run(options);
  fs.writeFileSync(path.join(directory, 'notes.tmp'), 'unused');
  const warm = await loadCatalog(options);
  assert.ok(warm?.images.catalogHit);
  warm.releaseCacheLease();
  fs.writeFileSync(path.join(directory, 'Map001.bak'), '{}');
  assert.equal(await loadCatalog(options), null);
});

test('directory metadata changes require matching names and types for catalog recovery', async t => {
  const f = catalogFixture();
  const messages = [];
  f.options.logger.info = message => messages.push(message);
  await f.run();
  const directory = path.join(f.gameRoot, 'img/pictures');
  const originalStat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (file, options) => {
    const stat = await originalStat(file, options);
    if (file === directory && options?.bigint) {
      stat.dev += 1n;
      stat.ctimeNs += 1n;
    }
    return stat;
  });
  const warm = await loadCatalog(f.options);
  assert.ok(warm?.images.catalogHit);
  warm.releaseCacheLease();
  assert.ok(messages.some(message => message.includes('inventory matched count=1 fields=dev,ctime')));
  const reads = t.mock.method(fs.promises, 'readdir');
  const repeated = await loadCatalog(f.options);
  assert.ok(repeated?.images.catalogHit);
  repeated.releaseCacheLease();
  assert.ok(!reads.mock.calls.some(call => call.arguments[0] === directory));
  assert.equal(await loadCatalog({ ...f.options, verifyHashes: true }), null);

  const image = path.join(directory, 'a.png');
  const renamed = path.join(directory, 'b.png');
  fs.renameSync(image, renamed);
  assert.equal(await loadCatalog(f.options), null);
  fs.mkdirSync(image);
  fs.unlinkSync(renamed);
  assert.equal(await loadCatalog(f.options), null);
});

test('a directory change upgrades older catalogs without regenerating unchanged images', async () => {
  const f = catalogFixture();
  const cold = await f.run();
  const file = path.join(cold.root, 'startup-catalog.json');
  const catalog = JSON.parse(fs.readFileSync(file));
  for (const entry of catalog.data.directories) delete entry.inventoryHash;
  catalog.checksum = hash(JSON.stringify(catalog.data));
  fs.writeFileSync(file, JSON.stringify(catalog));
  fs.utimesSync(path.join(f.gameRoot, 'img'), 1, 1);
  assert.equal(await loadCatalog(f.options), null);
  assert.match(f.warnings.at(-1), /inventory=missing/);
  const upgrade = await f.run();
  assert.equal(upgrade.catalogSaved, true);
  assert.equal(upgrade.images.generated, 0);
  fs.utimesSync(path.join(f.gameRoot, 'img'), 2, 2);
  const updated = await loadCatalog(f.options);
  assert.ok(updated?.images.catalogHit);
  updated.releaseCacheLease();
});

test('equivalent image policies survive serialization order but changed policies miss', async () => {
  const f = catalogFixture();
  await f.run({ policyOverrides: { recipes: true, astc: false } });
  const warm = await loadCatalog({ ...f.options, policyOverrides: { astc: false, recipes: true } });
  assert.ok(warm?.images.catalogHit);
  warm.releaseCacheLease();
  assert.equal(await loadCatalog({ ...f.options, policyOverrides: { astc: true, recipes: true } }), null);
});

test('unrelated system settings edits retain the catalog while encryption changes reject it', async () => {
  const f = catalogFixture();
  fs.mkdirSync(path.join(f.gameRoot, 'data'));
  const system = path.join(f.gameRoot, 'data/System.json');
  fs.writeFileSync(system, '{}');
  await f.run();
  fs.writeFileSync(system, JSON.stringify({ gameTitle: 'Renamed' }));
  const warm = await loadCatalog(f.options);
  assert.ok(warm?.images.catalogHit);
  warm.releaseCacheLease();
  fs.writeFileSync(system, JSON.stringify({ hasEncryptedImages: true, encryptionKey: 'ff'.repeat(16) }));
  assert.equal(await loadCatalog(f.options), null);
  assert.match(f.warnings.at(-1), /image encryption settings changed/);
});

test('screen size and extra workspace only invalidate consumers of those settings', async () => {
  const f = catalogFixture();
  const options = { ...f.options, width: 816, height: 624, workspaceBytes: 0 };
  await f.run(options);
  const warm = await loadCatalog({ ...options, width: 960, workspaceBytes: 1024 });
  assert.ok(warm?.images.catalogHit);
  warm.releaseCacheLease();

  const assets = options.native.assets;
  assets.installTileSetCatalog = () => ({ accepted: [], rejected: [] });
  const maps = { ...options, maps: true, allowPartial: true };
  await f.run(maps);
  const resized = await loadCatalog({ ...maps, width: 960 });
  assert.ok(resized?.needsMaps);
  assert.ok(resized.images.catalogHit);
  resized.releaseCacheLease();

  const limited = catalogFixture();
  limited.options.native.assets.preparationWorkspaceVersion = 1;
  limited.options.native.assets.processImage = async () => ({ resultVersion: 1, descriptor: null, workspaceConstrained: true });
  const cold = await limited.run({ workspaceBytes: 0 });
  assert.equal(cold.catalogSaved, true);
  assert.equal(await loadCatalog({ ...limited.options, workspaceBytes: 1024 }), null);
});

test('adding an image checks only new or modified sources and keeps other page identities', async t => {
  const f = catalogFixture();
  const options = { ...f.options, allowPartial: true };
  const file = name => path.join(f.gameRoot, 'img/pictures', name + '.png');
  fs.writeFileSync(file('b'), PNG);
  const cold = await f.run(options);
  assert.equal(cold.images.generated, 2);
  const inspected = t.mock.method(fs, 'lstatSync');
  fs.writeFileSync(file('c'), PNG);
  fs.appendFileSync(file('b'), 'changed');
  const reuse = await loadCatalog(options);
  assert.equal(reuse.needsImages, true);
  const incremental = await f.run({ ...options, reuse });
  assert.equal(incremental.images.generated, 2);
  assert.equal(incremental.images.retained, 1);
  assert.equal(incremental.timings.database.byKind.results, undefined);
  assert.equal(incremental.images.hits, 1);
  assert.equal(incremental.images.installed, 3);
  assert.equal(incremental.catalogSaved, true);
  assert.ok(!inspected.mock.calls.some(call => call.arguments[0] === file('a')));
  fs.unlinkSync(file('a'));
  const removed = await f.run({ ...options, reuse: await loadCatalog(options) });
  assert.equal(removed.images.generated, 0);
  assert.equal(removed.images.installed, 2);
  assert.equal(removed.timings.database.recordsRead, 0);
  const state = readDatabase(removed.root).data;
  assert.equal(state.files[file('a')], undefined);
  assert.ok(state.files[file('b')]);
  assert.equal(Object.keys(state.results).length, 2);
  assert.ok(!Object.keys(state.files).some(name => name.startsWith(cold.images.entries[0].directory + path.sep)));
  const warm = await loadCatalog(options);
  assert.equal(warm.images.installed, 2);
  warm.releaseCacheLease();
});

for (const rejectOn of ['prepare', 'reload']) test('storage rejection on ' + rejectOn + ' keeps one accepted image', async () => {
  const f = catalogFixture(), assets = f.options.native.assets;
  const source = 'img/pictures/a.png';
  const initial = await f.run();
  const storage = { version: 1, width: 1, height: 1, channels: 4, paletteBits: 0,
    source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] };
  f.options.portableIndex = { images: [{ source, sourceHash: hash(PNG), recipe: null,
    encryptionSettingsSha256: null, descriptor: initial.images.entries[0].descriptor, storage }] };
  const attempts = [];
  assets.installImageStorage = entries => {
    attempts.push(entries.map(entry => entry.source));
    if (rejectOn === 'reload' && attempts.length === 1)
      return { accepted: entries.map(entry => entry.source), rejected: [] };
    return { accepted: [], rejected: entries.map(entry => ({ id: entry.source, reason: 'invalid storage' })) };
  };
  const { images, catalogSaved } = await f.run();
  assert.equal(images.prepared, 1);
  assert.equal(images.installed, 1);
  assert.equal(images.fallback, 0);
  assert.equal(images.installFailures, 0);
  assert.deepEqual(images.activation, { accepted: [source], rejected: [] });
  assert.equal(images.storageEntries.length, rejectOn === 'reload' ? 1 : 0);
  assert.equal(f.jobs.length, 1);
  assert.equal(catalogSaved, true);
  for (let run = 0; run < 2; ++run) {
    const warm = await loadCatalog(f.options);
    try {
      assert.deepEqual(warm.images.entries.map(entry => entry.source), [source]);
      assert.deepEqual(warm.images.storageEntries, []);
    } finally { warm?.releaseCacheLease(); }
  }
  assert.deepEqual(attempts, [[source], rejectOn === 'reload' ? [source] : [], []]);
});

test('a rejected retained image is the only source repaired after adding a picture', async () => {
  const f = catalogFixture(), assets = f.options.native.assets;
  const options = { ...f.options, allowPartial: true };
  const add = name => fs.writeFileSync(path.join(f.gameRoot, 'img/pictures', name + '.png'), PNG);
  add('b');
  await f.run(options);
  add('c');
  const reuse = await loadCatalog(options);
  const rejected = 'img/pictures/a.png';
  const installed = new Set();
  const capture = assets.installPrepared;
  assets.installPreparedCatalog = entries => {
    installed.clear();
    for (const entry of entries) if (entry.source !== rejected) installed.add(entry.source);
    return { accepted: [...installed], rejected: [{ id: rejected, reason: 'missing page' }] };
  };
  assets.installPrepared = (entries, identities, detailed, append) => {
    if (!append) installed.clear();
    for (const entry of entries) installed.add(entry.source);
    return capture(entries, identities);
  };
  const update = await f.run({ ...options, reuse });
  assert.equal(update.catalogSaved, true);
  assert.equal(update.images.retained, 1);
  assert.deepEqual([...installed].sort(), ['img/pictures/a.png', 'img/pictures/b.png', 'img/pictures/c.png']);
  assert.deepEqual(f.jobs.slice(2).sort(), ['img/pictures/a.png', 'img/pictures/c.png']);
  assets.installPreparedCatalog = capture;
  const warm = await loadCatalog(options);
  assert.equal(warm.images.installed, 3);
  const verified = await f.run({ ...options, reuse: warm, verifyHashes: true });
  assert.equal(verified.images.retained, 0);
  assert.ok(verified.validation.hashedFiles >= 6);
  assert.equal(verified.images.generated, 0);
});

test('eviction respects recent catalog reads and protects the initial configuration', async () => {
  const f = catalogFixture();
  const ids = ['recent', 'initial', 'stale', 'other', 'current'].map(hash);
  const { root } = await f.run({ preparationIdentity: ids[0] });
  const files = ids.map(id => path.join(root, 'startup-catalog-' + id + '.json'));
  for (const id of ids.slice(1, 4)) await f.run({ preparationIdentity: id });
  // Model a read on a filesystem which tracks access times.
  for (let i = 0; i < 4; ++i) fs.utimesSync(files[i], i ? 1000 + i : 2000, 1000 + i);
  await f.run({ preparationIdentity: ids[4], initialPreparationIdentity: ids[1] });
  assert.deepEqual(files.map(file => fs.existsSync(file)), [true, true, false, true, true]);
});

test('unrelated data, plain audio and an empty bundle relocation keep the startup catalog', async () => {
  const f = catalogFixture();
  for (const dir of ['data', 'audio', 'old', 'new']) fs.mkdirSync(path.join(f.gameRoot, dir));
  f.options.native.assets.installTileSetCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, maps: true, allowPartial: true };
  await f.run({ ...options, bundleRoot: path.join(f.gameRoot, 'old') });
  fs.writeFileSync(path.join(f.gameRoot, 'data/EditorNotes.json'), '{}');
  fs.writeFileSync(path.join(f.gameRoot, 'audio/unrelated.ogg'), 'music');
  const warm = await loadCatalog({ ...options, bundleRoot: path.join(f.gameRoot, 'new') });
  assert.ok(warm && !warm.needsPreparation, f.warnings.join('\n'));
  warm.releaseCacheLease();
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), '{}');
  const changed = await loadCatalog(options);
  assert.ok(changed.needsMaps && !changed.needsImages);
  changed.releaseCacheLease();
});

test('picture discovery preserves map catalogs while tileset discovery rechecks both phases', async () => {
  const f = catalogFixture();
  f.options.native.assets.installTileSetCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, maps: true, allowPartial: true };
  await f.run(options);
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/new.png'), PNG);
  const pictures = await loadCatalog(options);
  assert.ok(pictures.needsImages);
  assert.ok(!pictures.needsMaps);
  pictures.releaseCacheLease();
  fs.mkdirSync(path.join(f.gameRoot, 'img/tilesets'));
  fs.writeFileSync(path.join(f.gameRoot, 'img/tilesets/new.png'), PNG);
  const tiles = await loadCatalog(options);
  assert.ok(tiles.needsImages && tiles.needsMaps);
  tiles.releaseCacheLease();
});

test('moving a cache reuses prepared bytes without installing paths from the old catalog', async () => {
  const f = catalogFixture();
  const first = await f.run();
  const options = { ...f.options, cacheRoot: path.join(f.root, 'moved'), allowPartial: true };
  fs.renameSync(f.options.cacheRoot, options.cacheRoot);
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/new.png'), PNG);
  assert.equal(await loadCatalog(options), null);
  assert.match(f.warnings.at(-1), /preparation cache moved/);
  const moved = await f.run(options);
  assert.equal(moved.images.generated, 1);
  assert.equal(moved.images.hits, 1);
  assert.equal(moved.catalogSaved, true);
  const warm = await loadCatalog(options);
  assert.equal(warm.images.installed, 2);
  assert.ok(warm.images.entries.every(entry => entry.directory.startsWith(moved.root + path.sep)));
  assert.notEqual(first.root, moved.root);
  warm.releaseCacheLease();
});
