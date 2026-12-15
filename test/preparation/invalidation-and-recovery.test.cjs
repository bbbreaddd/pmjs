'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { prepareGameAssets } = require('../../runner/preparation/index.cjs');
const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
const { fixture, PNG, hash } = require('./fixtures.cjs');

test('invalidation callbacks do not retain completed preparation or catalog payloads', () => {
  const script = `
    const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
    const { temporaryDirectory } = require(${JSON.stringify(require.resolve('../helpers/temp.cjs'))});
    const { preparationLocks } = require(${JSON.stringify(require.resolve('../helpers/preparation-lock.cjs'))});
    const { prepareGameAssets } = require(${JSON.stringify(require.resolve('../../runner/preparation/index.cjs'))});
    const { loadCatalog } = require(${JSON.stringify(require.resolve('../../runner/preparation/catalog.cjs'))});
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

test('deleting every map removes its registrations and unused results', async () => {
  const { fixture: mapFixture } = require('../helpers/map-preparation.cjs');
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
  const { createLease } = require('../../runner/preparation/lifetime.cjs');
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
