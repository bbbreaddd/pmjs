'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { readDatabase, withDatabase } = require('./helpers/preparation-db.cjs');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { fixture } = require('./preparation/fixtures.cjs');
const { openPreparation } = require('../runner/preparation/state.cjs');

test('unchanged SQLite state is not rewritten', async () => {
  const { options } = fixture();
  const session = await openPreparation(options);
  try {
    const database = path.join(session.root, 'preparation.sqlite');
    session.store.setMetadata('marker', 'kept');
    assert.equal(await session.checkpoint(), true);
    assert.equal(readDatabase(session.root).data.indices.marker, 'kept');
    const before = fs.statSync(database, { bigint: true });
    assert.equal(await session.checkpoint(), true);
    const after = fs.statSync(database, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeNs, before.mtimeNs);
    session.store.setMetadata('marker', 'changed');
    assert.equal(await session.checkpoint(), true);
    const changed = readDatabase(session.root);
    assert.equal(changed.data.indices.marker, 'changed');
    assert.equal(session.timings.checkpointWrite.rows, 2);
  } finally {
    await session.close();
  }
});

test('stored metadata with a damaged checksum is rejected', async () => {
  const { options } = fixture();
  const session = await openPreparation(options);
  try {
    session.store.setMetadata('marker', 'original');
    await session.checkpoint();
  } finally { await session.close(); }
  withDatabase(session.root, store => store.write("UPDATE metadata SET digest='corrupt' WHERE name='marker'"));
  assert.throws(() => readDatabase(session.root), /metadata checksum mismatch/);
});

test('inventory includes declared prepared sources while excluding generated cache outputs', async () => {
  const { inventory } = require('../runner/preparation/state.cjs');
  const root = temporaryDirectory('prepared-source-inventory-');
  const game = path.join(root, 'game'), cache = path.join(root, 'cache');
  const metadata = path.join(cache, 'metadata');
  const sources = new Map([
    ['data/System.json', path.join(metadata, 'data/System.json')],
    ['img/source.png', path.join(game, 'img/source.png')],
    ['img/cached.png', path.join(cache, 'entries/cached.png')]
  ]);
  const native = { fs: { inventory: () => [...sources.keys()] }, assets: { sourcePath: name => sources.get(name) } };
  assert.deepEqual(await inventory(game, native, cache, [game, metadata]), ['data/System.json', 'img/source.png']);
});
