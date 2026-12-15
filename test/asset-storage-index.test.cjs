'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { storageClassifier, mapStorageInputs } = require('../runner/preparation/offline/storage-index.cjs');
const { fileIdentity } = require('../runner/preparation/files.cjs');
const crypto = require('node:crypto');

const decision = { version: 1, width: 1, height: 1, channels: 4, paletteBits: 0,
  source: [0, 1, 2, 3], swizzle: [0, 1, 2, 3] };

test('producer receipts avoid repeated hashing without allowing stale classifications', async t => {
  const root = temporaryDirectory('storage-producer-'), source = path.join(root, 'image');
  fs.writeFileSync(source, 'pixels');
  const receipt = { identity: fileIdentity(fs.statSync(source, { bigint: true })),
    hash: crypto.createHash('sha256').update('pixels').digest('hex') };
  const verified = { [source]: { ...receipt } };
  let streams = 0, decodes = 0;
  const stream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args) => { streams++; return stream(...args); });
  const assets = { imageStorageVersion: 1, async classifyImageStorage() { decodes++; return decision; } };
  const classifier = storageClassifier(assets, root, verified);
  await classifier.classify(source);
  assert.equal(await classifier.hash(source), receipt.hash);
  assert.equal(streams, 0);
  fs.writeFileSync(source, 'changed pixels');
  await classifier.classify(source);
  assert.equal(streams, 1);
  assert.equal(decodes, 2);
  assert.deepEqual(verified[source], receipt);
  assets.classifyImageStorage = async () => { fs.writeFileSync(source, 'changed during decode'); return decision; };
  const fresh = { [source]: { identity: fileIdentity(fs.statSync(source, { bigint: true })),
    hash: crypto.createHash('sha256').update('changed pixels').digest('hex') } };
  await assert.rejects(storageClassifier(assets, root, fresh).classify(source), /image changed/);
});

test('classification coalesces identical content and reuses only intact versioned decisions', async () => {
  const root = temporaryDirectory('storage-index-');
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  fs.writeFileSync(first, 'pixels'); fs.writeFileSync(second, 'pixels');
  let calls = 0;
  const assets = { imageStorageVersion: 1, async classifyImageStorage() { calls++; return decision; } };
  let classifier = storageClassifier(assets, root);
  assert.deepEqual(await Promise.all([classifier.classify(first), classifier.classify(second)]), [decision, decision]);
  assert.equal(calls, 1);
  classifier.save();
  classifier = storageClassifier(assets, root);
  assert.deepEqual(await classifier.classify(first), decision);
  assert.equal(calls, 1);
  fs.writeFileSync(first, 'changed');
  await classifier.classify(first);
  assert.equal(calls, 2);
  fs.writeFileSync(path.join(root, 'image-storage.json'), '{broken');
  await storageClassifier(assets, root).classify(second);
  assert.equal(calls, 3);
  assets.imageStorageVersion = 2;
  classifier.save();
  assets.imageStorageVersion = 3;
  await storageClassifier(assets, root).classify(second);
  assert.equal(calls, 4);
});

test('classification rejects inputs changed during a decode and retries failed work', async () => {
  const root = temporaryDirectory('storage-mutation-'), file = path.join(root, 'image');
  fs.writeFileSync(file, 'old');
  const assets = { imageStorageVersion: 1, async classifyImageStorage() {
    fs.writeFileSync(file, 'new'); return decision;
  } };
  const classifier = storageClassifier(assets, root);
  await assert.rejects(classifier.classify(file), /image changed/);
  assets.classifyImageStorage = async () => decision;
  assert.deepEqual(await classifier.classify(file), decision);
});

test('classification streams one checksum and reuses receipts for unchanged sources', async t => {
  const root = temporaryDirectory('storage-receipts-'), source = path.join(root, 'image');
  fs.writeFileSync(source, 'pixels');
  let streams = 0, decodes = 0;
  const stream = fs.createReadStream, read = fs.readFileSync;
  t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (file === source) streams++;
    return stream(file, ...args);
  });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.notEqual(file, source, 'classification must not buffer entire files to hash them');
    return read(file, ...args);
  });
  const assets = { imageStorageVersion: 1, async classifyImageStorage() { decodes++; return decision; } };
  const classifier = storageClassifier(assets, root);
  await classifier.classify(source);
  assert.equal(streams, 1);
  await classifier.classify(source);
  assert.equal(streams, 1, 'an unchanged repeated classification performs no extra content reads');
  assert.equal(decodes, 1);
  fs.writeFileSync(source, 'changed');
  await classifier.classify(source);
  assert.equal(streams, 2);
  assert.equal(decodes, 2);
  classifier.save();
  await storageClassifier(assets, root).classify(source);
  assert.equal(streams, 3, 'saved decisions are checked against the current source contents');
  assert.equal(decodes, 2);
});

test('workers preserve order, bound concurrency and settle before reporting failure', async () => {
  let active = 0, peak = 0, finished = 0;
  const values = [0, 1, 2, 3, 4];
  const result = await mapStorageInputs(values, async value => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--; return value * 2;
  }, 2);
  assert.deepEqual(result, [0, 2, 4, 6, 8]);
  assert.equal(peak, 2);
  await assert.rejects(mapStorageInputs(values, async value => {
    await new Promise(resolve => setImmediate(resolve));
    finished++;
    if (value === 0) throw new Error('failed');
  }, 2), /failed/);
  assert.equal(finished, 2);
});

test('encrypted classifications are scoped to source bytes, settings and classifier version', async () => {
  const root = temporaryDirectory('storage-encrypted-'), file = path.join(root, 'image');
  fs.writeFileSync(file, 'first');
  const calls = [];
  const assets = { imageStorageVersion: 1, classifyImageStorage(_, options) {
    calls.push(options?.encryptionKey);
    return decision;
  } };
  const settings = { key: 'private-input', hash: 'system-a' };
  const first = storageClassifier(assets, root);
  await Promise.all([first.classify(file, settings), first.classify(file, settings)]);
  first.save();
  assert.ok(!fs.readFileSync(path.join(root, 'image-storage.json'), 'utf8').includes(settings.key));
  const warm = storageClassifier(assets, root);
  await warm.classify(file, settings);
  await warm.classify(file);
  await warm.classify(file, { ...settings, hash: 'system-b' });
  assets.imageStorageVersion++;
  await storageClassifier(assets, root).classify(file, settings);
  fs.writeFileSync(file, 'replacement');
  await warm.classify(file, settings);
  assert.deepEqual(calls, [settings.key, undefined, settings.key, settings.key, settings.key]);
});
