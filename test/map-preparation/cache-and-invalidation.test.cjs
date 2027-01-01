'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { readDatabase, withDatabase } = require('../helpers/preparation-db.cjs');
const { png } = require('../helpers/png.cjs');
const { prepareMaps, prepareGameAssets } = require('../../runner/preparation/index.cjs');
const { validTileDescriptor } = require('../../runner/preparation/maps.cjs');
const { fixture, readIndex, writeIndex, cachePath } = require('../helpers/map-preparation.cjs');
const { coarseFileTime } = require('../../runner/preparation/files.cjs');

test('unexpected tile installer responses fail preparation instead of inferring accepted entries', async () => {
  const f = fixture();
  f.native.assets.installTileSets = () => undefined;
  const result = await prepareMaps(f);
  assert.match(result.error, /invalid tile sets installation report/);
  assert.equal(result.installed, 0);
});

async function prepareMapCache(t, f) {
  const result = await prepareGameAssets({ ...f, images: false, maps: true });
  t.after(() => result.releaseCacheLease?.());
  return result;
}

test('map output invalidation reuses demand while demand invalidation recompiles it', async t => {
  const f = fixture(t);
  const first = await prepareMapCache(t, f);
  const identity = first.maps.index[1].identity;
  assert.equal(f.jobs, 1);
  await first.invalidate(identity);
  const outputRepair = await prepareMapCache(t, f);
  assert.equal(outputRepair.maps.compilationHits, 1);
  assert.equal(f.jobs, 2);
  const oldFormatIndex = readIndex(f);
  delete Object.values(oldFormatIndex.mapInputs)[0].compilationKey;
  writeIndex(f, oldFormatIndex);
  await outputRepair.invalidate({ source: identity, mapDemand: true });
  const demandRepair = await prepareMapCache(t, f);
  assert.equal(demandRepair.maps.compilationHits, 0);
  assert.equal(f.jobs, 3);
  assert.equal((await prepareMapCache(t, f)).maps.compilationHits, 1);
});

test('demand invalidation escalates an already failed map output record', async t => {
  const f = fixture(t);
  const first = await prepareMapCache(t, f);
  const identity = first.maps.index[1].identity;
  await first.invalidate(identity);
  await first.invalidate({ source: identity, mapDemand: true });
  const repaired = await prepareMapCache(t, f);
  assert.equal(repaired.maps.compilationHits, 0);
  assert.equal(f.jobs, 2);
});

test('demand invalidation recompiles maps that shared a compilation identity', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify(f.map));
  const first = await prepareMapCache(t, f);
  assert.equal(first.maps.index[1].identity, first.maps.index[2].identity);
  assert.equal(f.jobs, 1);
  await first.invalidate({ source: first.maps.index[1].identity, mapDemand: true });
  const repaired = await prepareMapCache(t, f);
  assert.equal(repaired.maps.selected, 2);
  assert.equal(repaired.maps.compilationHits, 0);
  assert.equal(f.jobs, 2);
});

test('a thrown map phase retains cached results and recovers on the next launch', async t => {
  const f = fixture(t);
  const first = await prepareMapCache(t, f);
  assert.equal(first.maps.selected, 1);
  const processTiles = f.native.assets.processTiles;
  f.native.assets.processTiles = undefined;
  const unavailable = await prepareMapCache(t, f);
  assert.match(unavailable.maps.error, /tile preparation unavailable/);
  const state = readDatabase(cachePath(f));
  assert.equal(Object.keys(state.data.results).filter(name => name.startsWith('maps/')).length, 1);
  f.native.assets.processTiles = processTiles;
  const recovered = await prepareMapCache(t, f);
  assert.equal(recovered.maps.compilationHits, 1);
  assert.equal(f.jobs, 1);
});

test('missing sources and cancellation report individual failures and never install partial sets',async t=>{
  const f=fixture(t);fs.unlinkSync(path.join(f.gameRoot,'img/tilesets/C.png'));
  const missing=await prepareMaps(f);assert.equal(missing.refused,1);assert.match(missing.maps[0].reason,/missing tile source/);assert.equal(missing.installed,0);
  assert.equal((await prepareMaps(f)).negativeHits,1);
  const g=fixture(t);let cancel=false;
  const process=g.native.assets.processTiles;
  g.native.assets.processTiles=async(...args)=>{const result=await process(...args);cancel=true;return result;};
  const cancelled=await prepareMaps({...g,shouldCancel:()=>cancel});
  assert.equal(cancelled.cancelled,true);assert.equal(cancelled.installed,0);
  assert.equal(fs.readdirSync(path.join(cachePath(g),'maps/entries')).length,0);
});

test('provably unprofitable geometry avoids native packing and snapshots; uncertain cases retain exact admission', async t => {
  const f = fixture(t);
  for (const name of ['B', 'C']) fs.writeFileSync(path.join(f.gameRoot, 'img/tilesets', name + '.png'),
    png(48, 48, Buffer.alloc(48 * 48 * 4, 73)));
  const map = { ...f.map, width: 20, height: 20, data: [...Array(400).fill(1), ...Array(2000).fill(0)] };
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), JSON.stringify(map));
  const rejected = await prepareMaps(f);
  assert.equal(rejected.earlyRefusals, 1); assert.equal(f.jobs, 0); assert.equal(rejected.installed, 0);
  assert.equal(fs.readdirSync(path.join(cachePath(f), 'maps/sources')).length, 0);
  assert.equal((await prepareMaps(f)).negativeHits, 1);
  const ordinary = fixture(t), accepted = await prepareMaps(ordinary);
  assert.equal(accepted.earlyRefusals, 0); assert.equal(ordinary.jobs, 1); assert.equal(accepted.installed, 1);
});

test('unprofitable and unsupported decisions are cached without adding source snapshots',async t=>{
  const f=fixture(t);let attempts=0;
  f.native.assets.processTiles=async()=>{attempts++;throw Object.assign(new Error('unsupported rectangle'),{code:'PMJS_TILE_UNSUPPORTED',reasonCode:'inexact-rectangle'});};
  assert.equal((await prepareMaps(f)).refused,1);
  assert.equal((await prepareMaps(f)).negativeHits,1);assert.equal(attempts,1);
  assert.equal(fs.readdirSync(path.join(cachePath(f),'maps/sources')).length,0);
  const g=fixture(t),original=g.native.assets.processTiles;
  g.native.assets.processTiles=async(...args)=>{const descriptor=await original(...args);
    descriptor.pages[0].width=descriptor.pages[0].height=1024;
    fs.writeFileSync(path.join(args[1],'tiles-0.png'),png(1024,1024,Buffer.alloc(1024*1024*4,73)));return descriptor;};
  const refused=await prepareMaps(g);assert.match(refused.maps[0].reason,/not smaller/);
  assert.equal((await prepareMaps(g)).negativeHits,1);assert.equal(g.jobs,1);
  assert.equal(fs.readdirSync(path.join(cachePath(g),'maps/sources')).length,0);
});

test('leased decrypted sources are reused directly without a second encoded snapshot',async t=>{
  const f=fixture(t),decryptedKey='a'.repeat(64),directory=path.join(cachePath(f),'entries',decryptedKey);fs.mkdirSync(directory,{recursive:true});
  const file=path.join(directory,'source.png');fs.copyFileSync(path.join(f.gameRoot,'img/tilesets/B.png'),file);
  const sourcePath=f.native.assets.sourcePath,sourceIdentity=f.native.assets.sourceIdentity;
  f.native.assets.sourcePath=source=>source.startsWith('img/')?file:sourcePath(source);
  f.native.assets.sourceIdentity=source=>source.startsWith('img/')?crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'):sourceIdentity(source);
  const install=f.native.assets.installTileSets;
  f.native.assets.installTileSets=entries=>{
    for(const entry of entries) {
      entry.pageIdentities=entry.descriptor.pages.map(()=>'page');
      entry.snapshotIdentities=entry.descriptor.sources.map(()=>'snapshot');
    }
    return install(entries);
  };
  f.native.assets.installTileSetCatalog=entries=>entries.length;
  const report=await prepareMaps(f);assert.equal(report.selected,1);assert.equal(report.additionalSnapshotBytes,0);
  const lease=fs.readdirSync(cachePath(f)).find(name=>name.startsWith('.lease-'));
  assert.ok(JSON.parse(fs.readFileSync(path.join(cachePath(f),lease))).keys.includes(decryptedKey));
  const warm=await prepareMaps(f);
  assert.equal(warm.additionalSnapshotBytes,0);
  assert.equal(warm.validation.hashedFiles > 0,coarseFileTime(fs.statSync(file, { bigint: true })));
  warm.releaseCacheLease();report.releaseCacheLease();
  assert.equal(f.installed[0].descriptor.sources[0].snapshot,file);
  assert.equal(f.installed[0].descriptor.sources.length,1,'VFS aliases share one logical source backing');
});

test('invalid sparse descriptors reject unsafe pages and logical bounds',()=>{
  assert.equal(validTileDescriptor({version:1,halo:1,sources:[],pages:[]}),false);
});

test('metadata changes with identical VFS backing bytes refresh installation identities; content changes reject',async t=>{
  const f=fixture(t),identity=f.native.assets.sourceIdentity;let revision=0;
  f.native.assets.sourceIdentity=source=>identity(source)+':'+revision;
  const process=f.native.assets.processTiles;
  f.native.assets.processTiles=async(...args)=>{const descriptor=await process(...args);revision++;return descriptor;};
  const report=await prepareMaps(f);assert.equal(report.selected,1);assert.ok(report.identityRefreshes>0);
  assert.equal(f.installed[0].descriptor.sources[0].sourceIdentity,f.native.assets.sourceIdentity('img/tilesets/B.png'));
  const g=fixture(t),pack=g.native.assets.processTiles;
  g.native.assets.processTiles=async(...args)=>{const descriptor=await pack(...args);
    fs.appendFileSync(path.join(g.gameRoot,'data/Map001.json'),' ');return descriptor;};
  const changed=await prepareMaps(g);assert.equal(changed.selected,0);assert.match(changed.maps[0].reason,/map dependency changed.*Map001/);
});

test('expected map preparation refusals are aggregated without per-map warnings', async t => {
  const f = fixture(t);
  const warnings = [];
  f.logger = { info: () => {}, warn: message => warnings.push(message), error: () => {} };
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), JSON.stringify({
    width: 1, height: 1, tilesetId: 1, data: [0, 0, 0, 0, 0, 0]
  }));
  const result = await prepareMaps(f);
  assert.equal(result.selected, 0);
  assert.equal(result.refusalReasons['no-visual-tile-demand'], 1);
  assert.equal(warnings.length, 0);
});

test('catalog publication rejects maps changed after preparation', async t => {
  const f = fixture(t);
  const assets = f.native.assets;
  const install = assets.installTileSets;
  assets.installTileSets = (entries, capture, ...args) => {
    if (capture) for (const entry of entries) {
      entry.pageIdentities = ['page-id'];
      entry.snapshotIdentities = ['snapshot-id'];
    }
    return install(entries, capture, ...args);
  };
  const warnings = [];
  const options = { ...f, images: false, maps: true, fastStartup: true,
    logger: { warn: message => warnings.push(message) } };
  const file = path.join(f.gameRoot, 'data/Map001.json');
  const result = await prepareGameAssets({ ...options, onPhaseComplete(name) {
    if (name === 'maps') fs.writeFileSync(file, JSON.stringify({ ...f.map, data: f.map.data.map(() => 0) }));
  } });
  result.releaseCacheLease();
  assert.equal(result.maps.installed, 1);
  assert.notEqual(result.catalogSaved, true);
  assert.ok(warnings.some(message => message.includes('map dependency changed before catalog publication: data/Map001.json')));
});

test('system edits preserve map demand unless tile settings change', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const f = fixture(t);
  const assets = f.native.assets;
  assets.processImage = async () => null;
  assets.installPrepared = assets.installPreparedCatalog = assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  assets.installTileSetCatalog = assets.installTileSets;
  assets.installTileSets = entries => {
    for (const entry of entries) {
      entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
      entry.snapshotIdentities = entry.descriptor.sources.map(() => 'snapshot-id');
    }
    return assets.installTileSetCatalog(entries);
  };
  const options = { ...f, pageCodec: 'png', images: true, maps: true, fastStartup: true, allowPartial: true };
  fs.writeFileSync(path.join(f.gameRoot, 'js/rmmz_core.js'), `
function Tilemap(){}
Tilemap.prototype._addNormalTile = function(target) { target.addRect(5, 0, 0, 0, 0, this.tileWidth, this.tileHeight); };
Tilemap.prototype._addAutotile = Tilemap.prototype._addTableEdge = function() {};
Tilemap.isAutotile = Tilemap.isTileA2 = () => false;
Tilemap.Layer = function() {};`);
  const cold = await prepareGameAssets(options);
  cold.releaseCacheLease();
  assert.equal(cold.catalogSaved, true);
  assert.deepEqual(cold.maps.entries[0].descriptor.sources[0].regions[0].rect, [0, 0, 48, 48]);
  const system = path.join(f.gameRoot, 'data/System.json');
  fs.writeFileSync(system, JSON.stringify({ gameTitle: 'Renamed', tileSize: 48 }));
  const warm = await loadCatalog(options);
  assert.equal(warm?.needsMaps, false);
  warm.releaseCacheLease();
  const before = fs.statSync(system, { bigint: true });
  before.ctimeNs = before.mtimeNs = 1000000000n;
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file, options) => file === system && options?.bigint ? before : stat(file, options));
  const opens = t.mock.method(fs, 'openSync');
  const unchanged = await loadCatalog(options);
  assert.equal(unchanged.needsMaps, false);
  unchanged.releaseCacheLease();
  assert.equal(opens.mock.calls.filter(call => call.arguments[0] === system).length, 1,
    'media and map checks share one verification within this launch');
  fs.writeFileSync(system, JSON.stringify({ gameTitle: 'Renamed', tileSize: 32 }));
  const resized = await loadCatalog(options);
  assert.equal(resized?.needsMaps, true);
  const rebuilt = await prepareGameAssets({ ...options, reuse: resized });
  rebuilt.releaseCacheLease();
  assert.deepEqual(rebuilt.maps.entries[0].descriptor.sources[0].regions[0].rect, [0, 0, 32, 32]);
});

function mapCatalogFixture(t) {
  const f = fixture(t), assets = f.native.assets;
  assets.installPreparedCatalog = assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  assets.installTileSetCatalog = assets.installTileSets;
  assets.installTileSets = entries => {
    for (const entry of entries) {
      entry.pageIdentities = ['page'];
      entry.snapshotIdentities = ['snapshot'];
    }
    return assets.installTileSetCatalog(entries);
  };
  return { ...f, images: false, maps: true, fastStartup: true, allowPartial: true };
}

test('removing a tileset mod restores the portable map contract and tile identity through warm startup', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const options = mapCatalogFixture(t);
  const file = path.join(options.gameRoot, 'data/Tilesets.json');
  const original = fs.readFileSync(file);
  const producer = { ...options, cacheRoot: options.cacheRoot + '-package' };
  const clean = await prepareMaps(producer);
  clean.releaseCacheLease();
  const { compiler, mapInputs, compilations } = readIndex(producer);
  const input = mapInputs['Map001.json'];
  input.dependencies = input.dependencies.map(({ logical, hash }) => ({ logical, hash }));
  options.portableIndex = { maps: { compiler, mapInputs, compilations } };
  const first = await prepareGameAssets(options);
  first.releaseCacheLease();
  assert.equal(first.maps.compilationHits, 1);
  assert.deepEqual(first.maps.index[1], clean.index[1]);

  const modified = JSON.parse(original);
  modified[1].flags = [0, 16];
  fs.writeFileSync(file, JSON.stringify(modified));
  const modded = await prepareGameAssets({ ...options, reuse: await loadCatalog(options) });
  modded.releaseCacheLease();
  assert.notEqual(modded.maps.index[1].contractHash, clean.index[1].contractHash);
  assert.notEqual(modded.maps.index[1].identity, clean.index[1].identity);

  fs.writeFileSync(file, original);
  const reuse = await loadCatalog(options);
  assert.equal(reuse.needsMaps, true);
  const restored = await prepareGameAssets({ ...options, reuse });
  restored.releaseCacheLease();
  assert.equal(restored.maps.compilationHits, 1);
  assert.deepEqual(restored.maps.index[1], clean.index[1]);
  const saved = readIndex(options).mapInputs['Map001.json'];
  assert.equal(saved.compilationKey, input.compilationKey);
  assert.equal(saved.entryKey, input.entryKey);
  assert.equal(saved.contractHash, input.contractHash);
  const warm = await loadCatalog(options);
  warm.releaseCacheLease();
  assert.equal(warm.needsPreparation, false);
  assert.deepEqual(warm.maps.index[1], clean.index[1]);
});

test('live startup checks ambiguous map bytes once before use and repairs only the changed map', async t => {
  const { prepareStartupAssets, createInvalidations } = require('../../runner/preparation/startup.cjs');
  const { gameRoot, cacheRoot, native } = mapCatalogFixture(t);
  const first = path.join(gameRoot, 'data/Map001.json');
  const second = path.join(gameRoot, 'data/Map002.json');
  const large = path.join(gameRoot, 'data/Map003.json');
  const document = fs.readFileSync(first, 'utf8');
  fs.writeFileSync(first, document.padEnd(512 * 1024));
  fs.writeFileSync(second, document.replace('{', '{"note":"second",').padStart(512 * 1024));
  fs.writeFileSync(large, document.padEnd(512 * 1024 + 1));
  const coarse = new Map([first, second, large].map(file => [file, Object.assign(fs.statSync(file, { bigint: true }),
    { mtimeNs: 1000000000n, ctimeNs: 1000000000n })]));
  for (const [api, method] of [[fs, 'statSync'], [fs, 'lstatSync'], [fs.promises, 'stat']]) {
    const original = api[method];
    t.mock.method(api, method, (file, opts) => opts?.bigint && coarse.has(file) ? coarse.get(file) : original(file, opts));
  }
  const options = { gameRoot, saveRoot: path.join(cacheRoot, 'saves'), rebuildRequest: null,
    assetPreparation: { enabled: false, maps: true, cacheRoot } };
  native.runtime = {};
  native.pollEvents = () => true;
  const invalidations = createInvalidations(native);
  const launch = async () => {
    const result = await prepareStartupAssets(options, native);
    invalidations.onPrepared(result);
    return result.preparation;
  };
  const layers = ['a', 'b'].map(id => path.join(cacheRoot, id.repeat(64)));
  for (const root of layers) fs.mkdirSync(root, { recursive: true });
  options.preparationIdentity = 'c'.repeat(64);
  options.preparedGameRoots = [layers[0]];
  const cold = await launch();
  assert.equal(cold.maps.installed, 3);
  const old = native.assets.preparedMapIndex[1];
  t.mock.method(fs, 'statfsSync', () => ({ type: 0x65735546 }));
  const renames = t.mock.method(fs.promises, 'rename');
  coarse.get(large).ino += 1n;
  assert.equal((await launch()).catalogHit, true);
  assert.ok(!renames.mock.calls.some(call => path.basename(call.arguments[1]).startsWith('startup-catalog')));

  fs.writeFileSync(second, fs.readFileSync(second, 'utf8').replace('[1,0', '[2,0'));
  // A new script overlay leaves the physical map files in the original game.
  options.preparedGameRoots = [layers[1]];
  const reads = t.mock.method(fs, 'openSync');
  const streams = t.mock.method(fs, 'createReadStream');
  const count = file => reads.mock.calls.filter(call => call.arguments[0] === file).length;
  assert.equal((await launch()).catalogHit, true);
  assert.deepEqual(streams.mock.calls.map(call => call.arguments[0]).filter(file => coarse.has(file)), [large]);
  assert.equal(count(first) + count(second), 0);
  // fuseblk can assign new inodes between planning and first use. Map 2
  // also changed bytes, so the checksum must still refuse that entry.
  coarse.get(first).ino += 1n;
  coarse.get(second).ino += 1n;
  assert.equal(native.assets.preparedMapIndex[1].identity, old.identity);
  assert.equal(native.assets.preparedMapIndex[1].identity, old.identity);
  assert.equal(count(first), 1);
  assert.equal(native.assets.preparedMapIndex[2], undefined);
  assert.equal(count(second), 1);
  await invalidations.drain();
  const repaired = await launch();
  assert.equal(repaired.maps.installed, 3);
  assert.notEqual(native.assets.preparedMapIndex[2].contractHash, old.contractHash);
  assert.equal(native.assets.preparedMapIndex[1].identity, old.identity);

  // A visible edit to map 2 must preserve the first-use guard for retained map 1.
  fs.writeFileSync(first, fs.readFileSync(first, 'utf8').replace('[1,0', '[2,0'));
  fs.writeFileSync(second, fs.readFileSync(second, 'utf8').replace('[2,0', '[1,0'));
  coarse.get(second).mtimeNs += 1000000000n;
  reads.mock.resetCalls();
  const changed = await launch();
  assert.equal(changed.maps.installed, 3);
  assert.equal(count(first), 0);
  assert.equal(native.assets.preparedMapIndex[1], undefined);
  assert.equal(count(first), 1);
  await invalidations.drain();
  await launch();
  assert.notEqual(native.assets.preparedMapIndex[1].contractHash, old.contractHash);
  assert.equal(native.assets.preparedMapIndex[2].contractHash, old.contractHash);
});

test('a same-size tileset edit within one timestamp tick rebuilds its map', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const options = mapCatalogFixture(t);
  const file = path.join(options.gameRoot, 'img/tilesets/B.png');
  const before = fs.statSync(file, { bigint: true });
  const tick = before.mtimeNs / 1000000000n * 1000000000n;
  const coarse = Object.assign(before, { mtimeNs: tick, ctimeNs: tick });
  for (const [api, method] of [[fs, 'statSync'], [fs, 'lstatSync'], [fs.promises, 'stat']]) {
    const original = api[method];
    t.mock.method(api, method, (name, opts) => name === file && opts?.bigint ? coarse : original(name, opts));
  }
  const first = await prepareGameAssets(options);
  first.releaseCacheLease();
  const replacement = png(512, 512, Buffer.alloc(512 * 512 * 4, 74));
  assert.equal(BigInt(replacement.length), before.size);
  fs.writeFileSync(file, replacement);
  const reuse = await loadCatalog(options);
  assert.deepEqual([...reuse.mapChanges], ['Map001.json']);
  const next = await prepareGameAssets({ ...options, reuse });
  next.releaseCacheLease();
  assert.equal(next.maps.installed, 1);
  assert.notEqual(next.maps.index[1].identity, first.maps.index[1].identity);
});

test('partial updates reclaim superseded tiles and snapshots after the last lease', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const { createLease } = require('../../runner/preparation/lifetime.cjs');
  const options = mapCatalogFixture(t);
  const original = png(512, 512, Buffer.alloc(512 * 512 * 4, 72));
  fs.writeFileSync(path.join(options.gameRoot, 'img/tilesets/B.png'), original);
  const first = await prepareGameAssets(options);
  const entries = path.join(first.root, 'maps/entries');
  const snapshots = path.join(first.root, 'maps/sources');
  const entry = fs.readdirSync(entries)[0];
  const snapshot = crypto.createHash('sha256').update(original).digest('hex') + '.png';
  const shared = fs.readdirSync(snapshots).find(name => name !== snapshot);
  const release = await createLease(first.root, [entry, path.basename(snapshot, '.png')]);
  t.after(release);
  first.releaseCacheLease();
  for (let i = 1; i <= 5; i++) {
    if (i === 4) release();
    fs.writeFileSync(path.join(options.gameRoot, 'img/tilesets/B.png'), png(512, 512, Buffer.alloc(512 * 512 * 4, 73 + i)));
    const reuse = await loadCatalog(options);
    assert.ok(reuse?.needsMaps);
    const result = await prepareGameAssets({ ...options, reuse });
    result.releaseCacheLease();
    assert.equal(result.maps.installed, 1);
    assert.ok(result.catalogSaved);
    assert.equal(fs.existsSync(path.join(entries, entry)), i < 4);
    assert.equal(fs.existsSync(path.join(snapshots, snapshot)), i < 4);
    assert.ok(fs.existsSync(path.join(snapshots, shared)));
  }
  assert.ok(fs.readdirSync(entries).length <= 2);
  assert.ok(fs.readdirSync(snapshots).length <= 3);
  withDatabase(first.root, (_, db) => {
    assert.equal(db.prepare('SELECT count(*) n FROM source_versions WHERE id NOT IN (SELECT input FROM dependencies)').get().n, 0);
    assert.ok(db.prepare("SELECT count(*) n FROM sources WHERE path LIKE '%/maps/sources/%'").get().n <= 2);
  });
});

for (const failure of ['compiler', 'tile I/O', 'ambiguous decode', 'map decoder', 'short read']) test(failure + ' failure retries on the next launch', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const options = mapCatalogFixture(t);
  const { native } = options;
  if (failure === 'map decoder' || failure === 'short read') {
    let failed = false;
    function truncateOnce(logical, bytes) {
      if (failed || logical !== 'data/Map001.json') return bytes;
      failed = true;
      return Buffer.from('{');
    }
    if (failure === 'map decoder') native.runtime = { gameFiles: { decode: truncateOnce } };
    else {
      const read = native.fs.readBytes;
      t.mock.method(native.fs, 'readBytes', logical => truncateOnce(logical, read(logical)));
    }
  } else if (failure === 'compiler') {
    const vm = require('node:vm'), run = vm.runInContext;
    t.mock.method(vm, 'runInContext', (script, context, options) => {
      const value = run(script, context, options);
      context.Tilemap.prototype._drawNormalTile = () => { throw new Error('incomplete map visual planes'); };
      return value;
    }, { times: 1 });
  } else {
    t.mock.method(native.assets, 'processTiles', async () => {
      throw Object.assign(new Error('tile processing failed'), { code: failure === 'tile I/O' ? 'EIO' : 'PMJS_TILE_UNSUPPORTED' });
    }, { times: 1 });
  }
  const first = await prepareGameAssets(options);
  first.releaseCacheLease();
  assert.deepEqual(first.maps.retryMaps, ['Map001.json']);
  assert.equal(first.summary.maps.failed, 1);
  assert.equal(first.summary.maps.refused, 0);
  assert.deepEqual(first.summary.commonRefusals, []);
  assert.equal(first.catalogSaved, true);
  const retry = await loadCatalog(options);
  assert.deepEqual([...retry.mapChanges], ['Map001.json']);
  const second = await prepareGameAssets({ ...options, reuse: retry });
  second.releaseCacheLease();
  assert.equal(second.maps.installed, 1);
  assert.equal(second.maps.negativeHits, 0);
  const file = path.join(options.gameRoot, 'data/Map001.json');
  const expected = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(readDatabase(second.root).data.files[file].hash, expected);
  const warm = await loadCatalog(options);
  assert.equal(warm.needsPreparation, false);
  warm.releaseCacheLease();
});

test('unchanged malformed JSON leaves healthy maps warm and retries only after a repair', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const options = mapCatalogFixture(t);
  const file = path.join(options.gameRoot, 'data/Map002.json');
  fs.writeFileSync(file, '{"incomplete":');
  const first = await prepareGameAssets(options);
  first.releaseCacheLease();
  assert.equal(first.maps.installed, 1);
  assert.equal(first.maps.refusalReasons['invalid-map-json'], 1);
  assert.deepEqual(first.maps.retryMaps, []);
  const warm = await loadCatalog(options);
  assert.equal(warm.needsPreparation, false);
  warm.releaseCacheLease();
  fs.writeFileSync(file, JSON.stringify({ ...options.map, events: [null] }));
  const changed = await loadCatalog(options);
  assert.deepEqual([...changed.mapChanges], ['Map002.json']);
  const repaired = await prepareGameAssets({ ...options, reuse: changed });
  repaired.releaseCacheLease();
  assert.equal(repaired.maps.installed, 2);
  assert.equal(repaired.maps.retained, 1);
});

test('unclassified map refusals are reconsidered without rebuilding compatible tiles', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, data: [] }));
  const cold = await prepareMaps(f);
  assert.equal(cold.installed, 1);
  withDatabase(cachePath(f), (store, db) => {
    for (const { directory } of db.prepare("SELECT directory FROM artifacts WHERE phase='maps'").all()) {
      const record = store.artifact(directory);
      if (record.descriptor) continue;
      delete record.outcome;
      delete record.reasonCode;
      store.saveArtifact(directory, record);
    }
  });
  const upgrade = await prepareMaps(f);
  assert.equal(upgrade.installed, 1);
  assert.equal(upgrade.negativeHits, 0);
  assert.equal(upgrade.refused, 1);
  assert.equal((await prepareMaps(f)).negativeHits, 1);
  assert.equal(f.jobs, 1);
});

test('a rejected map edited in place invalidates the catalog', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const f = fixture(t);
  const assets = f.native.assets;
  assets.installPreparedCatalog = assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  assets.installTileSetCatalog = assets.installTileSets;
  const options = { ...f, images: false, maps: true, fastStartup: true, allowPartial: true };
  const file = path.join(f.gameRoot, 'data/Map001.json');
  fs.writeFileSync(file, JSON.stringify({ ...f.map, data: [] }));
  const declined = await prepareGameAssets(options);
  declined.releaseCacheLease();
  assert.equal(declined.catalogSaved, true);
  assert.equal(declined.maps.refusalReasons['incomplete-map-visual-planes'], 1);
  fs.utimesSync(file, 1, 1);
  const reads = t.mock.method(fs, 'openSync');
  const warm = await loadCatalog(options);
  assert.equal(warm?.needsMaps, false);
  warm.releaseCacheLease();
  assert.ok(reads.mock.calls.some(call => call.arguments[0] === file));
  reads.mock.resetCalls();
  const refreshed = await loadCatalog(options);
  assert.equal(refreshed?.needsMaps, false);
  refreshed.releaseCacheLease();
  assert.equal(reads.mock.calls.some(call => call.arguments[0] === file), coarseFileTime(fs.statSync(file, { bigint: true })));
  fs.writeFileSync(file, JSON.stringify(f.map));
  const repaired = await loadCatalog(options);
  assert.equal(repaired?.needsMaps, true);
  repaired.releaseCacheLease();
});

test('oversized startup catalogs compress and remain loadable', async t => {
  const { loadCatalog, saveCatalog } = require('../../runner/preparation/catalog.cjs');
  const f = fixture(t);
  const assets = f.native.assets;
  const acceptEmpty = () => ({ accepted: [], rejected: [] });
  assets.installPreparedCatalog = assets.installDerivedCatalog = assets.installTileSetCatalog = acceptEmpty;
  const options = { ...f, images: false, maps: true, fastStartup: true };
  const session = await require('../../runner/preparation/state.cjs').openPreparation(options);
  const metadata = 'x'.repeat(48 * 1024 * 1024);
  try {
    assert.equal(await saveCatalog(options, session, {
      portArtifacts: new Map(), portArtifactHashes: {}, maps: { index: { metadata } }
    }), true);
    const header = fs.readFileSync(path.join(session.root, 'startup-catalog.json'));
    assert.deepEqual([...header.subarray(0, 2)], [0x1f, 0x8b]);
  } finally {
    await session.close();
  }
  const warm = await loadCatalog(options);
  assert.ok(warm?.maps.index.metadata === metadata);
  warm.releaseCacheLease();
});

test('catalog deduplicates map dependency records before source inspection', async t => {
  const { saveCatalog } = require('../../runner/preparation/catalog.cjs');
  const f = fixture(t);
  const source = 'data/Tilesets.json', file = f.native.assets.sourcePath(source);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const dependency = { logical: source, file, hash };
  const lookup = t.mock.method(f.native.assets, 'sourcePath');
  const session = { root: f.cacheRoot, inventory: [], mapDependencies: [dependency, { ...dependency }],
    timings: {}, outcomes: new Map(), data: { results: {}, indices: {} } };
  fs.mkdirSync(session.root, { recursive: true });
  const result = { portArtifacts: new Map(), portArtifactHashes: {} };
  const options = { ...f, images: false, maps: true };
  assert.equal(await saveCatalog(options, session, result), true);
  assert.equal(lookup.mock.callCount(), 2);
  assert.equal(session.timings.catalogMapDependencies.records, 2);
  assert.equal(session.timings.catalogMapDependencies.inspected, 1);
  session.mapDependencies[1].hash = '0'.repeat(64);
  await assert.rejects(saveCatalog(options, session, result), /inconsistent map dependency/);
  assert.equal(lookup.mock.callCount(), 2);
});

test('a changed map refreshes its own tiles while a shared dependency refreshes all consumers', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const f = fixture(t), assets = f.native.assets;
  const second = path.join(f.gameRoot, 'data/Map002.json');
  fs.writeFileSync(second, JSON.stringify({ ...f.map, events: [null] }));
  assets.installPreparedCatalog = assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  assets.installTileSetCatalog = assets.installTileSets;
  assets.installTileSets = entries => {
    for (const entry of entries) {
      entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
      entry.snapshotIdentities = entry.descriptor.sources.map(() => 'snapshot-id');
    }
    return assets.installTileSetCatalog(entries);
  };
  const options = { ...f, images: false, maps: true, fastStartup: true, allowPartial: true };
  const cold = await prepareGameAssets(options);
  cold.releaseCacheLease();
  assert.equal(cold.maps.installed, 2);
  fs.writeFileSync(second, fs.readFileSync(second, 'utf8').replace('[1,0', '[2,0'));
  const reuse = await loadCatalog(options);
  assert.deepEqual([...reuse.mapChanges], ['Map002.json']);
  const update = await prepareGameAssets({ ...options, reuse });
  update.releaseCacheLease();
  assert.equal(update.catalogSaved, true);
  assert.equal(update.maps.retained, 1);
  assert.equal(update.timings.database.byKind.mapInputs, 1);
  assert.equal(update.timings.database.byKind.compilations, undefined, 'obsolete demand is not decoded');
  assert.equal(reuse.diagnostics.changedDependencies, 1);
  assert.equal(update.maps.installed, 2);
  assert.equal(update.maps.generated, 1);
  assert.deepEqual(update.maps.index[1], cold.maps.index[1]);
  assert.deepEqual(readIndex(f).mapInputs['Map001.json'], cold.maps.mapInputs['Map001.json']);
  const warm = await loadCatalog(options);
  assert.equal(warm.needsPreparation, false);
  warm.releaseCacheLease();
  fs.appendFileSync(path.join(f.gameRoot, 'img/tilesets/B.png'), 'changed');
  const shared = await loadCatalog(options);
  assert.deepEqual([...shared.mapChanges].sort(), ['Map001.json', 'Map002.json']);
  shared.releaseCacheLease();
  await cold.invalidate('data/Map002.json');
  assert.equal(await loadCatalog(options), null);
  const manifests = Object.values(readDatabase(cachePath(f)).data.results);
  assert.deepEqual(manifests.filter(entry => entry.failed).map(entry => entry.filename), ['Map002.json']);
});

test('map invalidations retry only matching entries in an existing catalog', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const options = mapCatalogFixture(t);
  const second = path.join(options.gameRoot, 'data/Map002.json');
  fs.writeFileSync(second, JSON.stringify({ ...options.map, width: 1, data: [1,0,0,0,0,0] }));
  fs.copyFileSync(second, path.join(options.gameRoot, 'data/Map003.json'));
  let prepared = await prepareGameAssets(options);
  for (const mapDemand of [false, true]) {
    prepared.releaseCacheLease();
    const source = prepared.maps.index[1].identity;
    await prepared.invalidate(mapDemand ? { source, mapDemand } : source);
    const reuse = await loadCatalog(options);
    assert.deepEqual([...reuse.mapChanges], ['Map001.json']);
    options.native.fs.inventory = () => { throw new Error('a map retry must not inventory unrelated game files'); };
    prepared = await prepareGameAssets({ ...options, reuse });
    assert.equal(prepared.maps.retained, 2, 'count both retained maps sharing the same tile descriptor');
    assert.equal(prepared.maps.installed, 3);
    assert.equal(prepared.maps.compilationHits, mapDemand ? 0 : 1);
    assert.equal(prepared.catalogSaved, true);
  }
  prepared.releaseCacheLease();
  const warm = await loadCatalog(options);
  assert.equal(warm.needsPreparation, false);
  warm.releaseCacheLease();
});
