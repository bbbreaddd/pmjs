'use strict';

const { readDatabase } = require('./helpers/preparation-db.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { preparationLocks } = require('./helpers/preparation-lock.cjs');
const { prepareGameAssets } = require('../runner/preparation/index.cjs');
const { loadCatalog } = require('../runner/preparation/catalog.cjs');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { buildPortPreparation, verifyPortDescriptor, reader, loadProcessor } =
  require('../runner/preparation/processors.cjs');

const PROCESSOR_ID = 'fixture-prepared';
const TRANSFORM_PREFIX = Buffer.from('fixture-processed:', 'latin1');
const ACTIVE_SOURCE = 'sources/active.bin';
const DECLINED_SOURCE = 'sources/declined.bin';

const PROCESSOR_TEXT = `'use strict';
const prefix = Buffer.from(${JSON.stringify(TRANSFORM_PREFIX.toString('latin1'))}, 'latin1');
module.exports = {
  id: ${JSON.stringify(PROCESSOR_ID)}, version: 1,
  outputs: [
    { id: 'active', source: ${JSON.stringify(ACTIVE_SOURCE)},
      generate(bytes) { return Buffer.concat([prefix, bytes]); } },
    { id: 'declined', source: ${JSON.stringify(DECLINED_SOURCE)},
      generate() { return null; } },
  ],
};
`;

const HELPER_TEXT = `'use strict';
module.exports = {
  decorate(bytes) { return Buffer.concat([Buffer.from('from-helper:'), bytes]); },
};
`;
const MULTI_TEXT = `'use strict';
module.exports = {
  id: 'fixture-multi', version: 1, files: ['support.cjs'],
  outputs: [
    { id: 'composed', source: 'sources/active.bin',
      generate(bytes) { return require('./support.cjs').decorate(bytes); } },
  ],
};
`;
const REJECTING_PROCESSOR_TEXT = `'use strict';
module.exports = { id: 'fixture-rejected', version: 1, outputs: [] };
`;

function fixture() {
  const root = temporaryDirectory('pmjs-prepared-');
  const game = path.join(root, 'game');
  const bundle = path.join(root, 'bundle');
  fs.mkdirSync(path.join(game, 'sources'), { recursive: true });
  fs.mkdirSync(bundle);
  const processor = path.join(root, `${PROCESSOR_ID}.pmjs-processor.cjs`);
  fs.writeFileSync(processor, PROCESSOR_TEXT);
  const warnings = [];
  const logger = { warn: message => warnings.push(message) };
  return {
    root, game, bundle, processor, logger, warnings,
    source: name => path.join(game, ...name.split('/')),
    writeSources(active, declined) {
      fs.writeFileSync(this.source(ACTIVE_SOURCE), active);
      fs.writeFileSync(this.source(DECLINED_SOURCE), declined);
    },
    cache: () => path.join(root, 'cache'),
    bundledFile(record) { return path.join(bundle, ...record.file.split('/')); },
    cleanup() { fs.rmSync(root, { recursive: true, force: true }); },
  };
}

async function run(f, descriptors, extra = {}) {
  const result = await prepareGameAssets({ gameRoot: f.game, cacheRoot: f.cache(),
    native: { assets: { ...preparationLocks(), compressPortArtifact: bytes => Buffer.from(bytes),
      decompressPortArtifact: bytes => Buffer.from(bytes) } },
    images: false, maps: false, bundleRoot: f.bundle, portDescriptors: descriptors, logger: f.logger, ...extra });
  result.releaseCacheLease?.();
  return result;
}

test('a processor decline is discarded if the source changes during generation', async () => {
  const f = fixture();
  f.writeSources('active-input', 'declined-input');
  fs.writeFileSync(f.processor, PROCESSOR_TEXT.replace('generate() { return null; }',
    `generate() {
      require('node:fs').appendFileSync(${JSON.stringify(f.source(DECLINED_SOURCE))}, 'changed');
      return null;
    }`));
  const descriptors = buildPortPreparation({ gameRoot: f.game, bundleRoot: f.bundle, processors: [f.processor] });
  const result = await run(f, descriptors);
  assert.equal(result.outcomeCounts['ordinary-failure'], 1);
  assert.ok(f.warnings.some(message => message.includes('port input changed while preparing')));
  assert.ok(!Object.values(result.records).some(record => record.source === DECLINED_SOURCE));
});

test('bundling declares self-contained processors without generating game data', () => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  const records = buildPortPreparation({ gameRoot: f.game, bundleRoot: f.bundle, processors: [f.processor] });
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].outputs, []);
  assert.equal(verifyPortDescriptor(f.bundle, records).size, 0);
  assert.deepEqual(fs.readdirSync(f.bundle), ['preparation']);
});

test('declared outputs generate through the coordinator and declined inputs remain reusable', async () => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  const records = buildPortPreparation({ gameRoot: f.game, bundleRoot: f.bundle, processors: [f.processor] });
  const first = await run(f, records);
  assert.equal(first.portArtifacts.size, 1);
  const bytes = reader(first.portArtifacts)(PROCESSOR_ID + '/active');
  assert.deepEqual(bytes, Buffer.concat([TRANSFORM_PREFIX, Buffer.from('active-input')]));
  const warm = await run(f, records);
  assert.equal(warm.validation.hashedFiles, 0);
  assert.equal(warm.portArtifacts.size, 1);
  assert.deepEqual(reader(warm.portArtifacts)(PROCESSOR_ID + '/declined'), null);
});

test('valid packaged output is reused and damaged output regenerates locally', async () => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  const records = buildPortPreparation({ gameRoot: f.game, bundleRoot: f.bundle, processors: [f.processor] });
  const expected = Buffer.concat([TRANSFORM_PREFIX, Buffer.from('active-input')]);
  fs.mkdirSync(path.join(f.bundle, 'assets'));
  fs.writeFileSync(path.join(f.bundle, 'assets/active.pma1'), expected);
  const checksum = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  records[0].outputs = [{ id: 'active', source: ACTIVE_SOURCE,
    sourceSha256: checksum(Buffer.from('active-input')), file: 'assets/active.pma1', sha256: checksum(expected) }];
  assert.deepEqual(reader((await run(f, records)).portArtifacts)(PROCESSOR_ID + '/active'), expected);
  fs.writeFileSync(path.join(f.bundle, 'assets/active.pma1'), 'corrupt');
  const recovered = await run(f, records, { cacheRoot: path.join(f.root, 'fresh-cache') });
  assert.deepEqual(reader(recovered.portArtifacts)(PROCESSOR_ID + '/active'), expected);
});

test('processor helper changes rebuild derivations and remain self-contained', async () => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  fs.writeFileSync(path.join(f.root, 'support.cjs'), HELPER_TEXT);
  fs.writeFileSync(f.processor, MULTI_TEXT);
  const native = { assets: { ...preparationLocks() } };
  const options = { native, gameRoot: f.game, cacheRoot: f.cache(), images: false, maps: false,
    adapters: [f.processor], logger: f.logger };
  const first = await prepareGameAssets(options); first.releaseCacheLease();
  assert.equal(reader(first.portArtifacts)('fixture-multi/composed').toString(), 'from-helper:active-input');
  fs.writeFileSync(path.join(f.root, 'support.cjs'), HELPER_TEXT.replace('from-helper:', 'changed:'));
  const second = await prepareGameAssets(options); second.releaseCacheLease();
  assert.equal(reader(second.portArtifacts)('fixture-multi/composed').toString(), 'changed:active-input');
});

test('startup catalog tracks processor changes and repairs damaged artifacts when read', async () => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  const helper = path.join(f.root, 'support.cjs');
  fs.writeFileSync(helper, HELPER_TEXT);
  fs.writeFileSync(f.processor, MULTI_TEXT);
  const assets = { ...preparationLocks(), installPreparedCatalog: entries => ({ accepted: entries.map(entry => entry.source), rejected: [] }),
    installDerivedCatalog() { return { accepted: [], rejected: [] }; } };
  const options = { native: { assets }, gameRoot: f.game, cacheRoot: f.cache(), images: false, maps: false,
    adapters: [f.processor], logger: f.logger, fastStartup: true };
  let cold = await prepareGameAssets(options);
  assert.equal(cold.catalogSaved, true, f.warnings.join('\n'));
  cold.releaseCacheLease();
  let warm = await loadCatalog(options);
  assert.ok(warm);
  warm.releaseCacheLease();
  fs.writeFileSync(helper, HELPER_TEXT.replace('from-helper:', 'changed:'));
  assert.equal(await loadCatalog(options), null, 'a changed helper requires preparation');
  cold = await prepareGameAssets(options);
  assert.equal(cold.catalogSaved, true, f.warnings.join('\n'));
  cold.releaseCacheLease();
  fs.writeFileSync(f.processor, MULTI_TEXT.replace("id: 'composed'", "id: 'composed' /* updated */"));
  assert.equal(await loadCatalog(options), null, 'a changed processor requires preparation');
  cold = await prepareGameAssets(options);
  assert.equal(cold.catalogSaved, true, f.warnings.join('\n'));
  cold.releaseCacheLease();
  warm = await loadCatalog(options);
  const id = 'fixture-multi/composed';
  const file = warm.portArtifacts.get(id);
  assert.equal(reader(warm.portArtifacts, null, { hashes: warm.portArtifactHashes })(id).toString(), 'changed:active-input');
  fs.writeFileSync(file, 'damaged');
  let invalidation;
  assert.equal(reader(warm.portArtifacts, null, { hashes: warm.portArtifactHashes,
    onInvalid: source => { invalidation = warm.invalidate(source); } })(id), null);
  await invalidation;
  warm.releaseCacheLease();
  assert.equal(await loadCatalog(options), null, 'a damaged artifact invalidates the next fast launch');
  const repaired = await prepareGameAssets(options);
  assert.equal(reader(repaired.portArtifacts)(id).toString(), 'changed:active-input');
  repaired.releaseCacheLease();
  fs.writeFileSync(path.join(f.root, 'extra.pmjs-processor.cjs'), REJECTING_PROCESSOR_TEXT);
  assert.equal(await loadCatalog(options), null, 'a newly discovered processor requires preparation');
});

test('processor discovery failures block catalogs until missing helpers are repaired', async () => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  fs.writeFileSync(f.processor, MULTI_TEXT);
  const assets = { ...preparationLocks(), installPreparedCatalog: entries => ({ accepted: entries.map(entry => entry.source), rejected: [] }), installDerivedCatalog() { return { accepted: [], rejected: [] }; } };
  const options = { native: { assets }, gameRoot: f.game, cacheRoot: f.cache(), images: false, maps: false,
    adapters: [f.processor], logger: f.logger, fastStartup: true };
  const failed = await prepareGameAssets(options); failed.releaseCacheLease();
  assert.equal(failed.catalogSaved, false);
  assert.equal(failed.outcomeCounts['ordinary-failure'], 1);
  assert.equal(await loadCatalog(options), null);
  fs.writeFileSync(path.join(f.root, 'support.cjs'), HELPER_TEXT);
  const repaired = await prepareGameAssets(options); repaired.releaseCacheLease();
  assert.equal(repaired.catalogSaved, true);
  assert.equal(reader(repaired.portArtifacts)('fixture-multi/composed').toString(), 'from-helper:active-input');
  const warm = await loadCatalog(options);
  assert.ok(warm);
  warm.releaseCacheLease();
});

test('oversized processor inputs are rejected before hashing or reading their contents', async t => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  const source = f.source(ACTIVE_SOURCE);
  const descriptor = fs.openSync(source, 'r+');
  try { fs.ftruncateSync(descriptor, 128 * 1024 * 1024 + 1); } finally { fs.closeSync(descriptor); }
  const stream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, ...args) => {
    assert.notEqual(file, source, 'the size limit must precede content hashing');
    return stream(file, ...args);
  });
  const result = await run(f, undefined, { adapters: [f.processor] });
  assert.equal(result.outcomeCounts['ordinary-failure'], 1);
  assert.equal(result.portArtifacts.size, 0);
  assert.ok(f.warnings.some(message => message.includes('port input exceeds preparation limit')));
});

test('processor input reads remain bounded if the file grows after hashing', async t => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  const source = f.source(ACTIVE_SOURCE), size = fs.statSync(source).size;
  const open = fs.promises.open;
  let grew = false;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === source) {
      const read = handle.read.bind(handle);
      handle.read = async (buffer, ...rest) => {
        if (buffer.length === size && !grew) { fs.appendFileSync(source, 'changed'); grew = true; }
        return read(buffer, ...rest);
      };
    }
    return handle;
  });
  const result = await run(f, undefined, { adapters: [f.processor] });
  assert.equal(grew, true);
  assert.equal(result.portArtifacts.size, 0);
  assert.equal(result.outcomeCounts['ordinary-failure'], 1);
  assert.ok(f.warnings.some(message => message.includes('port input changed while reading')));
});

test('processor cache identity includes source paths exposed to generate', async t => {
  const f = fixture(t);
  const processor = path.join(f.root, 'path-sensitive.pmjs-processor.cjs');
  fs.writeFileSync(processor, `'use strict'; module.exports = {
    id: 'path-sensitive', version: 1, outputs: [],
    discover({ files }) { return files.filter(source => source.startsWith('sources/')).map(source => ({ id: 'stable', source })); },
    generate(bytes, { source }) { return Buffer.from(source + ':' + bytes.toString()); }
  };`);
  fs.writeFileSync(f.source('sources/a.bin'), 'same');
  const descriptors = buildPortPreparation({ gameRoot: f.game, bundleRoot: f.bundle, processors: [processor] });
  const first = await run(f, descriptors);
  assert.equal(reader(first.portArtifacts)('path-sensitive/stable').toString(), 'sources/a.bin:same');
  fs.renameSync(f.source('sources/a.bin'), f.source('sources/b.bin'));
  const second = await run(f, descriptors);
  assert.equal(reader(second.portArtifacts)('path-sensitive/stable').toString(), 'sources/b.bin:same');
});

test('invalid optional declarations do not discard valid processors', async () => {
  const f = fixture(); f.writeSources('active-input', 'declined-input');
  const records = buildPortPreparation({ gameRoot: f.game, bundleRoot: f.bundle, processors: [f.processor] });
  const result = await run(f, [{ id: 'bad', processor: '../escape.cjs' }, ...records]);
  assert.equal(result.portArtifacts.size, 1);
  assert.ok(f.warnings.some(message => message.includes('invalid optional')));
});

test('source paths and processor helpers cannot escape their declared roots', () => {
  const f = fixture();
  fs.writeFileSync(f.processor, PROCESSOR_TEXT.replace(ACTIVE_SOURCE, '../outside'));
  assert.throws(() => loadProcessor(f.processor), /invalid/);
});

test('warm catalogs validate generated and declined port sources before exposing artifacts', async t => {
  const f = fixture(); f.writeSources('A', 'declined');
  const assets = { ...preparationLocks(), installPreparedCatalog: entries => ({ accepted: entries.map(entry => entry.source), rejected: [] }),
    installDerivedCatalog: () => ({ accepted: [], rejected: [] }) };
  const options = { gameRoot: f.game, cacheRoot: f.cache(), native: { assets }, images: false,
    maps: false, adapters: [f.processor], logger: f.logger, fastStartup: true };
  const cold = await prepareGameAssets(options); cold.releaseCacheLease();
  const stat = fs.promises.stat;
  const statProbe = t.mock.method(fs.promises, 'stat', async (file, options) => {
    const value = await stat(file, options);
    return options?.bigint && file === f.source(ACTIVE_SOURCE) ? { ...value, ino: value.ino + 1n } : value;
  });
  t.mock.method(fs, 'statfsSync', () => ({ type: 0x65735546 }));
  const reads = t.mock.method(fs, 'createReadStream');
  const warm = await loadCatalog(options);
  assert.ok(warm);
  warm.releaseCacheLease();
  assert.equal(reads.mock.callCount(), 0, 'FUSE inode changes do not rehash port dependencies');
  fs.writeFileSync(f.source(ACTIVE_SOURCE), 'B');
  assert.equal(await loadCatalog(options), null);
  statProbe.mock.restore();
  const repaired = await prepareGameAssets(options); repaired.releaseCacheLease();
  assert.equal(reader(repaired.portArtifacts)(PROCESSOR_ID + '/active').toString(), 'fixture-processed:B');
  fs.writeFileSync(f.source(DECLINED_SOURCE), 'changed decline');
  assert.equal(await loadCatalog(options), null);
});

test('warm catalogs repeat port discovery and reject new eligible inputs and changed discovery sources', async () => {
  const f = fixture(); f.writeSources('A', 'declined');
  fs.writeFileSync(f.processor, `module.exports = { id: 'discovered', version: 1,
    discover({files, read}) { const suffix = read('sources/declined.bin').toString();
      return files.filter(name => name.endsWith(suffix)).map(source => ({id: source.split('/').pop().split('.')[0], source})); },
    generate(bytes) { return bytes; } };`);
  fs.writeFileSync(f.source(DECLINED_SOURCE), '.bin');
  const assets = { ...preparationLocks(), installPreparedCatalog: () => ({ accepted: [], rejected: [] }),
    installDerivedCatalog: () => ({ accepted: [], rejected: [] }) };
  const options = { gameRoot: f.game, cacheRoot: f.cache(), native: { assets }, images: false,
    maps: false, adapters: [f.processor], logger: f.logger, fastStartup: true };
  const cold = await prepareGameAssets(options); cold.releaseCacheLease();
  assert.ok(await loadCatalog(options));
  fs.writeFileSync(f.source('sources/new.bin'), 'new');
  assert.equal(await loadCatalog(options), null);
  const repaired = await prepareGameAssets(options); repaired.releaseCacheLease();
  assert.ok(repaired.portArtifacts.has('discovered/new'));
  fs.writeFileSync(f.source(DECLINED_SOURCE), '.other');
  assert.equal(await loadCatalog(options), null);
});

test('runner refresh activates new artifact mappings and verification covers the final configuration', async t => {
  const { createPreparationLifecycle } = require('../runner/preparation/startup.cjs');
  const f = fixture(); f.writeSources('A', 'declined');
  const descriptors = buildPortPreparation({ bundleRoot: f.bundle, processors: [f.processor] });
  const marker = require('../runner/preparation/catalog.cjs').rebuildMarker;
  const storage = new Map([[marker, 'requested-repair']]);
  const assets = { ...preparationLocks(),
    sourcePath: source => f.source(source),
    installPreparedCatalog: () => ({ accepted: [], rejected: [] }),
    installDerivedCatalog: () => ({ accepted: [], rejected: [] }) };
  const native = { assets, pollEvents: () => true, runtime: { oneLoader: {}, memory: { snapshot: () => null } },
    storage: { readText: key => storage.get(key), remove: key => storage.delete(key) } };
  const options = { gameRoot: f.game, saveRoot: path.join(f.root, 'save'), bundleRoot: f.bundle,
    portDescriptors: descriptors, width: 64, height: 64,
    assetPreparation: { enabled: false, maps: false, cacheRoot: f.cache(), pageCodec: 'png', workspaceBytes: 1024 * 1024 } };
  t.mock.method(console, 'log', () => {});
  const lifecycle = createPreparationLifecycle(options, native, null);
  assert.equal(lifecycle.deferred, false);
  await lifecycle.activateInitial();
  const oldReader = assets.portArtifact;
  assert.equal(oldReader(PROCESSOR_ID + '/active').toString(), 'fixture-processed:A');
  assert.equal(storage.get(marker), 'requested-repair');
  fs.writeFileSync(f.source(ACTIVE_SOURCE), 'B');
  await lifecycle.refresh([], { preparationIdentity: crypto.createHash('sha256').update('modded').digest('hex') });
  assert.equal(storage.get(marker), 'requested-repair', 'intermediate passes cannot consume the request');
  assert.equal(assets.portArtifact(PROCESSOR_ID + '/active').toString(), 'fixture-processed:B');
  assert.equal(oldReader(PROCESSOR_ID + '/active').toString(), 'fixture-processed:A', 'live readers retain their old leased files');
  const stateRoot = path.join(f.cache(), 'preparation-v1', crypto.createHash('sha256').update(JSON.stringify(f.game)).digest('hex').slice(0, 16));
  const state = readDatabase(stateRoot).data;
  assert.ok(state.files[f.source(ACTIVE_SOURCE)].hash);
  lifecycle.complete();
  assert.equal(storage.has(marker), false);
  assets.tryAcquirePreparationLock = () => { throw new Error('cache offline'); };
  await lifecycle.refresh([]);
  assert.equal(assets.portArtifact(PROCESSOR_ID + '/active'), null, 'failed refresh exposes ordinary fallback');
});

test('bundled and adapter processors retain eager preparation with OneLoader', () => {
  const { createPreparationLifecycle } = require('../runner/preparation/startup.cjs');
  const f = fixture();
  const native = { runtime: { oneLoader: {} } };
  buildPortPreparation({ bundleRoot: f.bundle, processors: [f.processor] });
  assert.equal(createPreparationLifecycle({ assetPreparation: { enabled: true },
    bundleRoot: f.bundle }, native, null).deferred, false);
  assert.equal(createPreparationLifecycle({ assetPreparation: { enabled: true },
    preparationAdapters: [f.processor] }, native, null).deferred, false);
  assert.equal(createPreparationLifecycle({ assetPreparation: { enabled: true } },
    { runtime: {} }, null).deferred, false);
});

test('bundled processors run at startup with image preparation disabled', async t => {
  const { createPreparationLifecycle } = require('../runner/preparation/startup.cjs');
  const f = fixture(); f.writeSources('A', 'declined');
  buildPortPreparation({ bundleRoot: f.bundle, processors: [f.processor] });
  const assets = { ...preparationLocks(),
    sourcePath: source => f.source(source),
    processImage: () => assert.fail('image preparation is disabled') };
  const native = { assets, pollEvents: () => true, runtime: { oneLoader: {}, memory: { snapshot: () => null } },
    storage: { readText: () => null } };
  const options = { gameRoot: f.game, saveRoot: path.join(f.root, 'save'), bundleRoot: f.bundle,
    assetPreparation: { enabled: false, maps: false, cacheRoot: f.cache(), pageCodec: 'png' } };
  t.mock.method(console, 'log', () => {});
  const lifecycle = createPreparationLifecycle(options, native, null);
  assert.equal(lifecycle.deferred, false);
  await lifecycle.activateInitial();
  assert.equal(assets.portArtifact(PROCESSOR_ID + '/active').toString(), 'fixture-processed:A');
});

test('disabled runner preparation remains disabled during overlay refresh', async () => {
  const { createPreparationLifecycle } = require('../runner/preparation/startup.cjs');
  const native = { runtime: { oneLoader: {} }, assets: { installPrepared: entries => assert.deepEqual(entries, []) } };
  const lifecycle = createPreparationLifecycle({ assetPreparation: { enabled: false } }, native, null);
  assert.equal(lifecycle.deferred, false);
  assert.equal(await lifecycle.activateInitial(), null);
  await lifecycle.refresh(['/unused']);
  assert.equal(native.assets.portArtifact('unused'), null);
});

test('new discovery reads invalidate artifacts even when selected outputs stay the same', async () => {
  const f = fixture(); f.writeSources('A', 'declined');
  fs.writeFileSync(f.processor, `let prefix = '';
    module.exports = { id: 'discovered', version: 1,
      discover({files, read}) { prefix = files.includes('sources/config.txt') ? read('sources/config.txt').toString() : '';
        return [{ id: 'active', source: 'sources/active.bin' }]; },
      generate(bytes) { return Buffer.concat([Buffer.from(prefix), bytes]); } };`);
  const assets = { ...preparationLocks(), installPreparedCatalog: () => ({ accepted: [], rejected: [] }),
    installDerivedCatalog: () => ({ accepted: [], rejected: [] }) };
  const options = { gameRoot: f.game, cacheRoot: f.cache(), native: { assets }, images: false,
    maps: false, adapters: [f.processor], logger: f.logger, fastStartup: true };
  const cold = await prepareGameAssets(options); cold.releaseCacheLease();
  assert.equal(reader(cold.portArtifacts)('discovered/active').toString(), 'A');
  assert.ok(await loadCatalog(options));
  fs.writeFileSync(f.source('sources/config.txt'), 'configured:');
  assert.equal(await loadCatalog(options), null);
  const changed = await prepareGameAssets(options); changed.releaseCacheLease();
  assert.equal(reader(changed.portArtifacts)('discovered/active').toString(), 'configured:A');
});
