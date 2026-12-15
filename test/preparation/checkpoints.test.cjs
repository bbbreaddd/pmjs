'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openPreparation } = require('../../runner/preparation/state.cjs');
const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
const { fixture, PNG, hash } = require('./fixtures.cjs');

test('oversized cached state rebuilds without loading its contents', async t => {
  const f = fixture(), first = await openPreparation({ ...f.options });
  const filename = path.join(first.root, 'preparation-state.json');
  first.markDirty();
  await first.checkpoint();
  await first.close();
  fs.truncateSync(filename, 48 * 1024 * 1024 + 1);
  const invalidations = path.join(first.root, 'invalidations');
  fs.mkdirSync(invalidations, { recursive: true });
  fs.writeFileSync(path.join(invalidations, '0'.repeat(64) + '.json'),
    JSON.stringify({ version: 1, request: 'img/pictures/a.png' }));
  const open = fs.promises.open;
  let stateReads = 0;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (String(file) === filename && fs.statSync(file).size > 48 * 1024 * 1024) {
      const read = handle.read.bind(handle);
      handle.read = (...args) => { ++stateReads; return read(...args); };
    }
    return handle;
  });
  const rebuilt = await openPreparation({ ...f.options });
  t.after(() => rebuilt.close());
  assert.equal(stateReads, 0, 'oversized metadata must be rejected before parsing');
  assert.deepEqual(rebuilt.data.results, {});
  assert.ok(f.warnings.some(message => message.includes('cached preparation metadata exceeds preparation limit')));
});

test('large state checkpoints use bounded write buffers and preserve Unicode at chunk boundaries', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  t.after(() => session.close());
  session.data.failures.large = '';
  const prefix = JSON.stringify(session.data).indexOf('"large":"') + '"large":"'.length;
  const text = 'x'.repeat(64 * 1024 - prefix - 1) + '😺' + 'y'.repeat(1024 * 1024);
  session.data.failures.large = text;
  session.markDirty();
  const open = fs.promises.open;
  let largestWrite = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).includes('preparation-state.json.stage-')) {
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async value => {
        largestWrite = Math.max(largestWrite, Buffer.byteLength(value));
        return writeFile(value);
      };
    }
    return handle;
  });
  assert.equal(await session.checkpoint(), true);
  const state = JSON.parse(fs.readFileSync(path.join(session.root, 'preparation-state.json')));
  assert.equal(state.data.failures.large, text);
  assert.equal(state.checksum, hash(JSON.stringify(state.data)));
  assert.ok(largestWrite <= 256 * 1024, 'checkpoint writes must not allocate a full-state byte buffer');
});

test('checkpoints above the plain JSON limit are compressed and allow a warm catalog hit', async () => {
  const f = fixture();
  const { assets } = f.options.native;
  const installPrepared = assets.installPrepared;
  assets.installPrepared = (entries, capture) => {
    if (capture) for (const entry of entries) entry.pageIdentities = ['page-id'];
    return installPrepared(entries);
  };
  assets.installPreparedCatalog = installPrepared;
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const options = { ...f.options, fastStartup: true };
  const first = await openPreparation(options);
  const text = 'x'.repeat(48 * 1024 * 1024) + '😺';
  try {
    first.data.indices.large = text;
    first.markDirty();
    assert.equal(await first.checkpoint(), true);
    assert.equal(first.persistenceWarning, undefined);
    const bytes = fs.readFileSync(path.join(first.root, 'preparation-state.json'));
    assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b]);
    assert.ok(bytes.length < 1024 * 1024);
  } finally {
    await first.close();
  }
  const reopened = await openPreparation(options);
  try { assert.ok(reopened.data.indices.large === text); }
  finally { await reopened.close(); }

  const prepared = await f.run({ fastStartup: true });
  assert.equal(prepared.catalogSaved, true);
  const warm = await loadCatalog(options);
  assert.equal(warm?.images.catalogHit, true);
  warm.releaseCacheLease();
  assert.equal(f.jobs.length, 1);
});

test('checkpoints above the read budget keep the last valid state', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  t.after(() => session.close());
  session.markDirty();
  assert.equal(await session.checkpoint(), true);
  const filename = path.join(session.root, 'preparation-state.json');
  const previous = fs.readFileSync(filename);
  session.data.failures.large = 'x'.repeat(64 * 1024 * 1024);
  session.markDirty();
  assert.equal(await session.checkpoint(), false);
  assert.deepEqual(fs.readFileSync(filename), previous);
  const { peakPayloadBytes } = session.timings.checkpointSerialization;
  assert.ok(peakPayloadBytes > 64 * 1024 * 1024);
  assert.ok(f.warnings.some(message => message.includes(`decoded size limit (payload_bytes=${peakPayloadBytes} limit_bytes=67108864)`)));
  assert.equal(session.persistenceWarning, true);

  delete session.data.failures.large;
  assert.equal(await session.checkpoint(), true);
  assert.equal(session.persistenceWarning, undefined);
  assert.deepEqual(fs.readFileSync(filename), previous);
});

test('a port-only session keeps image and map receipts for the phases it did not run', async t => {
  const f = fixture();
  const source = path.join(f.gameRoot, 'img/pictures/a.png');
  const first = await openPreparation({ ...f.options });
  first.data.files[source] = { identity: '0:1:2:3:4:5', hash: hash(PNG) };
  first.markDirty();
  await first.checkpoint();
  await first.close();

  const portOnly = await openPreparation({ ...f.options });
  portOnly.startPhase('port');
  portOnly.finishPhase('port', 'completed');
  await portOnly.finish();
  await portOnly.close();

  const reopened = await openPreparation({ ...f.options });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.data.files[source], { identity: '0:1:2:3:4:5', hash: hash(PNG) },
    'a phase that did not run must not lose its file receipts');
});

test('an images-only session keeps map receipts', async t => {
  const f = fixture();
  const mapSource = path.join(f.gameRoot, 'data/Map001.json');
  const first = await openPreparation({ ...f.options });
  first.data.files[mapSource] = { identity: '0:1:2:3:4:5', hash: hash('map') };
  first.markDirty();
  await first.checkpoint();
  await first.close();

  await f.run({ maps: false });

  const reopened = await openPreparation({ ...f.options });
  t.after(() => reopened.close());
  assert.ok(reopened.data.files[mapSource], 'map receipts survive an images-only preparation');
});

test('successful finalization checkpoints once and close does not serialize state again', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  let serializations = 0;
  const data = session.data;
  Object.defineProperty(data, 'toJSON', { value() {
    ++serializations;
    return { files: data.files, results: data.results, indices: data.indices, failures: data.failures };
  } });
  session.markDirty();
  await session.finish();
  await session.close();
  assert.equal(serializations, 1);
});

test('unchanged warm state skips checkpoint serialization', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  t.after(() => session.close());
  let serializations = 0;
  Object.defineProperty(session.data, 'toJSON', { value() { ++serializations; return {}; } });
  assert.equal(await session.checkpoint(), true);
  await session.close();
  assert.equal(serializations, 0);
});

test('one state reuses unchanged inputs and outputs after a fresh inventory', async () => {
  const f = fixture();
  const first = await f.run();
  assert.equal(first.images.error, undefined);
  assert.equal(first.images.installed, 1);
  assert.equal(f.jobs.length, 1);
  const second = await f.run();
  assert.equal(second.inventory.files, 1);
  assert.equal(second.validation.hashedFiles, 0);
  assert.equal(f.jobs.length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(first.root, 'preparation-state.json')));
  assert.equal(state.version, 1);
  assert.equal(Object.keys(state.data.results).length, 1);
  assert.equal(fs.existsSync(path.join(first.images.entries[0].directory, 'manifest.json')), false);
});

test('changed content preserves supplied settings and is subsequently reused', async () => {
  const f = fixture(), seen = [], original = f.options.native.assets.processImage;
  f.options.native.assets.processImage = (...args) => { seen.push(args[2]); return original(...args); };
  const portableIndex = { policies: { 'img/pictures/a.png': { recipe: { grid: [1,1] } } }, images: [] };
  await f.run({ portableIndex });
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const changed = await f.run({ portableIndex });
  assert.equal(changed.images.error, undefined);
  assert.equal(f.jobs.length, 2);
  assert.deepEqual(seen[1].grid, [1,1]);
  assert.equal(seen[1].sourceHash, hash(fs.readFileSync(path.join(f.gameRoot, 'img/pictures/a.png'))));
  assert.equal((await f.run({ portableIndex })).validation.hashedFiles, 0);
  assert.equal(f.jobs.length, 2);
});

test('metadata-only changes hash again without processing and added files are discovered', async () => {
  const f = fixture(); await f.run();
  const source = path.join(f.gameRoot, 'img/pictures/a.png');
  const contents = fs.readFileSync(source); fs.writeFileSync(source, contents);
  const same = await f.run();
  assert.equal(same.validation.hashedFiles, 1);
  assert.equal(f.jobs.length, 1);
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  assert.equal((await f.run()).inventory.files, 2);
  assert.equal(f.jobs.length, 2);
});

test('a corrupt output is repaired without rebuilding an unrelated result', async () => {
  const f = fixture(); fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  const first = await f.run(), directory = first.images.entries[0].directory;
  fs.appendFileSync(path.join(directory, 'page-0.png'), 'damage');
  const repaired = await f.run();
  assert.equal(repaired.images.installed, 2);
  assert.equal(f.jobs.length, 3);
  assert.notEqual(repaired.images.entries[0].directory, directory);
  assert.equal(fs.existsSync(directory), false);
});

test('damaged local state rebuilds without relying on old cache receipts', async () => {
  const f = fixture(), first = await f.run();
  fs.writeFileSync(path.join(first.root, 'preparation-state.json'), '{');
  const repaired = await f.run();
  assert.equal(repaired.images.installed, 1);
  assert.equal(f.jobs.length, 2);
  assert.ok(f.warnings.some(message => message.includes('state unavailable')));
});

for (const mode of ['rename-failure', 'interrupted-after-rename']) test('image publication recovers from ' + mode, async t => {
  const f = fixture();
  await f.run();
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const rename = fs.promises.rename;
  const stub = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (path.basename(String(from)).startsWith('.stage-') && path.dirname(String(to)).endsWith(path.sep + 'entries')) {
      if (mode === 'interrupted-after-rename') await rename(from, to);
      throw Object.assign(new Error(mode), { code: 'EIO' });
    }
    return rename(from, to);
  });
  const interrupted = await f.run();
  stub.mock.restore();
  assert.equal(interrupted.images.installed, 0);
  assert.equal(f.installed.length, 0, 'failed publication never installs a partial entry');
  const recovered = await f.run();
  assert.equal(recovered.images.installed, 1);
  assert.equal(f.jobs.length, 3, 'the interrupted generation is safely rebuilt');
});

test('an interrupted state publication keeps the previous committed state and live outputs', async t => {
  const f = fixture(), first = await f.run();
  const file = path.join(first.root, 'preparation-state.json'), committed = fs.readFileSync(file);
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const rename = fs.promises.rename;
  const stub = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === file) throw Object.assign(new Error('interrupted state write'), { code: 'EIO' });
    return rename(from, to);
  });
  const failedSave = await f.run();
  assert.equal(failedSave.images.installed, 1);
  assert.deepEqual(fs.readFileSync(file), committed);
  assert.ok(fs.existsSync(first.images.entries[0].directory));
  assert.ok(fs.existsSync(failedSave.images.entries[0].directory));
  assert.ok(f.warnings.some(message => message.includes('could not be saved')));
  stub.mock.restore();
  assert.equal((await f.run()).images.installed, 1);
  assert.equal((await f.run()).validation.hashedFiles, 0);
});
