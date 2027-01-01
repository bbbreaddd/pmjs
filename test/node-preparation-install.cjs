'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./helpers/map-preparation.cjs');
const { prepareGameAssets } = require('../runner/preparation/index.cjs');
const { generateAssetIndex } = require('../runner/preparation/offline/asset-index.cjs');
const { buildPortPreparation, verifyPortDescriptor } = require('../runner/preparation/processors.cjs');
const native = require(path.resolve(process.argv[2]));
const f = fixture();
let prepared;
fs.writeFileSync(path.join(f.gameRoot, 'source.bin'), 'input');
(async () => {
  fs.writeFileSync(path.join(f.gameRoot, 'data/Map002.json'), JSON.stringify({ ...f.map, width: 1, data: [1, 0, 0, 0, 0, 0], events: [null] }));
  native.initialize({ gameRoot: f.gameRoot, width: 32, height: 24, windowTitle: 'Preparation installation', imageWarmCacheBytes: 0 });
  try {
    const { loadCatalog } = require('../runner/preparation/catalog.cjs');
    const { decodeCatalog } = require('../runner/preparation/binary-catalog.cjs');
    const startup = { gameRoot: f.gameRoot, cacheRoot: f.cacheRoot, native,
      images: true, maps: true, fastStartup: true, pageCodec: 'png' };
    prepared = await prepareGameAssets(startup);
    const file = path.join(prepared.root, 'startup-catalog.bin');
    const { data, sections } = decodeCatalog(fs.readFileSync(file), 12);
    assert.equal(data.mapDependencies.find(d => d.source === 'img/tilesets/B.png').nativeTileCheck, true);
    assert.ok(data.mapDependencies.filter(d => d.nativeTileCheck).every(d => d.source.startsWith('img/tilesets/')));
    const install = native.assets.installBinaryCatalog;
    assert.throws(() => install(sections.entries, sections.tiles.subarray(0, -1)), /truncated catalog/);
    assert.throws(() => install(Buffer.from([255, 255, 255, 255]), sections.tiles), /invalid catalog count/);
    assert.throws(() => install(Buffer.concat([sections.entries, Buffer.alloc(1)]), sections.tiles), /trailing/);
    const warm = await loadCatalog(startup);
    assert.equal(warm?.diagnostics.format, 'binary');
    assert.equal(warm.maps.entriesCount, 2);
    assert.deepEqual(warm.maps.entries, JSON.parse(JSON.stringify(prepared.maps.entries)));
    assert.deepEqual(native.assets.preparedMapIndex, prepared.maps.index);
    fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), JSON.stringify(f.map).replace('[1,0', '[2,0'));
    const reuse = await loadCatalog({ ...startup, allowPartial: true });
    assert.ok(reuse.needsMaps && !reuse.needsImages);
    assert.deepEqual([...reuse.mapChanges], ['Map001.json']);
    const retained = reuse.maps.entries.find(entry => entry.identity === prepared.maps.index[2].identity);
    retained.pageIdentities[0] = '';
    const updated = await prepareGameAssets({ ...startup, reuse });
    assert.equal(updated.catalogSaved, true);
    assert.equal(updated.maps.installed, 2);
    assert.equal(updated.maps.generated, 2);
    assert.equal(updated.maps.retained, 0);
    assert.deepEqual(updated.maps.index[2], prepared.maps.index[2]);
    const refreshed = await loadCatalog(startup);
    assert.equal(refreshed?.diagnostics.format, 'binary');
    assert.equal(refreshed.needsPreparation, false);
    assert.deepEqual(refreshed.images.entries, warm.images.entries);
    assert.deepEqual(refreshed.maps.index, updated.maps.index);
    assert.equal(prepared.images.installed, 2);
    assert.equal(prepared.maps.installed, 2);
    const [first, second] = prepared.images.entries;
    assert.deepEqual(native.assets.inspectPreparationSource(first.source), {
      file: native.assets.sourcePath(first.source), identity: native.assets.sourceIdentity(first.source)
    });
    assert.equal(native.assets.inspectPreparationSource('missing'), null);
    assert.equal(prepared.maps.timings.nativeConversion.calls, 2);
    assert.equal(prepared.maps.timings.nativeValidation.calls, 2);
    const malformed = { ...first, descriptor: { ...first.descriptor, width: 0 } };
    const throwing = { ...first };
    Object.defineProperty(throwing, 'descriptor', { get() { throw new Error('fixture getter failure'); } });
    const report = native.assets.installPrepared([malformed, throwing, second], false, true);
    assert.deepEqual(report.accepted, [second.source]);
    assert.equal(report.rejected.length, 2);
    assert.ok(report.rejected.every(item => item.id === first.source && item.reason));
    const image = native.images.load(second.source);
    assert.equal(image.width, 512);
    native.images.release(image.handle);

    const storage = await native.assets.classifyImageStorage(native.assets.sourcePath(second.source));
    const storageReport = native.assets.installImageStorage([
      { source: first.source, sourceIdentity: first.sourceIdentity, storage: { ...storage, width: 0 } },
      { source: second.source, sourceIdentity: second.sourceIdentity, backingHash: second.backingHash, storage }
    ], true);
    assert.deepEqual(storageReport.accepted, [second.source]);
    assert.equal(storageReport.rejected.length, 1);

    const tiles = prepared.maps.entries[0];
    const rejectedTiles = { ...tiles, identity: 'invalid-map', descriptor: { ...tiles.descriptor,
      sources: [{ ...tiles.descriptor.sources[0], source: 'img/tilesets/missing.png' }] } };
    const tileReport = native.assets.installTileSets([rejectedTiles, tiles], false, true);
    assert.deepEqual(tileReport.accepted, [tiles.identity]);
    assert.equal(tileReport.rejected[0].id, 'invalid-map');

    assert.deepEqual(native.assets.installPreparedCatalog([first], false, true).accepted, [first.source]);
    assert.deepEqual(native.assets.installPrepared([second], true, true, true).accepted, [second.source]);
    fs.appendFileSync(native.assets.sourcePath(first.source), 'changed source');
    const changed = native.images.load(first.source);
    assert.ok(changed);
    native.images.release(changed.handle);
    assert.ok(native.assets.consumePreparationFailures().includes(native.assets.sourcePath(first.source)));
    const root = path.dirname(f.gameRoot), runtime = path.join(root, 'runtime'), bundleRoot = path.join(root, 'bundle');
    fs.mkdirSync(path.join(runtime, 'lib'), { recursive: true });
    fs.symlinkSync(path.resolve(process.argv[2]), path.join(runtime, 'lib/pmjs_native.node'));
    fs.mkdirSync(bundleRoot);
    const processor = path.join(root, 'fixture.pmjs-processor.cjs');
    fs.writeFileSync(processor, `module.exports = { id: 'fixture', version: 1,
      discover({ files }) { return files.filter(file => file.endsWith('.bin')).map(source => ({ source, id: 'data' })); },
      generate(bytes) { return Buffer.concat([Buffer.from('prepared:'), bytes]); } };`);
    const portDescriptors = buildPortPreparation({ bundleRoot, processors: [processor] });
    const packaged = await generateAssetIndex({ root: runtime, gameRoot: f.gameRoot, output: bundleRoot,
      options: { width: 32, height: 24, assetPreparation: { enabled: false, recipes: [], maps: false } },
      portDescriptors, includePortAssets: true, writeIndex: false });
    assert.equal(packaged.warningCount, 0);
    assert.equal(verifyPortDescriptor(bundleRoot, portDescriptors).size, 1);
    const supplied = JSON.stringify(portDescriptors);
    const packagedOptions = { gameRoot: f.gameRoot, cacheRoot: path.join(root, 'packaged-cache'), native,
      images: false, maps: false, bundleRoot, portDescriptors, logger: { warn() {} } };
    const reused = await prepareGameAssets(packagedOptions);
    assert.equal(reused.outcomeCounts['reused-package'], 1);
    assert.deepEqual(Buffer.from(native.assets.decompressPortArtifact(fs.readFileSync(reused.portArtifacts.get('fixture/data')))), Buffer.from('prepared:input'));
    reused.releaseCacheLease?.();
    fs.appendFileSync(portDescriptors[0].outputs[0].file && path.join(bundleRoot, portDescriptors[0].outputs[0].file), 'damaged');
    const repaired = await prepareGameAssets({ ...packagedOptions, cacheRoot: path.join(root, 'repair-cache') });
    assert.equal(repaired.outcomeCounts.generated, 1);
    assert.equal(JSON.stringify(portDescriptors), supplied);
    repaired.releaseCacheLease?.();
    const { GameFileLayer } = require('../runner/preparation/game-files.cjs');
    const { clearPreparedResources } = require('../runner/preparation/index.cjs');
    const publish = plugin => {
      const layer = new GameFileLayer(f.cacheRoot, 'tile-overlay', native.assets);
      try {
        layer.write('img/tilesets/B.png', fs.readFileSync(path.join(f.gameRoot, 'img/tilesets/B.png')));
        layer.write('js/plugins/' + plugin + '.js', '// unrelated');
        layer.write('js/plugins.js', 'var $plugins=' + JSON.stringify([{ name: plugin, status: true, parameters: {} }]) + ';');
        return layer.finish();
      } finally { layer.dispose(); }
    };
    const firstOverlay = publish('first');
    clearPreparedResources(native);
    native.fs.mountReadOnlyOverlay(firstOverlay.root);
    const overlayOptions = { gameRoot: f.gameRoot, cacheRoot: f.cacheRoot, native,
      images: true, maps: true, fastStartup: true, pageCodec: 'png',
      sourceRoots: [firstOverlay.root], preparationAliases: { 'js/plugins/first.js': '@mod/0' }, preparationIdentity: firstOverlay.preparationIdentity };
    const overlayPrepared = await prepareGameAssets(overlayOptions);
    assert.equal(overlayPrepared.catalogSaved, true);
    const nextOverlay = publish('second');
    clearPreparedResources(native);
    native.fs.mountReadOnlyOverlay(nextOverlay.root);
    const overlayCatalog = path.join(overlayPrepared.root, 'startup-catalog-' + firstOverlay.preparationIdentity + '.bin');
    const originalCatalog = fs.readFileSync(overlayCatalog);
    const moved = { ...overlayOptions, sourceRoots: [nextOverlay.root], preparationAliases: { 'js/plugins/second.js': '@mod/0' } };
    const warmOverlay = await loadCatalog(moved);
    assert.ok(warmOverlay?.images.catalogHit);
    assert.equal(warmOverlay.maps.entriesCount, 2);
    assert.ok(fs.readFileSync(overlayCatalog).equals(originalCatalog));
    for (const entry of warmOverlay.maps.entries) for (const source of entry.descriptor.sources)
      assert.equal(source.sourceIdentity, native.assets.sourceIdentity(source.source));
    assert.equal(warmOverlay.needsPreparation, false);
    assert.ok(native.assets.preparedMapIndex[1]);
    warmOverlay.releaseCacheLease();
    fs.writeFileSync(path.join(f.gameRoot, 'data/Map001.json'), JSON.stringify(f.map));
    const partial = await loadCatalog({ ...moved, allowPartial: true });
    assert.deepEqual([...partial.mapChanges], ['Map001.json']);
    const repairedOverlay = await prepareGameAssets({ ...moved, reuse: partial });
    assert.equal(repairedOverlay.maps.installed, 2);
    assert.equal(repairedOverlay.maps.retained, 1);
    assert.equal(repairedOverlay.catalogSaved, true);
    repairedOverlay.releaseCacheLease();
    const reloaded = await loadCatalog(moved);
    assert.equal(reloaded.needsPreparation, false);
    assert.deepEqual(native.assets.preparedMapIndex, repairedOverlay.maps.index);
    reloaded.releaseCacheLease();
    fs.appendFileSync(path.join(nextOverlay.root, 'js/plugins/second.js'), '// changed');
    const modified = await loadCatalog({ ...moved, allowPartial: true });
    assert.equal(modified.needsMaps, true);
    assert.equal(modified.needsImages, false);
    modified.releaseCacheLease();
    console.log('Preparation installs isolate malformed records and report deferred failures');
  } finally {
    prepared?.releaseCacheLease?.();
    native.runtime.quit();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
