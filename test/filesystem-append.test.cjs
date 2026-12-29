'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createStorage } = require('../runner/filesystem/storage.cjs');
const { temporaryDirectory } = require('./helpers/temp.cjs');

function fixture() {
  const root = temporaryDirectory('pmjs-append-');
  const storage = createStorage(root);
  const context = vm.createContext({ Buffer, __pmjsBuiltinRequire: require, NativeHost: { storage }, PMJS: { config: {} } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web/filesystem.js'), 'utf8'), context);
  return { root, storage, guest: context.fsModule, context };
}

test('write flags preserve exclusive-create and append across sync, callback and Promise paths', async () => {
  const { storage, guest, context } = fixture();
  context.PMJS.tasks = { enqueue(callback) { callback(); } };
  guest.writeFileSync('/save/exclusive', 'original');
  assert.throws(() => guest.writeFileSync('/save/exclusive', 'changed', { flag: 'wx' }), { code: 'EEXIST' });
  assert.equal(storage.readText('exclusive'), 'original');
  guest.writeFileSync('/save/append', 'first');
  guest.writeFileSync('/save/append', 'second', { flag: 'a' });
  assert.equal(storage.readText('append'), 'firstsecond');
  await guest.promises.writeFile('/save/callback', 'left');
  await guest.promises.writeFile('/save/callback', 'right', { flag: 'a' });
  assert.equal(storage.readText('callback'), 'leftright');
  await new Promise(resolve => guest.writeFile('/save/exclusive', 'changed', { flag: 'wx' }, error => {
    assert.equal(error?.code, 'EEXIST'); resolve();
  }));
  assert.equal(storage.readText('exclusive'), 'original');
  assert.throws(() => guest.writeFileSync('/save/exclusive', 'changed', { flag: 'wat' }), { code: 'EINVAL' });
});

test('append creates missing files and preserves bytes across encoded and binary appends', () => {
  const { root, storage, guest } = fixture();
  const reference = path.join(root, 'reference');
  const operations = [['René\n', 'utf8'], ['ff0080', { encoding: 'hex' }],
    [Uint8Array.from([8, 7, 6, 5]).subarray(1, 3)], ['fin', 'latin1']];
  for (const args of operations) {
    fs.appendFileSync(reference, ...args);
    guest.appendFileSync('/save/log.txt', ...args);
    assert.deepEqual(guest.readFileSync('/save/log.txt'), fs.readFileSync(reference));
  }
  assert.deepEqual(Buffer.from(storage.readBytes('log.txt')), fs.readFileSync(reference));
});

test('append propagates direct write failures without erasing existing data', () => {
  const { storage, guest } = fixture();
  guest.writeFileSync('/save/log', 'retained');
  const failure = Object.assign(new Error('storage failed'), { code: 'EIO' });
  const write = storage.writeBytes;
  storage.writeBytes = () => { throw failure; };
  assert.throws(() => guest.appendFileSync('/save/log', 'new'), error => error === failure);
  storage.writeBytes = write;
  assert.equal(storage.readText('log'), 'retained');
});

test('explicit truncate and exclusive creation flags replace the default append mode', () => {
  const { storage, guest } = fixture();
  guest.writeFileSync('/save/log', 'old');
  guest.appendFileSync('/save/log', 'new', { flag: 'w' });
  assert.throws(() => guest.appendFileSync('/save/log', 'duplicate', { flag: 'ax' }), { code: 'EEXIST' });
  assert.equal(storage.readText('log'), 'new');
  guest.appendFileSync('/save/first', 'first write', { flag: 'wx' });
  assert.equal(storage.readText('first'), 'first write');
});

test('append avoids reading existing save files and preserves virtual initial contents', () => {
  const { storage, guest, context } = fixture();
  guest.writeFileSync('/save/existing', 'large existing value');
  const read = storage.readBytes;
  storage.readBytes = () => { throw new Error('existing file should use direct append'); };
  guest.appendFileSync('/save/existing', '+tail');
  storage.readBytes = read;
  assert.equal(storage.readText('existing'), 'large existing value+tail');

  context.PMJS.config.missingTextFiles = { 'virtual.txt': 'configured initial value' };
  guest.writeFileSync('/save/virtual.txt', '+first', { flag: 'a' });
  guest.appendFileSync('/save/virtual.txt', '+tail');
  assert.equal(storage.readText('virtual.txt'), 'configured initial value+first+tail');
  storage.remove('virtual.txt');
  guest.appendFileSync('/save/virtual.txt', '+tail');
  assert.equal(storage.readText('virtual.txt'), 'configured initial value+tail');

  storage.remove('virtual.txt');
  const write = storage.writeBytes;
  storage.writeBytes = function(name, bytes, options) {
    if (options.exclusive) write(name, Buffer.from('concurrent value'));
    return write(name, bytes, options);
  };
  guest.writeFileSync('/save/virtual.txt', '+tail', { flag: 'a' });
  assert.equal(storage.readText('virtual.txt'), 'concurrent value+tail');
});


test('resource URL decoding preserves path policy and decodes exactly once', () => {
  const { context } = fixture();
  for (const [url, expected] of [
    ['audio/Town%20Bell.ogg?v=2', 'audio/Town Bell.ogg'],
    ['img/%E6%97%A5.png', 'img/日.png'],
    ['100%.png', '100%.png'], ['bad%2.png', 'bad%2.png'],
    ['bad%ZZ.png', 'bad%ZZ.png'], ['%25.png', '%.png'],
    ['%2520.png', '%20.png'], ['a+b.png', 'a+b.png'],
    ['a%3Fb.png?ignored', 'a?b.png'], ['a.png?%FF', 'a.png'],
    ['a.png#fragment', 'a.png#fragment'],
    ['file%3A%2F%2F%2Fgame%2Fa.png', 'file:///game/a.png'],
    ['../a.png', '../a.png'], ['/game/a.png', '/game/a.png'],
    ['./a.png', './a.png']
  ]) assert.equal(context.decodeResourceUrlPath(url), expected, url);
  for (const url of ['%FF', '%C3', '%C3%28', '%ED%A0%80']) {
    assert.throws(() => context.decodeResourceUrlPath(url), /URI malformed/);
  }
});

test('fetch and XMLHttpRequest share aliases while preserving URL decoding', async t => {
  const { context } = fixture(), reads = [];
  Object.assign(context, { performance, console, TextDecoder });
  context.PMJS.config.virtualFiles = { extensionAliases: { '.json': '.dat' } };
  context.NativeHost.fs = {
    readBytesAsync(file) { reads.push(file); return Promise.resolve(Buffer.from('{}')); },
    readBytes(file) { reads.push(file); return Buffer.from('{}'); }
  };
  for (const module of ['scheduler', 'events', 'requests']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web', module + '.js'), 'utf8'), context);
  }
  t.after(() => context.PMJS.tasks.stop());
  assert.equal((await context.fetch('file:///game/data/a%20b.json?ignored')).status, 200);
  assert.equal((await context.fetch('file%3A%2F%2F%2Fgame%2Fdata%2Fa.json')).status, 200);
  const request = new context.XMLHttpRequest();
  request.open('GET', './data/a%2520b.json?ignored', false);
  request.send();
  assert.equal(request.status, 200);
  assert.deepEqual(reads, ['data/a b.dat', 'file:/game/data/a.dat', 'data/a%20b.dat']);
  await assert.rejects(context.fetch('data/%FF.json'), /URI malformed/);
  await assert.rejects(context.fetch('https://example.test/%FF'), /network fetch is unavailable/);
  let errors = 0;
  request.onerror = () => { errors++; };
  request.open('GET', 'data/%FF.json', false); request.send();
  assert.equal(request.status, 404);
  assert.equal(errors, 1);
  assert.equal(reads.length, 3);
});

test('XHR resolves runtime file URLs to real filesystem paths in both modes', async t => {
  const { context } = fixture(), reads = [];
  Object.assign(context, { performance, console, TextDecoder });
  context.PMJS.config.virtualFiles = { extensionAliases: { '.json': '.dat' } };
  const read = file => { reads.push(file); return file === 'data/a b.dat' ? '{"found":true}' : null; };
  context.NativeHost.fs = {
    readBytes: file => { const text = read(file); return text === null ? null : Buffer.from(text); },
    readBytesAsync: file => { const text = read(file); return Promise.resolve(text === null ? null : Buffer.from(text)); }
  };
  for (const module of ['scheduler', 'events', 'requests']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web', module + '.js'), 'utf8'), context);
  }
  t.after(() => context.PMJS.tasks.stop());
  for (const async of [false, true]) {
    const request = new context.XMLHttpRequest();
    const done = new Promise((resolve, reject) => { request.onload = resolve; request.onerror = reject; });
    request.open('GET', 'file:///game/data/a%20b.json?ignored#fragment', async);
    request.send();
    await done;
    assert.equal(request.status, 200);
    assert.deepEqual(JSON.parse(request.responseText), { found: true });
  }
  assert.deepEqual(reads, ['data/a b.dat', 'data/a b.dat']);
});


test('map filename fallback preserves reads, responses and events in both XHR modes', async t => {
  const { context } = fixture(), reads = [];
  Object.assign(context, { performance, console, TextDecoder });
  let available;
  const read = file => { reads.push(file); return file === available ? '{"found":true}' : null; };
  context.NativeHost.fs = {
    readBytes: file => { const value = read(file); return value === null ? null : Buffer.from(value); },
    readBytesAsync: file => Promise.resolve(context.NativeHost.fs.readBytes(file))
  };
  for (const module of ['scheduler', 'events', 'requests'])
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web', module + '.js'), 'utf8'), context);
  t.after(() => context.PMJS.tasks.stop());
  for (const async of [false, true]) for (const binary of [false, true]) for (const entry of [
    { url: 'root/maps/Map001.json', available: 'root/maps/Map001.json', paths: ['root/maps/Map001.json'] },
    { url: 'root/maps/Map001.json', available: 'root/maps/map001.json', paths: ['root/maps/Map001.json', 'root/maps/map001.json'] },
    { url: 'root/MAPS/MAP001.JSON', available: 'root/maps/map001.json', paths: ['root/MAPS/MAP001.JSON', 'root/maps/map001.json'] },
    { url: 'root/maps/Map001.json', paths: ['root/maps/Map001.json', 'root/maps/map001.json'] },
    { url: 'root/maps/map001.json', paths: ['root/maps/map001.json', 'root/maps/map001.json'] },
    { url: 'data/missing.json', paths: ['data/missing.json'] }
  ]) {
    reads.length = 0;
    available = entry.available;
    const request = new context.XMLHttpRequest(), events = [];
    const done = new Promise(resolve => { request.onloadend = () => { events.push('end'); resolve(); }; });
    request.onreadystatechange = () => events.push(request.readyState);
    request.onload = () => events.push('load');
    request.onerror = () => events.push('error');
    request.open('GET', entry.url, async);
    if (binary) request.responseType = 'arraybuffer';
    request.send();
    await done;
    assert.deepEqual(reads, entry.paths);
    const found = entry.available !== undefined;
    assert.equal(request.status, found ? 200 : 404);
    assert.deepEqual(events, [1, ...(async && found ? [2, 3] : []), 4, found ? 'load' : 'error', 'end']);
    if (found) assert.equal(binary ? new TextDecoder().decode(request.response) : request.responseText, '{"found":true}');
  }
});

test('an aborted map read cannot retry or overwrite a reused XHR', async t => {
  const { context } = fixture(), reads = [];
  Object.assign(context, { performance, console, TextDecoder });
  let resolveRead, notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  context.NativeHost.fs = {
    readBytesAsync(file) {
      reads.push(file);
      return new Promise(resolve => { resolveRead = resolve; notifyStarted(); });
    },
    readBytes(file) { reads.push(file); return Buffer.from('replacement'); }
  };
  for (const module of ['scheduler', 'events', 'requests'])
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web', module + '.js'), 'utf8'), context);
  t.after(() => context.PMJS.tasks.stop());
  const request = new context.XMLHttpRequest(), events = [];
  request.onabort = () => events.push('abort');
  request.onload = () => events.push('load');
  request.onerror = () => events.push('error');
  request.onloadend = () => events.push('end');
  request.open('GET', 'root/maps/Map001.json', true); request.send();
  await started;
  request.abort();
  request.open('GET', 'data/replacement.json', false); request.send();
  resolveRead(null);
  await new Promise(setImmediate);
  assert.deepEqual(reads, ['root/maps/Map001.json', 'data/replacement.json']);
  assert.deepEqual(events, ['abort', 'end', 'load', 'end']);
  assert.equal(request.status, 200);
  assert.equal(request.readyState, request.DONE);
  assert.equal(request.responseText, 'replacement');
});

test('empty fetch returns a complete empty response without reading the filesystem', async () => {
  const { context } = fixture();
  Object.assign(context, { performance, console, TextDecoder });
  context.NativeHost.fs = { readBytesAsync() { throw new Error('unexpected file read'); } };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web/events.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web/requests.js'), 'utf8'), context);
  const response = await context.fetch('');
  assert.equal(response.ok, true);
  assert.equal(response.status, 200);
  assert.equal(response.statusText, 'OK');
  assert.equal(response.url, '');
  assert.equal(response.headers.get('content-type'), null);
  assert.equal(await response.text(), '');
  assert.equal((await response.arrayBuffer()).byteLength, 0);
  await assert.rejects(response.json(), { name: 'SyntaxError' });
});

test('file descriptors preserve positions, buffer views and closed-handle errors', async t => {
  const { guest, storage, context } = fixture();
  Object.assign(context, { performance });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web/scheduler.js'), 'utf8'), context);
  t.after(() => context.PMJS.tasks.stop());
  const before = storage.generation();
  const fd = guest.openSync('/save/descriptor', 'w+');
  assert.ok(storage.generation() > before);
  assert.equal(guest.writeSync(fd, 'abcdef'), 6);
  const bytes = Buffer.alloc(5, 255);
  assert.equal(guest.readSync(fd, bytes, 1, 3, 2), 3);
  assert.deepEqual([...bytes], [255, 99, 100, 101, 255]);
  assert.equal(guest.writeSync(fd, Buffer.from('XY'), 0, 2, 1), 2);
  assert.equal(guest.fstatSync(fd).size, 6);
  guest.fsyncSync(fd);
  guest.closeSync(fd);
  assert.equal(storage.readText('descriptor'), 'aXYdef');
  assert.throws(() => guest.readSync(fd, bytes, 0, 1, 0), { code: 'EBADF' });
  assert.throws(() => guest.closeSync(fd), { code: 'EBADF' });
  await new Promise((resolve, reject) => guest.open('/save/descriptor', 'a', (error, append) => {
    if (error) return reject(error);
    guest.write(append, '!', (error, count, value) => {
      if (error) return reject(error);
      try { assert.equal(count, 1); assert.equal(value, '!'); guest.closeSync(append); resolve(); }
      catch (error) { reject(error); }
    });
  }));
  assert.equal(storage.readText('descriptor'), 'aXYdef!');
});

test('callback reads accept a buffer, an options object or both', async () => {
  const { guest, storage, context } = fixture();
  context.PMJS.tasks = { enqueue(callback) { queueMicrotask(callback); } };
  storage.writeText('file', 'abcdef');
  const fd = guest.openSync('/save/file', 'r');
  const read = (...args) => new Promise((resolve, reject) => {
    guest.read(fd, ...args, (error, count, bytes) =>
      error ? reject(error) : resolve(bytes.subarray(0, count).toString()));
  });
  try {
    assert.equal(await read(Buffer.alloc(2)), 'ab');
    assert.equal(await read(Buffer.alloc(3), { position: 0 }), 'abc');
    assert.equal(await read({ length: 3 }), 'cde');
    assert.equal(await read(), 'f');
  } finally { guest.closeSync(fd); }
});

test('fetch reads Blob object URLs and rejects revoked URLs', async t => {
  const { context } = fixture();
  Object.assign(context, { Blob, TextDecoder, performance });
  for (const module of ['scheduler', 'events', 'object-urls', 'requests']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-web', module + '.js'), 'utf8'), context);
  }
  t.after(() => context.PMJS.tasks.stop());
  const url = context.URL.createObjectURL(new Blob([Uint8Array.from([0, 255, 10])]));
  const response = await context.fetch(url);
  assert.equal(response.status, 200);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0, 255, 10]);
  context.URL.revokeObjectURL(url);
  await assert.rejects(context.fetch(url), /object URL is unavailable/);
});

test('async fs rename, unlink, writeFile and mkdir without a callback surface errors instead of swallowing them', async () => {
  const { guest, context } = fixture();
  const warnings = [], delivered = [];
  context.process = {
    emit(event, payload) {
      if (event === 'warning') { warnings.push(payload.code); return true; }
      return false;
    }
  };
  context.PMJS.tasks = { enqueue: fn => delivered.push(fn) };
  guest.rename('/save/missing', '/save/target');
  assert.deepEqual(warnings, ['DEP0013']);
  assert.equal(delivered.length, 1);
  assert.throws(() => delivered[0](), { code: 'ENOENT' });

  guest.unlink('/save/missing');
  assert.equal(delivered.length, 2);
  assert.throws(() => delivered[1](), { code: 'ENOENT' });

  guest.writeFile('/game/readonly.txt', 'data');
  assert.equal(delivered.length, 3);
  assert.throws(() => delivered[2]());

  guest.mkdir('/save');
  assert.equal(delivered.length, 4);
  assert.throws(() => delivered[3](), { code: 'EEXIST' });

  guest.writeFile('/save/ok.txt', 'hello');
  guest.rename('/save/ok.txt', '/save/moved.txt');
  assert.doesNotThrow(() => delivered[4]());
  assert.doesNotThrow(() => delivered[5]());
  assert.equal(guest.readFileSync('/save/moved.txt', 'utf8'), 'hello');
});
