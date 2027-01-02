'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readDatabase } = require('../helpers/preparation-db.cjs');
const { openPreparation } = require('../../runner/preparation/state.cjs');
const { loadCatalog } = require('../../runner/preparation/catalog.cjs');
const { fixture, PNG, hash } = require('./fixtures.cjs');

test('a checkpoint updates only changed records and preserves large Unicode values', async t => {
  const f = fixture(), session = await openPreparation(f.options);
  t.after(() => session.close());
  const text = 'x'.repeat(65535) + '😺' + 'y'.repeat(1024 * 1024);
  session.outcome('a', 'ordinary-failure', text);
  session.outcome('b', 'ordinary-failure', 'original');
  assert.equal(await session.checkpoint(), true);
  assert.equal(session.timings.checkpointWrite.rows, 2);
  session.outcome('b', 'ordinary-failure', 'changed');
  assert.equal(await session.checkpoint(), true);
  assert.equal(session.timings.checkpointWrite.rows, 3);
  assert.deepEqual(readDatabase(session.root).data.failures, { a: text, b: 'changed' });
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
    first.store.setMetadata('large', text);
    assert.equal(await first.checkpoint(), true);
    assert.equal(first.persistenceWarning, undefined);
    const bytes = fs.readFileSync(path.join(first.root, 'preparation.sqlite'));
    assert.ok(bytes.length < 1024 * 1024);
  } finally {
    await first.close();
  }
  const reopened = await openPreparation(options);
  try { assert.ok(reopened.store.metadata('large') === text); }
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
  assert.equal(await session.checkpoint(), true);
  const filename = path.join(session.root, 'preparation.sqlite');
  const previous = fs.readFileSync(filename);
  session.store.failure('large', 'x'.repeat(64 * 1024 * 1024));
  assert.equal(await session.checkpoint(), false);
  assert.deepEqual(fs.readFileSync(filename), previous);
  assert.ok(f.warnings.some(message => /database size limit .*limit_bytes=67108864/.test(message)));
  assert.equal(session.persistenceWarning, true);
  assert.deepEqual(readDatabase(session.root).data.failures, {});
});

test('a port-only session keeps image and map receipts for the phases it did not run', async t => {
  const f = fixture();
  const source = path.join(f.gameRoot, 'img/pictures/a.png');
  const first = await openPreparation({ ...f.options });
  first.store.saveReceipt(source, { identity: '0:1:2:3:4:5', hash: hash(PNG) });
  await first.checkpoint();
  await first.close();

  const portOnly = await openPreparation({ ...f.options });
  portOnly.startPhase('port');
  portOnly.finishPhase('port', 'completed');
  await portOnly.finish();
  await portOnly.close();

  const reopened = await openPreparation({ ...f.options });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.store.receipt(source), { identity: '0:1:2:3:4:5', hash: hash(PNG) },
    'a phase that did not run must not lose its file receipts');
});

test('renaming and removing sources retires receipts after a successful inventory', async () => {
  const f = fixture();
  let current = path.join(f.gameRoot, 'img/pictures/a.png');
  const { root } = await f.run();
  for (let i = 0; i < 5; ++i) {
    const next = path.join(f.gameRoot, 'img/pictures/' + i + '.png');
    fs.renameSync(current, next);
    await f.run();
    const { files } = readDatabase(root).data;
    assert.deepEqual(Object.keys(files).filter(name => name.startsWith(f.gameRoot)), [next]);
    current = next;
  }
  fs.unlinkSync(current);
  await f.run();
  assert.equal(readDatabase(root).data.files[current], undefined);
});

test('shared receipts survive cancellation and remain until the last configuration and phase release them', async () => {
  const f = fixture();
  const source = path.join(f.gameRoot, 'img/pictures/a.png');
  const other = path.join(f.gameRoot, 'img/pictures/b.png');
  const first = await f.run({ preparationIdentity: 'first' });
  await f.run({ preparationIdentity: 'second' });
  const shared = await openPreparation({ ...f.options, preparationIdentity: 'second' });
  try {
    shared.startPhase('port');
    await shared.files.hash(source);
    shared.finishPhase('port', 'completed');
    await shared.finish();
  } finally { shared.releaseLease?.(); await shared.close(); }
  const receipt = () => readDatabase(first.root).data.files[source];
  fs.renameSync(source, other);
  await f.run({ preparationIdentity: 'second', shouldCancel: () => true });
  assert.ok(receipt());
  await f.run({ preparationIdentity: 'second' });
  assert.ok(receipt());
  const released = await openPreparation({ ...f.options, preparationIdentity: 'second' });
  try {
    released.startPhase('port');
    released.finishPhase('port', 'completed');
    await released.finish();
  } finally { released.releaseLease?.(); await released.close(); }
  assert.ok(receipt(), 'the first configuration still uses the receipt');
  await f.run({ preparationIdentity: 'first' });
  assert.equal(receipt(), undefined);
});

test('an images-only session keeps map receipts', async t => {
  const f = fixture();
  const mapSource = path.join(f.gameRoot, 'data/Map001.json');
  const first = await openPreparation({ ...f.options });
  first.store.saveReceipt(mapSource, { identity: '0:1:2:3:4:5', hash: hash('map') });
  await first.checkpoint();
  await first.close();

  await f.run({ maps: false });

  const reopened = await openPreparation({ ...f.options });
  t.after(() => reopened.close());
  assert.ok(reopened.store.receipt(mapSource), 'map receipts survive an images-only preparation');
});

test('successful finalization checkpoints once and close does not serialize state again', async t => {
  const f = fixture(), session = await openPreparation({ ...f.options });
  await session.finish();
  await session.close();
  assert.equal(session.timings.checkpointWrite.calls, 1);
});

test('unchanged warm state skips checkpoint writes', async () => {
  const f = fixture();
  await f.run();
  const session = await openPreparation(f.options);
  assert.equal(await session.checkpoint(), true);
  await session.close();
  assert.equal(session.timings.checkpointWrite.calls, 0);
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
  const state = readDatabase(first.root);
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
  fs.writeFileSync(path.join(first.root, 'preparation.sqlite'), 'invalid database');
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

for (const table of ['sources', 'artifacts', 'outputs', 'dependencies']) {
  test('rebuilds a damaged ' + table + ' table on the same launch', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const f = fixture(), first = await f.run();
    const file = path.join(first.root, 'preparation.sqlite');
    const db = new DatabaseSync(file);
    const page = db.prepare('SELECT rootpage FROM sqlite_schema WHERE name=?').get(table).rootpage;
    const size = db.prepare('PRAGMA page_size').get().page_size;
    db.close();
    // Damage the table without disturbing the header or schema.
    const contents = fs.readFileSync(file);
    contents[(page - 1) * size] = 255;
    fs.writeFileSync(file, contents);
    const recovered = await f.run();
    assert.equal(recovered.images.installed, 1);
    assert.equal(recovered.status, 'complete');
    assert.ok(fs.existsSync(file + '.damaged'));
    const next = await f.run();
    assert.equal(next.images.hits, 1);
    assert.equal(next.images.generated, 0);
    assert.equal(fs.readdirSync(path.join(first.root, 'entries')).length, 1);
  });
}

test('an interrupted state publication keeps the previous committed state and live outputs', async t => {
  const f = fixture(), first = await f.run();
  const file = path.join(first.root, 'preparation.sqlite');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON artifacts BEGIN SELECT RAISE(ABORT,'interrupted state write'); END");
  db.close();
  const committed = fs.readFileSync(file);
  fs.appendFileSync(path.join(f.gameRoot, 'img/pictures/a.png'), 'changed');
  const failedSave = await f.run();
  assert.equal(failedSave.images.installed, 1);
  assert.deepEqual(fs.readFileSync(file), committed);
  assert.ok(fs.existsSync(first.images.entries[0].directory));
  assert.ok(fs.existsSync(failedSave.images.entries[0].directory));
  assert.ok(f.warnings.some(message => message.includes('could not be saved')));
  const repair = new DatabaseSync(file);
  repair.exec('DROP TRIGGER interrupt');
  repair.close();
  assert.equal((await f.run()).images.installed, 1);
  assert.equal((await f.run()).validation.hashedFiles, 0);
});

test('preparation ignores an old JSON cache and reuses the new database on the next launch', async () => {
  const f = fixture(), first = await f.run();
  const { data } = readDatabase(first.root);
  fs.unlinkSync(path.join(first.root, 'preparation.sqlite'));
  const file = path.join(first.root, 'preparation-state.json');
  const legacy = JSON.stringify({ version: 1, data, checksum: hash(JSON.stringify(data)) });
  fs.writeFileSync(file, legacy);
  assert.equal((await f.run()).images.generated, 1);
  assert.equal((await f.run()).images.hits, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), legacy);
  assert.deepEqual(f.warnings, []);
});

test('a damaged receipt forces rehashing without discarding valid artifacts', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const f = fixture(), first = await f.run();
  const db = new DatabaseSync(path.join(first.root, 'preparation.sqlite'));
  db.exec("UPDATE sources SET digest = 'corrupt'");
  db.close();
  const recovered = await f.run();
  assert.equal(recovered.images.generated, 0);
  assert.ok(recovered.validation.hashedFiles >= 2);
  assert.ok(f.warnings.some(message => message.includes('checksum mismatch')));
  assert.equal((await f.run()).images.hits, 1);
});

test('obsolete SQLite caches rebuild once with current dependency edges', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const f = fixture(), first = await f.run();
  const file = path.join(first.root, 'preparation.sqlite');
  fs.unlinkSync(file);
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE records(kind,name,bytes,digest,value); PRAGMA user_version=1');
  old.close();
  const rebuilt = await f.run();
  assert.equal(rebuilt.images.generated, 1);
  assert.equal((await f.run()).images.hits, 1);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
    const artifact = Object.keys(rebuilt.records)[0];
    assert.equal(db.prepare('SELECT directory AS artifact FROM dependencies JOIN artifacts a ON a.id=artifact JOIN source_versions v ON v.id=input WHERE v.source=?').get('img/pictures/a.png').artifact, artifact);
    assert.equal(db.prepare('SELECT hash FROM outputs JOIN artifacts ON id=artifact WHERE directory=?').get(artifact).hash, hash(PNG));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});
