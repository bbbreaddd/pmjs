'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { prepareAssets } = require('../../runner/preparation/index.cjs');
const { validDescriptor, pageHeaderMatches } = require('../../runner/preparation/asset-format.cjs');
const { validate } = require('../../runner/config.cjs');
const { temporaryDirectory } = require('../helpers/temp.cjs');
const { PNG, fixture, manifests, cachePath, encryptedFixture, stateFile } = require('./fixtures.cjs');

test('lossless page validation rejects short headers before reading their fields', () => {
  const page = { path: 'page-0.pml4', width: 1, height: 1 };
  const header = Buffer.alloc(32);
  header.write('PML4');
  [1, 1, 1, 4, 1].forEach((value, index) => header.writeUInt32LE(value, 4 + index * 4));
  assert.equal(pageHeaderMatches(header, page, 33), true);
  assert.equal(pageHeaderMatches(null, page, 33), false);
  for (const length of [0, 4, 8, 20, 31]) assert.equal(pageHeaderMatches(header.subarray(0, length), page, 33), false);
  assert.equal(pageHeaderMatches(PNG.subarray(0, 24), { path: 'page-0.png', width: 1, height: 1 }, PNG.length), true);
  assert.equal(pageHeaderMatches(PNG.subarray(0, 23), { path: 'page-0.png', width: 1, height: 1 }, PNG.length), false);
});

function readManifest(f, file) {
  return JSON.parse(fs.readFileSync(stateFile(f))).data.results[path.relative(cachePath(f), path.dirname(file)).split(path.sep).join('/')];
}

function writeManifest(f, file, value) {
  const state = JSON.parse(fs.readFileSync(stateFile(f)));
  state.data.results[path.relative(cachePath(f), path.dirname(file)).split(path.sep).join('/')] = value;
  state.checksum = crypto.createHash('sha256').update(JSON.stringify(state.data)).digest('hex');
  fs.writeFileSync(stateFile(f), JSON.stringify(state));
}

test('default LZ4 replaces PNG preparation, reuses warm pages and permits explicit PNG selection', async () => {
  const f = fixture(), original = f.native.assets.processImage;
  const { pageCodec, ...defaults } = f;
  f.native.assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  f.native.assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const png = await prepareAssets(f);
  const pngFile = manifests(f)[0];
  const pngKey = readManifest(f, pngFile).key;
  assert.equal(png.generated, 1);
  const unavailable = await prepareAssets(defaults);
  assert.equal(unavailable.installed, 0);
  assert.match(f.warnings.at(-1), /LZ4 image preparation is unavailable/);
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.preparationLz4Version = 'lz4-test-v1';
  f.native.assets.processImage = async (...args) => {
    assert.equal(args[5].pageCodec, 'lz4');
    const descriptor = await original(...args);
    descriptor.pages[0].path = 'page-0.pml4';
    const header = Buffer.alloc(32);
    header.write('PML4'); header.writeUInt32LE(1, 4); header.writeUInt32LE(1, 8); header.writeUInt32LE(1, 12);
    header.writeUInt32LE(4, 16); header.writeUInt32LE(5, 20);
    fs.writeFileSync(path.join(args[1], 'page-0.pml4'), Buffer.concat([header, Buffer.from([0x40,255,0,0,255])]));
    fs.unlinkSync(path.join(args[1], 'page-0.png'));
    return descriptor;
  };
  const cold = await prepareAssets(defaults);
  assert.equal(cold.generated, 1);
  assert.equal(cold.entries[0].descriptor.pages[0].path, 'page-0.pml4');
  const lz4File = manifests(f).find(file => readManifest(f, file).descriptor.pages[0].path.endsWith('.pml4'));
  assert.notEqual(readManifest(f, lz4File).key, pngKey);
  const manifest = readManifest(f, lz4File);
  const portablePath = 'assets/images/' + manifest.key + '/page-0.pml4';
  const portableAssetRoot = path.join(f.root, 'portable');
  fs.mkdirSync(path.dirname(path.join(portableAssetRoot, portablePath)), { recursive: true });
  fs.copyFileSync(path.join(path.dirname(lz4File), 'page-0.pml4'), path.join(portableAssetRoot, portablePath));
  const portableIndex = { images: [{ source: f.source, sourceHash: manifest.sourceHash, recipe: null,
    encryptionSettingsSha256: null, descriptor: manifest.descriptor,
    outputs: [{ path: portablePath, hash: manifest.outputs['page-0.pml4'] }] }] };
  const processImage = f.native.assets.processImage;
  f.native.assets.processImage = () => { throw new Error('portable copy should bypass compression'); };
  const copied = await prepareAssets({ ...f, pageCodec: 'lz4', cacheRoot: path.join(f.root, 'copied'), portableIndex, portableAssetRoot });
  assert.equal(copied.indexedPageCopies, 1);
  assert.equal(copied.installed, 1);
  f.native.assets.processImage = processImage;
  const warm = await prepareAssets({ ...defaults, workspaceBytes: 0 });
  assert.equal(warm.generated, 0);
  assert.equal(warm.hits, 1);
  assert.equal(warm.validation.hashedFiles, 0);
  fs.writeFileSync(path.join(path.dirname(lz4File), 'page-0.pml4'), 'damaged');
  const repaired = await prepareAssets({ ...f, pageCodec: 'lz4', verifyHashes: true });
  assert.equal(repaired.generated, 1);
  f.native.assets.preparationLz4Version = 'lz4-test-v2';
  const upgraded = await prepareAssets({ ...f, pageCodec: 'lz4' });
  assert.equal(upgraded.generated, 1);
  f.native.assets.processImage = original;
  const explicitPng = await prepareAssets({ ...defaults, pageCodec: 'png' });
  assert.equal(explicitPng.installed, 1);
  assert.equal(explicitPng.entries[0].descriptor.pages[0].path, 'page-0.png');
  await assert.rejects(prepareAssets({ ...f, pageCodec: 'lz4hc3' }), /pageCodec must be png or lz4/);
});

test('PML4 v3 indexed pages validate and reuse from cache', async () => {
  const f = fixture();
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.preparationLz4Version = 'lz4-test-v3';
  f.native.assets.processImage = async (name, output) => {
    fs.writeFileSync(path.join(output, 'page-0.pml4'), Buffer.concat([
      Buffer.from([0x50, 0x4d, 0x4c, 0x34]), (() => {
        const header = Buffer.alloc(28);
        header.writeUInt32LE(3, 0); header.writeUInt32LE(64, 4); header.writeUInt32LE(64, 8);
        header.writeUInt32LE(4 + 4 + 64 * 64, 12); header.writeUInt32LE(1, 16);
        return header;
      })(), Buffer.from([0])
    ]));
    return { version: 1, width: 1, height: 1, pages: [{ path: 'page-0.pml4', width: 64, height: 64 }],
      cells: [{ rect: [0, 0, 1, 1], crop: [0, 0, 1, 1], fill: [0, 0, 0, 0], page: 0, atlas: [0, 0, 1, 1] }] };
  };
  const cold = await prepareAssets({ ...f, pageCodec: 'lz4' });
  assert.equal(cold.generated, 1);
  const warm = await prepareAssets({ ...f, pageCodec: 'lz4' });
  assert.equal(warm.generated, 0);
  assert.equal(warm.hits, 1);
});

test('portable page metadata never mutates a verified manifest during a checkpoint', async () => {
  const f = fixture();
  let result = await prepareAssets(f);
  result.releaseCacheLease?.();
  const descriptor = structuredClone(result.entries[0].descriptor);
  descriptor.pages[0].storage = { version: 1, width: 1, height: 1, channels: 4,
    paletteBits: 0, source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] };
  const sourceHash = crypto.createHash('sha256').update(PNG).digest('hex');
  f.portableIndex = { images: [{ source: f.source, sourceHash, recipe: null,
    encryptionSettingsSha256: null, descriptor, outputs: [{
      path: 'assets/images/' + 'a'.repeat(64) + '/page-0.png', hash: sourceHash
    }] }] };
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  result = await prepareAssets(f);
  result.releaseCacheLease?.();
  assert.equal(result.generated, 1, 'the added image forces a durable checkpoint');
  result = await prepareAssets(f);
  result.releaseCacheLease?.();
  assert.equal(result.generated, 0);
  assert.equal(result.hits, 2);
  assert.equal(f.jobs, 2);
});

test('invalid coverage and unsafe page paths never install or publish', async () => {
  const f = fixture();
  const original = f.native.assets.processImage;
  f.native.assets.processImage = async (...args) => { const d = await original(...args); d.width = 2; return d; };
  assert.equal((await prepareAssets(f)).fallback, 1);
  f.native.assets.processImage = async (...args) => { const d = await original(...args); d.pages[0].path = '../outside.png'; return d; };
  assert.equal((await prepareAssets(f)).fallback, 1);
  assert.equal(f.installs.at(-1).length, 0);
  assert.deepEqual(fs.readdirSync(path.join(cachePath(f), 'entries')), []);
});

test('uniform RGBA descriptors preserve all channels and reuse without PNG pages', async () => {
  const f = fixture();
  let calls = 0;
  f.native.assets.processImage = async () => {
    calls += 1;
    return { version: 1, width: 1, height: 1, halo: 3, uniform: [42, 17, 8, 0], pages: [], cells: [] };
  };
  const cold = await prepareAssets(f);
  assert.equal(cold.generated, 1);
  assert.equal(cold.cacheBytes, 0);
  assert.deepEqual(cold.entries[0].descriptor.uniform, [42, 17, 8, 0]);
  const warm = await prepareAssets(f);
  assert.equal(warm.hits, 1);
  assert.equal(calls, 1);
});

test('ASTC descriptors validate padded block payloads through the cache and functional-image policy changes its key', async () => {
  const f = fixture();
  f.native.assets.preparationWorkspaceVersion = 1;
  const calls = [];
  f.native.assets.processImage = async (name, output, recipe, input, layout, options) => {
    calls.push([options.allowAstc, options.astcQuality]);
    if (!options.allowAstc) return null;
    const header = Buffer.from([0x13, 0xab, 0xa1, 0x5c, 4, 4, 1, 5, 0, 0, 3, 0, 0, 1, 0, 0]);
    fs.writeFileSync(path.join(output, 'page-0.astc'), Buffer.concat([header, Buffer.alloc(32)]));
    return { version: 1, width: 5, height: 3, halo: 1, compression: 'astc-4x4', cells: [],
      pages: [{ path: 'page-0.astc', width: 5, height: 3 }] };
  };
  const lossless = await prepareAssets(f);
  assert.deepEqual(calls, [[false, 'medium']]);
  assert.equal(lossless.entries.length, 0);
  const enabled = { ...f, astc: { enabled: true } };
  let result = await prepareAssets(enabled);
  assert.equal(result.generated, 1); assert.deepEqual(calls, [[false, 'medium'], [true, 'medium']]);
  result = await prepareAssets(enabled);
  assert.equal(result.hits, 1); assert.equal(calls.length, 2);
  const descriptor = result.entries[0].descriptor;
  await prepareAssets({ ...f, astc: { enabled: true, quality: 'thorough' } });
  assert.deepEqual(calls.at(-1), [true, 'thorough']);
  assert.equal(calls.length, 3);
  await prepareAssets({ ...enabled, losslessPrefixes: ['img/pictures/a'] });
  assert.deepEqual(calls.at(-1), [false, 'medium']);
  const disabled = await prepareAssets(f);
  assert.equal(disabled.entries.some(entry => entry.descriptor?.compression), false);
  await assert.rejects(prepareAssets({ ...f, astc: { quality: 'bad' } }), /assetPreparation.astc/);
  await assert.rejects(prepareAssets({ ...f, astc: { enabled: 'yes' } }), /assetPreparation.astc/);
  assert.equal(validDescriptor(descriptor), true);
  assert.equal(validDescriptor({ ...descriptor, compression: 'other' }), false);
  assert.equal(validDescriptor({ ...descriptor, pages: [{ ...descriptor.pages[0], path: '../page-0.astc' }] }), false);
  await assert.rejects(prepareAssets({ ...f, losslessPrefixes: ['../unsafe'] }), /losslessPrefixes/);
});

test('storage decisions bind to source hashes and survive saved-state reuse', async () => {
  const f = fixture();
  f.native.assets.sourceIdentity = () => 'current-source';
  f.native.assets.installPrepared = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  f.native.assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  f.native.assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  let installed = [];
  f.native.assets.installImageStorage = entries => { installed = entries; return { accepted: entries.map(entry => entry.source), rejected: [] }; };
  const storage = { version: 1, width: 1280, height: 720, channels: 4,
    paletteBits: 8, source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] };
  const portableIndex = { negativeHints: [f.source], images: [{
    source: f.source, sourceHash: crypto.createHash('sha256').update(PNG).digest('hex'),
    recipe: null, encryptionSettingsSha256: null, descriptor: null, outputs: [], storage
  }] };
  const cold = await prepareAssets({ ...f, portableIndex });
  assert.equal(cold.error, undefined);
  assert.equal(f.jobs, 0, 'verified negative layout skips image preparation');
  assert.ok(cold.validation.hashedBytes > 0, 'unverified negative hints cannot authorize storage');
  assert.deepEqual(installed, [{ source: f.source, sourceIdentity: 'current-source',
    backingHash: crypto.createHash('sha256').update(PNG).digest('hex'), storage }]);
  installed = [];
  const warm = await prepareAssets({ ...f, portableIndex });
  assert.equal(warm.validation.hashedFiles, 0);
  assert.deepEqual(installed, cold.storageEntries);
  // Changed content cannot authorize the previously calculated storage decision.
  fs.appendFileSync(path.join(f.gameRoot, f.source), 'changed');
  let rejectCatalog = true;
  f.native.assets.installImageStorage = entries => {
    if (entries.length && rejectCatalog) { rejectCatalog = false; return 0; }
    installed = entries; return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  const changed = await prepareAssets({ ...f, portableIndex });
  assert.equal(changed.error, undefined);
  assert.deepEqual(installed, [], 'changed content cannot reuse the old storage decision');
  assert.equal(f.jobs, 1);
});

for (const engine of ['MV', 'MZ']) test(engine + ' storage decisions bind to the installed plaintext image', async () => {
  const f = encryptedFixture(engine);
  let installed;
  f.native.assets.installImageStorage = entries => { installed = entries; return { accepted: entries.map(entry => entry.source), rejected: [] }; };
  const storage = { version: 1, width: 1, height: 1, channels: 4,
    paletteBits: 0, source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] };
  const portableIndex = { images: [{
    source: f.encryptedImage,
    sourceHash: crypto.createHash('sha256').update(fs.readFileSync(path.join(f.gameRoot, f.encryptedImage))).digest('hex'),
    recipe: null, encryptionSettingsSha256: crypto.createHash('sha256').update(fs.readFileSync(f.systemFile)).digest('hex'),
    descriptor: null, outputs: [], storage
  }] };
  const result = await prepareAssets({ ...f, portableIndex });
  assert.equal(result.error, undefined);
  assert.equal(installed.length, 1);
  assert.equal(installed[0].source, f.source);
  assert.equal(installed[0].sourceIdentity, f.native.assets.sourceIdentity(f.source));
  assert.equal(installed[0].backingHash, crypto.createHash('sha256').update(PNG).digest('hex'),
    'storage recovery verifies plaintext rather than the encrypted source');
});

test('frame page recipes pass through preparation and invalidate the cached layout', async () => {
  const f = fixture();
  const checksum = crypto.createHash('sha256').update(PNG).digest('hex');
  const recipes = [{ source: f.source, sourceHash: checksum, grid: [1, 1], framePages: true }];
  const processor = f.native.assets.processImage;
  const seen = [];
  f.native.assets.processImage = async (...args) => { seen.push(args[2]); return processor(...args); };
  try {
    await prepareAssets({ ...f, recipes });
    await prepareAssets({ ...f, recipes });
    assert.equal(f.jobs, 1);
    assert.equal(seen[0].framePages, true);
    await prepareAssets({ ...f, recipes: [{ ...recipes[0], framePages: false }] });
    assert.equal(f.jobs, 2);
    assert.equal(seen[1].framePages, false);
    const descriptor = JSON.parse(JSON.stringify(f.installs.at(-1)[0].descriptor));
    assert.equal(validDescriptor({ ...descriptor, framePages: 'true' }), false);
    assert.throws(() => validate({ gameRoot: f.gameRoot, assetPreparation: {
      recipes: [{ ...recipes[0], framePages: 4 }] } }), /frame pages recipe/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('texture artifacts participate in cache validation and repair', async () => {
  const f = fixture(), processImage = f.native.assets.processImage;
  f.native.assets.preparationVersion = { processor: 'texture-v1' };
  f.native.assets.processImage = async (...args) => {
    const descriptor = await processImage(...args);
    const bytes = Buffer.alloc(64);
    bytes.write('PMTX'); bytes.writeUInt32LE(1, 4); bytes.writeUInt32LE(1, 12); bytes.writeUInt32LE(1, 16);
    fs.writeFileSync(path.join(args[1], 'texture.pmtx'), bytes);
    return { ...descriptor, framePages: true, textureArtifact: 'texture.pmtx' };
  };
  try {
    const generated = await prepareAssets({ ...f, verifyHashes: true });
    assert.equal(generated.cacheBytes, PNG.length + 64);
    const descriptor = f.installs.at(-1)[0].descriptor;
    assert.equal(descriptor.textureArtifact, 'texture.pmtx');
    assert.equal(validDescriptor({ ...descriptor, textureArtifact: '../texture.pmtx' }), false);
    assert.equal(validDescriptor({ ...descriptor, framePages: false }), false);
    const manifest = readManifest(f, manifests(f)[0]);
    assert.equal(Object.keys(manifest.outputs).length, 2);
    assert.match(manifest.outputs['texture.pmtx'], /^[a-f0-9]{64}$/);
    assert.equal(f.installs.at(-1)[0].textureHash, manifest.outputs['texture.pmtx']);
    await prepareAssets({ ...f, verifyHashes: true });
    assert.equal(f.jobs, 1);
    fs.writeFileSync(path.join(f.installs.at(-1)[0].directory, 'texture.pmtx'), Buffer.alloc(64));
    await prepareAssets({ ...f, verifyHashes: true });
    assert.equal(f.jobs, 2);
    const corruptedFile = manifests(f).find(file => readManifest(f, file).descriptor?.textureArtifact);
    const corruptedManifest = readManifest(f, corruptedFile);
    corruptedManifest.descriptor.cells[0].fill = [255, 0, 0, 255];
    writeManifest(f, corruptedFile, corruptedManifest);
    assert.equal((await prepareAssets(f)).generated, 1);
    assert.equal(f.jobs, 3);
    const repaired = readManifest(f, manifests(f).find(file => readManifest(f, file).descriptor?.textureArtifact));
    const portableAssetRoot = path.join(f.root, 'portable');
    const outputs = Object.entries(repaired.outputs).map(([name, hash]) => {
      const relative = `assets/images/${repaired.key}/${name}`;
      fs.mkdirSync(path.dirname(path.join(portableAssetRoot, relative)), { recursive: true });
      fs.copyFileSync(path.join(f.installs.at(-1)[0].directory, name), path.join(portableAssetRoot, relative));
      return { path: relative, hash };
    });
    const portableIndex = { processor: f.native.assets.preparationVersion, images: [{ source: f.source,
      sourceHash: repaired.sourceHash, recipe: null, encryptionSettingsSha256: null, descriptor: repaired.descriptor, outputs }] };
    const copied = await prepareAssets({ ...f, portableIndex, portableAssetRoot, cacheRoot: path.join(f.root, 'copied') });
    assert.equal(copied.indexedPageCopies, 1);
    assert.equal(copied.cacheBytes, PNG.length + 64);
    assert.equal(f.jobs, 3);
    await prepareAssets({ ...f, portableIndex: { ...portableIndex, processor: { processor: 'old' } },
      portableAssetRoot, cacheRoot: path.join(f.root, 'upgraded') });
    assert.equal(f.jobs, 4);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('old transparent packed pages are rechecked for premultiplied sampling', async () => {
  const f = fixture();
  const { png } = require('../helpers/png.cjs');
  const page = png(5, 5, Buffer.alloc(5 * 5 * 4));
  const descriptor = { version: 1, width: 1, height: 1, halo: 2,
    pages: [{ path: 'page-0.png', width: 5, height: 5 }],
    cells: [{ rect: [0, 0, 1, 1], crop: [0, 0, 1, 1], fill: [255, 255, 255, 0], page: 0, atlas: [2, 2, 1, 1] }] };
  const hash = data => crypto.createHash('sha256').update(data).digest('hex');
  const portableAssetRoot = path.join(f.root, 'portable');
  const relative = `assets/images/${hash(page)}/page-0.png`;
  fs.mkdirSync(path.dirname(path.join(portableAssetRoot, relative)), { recursive: true });
  fs.writeFileSync(path.join(portableAssetRoot, relative), page);
  f.native.assets.preparationVersion = { processor: 'current' };
  let replayedLayout;
  f.native.assets.processImage = async (_source, output, _recipe, _input, layout) => {
    replayedLayout = layout;
    fs.writeFileSync(path.join(output, 'page-0.png'), page);
    return { ...descriptor, safePremultipliedLinearTrimmedSampling: true };
  };
  const portableIndex = { processor: { processor: 'old' }, images: [{ source: f.source,
    sourceHash: hash(PNG), recipe: null, encryptionSettingsSha256: null, descriptor,
    outputs: [{ path: relative, hash: hash(page) }] }] };
  const result = await prepareAssets({ ...f, portableIndex, portableAssetRoot });
  assert.equal(result.indexedPageCopies, 0);
  assert.deepEqual(replayedLayout, descriptor);
  assert.equal(result.entries[0].descriptor.safePremultipliedLinearTrimmedSampling, true);
});

test('local preparation upgrade reuses compatible entries and replays transparent layouts', async () => {
  for (const needsProof of [false, true]) {
    const f = fixture();
    const { png } = require('../helpers/png.cjs');
    const oldVersion = { processor: 'images-v27-auto-texture-chunks-astcenc4.7' };
    const newVersion = { processor: 'images-v28-premultiplied-trimmed-astcenc4.7' };
    f.native.assets.preparationVersion = oldVersion;
    const originalProcess = f.native.assets.processImage;
    let replayedLayout;
    f.native.assets.processImage = async (...args) => {
      const descriptor = await originalProcess(...args);
      fs.writeFileSync(path.join(args[1], 'page-0.png'), png(5, 5, Buffer.alloc(5 * 5 * 4)));
      if (f.native.assets.preparationVersion === newVersion) replayedLayout = args[4];
      return { ...descriptor, halo: 2,
        pages: [{ path: 'page-0.png', width: 5, height: 5 }],
        cells: [{ ...descriptor.cells[0], atlas: [2, 2, 1, 1],
          fill: needsProof ? [255, 255, 255, 0] : [0, 0, 0, 0] }],
        ...(replayedLayout ? { safePremultipliedLinearTrimmedSampling: true } : {}) };
    };
    const old = await prepareAssets(f);
    assert.equal(old.generated, 1);
    f.native.assets.preparationVersion = newVersion;
    const upgraded = await prepareAssets(f);
    assert.equal(upgraded.hits, needsProof ? 0 : 1);
    assert.equal(upgraded.generated, needsProof ? 1 : 0, f.warnings.join('\n'));
    assert.equal(upgraded.installed, 1);
    if (needsProof) {
      assert.deepEqual(replayedLayout, old.entries[0].descriptor);
      assert.equal(upgraded.entries[0].descriptor.safePremultipliedLinearTrimmedSampling, true);
    } else {
      assert.equal(upgraded.entries[0].directory, old.entries[0].directory);
    }
  }
});

test('logical image limits allow tall sources without enlarging physical pages', () => {
  const descriptor = { version: 1, width: 16, height: 16384, halo: 1,
    uniform: [17, 29, 43, 0], pages: [], cells: [] };
  for (const height of [11200, 13488, 16384])
    assert.equal(validDescriptor({ ...descriptor, height }), true);
  assert.equal(validDescriptor({ ...descriptor, height: 16385 }), false);
  assert.equal(validDescriptor({ ...descriptor, width: 2048 }), true, '128 MiB is inclusive');
  assert.equal(validDescriptor({ ...descriptor, width: 2049 }), false, 'decoded size bound is independent of dimension bound');
});

test('PMTX filteredTilePlan replays identical texture.pmtx and falls back on corrupt plan', async t => {
  const addonPath = [process.env.PMJS_NATIVE_ADDON, path.resolve(__dirname, '../../build/dev/pmjs_native.node'), path.resolve(__dirname, '../../build/pmjs_native.node')]
    .find(candidate => candidate && fs.existsSync(candidate));
  if (!addonPath) return t.skip('pmjs_native.node not built');
  const addon = require(addonPath);
  const root = temporaryDirectory('pmjs-filtered-plan-');
  const input = path.join(root, 'sparse.png');
  const width = 1024, height = 1024;
  const rgba = Buffer.alloc(width * height * 4, 0);
  // Populate hidden nonzero RGB with alpha=0 in an empty tile to verify alpha-only empty checks.
  for (let y = 128; y < 144; ++y) {
    for (let x = 128; x < 144; ++x) {
      const i = (y * width + x) * 4;
      rgba[i] = 255; rgba[i + 1] = 128; rgba[i + 2] = 64; rgba[i + 3] = 0;
    }
  }
  // Populate a few non-zero 16x16 tiles (colored + gray) so FilteredTiles wins over Channels.
  for (let y = 0; y < 32; ++y) {
    for (let x = 0; x < 32; ++x) {
      const i = (y * width + x) * 4;
      rgba[i] = (x * 7) & 255; rgba[i + 1] = (y * 11) & 255; rgba[i + 2] = 128; rgba[i + 3] = 255;
    }
  }
  for (let y = 512; y < 544; ++y) {
    for (let x = 512; x < 544; ++x) {
      const i = (y * width + x) * 4;
      rgba[i] = 90; rgba[i + 1] = 90; rgba[i + 2] = 90; rgba[i + 3] = 255;
    }
  }
  const { png } = require('../helpers/png.cjs');
  fs.writeFileSync(input, png(width, height, rgba));
  const stage1 = path.join(root, 'stage1'), stage2 = path.join(root, 'stage2'), stage3 = path.join(root, 'stage3');
  for (const dir of [stage1, stage2, stage3]) fs.mkdirSync(dir, { recursive: true });
  const cold = await addon.assets.processImage('img/pictures/sparse.png', stage1, { grid: [1, 1], framePages: true }, input, null, { allowPalettes: false, exportFilteredTilePlan: true });
  assert.equal(cold.textureArtifact, 'texture.pmtx');
  assert.equal(cold.texturePlan, 'filteredTiles');
  assert.ok(cold.filteredTilePlan && typeof cold.filteredTilePlan.data === 'string');
  assert.equal(validDescriptor(cold), true);

  // Live replay omits filteredTilePlan from the output descriptor while producing identical texture.pmtx.
  const replayed = await addon.assets.processImage('img/pictures/sparse.png', stage2, { grid: [1, 1], framePages: true }, input, cold, { allowPalettes: false });
  assert.equal(replayed.texturePlan, 'filteredTiles');
  assert.equal(replayed.filteredTilePlan, undefined);
  assert.deepEqual(fs.readFileSync(path.join(stage2, 'texture.pmtx')), fs.readFileSync(path.join(stage1, 'texture.pmtx')));

  // Semantically forged but structurally valid plan (non-empty tile marked empty) must be rejected and fall back.
  const zlib = require('node:zlib');
  const rawPlan = Buffer.from(zlib.inflateSync(Buffer.from(cold.filteredTilePlan.data, 'base64')));
  const repCount = cold.filteredTilePlan.rgbaCount + cold.filteredTilePlan.rgCount + cold.filteredTilePlan.rCount;
  const tableOffset = repCount * 4;
  // Tile (0,0) is non-empty; zero its table entry out to forge an omitted tile.
  rawPlan.writeUInt32LE(0, tableOffset);
  const forged = structuredClone(cold);
  forged.filteredTilePlan.data = zlib.deflateSync(rawPlan).toString('base64');
  const stage4 = path.join(root, 'stage4');
  fs.mkdirSync(stage4, { recursive: true });
  const forgedFallback = await addon.assets.processImage('img/pictures/sparse.png', stage4, { grid: [1, 1], framePages: true }, input, forged, { allowPalettes: false });
  assert.equal(forgedFallback.texturePlan, 'filteredTiles');
  assert.deepEqual(fs.readFileSync(path.join(stage4, 'texture.pmtx')), fs.readFileSync(path.join(stage1, 'texture.pmtx')));

  const corrupt = structuredClone(cold);
  corrupt.filteredTilePlan.data = 'AAAA';
  const fallback = await addon.assets.processImage('img/pictures/sparse.png', stage3, { grid: [1, 1], framePages: true }, input, corrupt, { allowPalettes: false });
  assert.equal(fallback.texturePlan, 'filteredTiles');
  assert.deepEqual(fs.readFileSync(path.join(stage3, 'texture.pmtx')), fs.readFileSync(path.join(stage1, 'texture.pmtx')));
});
