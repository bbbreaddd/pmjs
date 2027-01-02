'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const test = require('node:test');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { offlineFilesystem } = require('../runner/preparation/offline/asset-index.cjs');
const { readAssetIndex, loadAssetIndex, assetIndexArtifacts } = require('../runner/preparation/portable-index.cjs');
const { COMPILER_VERSION } = require('../runner/preparation/map-demand.cjs');
const identity = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('offline bundle indexing records authored picture grids as portable policies', async t => {
  const root = temporaryDirectory('picture-grid-index-');
  const gameRoot = path.join(root, 'game'), output = path.join(root, 'bundle');
  for (const directory of ['game/img/pictures', 'game/data', 'lib', 'bundle'])
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  const source = 'img/pictures/Animation[2x2].png';
  const { png } = require('./helpers/png.cjs');
  const image = png(60, 40, Buffer.alloc(60 * 40 * 4, 255));
  fs.writeFileSync(path.join(gameRoot, source), image);
  const conflict = 'img/pictures/conflict[2x2].png';
  const uncertain = 'img/pictures/uncertain[2x2].png';
  for (const file of [conflict, uncertain]) fs.writeFileSync(path.join(gameRoot, file), image);
  fs.writeFileSync(path.join(gameRoot, 'data/CommonEvents.json'), JSON.stringify([{ id: 1, list: [
    { code: 231, indent: 0, parameters: [5, 'animation[2x2]'] },
    { code: 355, indent: 0, parameters: ['this.setupPictureCustomFrames(5, 60, 40, 3, 2);'] },
    { code: 231, indent: 0, parameters: [5, 'ANIMATION[2x2]'] },
    { code: 355, indent: 0, parameters: ['this.setupPictureCustomFrames(5, 60, 40, 3, 2);'] },
    { code: 231, parameters: [5, 'Conflict[2x2]'] },
    { code: 355, parameters: ['this.setupPictureCustomFrames(5, 60, 40, 3, 2);'] },
    { code: 355, parameters: ['this.setupPictureCustomFrames(5, 60, 40, 5, 2);'] },
    { code: 231, parameters: [5, 'uncertain[2x2]'] },
    { code: 355, parameters: ['this.setupPictureCustomFrames(5, width(), 40, 5, 2);'] }
  ] }]));
  const addon = path.join(root, 'lib/pmjs_native.node');
  fs.writeFileSync(addon, '');
  const { preparationLocks } = require('./helpers/preparation-lock.cjs');
  const seen = [];
  const native = { assets: { ...preparationLocks(), preparationVersion: { processor: 'fixture' },
    imageStorageVersion: 1, processImage(_file, _output, recipe) { seen.push(recipe); return null; },
    classifyImageStorage() { throw new Error('storage classification is outside this fixture'); } } };
  require.cache[addon] = { exports: native };
  t.after(() => { delete require.cache[addon]; });
  const { generateAssetIndex } = require('../runner/preparation/offline/asset-index.cjs');
  const options = { width: 816, height: 624, assetPreparation: { enabled: true, maps: false, recipes: [], pageCodec: 'png' } };
  await generateAssetIndex({ root, gameRoot, output, options });
  const recipe = { source, sourceHash: crypto.createHash('sha256').update(image).digest('hex'), grid: [3, 2] };
  const { policies } = loadAssetIndex(path.join(output, 'asset-index.json'), native, options);
  assert.deepEqual(seen, [recipe, null, null]);
  assert.deepEqual(policies[source].recipe, recipe);
  assert.equal(policies[source].inferredRecipe, true);
  const { offlineRecipeResolver } = require('../runner/preparation/offline/picture-grids.cjs');
  const resolve = await offlineRecipeResolver(gameRoot);
  assert.deepEqual(await resolve(source, recipe.sourceHash), recipe);
  for (const rejected of [conflict, uncertain]) {
    assert.equal(policies[rejected].skipFilenameHash, recipe.sourceHash);
    assert.equal(await resolve(rejected, recipe.sourceHash), undefined);
  }
});

test('generated map indexes omit local source metadata without changing cached descriptors', async t => {
  const root = temporaryDirectory('portable-map-index-');
  const output = path.join(root, 'output'), gameRoot = path.join(root, 'game');
  for (const directory of [output, gameRoot, path.join(root, 'lib')]) fs.mkdirSync(directory);
  const addon = path.join(root, 'lib/pmjs_native.node');
  fs.writeFileSync(addon, '');
  const { preparationLocks } = require('./helpers/preparation-lock.cjs');
  require.cache[addon] = { exports: { assets: { ...preparationLocks(), imageStorageVersion: 1,
    classifyImageStorage() { throw new Error('no images expected'); } } } };
  t.after(() => { delete require.cache[addon]; });
  const page = path.join(root, 'tiles-0.png');
  fs.writeFileSync(page, 'prepared page');
  const checksum = crypto.createHash('sha256').update(fs.readFileSync(page)).digest('hex');
  const source = Object.freeze({ source: 'img/tilesets/B.png', sourceHash: 'a'.repeat(64),
    snapshot: path.join(root, 'cache/sources/B.png'), sourceIdentity: 'local-identity',
    width: 48, height: 48, regions: [{ rect: [0, 0, 48, 48], atlas: [1, 1, 48, 48], page: 0 }] });
  const key = 'b'.repeat(64);
  const descriptor = Object.freeze({ version: 1, halo: 1,
    pages: [{ path: 'tiles-0.png', width: 50, height: 50 }], sources: Object.freeze([source]) });
  const preparation = require('../runner/preparation/index.cjs');
  let failedFiles = 1;
  const outputs = [{ path: 'tiles-0.png', hash: checksum }];
  t.mock.method(preparation, 'prepareGameAssets', async ({ logger }) => {
    const corruptImage = 'img/characters/corrupt.png';
    logger.warn(`[pmjs] asset preparation fallback ${corruptImage}: invalid PNG`);
    return { images: { failedFiles, ordinaryFailures: [{ source: corruptImage }],
      decisions: [], entries: [], decryptedEntries: [] },
    maps: {
      maps: [{ mapId: 1, filename: 'Map001.json' }], selected: 1, index: { 1: { identity: key } }, entries: [{ identity: key, directory: root,
        descriptor, outputs }],
    } };
  });
  const modulePath = require.resolve('../runner/preparation/offline/asset-index.cjs');
  const originalModule = require.cache[modulePath];
  delete require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = originalModule; });
  const { generateAssetIndex } = require(modulePath);
  const report = await generateAssetIndex({ root, gameRoot, output, includeAssets: true,
    options: { width: 816, height: 624, assetPreparation: { enabled: true, maps: true, recipes: [], pageCodec: 'png' } } });
  const index = JSON.parse(fs.readFileSync(path.join(output, 'asset-index.json')));
  assert.deepEqual(index.images, []);
  assert.match(report.warnings[0], /corrupt\.png: invalid PNG/);
  const { snapshot, sourceIdentity, ...portableSource } = source;
  assert.deepEqual(index.maps.entries[0].descriptor, { ...descriptor, sources: [portableSource] });
  assert.equal(descriptor.sources[0].snapshot, snapshot);
  assert.equal(descriptor.sources[0].sourceIdentity, sourceIdentity);
  assert.deepEqual(index.maps.entries[0].outputs,
    [{ path: 'assets/maps/' + key + '/tiles-0.png', hash: checksum }]);
  assert.equal(fs.readFileSync(path.join(output, index.maps.entries[0].outputs[0].path), 'utf8'), 'prepared page');
  descriptor.pages.push({ path: 'tiles-1.png', width: 50, height: 50 });
  outputs.push({ path: 'tiles-1.png', hash: checksum });
  fs.writeFileSync(path.join(root, 'tiles-1.png'), 'corrupt');
  const omitted = await generateAssetIndex({ root, gameRoot, output, includeAssets: true,
    options: { width: 816, height: 624, assetPreparation: { enabled: true, maps: true } } });
  assert.equal(omitted.maps, 0);
  assert.deepEqual(fs.readdirSync(path.join(output, 'assets/maps')), []);
  assert.match(omitted.warnings.join(' '), /Map001.json.*page changed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'asset-index.json'))).maps.entries, []);
  failedFiles = 2;
  await assert.rejects(generateAssetIndex({ root, gameRoot, output, includeAssets: false,
    options: { width: 816, height: 624, assetPreparation: { enabled: true, maps: true } } }), /asset index incomplete/);
});

function fixture() {
  const root = temporaryDirectory('asset-index-'), file = path.join(root, 'index.json');
  const native = { assets: { preparationVersion: { processor: 1 }, tilePreparationVersion: 'tiles-1', preparationLz4Version: 'sparse-palette-v2' } };
  const options = { width: 816, height: 624, assetPreparation: { recipes: [], pageCodec: 'lz4' } };
  const index = { schema: 2, kind: 'pmjs-asset-index',
    sections: { images: 1, negativeHints: 1, mapCompilation: 1, tileOutputs: 1 },
    processor: native.assets.preparationVersion, tileProcessor: native.assets.tilePreparationVersion,
    recipesIdentity: identity([]), pageCodec: 'lz4', pageCodecVersion: native.assets.preparationLz4Version, width: 816, height: 624, configSha256: 'old',
    images: [{ source: 'img/pictures/a.png', outputs: [] }], negativeHints: ['img/pictures/b.png'],
    maps: { compiler: COMPILER_VERSION, compilations: { key: 'compilation' }, mapInputs: { name: 'contract' },
      entries: [{ identity: 'entry', outputs: [] }] } };
  const load = () => { fs.writeFileSync(file, JSON.stringify(index)); return loadAssetIndex(file, native, options); };
  return { index, native, options, load, file };
}

test('offline tile I/O failure omits only the failed map and permits live preparation', async t => {
  const f = require('./helpers/map-preparation.cjs').fixture(t);
  const root = path.dirname(f.gameRoot), output = path.join(root, 'bundle');
  const addon = path.join(root, 'lib/pmjs_native.node');
  fs.mkdirSync(path.dirname(addon));
  fs.mkdirSync(output);
  fs.writeFileSync(addon, '');
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, events: [null] }));
  const assets = { ...f.native.assets, imageStorageVersion: 1, preparationVersion: { processor: 'fixture' },
    processImage: () => null,
    classifyImageStorage: () => ({ version: 1, width: 512, height: 512, channels: 4, paletteBits: 0,
      source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] }) };
  t.mock.method(assets, 'processTiles').mock.mockImplementationOnce(() => { throw new Error('EIO'); });
  require.cache[addon] = { exports: { assets } };
  t.after(() => { delete require.cache[addon]; });
  const { generateAssetIndex } = require('../runner/preparation/offline/asset-index.cjs');
  const options = { width: 816, height: 624, assetPreparation: { enabled: true, maps: true, recipes: [], pageCodec: 'png' } };
  const report = await generateAssetIndex({ root, gameRoot: f.gameRoot, output, options, includeAssets: true });
  assert.match(report.warnings.join(' '), /Map001.json.*EIO/);
  const { maps } = loadAssetIndex(path.join(output, 'asset-index.json'), { assets }, options);
  assert.deepEqual(Object.keys(maps.mapInputs), ['Map002.json']);
  assert.ok(maps.compilations[maps.mapInputs['Map002.json'].compilationKey]);
  assert.deepEqual(maps.entries.map(entry => entry.mapId), [2]);
  assert.deepEqual(maps.negativeEntries, []);
  const { prepareMaps } = require('../runner/preparation/index.cjs');
  const live = await prepareMaps({ ...f, portableIndex: maps, portableAssetRoot: output });
  assert.equal(live.installed, 2);
  assert.equal(f.jobs, 2, 'one offline success and one live retry');
});

for (const consumer of [false, true]) test(`offline audio indexing ${consumer ? 'materializes for a consumer' : 'keeps metadata without payload copies'}`, async t => {
  const root = temporaryDirectory('audio-index-'), gameRoot = path.join(root, 'game'), output = path.join(root, 'bundle');
  for (const directory of ['game/audio/bgm', 'game/data', 'lib', 'bundle']) fs.mkdirSync(path.join(root, directory), { recursive: true });
  const addon = path.join(root, 'lib/pmjs_native.node');
  fs.writeFileSync(addon, '');
  const { preparationLocks } = require('./helpers/preparation-lock.cjs');
  require.cache[addon] = { exports: { assets: { ...preparationLocks(), imageStorageVersion: 1,
    processImage() { throw new Error('audio must not process an image'); },
    classifyImageStorage() { throw new Error('audio has no image storage'); } } } };
  t.after(() => { delete require.cache[addon]; });
  const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const plain = Buffer.alloc(128, 73); plain.write('OggS');
  const encoded = Buffer.concat([Buffer.from('5250474d560000000003010000000000', 'hex'), plain]);
  for (let i = 0; i < 16; ++i) encoded[16 + i] ^= key[i];
  fs.writeFileSync(path.join(gameRoot, 'audio/bgm/a.rpgmvo'), encoded);
  fs.writeFileSync(path.join(gameRoot, 'data/System.json'), JSON.stringify({ hasEncryptedAudio: true, encryptionKey: key.toString('hex') }));
  const processor = path.join(output, 'preparation/probe.pmjs-processor.cjs');
  if (consumer) {
    fs.mkdirSync(path.dirname(processor));
    fs.writeFileSync(processor, `module.exports={id:'probe',version:1,calls:0,outputs:[{id:'audio',source:'audio/bgm/a.ogg',generate(bytes){
      if(bytes.toString('ascii',0,4)!=='OggS')throw new Error('expected plaintext audio');module.exports.calls++;return null;}}]};`);
  }
  const cacheRoot = path.join(root, 'cache');
  const { generateAssetIndex } = require('../runner/preparation/offline/asset-index.cjs');
  const result = await generateAssetIndex({ root, gameRoot, output, cacheRoot, includeAssets: false,
    options: { width: 64, height: 64, assetPreparation: { enabled: true, maps: false, recipes: [], pageCodec: 'png' } } });
  assert.equal(result.warningCount, 0);
  const index = JSON.parse(fs.readFileSync(path.join(output, 'asset-index.json')));
  assert.equal(index.images.length, 1);
  assert.equal(index.images[0].calculated.sourceHash, crypto.createHash('sha256').update(encoded).digest('hex'));
  assert.deepEqual(index.images[0].calculated.outputs, []);
  const plaintext = fs.readdirSync(cacheRoot, { recursive: true }).filter(name => name.endsWith('source.ogg'));
  assert.equal(plaintext.length, consumer ? 1 : 0);
  if (consumer) assert.equal(require(processor).calls, 1);
});

test('index identity and deferred interpretation use the same captured bytes', () => {
  const f = fixture();
  const expected = f.load();
  const captured = readAssetIndex(f.file);
  assert.equal(captured.identity.loader, 1);
  assert.equal(captured.identity.sha256, crypto.createHash('sha256').update(captured.contents).digest('hex'));
  fs.writeFileSync(f.file, 'invalid replacement');
  assert.deepEqual(loadAssetIndex(f.file, f.native, f.options, captured.contents), expected);
  assert.notDeepEqual(readAssetIndex(f.file).identity, captured.identity);
  assert.equal(loadAssetIndex(f.file, f.native, f.options), null);
});

test('index capture rejects changed, missing, oversized and nonregular inputs', t => {
  const f = fixture();
  f.load();
  assert.equal(readAssetIndex(path.dirname(f.file)), null);
  const initialSize = fs.statSync(f.file).size;
  const read = fs.readSync;
  let bytesRead = 0;
  const mocked = t.mock.method(fs, 'readSync', (descriptor, buffer, offset, length, position) => {
    if (offset === 0) fs.appendFileSync(f.file, ' ');
    const count = read(descriptor, buffer, offset, length, position);
    bytesRead += count;
    return count;
  });
  assert.equal(readAssetIndex(f.file), null);
  assert.equal(bytesRead, initialSize);
  mocked.mock.restore();
  fs.truncateSync(f.file, 64 * 1024 * 1024 + 1);
  assert.equal(readAssetIndex(f.file), null);
  fs.unlinkSync(f.file);
  assert.equal(readAssetIndex(f.file), null);
});

test('portable index reuses independent sections across configuration, viewport and processor changes', () => {
  const f = fixture();
  assert.equal(f.load().images.length, 1, 'unrelated config checksum does not discard decisions');
  f.native.assets.tilePreparationVersion = 'tiles-2';
  let loaded = f.load();
  assert.equal(loaded.images.length, 1); assert.deepEqual(loaded.maps.entries, []);
  assert.deepEqual(loaded.maps.compilations, f.index.maps.compilations);
  f.native.assets.tilePreparationVersion = 'tiles-1'; f.options.width = 1280;
  loaded = f.load();
  assert.equal(loaded.images.length, 1); assert.deepEqual(loaded.maps.entries, []);
  f.options.width = 816; f.native.assets.preparationVersion = { processor: 2 };
  loaded = f.load();
  assert.deepEqual(loaded.images, []); assert.equal(loaded.maps.entries.length, 1);
  assert.deepEqual(loaded.negativeHints, f.index.negativeHints);
  f.index.maps.compiler = 'unsupported';
  assert.equal(f.load().maps, null);
});

test('recipe, codec and section versions only invalidate the affected index sections', () => {
  for (const field of ['recipes', 'pageCodec', 'losslessPrefixes', 'astc', 'astcQuality', 'images', 'mapCompilation', 'tileOutputs', 'negativeHints']) {
    const f = fixture();
    if (field === 'astc') f.options.assetPreparation.astc = { enabled: true };
    else if (field === 'astcQuality') f.options.assetPreparation.astc = { enabled: false, quality: 'thorough' };
    else if (field === 'losslessPrefixes') f.options.assetPreparation.losslessPrefixes = ['img/masks/'];
    else if (field === 'recipes') f.options.assetPreparation.recipes = [{ changed: true }];
    else if (field === 'pageCodec') f.options.assetPreparation.pageCodec = 'png';
    else f.index.sections[field] = 99;
    const loaded = f.load();
    if (field === 'pageCodec') {
      assert.equal(loaded.imageOutputsCompatible, false);
      assert.equal(loaded.images.length, 1);
      assert.deepEqual(loaded.images[0].outputs, []);
      assert.equal(loaded.maps.entries.length, 1);
    } else if (['recipes', 'losslessPrefixes', 'astc', 'astcQuality', 'images'].includes(field)) {
      assert.deepEqual(loaded.images, []); assert.equal(loaded.maps.entries.length, 1);
    } else if (field === 'mapCompilation') assert.equal(loaded.maps, null);
    else if (field === 'tileOutputs') assert.deepEqual(loaded.maps.entries, []);
    else assert.deepEqual(loaded.negativeHints, []);
  }
});

test('legacy indexes retain strict content decisions without gaining unverified negative hints', () => {
  const f = fixture(); f.index.schema = 1;
  const loaded = f.load();
  assert.equal(loaded.images.length, 1); assert.equal(loaded.maps.entries.length, 1);
  assert.deepEqual(loaded.negativeHints, []);
});

test('an invalid image section does not discard valid map compilation or tile outputs', () => {
  const f = fixture(); f.index.images = null;
  const loaded = f.load();
  assert.deepEqual(loaded.images, []); assert.equal(loaded.maps.entries.length, 1);
});

test('storage decisions require their own supported version and valid layout', () => {
  const f = fixture();
  const storage = { version: 1, width: 2048, height: 2048, channels: 4,
    paletteBits: 8, source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] };
  f.index.sections.imageStorage = 1;
  f.index.imageStorageVersion = f.native.assets.imageStorageVersion = 1;
  f.index.images[0].storage = storage;
  assert.deepEqual(f.load().images[0].storage, storage);
  const facts = { ...storage, pixelFactsVersion: 1, opaque: true, allZero: false };
  f.index.images[0].storage = facts;
  assert.deepEqual(f.load().images[0].storage, facts);
  f.index.images[0].storage = { ...facts, sparseRegions: [[0, 0, 32, 32]] };
  assert.deepEqual(f.load().images[0].storage, f.index.images[0].storage);
  for (const invalid of [{ ...facts, allZero: true }, { ...facts, pixelFactsVersion: 2 }]) {
    f.index.images[0].storage = invalid;
    assert.equal(f.load().images[0].storage, undefined);
  }
  f.index.images[0].storage = storage;
  f.index.imageStorageVersion = 2;
  assert.equal(f.load().images[0].storage, undefined);
  f.index.imageStorageVersion = 1;
  f.index.images[0].storage = { ...storage, paletteBits: 12 };
  assert.equal(f.load().images[0].storage, undefined);
  f.index.images[0].storage = { ...storage, channels: 1, swizzle: [0, 1, 0, 5] };
  assert.equal(f.load().images[0].storage, undefined);
  assert.equal(f.load().images.length, 1, 'bad storage metadata does not discard preparation layout');
});

test('LZ4 container versions invalidate image outputs without discarding layouts or independent sections', () => {
  const f = fixture();
  f.index.images[0].descriptor = { width: 16, height: 16, halo: 2, uniform: false, cells: [], pages: [] };
  assert.equal(f.load().images.length, 1);
  assert.equal(f.load().imageOutputsCompatible, true);
  for (const version of [undefined, 'rgba-v1', 'future-v3']) {
    f.index.pageCodecVersion = version;
    const loaded = f.load();
    assert.equal(loaded.imageOutputsCompatible, false);
    assert.equal(loaded.images.length, 1);
    assert.deepEqual(loaded.images[0].outputs, []);
    assert.equal(loaded.maps.entries.length, 1);
    assert.deepEqual(loaded.negativeHints, f.index.negativeHints);
  }
  f.index.pageCodecVersion = f.native.assets.preparationLz4Version;
  const restored = f.load();
  assert.equal(restored.imageOutputsCompatible, true);
  assert.equal(restored.images.length, 1);
  f.index.pageCodec = f.options.assetPreparation.pageCodec = 'png';
  delete f.index.pageCodecVersion;
  assert.equal(f.load().imageOutputsCompatible, true, 'PNG outputs do not depend on the LZ4 container');
});

test('processor version bumps preserve positive layouts and storage when decoder, colorManagement, and pageSize match', () => {
  const f = fixture();
  const baseVersion = { colorManagement: 'skia65', processor: 'images-v24', decoder: 'libpng-1.6-rgba8-color-v2', pageSize: 2048 };
  f.index.processor = { ...baseVersion };
  f.native.assets.preparationVersion = { ...baseVersion, processor: 'images-v26' };
  f.index.sections.imageStorage = 1;
  f.index.imageStorageVersion = f.native.assets.imageStorageVersion = 1;
  const storage = { version: 1, width: 16, height: 16, channels: 4, paletteBits: 8, source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] };
  f.index.images = [
    { source: 'img/pictures/pos.png', descriptor: { width: 16, height: 16, halo: 2, uniform: false, cells: [], pages: [] }, storage, outputs: [{ path: 'a.pml4', hash: 'a'.repeat(64) }] },
    { source: 'img/pictures/neg.png', descriptor: null, outputs: [] }
  ];
  const loaded = f.load();
  assert.equal(loaded.imageOutputsCompatible, false);
  assert.equal(loaded.imageNegativeCompatible, false);
  assert.equal(loaded.images.length, 1);
  assert.equal(loaded.images[0].source, 'img/pictures/pos.png');
  assert.deepEqual(loaded.images[0].outputs, []);
  assert.deepEqual(loaded.images[0].storage, storage);

  f.native.assets.preparationVersion = { ...baseVersion, processor: 'images-v26', decoder: 'libpng-1.6-rgba8-color-v3' };
  const decoderChanged = f.load();
  assert.deepEqual(decoderChanged.images, []);
});

test('PMTX texturePlan and filteredTilePlan respect processor and pageCodec compatibility', () => {
  const f = fixture();
  const baseVersion = { colorManagement: 'skia65', processor: 'images-v26', decoder: 'libpng-1.6-rgba8-color-v2', pageSize: 2048 };
  f.index.processor = { ...baseVersion };
  f.native.assets.preparationVersion = { ...baseVersion };
  f.index.images = [
    { source: 'img/pictures/pmtx.png', descriptor: { width: 16, height: 16, halo: 2, uniform: false, cells: [], pages: [], texturePlan: 'filteredTiles', filteredTilePlan: { width: 16, height: 16, rgbaCount: 1, rCount: 0, rgCount: 0, data: 'AA==' } }, outputs: [] },
    { source: 'img/pictures/none.png', descriptor: { width: 16, height: 16, halo: 2, uniform: false, cells: [], pages: [], texturePlan: 'none' }, outputs: [] }
  ];

  // Page codec version mismatch strips negative texturePlan: 'none' but preserves layout.
  f.index.pageCodecVersion = 'old-lz4-v1';
  const codecChanged = f.load();
  assert.equal(codecChanged.images[1].descriptor.texturePlan, undefined);
  assert.equal(codecChanged.images[0].descriptor.texturePlan, 'filteredTiles');

  // Processor bump strips both positive texturePlan and filteredTilePlan.
  f.index.pageCodecVersion = f.native.assets.preparationLz4Version;
  f.native.assets.preparationVersion = { ...baseVersion, processor: 'images-v27' };
  const procChanged = f.load();
  assert.equal(procChanged.images[0].descriptor.texturePlan, undefined);
  assert.equal(procChanged.images[0].descriptor.filteredTilePlan, undefined);
  assert.equal(procChanged.images[1].descriptor.texturePlan, undefined);
});

test('portable Brotli tile plans restore native replay data and discard invalid plans', () => {
  const f = fixture();
  f.index.schema = 3;
  const raw = Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]);
  const plan = { width: 16, height: 16, rgbaCount: 1, rCount: 0, rgCount: 0,
    encoding: 'brotli', data: zlib.brotliCompressSync(raw).toString('base64') };
  const descriptor = { width: 16, height: 16, texturePlan: 'filteredTiles', filteredTilePlan: plan };
  f.index.images = [{ source: 'img/pictures/tile.png', calculated: { descriptor, outputs: [] } }];
  const restored = f.load().images[0].descriptor;
  assert.equal(restored.texturePlan, 'filteredTiles');
  assert.equal(restored.filteredTilePlan.encoding, undefined);
  assert.deepEqual(zlib.inflateSync(Buffer.from(restored.filteredTilePlan.data, 'base64')), raw);

  plan.data = zlib.brotliCompressSync(Buffer.alloc(raw.length + 1)).toString('base64');
  assert.deepEqual(f.load().images[0].descriptor, { width: 16, height: 16 });
});

test('offline asset lookup follows native VFS case folding and rejects path collisions', () => {
  const root = temporaryDirectory('offline-vfs-');
  fs.mkdirSync(path.join(root, 'Img', 'Characters'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Img', 'Characters', 'Hero.png'), 'hero');
  fs.mkdirSync(path.join(root, 'LinkedDirectory'));
  fs.writeFileSync(path.join(root, 'LinkedDirectory', 'hidden.png'), 'hidden');
  fs.symlinkSync(path.join(root, 'LinkedDirectory'), path.join(root, 'DirectoryAlias'), 'dir');
  const offline = offlineFilesystem(root, new Map());
  assert.equal(offline.assets.sourcePath('img/characters/hero.PNG'),
    path.join(root, 'Img', 'Characters', 'Hero.png'));
  assert.equal(offline.assets.sourcePath('IMG//characters/./Hero.png'),
    path.join(root, 'Img', 'Characters', 'Hero.png'));
  assert.deepEqual(offline.assets.inspectPreparationSource('IMG/characters/Hero.png'), {
    file: offline.assets.sourcePath('img/characters/hero.png'),
    identity: offline.assets.sourceIdentity('img/characters/hero.png'),
  });
  assert.equal(offline.assets.inspectPreparationSource('../Hero.png'), null);
  assert.deepEqual(offline.fs.readDirectory('IMG/characters'), ['Hero.png']);
  assert.equal(offline.assets.sourcePath('../Hero.png'), null);
  assert.equal(offline.fs.exists('directoryalias'), true);
  assert.equal(offline.fs.isDirectory('DIRECTORYALIAS'), true);
  assert.equal(offline.assets.sourcePath('directoryalias/hidden.png'), null,
    'directory symlinks are indexed without traversing their contents');
  const outside = temporaryDirectory('offline-vfs-outside-');
  fs.writeFileSync(path.join(outside, 'Outside.png'), 'outside');
  fs.symlinkSync(path.join(outside, 'Outside.png'), path.join(root, 'Img', 'Characters', 'Outside.png'));
  assert.equal(offlineFilesystem(root, new Map()).assets.sourcePath('img/characters/outside.png'), null);

  fs.writeFileSync(path.join(root, 'Img', 'Characters', 'hero.PNG'), 'hero');
  assert.equal(offlineFilesystem(root, new Map()).assets.sourcePath('img/characters/HERO.png'),
    path.join(root, 'Img', 'Characters', 'Hero.png'));
  fs.writeFileSync(path.join(root, 'Img', 'Characters', 'hero.PNG'), 'collision');
  assert.throws(() => offlineFilesystem(root, new Map()), /case-insensitive path collision/);
});

test('identical aliases compare complete files and never merge directories', () => {
  const root = temporaryDirectory('offline-aliases-');
  const contents = Buffer.alloc(32769, 73);
  fs.writeFileSync(path.join(root, 'Alias.png'), contents);
  fs.writeFileSync(path.join(root, 'alias.png'), contents);
  assert.equal(offlineFilesystem(root, new Map()).assets.sourcePath('ALIAS.PNG'), path.join(root, 'Alias.png'));
  contents[32768] ^= 1;
  fs.writeFileSync(path.join(root, 'alias.png'), contents);
  assert.throws(() => offlineFilesystem(root, new Map()), /case-insensitive path collision/);
  fs.unlinkSync(path.join(root, 'alias.png'));
  fs.mkdirSync(path.join(root, 'Folder')); fs.mkdirSync(path.join(root, 'folder'));
  assert.throws(() => offlineFilesystem(root, new Map()), /case-insensitive path collision/);
});

test('offline VFS ignores special filesystem entries', { skip: process.platform !== 'linux' }, () => {
  const root = temporaryDirectory('offline-vfs-special-');
  execFileSync('mkfifo', [path.join(root, 'blocked.pipe')]);
  const offline = offlineFilesystem(root, new Map());
  assert.equal(offline.assets.sourcePath('blocked.pipe'), null);
  assert.deepEqual(offline.fs.readDirectory('.'), []);
});

test('offline VFS normalizes derived paths and matches native file precedence and listings', () => {
  const root = temporaryDirectory('offline-vfs-derived-');
  const directory = path.join(root, 'Img', 'Pictures');
  fs.mkdirSync(directory, { recursive: true });
  const original = path.join(directory, 'Hero.png');
  fs.writeFileSync(original, 'original');
  const cache = temporaryDirectory('offline-vfs-derived-cache-');
  const originalOverride = path.join(cache, 'hero-derived.png');
  const generated = path.join(cache, 'generated.png');
  fs.writeFileSync(originalOverride, 'derived');
  fs.writeFileSync(generated, 'generated');

  const offline = offlineFilesystem(root, new Map([
    ['IMG/Pictures/HERO.PNG', originalOverride]
  ]));
  offline.assets.addDerived('IMG/Pictures/Generated.PNG', generated);
  assert.equal(offline.assets.sourcePath('img/pictures/hero.png'), original,
    'an original file takes precedence over a derived file');
  assert.equal(offline.assets.sourcePath('img/pictures/generated.png'), generated,
    'mixed-case derived keys normalize on insertion and lookup');
  assert.deepEqual(offline.fs.readDirectory('img/pictures'), ['Generated.PNG', 'HERO.PNG']);
});

test('asset index artifact extraction understands schema 3 calculated image outputs', () => {
  const hash = 'a'.repeat(64);
  assert.deepEqual(assetIndexArtifacts({ schema: 3, kind: 'pmjs-asset-index', images: [
    { source: 'img/a.png', calculated: { outputs: [{ path: 'assets/images/a/page.png', hash }] } }
  ], maps: { entries: [{ outputs: [{ path: 'assets/maps/b/page.png', hash }] }] } }), [
    { path: 'assets/images/a/page.png', hash }, { path: 'assets/maps/b/page.png', hash }
  ]);
});

test('asset index artifact extraction retains schema 1 and 2 support', () => {
  const hash = 'b'.repeat(64);
  for (const schema of [1, 2]) {
    assert.deepEqual(assetIndexArtifacts({ schema, kind: 'pmjs-asset-index',
      images: [{ outputs: [{ path: `assets/schema-${schema}.png`, hash }] }],
      maps: { entries: [] } }), [{ path: `assets/schema-${schema}.png`, hash }]);
  }
});


test('portable settings survive incompatible calculated image data', () => {
  const f = fixture();
  f.index.schema = 3;
  const settings = { recipe: { grid: [3,4] }, lossless: true, astc: { enabled: false } };
  f.index.images = [{ source: 'img/pictures/a.png', settings, calculated: { sourceHash: 'old', outputs: [] } }];
  assert.deepEqual(f.load().policies['img/pictures/a.png'], settings);
  assert.equal(f.load().images[0].sourceHash, 'old');
  f.options.assetPreparation.recipes = [{ source: 'img/pictures/other.png', grid: [1,1] }];
  assert.equal(f.load().images.length, 1, 'unrelated settings do not invalidate all calculated records');
  f.native.assets.preparationVersion = { processor: 2 };
  const loaded = f.load();
  assert.deepEqual(loaded.images, []);
  assert.deepEqual(loaded.policies['img/pictures/a.png'], settings);
});

test('game preparation supplies the same metadata to offline indexing and live reads', () => {
  const { prepareGameFiles } = require('../runner/preparation/game-files.cjs');
  const root = temporaryDirectory('prepared-index-metadata-');
  const gameRoot = path.join(root, 'game'), cacheRoot = path.join(root, 'cache');
  fs.mkdirSync(path.join(gameRoot, 'data'), { recursive: true });
  fs.mkdirSync(path.join(gameRoot, 'img'));
  fs.mkdirSync(path.join(gameRoot, 'js'));
  fs.mkdirSync(path.join(gameRoot, 'maps'));
  const key = 'a'.repeat(32), iv = Buffer.alloc(16, 9);
  fs.writeFileSync(path.join(gameRoot, 'js/main.js'), `const key = '${key}';`);
  const contents = Buffer.from('{"hasEncryptedImages":true}');
  const encrypt = bytes => {
    const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
    return Buffer.concat([iv, cipher.update(bytes), cipher.final()]);
  };
  const original = encrypt(contents);
  const malformed = '{"name":"embedded\nnewline"}';
  fs.writeFileSync(path.join(gameRoot, 'maps/Bad.AUBREY'), encrypt(Buffer.from(malformed)));
  fs.writeFileSync(path.join(gameRoot, 'data/System.KEL'), original);
  fs.writeFileSync(path.join(gameRoot, 'data/Map001.KEL'), '{"tilesetId":1}');
  fs.writeFileSync(path.join(gameRoot, 'img/original.rpgmvp'), 'original media');
  const options = { gameRoot, gamePreparation: 'patches/omori/oneloader.cjs', assetPreparation: { cacheRoot } };
  for (const phase of ['prepareAssetIndex', 'prepare']) {
    const offline = offlineFilesystem(gameRoot, new Map());
    const native = { runtime: {}, ...offline };
    const roots = prepareGameFiles(options, native, phase);
    assert.equal(roots.length, 1);
    assert.equal(native.fs.readBytes('data/System.json').toString(), contents.toString());
    assert.deepEqual(native.fs.readBytes('data/System.KEL'), original);
    assert.equal(native.runtime.gameFiles.resolve('data/System.KEL'), 'data/System.json');
    assert.equal(native.fs.readBytes('img/original.rpgmvp').toString(), 'original media');
    const input = native.runtime.gameFiles.resolve('maps/Bad.json');
    const decoded = native.runtime.gameFiles.decode(input, native.fs.readBytes(input));
    assert.equal(decoded.toString(), malformed);
    assert.throws(() => JSON.parse(decoded), SyntaxError);
    assert.ok(!native.fs.readDirectory('data').includes('Map001.json'));
    assert.equal(native.runtime.gameFiles.canonical('data/Map001.KEL'), 'data/Map001.json');
    assert.ok(native.assets.sourcePath('data/System.json').startsWith(roots[0] + path.sep));
    assert.deepEqual(fs.readFileSync(path.join(gameRoot, 'data/System.KEL')), original);
  }
});

test('offline overlays preserve spelling, merge new directories and leave source files intact', () => {
  const root = temporaryDirectory('offline-overlay-');
  const game = path.join(root, 'game'), overlay = path.join(root, 'overlay');
  fs.mkdirSync(game);
  fs.mkdirSync(path.join(overlay, 'New'), { recursive: true });
  fs.writeFileSync(path.join(game, 'Existing.json'), 'original');
  fs.writeFileSync(path.join(overlay, 'Existing.json'), 'prepared');
  fs.writeFileSync(path.join(overlay, 'New/Map001.json'), 'map');
  const offline = offlineFilesystem(game, new Map());
  offline.fs.mountReadOnlyOverlay(overlay);
  assert.equal(offline.fs.readBytes('existing.JSON').toString(), 'prepared');
  assert.deepEqual(offline.fs.readDirectory('.'), ['Existing.json', 'New']);
  assert.deepEqual(offline.fs.readDirectory('new'), ['Map001.json']);
  assert.equal(offline.fs.readBytes('new/map001.JSON').toString(), 'map');
  assert.equal(fs.readFileSync(path.join(game, 'Existing.json'), 'utf8'), 'original');
  const replacement = path.join(root, 'replacement'); fs.mkdirSync(replacement);
  fs.writeFileSync(path.join(replacement, 'Second.json'), 'second');
  offline.fs.mountReadOnlyOverlay(replacement);
  assert.deepEqual(offline.fs.readDirectory('.'), ['Existing.json', 'Second.json']);
  assert.equal(offline.fs.isDirectory('New'), false);
  assert.equal(offline.fs.readBytes('Existing.json').toString(), 'original');
});

test('offline overlays mask base and derived descendants when a directory becomes a file', () => {
  const root = temporaryDirectory('overlay-masking-');
  const game = path.join(root, 'game'), overlay = path.join(root, 'overlay');
  fs.mkdirSync(path.join(game, 'data'), { recursive: true });
  fs.mkdirSync(overlay);
  fs.writeFileSync(path.join(game, 'data/System.json'), 'base');
  fs.writeFileSync(path.join(overlay, 'DATA'), 'replacement');
  const native = offlineFilesystem(game, new Map([['data/Derived.json', path.join(game, 'data/System.json')]]));
  native.fs.mountReadOnlyOverlay(overlay);
  assert.equal(native.fs.isDirectory('data'), false);
  assert.equal(native.fs.exists('data/System.json'), false);
  assert.equal(native.fs.readBytes('data/System.json'), null);
  assert.equal(native.fs.readDirectory('data'), null);
  assert.equal(native.assets.sourcePath('data/Derived.json'), null);
  assert.equal(native.fs.readBytes('data').toString(), 'replacement');
  assert.deepEqual(native.fs.readDirectory('.'), ['DATA']);
  assert.throws(() => native.fs.mountReadOnlyOverlay(path.join(root, 'missing')));
  assert.equal(native.fs.readBytes('data').toString(), 'replacement');
  assert.equal(native.fs.exists('data/System.json'), false);
});
