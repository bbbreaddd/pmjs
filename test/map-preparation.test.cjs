'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { preparationLocks } = require('./helpers/preparation-lock.cjs');
const { png } = require('./helpers/png.cjs');
const { compileRpgMap, compileTiledMap, engineTilemap } = require('../runner/preparation/map-demand.cjs');
const { prepareMaps } = require('../runner/preparation/index.cjs');
const { validTileDescriptor, engineContract } = require('../runner/preparation/maps.cjs');
const { prepareGameAssets } = require('../runner/preparation/index.cjs');
const { parse } = require('../runner/cli.cjs');
const { validate } = require('../runner/config.cjs');
const { fixture, core } = require('./helpers/map-preparation.cjs');
function cachePath(f) { return path.join(f.cacheRoot, 'preparation-v1', crypto.createHash('sha256').update(JSON.stringify(path.resolve(f.gameRoot))).digest('hex').slice(0,16)); }
function readIndex(f) { return JSON.parse(fs.readFileSync(path.join(cachePath(f),'preparation-state.json'))).data.indices.maps; }
function writeIndex(f, value) {
  const file = path.join(cachePath(f),'preparation-state.json'), state = JSON.parse(fs.readFileSync(file));
  state.data.indices.maps = value;
  state.checksum = crypto.createHash('sha256').update(JSON.stringify(state.data)).digest('hex');
  fs.writeFileSync(file, JSON.stringify(state));
}

test('unexpected tile installer responses fail preparation instead of inferring accepted entries', async () => {
  const f = fixture();
  f.native.assets.installTileSets = () => undefined;
  const result = await prepareMaps(f);
  assert.match(result.error, /invalid tile sets installation report/);
  assert.equal(result.installed, 0);
});
test('map preparation retains truthy plugin status semantics without executing the manifest', async () => {
  const manifest = Buffer.from(`var $plugins = [
    {"name":"Truthy","status":1,"parameters":{"mode":"kept"}},
    {"name":"Placeholder","status":0,"parameters":{}},
    {"name":"Boolean","status":true,"parameters":{}}
  ]; throw new Error("must not execute");`);
  const dependency = logical => ({ logical, hash: logical });
  const game = {
    exists: logical => logical === 'js/plugins.js',
    read(logical) {
      if (logical === 'js/rpg_core.js') return { bytes: Buffer.from(core), dependency: dependency(logical) };
      if (logical === 'js/plugins.js') return { bytes: manifest, dependency: dependency(logical) };
      throw new Error('unexpected read: ' + logical);
    },
    async dependency(logical) { return dependency(logical); }
  };
  const result = await engineContract(game, false);
  assert.deepEqual(result.pluginDependencies.map(input => input.logical),
    ['js/plugins.js', 'js/plugins/Truthy.js', 'js/plugins/Boolean.js']);
  assert.deepEqual(result.compilerDependencies.map(input => input.logical), ['js/rpg_core.js']);
});

test('full visual planes, every tile-event page, table halves and all animation phases are demanded',()=>{
  const Tilemap=engineTilemap(core,false),names=['A1','A2','','','','B'];
  const map={width:1,height:1,tilesetId:1,data:[1,2048,0,0,0,0],events:[null,{pages:[{image:{tileId:2816}},{image:{tileId:2}}]}]};
  const result=compileRpgMap({map,tileset:{tilesetNames:names,flags:[]},Tilemap,mz:false});
  assert.equal(result.sources.find(s=>s.source.includes('A1')).rectangles.length,12);
  assert.deepEqual(result.sources.find(s=>s.source.includes('A2')).rectangles,[[0,24,24,12]]);
  assert.deepEqual(result.sources.find(s=>s.source.endsWith('B.png')).rectangles,[[0,0,48,48]]);
  assert.equal(map.events[1].pages.length,2);
});
test('rectangle reuse preserves duplicate sheets, producer phases and sheet-name changes', () => {
  const tileset = { tilesetNames: ['A', 'A'], flags: [] }, phases = [];
  const Tilemap = function() {};
  Tilemap.isAutotile = Tilemap.isTileA2 = () => false;
  Tilemap.prototype._drawNormalTile = function(target) {
    phases.push(this.animationFrame);
    target.bltImage(this.bitmaps[0], 0, 0, 48, 48);
    target.bltImage(this.bitmaps[1], 0, 0, 48, 48);
    tileset.tilesetNames[1] = this.animationFrame % 2 ? 'A' : 'B';
    target.bltImage(this.bitmaps[1], 48, 0, 48, 48);
  };
  const map = { width: 1, height: 1, tilesetId: 1, data: [1, 0, 0, 0, 0, 0], events: [] };
  const result = compileRpgMap({ map, tileset, Tilemap, mz: false });
  assert.deepEqual(phases, Array.from({ length: 12 }, (_, index) => index));
  assert.deepEqual(result.sources, [
    { source: 'img/tilesets/A.png', rectangles: [[0, 0, 48, 48], [48, 0, 48, 48]] },
    { source: 'img/tilesets/B.png', rectangles: [[48, 0, 48, 48], [0, 0, 48, 48]] }
  ]);
  assert.deepEqual(result.geometryDensity, [3]);
  Tilemap.prototype._drawNormalTile = function(target) {
    tileset.tilesetNames[0] = '';
    target.bltImage(this.bitmaps[0], 0, 0, 48, 48);
  };
  assert.throws(() => compileRpgMap({ map, tileset, Tilemap, mz: false }), /missing configured sheet/);
  tileset.tilesetNames[0] = 'A';
  Tilemap.prototype._drawNormalTile = target => target.bltImage({ index: 0 }, 0.5, 0, 48, 48);
  assert.throws(() => compileRpgMap({ map, tileset, Tilemap, mz: false }), /noninteger tile rectangle/);
});
test('Tiled recursively covers chunks, flipped GIDs, objects, spacing and arbitrary animation durations without editing them',()=>{
  const map={tilewidth:32,tileheight:32,tilesets:[{firstgid:1,image:'B.png',columns:4,tilewidth:32,tileheight:32,spacing:2,margin:1,
    tiles:[{id:0,animation:[{tileid:2,duration:137},{tileid:3,duration:29}]}]}],layers:[{layers:[{chunks:[{data:[0x80000001]}]}]},{objects:[{gid:2,width:32,height:32}]}]};
  const original=JSON.stringify(map),result=compileTiledMap(map);
  assert.deepEqual(result.sources[0].rectangles,[[1,1,32,32],[35,1,32,32],[69,1,32,32],[103,1,32,32]]);
  assert.equal(JSON.stringify(map),original);
  map.layers[1].objects[0].width=64;
  assert.equal(compileTiledMap(map).sources.length,0,'unreviewed object geometry preserves its entire source');
});
test('cache shares encoded snapshots, reuses positive entries, validates corruption and stale map inputs',async t=>{
  const f=fixture(t),a=await prepareMaps(f);
  assert.equal(a.selected,1);assert.equal(a.installed,1);assert.equal(f.jobs,1);
  assert.equal(a.nativePacks,1);
  assert.equal(a.indexedCopies,0);
  assert.equal(fs.readdirSync(path.join(cachePath(f),'maps/sources')).length,1);
  assert.equal(f.installed[0].descriptor.sources[1].regions.length,0,'unused sheet is a sparse logical view');
  assert.equal((await prepareMaps(f)).hits,1);assert.equal(f.jobs,1);
  const entry=f.installed[0];fs.appendFileSync(path.join(entry.directory,'tiles-0.png'),'corruption');
  assert.equal((await prepareMaps(f)).generated,1);assert.equal(f.jobs,2);
  f.map.data[1]=2;fs.writeFileSync(path.join(f.gameRoot,'data/Map001.json'),JSON.stringify(f.map));
  assert.equal((await prepareMaps(f)).generated,1);assert.equal(f.jobs,3);
});

test('enabled plugin dependencies are stream-hashed without loading plugin source into JavaScript', async t => {
  const f = fixture(t), pluginSource = path.join(f.gameRoot, 'js/plugins/LargePlugin.js');
  fs.mkdirSync(path.dirname(pluginSource), { recursive: true });
  fs.writeFileSync(pluginSource, 'window.pluginValue = 1;');
  fs.writeFileSync(path.join(f.gameRoot, 'js/plugins.js'),
    'var $plugins = [{"name":"LargePlugin","status":true,"parameters":{}}];');
  const reads = [], readBytes = f.native.fs.readBytes;
  f.native.fs.readBytes = logical => { reads.push(logical); return readBytes(logical); };
  const first = await prepareMaps(f);
  assert.equal(first.generated, 1);
  assert.ok(!reads.includes('js/plugins/LargePlugin.js'));
  fs.writeFileSync(pluginSource, 'window.pluginValue = 2;');
  reads.length = 0;
  const second = await prepareMaps(f);
  assert.equal(second.compilationHits, 1, 'plugin content is independent of compiled map demand');
  assert.equal(second.generated, 0, 'identical demand reuses encoded tile artifacts');
  assert.ok(!reads.includes('js/plugins/LargePlugin.js'));
  assert.ok(!reads.includes('data/Map001.json'), 'a plugin edit does not reread an unchanged map');
});

test('prepared game-file resolution takes precedence over declared map aliases', async t => {
  const f = fixture(t);
  f.virtualFiles = { overrides: { data: { '.json': '.pack' } } };
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.pack'), 'invalid base map');
  f.native.runtime = { gameFiles: { resolve: logical => f.native.fs.exists(logical) ? logical : null } };
  assert.equal((await prepareMaps(f)).selected, 1);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.pack'), 'changed unused alias');
  assert.equal((await prepareMaps(f)).hits, 1);
});

test('map and plugin overrides are selected and their actual files invalidate preparation', async t => {
  const f = fixture(t);
  f.virtualFiles = { overrides: { data: { '.json': '.pack' }, 'js/plugins': { '.js': '.mod' } } };
  fs.mkdirSync(path.join(f.gameRoot, 'js/plugins'));
  const plugin = path.join(f.gameRoot, 'js/plugins/Example.mod');
  fs.writeFileSync(plugin, 'window.example = 1;');
  fs.writeFileSync(path.join(f.gameRoot, 'js/plugins.js'),
    'var $plugins = [{"name":"Example","status":true,"parameters":{}}];');
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.pack'), JSON.stringify(f.map));
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), 'invalid base map');
  assert.equal((await prepareMaps(f)).selected, 1);
  fs.writeFileSync(plugin, 'window.example = 2;');
  const pluginChanged = await prepareMaps(f);
  assert.equal(pluginChanged.compilationHits, 1, 'overridden plugins do not change compiled map demand');
  assert.equal(pluginChanged.generated, 0, 'unchanged demand reuses generated tile outputs');
  fs.unlinkSync(plugin);
  assert.match((await prepareMaps(f)).error, /missing game input js\/plugins\/Example.js/);
});

test('shared engine changes during warm map reuse reject installation at the final dependency check', async t => {
  const f = fixture(t);
  await prepareMaps(f);
  const engine = path.join(f.gameRoot, 'js/rpg_core.js');
  let changed = false;
  const warm = await prepareMaps({ ...f, onProgress(progress) {
    if (!changed && progress.phase === 'map-validate' && progress.completed > 0) {
      fs.appendFileSync(engine, '\nchanged during map preparation');
      changed = true;
    }
  } });
  assert.equal(changed, true);
  assert.match(warm.error, /map dependency changed during preparation/);
  assert.equal(warm.installed, 0);
});

test('ordinary map preparation reuses shared dependency checks; full verification repeats them', async t => {
  const f = fixture(t), sourceIdentity = f.native.assets.sourceIdentity;
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, data: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }));
  let checks = 0;
  f.native.assets.sourceIdentity = function(source) {
    if (source === 'img/tilesets/B.png') ++checks;
    return sourceIdentity(source);
  };
  const ordinary = await prepareMaps(f), ordinaryChecks = checks;
  checks = 0;
  const verified = await prepareMaps({ ...f, cacheRoot: path.join(cachePath(f), 'verified'), verifyHashes: true });
  assert.deepEqual(verified.index, ordinary.index);
  assert.equal(verified.installed, 2);
  assert.ok(checks > ordinaryChecks);
});
test('warm compilation preserves descriptors and map contracts; changed and damaged inputs rebuild demand',async t=>{
  const f=fixture(t),cold=await prepareMaps(f);
  const compiledDemand = Object.values(readIndex(f).compilations)[0];
  assert.ok(Number.isFinite(compiledDemand.geometryBytes));
  assert.equal(Object.hasOwn(compiledDemand, 'geometryDensity'), false);
  assert.equal(Object.hasOwn(compiledDemand, 'geometryWidth'), false);
  const descriptor=structuredClone(f.installed[0].descriptor);
  const read = f.native.fs.readBytes;
  f.native.fs.readBytes = logical => {
    if (logical === 'data/Map001.json') throw new Error('unchanged map must reuse its verified visual contract');
    return read(logical);
  };
  const warm=await prepareMaps(f);
  assert.equal(warm.compilationHits,1);
  assert.deepEqual(warm.index,cold.index);
  assert.deepEqual(f.installed[0].descriptor,descriptor);
  assert.equal(warm.validation.hashedFiles,0);
  const verified=await prepareMaps({...f,verifyHashes:true});
  assert.ok(verified.validation.hashedFiles>0);
  assert.deepEqual(verified.index,cold.index);
  f.native.fs.readBytes = read;
  const damagedInputs = readIndex(f);
  Object.values(damagedInputs.mapInputs)[0].dependencies[0].hash='0'.repeat(64);
  writeIndex(f, damagedInputs);
  assert.deepEqual((await prepareMaps(f)).index,cold.index,'damaged input records reconstruct the full visual contract');
  const index = readIndex(f);
  Object.values(index.compilations)[0].sources[0].rectangles=[];
  writeIndex(f, index);
  const repaired=await prepareMaps(f);
  assert.equal(repaired.compilationHits,0);
  assert.deepEqual(repaired.index,cold.index);
  assert.deepEqual(f.installed[0].descriptor,descriptor);
  assert.equal((await prepareMaps(f)).compilationHits,1,'repaired compilation records remain reusable');
  f.map.data[1]=2;
  fs.writeFileSync(path.join(f.gameRoot,'data/Map001.json'),JSON.stringify(f.map));
  const changed=await prepareMaps(f);
  assert.equal(changed.compilationHits,0);
  assert.notDeepEqual(changed.index,cold.index);
  assert.equal((await prepareMaps(f)).compilationHits,1);
  fs.appendFileSync(path.join(f.gameRoot,'js/rpg_core.js'),'\n');
  assert.equal((await prepareMaps(f)).compilationHits,0);
  const beforeFlags=(await prepareMaps(f)).index;
  const sheets=JSON.parse(fs.readFileSync(path.join(f.gameRoot,'data/Tilesets.json')));
  sheets[1].flags[1]=16;
  fs.writeFileSync(path.join(f.gameRoot,'data/Tilesets.json'),JSON.stringify(sheets));
  const changedFlags=await prepareMaps(f);
  assert.equal(changedFlags.compilationHits,0);assert.notDeepEqual(changedFlags.index,beforeFlags);
});

test('warm map output keys are reused only while tile source hashes match', async t => {
  const f = fixture(t), cold = await prepareMaps(f);
  const before = readIndex(f).mapInputs['Map001.json'].entryKey;
  const source = path.join(f.gameRoot, 'img/tilesets/B.png');
  fs.appendFileSync(source, 'changed');
  const warmDemand = await prepareMaps(f);
  assert.equal(warmDemand.compilationHits, 1);
  assert.equal(warmDemand.generated, 1);
  assert.notEqual(readIndex(f).mapInputs['Map001.json'].entryKey, before);
  assert.notEqual(warmDemand.index[1].identity, cold.index[1].identity);
});

test('large Tiled maps keep bounded cached contracts across reuse, changes and legacy migration', async t => {
  const f = { ...fixture(t), width: 64, height: 64 };
  fs.mkdirSync(path.join(f.gameRoot, 'maps'));
  const map = { width: 256, height: 256, tilewidth: 48, tileheight: 48,
    tilesets: [{ firstgid: 1, image: 'B.png', columns: 10, tilewidth: 48, tileheight: 48 }],
    layers: [{ data: Array(256 * 256).fill(1) }] };
  const source = path.join(f.gameRoot, 'maps/Map1.json');
  fs.writeFileSync(source, JSON.stringify(map));
  const cold = await prepareMaps(f);
  assert.equal(cold.installed, 1);
  assert.equal(cold.index[1].contractHash, crypto.createHash('sha256').update(JSON.stringify(map)).digest('hex'));
  const cached = readIndex(f);
  assert.ok(JSON.stringify(cached).length < 16 * 1024, 'cached metadata must not retain tile layers');
  const read = f.native.fs.readBytes;
  f.native.fs.readBytes = logical => {
    assert.notEqual(logical, 'maps/Map1.json', 'warm preparation must reuse verified demand');
    return read(logical);
  };
  const warm = await prepareMaps(f);
  assert.equal(warm.compilationHits, 1);
  assert.deepEqual(warm.index, cold.index);
  f.native.fs.readBytes = read;
  cached.compiler = 'map-demand-v5';
  cached.mapInputs['Map001.json'].contract = map;
  writeIndex(f, cached);
  const migrated = await prepareMaps(f);
  assert.equal(migrated.compilationHits, 0);
  assert.deepEqual(migrated.index, cold.index);
  assert.ok(JSON.stringify(readIndex(f)).length < 16 * 1024);
  map.layers[0].data[0] = 2;
  fs.writeFileSync(source, JSON.stringify(map));
  const changed = await prepareMaps(f);
  assert.equal(changed.compilationHits, 0);
  assert.notEqual(changed.index[1].contractHash, cold.index[1].contractHash);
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

test('portable map calculations validate encrypted inputs without decoding unchanged maps', async t => {
  const f = fixture(t), key = 'a'.repeat(32), decoded = [];
  const { createGameFiles } = require('../patches/omori/game-files.cjs');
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
  const state=JSON.parse(fs.readFileSync(path.join(cachePath(f),'preparation-state.json')));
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
test('Tiled definitions sharing a sheet union demand and an unsupported use preserves the whole sheet',()=>{
  const map={tilewidth:32,tileheight:32,tilesets:[{firstgid:1,image:'shared.png',columns:4,tilewidth:32,tileheight:32},
    {firstgid:10,image:'shared.png',columns:8,tilewidth:32,tileheight:32}],layers:[{data:[2,13]}]};
  assert.deepEqual(compileTiledMap(map).sources[0].rectangles,[[32,0,32,32],[96,0,32,32]]);
  map.layers.push({objects:[{gid:13,width:64,height:32}]});
  assert.equal(compileTiledMap(map).sources.length,0);
});
test('map inputs use the game VFS for case folding, external definitions and dependency identities',async t=>{
  const f=fixture(t),ordinary=await prepareMaps({...f,width:48,height:48});
  fs.mkdirSync(path.join(f.gameRoot,'maps'));
  fs.writeFileSync(path.join(f.gameRoot,'maps/map1.json'),JSON.stringify({tilewidth:48,tileheight:48,
    tilesets:[{firstgid:1,source:'External.JSON'}],layers:[{data:[1]}]}));
  fs.writeFileSync(path.join(f.gameRoot,'maps/external.json'),JSON.stringify({image:'B.png',columns:10,tilewidth:48,tileheight:48}));
  const result=await prepareMaps({...f,width:48,height:48});
  assert.equal(result.maps[0].renderer,'tiled');assert.equal(result.selected,1);
  assert.equal(result.compilationHits,0,'a new override replaces the cached ordinary map');
  assert.equal(result.index[1].renderer,'tiled');
  const warm=await prepareMaps({...f,width:48,height:48});
  assert.equal(warm.compilationHits,1);assert.deepEqual(warm.index,result.index);
  fs.writeFileSync(path.join(f.gameRoot,'maps/external.json'),JSON.stringify({image:'B.png',columns:10,tilewidth:48,tileheight:48,margin:1}));
  const changed=await prepareMaps({...f,width:48,height:48});
  assert.equal(changed.compilationHits,0);assert.notDeepEqual(changed.index,result.index);
  fs.unlinkSync(path.join(f.gameRoot,'maps/map1.json'));
  const restored=await prepareMaps({...f,width:48,height:48});
  assert.equal(restored.maps[0].renderer,'mv');
  assert.equal(restored.compilationHits,0);assert.deepEqual(restored.index,ordinary.index);
});
test('shared Tiled definitions reuse one body read per phase and strict verification rereads each map', async t => {
  const f = fixture(t);
  f.width = 48; f.height = 48;
  fs.mkdirSync(path.join(f.gameRoot, 'maps'));
  const tiled = { width: 2, height: 1, tilewidth: 48, tileheight: 48,
    tilesets: [{ firstgid: 1, source: 'external.json' }],
    layers: [{ type: 'tilelayer', width: 2, height: 1, data: [1, 0] }] };
  fs.copyFileSync(path.join(f.gameRoot, 'data/Map001.json'), path.join(f.gameRoot, 'data/Map002.json'));
  for (const id of [1, 2]) fs.writeFileSync(path.join(f.gameRoot, `maps/Map${id}.json`), JSON.stringify(tiled));
  const external = path.join(f.gameRoot, 'maps/external.json');
  const definition = { image: 'B.png', columns: 10, tilewidth: 48, tileheight: 48 };
  fs.writeFileSync(external, JSON.stringify(definition));
  const read = f.native.fs.readBytes;
  let reads = 0, mutate = false;
  f.native.fs.readBytes = source => {
    if (source.toLowerCase() === 'maps/external.json') reads++;
    if (mutate && source.toLowerCase() === 'maps/map2.json') {
      fs.writeFileSync(external, JSON.stringify({ ...definition, image: 'C.png' }));
      mutate = false;
    }
    return read(source);
  };
  const first = await prepareMaps(f);
  assert.equal(first.selected, 2);
  assert.equal(reads, 1);
  reads = 0;
  const strict = await prepareMaps({ ...f, cacheRoot: path.join(f.cacheRoot, 'strict'), verifyHashes: true });
  assert.equal(strict.selected, 2);
  assert.equal(reads, 2);
  reads = 0;
  mutate = true;
  const changed = await prepareMaps({ ...f, cacheRoot: path.join(f.cacheRoot, 'changed') });
  assert.equal(changed.selected, 2);
  assert.equal(reads, 2);
  assert.equal(f.installed.find(entry => entry.identity === changed.index[2].identity).descriptor.sources[0].source, 'img/tilesets/C.png');
});

test('cached Tiled definition aliases resolve once even when overrides form a chain', async t => {
  const f = fixture(t);
  f.width = 48; f.height = 48;
  fs.mkdirSync(path.join(f.gameRoot, 'maps'));
  fs.writeFileSync(path.join(f.gameRoot, 'maps/Map1.json'), JSON.stringify({ width: 1, height: 1, tilewidth: 48, tileheight: 48,
    tilesets: [{ firstgid: 1, source: 'external.json' }], layers: [{ type: 'tilelayer', width: 1, height: 1, data: [1] }] }));
  fs.writeFileSync(path.join(f.gameRoot, 'maps/external.pack'), JSON.stringify({ image: 'B.png', columns: 10, tilewidth: 48, tileheight: 48 }));
  fs.writeFileSync(path.join(f.gameRoot, 'maps/external.other'), JSON.stringify({ image: 'C.png', columns: 10, tilewidth: 48, tileheight: 48 }));
  const resolved = [];
  const reads = [], read = f.native.fs.readBytes;
  f.native.fs.readBytes = source => {
    if (source.startsWith('maps/external')) reads.push(source);
    return read(source);
  };
  f.native.runtime = { gameFiles: { resolve(source) {
    if (source.startsWith('maps/external')) {
      resolved.push(source);
      return source.endsWith('.json') ? 'maps/external.pack' : 'maps/external.other';
    }
    return source;
  } } };
  const result = await prepareMaps(f);
  assert.equal(result.error, undefined);
  assert.equal(resolved[0], 'maps/external.json');
  assert.deepEqual(reads, ['maps/external.pack']);
});

test('runner map override validates values and the master switch disables maps',t=>{
  const f = fixture(t);
  const input = { addon: __filename, bootstrap: __filename, gameRoot: f.gameRoot, saveRoot: f.cacheRoot };

  assert.equal(validate(input).assetPreparation.maps,true);
  assert.equal(validate({...input,mapPreparation:'on'}).assetPreparation.maps,true);
  assert.equal(validate({...input,mapPreparation:'off'}).assetPreparation.maps,false);
  assert.equal(parse(['--map-preparation','off']).mapPreparation,'off');
  assert.throws(()=>validate({mapPreparation:'maybe'}),/mapPreparation/);
  assert.equal(validate({...input,assetPreparation:'off',mapPreparation:'on'}).assetPreparation.maps,false);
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

test('metadata-only portable map index replays tile atlases without repacking', async t => {
  const addonPath = [process.env.PMJS_NATIVE_ADDON, path.resolve(__dirname, '../build/dev/pmjs_native.node'), path.resolve(__dirname, '../build/pmjs_native.node')]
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
  const state = JSON.parse(fs.readFileSync(path.join(cachePath(f), 'preparation-state.json')));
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
    throw Object.assign(new Error('tile rectangle cannot be packed exactly'), { code: 'PMJS_TILE_UNSUPPORTED' });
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
      compiler: cold.compilations ? require('../runner/preparation/map-demand.cjs').COMPILER_VERSION : undefined,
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
      compiler: require('../runner/preparation/map-demand.cjs').COMPILER_VERSION,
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

test('native tile replay rejects conflicting overlaps, releases tile cache, and excludes budget refusals', async t => {
  const addonPath = [process.env.PMJS_NATIVE_ADDON, path.resolve(__dirname, '../build/dev/pmjs_native.node'), path.resolve(__dirname, '../build/pmjs_native.node')]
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
    throw Object.assign(new Error('tile packing exceeds the working storage budget'), { code: 'PMJS_TILE_UNSUPPORTED' });
  };
  const budgetRefused = await prepareMaps(budgetFixture);
  assert.equal(budgetRefused.refused, 1);
  assert.deepEqual(budgetRefused.negativeDecisions, []);
});

for (const encrypted of [false, true]) test('catalog rebinds relocated tile sources (encrypted: ' + encrypted + ')', async t => {
  const { prepareGameAssets } = require('../runner/preparation/index.cjs');
  const { loadCatalog } = require('../runner/preparation/catalog.cjs');
  const { GameFileLayer } = require('../runner/preparation/game-files.cjs');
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
  const reads = t.mock.method(fs, 'createReadStream');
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

test('native tile repair appends only rejected maps and retains a usable partial catalog', async t => {
  const { loadCatalog } = require('../runner/preparation/catalog.cjs');
  const f = fixture();
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, events: [null] }));
  const assets = f.native.assets;
  assets.installPreparedCatalog = assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  let rejected, installed = [];
  const batches = [];
  assets.installTileSets = (entries, capture, detailed, append) => {
    if (!append) installed = [];
    batches.push(entries.map(entry => entry.identity));
    rejected ||= entries.at(-1)?.identity;
    const accepted = entries.filter(entry => entry.identity !== rejected);
    for (const entry of accepted) {
      entry.pageIdentities = ['page'];
      entry.snapshotIdentities = ['snapshot'];
    }
    installed.push(...accepted.map(entry => entry.identity));
    return { accepted: accepted.map(entry => entry.identity),
      rejected: entries.filter(entry => entry.identity === rejected).map(entry => ({ id: entry.identity, reason: 'fixture rejection' })) };
  };
  assets.installTileSetCatalog = entries => {
    assert.deepEqual(entries.map(entry => entry.identity), installed);
    return { accepted: installed, rejected: [] };
  };
  const options = { ...f, images: false, maps: true, fastStartup: true };
  const result = await prepareGameAssets(options);
  assert.deepEqual(batches.map(batch => batch.length), [2, 1]);
  assert.deepEqual(batches[1], [rejected]);
  assert.equal(f.jobs, 3);
  assert.equal(result.maps.installed, 1);
  assert.deepEqual(Object.keys(result.maps.index), ['1']);
  assert.equal(result.catalogSaved, true);
  result.releaseCacheLease();
  const originalStat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (file, options) => {
    const stat = await originalStat(file, options);
    return options?.bigint && file.startsWith(f.gameRoot) ? { ...stat, ino: stat.ino + 1n } : stat;
  });
  t.mock.method(fs, 'statfsSync', () => ({ type: 0x65735546 }));
  const reads = t.mock.method(fs, 'createReadStream');
  const warm = await loadCatalog(options);
  assert.equal(warm.maps.entries.length, 1);
  assert.equal(reads.mock.callCount(), 0, 'FUSE inode changes do not rehash map or fallback dependencies');
  assert.equal(warm.maps.ordinaryFailures[0].source, 'Map002.json');
  assert.equal(warm.maps.ordinaryFailures[0].kind, 'installation');
  warm.releaseCacheLease();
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
  assert.equal((await prepareMaps(f)).snapshotDecryptions, 1);
  assert.equal((await prepareMaps(f)).snapshotReceiptHits, 1);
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
  const { loadCatalog } = require('../runner/preparation/catalog.cjs');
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
  const { loadCatalog, saveCatalog } = require('../runner/preparation/catalog.cjs');
  const f = fixture(t);
  const assets = f.native.assets;
  const acceptEmpty = () => ({ accepted: [], rejected: [] });
  assets.installPreparedCatalog = assets.installDerivedCatalog = assets.installTileSetCatalog = acceptEmpty;
  const options = { ...f, images: false, maps: true, fastStartup: true };
  const session = await require('../runner/preparation/state.cjs').openPreparation(options);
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
  const { saveCatalog } = require('../runner/preparation/catalog.cjs');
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

test('Tiled compilation tracks its companion RPG Maker map without reading it into JavaScript', async t => {
  const f = { ...fixture(t), width: 64, height: 64 };
  const companion = 'data/Map001.json';
  const tiled = 'maps/Map1.json';
  fs.mkdirSync(path.join(f.gameRoot, 'maps'));
  fs.writeFileSync(path.join(f.gameRoot, tiled), JSON.stringify({
    width: 2, height: 1, tilewidth: 48, tileheight: 48, tilesets: [{ firstgid: 1, image: 'B.png', columns: 10, tilewidth: 48, tileheight: 48 }],
    layers: [{ data: [1, 0] }]
  }));
  const reads = t.mock.method(f.native.fs, 'readBytes');
  const first = await prepareMaps(f);
  assert.equal(first.installed, 1);
  assert.equal(first.index[1].renderer, 'tiled');
  assert.ok(first.mapInputs['Map001.json'].dependencies.some(input => input.logical === companion));
  assert.ok(!reads.mock.calls.some(call => call.arguments[0] === companion));

  fs.appendFileSync(path.join(f.gameRoot, companion), ' ');
  const changed = await prepareMaps(f);
  assert.equal(changed.compilationHits, 0);
  assert.equal(changed.installed, 1);
  assert.ok(!reads.mock.calls.some(call => call.arguments[0] === companion));
});
