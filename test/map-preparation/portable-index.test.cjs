'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { readDatabase } = require('../helpers/preparation-db.cjs');
const { temporaryDirectory } = require('../helpers/temp.cjs');
const { png } = require('../helpers/png.cjs');
const { prepareMaps } = require('../../runner/preparation/index.cjs');
const { fixture, readIndex, cachePath } = require('../helpers/map-preparation.cjs');

test('portable map calculations validate encrypted inputs without decoding unchanged maps', async t => {
  const f = fixture(t), key = 'a'.repeat(32), decoded = [];
  const { createGameFiles } = require('../../patches/omori/game-files.cjs');
  fs.writeFileSync(path.join(f.gameRoot, 'key.txt'), key);
  const encrypt = map => {
    const iv = Buffer.alloc(16, 9), cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
    return Buffer.concat([iv, cipher.update(JSON.stringify(map)), cipher.final()]);
  };
  fs.unlinkSync(path.join(f.gameRoot, 'data/Map001.json'));
  const source = path.join(f.gameRoot, 'data/Map001.KEL');
  fs.writeFileSync(source, encrypt(f.map));
  let reader = createGameFiles({ native: f.native,
    read: name => f.native.fs.readBytes(name), configuration: { omori: { encryptionKeyFile: 'key.txt' } } });
  f.native.runtime = { gameFiles: { ...reader,
    decode(name, bytes) { decoded.push(name); return reader.decode(name, bytes); } } };
  const cold = await prepareMaps(f);
  assert.equal(cold.selected, 1);
  assert.ok(cold.mapInputs['Map001.json'].dependencies.some(input => input.logical === 'data/Map001.KEL'));
  const portableIndex = { compiler: readIndex(f).compiler, compilations: cold.compilations,
    mapInputs: Object.fromEntries(Object.entries(cold.mapInputs).map(([name, input]) =>
      [name, { ...input, dependencies: input.dependencies.map(({ logical, hash }) => ({ logical, hash })) }])) };
  decoded.length = 0;
  const recipient = await prepareMaps({ ...f, cacheRoot: path.join(f.cacheRoot, 'recipient'), portableIndex });
  assert.equal(recipient.selected, 1);
  assert.equal(recipient.compilationHits, 1);
  assert.ok(!decoded.includes('data/Map001.KEL'));
  const legacyIndex = structuredClone(portableIndex);
  legacyIndex.mapInputs['Map001.json'].dependencies[0].logical = 'data/Map001.json';
  decoded.length = 0;
  const legacy = await prepareMaps({ ...f, cacheRoot: path.join(f.cacheRoot, 'legacy'), portableIndex: legacyIndex });
  assert.ok(decoded.includes('data/Map001.KEL'));
  assert.deepEqual(legacy.index, recipient.index);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'),
    JSON.stringify({ ...f.map, events: [{ pages: [{ image: { tileId: 2 } }] }] }));
  decoded.length = 0;
  const overlay = await prepareMaps({ ...f, cacheRoot: path.join(f.cacheRoot, 'overlay'), portableIndex });
  assert.equal(overlay.compilationHits, 0);
  assert.ok(decoded.includes('data/Map001.json'));
  assert.notEqual(overlay.index[1].identity, recipient.index[1].identity);
  fs.unlinkSync(path.join(f.gameRoot, 'data/Map001.json'));
  fs.writeFileSync(source, encrypt({ ...f.map, events: [{ pages: [{ image: { tileId: 2 } }] }] }));
  decoded.length = 0;
  const changed = await prepareMaps({ ...f, cacheRoot: path.join(f.cacheRoot, 'changed'), portableIndex });
  assert.equal(changed.selected, 1);
  assert.equal(changed.compilationHits, 0);
  assert.ok(decoded.includes('data/Map001.KEL'));
  assert.notEqual(changed.index[1].identity, recipient.index[1].identity);
  fs.writeFileSync(path.join(f.gameRoot, 'key.txt'), 'b'.repeat(32));
  reader = createGameFiles({ native: f.native,
    read: name => f.native.fs.readBytes(name), configuration: { omori: { encryptionKeyFile: 'key.txt' } } });
  const wrongKey = await prepareMaps({ ...f, cacheRoot: path.join(f.cacheRoot, 'wrong-key'), portableIndex });
  assert.equal(wrongKey.compilationHits, 0);
  assert.equal(wrongKey.selected, 0);
});

test('portable map metadata and atlas pages are checked against recipient inputs',async t=>{
  const f=fixture(t),cold=await prepareMaps(f);
  assert.equal(cold.selected,1);
  const identity=Object.values(cold.index)[0].identity;
  const entryDirectory=path.join(cachePath(f),'maps/entries',identity);
  const state=readDatabase(cachePath(f));
  const manifest=state.data.results[path.relative(cachePath(f),entryDirectory).split(path.sep).join('/')];
  const bundle=temporaryDirectory('pmjs-map-index-');
  const output=path.join(bundle,'assets/maps',identity,'tiles-0.png');
  fs.mkdirSync(path.dirname(output),{recursive:true});
  fs.copyFileSync(path.join(entryDirectory,'tiles-0.png'),output);
  const portableIndex={compiler:manifest.compiler,compilations:cold.compilations,
    mapInputs:Object.fromEntries(Object.entries(cold.mapInputs).map(([name,input])=>
      [name,{...input,dependencies:input.dependencies.map(({logical,hash})=>({logical,hash}))}])),
    entries:[{identity,descriptor:manifest.descriptor,
      outputs:[{path:path.posix.join('assets/maps',identity,'tiles-0.png'),
        hash:crypto.createHash('sha256').update(fs.readFileSync(output)).digest('hex')}]}]};
  portableIndex.entries.push({ ...portableIndex.entries[0], descriptor: null });
  const imported=await prepareMaps({...f,cacheRoot:path.join(bundle,'recipient-cache'),
    portableIndex,portableAssetRoot:bundle});
  assert.equal(imported.selected,1);
  assert.equal(imported.compilationHits,1);
  assert.equal(f.jobs,1,'valid indexed atlas avoids native repacking');
  fs.appendFileSync(output,'damaged');
  const damaged=await prepareMaps({...f,cacheRoot:path.join(bundle,'damaged-cache'),
    portableIndex,portableAssetRoot:bundle});
  assert.equal(damaged.selected,1);
  assert.equal(f.jobs,2,'corrupt page falls back to native preparation');
  for (const size of [8, 24]) {
    const invalid = Buffer.alloc(size);
    fs.writeFileSync(output, invalid);
    portableIndex.entries[0].outputs[0].hash = crypto.createHash('sha256').update(invalid).digest('hex');
    const jobs = f.jobs;
    const rejected = await prepareMaps({...f, cacheRoot:path.join(bundle, 'invalid-header-'+size),
      portableIndex, portableAssetRoot:bundle});
    assert.equal(rejected.selected, 1);
    assert.equal(f.jobs, jobs + 1, 'matching checksum cannot bypass PNG header validation');
  }
  fs.appendFileSync(path.join(f.gameRoot,'data/Map001.json'),' ');
  const stale=await prepareMaps({...f,cacheRoot:path.join(bundle,'stale-cache'),
    portableIndex,portableAssetRoot:bundle});
  assert.equal(stale.compilationHits,0,'changed map input rejects compiled metadata');
});

test('metadata-only portable map index replays tile atlases without repacking', async t => {
  const addonPath = [process.env.PMJS_NATIVE_ADDON, path.resolve(__dirname, '../../build/dev/pmjs_native.node'), path.resolve(__dirname, '../../build/pmjs_native.node')]
    .find(candidate => candidate && fs.existsSync(candidate));
  const f = fixture(t);
  if (addonPath) {
    const addon = require(addonPath);
    f.native.assets.processTiles = addon.assets.processTiles;
    f.native.assets.replayTiles = addon.assets.replayTiles;
  } else {
    f.native.assets.replayTiles = async (inputs, stage, layout) => {
      if (layout.sources[0].regions[0].atlas[0] > 2048) {
        throw Object.assign(new Error('invalid indexed tile region bounds'), { code: 'PMJS_TILE_UNSUPPORTED' });
      }
      fs.writeFileSync(path.join(stage, 'tiles-0.png'), png(50, 50, Buffer.alloc(50 * 50 * 4, 73)));
      return { ...layout, ordinaryBytes: inputs.length * 512 * 512 * 4, pageBytes: 50 * 50 * 4 };
    };
  }
  const cold = await prepareMaps(f);
  assert.equal(cold.selected, 1);
  const mapIdentity = Object.values(cold.index)[0].identity;
  const entryDirectory = path.join(cachePath(f), 'maps/entries', mapIdentity);
  const state = readDatabase(cachePath(f));
  const manifest = state.data.results[path.relative(cachePath(f), entryDirectory).split(path.sep).join('/')];
  const portableIndex = {
    compiler: manifest.compiler,
    compilations: cold.compilations,
    mapInputs: Object.fromEntries(Object.entries(cold.mapInputs).map(([name, input]) =>
      [name, { ...input, dependencies: input.dependencies.map(({ logical, hash }) => ({ logical, hash })) }])),
    entries: [{ identity: mapIdentity, descriptor: manifest.descriptor, outputs: [] }]
  };
  const replayCacheRoot = temporaryDirectory('pmjs-map-replay-');
  const replayed = await prepareMaps({
    ...f,
    cacheRoot: replayCacheRoot,
    portableIndex
  });
  assert.equal(replayed.selected, 1);
  assert.equal(replayed.indexedReplays, 1);
  assert.equal(replayed.nativePacks, 0);
  if (addonPath) {
    const replayDir = path.join(cachePath({ ...f, cacheRoot: replayCacheRoot }), 'maps/entries', mapIdentity);
    assert.deepEqual(
      fs.readFileSync(path.join(replayDir, 'tiles-0.png')),
      fs.readFileSync(path.join(entryDirectory, 'tiles-0.png'))
    );
  }

  const badDescriptor = structuredClone(manifest.descriptor);
  badDescriptor.sources[0].regions[0].atlas = [99999, 99999, 48, 48];
  const fallback = await prepareMaps({
    ...f,
    cacheRoot: temporaryDirectory('pmjs-map-replay-fallback-'),
    portableIndex: { ...portableIndex, entries: [{ identity: mapIdentity, descriptor: badDescriptor, outputs: [] }] }
  });
  assert.equal(fallback.selected, 1);
  assert.equal(fallback.indexedReplays, 0);
  assert.equal(fallback.nativePacks, 1);
});

test('portable negative map decisions skip repacking when inputs and contract match', async t => {
  const f = fixture(t);
  let packCalls = 0;
  f.native.assets.processTiles = async () => {
    packCalls++;
    throw Object.assign(new Error('message wording changed'), { code: 'PMJS_TILE_UNSUPPORTED', reasonCode: 'inexact-rectangle' });
  };
  const cold = await prepareMaps(f);
  assert.equal(cold.selected, 0);
  assert.equal(cold.refused, 1);
  assert.equal(packCalls, 1);
  assert.equal(cold.negativeDecisions.length, 1);
  assert.equal(cold.negativeDecisions[0].outcome, 'ordinary-choice');

  packCalls = 0;
  const recipient = await prepareMaps({
    ...f,
    cacheRoot: temporaryDirectory('pmjs-map-negative-recipient-'),
    portableIndex: {
      compiler: cold.compilations ? require('../../runner/preparation/map-demand.cjs').COMPILER_VERSION : undefined,
      compilations: cold.compilations,
      mapInputs: Object.fromEntries(Object.entries(cold.mapInputs).map(([name, input]) =>
        [name, { ...input, dependencies: input.dependencies.map(({ logical, hash }) => ({ logical, hash })) }])),
      entries: [],
      negativeEntries: cold.negativeDecisions
    }
  });
  assert.equal(recipient.selected, 0);
  assert.equal(recipient.refused, 1);
  assert.equal(recipient.indexedNegative, 1);
  assert.equal(packCalls, 0);
  const legacy = await prepareMaps({ ...f, cacheRoot: temporaryDirectory('pmjs-map-negative-legacy-'),
    portableIndex: { negativeEntries: [null, { ...cold.negativeDecisions[0], reasonCode: undefined }] } });
  assert.equal(legacy.indexedNegative, 0);
  assert.equal(packCalls, 1);
});

test('portable preparationOrder controls map execution order and deduplicates shared dependency checks', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({
    width: 2, height: 1, tilesetId: 1, data: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], events: []
  }));
  const cold = await prepareMaps(f);
  assert.equal(cold.selected, 2);

  const executionOrder = [];
  const originalReplay = f.native.assets.processTiles;
  const resolveCalls = new Map();
  const originalSourcePath = f.native.assets.sourcePath;
  const g = {
    ...f,
    cacheRoot: temporaryDirectory('pmjs-map-order-'),
    native: {
      ...f.native,
      assets: {
        ...f.native.assets,
        sourcePath(logical) {
          resolveCalls.set(logical, (resolveCalls.get(logical) || 0) + 1);
          return originalSourcePath(logical);
        },
        async processTiles(inputs, stage) {
          return originalReplay(inputs, stage);
        }
      }
    },
    onProgress(event) {
      if (event.phase === 'map-compile' && event.source) executionOrder.push(event.source);
    },
    portableIndex: {
      compiler: require('../../runner/preparation/map-demand.cjs').COMPILER_VERSION,
      compilations: cold.compilations,
      mapInputs: Object.fromEntries(Object.entries(cold.mapInputs).map(([name, input]) =>
        [name, { ...input, dependencies: input.dependencies.map(({ logical, hash }) => ({ logical, hash })) }])),
      entries: [],
      preparationOrder: [2, 1]
    }
  };
  const ordered = await prepareMaps(g);
  assert.equal(ordered.selected, 2);
  assert.deepEqual(executionOrder, ['Map002.json', 'Map001.json']);
  assert.deepEqual(ordered.maps.map(m => m.mapId), [1, 2]);
  assert.ok(resolveCalls.get('data/Tilesets.json') <= 4, 'shared dependency lookup count stays bounded across maps');
});
