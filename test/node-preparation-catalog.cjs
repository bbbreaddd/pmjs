'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { png } = require('./helpers/png.cjs');
const { prepareGameAssets } = require('../runner/preparation/index.cjs');
const { loadCatalog } = require('../runner/preparation/catalog.cjs');
const { reader } = require('../runner/preparation/processors.cjs');
const native = require(path.resolve(process.argv[2]));
const root = temporaryDirectory('node-preparation-catalog-');
const gameRoot = path.join(root, 'game');
const source = 'img/pictures/sparse.png';
fs.mkdirSync(path.dirname(path.join(gameRoot, source)), { recursive: true });
const pixels = Buffer.alloc(128 * 128 * 4);
for (let y = 48; y < 64; ++y) for (let x = 48; x < 64; ++x)
  pixels.set([x * 3, y * 3, x + y, 255], (y * 128 + x) * 4);
const image = png(128, 128, pixels);
fs.writeFileSync(path.join(gameRoot, source), image);
const jpeg = Buffer.from(fs.readFileSync(path.join(__dirname, 'assets/fixture.jpg.b64'), 'utf8'), 'base64');
fs.writeFileSync(path.join(gameRoot, 'img/pictures/jpeg.png'), jpeg);
const unusedBroken = 'img/pictures/unused-broken.png';
fs.writeFileSync(path.join(gameRoot, unusedBroken), image.subarray(0, 40));
const recovered = Buffer.from(image);
for (let offset = 8; offset < recovered.length;) {
  const length = recovered.readUInt32BE(offset);
  if (recovered.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
    recovered[offset + 8 + length - 1] ^= 1;
    let crc = 0xffffffff;
    for (const byte of recovered.subarray(offset + 4, offset + 8 + length)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    recovered.writeUInt32BE((crc ^ 0xffffffff) >>> 0, offset + 8 + length);
  }
  offset += length + 12;
}
fs.writeFileSync(path.join(gameRoot, 'img/pictures/recovered.png'), recovered);
const encryptionKey = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const encrypted = Buffer.from(image);
for (let i = 0; i < 16; ++i) encrypted[i] ^= encryptionKey[i];
const encryptedSource = 'img/pictures/secret.png_';
fs.writeFileSync(path.join(gameRoot, encryptedSource), Buffer.concat([
  Buffer.from('5250474d560000000003010000000000', 'hex'), encrypted ]));
fs.mkdirSync(path.join(gameRoot, 'js'), { recursive: true });
fs.writeFileSync(path.join(gameRoot, 'js/rpg_core.js'),
  '\nfunction Tilemap() {}\nTilemap.prototype._drawNormalTile = function() {};\n' +
  'Tilemap.prototype._drawAutotile = function() {};\nTilemap.prototype._drawTableEdge = function() {};\n' +
  '\nfunction ShaderTilemap() {}\n');
fs.mkdirSync(path.join(gameRoot, 'data'), { recursive: true });
fs.writeFileSync(path.join(gameRoot, 'data/System.json'), JSON.stringify({
  hasEncryptedImages: true, encryptionKey: encryptionKey.toString('hex') }));
fs.writeFileSync(path.join(gameRoot, 'data/Tilesets.json'), JSON.stringify([null, {
  id: 1, tilesetNames: ['', '', '', '', '', '', '', '', ''], flags: [] }]));
const brokenMap = path.join(gameRoot, 'data/Map001.json');
fs.writeFileSync(brokenMap, JSON.stringify({ tilesetId: 1, width: 1, height: 1, data: [0, 0, 0, 0, 0, 0] }));
const processorDir = path.join(root, 'processors');
fs.mkdirSync(processorDir);
const processor = path.join(processorDir, 'fixture.pmjs-processor.cjs');
fs.writeFileSync(processor, "module.exports={id:'fixture',version:1,outputs:[{id:'data',source:'data/System.json',generate(){return Buffer.from('correct')}}]}");
native.initialize({ gameRoot, width: 64, height: 64, windowTitle: 'catalog test' });

async function run() {
  const options = { gameRoot, cacheRoot: path.join(root, 'cache'), native, maps: false,
    fastStartup: true, pageCodec: 'png', adapters: [processor],
    portableIndex: { images: [], policies: {} }, portableIndexIdentity: { loader: 1, sha256: 'a'.repeat(64) }, recipes: [{ source,
      sourceHash: crypto.createHash('sha256').update(image).digest('hex'),
      grid: [1, 1], backdrop: [0, 0, 0, 0] }] };
  const legacy = { ...native, assets: Object.create(native.assets, { installBinaryCatalog: { value: undefined } }) };
  const cold = await prepareGameAssets({ ...options, native: legacy });
  assert.equal(cold.images.failedFiles, 1);
  assert.equal(cold.images.ordinaryFailures[0].source, unusedBroken);
  assert.equal(cold.catalogSaved, true);
  const leaseFiles = () => fs.readdirSync(cold.root).filter(name => /^\.lease-/.test(name));
  assert.equal(leaseFiles().length, 1);
  const jsonFile = path.join(cold.root, 'startup-catalog.json');
  assert.ok(fs.existsSync(jsonFile));
  cold.releaseCacheLease();
  const migrated = await loadCatalog(options);
  assert.equal(migrated?.diagnostics.format, 'json');
  assert.equal(migrated.images.installed, cold.images.installed);
  assert.equal(fs.existsSync(jsonFile), false);
  const { decodeCatalog } = require('../runner/preparation/binary-catalog.cjs');
  const binaryFile = path.join(cold.root, 'startup-catalog.bin');
  const bytes = fs.readFileSync(binaryFile);
  const catalog = decodeCatalog(bytes, 12);
  assert.deepEqual(catalog.data.signature.portableIndex, options.portableIndexIdentity);
  assert.equal(await loadCatalog({ ...options, portableIndexIdentity: { loader: 1, sha256: 'b'.repeat(64) } }), null);
  const changedStorage = { ...native, assets: Object.assign(Object.create(native.assets),
    { imageStorageVersion: native.assets.imageStorageVersion + 1 }) };
  assert.equal(await loadCatalog({ ...options, native: changedStorage }), null);
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 1] ^= 1;
  fs.writeFileSync(binaryFile, corrupt);
  assert.equal(await loadCatalog(options), null, 'a checksum failure rejects the catalog before installation');
  assert.equal(cold.images.entries.length, 2);
  assert.equal(cold.images.decryptedEntries.length, 0);
  assert.ok(cold.images.entries.every(entry => entry.pageIdentities.length));
  const reused = await prepareGameAssets(options);
  assert.equal(reused.images.negativeHits, 2);
  assert.equal(reused.images.generated, 0);
  const warm = await loadCatalog(options);
  assert.ok(warm?.images.catalogHit);
  assert.equal(warm.diagnostics.format, 'binary');
  assert.equal(warm.images.entriesCount, 2);
  assert.deepEqual(warm.images.entries, JSON.parse(JSON.stringify(reused.images.entries)));
  assert.equal(leaseFiles().length, 1);
  const warmAgain = await loadCatalog(options);
  assert.ok(warmAgain?.images.catalogHit);
  assert.equal(leaseFiles().length, 1);
  assert.equal(warm.images.failedFiles, 1);
  assert.equal(warm.images.installed, 2);
  for (const filename of ['secret.png_', 'jpeg.png', 'recovered.png']) {
    const loaded = native.images.load('img/pictures/' + filename);
    assert.ok(loaded.handle);
    assert.ok(loaded.width > 0 && loaded.height > 0);
    native.images.release(loaded.handle);
  }
  native.assets.consumePreparationInvalidations();
  native.assets.consumePreparationFailures();
  assert.deepEqual(native.assets.consumePreparationFailures(), []);
  await warm.invalidateCatalog();
  assert.equal(fs.existsSync(binaryFile), false);
  const artifact = warm.portArtifacts.get('fixture/data');
  assert.equal(reader(warm.portArtifacts, native.assets.decompressPortArtifact,
    { hashes: warm.portArtifactHashes })('fixture/data').toString(), 'correct');
  fs.writeFileSync(artifact, native.assets.compressPortArtifact(Buffer.from('altered')));
  let invalidation;
  assert.equal(reader(warm.portArtifacts, native.assets.decompressPortArtifact, { hashes: warm.portArtifactHashes,
    onInvalid: id => { invalidation = warm.invalidate(id); } })('fixture/data'), null);
  await invalidation;
  warm.releaseCacheLease();
  assert.equal(leaseFiles().length, 0);
  assert.equal(await loadCatalog(options), null);
  fs.writeFileSync(path.join(gameRoot, unusedBroken), image);
  const broken = 'img/pictures/jpeg.png';
  fs.writeFileSync(path.join(gameRoot, broken), image.subarray(0, 40));
  const failed = await prepareGameAssets(options);
  assert.equal(failed.images.failedFiles, 1);
  assert.equal(failed.catalogSaved, true);
  assert.equal(failed.images.ordinaryFailures[0].source, broken);
  failed.releaseCacheLease();
  const failedWarm = await loadCatalog(options);
  assert.ok(failedWarm?.images.catalogHit);
  assert.equal(failedWarm.images.failedFiles, 1);
  failedWarm.releaseCacheLease();
  fs.writeFileSync(path.join(gameRoot, broken), jpeg);
  assert.equal(await loadCatalog(options), null, 'repaired images invalidate a recorded decode failure');
  const retried = await prepareGameAssets(options);
  assert.equal(retried.images.failedFiles, 0);
  assert.equal(retried.catalogSaved, true);
  retried.releaseCacheLease();
  fs.writeFileSync(path.join(gameRoot, encryptedSource), Buffer.concat([
    Buffer.from('5250474d560000000003010000000000', 'hex'), encrypted.subarray(0, 40) ]));
  const encryptedFailure = await prepareGameAssets(options);
  assert.equal(encryptedFailure.images.failedFiles, 1);
  assert.equal(encryptedFailure.catalogSaved, true);
  assert.deepEqual(encryptedFailure.images.ordinaryFailures[0].dependencies.map(item => item.source),
    [encryptedSource, 'data/System.json']);
  encryptedFailure.releaseCacheLease();
  const encryptedWarm = await loadCatalog(options);
  assert.ok(encryptedWarm?.images.catalogHit);
  encryptedWarm.releaseCacheLease();
  const badSignature = Buffer.from(encrypted);
  badSignature[0] ^= 1;
  fs.writeFileSync(path.join(gameRoot, encryptedSource), Buffer.concat([
    Buffer.from('5250474d560000000003010000000000', 'hex'), badSignature ]));
  const signatureFailure = await prepareGameAssets(options);
  assert.equal(signatureFailure.images.failedFiles, 1);
  assert.deepEqual(signatureFailure.images.ordinaryFailures[0].dependencies.map(item => item.source),
    [encryptedSource, 'data/System.json']);
  assert.equal(signatureFailure.catalogSaved, true);
  signatureFailure.releaseCacheLease();
  const systemFile = path.join(gameRoot, 'data/System.json');
  const system = JSON.parse(fs.readFileSync(systemFile));
  fs.writeFileSync(systemFile, JSON.stringify({ ...system, gameTitle: 'changed' }));
  assert.equal(await loadCatalog(options), null, 'encrypted decode failures depend on encryption settings');
  fs.writeFileSync(path.join(gameRoot, encryptedSource), Buffer.concat([
    Buffer.from('5250474d560000000003010000000000', 'hex'), encrypted ]));
  fs.writeFileSync(brokenMap, '{"bad": "\n"}');
  const mapOptions = { ...options, maps: true, allowPartial: true, width: 64, height: 64 };
  const mapFailure = await prepareGameAssets(mapOptions);
  assert.equal(mapFailure.catalogSaved, true);
  assert.equal(mapFailure.images.failedFiles, 0);
  assert.deepEqual(mapFailure.maps.retryMaps, []);
  assert.equal(mapFailure.maps.refusalReasons['invalid-map-json'], 1);
  mapFailure.releaseCacheLease();
  const unchanged = await loadCatalog(mapOptions);
  assert.equal(unchanged.needsPreparation, false);
  assert.equal(unchanged.images.failedFiles, 0);
  unchanged.releaseCacheLease();
  fs.writeFileSync(brokenMap, JSON.stringify({ tilesetId: 1, width: 1, height: 1, data: [0, 0, 0, 0, 0, 0] }));
  const retry = await loadCatalog(mapOptions);
  assert.deepEqual([...retry.mapChanges], ['Map001.json']);
  assert.equal(retry.needsImages, false);
  const repairedMap = await prepareGameAssets({ ...mapOptions, reuse: retry });
  repairedMap.releaseCacheLease();
  assert.deepEqual(repairedMap.maps.retryMaps, []);
  assert.equal(repairedMap.maps.refusalReasons['no-compact-tile-demand'], 1);
  assert.equal(repairedMap.catalogSaved, true);
  const mapWarm = await loadCatalog(mapOptions);
  assert.equal(mapWarm.needsPreparation, false);
  mapWarm.releaseCacheLease();
  const { GameFileLayer } = require('../runner/preparation/game-files.cjs');
  const { clearPreparedResources } = require('../runner/preparation/index.cjs');
  const publish = plugin => {
    const layer = new GameFileLayer(options.cacheRoot, 'catalog-overlay', native.assets);
    try {
      for (const name of [source, encryptedSource, 'data/System.json']) layer.write(name, fs.readFileSync(path.join(gameRoot, name)));
      layer.write('js/plugins/' + plugin + '.js', '// unchanged');
      return layer.finish();
    } finally { layer.dispose(); }
  };
  const firstOverlay = publish('one');
  clearPreparedResources(native);
  native.fs.mountReadOnlyOverlay(firstOverlay.root);
  const overlayOptions = { ...options, sourceRoots: [firstOverlay.root], preparationIdentity: firstOverlay.preparationIdentity };
  const preparedOverlay = await prepareGameAssets(overlayOptions);
  assert.equal(preparedOverlay.catalogSaved, true);
  const overlayCatalog = path.join(preparedOverlay.root, 'startup-catalog-' + firstOverlay.preparationIdentity + '.bin');
  const originalCatalog = fs.readFileSync(overlayCatalog);
  const nextOverlay = publish('two');
  assert.equal(nextOverlay.preparationIdentity, firstOverlay.preparationIdentity);
  clearPreparedResources(native);
  native.fs.mountReadOnlyOverlay(nextOverlay.root);
  const relocated = await loadCatalog({ ...overlayOptions, sourceRoots: [nextOverlay.root] });
  assert.ok(relocated?.images.catalogHit, 'native installers accept hash-validated relocated sources');
  assert.equal(relocated.images.entriesCount, preparedOverlay.images.entries.length);
  assert.ok(fs.readFileSync(overlayCatalog).equals(originalCatalog));
  for (const entry of relocated.images.entries)
    assert.equal(entry.sourceIdentity, native.assets.sourceIdentity(entry.source));
  for (const name of [source, encryptedSource]) {
    const loaded = native.images.load(name);
    assert.ok(loaded.handle);
    native.images.release(loaded.handle);
  }
  relocated.releaseCacheLease();
  clearPreparedResources(native);
  fs.writeFileSync(path.join(nextOverlay.root, source), Buffer.alloc(image.length));
  assert.equal(await loadCatalog({ ...overlayOptions, sourceRoots: [nextOverlay.root] }), null);
  assert.ok(fs.readFileSync(overlayCatalog).equals(originalCatalog));
  console.log('native prepared image catalog restored successfully');
}
run().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => native.runtime.quit());
