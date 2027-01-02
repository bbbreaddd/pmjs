'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { temporaryDirectory } = require('../helpers/temp.cjs');
const { png } = require('../helpers/png.cjs');
const { prepareMaps, prepareGameAssets } = require('../../runner/preparation/index.cjs');
const { fixture, readIndex } = require('../helpers/map-preparation.cjs');

test('native tile replay rejects conflicting overlaps, releases tile cache, and excludes budget refusals', async t => {
  const addonPath = [process.env.PMJS_NATIVE_ADDON, path.resolve(__dirname, '../../build/dev/pmjs_native.node'), path.resolve(__dirname, '../../build/pmjs_native.node')]
    .find(candidate => candidate && fs.existsSync(candidate));
  if (!addonPath) return;
  const addon = require(addonPath);
  const f = fixture(t);
  f.native.assets.processTiles = addon.assets.processTiles;
  f.native.assets.replayTiles = addon.assets.replayTiles;
  f.native.assets.releaseTileCache = addon.assets.releaseTileCache;

  // Give Map001 two tilesets with distinct pixels so overlapping them in replay must fail.
  const red = png(512, 512, Buffer.alloc(512 * 512 * 4, 10));
  const blue = png(512, 512, Buffer.alloc(512 * 512 * 4, 200));
  fs.writeFileSync(path.join(f.gameRoot, 'img/tilesets/B.png'), red);
  fs.writeFileSync(path.join(f.gameRoot, 'img/tilesets/C.png'), blue);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), JSON.stringify({
    width: 2, height: 1, tilesetId: 1, data: [1, 2048, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], events: []
  }));
  const cold = await prepareMaps(f);
  assert.equal(cold.selected, 1);
  assert.equal(addon.assets.tileCacheLiveBytes(), 0, 'tile cache must be released after preparation');

  // Direct native replayTiles conflict check: two distinct source rectangles mapped to the same atlas slot.
  const split = Buffer.alloc(512 * 512 * 4, 10);
  for (let y = 0; y < 64; ++y) {
    for (let x = 48; x < 112; ++x) {
      const off = (y * 512 + x) * 4;
      split[off] = 200; split[off + 1] = 200; split[off + 2] = 200; split[off + 3] = 255;
    }
  }
  const splitFile = path.join(f.gameRoot, 'img/tilesets/B.png');
  fs.writeFileSync(splitFile, png(512, 512, split));
  const stageDir = temporaryDirectory('pmjs-conflict-stage-');
  await assert.rejects(
    addon.assets.replayTiles(
      [{ file: splitFile, rectangles: [[0, 0, 48, 48], [48, 0, 48, 48]] }],
      stageDir,
      {
        version: 1,
        halo: 10,
        pages: [{ path: 'tiles-0.png', width: 128, height: 128 }],
        sources: [{
          width: 512,
          height: 512,
          regions: [
            { rect: [0, 0, 48, 48], atlas: [10, 10, 48, 48], page: 0 },
            { rect: [48, 0, 48, 48], atlas: [10, 10, 48, 48], page: 0 }
          ]
        }]
      }
    ),
    err => err.code === 'PMJS_TILE_UNSUPPORTED' && /conflicting overlapping placements/.test(err.message)
  );
  addon.assets.releaseTileCache();
  assert.equal(addon.assets.tileCacheLiveBytes(), 0);

  // Budget refusal must not be exported as a portable negative decision.
  const budgetFixture = fixture(t);
  budgetFixture.native.assets.processTiles = async () => {
    throw Object.assign(new Error('message wording changed'), { code: 'PMJS_TILE_UNSUPPORTED', reasonCode: 'tile-budget' });
  };
  const budgetRefused = await prepareMaps(budgetFixture);
  assert.equal(budgetRefused.refused, 1);
  assert.deepEqual(budgetRefused.negativeDecisions, []);
});

for (const encrypted of [false, true]) test('catalog rebinds relocated tile sources (encrypted: ' + encrypted + ')', async t => {
  const { prepareGameAssets } = require('../../runner/preparation/index.cjs');
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const { GameFileLayer } = require('../../runner/preparation/game-files.cjs');
  const f = fixture(t), native = f.native;
  const originalResolve = native.assets.sourcePath;
  const tile = 'img/tilesets/B.' + (encrypted ? 'rpgmvp' : 'png');
  const tileBytes = fs.readFileSync(originalResolve('img/tilesets/B.png'));
  let backing = tileBytes;
  if (encrypted) {
    const key = Buffer.alloc(16, 79);
    fs.writeFileSync(path.join(f.gameRoot, 'data/System.json'),
      JSON.stringify({ hasEncryptedImages: true, encryptionKey: key.toString('hex') }));
    for (let i = 0; i < 16; ++i) tileBytes[i] ^= key[i];
    backing = Buffer.concat([Buffer.from('5250474d560000000003010000000000', 'hex'), tileBytes]);
    fs.unlinkSync(originalResolve('img/tilesets/B.png'));
  }
  const sharedTile = originalResolve('img/tilesets/C.png');
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, events: [null] }));
  let mounted, drift = false;
  native.assets.sourcePath = source => {
    const file = mounted && path.join(mounted, source);
    return file && fs.existsSync(file) ? file : originalResolve(source);
  };
  native.assets.sourceIdentity = source => {
    const file = native.assets.sourcePath(source);
    if (!file) return null;
    const stat = fs.statSync(file, { bigint: true });
    return [file, stat.dev, stat.ino + (drift && file === sharedTile ? 1n : 0n), stat.size,
      stat.mtimeNs / 1000000000n, stat.mtimeNs % 1000000000n,
      stat.ctimeNs / 1000000000n, stat.ctimeNs % 1000000000n].join(':');
  };
  native.fs.readBytes = source => {
    const file = native.assets.sourcePath(source); return file ? fs.readFileSync(file) : null;
  };
  native.fs.exists = source => !!native.assets.sourcePath(source);
  native.assets.installPreparedCatalog = () => ({ accepted: [], rejected: [] });
  native.assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const install = native.assets.installTileSets;
  native.assets.installTileSets = (entries, capture) => {
    for (const entry of entries) if (capture) {
      entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
      entry.snapshotIdentities = entry.descriptor.sources.map(() => 'snapshot-id');
    }
    return install(entries);
  };
  native.assets.installTileSetCatalog = entries => {
    for (const entry of entries) for (const source of entry.descriptor.sources) {
      if (drift && source.source === 'img/tilesets/C.png') {
        const current = native.assets.sourceIdentity(source.source);
        assert.notEqual(source.sourceIdentity, current, 'native first-use checksum must remain enabled');
      } else assert.equal(source.sourceIdentity, native.assets.sourceIdentity(source.source));
    }
    return install(entries);
  };
  const publish = (name, script = '// plugin') => {
    const layer = new GameFileLayer(f.cacheRoot, 'fixture');
    try {
      layer.write('js/plugins/' + name + '.js', script);
      layer.write('js/plugins.js', 'var $plugins=' + JSON.stringify([{ name, status: true, parameters: {} }]) + ';');
      layer.write(tile, backing);
      const result = layer.finish(); mounted = result.root;
      return { ...f, images: false, maps: true, fastStartup: true, allowPartial: true,
        sourceRoots: [mounted], preparationIdentity: result.preparationIdentity,
        preparationAliases: { ['js/plugins/' + name + '.js']: '@assistant/0' } };
    } finally { layer.dispose(); }
  };
  const first = await prepareGameAssets(publish('random-one')); first.releaseCacheLease();
  assert.equal(first.catalogSaved, true);
  const jobs = f.jobs;
  const options = publish('random-two');
  t.mock.method(fs, 'statfsSync', () => ({ type: 0x65735546 }));
  const reads = t.mock.method(fs, 'openSync');
  const identities = t.mock.method(native.assets, 'sourceIdentity');
  drift = true;
  const warm = await loadCatalog(options);
  drift = false;
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === path.join(mounted, tile)).length, 1);
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === sharedTile).length, 0);
  assert.ok(warm);
  assert.equal(warm.maps.entries.length, 2);
  assert.equal(identities.mock.calls.filter(call => call.arguments[0] === 'img/tilesets/C.png').length,
    3, 'one source identity capture during catalog rebinding plus two fixture installation checks');
  assert.equal(warm.needsPreparation, false);
  assert.equal(f.jobs, jobs);
  reads.mock.resetCalls();
  const repeated = await loadCatalog(options);
  assert.equal(repeated?.needsPreparation, false);
  assert.ok(!reads.mock.calls.some(call => call.arguments[0] === path.join(mounted, tile)));
  repeated.releaseCacheLease();
  const changedOptions = publish('random-three', '// changed plugin');
  const changed = await loadCatalog(changedOptions);
  assert.equal(changed.needsMaps, true);
  assert.equal(changed.needsPort, false);
  const repaired = await prepareGameAssets({ ...changedOptions, reuse: changed });
  assert.equal(repaired.catalogSaved, true);
  assert.equal(repaired.images.catalogHit, true, 'map invalidation preserves image preparation');
  assert.equal(repaired.maps.compilationHits, 2, 'plugin invalidation preserves compiled map demand');
  assert.equal(f.jobs, jobs, 'plugin changes with unchanged demand reuse encoded tiles');
  const after = await loadCatalog(changedOptions);
  assert.equal(after.needsPreparation, false);
  after.releaseCacheLease();
});

test('maps with identical visuals install and repair one shared tile set', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, note: 'different story' }));
  const batches = [];
  f.native.assets.installTileSets = entries => {
    const ids = entries.map(entry => entry.identity);
    batches.push(ids);
    return batches.length === 1
      ? { accepted: [], rejected: ids.map(id => ({ id, reason: 'fixture rejection' })) }
      : { accepted: ids, rejected: [] };
  };
  const maps = await prepareMaps(f);
  const id = maps.index[1].identity;
  assert.equal(maps.index[2].identity, id);
  assert.deepEqual(batches, [[id], [id]]);
  assert.equal(maps.entries.length, 1);
  assert.equal(maps.installed, 2);
  assert.equal(f.jobs, 2);
});

for (const incremental of [false, true]) test(incremental
  ? 'incremental tile repair preserves the changed map when a retained map is rejected'
  : 'native tile repair appends only rejected maps and retains a usable partial catalog', async t => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const f = fixture(t), assets = f.native.assets;
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, events: [null] }));
  assets.installPreparedCatalog = assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const installed = new Set(), batches = [];
  let rejected;
  assets.installTileSetCatalog = assets.installTileSets = (entries, capture, detailed, append) => {
    if (!append) installed.clear();
    batches.push(entries.map(entry => entry.identity));
    if (!incremental) rejected ||= entries.at(-1)?.identity;
    const accepted = entries.filter(entry => entry.identity !== rejected);
    for (const entry of accepted) {
      if (capture) {
        entry.pageIdentities = ['page'];
        entry.snapshotIdentities = ['snapshot'];
      }
      installed.add(entry.identity);
    }
    return { accepted: accepted.map(entry => entry.identity),
      rejected: entries.filter(entry => entry.identity === rejected).map(entry => ({ id: entry.identity, reason: 'fixture rejection' })) };
  };
  const options = { ...f, images: false, maps: true, fastStartup: true };
  let reuse;
  if (incremental) {
    const cold = await prepareGameAssets(options);
    cold.releaseCacheLease();
    rejected = cold.maps.index[2].identity;
    fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), JSON.stringify({ ...f.map, data: [2, ...f.map.data.slice(1)] }));
    reuse = await loadCatalog({ ...options, allowPartial: true });
    assert.deepEqual([...reuse.mapChanges], ['Map001.json']);
    batches.length = 0;
  }
  const result = await prepareGameAssets({ ...options, reuse });
  assert.deepEqual(batches.map(batch => batch.length), incremental ? [1, 1, 1] : [2, 1]);
  assert.deepEqual(batches.at(-1), [rejected]);
  assert.equal(f.jobs, incremental ? 4 : 3);
  assert.equal(result.maps.installed, 1);
  assert.deepEqual(Object.keys(result.maps.index), ['1']);
  assert.deepEqual([...installed], [result.maps.index[1].identity]);
  assert.equal(result.catalogSaved, true);
  result.releaseCacheLease();
  const originalStat = fs.statSync;
  const drift = (file, options) => {
    const stat = originalStat(file, options);
    if (options?.bigint && file.startsWith(f.gameRoot)) ++stat.ino;
    return stat;
  };
  t.mock.method(fs, 'statSync', drift);
  t.mock.method(fs.promises, 'stat', async (file, options) => drift(file, options));
  t.mock.method(fs, 'statfsSync', () => ({ type: 0x65735546 }));
  const reads = t.mock.method(fs, 'openSync');
  const warm = await loadCatalog({ ...options, allowPartial: true });
  assert.equal(warm.needsPreparation, true);
  assert.deepEqual([...warm.mapChanges], ['Map002.json']);
  assert.deepEqual(warm.maps.index, result.maps.index);
  assert.deepEqual(warm.maps.entries.map(entry => entry.identity), [result.maps.index[1].identity]);
  assert.ok(!reads.mock.calls.some(call => call.arguments[0] === path.join(f.gameRoot, 'data/Map001.json')),
    'FUSE inode changes do not rehash retained map dependencies');
  rejected = 'none';
  const recovered = await prepareGameAssets({ ...options, reuse: warm });
  recovered.releaseCacheLease();
  assert.equal(recovered.maps.installed, 2);
  assert.equal(recovered.maps.retained, 1);
  assert.equal(recovered.maps.generated, 1);
  const hit = await loadCatalog(options);
  assert.equal(hit.needsPreparation, false);
  hit.releaseCacheLease();
  fs.appendFileSync(path.join(f.gameRoot, 'data/Map002.json'), ' ');
  assert.equal(await loadCatalog(options), null);
});

test('encrypted tile snapshots persist validated receipts and recover from corruption', async t => {
  const f = fixture(t);
  const key = Buffer.alloc(16, 63);
  const system = path.join(f.gameRoot, 'data/System.json');
  const settings = { hasEncryptedImages: true, encryptionKey: key.toString('hex') };
  fs.writeFileSync(system, JSON.stringify(settings));
  for (const name of ['B', 'C']) {
    const file = path.join(f.gameRoot, 'img/tilesets', name + '.png');
    const bytes = fs.readFileSync(file);
    for (let i = 0; i < 16; ++i) bytes[i] ^= key[i];
    fs.writeFileSync(file.replace('.png', '.rpgmvp'),
      Buffer.concat([Buffer.from('5250474d560000000003010000000000', 'hex'), bytes]));
    fs.unlinkSync(file);
  }
  const cold = await prepareMaps(f);
  assert.equal(cold.installed, 1);
  assert.equal(cold.snapshotDecryptions, 1);
  const source = cold.entries[0].descriptor.sources[0];
  assert.notEqual(source.backingHash, source.sourceHash);
  assert.equal(readIndex(f).snapshots[0], source.sourceHash);
  const warm = await prepareMaps(f);
  assert.equal(warm.snapshotReceiptHits, 1);
  assert.equal(warm.snapshotDecryptions, 0);
  assert.deepEqual(warm.index, cold.index);

  fs.appendFileSync(source.snapshot, 'damaged');
  const repaired = await prepareMaps(f);
  assert.equal(repaired.snapshotDecryptions, 1);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(source.snapshot)).digest('hex'), source.sourceHash);
  assert.equal((await prepareMaps({ ...f, verifyHashes: true })).snapshotDecryptions, 1);

  fs.writeFileSync(system, JSON.stringify({ ...settings, gameTitle: 'Changed settings' }));
  const renamed = await prepareMaps(f);
  assert.equal(renamed.compilationHits, 1);
  assert.equal(renamed.snapshotDecryptions, 0);
  assert.equal(renamed.snapshotReceiptHits, 1);
  fs.writeFileSync(system, JSON.stringify({ ...settings, encryptionKey: 'ee'.repeat(16) }));
  const changedKey = await prepareMaps(f);
  assert.equal(changedKey.snapshotReceiptHits, 0);
  assert.equal(changedKey.installed, 0);
});
