'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { png } = require('../helpers/png.cjs');
const { prepareMaps, prepareGameAssets } = require('../../runner/preparation/index.cjs');
const { validTileDescriptor } = require('../../runner/preparation/maps.cjs');
const { fixture, readIndex, writeIndex, cachePath } = require('../helpers/map-preparation.cjs');

test('unexpected tile installer responses fail preparation instead of inferring accepted entries', async () => {
  const f = fixture();
  f.native.assets.installTileSets = () => undefined;
  const result = await prepareMaps(f);
  assert.match(result.error, /invalid tile sets installation report/);
  assert.equal(result.installed, 0);
});

test('map output invalidation reuses demand while demand invalidation recompiles it', async t => {
  const f = fixture(t);
  const first = await prepareGameAssets({ ...f, images: false, maps: true });
  const identity = first.maps.index[1].identity;
  assert.equal(f.jobs, 1);
  await first.invalidate(identity);
  const outputRepair = await prepareGameAssets({ ...f, images: false, maps: true });
  assert.equal(outputRepair.maps.compilationHits, 1);
  assert.equal(f.jobs, 2);
  const oldFormatIndex = readIndex(f);
  delete Object.values(oldFormatIndex.mapInputs)[0].compilationKey;
  writeIndex(f, oldFormatIndex);
  await outputRepair.invalidate({ source: identity, mapDemand: true });
  const demandRepair = await prepareGameAssets({ ...f, images: false, maps: true });
  assert.equal(demandRepair.maps.compilationHits, 0);
  assert.equal(f.jobs, 3);
  assert.equal((await prepareGameAssets({ ...f, images: false, maps: true })).maps.compilationHits, 1);
});

test('demand invalidation escalates an already failed map output record', async t => {
  const f = fixture(t);
  const first = await prepareGameAssets({ ...f, images: false, maps: true });
  const identity = first.maps.index[1].identity;
  await first.invalidate(identity);
  await first.invalidate({ source: identity, mapDemand: true });
  const repaired = await prepareGameAssets({ ...f, images: false, maps: true });
  assert.equal(repaired.maps.compilationHits, 0);
  assert.equal(f.jobs, 2);
});

test('demand invalidation recompiles maps that shared a compilation identity', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify(f.map));
  const first = await prepareGameAssets({ ...f, images: false, maps: true });
  assert.equal(first.maps.index[1].identity, first.maps.index[2].identity);
  assert.equal(f.jobs, 1);
  await first.invalidate({ source: first.maps.index[1].identity, mapDemand: true });
  const repaired = await prepareGameAssets({ ...f, images: false, maps: true });
  assert.equal(repaired.maps.selected, 2);
  assert.equal(repaired.maps.compilationHits, 0);
  assert.equal(f.jobs, 2);
});

test('a thrown map phase retains cached results and recovers on the next launch', async t => {
  const f = fixture(t);
  const first = await prepareGameAssets({ ...f, images: false, maps: true });
  assert.equal(first.maps.selected, 1);
  const processTiles = f.native.assets.processTiles;
  f.native.assets.processTiles = undefined;
  const unavailable = await prepareGameAssets({ ...f, images: false, maps: true });
  assert.match(unavailable.maps.error, /tile preparation unavailable/);
  const state = JSON.parse(fs.readFileSync(path.join(cachePath(f), 'preparation-state.json')));
  assert.equal(Object.keys(state.data.results).filter(name => name.startsWith('maps/')).length, 1);
  f.native.assets.processTiles = processTiles;
  const recovered = await prepareGameAssets({ ...f, images: false, maps: true });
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
  f.native.assets.processTiles=async()=>{attempts++;throw Object.assign(new Error('unsupported rectangle'),{code:'PMJS_TILE_UNSUPPORTED'});};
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
  const warm=await prepareMaps(f);assert.equal(warm.validation.hashedFiles,0);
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
  const warm = await loadCatalog(options);
  assert.equal(warm?.needsMaps, false);
  warm.releaseCacheLease();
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
