'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { prepareAssets } = require('../../runner/preparation/index.cjs');
const { automaticRecipe } = require('../../runner/preparation/recipes/image.cjs');
const { acquireLock } = require('../../runner/preparation/lifetime.cjs');
const { PNG, fixture, coarseTimestamp, manifests, cachePath, encryptedFixture } = require('./fixtures.cjs');

test('short PNG recipe headers use ordinary decode fallback without dimension read errors', async () => {
  const f = fixture();
  const source = PNG.subarray(0, 23);
  fs.writeFileSync(path.join(f.gameRoot, f.source), source);
  let calls = 0;
  f.native.assets.processImage = async () => { calls++; throw new Error('decoder rejected short PNG'); };
  const recipes = [{ source: f.source, sourceHash: crypto.createHash('sha256').update(source).digest('hex'), grid: [1, 1] }];
  const result = await prepareAssets({ ...f, recipes });
  assert.equal(calls, 1);
  assert.equal(result.fallback, 1);
  assert.ok(f.warnings.some(message => message.includes('decoder rejected short PNG')));
  assert.equal(f.warnings.some(message => /out.of.range|bounds|offset/i.test(message)), false);
});

function assertProgress(progress, result, terminalPhase) {
  progress = progress.filter(value => value.phase !== 'wait' || value.total !== 0);
  assert.equal(progress[0].phase, 'discover');
  assert.equal(progress[0].completed, 0);
  assert.equal(progress[0].sourceBytes, 0);
  assert.deepEqual(progress.filter(p => p.terminal).map(p => p.phase), [terminalPhase]);
  const terminal = progress.at(-1);
  assert.equal(terminal.phase, terminalPhase);
  assert.equal(terminal.source, '');
  for (const field of ['completed', 'total', 'generated', 'hits', 'fallback', 'sourceBytes']) {
    assert.equal(terminal[field], result[field], field);
  }
  for (let i = 0; i < progress.length; ++i) {
    const value = progress[i];
    assert.equal(value.remaining, value.total - value.completed);
    assert.ok(Number.isFinite(value.elapsedMs) && value.elapsedMs >= 0);
    if (i) assert.ok(value.elapsedMs >= progress[i - 1].elapsedMs);
  }
}

test('first preparation installs logical backing; unchanged launch reuses verified content without transforms', async () => {
  const f = fixture();
  const processImage = f.native.assets.processImage;
  f.native.assets.preparationWorkspaceVersion = 1;
  f.native.assets.processImage = async (...args) => {
    assert.deepEqual(args[5], { workspaceBytes: 256 * 1024 * 1024, allowPalettes: false, allowAstc: false, astcQuality: 'medium' });
    return processImage(...args);
  };
  const progress = [];
  const first = await prepareAssets({ ...f, onProgress: value => progress.push(value) });
  assert.equal(first.generated, 1);
  assert.equal(first.entries[0].source, f.source);
  assert.equal(first.entries[0].sourceHash, crypto.createHash('sha256').update(PNG).digest('hex'));
  assert.equal(first.completed, 1);
  assert.equal(first.cacheBytes, PNG.length);
  assertProgress(progress, first, 'complete');
  assert.ok(progress.some(p => p.phase === 'prepare' && p.source === f.source && p.remaining === 1 && p.generated === 0));
  assert.ok(progress.some(p => p.phase === 'prepare' && p.source === f.source && p.remaining === 0 && p.generated === 1));
  assert.ok(progress.some(p => p.phase === 'install' && p.completed === 1));
  assert.ok(progress.some(p => p.phase === 'cleanup' && p.completed === 1));
  const warmProgress = [];
  const second = await prepareAssets({ ...f, onProgress: value => warmProgress.push(value) });
  assert.equal(second.generated, 0);
  assert.equal(second.hits, 1);
  assert.equal(f.jobs, 1);
  assert.equal(f.installs.length, 2);
  assertProgress(warmProgress, second, 'complete');
  assert.equal(warmProgress.some(p => p.phase === 'prepare'), false);
  assert.ok(warmProgress.some(p => p.phase === 'validate' && p.source === f.source && p.completed === 1 && p.hits === 1));
});

test('uppercase image directories remain eligible and receive automatic character recipes', async () => {
  const f = fixture();
  fs.rmSync(path.join(f.gameRoot, 'img'), { recursive: true });
  f.source = 'IMG/Characters/$actor.png';
  fs.mkdirSync(path.dirname(path.join(f.gameRoot, f.source)), { recursive: true });
  fs.writeFileSync(path.join(f.gameRoot, f.source), PNG);
  const header = Buffer.alloc(24); header.set(Buffer.from([137,80,78,71,13,10,26,10]));
  header.writeUInt32BE(3, 16); header.writeUInt32BE(4, 20);
  assert.deepEqual((await automaticRecipe(null, f.source, '0'.repeat(64), header)).grid, [3, 4]);
  const result = await prepareAssets(f);
  assert.equal(result.total, 1);
  assert.equal(result.installed, 1);
});

test('same-size source and page edits with restored mtime invalidate verified checksums', async () => {
  const f = fixture();
  await prepareAssets(f);
  for (const source of [true, false]) {
    const file = source ? path.join(f.gameRoot, f.source) :
      path.join(path.dirname(manifests(f)[0]), 'page-0.png');
    const before = fs.statSync(file);
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(file, bytes);
    fs.utimesSync(file, before.atime, before.mtime);
    const changed = await prepareAssets(f);
    assert.equal(changed.generated, 1);
    assert.ok(changed.validation.hashedFiles > 0);
  }
  assert.equal((await prepareAssets(f)).generated, 0);
});

test('full verification detects edits hidden by unchanged metadata', async t => {
  const f = fixture();
  await prepareAssets(f);
  const file = path.join(f.gameRoot, f.source);
  const before = fs.statSync(file, { bigint: true });
  const bytes = fs.readFileSync(file);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(file, bytes);
  const lstat = fs.lstatSync, stat = fs.statSync;
  t.mock.method(fs, 'lstatSync', (target, options) => target === file ? before : lstat(target, options));
  t.mock.method(fs, 'statSync', (target, options) => target === file ? before : stat(target, options));
  const verified = await prepareAssets({ ...f, verifyHashes: true });
  assert.equal(verified.generated, 1);
  assert.ok(verified.validation.hashedFiles >= 2);
});

test('empty discovery reports install and successful completion without transformation', async () => {
  const f = fixture();
  let storage = [{ source: f.source }];
  f.native.assets.installImageStorage = entries => { storage = entries; return { accepted: entries.map(entry => entry.source), rejected: [] }; };
  fs.unlinkSync(path.join(f.gameRoot, f.source));
  const progress = [];
  const result = await prepareAssets({ ...f, onProgress: value => progress.push(value) });
  assertProgress(progress, result, 'complete');
  assert.equal(result.total, 0);
  assert.equal(f.jobs, 0);
  assert.deepEqual(f.installs, [[]]);
  assert.deepEqual(storage, []);
  assert.ok(progress.some(p => p.phase === 'install'));
});

test('cache pages under img are excluded while original cache-root siblings remain sources', async () => {
  const f = fixture();
  f.cacheRoot = path.join(f.gameRoot, 'img/.asset-cache');
  fs.mkdirSync(f.cacheRoot);
  fs.writeFileSync(path.join(f.cacheRoot, 'original.png'), PNG);
  const first = await prepareAssets(f);
  assert.equal(first.total, 2);
  assert.equal(first.generated, 2);
  const second = await prepareAssets(f);
  assert.equal(second.total, 2);
  assert.equal(second.generated, 0);
  assert.equal(second.hits, 2);
  assert.equal(f.jobs, 2);
});

test('asset directories are discovered regardless of their suffix', async () => {
  const f = fixture();
  const directory = path.join(f.gameRoot, 'img/pictures/story-port');
  fs.mkdirSync(directory);
  fs.renameSync(path.join(f.gameRoot, f.source), path.join(directory, 'portrait.png'));
  const first = await prepareAssets(f);
  assert.equal(first.total, 1);
  assert.equal(first.entries[0].source, 'img/pictures/story-port/portrait.png');
  const second = await prepareAssets(f);
  assert.equal(second.hits, 1);
  assert.equal(f.jobs, 1);
});

test('an img cache root scans originals and excludes owned entries through a game-root alias', async () => {
  const f = fixture();
  f.cacheRoot = path.join(f.gameRoot, 'img');
  const alias = path.join(f.root, 'game-alias');
  fs.symlinkSync(f.gameRoot, alias, 'dir');
  const first = await prepareAssets({ ...f, gameRoot: alias });
  assert.equal(first.total, 1);
  assert.equal(first.generated, 1);
  const second = await prepareAssets({ ...f, gameRoot: alias });
  assert.equal(second.total, 1);
  assert.equal(second.generated, 0);
  assert.equal(second.hits, 1);
  assert.equal(f.jobs, 1);
});

test('source and processor identities invalidate entries while live stores retain prior generations', async () => {
  const f = fixture();
  await prepareAssets(f);
  const old = path.dirname(manifests(f)[0]);
  fs.appendFileSync(path.join(f.gameRoot, f.source), 'new source bytes');
  assert.equal((await prepareAssets(f)).generated, 1);
  assert.equal(fs.existsSync(old), true, 'prior lazy readers remain protected');
  assert.equal((await prepareAssets({ ...f, processorIdentity: { processor: 'next' } })).generated, 1);
  assert.equal(f.jobs, 3);
  assert.equal(manifests(f).length, 1);
});

test('recipe changes regenerate and source checksums do not override explicit settings', async () => {
  const f = fixture();
  const sourceHash = crypto.createHash('sha256').update(PNG).digest('hex');
  const recipe = { source: f.source, sourceHash, grid: [1, 1] };
  await prepareAssets({ ...f, recipes: [recipe] });
  assert.equal((await prepareAssets({ ...f, recipes: [{ ...recipe, backdrop: [0, 0, 0, 0] }] })).generated, 1);
  const result = await prepareAssets({ ...f, recipes: [{ ...recipe, sourceHash: '0'.repeat(64) }] });
  assert.equal(result.fallback, 0);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].sourceHash, sourceHash);
  assert.equal(f.jobs, 3);
});

test('an indexed ordinary choice supersedes a warm layout and yields to explicit recipes', async () => {
  const f = fixture();
  assert.equal((await prepareAssets(f)).entries.length, 1);
  const sourceHash = crypto.createHash('sha256').update(PNG).digest('hex');
  const record = { source: f.source, sourceHash, recipe: null, selection: { kind: 'ordinary' },
    resolvedSettings: { allowPalettes: false, allowAstc: false, astcQuality: null, pageCodec: 'png' },
    encryptionSettingsSha256: null, descriptor: null, outputs: [] };
  const options = { ...f, portableIndex: { images: [record], imageOutputsCompatible: true } };
  const cold = await prepareAssets(options);
  assert.equal(cold.indexedNegative, 1);
  assert.equal(cold.ordinarySelected, 1);
  assert.equal(cold.fallback, 0);
  assert.equal(cold.entries.length, 0);
  assert.equal((await prepareAssets(options)).hits, 1);
  assert.equal(f.jobs, 1);
  assert.equal((await prepareAssets({ ...options, recipes: [{source:f.source, sourceHash, grid:[1,1]}] })).entries.length, 1);
  options.portableIndex.imageOutputsCompatible = false;
  assert.equal((await prepareAssets(options)).entries.length, 1);
  options.portableIndex.imageOutputsCompatible = true;
  record.selection = { kind: 'cells', grid: [5, 3] };
  assert.equal((await prepareAssets(options)).entries.length, 1);
});

test('portable negative image decisions skip processing without reading pages', async () => {
  const f = fixture();
  const sourceHash = crypto.createHash('sha256').update(PNG).digest('hex');
  const options = { ...f, portableAssetRoot: f.root,
    portableIndex: { images: [{ source: f.source, sourceHash, recipe: null,
      encryptionSettingsSha256: null, descriptor: null, outputs: [] }] } };
  const result = await prepareAssets(options);
  assert.equal(result.fallback, 1);
  assert.equal(result.indexedNegative, 1);
  assert.equal(result.unindexedProcessed, 0);
  assert.equal(result.generated, 1, 'the ordinary decision is recorded in local state');
  assert.equal(manifests(f).length, 1);
  assert.equal(f.jobs, 0);
  assert.deepEqual(f.warnings, []);
  fs.appendFileSync(path.join(f.gameRoot, f.source), 'changed');
  const changed = await prepareAssets(options);
  assert.equal(changed.indexedNegative, 0);
  assert.equal(changed.generated, 1);
  assert.equal(f.jobs, 1);
});

test('progress callback throws during indexed-negative handling without duplicate completion or fallback', async () => {
  const f = fixture();
  const sourceHash = crypto.createHash('sha256').update(PNG).digest('hex');
  let thrown = false;
  const options = { ...f,
    portableIndex: { images: [{ source: f.source, sourceHash, recipe: null,
      encryptionSettingsSha256: null, descriptor: null, outputs: [] }] },
    onProgress(value) {
      if (value.source === f.source && value.completed === 1 && !thrown) {
        thrown = true;
        throw new Error('progress failed');
      }
    }
  };
  const result = await prepareAssets(options);
  assert.equal(result.completed, 1);
  assert.equal(result.fallback, 1);
  assert.ok(!f.warnings.some(w => w.includes('asset preparation fallback')));
  assert.ok(f.warnings.some(w => w.includes('asset preparation unavailable: progress failed')));
});

test('valid local calculated results remain reusable when a supplied ordinary decision differs', async () => {
  const f = fixture();
  const sourceHash = crypto.createHash('sha256').update(PNG).digest('hex');
  const cold = await prepareAssets(f);
  assert.equal(cold.generated, 1);
  assert.equal(cold.installed, 1);
  assert.equal(manifests(f).length, 1);

  const options = { ...f, portableAssetRoot: f.root,
    portableIndex: { images: [{ source: f.source, sourceHash, recipe: null,
      encryptionSettingsSha256: null, descriptor: null, outputs: [] }] } };
  const transition = await prepareAssets(options);
  assert.equal(transition.fallback, 0);
  assert.equal(transition.indexedNegative, 0);
  assert.equal(transition.installed, 1);
  assert.equal(transition.generated, 0);
  assert.equal(f.jobs, 1);
  assert.equal(manifests(f).length, 1);
});

test('concurrent preparers serialize and reuse completed output', async () => {
  const f = fixture();
  const original = f.native.assets.processImage;
  let releaseProcessing;
  const processing = new Promise(resolve => { releaseProcessing = resolve; });
  f.native.assets.processImage = async (...args) => {
    await processing;
    return original(...args);
  };
  const progress = Array.from({ length: 12 }, () => []);
  const results = await Promise.all(progress.map(events => prepareAssets({ ...f, onProgress(value) {
    events.push(value);
    if (value.phase === 'wait') releaseProcessing();
  } })));
  assert.equal(results.reduce((sum, r) => sum + r.generated, 0), 1);
  assert.equal(results.reduce((sum, r) => sum + r.hits, 0), progress.length - 1);
  assert.equal(f.jobs, 1);
  assert.ok(progress.some(events => events.some(p => p.phase === 'wait')));
  progress.forEach((events, i) => assertProgress(events, results[i], 'complete'));
});

test('a native preparation owner cannot cause an unbounded wait or lose its lock', async () => {
  const f = fixture();
  const token = f.native.assets.tryAcquirePreparationLock(f.cacheRoot);
  assert.ok(token);
  try {
    let waits = 0;
    await assert.rejects(acquireLock(f.cacheRoot, () => false, () => { waits++; }, f.native.assets, 20),
      /preparation cache lock wait timed out/);
    assert.ok(waits > 0);
    assert.equal(f.native.assets.tryAcquirePreparationLock(f.cacheRoot), null);
    assert.equal(f.jobs, 0);
  } finally { f.native.assets.releasePreparationLock(token); }
});

test('cancellation during final cleanup never reports assets ready', async () => {
  const f = fixture();
  let cancel = false;
  const progress = [];
  const result = await prepareAssets({ ...f, shouldCancel: () => cancel, onProgress(value) {
    progress.push(value);
    if (value.phase === 'cleanup') cancel = true;
  } });
  assert.equal(result.cancelled, true);
  assertProgress(progress, result, 'cancelled');
  assert.equal((await prepareAssets(f)).generated, 0, 'completed cache entries remain reusable after cancellation');
});

test('unwritable cache falls back; full verification rejects source changes during preparation', async () => {
  const f = fixture();
  fs.writeFileSync(f.cacheRoot, 'a file blocks the cache directory');
  const progress = [];
  const result = await prepareAssets({ ...f, onProgress: value => progress.push(value) });
  assert.equal(f.jobs, 0);
  assert.ok(f.warnings.some(s => s.includes('unavailable')));
  assertProgress(progress, result, 'error');
  assert.equal(progress.at(-1).remaining, 1);
  fs.unlinkSync(f.cacheRoot);
  const original = f.native.assets.processImage;
  f.native.assets.processImage = async (...args) => {
    const descriptor = await original(...args);
    fs.appendFileSync(path.join(f.gameRoot, f.source), 'changed during preparation');
    return descriptor;
  };
  assert.equal((await prepareAssets({ ...f, verifyHashes: true })).fallback, 1);
  assert.deepEqual(fs.readdirSync(path.join(cachePath(f), 'entries')), []);
});

test('partial installation is counted separately from ordinary unprepared assets', async () => {
  const f = fixture();
  f.native.assets.installPrepared = entries => ({ accepted: [], rejected: entries.map(entry => ({ id: entry.source, reason: 'fixture rejection' })) });
  const partial = await prepareAssets(f);
  assert.equal(partial.prepared, 1);
  assert.equal(partial.installed, 0);
  assert.equal(partial.installFailures, 1);
  assert.equal(partial.failedFiles, 0);
  const ordinary = fixture();
  ordinary.native.assets.processImage = async () => null;
  const fallback = await prepareAssets(ordinary);
  assert.equal(fallback.fallback, 1);
  assert.equal(fallback.failedFiles, 0);
  assert.equal(fallback.installFailures, 0);
});

test('source metadata snapshots accompany install and detect changes during hashing', async () => {
  const f = fixture();
  f.native.assets.sourceIdentity = () => 'captured-source-version';
  await prepareAssets(f);
  assert.equal(f.installs[0][0].sourceIdentity, 'captured-source-version');
  let checks = 0;
  f.native.assets.sourceIdentity = () => ++checks === 1 ? 'before' : 'after';
  const result = await prepareAssets(f);
  assert.equal(result.fallback, 1);
  assert.equal(result.failedFiles, 1);
  assert.equal(result.entries.length, 0);
  assert.equal(f.jobs, 1);
});

test('a missing page is rebuilt with the current source hash even when timestamps collide', async t => {
  const f = fixture(), file = path.join(f.gameRoot, f.source);
  const { png } = require('../helpers/png.cjs');
  const pixel = red => png(1, 1, Buffer.from([red, 2, 3, 255]));
  fs.writeFileSync(file, pixel(1));
  coarseTimestamp(t, file);
  const first = await prepareAssets(f);
  const warm = await prepareAssets(f);
  assert.equal(warm.validation.hashedBytesByCategory.source || 0, 0);
  fs.unlinkSync(path.join(first.entries[0].directory, 'page-0.png'));
  const edited = pixel(4);
  assert.equal(edited.length, pixel(1).length);
  fs.writeFileSync(file, edited);
  const repaired = await prepareAssets(f);
  assert.equal(repaired.generated, 1);
  assert.equal(repaired.entries[0].sourceHash, crypto.createHash('sha256').update(edited).digest('hex'));
});

test('ordinary preparation reads a stable source once and still hashes each generated page', async t => {
  const f = fixture(), open = fs.openSync;
  const reads = [];
  t.mock.method(fs, 'openSync', function(file, flags, ...args) {
    if (flags === 'r' || flags === (fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)) reads.push(String(file));
    return open.call(this, file, flags, ...args);
  });
  const result = await prepareAssets(f);
  assert.equal(result.installed, 1);
  assert.equal(reads.filter(file => file === path.join(f.gameRoot, f.source)).length, 1);
  assert.equal(reads.filter(file => file.endsWith('/page-0.png')).length, 1);
  assert.equal(result.entries[0].pageHashes[0], crypto.createHash('sha256').update(PNG).digest('hex'));
});

test('native activation rejects a prepared page changed after atomic publication', async t => {
  const f = fixture(), rename = fs.promises.rename;
  fs.promises.rename = async function(from, to) {
    await rename.call(this, from, to);
    if (path.basename(String(from)).startsWith('.stage-'))
      fs.appendFileSync(path.join(to, 'page-0.png'), 'damaged after staging');
  };
  f.native.assets.installPrepared = entries => {
    const accepted = entries.filter(entry => entry.pageHashes.every((expected, index) => {
      const page = entry.descriptor.pages[index];
      return crypto.createHash('sha256').update(fs.readFileSync(path.join(entry.directory, page.path))).digest('hex') === expected;
    }));
    f.installs.push(accepted);
    return { accepted: accepted.map(entry => entry.source), rejected: entries.filter(entry => !accepted.includes(entry)) };
  };
  t.after(() => { fs.promises.rename = rename; });
  const result = await prepareAssets(f);
  assert.equal(result.installed, 0);
  assert.ok(f.warnings.some(message => message.includes('prepared image index installed 0/1')));
});

test('linked decoder identities invalidate cache reuse without changes to source pixels', async () => {
  const f = fixture();
  f.native.assets.preparationVersion = { processor: 'lossless-images-v1', decoder: 'decoder-1', pageSize: 2048 };
  await prepareAssets(f);
  f.native.assets.preparationVersion = { ...f.native.assets.preparationVersion, decoder: 'decoder-2' };
  assert.equal((await prepareAssets(f)).generated, 1);
  assert.equal(f.jobs, 2);
});

test('asset preparation records cache miss reasons without extra filesystem work', async () => {
  const f = encryptedFixture('MV');
  fs.writeFileSync(path.join(f.gameRoot, f.encryptedImage), f.encrypt(PNG));
  const cold = await prepareAssets(f);
  assert.ok(cold.cacheMissReasons['missing-entry'] >= 1);
  const warm = await prepareAssets(f);
  assert.deepEqual(warm.cacheMissReasons, {});
});
