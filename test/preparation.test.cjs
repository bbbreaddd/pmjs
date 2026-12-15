'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { preparationLocks } = require('./helpers/preparation-lock.cjs');
const { prepareGameAssets, summarizePreparation } = require('../runner/preparation/index.cjs');
const { openPreparation } = require('../runner/preparation/state.cjs');
const { loadCatalog } = require('../runner/preparation/catalog.cjs');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function fixture() {
  const root = temporaryDirectory('preparation-'), gameRoot = path.join(root, 'game');
  fs.mkdirSync(path.join(gameRoot, 'img/pictures'), { recursive: true });
  fs.writeFileSync(path.join(gameRoot, 'img/pictures/a.png'), PNG);
  const jobs = [], installed = [], warnings = [];
  const native = { assets: { ...preparationLocks(),
    sourcePath(source) { const file = path.join(gameRoot, source); return fs.existsSync(file) ? file : null; },
    sourceIdentity(source) { const stat = fs.statSync(path.join(gameRoot, source), { bigint: true }); return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'); },
    async processImage(source, directory, recipe, input) {
      jobs.push(source);
      fs.writeFileSync(path.join(directory, 'page-0.png'), fs.readFileSync(input || path.join(gameRoot, source)));
      return { version: 1, width: 1, height: 1, pages: [{ path: 'page-0.png', width: 1, height: 1 }],
        cells: [{ rect: [0,0,1,1], crop: [0,0,1,1], page: 0, atlas: [0,0,1,1], fill: [0,0,0,0] }] };
    },
    installPrepared(entries) { installed.splice(0, installed.length, ...entries); return { accepted: entries.map(entry => entry.source), rejected: [] }; }
  } };
  const options = { gameRoot, cacheRoot: path.join(root, 'cache'), native, pageCodec: 'png', maps: false,
    logger: { warn(message) { warnings.push(message); } } };
  return { root, gameRoot, jobs, installed, warnings, options,
    async run(extra = {}) { const result = await prepareGameAssets({ ...options, ...extra }); result.releaseCacheLease?.(); return result; } };
}

test('gameplay preparation summaries preserve diagnostics without retaining activation payloads or callbacks', () => {
  const index = { map: { source: 'map.json' } };
  const data = { installed: 12, durationMs: 20, cancelled: false, invalidate() {},
    entries: [{ descriptor: { cells: [1, 2, 3] } }], records: { retained: true },
    maps: { durationMs: 10, installed: 3, entries: [index], index,
      compilations: { large: [index] }, mapInputs: { map: index },
      activation: { accepted: 3, rejected: [{ id: 'bad', reason: 'invalid' }] } },
    validation: { hashedFiles: 4, hashCategories: { images: 200 } } };
  const summary = summarizePreparation(data);
  assert.equal(summary.durationMs, 20);
  assert.equal(summary.cancelled, false);
  assert.equal(summary.entriesCount, 1);
  assert.equal(summary.maps.installed, 3);
  assert.equal(summary.maps.activation.rejectedCount, 1);
  assert.equal(summary.validation.hashCategories.images, 200);
  for (const key of ['records', 'invalidate', 'entries']) assert.equal(summary[key], undefined);
  for (const key of ['compilations', 'mapInputs', 'index', 'entries']) assert.equal(summary.maps[key], undefined);
  data.maps.activation.accepted = 99;
  assert.equal(summary.maps.activation.accepted, 3);
});

test('invalidation callbacks do not retain completed preparation or catalog payloads', () => {
  const script = `
    const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
    const { temporaryDirectory } = require(${JSON.stringify(require.resolve('./helpers/temp.cjs'))});
    const { preparationLocks } = require(${JSON.stringify(require.resolve('./helpers/preparation-lock.cjs'))});
    const { prepareGameAssets } = require(${JSON.stringify(require.resolve('../runner/preparation/index.cjs'))});
    const { loadCatalog } = require(${JSON.stringify(require.resolve('../runner/preparation/catalog.cjs'))});
    const PNG = Buffer.from(${JSON.stringify(PNG.toString('base64'))}, 'base64');
    const fixture = ${fixture.toString()};
    async function collect() { for (let i = 0; i < 4; i++) { await new Promise(setImmediate); global.gc(); } }
    async function main() {
      const f = fixture(), native = f.options.native;
      native.assets.installPrepared = (entries, capture) => {
        for (const entry of entries) if (capture) entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
        return { accepted: entries.map(entry => entry.source), rejected: [] };
      };
      native.assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
      native.assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
      const options = { ...f.options, fastStartup: true };
      let prepared = await prepareGameAssets(options);
      const records = new WeakRef(prepared.records), entries = new WeakRef(prepared.images.entries);
      const invalidate = prepared.invalidate, release = prepared.releaseCacheLease;
      prepared = null; await collect();
      assert.equal(records.deref(), undefined, 'callback retained preparation records');
      assert.equal(entries.deref(), undefined, 'callback retained activation entries');
      let warm = await loadCatalog(options);
      assert.ok(warm.images.catalogHit);
      const catalogEntries = new WeakRef(warm.images.entries);
      const invalidateWarm = warm.invalidate, invalidateCatalog = warm.invalidateCatalog, releaseWarm = warm.releaseCacheLease;
      warm = null; await collect();
      assert.equal(catalogEntries.deref(), undefined, 'callback retained catalog entries');
      await invalidate('img/pictures/a.png');
      await invalidateWarm('img/pictures/a.png');
      await invalidateCatalog();
      assert.equal(await loadCatalog(options), null);
      releaseWarm(); release();
    }
    main().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const result = require('node:child_process').spawnSync(process.execPath, ['--expose-gc', '-e', script], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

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
  fs.cpSync(path.join(__dirname, '../runner'), runner, { recursive: true });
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

test('oversized cached state rebuilds without loading its contents', async t => {
  const f = fixture(), first = await openPreparation({ ...f.options });
  const filename = path.join(first.root, 'preparation-state.json');
  first.markDirty();
  await first.checkpoint();
  await first.close();
  fs.truncateSync(filename, 48 * 1024 * 1024 + 1);
  const invalidations = path.join(first.root, 'invalidations');
  fs.mkdirSync(invalidations, { recursive: true });
  fs.writeFileSync(path.join(invalidations, '0'.repeat(64) + '.json'),
    JSON.stringify({ version: 1, request: 'img/pictures/a.png' }));
  const open = fs.promises.open;
  let stateReads = 0;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (String(file) === filename && fs.statSync(file).size > 48 * 1024 * 1024) {
      const read = handle.read.bind(handle);
      handle.read = (...args) => { ++stateReads; return read(...args); };
    }
    return handle;
  });
  const rebuilt = await openPreparation({ ...f.options });
  t.after(() => rebuilt.close());
  assert.equal(stateReads, 0, 'oversized metadata must be rejected before parsing');
  assert.deepEqual(rebuilt.data.results, {});
  assert.ok(f.warnings.some(message => message.includes('cached preparation metadata exceeds preparation limit')));
});

test('large state checkpoints use bounded write buffers and preserve Unicode at chunk boundaries', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  t.after(() => session.close());
  session.data.failures.large = '';
  const prefix = JSON.stringify(session.data).indexOf('"large":"') + '"large":"'.length;
  const text = 'x'.repeat(64 * 1024 - prefix - 1) + '😺' + 'y'.repeat(1024 * 1024);
  session.data.failures.large = text;
  session.markDirty();
  const open = fs.promises.open;
  let largestWrite = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).includes('preparation-state.json.stage-')) {
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async value => {
        largestWrite = Math.max(largestWrite, Buffer.byteLength(value));
        return writeFile(value);
      };
    }
    return handle;
  });
  assert.equal(await session.checkpoint(), true);
  const state = JSON.parse(fs.readFileSync(path.join(session.root, 'preparation-state.json')));
  assert.equal(state.data.failures.large, text);
  assert.equal(state.checksum, hash(JSON.stringify(state.data)));
  assert.ok(largestWrite <= 256 * 1024, 'checkpoint writes must not allocate a full-state byte buffer');
});

test('checkpoints above the plain JSON limit are compressed and allow a warm catalog hit', async () => {
  const f = fixture();
  const { assets } = f.options.native;
  const installPrepared = assets.installPrepared;
  assets.installPrepared = (entries, capture) => {
    if (capture) for (const entry of entries) entry.pageIdentities = ['page-id'];
    return installPrepared(entries);
  };
  assets.installPreparedCatalog = installPrepared;
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, fastStartup: true };
  const first = await openPreparation(options);
  const text = 'x'.repeat(48 * 1024 * 1024) + '😺';
  try {
    first.data.indices.large = text;
    first.markDirty();
    assert.equal(await first.checkpoint(), true);
    assert.equal(first.persistenceWarning, undefined);
    const bytes = fs.readFileSync(path.join(first.root, 'preparation-state.json'));
    assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b]);
    assert.ok(bytes.length < 1024 * 1024);
  } finally {
    await first.close();
  }
  const reopened = await openPreparation(options);
  try { assert.ok(reopened.data.indices.large === text); }
  finally { await reopened.close(); }

  const prepared = await f.run({ fastStartup: true });
  assert.equal(prepared.catalogSaved, true);
  const warm = await loadCatalog(options);
  assert.equal(warm?.images.catalogHit, true);
  warm.releaseCacheLease();
  assert.equal(f.jobs.length, 1);
});

test('checkpoints above the read budget keep the last valid state', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  t.after(() => session.close());
  session.markDirty();
  assert.equal(await session.checkpoint(), true);
  const filename = path.join(session.root, 'preparation-state.json');
  const previous = fs.readFileSync(filename);
  session.data.failures.large = 'x'.repeat(64 * 1024 * 1024);
  session.markDirty();
  assert.equal(await session.checkpoint(), false);
  assert.deepEqual(fs.readFileSync(filename), previous);
  const { peakPayloadBytes } = session.timings.checkpointSerialization;
  assert.ok(peakPayloadBytes > 64 * 1024 * 1024);
  assert.ok(f.warnings.some(message => message.includes(`decoded size limit (payload_bytes=${peakPayloadBytes} limit_bytes=67108864)`)));
  assert.equal(session.persistenceWarning, true);

  delete session.data.failures.large;
  assert.equal(await session.checkpoint(), true);
  assert.equal(session.persistenceWarning, undefined);
  assert.deepEqual(fs.readFileSync(filename), previous);
});

test('a port-only session keeps image and map receipts for the phases it did not run', async t => {
  const f = fixture();
  const source = path.join(f.gameRoot, 'img/pictures/a.png');
  const first = await openPreparation({ ...f.options });
  first.data.files[source] = { identity: '0:1:2:3:4:5', hash: hash(PNG) };
  first.markDirty();
  await first.checkpoint();
  await first.close();

  const portOnly = await openPreparation({ ...f.options });
  portOnly.startPhase('port');
  portOnly.finishPhase('port', 'completed');
  await portOnly.finish();
  await portOnly.close();

  const reopened = await openPreparation({ ...f.options });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.data.files[source], { identity: '0:1:2:3:4:5', hash: hash(PNG) },
    'a phase that did not run must not lose its file receipts');
});

test('an images-only session keeps map receipts', async t => {
  const f = fixture();
  const mapSource = path.join(f.gameRoot, 'data/Map001.json');
  const first = await openPreparation({ ...f.options });
  first.data.files[mapSource] = { identity: '0:1:2:3:4:5', hash: hash('map') };
  first.markDirty();
  await first.checkpoint();
  await first.close();

  await f.run({ maps: false });

  const reopened = await openPreparation({ ...f.options });
  t.after(() => reopened.close());
  assert.ok(reopened.data.files[mapSource], 'map receipts survive an images-only preparation');
});

test('successful finalization checkpoints once and close does not serialize state again', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  let serializations = 0;
  const data = session.data;
  Object.defineProperty(data, 'toJSON', { value() {
    ++serializations;
    return { files: data.files, results: data.results, indices: data.indices, failures: data.failures };
  } });
  session.markDirty();
  await session.finish();
  await session.close();
  assert.equal(serializations, 1);
});

test('unchanged warm state skips checkpoint serialization', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  t.after(() => session.close());
  let serializations = 0;
  Object.defineProperty(session.data, 'toJSON', { value() { ++serializations; return {}; } });
  assert.equal(await session.checkpoint(), true);
  await session.close();
  assert.equal(serializations, 0);
});

test('one state reuses unchanged inputs and outputs after a fresh inventory', async () => {
  const f = fixture();
  const first = await f.run();
  assert.equal(first.images.error, undefined);
  assert.equal(first.images.installed, 1);
  assert.equal(f.jobs.length, 1);
  const second = await f.run();
  assert.equal(second.inventory.files, 1);
  assert.equal(second.validation.hashedFiles, 0);
  assert.equal(f.jobs.length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(first.root, 'preparation-state.json')));
  assert.equal(state.version, 1);
  assert.equal(Object.keys(state.data.results).length, 1);
  assert.equal(fs.existsSync(path.join(first.images.entries[0].directory, 'manifest.json')), false);
});

test('changed content preserves supplied settings and is subsequently reused', async () => {
  const f = fixture(), seen = [], original = f.options.native.assets.processImage;
  f.options.native.assets.processImage = (...args) => { seen.push(args[2]); return original(...args); };
  const portableIndex = { policies: { 'img/pictures/a.png': { recipe: { grid: [1,1] } } }, images: [] };
  await f.run({ portableIndex });
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const changed = await f.run({ portableIndex });
  assert.equal(changed.images.error, undefined);
  assert.equal(f.jobs.length, 2);
  assert.deepEqual(seen[1].grid, [1,1]);
  assert.equal(seen[1].sourceHash, hash(fs.readFileSync(path.join(f.gameRoot, 'img/pictures/a.png'))));
  assert.equal((await f.run({ portableIndex })).validation.hashedFiles, 0);
  assert.equal(f.jobs.length, 2);
});

test('metadata-only changes hash again without processing and added files are discovered', async () => {
  const f = fixture(); await f.run();
  const source = path.join(f.gameRoot, 'img/pictures/a.png');
  const contents = fs.readFileSync(source); fs.writeFileSync(source, contents);
  const same = await f.run();
  assert.equal(same.validation.hashedFiles, 1);
  assert.equal(f.jobs.length, 1);
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  assert.equal((await f.run()).inventory.files, 2);
  assert.equal(f.jobs.length, 2);
});

test('a corrupt output is repaired without rebuilding an unrelated result', async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  const first = await f.run(), directory = first.images.entries[0].directory;
  fs.appendFileSync(path.join(directory, 'page-0.png'), 'damage');
  const repaired = await f.run();
  assert.equal(repaired.images.installed, 2);
  assert.equal(f.jobs.length, 3);
  assert.notEqual(repaired.images.entries[0].directory, directory);
  assert.equal(fs.existsSync(directory), false);
});

test('a phase-wide image capability failure retains prior cache entries', async () => {
  const f = fixture(), first = await f.run(), directory = first.images.entries[0].directory;
  const processImage = f.options.native.assets.processImage;
  delete f.options.native.assets.processImage;
  const unavailable = await f.run();
  assert.match(unavailable.images.error, /image preparation is unavailable/);
  assert.equal(fs.existsSync(directory), true);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(first.root, 'preparation-state.json'))).data.results).length, 1);
  f.options.native.assets.processImage = processImage;
  const recovered = await f.run();
  assert.equal(recovered.images.generated, 0);
  assert.equal(recovered.images.hits, 1);
  assert.equal(f.jobs.length, 1);
});

test('VFS-authorized in-root symlinks are prepared while escaping targets are rejected', async () => {
  const f = fixture(), source = path.join(f.gameRoot, 'img/pictures/linked.png');
  fs.symlinkSync('a.png', source);
  fs.symlinkSync(path.join(f.root, 'outside.png'), path.join(f.gameRoot, 'img/pictures/escape.png'));
  fs.writeFileSync(path.join(f.root, 'outside.png'), PNG);
  f.options.native.fs = { inventory: () => ['img/pictures/a.png', 'img/pictures/linked.png', 'img/pictures/escape.png'] };
  const result = await f.run();
  assert.equal(result.images.installed, 2);
  assert.equal(result.images.failedFiles, 1);
  assert.ok(f.warnings.some(message => message.includes('outside game root')));
});

test('uppercase VFS inventory paths are preserved and prepared', async () => {
  const f = fixture();
  fs.renameSync(path.join(f.gameRoot, 'img'), path.join(f.gameRoot, 'IMG'));
  fs.renameSync(path.join(f.gameRoot, 'IMG/pictures'), path.join(f.gameRoot, 'IMG/Pictures'));
  fs.renameSync(path.join(f.gameRoot, 'IMG/Pictures/a.png'), path.join(f.gameRoot, 'IMG/Pictures/A.png'));
  f.options.native.fs = { inventory: () => ['IMG/Pictures/A.png'] };
  const result = await f.run();
  assert.equal(result.images.total, 1);
  assert.equal(result.images.installed, 1);
  assert.equal(f.jobs[0], 'IMG/Pictures/A.png');
});

test('a deliberate original decision is remembered for unchanged inputs', async () => {
  const f = fixture();
  f.options.native.assets.processImage = () => { f.jobs.push('declined'); return null; };
  assert.equal((await f.run()).images.installed, 0);
  const warm = await f.run();
  assert.equal(warm.images.failedFiles, 0);
  assert.equal(warm.validation.hashedFiles, 0);
  assert.equal(f.jobs.length, 1);
});

test('processing failure preserves other assets and retries on the next launch', async () => {
  const f = fixture(), process = f.options.native.assets.processImage;
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  f.options.native.assets.processImage = (...args) => {
    if (args[0].endsWith('/a.png')) { f.jobs.push(args[0]); throw new Error('fixture decode failed'); }
    return process(...args);
  };
  const failed = await f.run();
  assert.equal(failed.images.failedFiles, 1);
  assert.equal(failed.images.installed, 1);
  assert.equal(f.installed[0].source, 'img/pictures/b.png');
  await f.run();
  assert.equal(f.jobs.filter(source => source.endsWith('/b.png')).length, 1);
  assert.equal(f.jobs.filter(source => source.endsWith('/a.png')).length, 2);
  assert.ok(f.warnings.some(message => message.includes('fixture decode failed')));
});

for (const permanent of [false, true]) test('native rejection repairs once and isolates fallback: permanent=' + permanent, async () => {
  const f = fixture(), install = f.options.native.assets.installPrepared;
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  let calls = 0;
  f.options.native.assets.installPrepared = entries => {
    const rejected = entries.filter(entry => entry.source.endsWith('/a.png') && (permanent || calls === 0));
    const accepted = entries.filter(entry => !rejected.includes(entry));
    calls++; install(accepted);
    return { accepted: accepted.map(entry => entry.source), rejected: rejected.map(entry => ({ id: entry.source, reason: 'fixture rejection' })) };
  };
  const result = await f.run();
  assert.equal(calls, 2);
  assert.equal(f.jobs.length, 3);
  assert.equal(result.images.installed, permanent ? 1 : 2);
  assert.ok(f.installed.some(entry => entry.source.endsWith('/b.png')));
});

test('damaged local state rebuilds without relying on old cache receipts', async () => {
  const f = fixture(), first = await f.run();
  fs.writeFileSync(path.join(first.root, 'preparation-state.json'), '{');
  const repaired = await f.run();
  assert.equal(repaired.images.installed, 1);
  assert.equal(f.jobs.length, 2);
  assert.ok(f.warnings.some(message => message.includes('state unavailable')));
});

for (const mode of ['rename-failure', 'interrupted-after-rename']) test('image publication recovers from ' + mode, async t => {
  const f = fixture();
  await f.run();
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const rename = fs.promises.rename;
  const stub = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (path.basename(String(from)).startsWith('.stage-') && path.dirname(String(to)).endsWith(path.sep + 'entries')) {
      if (mode === 'interrupted-after-rename') await rename(from, to);
      throw Object.assign(new Error(mode), { code: 'EIO' });
    }
    return rename(from, to);
  });
  const interrupted = await f.run();
  stub.mock.restore();
  assert.equal(interrupted.images.installed, 0);
  assert.equal(f.installed.length, 0, 'failed publication never installs a partial entry');
  const recovered = await f.run();
  assert.equal(recovered.images.installed, 1);
  assert.equal(f.jobs.length, 3, 'the interrupted generation is safely rebuilt');
});

test('cancellation keeps completed results and discards the unfinished stage', async () => {
  const f = fixture(), process = f.options.native.assets.processImage;
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  let cancelled = false, once = true;
  f.options.native.assets.processImage = async (...args) => {
    const value = await process(...args);
    if (once && args[0].endsWith('/b.png')) { cancelled = true; once = false; }
    return value;
  };
  const first = await f.run({ shouldCancel: () => cancelled });
  assert.equal(first.cancelled, true);
  assert.equal(f.installed.length, 0);
  cancelled = false;
  const resumed = await f.run();
  assert.equal(resumed.images.installed, 2);
  assert.equal(f.jobs.filter(source => source.endsWith('/a.png')).length, 1);
  assert.equal(f.jobs.filter(source => source.endsWith('/b.png')).length, 2);
});

test('precise deferred invalidation repairs only the reported result', async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  const first = await f.run();
  await first.invalidate('img/pictures/a.png');
  assert.equal((await f.run()).images.installed, 2);
  assert.equal(f.jobs.length, 3);
  assert.equal(f.jobs.filter(source => source.endsWith('/b.png')).length, 1);
});

test('live invalidation writes a small marker without reading or changing preparation state', async () => {
  const f = fixture(), first = await f.run();
  const stateFile = path.join(first.root, 'preparation-state.json');
  const original = fs.readFileSync(stateFile, 'utf8');
  const readFile = fs.promises.readFile;
  fs.promises.readFile = function(file, ...args) {
    assert.notEqual(String(file), stateFile, 'live invalidation must not parse the full state');
    return readFile.call(this, file, ...args);
  };
  try { await first.invalidate('img/pictures/a.png'); }
  finally { fs.promises.readFile = readFile; }
  assert.equal(fs.readFileSync(stateFile, 'utf8'), original);
  const directory = path.join(first.root, 'invalidations');
  const files = fs.readdirSync(directory);
  assert.equal(files.length, 1);
  assert.ok(fs.statSync(path.join(directory, files[0])).size < 256);
  assert.equal(f.warnings.length, 0);
  await f.run();
  assert.equal(f.jobs.length, 2, 'the failed result is repaired at startup');
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('a failed invalidation write can be retried without losing the request', async t => {
  const f = fixture(), first = await f.run();
  const rename = fs.promises.rename;
  const stub = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (String(to).includes(path.sep + 'invalidations' + path.sep)) throw new Error('fixture write failure');
    return rename(from, to);
  });
  await assert.rejects(first.invalidate('img/pictures/a.png'), /fixture write failure/);
  stub.mock.restore();
  await first.invalidate('img/pictures/a.png');
  const repaired = await f.run();
  assert.equal(repaired.images.generated, 1);
});

test('concurrent and repeated live invalidations preserve every failed result', async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  const first = await f.run();
  await Promise.all([first.invalidate('img/pictures/a.png'), first.invalidate('img/pictures/b.png')]);
  await first.invalidate('img/pictures/a.png');
  assert.equal(fs.readdirSync(path.join(first.root, 'invalidations')).length, 2);
  await f.run();
  assert.equal(f.jobs.length, 4);
  assert.equal(f.warnings.length, 0);
});

test('a deleted asset leaves the inventory and its unused result is reclaimed', async () => {
  const f = fixture(), first = await f.run(), directory = first.images.entries[0].directory;
  fs.rmSync(path.join(f.gameRoot, 'img/pictures/a.png'));
  const next = await f.run();
  assert.equal(next.inventory.files, 0);
  assert.equal(next.images.installed, 0);
  assert.equal(fs.existsSync(directory), false);
});

function portProcessor(f, { decline = false } = {}) {
  const file = path.join(f.root, 'fixture.pmjs-processor.cjs'), calls = path.join(f.root, 'port-calls');
  fs.writeFileSync(file, `'use strict';
const fs = require('node:fs');
module.exports = { id: 'fixture', version: 1,
  discover({files}) { return files.filter(name => name.endsWith('.png')); },
  generate(bytes, {source}) { fs.appendFileSync(${JSON.stringify(calls)}, source + '\\n'); return ${decline ? 'null' : 'bytes'}; }
};`);
  f.options.native.assets.compressPortArtifact = bytes => Buffer.from(bytes);
  f.options.native.assets.decompressPortArtifact = bytes => Buffer.from(bytes);
  return { adapters: [file], calls, file };
}

test('images and discovered port data share checksums and discover new files on every launch', async () => {
  const f = fixture(), processor = portProcessor(f);
  const first = await f.run(processor);
  assert.equal(first.portArtifacts.size, 1);
  assert.deepEqual(fs.readFileSync(first.portArtifacts.get('fixture/a')), PNG);
  const warm = await f.run(processor);
  assert.equal(warm.validation.hashedFiles, 0);
  assert.equal(fs.readFileSync(processor.calls, 'utf8').trim().split('\n').length, 1);
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  const added = await f.run(processor);
  assert.equal(added.portArtifacts.size, 2);
  assert.equal(fs.readFileSync(processor.calls, 'utf8').trim().split('\n').length, 2);
  assert.equal(added.images.installed, 2);
});

test('port declines persist and processor changes invalidate only its derivations', async () => {
  const f = fixture(), processor = portProcessor(f, { decline: true });
  await f.run(processor); await f.run(processor);
  assert.equal(fs.readFileSync(processor.calls, 'utf8').trim().split('\n').length, 1);
  fs.appendFileSync(processor.file, '\n');
  await f.run(processor);
  assert.equal(fs.readFileSync(processor.calls, 'utf8').trim().split('\n').length, 2);
  assert.equal(f.jobs.length, 1);
});


test('an interrupted state publication keeps the previous committed state and live outputs', async t => {
  const f = fixture(), first = await f.run();
  const file = path.join(first.root, 'preparation-state.json'), committed = fs.readFileSync(file);
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const rename = fs.promises.rename;
  const stub = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === file) throw Object.assign(new Error('interrupted state write'), { code: 'EIO' });
    return rename(from, to);
  });
  const failedSave = await f.run();
  assert.equal(failedSave.images.installed, 1);
  assert.deepEqual(fs.readFileSync(file), committed);
  assert.ok(fs.existsSync(first.images.entries[0].directory));
  assert.ok(fs.existsSync(failedSave.images.entries[0].directory));
  assert.ok(f.warnings.some(message => message.includes('could not be saved')));
  stub.mock.restore();
  assert.equal((await f.run()).images.installed, 1);
  assert.equal((await f.run()).validation.hashedFiles, 0);
});

test('preparation reclaims abandoned metadata stages without touching neighboring files', async () => {
  const f = fixture(), first = await f.run();
  const staged = [
    'preparation-state.json.stage-0123456789ab',
    'startup-catalog.json.stage-0123456789ab',
    'startup-catalog-' + 'a'.repeat(64) + '.json.stage-0123456789ab',
    'invalidations/' + 'b'.repeat(64) + '.json.stage-0123456789ab',
    'maps/sources/.stage-0123456789ab.png',
    'maps/sources/' + 'c'.repeat(64) + '.png.stage-0123456789ab',
  ];
  fs.mkdirSync(path.join(first.root, 'invalidations'), { recursive: true });
  fs.mkdirSync(path.join(first.root, 'maps/sources'), { recursive: true });
  const neighbor = path.join(first.root, 'startup-catalog.json.stage-not-a-runtime-file');
  for (const file of [...staged.map(name => path.join(first.root, name)), neighbor])
    fs.writeFileSync(file, 'interrupted write');

  const recovered = await f.run();
  assert.equal(recovered.images.hits, 1);
  assert.ok(staged.every(name => !fs.existsSync(path.join(first.root, name))));
  assert.ok(fs.existsSync(neighbor));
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

test('runtime recipes override packaged defaults and invalid choices affect only their asset', async () => {
  const f = fixture(), seen = [], processImage = f.options.native.assets.processImage;
  f.options.native.assets.processImage = (...args) => { seen.push(args[2]); return processImage(...args); };
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  const result = await f.run({ recipes: [{ source: 'img/pictures/a.png', sourceHash: hash(PNG), grid: [1,1] }],
    portableIndex: { policies: { 'img/pictures/a.png': { recipe: { grid: [2,2] } },
      'img/pictures/b.png': { recipe: { grid: [0,1] } } }, images: [] } });
  assert.equal(result.images.installed, 1);
  assert.equal(result.images.failedFiles, 1);
  assert.deepEqual(seen[0].grid, [1,1]);
  assert.ok(f.warnings.some(message => message.includes('b.png')));
});


test('rejection of one image does not invalidate an accepted map result', async () => {
  const { fixture: mapFixture } = require('./helpers/map-preparation.cjs');
  const f = mapFixture();
  let imageJobs = 0;
  f.native.assets.processImage = (source, directory) => {
    ++imageJobs;
    fs.writeFileSync(path.join(directory, 'page-0.png'), PNG);
    return { version: 1, width: 512, height: 512, pages: [{ path: 'page-0.png', width: 1, height: 1 }],
      cells: [{ rect: [0,0,512,512], crop: [0,0,1,1], page: 0, atlas: [0,0,1,1], fill: [0,0,0,0] }] };
  };
  const install = f.native.assets.installPrepared = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  const first = await prepareGameAssets({ ...f, maps: true, pageCodec: 'png' }); first.releaseCacheLease?.();
  f.native.assets.installPrepared = entries => ({ accepted: entries.filter(entry => entry.source.endsWith('C.png')).map(entry => entry.source),
    rejected: entries.filter(entry => entry.source.endsWith('B.png')).map(entry => ({ id: entry.source, reason: 'fixture rejection' })) });
  const rejected = await prepareGameAssets({ ...f, maps: true, pageCodec: 'png' }); rejected.releaseCacheLease?.();
  assert.equal(rejected.maps.generated, 0);
  assert.equal(rejected.maps.installed, 1);
  assert.equal(rejected.outcomeCounts['ordinary-failure'], 1);
  assert.equal(imageJobs, 3);
  f.native.assets.installPrepared = install;
});


test('deleting every map removes its registrations and unused results', async () => {
  const { fixture: mapFixture } = require('./helpers/map-preparation.cjs');
  const f = mapFixture();
  const first = await prepareGameAssets({ ...f, images: false, maps: true }); first.releaseCacheLease?.();
  assert.equal(first.maps.installed, 1);
  fs.unlinkSync(path.join(f.gameRoot, 'data/Map001.json'));
  const deleted = await prepareGameAssets({ ...f, images: false, maps: true }); deleted.releaseCacheLease?.();
  assert.equal(deleted.maps.installed, 0);
  assert.equal(f.installed.length, 0);
  assert.deepEqual(Object.values(deleted.records), []);
  assert.equal(fs.existsSync(first.maps.entries[0].directory), false);
});


test('legacy generated outputs are reclaimed only after their live leases release them', async () => {
  const { createLease } = require('../runner/preparation/lifetime.cjs');
  const f = fixture(), key = 'a'.repeat(64), directory = path.join(f.options.cacheRoot, 'entries', key);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'page-0.png'), PNG);
  const release = await createLease(f.options.cacheRoot, [key]);
  await f.run();
  assert.equal(fs.existsSync(directory), true);
  release();
  await f.run();
  assert.equal(fs.existsSync(directory), false);
});


test('lease publication failure falls back before prepared files can be used without protection', async t => {
  const f = fixture(), open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (String(file).includes('.lease-')) throw new Error('fixture lease failure');
    return open(file, ...args);
  });
  const result = await f.run();
  assert.equal(result.images.installed, 0);
  assert.match(result.images.error, /fixture lease failure/);
  assert.deepEqual(f.installed, []);
  assert.equal(result.portArtifacts.size, 0);
});


test('runtime compression and lossless settings override packaged defaults', async () => {
  const f = fixture(), settings = [], processImage = f.options.native.assets.processImage;
  f.options.native.assets.preparationWorkspaceVersion = 1;
  f.options.native.assets.processImage = (...args) => { settings.push(args[5]); return processImage(...args); };
  const invalid = await f.run({ portableIndex: { policies: { 'img/pictures/a.png': { astc: 'invalid' } }, images: [] } });
  assert.equal(invalid.images.installed, 0);
  assert.equal(f.jobs.length, 0);
  const valid = await f.run({ astc: { enabled: true }, losslessPrefixes: [],
    portableIndex: { policies: { 'img/pictures/a.png': { lossless: false } }, images: [] } });
  assert.equal(valid.images.installed, 1);
  assert.equal(settings[0].allowAstc, true);
});

test('warm startup catalog skips reading and hashing unchanged portable asset index', async t => {
  const { prepareStartupAssets } = require('../runner/preparation/startup.cjs');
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

test('configuration transitions retain reusable original and replacement outputs after leases end', async () => {
  const f = fixture(), source = path.join(f.gameRoot, 'img/pictures/a.png');
  const original = await f.run({ preparationIdentity: hash('original') });
  const first = original.images.entries[0].directory;
  fs.appendFileSync(source, 'replacement');
  const modded = await f.run({ preparationIdentity: hash('modded') });
  const replacement = modded.images.entries[0].directory;
  assert.notEqual(first, replacement);
  assert.ok(fs.existsSync(first));
  fs.writeFileSync(source, PNG);
  const restored = await f.run({ preparationIdentity: hash('original') });
  assert.equal(restored.images.generated, 0);
  assert.equal(restored.images.entries[0].directory, first);
  assert.ok(fs.existsSync(replacement));
  for (let index = 0; index < 5; index++) {
    fs.writeFileSync(source, Buffer.concat([PNG, Buffer.from(String(index))]));
    await f.run({ preparationIdentity: hash('configuration-' + index) });
  }
  const state = JSON.parse(fs.readFileSync(path.join(original.root, 'preparation-state.json'))).data;
  assert.equal(state.indices.preparations.length, 4);
  assert.equal(Object.keys(state.results).length, 4);
  assert.equal(fs.existsSync(first), false);
});

test('malformed invalidations recover once and invalidate all configuration catalogs', async () => {
  const f = fixture(), assets = f.options.native.assets;
  assets.installPrepared = (entries, capture) => {
    for (const entry of entries) if (capture) entry.pageIdentities = ['page-id'];
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const firstOptions = { ...f.options, preparationIdentity: hash('first'), fastStartup: true };
  const secondOptions = { ...firstOptions, preparationIdentity: hash('second') };
  const first = await prepareGameAssets(firstOptions); first.releaseCacheLease();
  const second = await prepareGameAssets(secondOptions); second.releaseCacheLease();
  const directory = path.join(first.root, 'invalidations'); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, hash('broken') + '.json'), '{');
  fs.writeFileSync(path.join(directory, hash('malformed') + '.json'), '{"version":7}');
  fs.writeFileSync(path.join(directory, hash('null') + '.json'), 'null');
  await first.invalidate('img/pictures/a.png');
  assert.equal(await loadCatalog(secondOptions), null);
  const repaired = await prepareGameAssets(secondOptions); repaired.releaseCacheLease();
  assert.ok(repaired.catalogSaved);
  assert.equal(await loadCatalog(firstOptions), null, 'other configurations cannot retain invalidated catalogs');
  assert.deepEqual(fs.readdirSync(directory), ['quarantined-marker.json']);
  assert.ok((await loadCatalog(secondOptions)).images.catalogHit);
});

test('cache-open failures clear all prepared resources and map failures clear map registrations', async () => {
  for (const failAt of ['open', 'maps']) {
    const f = fixture(), native = f.options.native, calls = [];
    for (const method of ['installPrepared', 'installDecrypted', 'installPackedFiles', 'installImageStorage', 'installTileSets'])
      native.assets[method] = entries => { calls.push([method, entries]); return { accepted: [], rejected: [] }; };
    native.assets.preparedMapIndex = { old: true };
    native.assets.portArtifact = () => Buffer.from('old');
    native.media = { installAudioViews: entries => { calls.push(['audio', entries]); } };
    if (failAt === 'open') native.assets.tryAcquirePreparationLock = () => { throw new Error('unavailable'); };
    else {
      fs.mkdirSync(path.join(f.gameRoot, 'data'));
      fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), '{}');
    }
    await prepareGameAssets({ ...f.options, images: false, maps: failAt === 'maps' });
    assert.ok(calls.some(([name, entries]) => name === 'installTileSets' && entries.length === 0));
    assert.deepEqual(native.assets.preparedMapIndex, {});
    if (failAt === 'open') {
      for (const method of ['installPrepared', 'installDecrypted', 'installPackedFiles', 'installImageStorage', 'audio'])
        assert.ok(calls.some(([name, entries]) => name === method && entries.length === 0), method);
      assert.equal(native.assets.portArtifact('anything'), null);
    } else {
      assert.ok(!calls.some(([name]) => name === 'installPrepared' || name === 'installDecrypted' || name === 'audio'));
    }
  }
});

test('catalog image eligibility follows sideview plugin metadata without invalidating unrelated scripts', async () => {
  const f = fixture(), assets = f.options.native.assets;
  const { png } = require('./helpers/png.cjs');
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
