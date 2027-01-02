'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { prepareAssets } = require('../../runner/preparation/index.cjs');
const { validDescriptor } = require('../../runner/preparation/asset-format.cjs');
const { PNG, fixture, coarseTimestamp, encryptedFixture } = require('./fixtures.cjs');

test('repairing an encrypted header within a coarse timestamp replaces the failed source hash', async t => {
  const f = encryptedFixture();
  const file = path.join(f.gameRoot, f.encryptedImage);
  const original = fs.readFileSync(file);
  const broken = Buffer.from(original);
  broken[16] ^= 1;
  fs.writeFileSync(file, broken);
  coarseTimestamp(t, file);
  const failed = await prepareAssets(f);
  assert.equal(failed.failedFiles, 1);
  fs.writeFileSync(file, original);
  const repaired = await prepareAssets(f);
  assert.equal(repaired.failedFiles, 0);
  const entry = repaired.decryptedEntries.find(item => item.source === f.encryptedImage);
  assert.equal(entry.sourceHash, crypto.createHash('sha256').update(original).digest('hex'));
});

test('missing encryption configuration remains ordinary unencrypted preparation', async () => {
  const f = fixture();
  const result = await prepareAssets(f);
  assert.equal(result.error, undefined);
  assert.equal(f.jobs, 1);
  assert.deepEqual(f.warnings, []);
});

for (const failure of ['malformed JSON', 'read failure', 'changing source', 'inspection failure', 'audio view settings']) {
  test(`unavailable encryption settings preserve ordinary loading: ${failure}`, async () => {
    const f = fixture();
    fs.mkdirSync(path.join(f.gameRoot, 'data'));
    fs.writeFileSync(path.join(f.gameRoot, 'data/System.json'),
      ['malformed JSON', 'audio view settings'].includes(failure) ? '{' : '{}');
    if (failure === 'audio view settings') f.native.media = { installAudioViews(entries) {
      assert.deepEqual(entries, [], 'invalid settings clear audio views');
    } };
    if (failure === 'read failure') f.native.fs = { readBytes(source) {
      if (source === 'data/System.json') throw new Error('read denied');
      return null;
    } };
    if (failure === 'changing source') {
      let revision = 0;
      f.native.assets.sourceIdentity = () => ++revision;
    }
    if (failure === 'inspection failure') {
      f.native.assets.sourceIdentity = () => { throw new Error('inspection failed'); };
    }
    const result = await prepareAssets(f);
    assert.match(result.error, /cannot read data\/System.json encryption settings/);
    assert.equal(f.jobs, 0);
    assert.equal(result.installed, 0);
    assert.equal(result.decrypted, 0);
    assert.equal(f.warnings.length, 1);
    assert.ok(f.warnings[0].includes(result.error));
  });
}

test('image and audio preparation share their initial encryption settings read', async t => {
  const f = encryptedFixture();
  const readFile = fs.promises.readFile;
  let reads = 0;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (file === f.systemFile) reads++;
    return readFile(file, ...args);
  });
  f.native.media = { installAudioViews: entries => ({ accepted: entries.map(entry => entry.source), rejected: [] }) };
  const prepared = await prepareAssets(f);
  assert.equal(prepared.error, undefined);
  assert.equal(reads, 2, 'read once initially and once to detect changes before audio installation');
});

test('materialized audio survives image processor changes without an image recipe', async () => {
  const f = encryptedFixture();
  fs.rmSync(path.join(f.gameRoot, 'img'), { recursive: true });
  const first = await prepareAssets(f);
  const second = await prepareAssets({ ...f, processorIdentity: { processor: 'revised' }, allowPalettes: true });
  assert.equal(first.decrypted, 1);
  assert.equal(second.generated, 0);
  assert.equal(second.hits, 1);
  assert.equal(second.decryptedEntries[0].file, first.decryptedEntries[0].file);
});

test('a rejected audio view with a valid header retries without discarding the catalog', async () => {
  const f = encryptedFixture();
  fs.rmSync(path.join(f.gameRoot, 'img'), { recursive: true });
  f.native.assets.installPreparedCatalog = f.native.assets.installPrepared;
  f.native.assets.installDerivedCatalog = f.native.assets.installDecrypted;
  let rejected = false;
  f.native.media = { installAudioViews(entries, detailed) {
    assert.equal(detailed, true);
    if (rejected) return { accepted: entries.map(entry => entry.source), rejected: [] };
    rejected = true;
    return { accepted: [], rejected: [{ id: entries[0].source, reason: 'invalid encrypted header' }] };
  } };
  const { prepareGameAssets } = require('../../runner/preparation/index.cjs');
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const options = { ...f, fastStartup: true, allowPartial: true };
  const result = await prepareGameAssets(options);
  result.releaseCacheLease?.();
  assert.equal(result.images.audioViews, 0);
  assert.deepEqual(result.images.audioViewEntries, []);
  assert.deepEqual(result.images.retryAudio, [f.encryptedAudio]);
  assert.equal(result.images.failedFiles, 1);
  assert.equal(result.images.installFailures, 0);
  assert.equal(result.catalogSaved, true);
  assert.equal(result.outcomeCounts['ordinary-failure'], 1);
  assert.ok(f.warnings.some(message => message.includes(f.encryptedAudio) && message.includes('invalid encrypted header')));
  const reuse = await loadCatalog(options);
  assert.equal(reuse.needsImages, true);
  const repaired = await prepareGameAssets({ ...options, reuse });
  repaired.releaseCacheLease();
  assert.equal(repaired.images.audioViews, 1);
  const warm = await loadCatalog(options);
  assert.equal(warm.needsPreparation, false);
  warm.releaseCacheLease();
});

test('an image addition reuses validated audio views and failures until a new track needs checking', async t => {
  const { prepareGameAssets } = require('../../runner/preparation/index.cjs');
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const f = encryptedFixture('MV'), assets = f.native.assets;
  fs.unlinkSync(path.join(f.gameRoot, f.encryptedImage));
  const broken = 'audio/bgm/Broken.rpgmvo';
  fs.writeFileSync(path.join(f.gameRoot, broken), Buffer.alloc(3));
  const calls = [];
  assets.installPreparedCatalog = assets.installPrepared = entries => {
    for (const entry of entries) entry.pageIdentities = ['page-id'];
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  assets.installDerivedCatalog = assets.installDecrypted;
  f.native.media = {
    installAudioViews(entries) {
      calls.push('validate');
      return { accepted: entries.filter(entry => entry.source !== broken).map(entry => entry.source),
        rejected: entries.filter(entry => entry.source === broken).map(entry => ({ id: entry.source.toLowerCase(), reason: 'short' })) };
    },
    installAudioViewCatalog(entries) {
      calls.push('catalog');
      return { accepted: entries.map(entry => entry.source), rejected: [] };
    }
  };
  const options = { ...f, fastStartup: true, allowPartial: true };
  const cold = await prepareGameAssets(options);
  cold.releaseCacheLease();
  assert.equal(cold.images.ordinaryFailures[0].source, broken);
  const stats = t.mock.method(fs.promises, 'stat');
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/new.png'), PNG);
  const added = await prepareGameAssets({ ...options, reuse: await loadCatalog(options) });
  added.releaseCacheLease();
  assert.equal(added.catalogSaved, true);
  assert.equal(added.images.audioViews, 1);
  assert.equal(added.images.ordinaryFailures[0].source, broken);
  assert.deepEqual(calls, ['validate', 'catalog']);
  assert.ok(!stats.mock.calls.some(call => call.arguments[0] === path.join(f.gameRoot, f.encryptedAudio)));
  fs.writeFileSync(path.join(f.gameRoot, 'audio/bgm/new.rpgmvo'), f.encrypt(f.audio));
  const updated = await prepareGameAssets({ ...options, reuse: await loadCatalog(options) });
  updated.releaseCacheLease();
  assert.equal(updated.images.audioViews, 2);
  assert.deepEqual(calls, ['validate', 'catalog', 'validate']);
});

test('only reusable direct encrypted pages can defer ambiguous source checks', async t => {
  const f = encryptedFixture('MV');
  fs.rmSync(path.join(f.gameRoot, 'audio'), { recursive: true });
  const file = path.join(f.gameRoot, f.encryptedImage);
  coarseTimestamp(t, file);
  f.native.assets.encryptedImagePreparation = true;
  f.native.assets.processImage = fixture().native.assets.processImage;
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.alloc(original.length));
  const broken = await prepareAssets(f);
  assert.equal(broken.ordinaryFailures[0].source, f.encryptedImage);
  fs.writeFileSync(file, original);
  const first = await prepareAssets(f);
  const reused = await prepareAssets(f);
  assert.equal(reused.hits, 1);
  assert.equal(reused.validation.hashedBytesByCategory.source || 0, 0);
  const edited = fs.readFileSync(file);
  edited[edited.length - 1] ^= 1;
  fs.writeFileSync(file, edited);
  fs.unlinkSync(path.join(first.entries[0].directory, 'page-0.png'));
  const repaired = await prepareAssets(f);
  assert.equal(repaired.generated, 1);
  assert.equal(repaired.entries[0].backingHash, crypto.createHash('sha256').update(edited).digest('hex'));
  const verified = await prepareAssets({ ...f, verifyHashes: true });
  assert.equal(verified.validation.hashedBytesByCategory.source, edited.length);
});

for (const engine of ['MV', 'MZ']) test(engine + ' audio views prepare without materializing or hashing the audio payload', async () => {
  const f = encryptedFixture(engine);
  fs.rmSync(path.join(f.gameRoot, 'img'), { recursive: true });
  const installed = [];
  f.native.media = { installAudioViews(entries) { installed.push(entries); return { accepted: entries.map(entry => entry.source), rejected: [] }; } };
  f.native.assets.installPreparedCatalog = () => ({ accepted: [], rejected: [] });
  f.native.assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const cold = await prepareAssets(f);
  assert.equal(cold.error, undefined);
  assert.equal(cold.total, 1);
  assert.equal(cold.audioViews, 1);
  assert.equal(cold.generated, 0);
  assert.equal(cold.decrypted, 0);
  assert.equal(cold.cacheBytes, 0);
  assert.equal(cold.validation.hashedBytesByCategory.source || 0, 0);
  assert.equal(installed.at(-1)[0].source, f.encryptedAudio);
  const warm = await prepareAssets(f);
  assert.equal(warm.validation.hashedFiles, 0);
  assert.equal(warm.audioViews, 1);
  const system = JSON.parse(fs.readFileSync(f.systemFile));
  system.hasEncryptedAudio = false;
  fs.writeFileSync(f.systemFile, JSON.stringify(system));
  const changed = await prepareAssets(f);
  assert.equal(changed.audioViews, 0);
  assert.equal(installed.at(-1).length, 0);
});

test('uppercase Audio inventory paths retain encrypted audio view preparation', async () => {
  const f = encryptedFixture();
  fs.renameSync(path.join(f.gameRoot, 'audio'), path.join(f.gameRoot, 'Audio'));
  f.encryptedAudio = f.encryptedAudio.replace(/^audio\//, 'Audio/');
  fs.rmSync(path.join(f.gameRoot, 'img'), { recursive: true });
  const installed = [];
  f.native.media = { installAudioViews(entries) { installed.push(entries); return { accepted: entries.map(entry => entry.source), rejected: [] }; } };
  const result = await prepareAssets(f);
  assert.equal(result.audioViews, 1);
  assert.equal(installed.at(-1)[0].source, f.encryptedAudio);
});

for (const engine of ['MV', 'MZ']) test(engine + ' default audio views replace materialized audio while retaining prepared images', async () => {
  const f = encryptedFixture(engine);
  const legacy = await prepareAssets(f);
  assert.equal(legacy.decrypted, 2);
  const oldAudio = legacy.decryptedEntries.find(entry => entry.source === f.encryptedAudio).file;
  let views = [];
  f.native.media = { installAudioViews(entries) { views = entries; return { accepted: entries.map(entry => entry.source), rejected: [] }; } };
  f.native.assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  f.native.assets.installDerivedCatalog = entries => f.native.assets.installDecrypted(entries);
  const upgraded = await prepareAssets(f);
  assert.equal(upgraded.error, undefined);
  assert.equal(upgraded.generated, 0, 'existing image cache is retained');
  assert.equal(upgraded.decrypted, 1);
  assert.equal(upgraded.installed, 1);
  assert.equal(upgraded.audioViews, 1);
  assert.equal(fs.existsSync(oldAudio), true, 'prior audio readers remain protected until asset-store teardown');
  assert.equal(views[0].source, f.encryptedAudio);
  const warm = await prepareAssets(f);
  assert.equal(warm.validation.hashedFiles, 0);
  assert.equal(warm.audioViews, 1);
  assert.equal(warm.decrypted, 1);
  fs.rmSync(path.join(f.gameRoot, 'img'), { recursive: true });
  fs.rmSync(path.join(f.gameRoot, 'audio'), { recursive: true });
  await prepareAssets({ ...f, verifyHashes: true });
  assert.deepEqual(views, [], 'successful empty preparation clears audio registrations');
});

test('audio view registrations and counts clear after installation failure or cancellation', async () => {
  for (const fail of [true, false]) {
    const f = encryptedFixture();
    fs.rmSync(path.join(f.gameRoot, 'img'), { recursive: true });
    let views = [], cancel = false;
    f.native.media = { installAudioViews(entries) { views = entries; return { accepted: entries.map(entry => entry.source), rejected: [] }; } };
    if (fail) {
      let first = true;
      f.native.assets.installPrepared = () => { if (first) { first = false; throw new Error('install failed'); } };
    }
    const result = await prepareAssets({ ...f, shouldCancel: () => cancel,
      onProgress(progress) { if (!fail && progress.phase === 'cleanup') cancel = true; } });
    assert.equal(result.audioViews, 0);
    assert.equal(views.length, 0);
    if (fail) assert.match(result.error, /install failed/);
    else assert.equal(result.cancelled, true);
  }
});

test('audio view preparation retains a mapping when a plaintext original takes precedence', async () => {
  const f = encryptedFixture();
  fs.rmSync(path.join(f.gameRoot, 'img'), { recursive: true });
  fs.writeFileSync(path.join(f.gameRoot, 'audio/bgm/theme.ogg'), f.audio);
  f.native.media = { installAudioViews(entries) { return { accepted: entries.map(entry => entry.source), rejected: [] }; } };
  const result = await prepareAssets(f);
  assert.equal(result.audioViews, 1);
  assert.equal(result.decrypted, 0);
  assert.equal(result.error, undefined);
});

test('encrypted character index decisions use the recipe found after decryption', async () => {
  const f = encryptedFixture('MV');
  const source = 'img/characters/$indexed.rpgmvp';
  const logicalSource = 'img/characters/$indexed.png';
  fs.mkdirSync(path.join(f.gameRoot, 'img/characters'), { recursive: true });
  fs.renameSync(path.join(f.gameRoot, f.encryptedImage), path.join(f.gameRoot, source));
  const png = Buffer.from(PNG);
  png.writeUInt32BE(3, 16); png.writeUInt32BE(4, 20);
  const encrypted = f.encrypt(png);
  fs.writeFileSync(path.join(f.gameRoot, source), encrypted);
  const sourceHash = crypto.createHash('sha256').update(encrypted).digest('hex');
  const settingsHash = crypto.createHash('sha256').update(fs.readFileSync(f.systemFile)).digest('hex');
  let calls = 0;
  f.native.assets.processImage = async () => { ++calls; return null; };
  const result = await prepareAssets({ ...f, portableIndex: { images: [{ source, sourceHash,
    recipe: { source: logicalSource, sourceHash, grid: [3, 4] },
    encryptionSettingsSha256: settingsHash, descriptor: null, outputs: [] }] } });
  assert.equal(result.indexedNegative, 1);
  assert.equal(result.decrypted, 2);
  assert.equal(calls, 0);
});

for (const engine of ['MV', 'MZ']) {
  test(engine + ': unchanged hard-linked encryption inputs refresh identities while changed settings refuse installation', async () => {
    for (const changeContent of [false,true]) {
      const f = encryptedFixture(engine), processImage = f.native.assets.processImage;
      f.native.assets.processImage = async (...args) => {
        const descriptor = await processImage(...args);
        fs.linkSync(f.systemFile, path.join(f.root,'system-link.json'));
        fs.linkSync(path.join(f.gameRoot,f.encryptedImage),path.join(f.root,'image-link'));
        if (changeContent) fs.writeFileSync(f.systemFile, JSON.stringify({hasEncryptedImages:true,
          hasEncryptedAudio:true,encryptionKey:'ff'.repeat(16)}));
        return descriptor;
      };
      const result = await prepareAssets(f);
      assert.equal(result.decrypted,changeContent?0:2);
      assert.equal(f.native.assets.hasDecrypted(f.source),!changeContent);
      if (!changeContent) assert.deepEqual(fs.readFileSync(f.native.assets.sourcePath(f.source)),PNG);
    }
  });

  test(engine + ': encrypted extension case preserves logical source naming', async () => {
    const f = encryptedFixture(engine);
    for (const source of [f.encryptedImage, f.encryptedAudio]) {
      fs.renameSync(path.join(f.gameRoot, source),
        path.join(f.gameRoot, source.replace(/\.[^.]+$/, extension => extension.toUpperCase())));
    }
    const result = await prepareAssets(f);
    assert.equal(result.decrypted, 2);
    const image = engine === 'MV' ? f.source : f.source.replace(/\.png$/, '.PNG');
    const audio = 'audio/bgm/theme.' + (engine === 'MV' ? 'ogg' : 'OGG');
    assert.equal(result.entries[0].source, image);
    assert.deepEqual(fs.readFileSync(f.native.assets.sourcePath(image)), PNG);
    assert.deepEqual(fs.readFileSync(f.native.assets.sourcePath(audio)), f.audio);
  });

  test(engine + ': encrypted images and audio prepare once, preserve plaintext bytes and reuse on warm launch', async () => {
    const f = encryptedFixture(engine);
    const originals = [f.encryptedImage, f.encryptedAudio, 'data/System.json']
      .map(source => [source, fs.readFileSync(path.join(f.gameRoot, source))]);
    const cold = await prepareAssets(f);
    assert.equal(cold.generated, 2);
    assert.equal(cold.decrypted, 2);
    assert.equal(cold.fallback, 0);
    assert.equal(cold.installed, 1);
    assert.equal(f.jobs, 1);
    assert.deepEqual(fs.readFileSync(f.native.assets.sourcePath('img/pictures/a.png')), PNG);
    assert.deepEqual(fs.readFileSync(f.native.assets.sourcePath('audio/bgm/theme.ogg')), f.audio);
    const warm = await prepareAssets(f);
    assert.equal(warm.generated, 0);
    assert.equal(warm.hits, 2);
    assert.equal(warm.negativeHits, 0);
    assert.equal(warm.decrypted, 2);
    assert.equal(f.jobs, 1);
    for (const [source, bytes] of originals) assert.deepEqual(fs.readFileSync(path.join(f.gameRoot, source)), bytes);
  });

  test(engine + ': changing one encryption flag retains the other media type', async () => {
    for (const [flag, remove] of [['hasEncryptedAudio', 'encryptedAudio'], ['hasEncryptedImages', 'encryptedImage']]) {
      const f = encryptedFixture(engine);
      fs.unlinkSync(path.join(f.gameRoot, f[remove]));
      const cold = await prepareAssets(f);
      assert.equal(cold.generated, 1);
      fs.writeFileSync(f.systemFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(f.systemFile)), [flag]: false }));
      const warm = await prepareAssets(f);
      assert.equal(warm.hits, 1);
      assert.equal(warm.generated, 0);
    }
  });

  test(engine + ': decrypted media corruption regenerates only its source; key changes never reuse stale output', async () => {
    const f = encryptedFixture(engine);
    const cold = await prepareAssets(f);
    fs.appendFileSync(f.systemFile, '\n');
    const reformatted = await prepareAssets(f);
    assert.equal(reformatted.generated, 0);
    assert.equal(reformatted.hits, 2);
    assert.equal(reformatted.decrypted, 2);
    fs.appendFileSync(cold.decryptedEntries.find(entry => entry.source.startsWith('audio/')).file, 'corrupt');
    const repaired = await prepareAssets(f);
    assert.equal(repaired.generated, 1);
    assert.equal(repaired.hits, 1);
    const settings = JSON.parse(fs.readFileSync(f.systemFile));
    settings.encryptionKey = 'ff'.repeat(16);
    fs.writeFileSync(f.systemFile, JSON.stringify(settings));
    const changed = await prepareAssets(f);
    assert.equal(changed.hits, 0);
    assert.equal(changed.decrypted, 0);
    assert.equal(changed.fallback, 2);
    assert.equal(f.native.assets.hasDecrypted('img/pictures/a.png'), false);
  });

  test(engine + ': encrypted ordinary images still get a plaintext cache when compact preparation is unnecessary', async () => {
    const f = encryptedFixture(engine);
    f.native.assets.processImage = async () => null;
    const cold = await prepareAssets(f);
    assert.equal(cold.decrypted, 2);
    assert.equal(cold.installed, 0);
    assert.equal(cold.fallback, 0);
    const warm = await prepareAssets(f);
    assert.equal(warm.hits, 2);
    assert.equal(warm.negativeHits, 0);
  });

  test(engine + ': truncated or invalid encrypted headers fall back independently of valid audio', async () => {
    for (const bytes of [Buffer.alloc(8), Buffer.alloc(64)]) {
      const f = encryptedFixture(engine);
      fs.writeFileSync(path.join(f.gameRoot, f.encryptedImage), bytes);
      const result = await prepareAssets(f);
      assert.equal(result.decrypted, 1);
      assert.equal(result.fallback, 1);
      assert.equal(result.ordinaryFailures[0].source, f.encryptedImage);
      assert.equal(f.native.assets.hasDecrypted('img/pictures/a.png'), false);
      assert.equal(f.native.assets.hasDecrypted('audio/bgm/theme.ogg'), true);
      assert.equal(f.jobs, 0);
    }
  });

  test(engine + ': WAV bytes with an ogg extension retain their exact data and logical filename', async () => {
    const f = encryptedFixture(engine);
    const wav = Buffer.alloc(44); wav.write('RIFF'); wav.write('WAVE', 8);
    fs.writeFileSync(path.join(f.gameRoot, f.encryptedAudio), f.encrypt(wav));
    const result = await prepareAssets(f);
    assert.equal(result.decrypted, 2);
    assert.deepEqual(fs.readFileSync(f.native.assets.sourcePath('audio/bgm/theme.ogg')), wav);
  });

  test(engine + ': cancelling encrypted preparation publishes no plaintext aliases or prepared images', async () => {
    const f = encryptedFixture(engine);
    let cancel = false;
    const result = await prepareAssets({ ...f, shouldCancel: () => cancel,
      onProgress(progress) { if (progress.completed === 1) cancel = true; } });
    assert.equal(result.cancelled, true);
    assert.equal(result.decrypted, 0);
    assert.equal(f.installs.length, 0);
    assert.equal(f.native.assets.hasDecrypted('img/pictures/a.png'), false);
  });
}

test('MV M4A detection keeps the logical extension and validates the decrypted media header', async () => {
  const f = encryptedFixture('MV');
  const m4a = Buffer.alloc(32); m4a.writeUInt32BE(24); m4a.write('ftypM4A ', 4);
  const source = 'audio/bgm/theme.rpgmvm';
  fs.writeFileSync(path.join(f.gameRoot, source), f.encrypt(m4a));
  const cold = await prepareAssets(f);
  assert.equal(cold.total, 3);
  assert.equal(cold.decrypted, 3);
  assert.deepEqual(fs.readFileSync(f.native.assets.sourcePath('audio/bgm/theme.m4a')), m4a);
  const warm = await prepareAssets(f);
  assert.equal(warm.hits, 3);
  assert.equal(warm.generated, 0);
  fs.writeFileSync(path.join(f.gameRoot, source), f.encrypt(f.audio));
  const invalid = await prepareAssets(f);
  assert.equal(invalid.decrypted, 2);
  assert.equal(invalid.fallback, 1);
  assert.equal(f.native.assets.hasDecrypted('audio/bgm/theme.m4a'), false);
});

test('MV encryption flags gate preparation and existing plaintext images take precedence', async () => {
  const f = encryptedFixture('MV');
  const settings = JSON.parse(fs.readFileSync(f.systemFile));
  settings.hasEncryptedImages = false;
  fs.writeFileSync(f.systemFile, JSON.stringify(settings));
  const disabled = await prepareAssets(f);
  assert.equal(disabled.total, 2);
  assert.equal(disabled.decrypted, 1);
  assert.equal(disabled.fallback, 1);
  assert.equal(f.native.assets.hasDecrypted(f.source), false);
  settings.hasEncryptedImages = true;
  fs.writeFileSync(f.systemFile, JSON.stringify(settings));
  fs.writeFileSync(path.join(f.gameRoot, f.source), PNG);
  f.native.assets.processImage = async () => null;
  const plaintext = await prepareAssets(f);
  assert.equal(plaintext.total, 3);
  assert.equal(plaintext.decrypted, 1);
  assert.equal(f.native.assets.hasDecrypted(f.source), false);
  assert.deepEqual(fs.readFileSync(f.native.assets.sourcePath(f.source)), PNG);
});

for (const engine of ['MV', 'MZ']) {
  test(engine + ': filename grids are recognized after image decryption', async () => {
    const f = encryptedFixture(engine);
    const source = 'img/pictures/animation[2x2].' + (engine === 'MV' ? 'rpgmvp' : 'png_');
    fs.renameSync(path.join(f.gameRoot, f.encryptedImage), path.join(f.gameRoot, source));
    const png = Buffer.from(PNG); png.writeUInt32BE(8, 16); png.writeUInt32BE(8, 20);
    fs.writeFileSync(path.join(f.gameRoot, source), f.encrypt(png));
    let observed;
    f.native.assets.processImage = async (_source, _output, recipe) => { observed = recipe.grid; return null; };
    const result = await prepareAssets(f);
    assert.deepEqual(observed, [2, 2]);
    assert.equal(result.decrypted, 2);
  });
}

test('portable image lookup keeps ordered candidates for the same source', async () => {
  const f = fixture();
  const sourceHash = crypto.createHash('sha256').update(PNG).digest('hex');
  const matching = { source: f.source, sourceHash, recipe: null,
    encryptionSettingsSha256: null, descriptor: null, outputs: [] };
  const result = await prepareAssets({ ...f, portableAssetRoot: f.root, portableIndex: { images: [
    { ...matching, source: 'img/unrelated.png' },
    { ...matching, sourceHash: '0'.repeat(64) },
    matching,
    { ...matching, get descriptor() { throw new Error('later duplicate must not be inspected'); } }
  ] } });
  assert.equal(result.indexedNegative, 1);
  assert.equal(f.jobs, 0);
});

test('encrypted media keeps JPEG and MP3 content despite PNG and OGG filename extensions', async () => {
  for (const signature of [Buffer.from('ID3'), Buffer.from([0xff, 0xfb, 0x90, 0x44])]) {
    const f = encryptedFixture('MV');
    const image = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.alloc(28)]);
    const audio = Buffer.concat([signature, Buffer.alloc(32)]);
    fs.writeFileSync(path.join(f.gameRoot, f.encryptedImage), f.encrypt(image));
    fs.writeFileSync(path.join(f.gameRoot, f.encryptedAudio), f.encrypt(audio));
    f.native.assets.encryptedImagePreparation = true;
    f.native.assets.processImage = async () => assert.fail('JPEG must bypass PNG preparation');
    const result = await prepareAssets(f);
    assert.equal(result.failedFiles, 0);
    assert.equal(result.decryptedEntries.length, 2);
    assert.deepEqual(fs.readFileSync(result.decryptedEntries.find(entry => entry.source === f.encryptedImage).file), image);
    assert.deepEqual(fs.readFileSync(result.decryptedEntries.find(entry => entry.source === f.encryptedAudio).file), audio);
  }
});

test('encryptedImagePreparation processes encrypted PNGs directly without materializing decrypted files', async t => {
  const addonPath = [process.env.PMJS_NATIVE_ADDON, path.resolve(__dirname, '../../build/dev/pmjs_native.node'), path.resolve(__dirname, '../../build/pmjs_native.node')]
    .find(candidate => candidate && fs.existsSync(candidate));
  if (!addonPath) return t.skip('pmjs_native.node not built');
  const addon = require(addonPath);
  assert.equal(addon.assets.encryptedImagePreparation, true);
  const f = encryptedFixture('MV');
  fs.rmSync(path.join(f.gameRoot, 'audio'), { recursive: true });
  const { png } = require('../helpers/png.cjs');
  const width = 256, height = 256;
  const rgba = Buffer.alloc(width * height * 4, 0);
  for (let y = 0; y < 64; ++y) {
    for (let x = 0; x < 64; ++x) {
      const i = (y * width + x) * 4;
      rgba[i] = (x * 7) & 255; rgba[i + 1] = (y * 11) & 255; rgba[i + 2] = 180; rgba[i + 3] = 255;
    }
  }
  const plainPng = png(width, height, rgba);
  const plainFile = path.join(f.root, 'plain.png');
  fs.writeFileSync(plainFile, plainPng);
  fs.writeFileSync(path.join(f.gameRoot, f.encryptedImage), f.encrypt(plainPng));

  const plainStage = path.join(f.root, 'plain-stage');
  const encStage = path.join(f.root, 'enc-stage');
  fs.mkdirSync(plainStage, { recursive: true });
  fs.mkdirSync(encStage, { recursive: true });
  const plainDesc = await addon.assets.processImage('img/pictures/hero.png', plainStage, { grid: [1, 1], framePages: false }, plainFile, null, {});
  const encDesc = await addon.assets.processImage(f.encryptedImage, encStage, { grid: [1, 1], framePages: false }, path.join(f.gameRoot, f.encryptedImage), null, { encryptionKey: Buffer.from('00112233445566778899aabbccddeeff', 'hex') });
  assert.deepEqual(encDesc, plainDesc);
  assert.deepEqual(fs.readFileSync(path.join(encStage, 'page-0.png')), fs.readFileSync(path.join(plainStage, 'page-0.png')));

  f.native.assets.encryptedImagePreparation = true;
  f.native.assets.preparationWorkspaceVersion = addon.assets.preparationWorkspaceVersion;
  f.native.assets.preparationLz4Version = addon.assets.preparationLz4Version;
  f.native.assets.processImage = addon.assets.processImage;
  const result = await prepareAssets(f);
  assert.equal(result.error, undefined);
  assert.equal(result.failedFiles, 0);
  assert.equal(result.decrypted, 0);
  assert.equal(result.decryptedEntries.length, 0);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].source, f.encryptedImage);
  assert.equal(result.entries[0].decryptedFile, undefined);
  assert.equal(validDescriptor(result.entries[0].descriptor), true);
});

test('a picture addition preserves encrypted media and repairs damaged decrypted output', async () => {
  const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
  const { prepareGameAssets } = require('../../runner/preparation/index.cjs');
  const f = encryptedFixture('MV'), assets = f.native.assets;
  const install = assets.installDecrypted;
  assets.installDerivedCatalog = assets.installDecrypted = entries => {
    for (const entry of entries) entry.fileIdentity = 'fixture';
    return install(entries);
  };
  assets.installPreparedCatalog = assets.installPrepared = entries => {
    for (const entry of entries) entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  const options = { ...f, fastStartup: true, allowPartial: true, maps: false };
  const cold = await prepareGameAssets(options);
  cold.releaseCacheLease();
  assert.ok(cold.images.decryptedEntries.length);
  const picture = path.join(f.gameRoot, 'img/pictures/new.png');
  fs.writeFileSync(picture, PNG);
  const reuse = await loadCatalog(options);
  assert.ok(reuse?.needsImages);
  const added = await prepareGameAssets({ ...options, reuse });
  added.releaseCacheLease();
  assert.equal(added.catalogSaved, true);
  assert.equal(added.images.generated, 1);
  assert.equal(added.images.decrypted, cold.images.decrypted);
  const audio = added.images.decryptedEntries.find(e => e.source === f.encryptedAudio);
  fs.writeFileSync(audio.file, Buffer.alloc(f.audio.length));
  fs.unlinkSync(picture);
  const removed = await prepareGameAssets({ ...options, reuse: await loadCatalog(options) });
  removed.releaseCacheLease();
  assert.equal(removed.images.generated, 1);
  assert.deepEqual(fs.readFileSync(removed.images.decryptedEntries.find(e => e.source === f.encryptedAudio).file), f.audio);
  assert.equal(removed.images.installed, cold.images.installed);
  const warm = await loadCatalog(options);
  assert.equal(warm.needsPreparation, false);
  warm.releaseCacheLease();
});
