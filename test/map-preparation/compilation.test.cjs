'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { compileRpgMap, compileTiledMap, engineTilemap } = require('../../runner/preparation/map-demand.cjs');
const { prepareMaps } = require('../../runner/preparation/index.cjs');
const { engineContract } = require('../../runner/preparation/maps.cjs');
const { fixture, core, readIndex, writeIndex, cachePath } = require('../helpers/map-preparation.cjs');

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

test('map cache shares snapshots and regenerates damaged tile pages', async () => {
  const f = fixture();
  const cold = await prepareMaps(f);
  assert.equal(cold.selected, 1);
  assert.equal(cold.installed, 1);
  assert.equal(cold.nativePacks, 1);
  assert.equal(cold.indexedCopies, 0);
  assert.equal(fs.readdirSync(path.join(cachePath(f), 'maps/sources')).length, 1);
  const entry = f.installed[0];
  assert.equal(entry.descriptor.sources[1].regions.length, 0, 'unused sheet is a sparse logical view');
  fs.appendFileSync(path.join(entry.directory, 'tiles-0.png'), 'corruption');
  assert.equal((await prepareMaps(f)).generated, 1);
  assert.equal(f.jobs, 2);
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
  assert.equal(warm.hits, 1);
  assert.equal(f.jobs, 1);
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
  assert.equal(changed.generated, 1);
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

test('nonvisual edits reuse tile pages and refresh map input hashes', async t => {
  const f = fixture(t), first = await prepareMaps(f);
  const name = 'Map001.json';
  fs.writeFileSync(path.join(f.gameRoot, 'data', name), JSON.stringify({ ...f.map, note: 'updated story text' }));
  const edited = await prepareMaps(f);
  assert.deepEqual(edited.index, first.index);
  assert.equal(edited.generated, 0);
  assert.notEqual(edited.mapInputs[name].dependencies[0].hash, first.mapInputs[name].dependencies[0].hash);
  assert.equal((await prepareMaps(f)).compilationHits, 1);
  assert.equal(f.jobs, 1);
});

test('tileset changes recompile only the affected map and preserve unrelated refusals', async t => {
  const f = fixture(t), file = path.join(f.gameRoot, 'data/Tilesets.json');
  const sheets = JSON.parse(fs.readFileSync(file));
  sheets.push(structuredClone(sheets[1]));
  fs.writeFileSync(file, JSON.stringify(sheets));
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, tilesetId: 2 }));
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map003.json'), JSON.stringify({ ...f.map, data: [] }));
  const first = await prepareMaps(f);
  const reads = t.mock.method(f.native.fs, 'readBytes');
  sheets[1].name = 'renamed';
  sheets[2].flags[1] = 16;
  fs.writeFileSync(file, JSON.stringify(sheets));
  const edited = await prepareMaps(f);
  assert.equal(edited.installed, 2);
  assert.equal(edited.negativeHits, 1);
  assert.equal(edited.timings.compilation.calls, 1);
  assert.deepEqual(edited.index[1], first.index[1]);
  assert.notEqual(edited.index[2].contractHash, first.index[2].contractHash);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]).filter(name => /^data\/Map/.test(name)), ['data/Map002.json']);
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

  reads.mock.resetCalls();
  fs.appendFileSync(path.join(f.gameRoot, companion), ' ');
  fs.appendFileSync(path.join(f.gameRoot, 'data/Tilesets.json'), ' ');
  const changed = await prepareMaps(f);
  assert.equal(changed.compilationHits, 1);
  assert.equal(changed.installed, 1);
  assert.equal(changed.generated, 0);
  assert.deepEqual(changed.index, first.index);
  assert.notEqual(changed.mapInputs['Map001.json'].dependencies[0].hash, first.mapInputs['Map001.json'].dependencies[0].hash);
  assert.ok(!reads.mock.calls.some(call => [companion, tiled].includes(call.arguments[0])));
});
