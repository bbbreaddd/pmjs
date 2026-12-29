'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { createGameFilesystem, createStorage } = require('../runner/filesystem/storage.cjs');
const native = require(process.env.PMJS_NATIVE_ADDON || path.resolve(__dirname, '../build/pmjs_native.node'));

const base = temporaryDirectory('pmjs-game-files-base-');
const gameRoot = path.join(base, 'game');
fs.mkdirSync(path.join(gameRoot, 'data'), { recursive: true });
fs.writeFileSync(path.join(gameRoot, 'data/Original.txt'), 'original');
fs.writeFileSync(path.join(gameRoot, 'data/Keep.txt'), 'keep');
fs.mkdirSync(path.join(gameRoot, 'aliases'));
fs.writeFileSync(path.join(gameRoot, 'aliases/Alias.json'), '{"value":"replacement"}');
fs.writeFileSync(path.join(gameRoot, 'aliases/Alias.KEL'), '{"value":"original"}');
fs.mkdirSync(path.join(gameRoot, 'links'));
fs.writeFileSync(path.join(gameRoot, 'links/target.txt'), 'original');
fs.symlinkSync('target.txt', path.join(gameRoot, 'links/source.txt'));
native.initialize({ gameRoot, width: 32, height: 32, windowTitle: 'Writable filesystem' });
test.after(() => { native.runtime.quit(); fs.rmSync(base, { recursive: true, force: true }); });

function fixture(t, config = {}) {
  const root = temporaryDirectory('pmjs-game-files-');
  const overlay = path.join(root, 'save/game-files');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createGameFilesystem(native.fs, overlay);
  const context = vm.createContext({ Buffer, TextDecoder, __pmjsBuiltinRequire: require, performance: { now: () => 0 },
    PMJS: { config }, NativeHost: { fs: host, storage: createStorage(path.join(root, 'save')) } });
  for (const name of ['events', 'scheduler', 'filesystem', 'requests']) {
    const filename = path.resolve(__dirname, '../js/pmjs-web', name + '.js');
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }
  t.after(() => context.PMJS.tasks.stop());
  return { root, gameRoot, overlay, host, context, guest: context.fsModule,
    restart() { return createGameFilesystem(native.fs, overlay); } };
}

function installOmoriFiles(context, host) {
  const { createGameFiles } = require('../patches/omori/game-files.cjs');
  const files = createGameFiles({ native: { fs: host }, read: name => host.readBytes(name) });
  context.NativeHost.fs = host;
  context.NativeHost.runtime = { gameFiles: { resolve: files.resolve, remove: files.remove, rename: files.rename,
    needsDecodedRead: files.needsDecodedRead, readBytesAsync: files.readAsync,
    readBytes: name => files.exists(name) ? files.read(name) : null } };
}

test('OMORI descriptors and stream ranges see the decoded bytes even after replacement', async t => {
  const f = fixture(t);
  const key = 'a'.repeat(32), iv = Buffer.alloc(16, 17);
  const cipher = require('node:crypto').createCipheriv('aes-256-ctr', key, iv);
  const text = '{"name":"René"}';
  f.host.writeBytes('main.key', Buffer.from(key));
  f.host.writeBytes('data/Secret.KEL', Buffer.concat([iv, cipher.update(text), cipher.final()]));
  const { createGameFiles } = require('../patches/omori/game-files.cjs');
  const files = createGameFiles({ native: { fs: f.host }, configuration: { omori: { encryptionKeyFile: 'main.key' } },
    read: name => Buffer.from(f.host.readBytes(name)), readAsync: name => f.host.readBytesAsync(name) });
  f.context.NativeHost.runtime = { gameFiles: { resolve: files.resolve, needsDecodedRead: files.needsDecodedRead,
    readBytes: files.read, readBytesAsync: files.readAsync } };
  const name = '/game/data/Secret.json';
  const fd = f.guest.openSync(name, 'r'), buffer = Buffer.alloc(64);
  assert.equal(f.guest.fstatSync(fd).size, Buffer.byteLength(text));
  const stream = f.guest.createReadStream(name, { start: 9, end: 13, encoding: 'utf8', highWaterMark: 1 });
  stream.on('open', () => f.guest.writeFileSync(name, '{"name":"other"}'));
  let output = '';
  for await (const chunk of stream) output += chunk;
  assert.equal(output, 'René');
  assert.equal(buffer.toString('utf8', 0, f.guest.readSync(fd, buffer, 0, buffer.length, null)), text);
  f.guest.closeSync(fd);
  assert.equal(f.guest.readFileSync(name, 'utf8'), '{"name":"other"}');
});

test('OMORI writable descriptors and backup renames preserve decoded bytes', t => {
  const f = fixture(t);
  const key = 'a'.repeat(32), iv = Buffer.alloc(16, 17);
  const cipher = require('node:crypto').createCipheriv('aes-256-ctr', key, iv);
  const contents = Buffer.from('{"name":"René"}');
  const ciphertext = Buffer.concat([iv, cipher.update(contents), cipher.final()]);
  f.host.writeBytes('main.key', Buffer.from(key));
  f.host.writeBytes('data/Append.KEL', ciphertext);
  f.host.writeBytes('data/Backup.KEL', ciphertext);
  const { createGameFiles } = require('../patches/omori/game-files.cjs');
  function install(host) {
    const files = createGameFiles({ native: { fs: host }, configuration: { omori: { encryptionKeyFile: 'main.key' } },
      read: name => Buffer.from(host.readBytes(name)) });
    f.context.NativeHost.fs = host;
    f.context.NativeHost.runtime = { gameFiles: { ...files,
      readBytes: name => files.exists(name) ? files.read(name) : null } };
  }
  install(f.host);
  const name = '/game/data/Append.json';
  const numeric = f.guest.openSync(name, fs.constants.O_RDONLY | fs.constants.O_SYNC);
  const buffer = Buffer.alloc(ciphertext.length);
  assert.equal(f.guest.readSync(numeric, buffer, 0, buffer.length, 0), contents.length);
  assert.deepEqual(buffer.subarray(0, contents.length), contents);
  f.guest.closeSync(numeric);

  const append = f.guest.openSync(name, 'a');
  f.guest.writeSync(append, ' ');
  f.guest.closeSync(append);
  f.guest.renameSync('/game/data/Backup.json', '/game/data/Backup.bak');
  assert.deepEqual(f.guest.readFileSync(name), Buffer.concat([contents, Buffer.from(' ')]));
  const writable = f.guest.openSync(name, 'r+');
  try {
    f.guest.renameSync(name, 'data/Append.bak');
    f.guest.writeSync(writable, 'r', 9, 'utf8');
  } finally { f.guest.closeSync(writable); }
  install(f.restart());
  assert.equal(f.guest.readFileSync('data/Append.bak', 'utf8'), '{"name":"rené"} ');
  assert.deepEqual(f.guest.readFileSync('/game/data/Backup.bak'), contents);
  assert.equal(f.guest.existsSync('/game/data/Backup.json'), false);
});

test('deleting a logical OMORI file hides every encrypted/plain variant across remounts', t => {
  const f = fixture(t); installOmoriFiles(f.context, f.host);
  assert.equal(f.guest.readFileSync('/game/aliases/Alias.KEL', 'utf8'), '{"value":"replacement"}');
  f.guest.unlinkSync('/game/aliases/Alias.json');
  installOmoriFiles(f.context, f.restart());
  for (const name of ['Alias.json', 'Alias.KEL']) {
    assert.equal(f.guest.existsSync('/game/aliases/' + name), false);
    assert.throws(() => f.guest.readFileSync('/game/aliases/' + name), { code: 'ENOENT' });
  }
  assert.equal(fs.readFileSync(path.join(gameRoot, 'aliases/Alias.KEL'), 'utf8'), '{"value":"original"}');
  f.guest.writeFileSync('/game/aliases/Alias.json', '{"value":"new"}');
  assert.equal(f.guest.readFileSync('/game/aliases/Alias.KEL', 'utf8'), '{"value":"new"}');
});

test('renaming a logical OMORI file does not expose its old encrypted counterpart', t => {
  const f = fixture(t); installOmoriFiles(f.context, f.host);
  f.guest.renameSync('/game/aliases/Alias.KEL', '/game/aliases/Moved.KEL');
  installOmoriFiles(f.context, f.restart());
  assert.equal(f.guest.existsSync('/game/aliases/Alias.json'), false);
  assert.equal(f.guest.existsSync('/game/aliases/Alias.KEL'), false);
  assert.equal(f.guest.readFileSync('/game/aliases/Moved.json', 'utf8'), '{"value":"replacement"}');
  f.guest.renameSync('/game/aliases/Moved.json', '/game/aliases/moved.KEL');
  assert.equal(f.guest.readFileSync('/game/aliases/Moved.json', 'utf8'), '{"value":"replacement"}');
});

test('native readers capture originals and overlays and close descriptors', t => {
  const { host } = fixture(t), files = () => fs.readdirSync('/proc/self/fd').length;
  const before = files(), original = host.openRead('DATA/Original.TXT', 2);
  host.writeBytes('data/Original.txt', Buffer.from('changed'));
  const overlay = host.openRead('data/original.txt', 1);
  assert.equal(files(), before + 2);
  host.writeBytes('data/Original.txt', Buffer.from('replacement')); host.remove('data/Original.txt');
  assert.equal(Buffer.from(original.read(3)).toString(), 'igi');
  assert.equal(Buffer.from(overlay.read(2)).toString(), 'ha');
  assert.equal(Buffer.from(overlay.read(100)).toString(), 'nged');
  assert.equal(overlay.read(1).length, 0);
  original.close(); overlay.close(); overlay.close();
  assert.equal(files(), before);
  assert.equal(host.openRead('data/Original.txt'), null);
  assert.equal(host.openRead('../escape'), null);
  assert.throws(() => host.openRead('data'), error => error.code === 'EISDIR');
  assert.throws(() => overlay.read(1), error => error.code === 'EBADF');
});

test('native and save reader finalizers close abandoned descriptors', () => {
  const script = `
    const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
    const native = require(${JSON.stringify(process.env.PMJS_NATIVE_ADDON || path.resolve(__dirname, '../build/pmjs_native.node'))});
    const { createStorage } = require(${JSON.stringify(path.resolve(__dirname, '../runner/filesystem/storage.cjs'))});
    const root = ${JSON.stringify(temporaryDirectory('pmjs-reader-gc-'))};
    fs.writeFileSync(path.join(root, 'input'), 'abcdef');
    native.initialize({ gameRoot: root, assetRoot: '', width: 16, height: 16, windowTitle: 'reader finalizers' });
    const storage = createStorage(root), files = () => fs.readdirSync('/proc/self/fd').length;
    async function main() {
      for (const host of [native.fs, storage]) {
        const before = files();
        for (let i = 0; i < 8; i++) host.openRead('input').read(1);
        assert.equal(files(), before + 8);
        global.gc(); await new Promise(setImmediate);
        global.gc(); await new Promise(setImmediate);
        assert.equal(files(), before);
      }
      const context = vm.createContext({ Buffer, performance, __pmjsBuiltinRequire: require,
        PMJS: { config: {} }, NativeHost: { fs: native.fs, storage } });
      for (const name of ['scheduler', 'filesystem']) {
        vm.runInContext(fs.readFileSync(path.join(${JSON.stringify(path.resolve(__dirname, '../js/pmjs-web'))},
          name + '.js'), 'utf8'), context);
      }
      const open = name => new Promise(resolve => context.fsModule.createReadStream(name).once('open', resolve));
      const kept = context.fsModule.createReadStream('/save/input');
      await new Promise(resolve => kept.once('open', resolve));
      const before = files();
      const abandoned = await Promise.all([open('input'), open('/save/input')]);
      await context.PMJS.tasks.idle();
      assert.equal(files(), before + 2);
      global.gc(); await new Promise(setImmediate);
      global.gc(); await new Promise(setImmediate);
      assert.equal(files(), before);
      for (const fd of abandoned) assert.throws(() => context.fsModule.fstatSync(fd), { code: 'EBADF' });
      assert.equal(context.fsModule.fstatSync(kept.fd).size, 6);
      context.PMJS.tasks.stop();
    }
    main().catch(error => { console.error(error); process.exitCode = 1; })
      .finally(() => { native.runtime.quit(); fs.rmSync(root, { recursive: true, force: true }); });
  `;
  const result = spawnSync(process.execPath, ['--expose-gc', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('guest streams range and decode captured game and save files with bounded reads', async t => {
  const { context, guest } = fixture(t);
  context.PMJS.tasks.enqueue = callback => setImmediate(callback);
  const bytes = Buffer.concat([Buffer.from('abé🌙cd'), Buffer.alloc(256 * 1024, 97)]);
  for (const route of ['/game/data/stream', '/save/stream']) {
    guest.writeFileSync(route, bytes);
    const stream = guest.createReadStream(route, { start: 2, end: 7, encoding: 'utf8', highWaterMark: 1 });
    stream.on('open', () => guest.writeFileSync(route, 'replacement'));
    let output = '';
    for await (const chunk of stream) output += chunk;
    assert.equal(output, 'é🌙');
    assert.equal(guest.readFileSync(route, 'utf8'), 'replacement');
    guest.writeFileSync(route, bytes);
    const sizes = [];
    for await (const chunk of guest.createReadStream(route)) sizes.push(chunk.length);
    assert.equal(sizes.reduce((sum, size) => sum + size, 0), bytes.length);
    assert.ok(sizes.every(size => size <= 65536));
  }
});

test('binary and encoded writes match Node and are visible to fs, fetch and XHR', async t => {
  const { guest, context, host, gameRoot, root } = fixture(t);
  const source = Buffer.from([9, 0, 127, 128, 255, 195, 40, 8]).subarray(1, 7);
  const reference = path.join(root, 'reference');
  fs.writeFileSync(reference, source); guest.writeFileSync('/game/data/Binary.bin', source);
  assert.deepEqual(guest.readFileSync('data/binary.BIN'), fs.readFileSync(reference));
  assert.deepEqual(Buffer.from(host.readBytes('DATA/Binary.bin')), source);
  const promise = context.fetch('data/Binary.bin'); await context.PMJS.tasks.idle();
  assert.deepEqual(Buffer.from(await (await promise).arrayBuffer()), source);
  const request = new context.XMLHttpRequest();
  request.open('GET', 'data/Binary.bin', false); request.responseType = 'arraybuffer'; request.send();
  assert.equal(request.status, 200); assert.deepEqual(Buffer.from(request.response), source);
  for (const encoding of ['utf8', 'hex', 'base64']) {
    const value = encoding === 'utf8' ? 'René' : source.toString(encoding);
    fs.writeFileSync(reference, value, encoding);
    guest.writeFileSync('data/Encoded.txt', value, { encoding });
    assert.deepEqual(guest.readFileSync('data/Encoded.txt'), fs.readFileSync(reference));
  }
  assert.equal(fs.existsSync(path.join(gameRoot, 'data/Binary.bin')), false);
});

test('copy-on-write replaces originals, merges listings and preserves case-insensitive aliases', t => {
  const { guest, host, gameRoot, restart } = fixture(t);
  guest.writeFileSync('DATA/original.TXT', 'replacement');
  guest.writeFileSync('data/ORIGINAL.txt', 'latest');
  assert.equal(host.readText('data/Original.txt'), 'latest');
  assert.deepEqual(guest.readdirSync('data').map(value => value.toLowerCase()).sort(), ['keep.txt', 'original.txt']);
  assert.equal(guest.statSync('data/ORIGINAL.txt').isDirectory(), false);
  assert.equal(fs.readFileSync(path.join(gameRoot, 'data/Original.txt'), 'utf8'), 'original');
  assert.equal(restart().readText('DATA/ORIGINAL.TXT'), 'latest');
});

test('file and directory stat predicates match Node for game files, overlays and saves', t => {
  const { guest, gameRoot, root } = fixture(t);
  guest.writeFileSync('data/new.txt', 'overlay');
  const overlayReference = path.join(root, 'node-overlay.txt');
  fs.writeFileSync(overlayReference, 'overlay');
  guest.mkdirSync('/save/nested', { recursive: true });
  guest.writeFileSync('/save/nested/save.txt', 'save');
  for (const [name, physical] of [
    ['data/Keep.txt', path.join(gameRoot, 'data/Keep.txt')],
    ['data/new.txt', overlayReference],
    ['data', path.join(gameRoot, 'data')],
    ['/save', path.join(root, 'save')],
    ['/save/nested', path.join(root, 'save/nested')],
    ['/save/nested/save.txt', path.join(root, 'save/nested/save.txt')]
  ]) {
    const actual = guest.statSync(name), expected = fs.statSync(physical);
    assert.equal(actual.isFile(), expected.isFile(), name);
    assert.equal(actual.isDirectory(), expected.isDirectory(), name);
  }
  assert.throws(() => guest.statSync('/save/missing'), { code: 'ENOENT' });
  assert.throws(() => guest.statSync('data/missing'), { code: 'ENOENT' });
});

test('append copies up original files and preserves the merged contents across restart', t => {
  const { guest, host, gameRoot, restart } = fixture(t);
  guest.appendFileSync('data/Original.txt', '\nfirst');
  guest.appendFileSync('DATA/ORIGINAL.TXT', Buffer.from([0, 255]));
  const expected = Buffer.concat([Buffer.from('original\nfirst'), Buffer.from([0, 255])]);
  assert.deepEqual(guest.readFileSync('data/Original.txt'), expected);
  assert.deepEqual(Buffer.from(restart().readBytes('data/Original.txt')), expected);
  assert.equal(fs.readFileSync(path.join(gameRoot, 'data/Original.txt'), 'utf8'), 'original');
  guest.appendFileSync('data/new.log', 'created');
  assert.equal(host.readText('data/new.log'), 'created');
});

test('game write flags apply to original and overlay files', t => {
  const { guest, host, restart } = fixture(t);
  assert.throws(() => guest.writeFileSync('data/Original.txt', 'changed', { flag: 'wx' }),
    { code: 'EEXIST' });
  assert.equal(host.readText('data/Original.txt'), 'original');

  guest.writeFileSync('data/Original.txt', '+appended', { flag: 'a' });
  assert.equal(host.readText('data/Original.txt'), 'original+appended');
  assert.equal(restart().readText('data/Original.txt'), 'original+appended');

  guest.writeFileSync('data/new-exclusive.txt', 'created', { flag: 'wx' });
  assert.throws(() => guest.writeFileSync('data/new-exclusive.txt', 'overwrite', { flag: 'wx' }),
    { code: 'EEXIST' });
  guest.writeFileSync('data/new-exclusive.txt', '+tail', { flag: 'a' });
  assert.equal(host.readText('data/new-exclusive.txt'), 'created+tail');
  assert.throws(() => guest.writeFileSync('data/Original.txt', 'x', { flag: 'unsupported' }),
    { code: 'EINVAL' });
});

test('unlink hides original and copied-up files persistently, then allows recreation', t => {
  const { guest, host, restart, gameRoot } = fixture(t);
  guest.unlinkSync('data/Original.txt');
  assert.equal(host.exists('data/Original.txt'), false);
  assert.throws(() => guest.readFileSync('data/Original.txt'), { code: 'ENOENT' });
  assert.deepEqual(guest.readdirSync('data'), ['Keep.txt']);
  assert.equal(restart().exists('data/Original.txt'), false);
  guest.writeFileSync('data/Original.txt', 'new');
  assert.equal(host.readText('data/Original.txt'), 'new');
  guest.unlinkSync('data/Original.txt');
  assert.equal(restart().exists('data/Original.txt'), false);
  assert.equal(fs.readFileSync(path.join(gameRoot, 'data/Original.txt'), 'utf8'), 'original');
  assert.throws(() => guest.unlinkSync('missing'), { code: 'ENOENT' });
  assert.throws(() => guest.unlinkSync('data'), { code: 'EISDIR' });
});

test('mkdir and file errors match the Node scenarios; writes cannot escape the overlay', t => {
  const { guest, host, root, gameRoot } = fixture(t);
  for (const operation of [
    api => api.writeFileSync('missing/file', 'x'),
    api => api.mkdirSync('missing/child'),
    api => api.mkdirSync('data'),
    api => api.writeFileSync('data', 'x'),
    api => api.mkdirSync('data/Original.txt/child', { recursive: true })
  ]) {
    const reference = {
      writeFileSync: (name, ...args) => fs.writeFileSync(path.join(gameRoot, name), ...args),
      mkdirSync: (name, ...args) => fs.mkdirSync(path.join(gameRoot, name), ...args)
    };
    let expected; try { operation(reference); } catch (error) { expected = error.code; }
    assert.ok(expected); assert.throws(() => operation(guest), { code: expected });
  }
  guest.mkdirSync('new/nested', { recursive: true });
  guest.mkdirSync('new/nested', { recursive: true });
  guest.writeFileSync('new/nested/result', 'okay');
  assert.equal(host.readText('new/nested/result'), 'okay');
  assert.throws(() => host.writeBytes('../../escape', Buffer.from('x')), /invalid game write path/);
  assert.equal(fs.existsSync(path.join(root, 'escape')), false);
  assert.throws(() => guest.renameSync('data/Keep.txt', '/save/moved'), { code: 'EXDEV' });
});

test('rename copies the merged directory tree and persists source deletion without modifying originals', t => {
  const { guest, host, restart, gameRoot } = fixture(t);
  guest.writeFileSync('data/Original.txt', 'updated');
  guest.writeFileSync('data/Extra.txt', 'extra');
  guest.unlinkSync('data/Keep.txt');
  guest.renameSync('data', 'moved');
  assert.equal(host.exists('data'), false);
  assert.deepEqual(guest.readdirSync('moved'), ['Extra.txt', 'Original.txt']);
  assert.equal(host.readText('moved/Original.txt'), 'updated');
  assert.equal(restart().exists('data'), false);
  assert.equal(host.readText('moved/Extra.txt'), 'extra');
  guest.renameSync('moved/Original.txt', 'moved/Extra.txt');
  assert.equal(host.readText('moved/Extra.txt'), 'updated');
  assert.equal(host.exists('moved/Original.txt'), false);
  guest.mkdirSync('data');
  assert.deepEqual(guest.readdirSync('data'), [], 'recreated deleted directory stays opaque');
  assert.equal(fs.readFileSync(path.join(gameRoot, 'data/Original.txt'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(gameRoot, 'data/Keep.txt'), 'utf8'), 'keep');
});

test('rename validation preserves the source on invalid destination and matches Node errors', t => {
  const { guest, host, gameRoot } = fixture(t);
  for (const [from, to] of [['missing', 'destination'], ['data', 'data/child'],
    ['data/Original.txt', 'data'], ['data', 'data/Original.txt']]) {
    let expected; try { fs.renameSync(path.join(gameRoot, from), path.join(gameRoot, to)); }
    catch (error) { expected = error.code; }
    assert.ok(expected); assert.throws(() => guest.renameSync(from, to), { code: expected });
  }
  assert.equal(host.readText('data/Original.txt'), 'original');
  guest.renameSync('data/Original.txt', 'result');
  assert.equal(host.readText('result'), 'original');
  assert.equal(host.exists('data/Original.txt'), false);
});

test('an overlay rename preserves writes through an open descriptor', t => {
  const { guest, restart } = fixture(t);
  guest.writeFileSync('data/fd.txt', 'original');
  const fd = guest.openSync('data/fd.txt', 'r+');
  try {
    guest.renameSync('data/fd.txt', 'data/moved.txt');
    guest.writeSync(fd, 'new', 0, 'utf8');
    assert.equal(guest.readFileSync('data/moved.txt', 'utf8'), 'newginal');
    assert.equal(restart().readText('data/moved.txt'), 'newginal');
    const rename = fs.renameSync;
    fs.renameSync = function(from, to) {
      rename(from, to);
      if (to.endsWith('/recovered-fd.txt')) throw new Error('interrupted inode move');
    };
    try {
      assert.throws(() => guest.renameSync('data/moved.txt', 'data/recovered-fd.txt'), /interrupted inode move/);
    } finally {
      fs.renameSync = rename;
    }
    restart();
    guest.writeSync(fd, 'old', 0, 'utf8');
    assert.equal(guest.readFileSync('data/recovered-fd.txt', 'utf8'), 'oldginal');
    assert.equal(guest.existsSync('data/moved.txt'), false);
  } finally {
    guest.closeSync(fd);
  }
});

test('game rename preserves a symlink and save unlink removes links themselves', t => {
  const { guest, root, restart } = fixture(t);
  guest.renameSync('links/source.txt', 'links/moved-link.txt');
  restart();
  assert.equal(guest.lstatSync('links/moved-link.txt').isSymbolicLink(), true);
  assert.equal(guest.readFileSync('links/moved-link.txt', 'utf8'), 'original');
  guest.writeFileSync('links/target.txt', 'replacement');
  assert.equal(guest.readFileSync('links/moved-link.txt', 'utf8'), 'replacement');
  for (const target of ['folder', 'missing']) {
    const name = 'link-' + target;
    const physical = path.join(root, 'save', name);
    if (target === 'folder') guest.mkdirSync('/save/folder');
    fs.symlinkSync(target, physical);
    assert.equal(guest.lstatSync('/save/' + name).isSymbolicLink(), true);
    guest.unlinkSync('/save/' + name);
    assert.equal(fs.lstatSync(physical, { throwIfNoEntry: false }), undefined);
  }
});

test('local requests and fs share the save mount', async t => {
  const { guest, context } = fixture(t, { virtualFiles: { saveDirectories: ['aliases'] } });
  const url = 'file:///game/aliases/Alias.json#section';
  guest.writeFileSync('/game/aliases/Alias.json', 'current save');
  assert.equal(await (await context.fetch(url)).text(), 'current save');
  guest.writeFileSync('/game/aliases/Alias#name.json', 'literal');
  assert.equal(await (await context.fetch('aliases/Alias%23name.json#section')).text(), 'literal');
  for (const async of [false, true]) {
    const request = new context.XMLHttpRequest();
    request.open('GET', url, async);
    const loaded = new Promise(resolve => { request.onloadend = resolve; });
    request.send();
    await loaded;
    assert.equal(request.responseText, 'current save');
  }
});

test('whole-file operations use open descriptors at their current position on both mounts', async t => {
  const { guest } = fixture(t);
  for (const name of ['/save/slot', 'data/slot']) {
    const fd = guest.openSync(name, 'w+');
    guest.writeFileSync(fd, 'ab');
    guest.appendFileSync(fd, 'c');
    await new Promise((resolve, reject) => guest.writeFile(fd, '64', 'hex',
      error => error ? reject(error) : resolve()));
    assert.equal(guest.readFileSync(name, 'utf8'), 'abcd');
    assert.equal(guest.readFileSync(fd).length, 0);
    guest.closeSync(fd);
    assert.throws(() => guest.writeFileSync(fd, 'lost'), { code: 'EBADF' });
    assert.throws(() => guest.readFileSync(fd), { code: 'EBADF' });
    assert.equal(guest.existsSync(String(fd)), false);

    const reader = guest.openSync(name, 'r');
    guest.readSync(reader, Buffer.alloc(1), 0, 1, null);
    const rest = await new Promise((resolve, reject) => guest.readFile(reader, 'utf8',
      (error, data) => error ? reject(error) : resolve(data)));
    assert.equal(rest, 'bcd');
    assert.throws(() => guest.writeFileSync(reader, 'x'), { code: 'EBADF' });
    guest.closeSync(reader);
  }
});

test('read streams honor supplied descriptors, positions and ownership', async t => {
  const { guest } = fixture(t);
  const fd = guest.openSync('data/Original.txt', 'r');
  guest.readSync(fd, Buffer.alloc(2), 0, 2, null);
  const read = async options => {
    const stream = guest.createReadStream('data/Keep.txt', { fd, highWaterMark: 2, ...options });
    assert.equal(stream.fd, fd);
    let text = '';
    for await (const chunk of stream) text += chunk;
    return text;
  };
  assert.equal(await read({ start: 1, end: 3, autoClose: false }), 'rig');
  assert.equal(await read({}), 'iginal');
  assert.throws(() => guest.fstatSync(fd), { code: 'EBADF' });
});

test('stream open descriptors can be inspected and read on both mounts', async t => {
  const { guest } = fixture(t);
  for (const name of ['data/stream.txt', '/save/stream.txt']) {
    guest.writeFileSync(name, 'stream contents');
    const stream = guest.createReadStream(name);
    const [fd] = await require('node:events').once(stream, 'open');
    assert.equal(guest.fstatSync(fd).size, 15);
    const bytes = Buffer.alloc(6);
    assert.equal(guest.readSync(fd, bytes, 0, bytes.length, 0), bytes.length);
    assert.equal(bytes.toString(), 'stream');
    let contents = '';
    for await (const chunk of stream) contents += chunk;
    assert.equal(contents, 'stream contents');
    assert.throws(() => guest.fstatSync(fd), { code: 'EBADF' });
  }
});

test('game file open accepts Node exclusive flag aliases', t => {
  const { guest } = fixture(t);
  for (const flag of ['xa', 'xw']) {
    const name = 'data/' + flag;
    guest.closeSync(guest.openSync(name, flag));
    assert.throws(() => guest.openSync(name, flag), { code: 'EEXIST' });
  }
});

test('native image decoding reads a generated file through the shared VFS', async t => {
  const { guest } = fixture(t);
  const png = Buffer.from(fs.readFileSync(path.join(__dirname, 'assets/fixture.png.b64'), 'utf8'), 'base64');
  guest.writeFileSync('generated.png', png);
  const image = await native.images.loadAsync('generated.png');
  assert.equal(image.width, 2); assert.equal(image.height, 2);
  native.images.release(image.handle);
});

test('async writes preserve callback ordering and report failures without losing the previous file', async t => {
  const { guest, context, host } = fixture(t);
  const calls = [];
  guest.writeFile('result', 'success', error => calls.push(error));
  assert.deepEqual(calls, []); await context.PMJS.tasks.idle(); assert.deepEqual(calls, [null]);
  guest.writeFile('missing/result', 'failure', error => calls.push(error.code));
  await context.PMJS.tasks.idle(); assert.deepEqual(calls, [null, 'ENOENT']);
  assert.equal(host.readText('result'), 'success');
});

test('a rename interrupted after destination installation recovers on remount', t => {
  const { guest, overlay, restart, host } = fixture(t);
  const original = fs.renameSync;
  fs.renameSync = function(from, to) {
    original(from, to);
    if (path.basename(from) === 'value' && to.endsWith('/moved')) {
      throw new Error('simulated interruption after destination rename');
    }
  };
  try { assert.throws(() => guest.renameSync('data', 'moved'), /simulated interruption/); }
  finally { fs.renameSync = original; }
  assert.equal(fs.existsSync(path.join(overlay, 'rename.json')), true);
  restart();
  assert.equal(host.exists('data'), false);
  assert.equal(host.readText('moved/Original.txt'), 'original');
  assert.equal(host.readText('moved/Keep.txt'), 'keep');
  assert.equal(fs.existsSync(path.join(overlay, 'rename.json')), false);
});

test('remount removes orphan staging and preserves the journaled rename until recovery', t => {
  const { overlay, restart, host } = fixture(t);
  for (const name of ['rename-Orphan', 'rename-Partial', 'rename-Active']) {
    fs.mkdirSync(path.join(overlay, name));
    fs.writeFileSync(path.join(overlay, name, 'value'), name);
  }
  fs.mkdirSync(path.join(overlay, 'other-work'));
  fs.writeFileSync(path.join(overlay, 'rename.json'), JSON.stringify({
    source: 'data/Original.txt', destination: 'recovered', directory: false, staging: 'rename-Active'
  }));
  restart();
  assert.equal(host.readText('recovered'), 'rename-Active');
  assert.equal(host.exists('data/Original.txt'), false);
  assert.equal(fs.existsSync(path.join(overlay, 'rename.json')), false);
  assert.equal(fs.existsSync(path.join(overlay, 'other-work')), true);
  assert.equal(fs.readdirSync(overlay).some(name => /^rename-/.test(name)), false);
  fs.mkdirSync(path.join(overlay, 'rename-WithoutJournal'));
  restart();
  assert.equal(fs.existsSync(path.join(overlay, 'rename-WithoutJournal')), false);
});

test('invalid rename intent fails visibly before orphan cleanup', t => {
  const { overlay, restart } = fixture(t);
  fs.mkdirSync(path.join(overlay, 'rename-Retained'));
  fs.writeFileSync(path.join(overlay, 'rename.json'), JSON.stringify({
    source: 'data', destination: 'moved', directory: true, staging: '../escape'
  }));
  assert.throws(restart, /invalid game filesystem rename journal/);
  assert.equal(fs.existsSync(path.join(overlay, 'rename-Retained')), true);
  for (const intent of [null, false, {}, { source: 'data', destination: 'moved', staging: 'rename-Retained' }]) {
    fs.writeFileSync(path.join(overlay, 'rename.json'), JSON.stringify(intent));
    assert.throws(restart, /invalid game filesystem rename journal/);
    assert.equal(fs.existsSync(path.join(overlay, 'rename-Retained')), true);
  }
});

test('long logical paths remain deletable and deleted after remount', t => {
  const { guest, host, restart } = fixture(t);
  const directory = 'x'.repeat(80), name = directory + '/' + 'y'.repeat(80);
  guest.mkdirSync(directory);
  guest.writeFileSync(name, 'long path');
  guest.unlinkSync(name);
  assert.equal(restart().exists(name), false);
  guest.writeFileSync(name, 'recreated');
  assert.equal(host.readText(name), 'recreated');
});

test('failed atomic file replacement keeps the previous content and removes its temporary file', t => {
  const { guest, host, overlay } = fixture(t);
  guest.writeFileSync('result', 'previous');
  const original = fs.renameSync;
  fs.renameSync = function(from, to) {
    if (to === path.join(overlay, 'files/result')) throw new Error('simulated write failure');
    return original(from, to);
  };
  try { assert.throws(() => guest.writeFileSync('result', 'lost'), /simulated write failure/); }
  finally { fs.renameSync = original; }
  assert.equal(host.readText('result'), 'previous');
  assert.deepEqual(fs.readdirSync(path.join(overlay, 'files')), ['result']);
});

function coloredPng(width, color) {
  return require('./helpers/png.cjs').png(width, 1,
    Buffer.from(Array.from({ length: width * 4 }, (_, i) => color[i % 4])));
}
function imagePixel(image, x = 0) {
  const canvas = native.canvas.create(image.width, image.height);
  try {
    native.canvas.drawImage(canvas.handle, image.handle, 0, 0, image.width, image.height,
      0, 0, image.width, image.height, 1);
    return Array.from(native.canvas.readPixels(canvas.handle, x, 0, 1, 1));
  } finally { native.canvas.release(canvas.handle); }
}

test('image replacement admits current pixels and preserves retained and lazy old owners', async t => {
  const { guest } = fixture(t);
  guest.writeFileSync('versioned.png', coloredPng(1, [255, 0, 0, 255]));
  const old = native.images.load('versioned.png');
  const retained = await native.images.loadAsync('versioned.png', true);
  assert.equal(retained.handle, old.handle);
  guest.writeFileSync('versioned.png', coloredPng(2, [0, 0, 255, 255]));
  const current = await native.images.loadAsync('versioned.png', true);
  try {
    assert.notEqual(current.handle, old.handle);
    assert.equal(current.width, 2); assert.equal(old.width, 1);
    assert.deepEqual(imagePixel(old), [255, 0, 0, 255]);
    assert.deepEqual(imagePixel(retained), [255, 0, 0, 255]);
    assert.deepEqual(imagePixel(current, 1), [0, 0, 255, 255]);
  } finally { for (const image of [old, retained, current]) native.images.release(image.handle); }
});

test('lazy image CPU pixels retain their upload after replacement, deletion and recreation', t => {
  const { guest } = fixture(t);
  guest.writeFileSync('lazy.png', coloredPng(1, [255, 0, 0, 255]));
  const old = native.images.load('lazy.png');
  guest.writeFileSync('lazy.png', coloredPng(2, [0, 0, 255, 255]));
  const second = native.images.load('lazy.png');
  guest.unlinkSync('lazy.png');
  assert.throws(() => native.images.load('lazy.png'), /cannot load image/);
  guest.writeFileSync('lazy.png', coloredPng(3, [0, 255, 0, 255]));
  const current = native.images.load('lazy.png');
  try {
    assert.equal(current.width, 3);
    assert.deepEqual(imagePixel(old), [255, 0, 0, 255]);
    assert.deepEqual(imagePixel(second, 1), [0, 0, 255, 255]);
    assert.deepEqual(imagePixel(current, 2), [0, 255, 0, 255]);
    for (let frame = 0; frame < 62; frame++) { native.beginFrame(); native.renderScene(); }
    assert.deepEqual(imagePixel(old), [255, 0, 0, 255], 'expiration of the CPU cache cannot reopen the replaced file');
  } finally { for (const image of [old, second, current]) native.images.release(image.handle); }
});

test('replacement during pending image loads preserves each file version and coalesces only matching sources', async t => {
  const { guest } = fixture(t);
  guest.writeFileSync('pending.png', coloredPng(1, [255, 0, 0, 255]));
  const before = native.images.memory(0);
  const first = native.images.loadAsync('pending.png');
  const alias = native.images.loadAsync('PENDING.png', true);
  guest.writeFileSync('pending.png', coloredPng(2, [0, 0, 255, 255]));
  const replacement = native.images.loadAsync('pending.png');
  const queued = native.images.memory(0);
  assert.equal(queued.decodeJobs - before.decodeJobs, 2);
  assert.equal(queued.coalescedRequests - before.coalescedRequests, 1);
  const [old, shared, current] = await Promise.all([first, alias, replacement]);
  try {
    assert.equal(old.handle, shared.handle); assert.notEqual(old, shared);
    assert.notEqual(old.handle, current.handle);
    assert.equal(old.width, 1); assert.equal(current.width, 2);
    assert.deepEqual(imagePixel(old), [255, 0, 0, 255]);
    assert.deepEqual(imagePixel(current, 1), [0, 0, 255, 255]);
  } finally { for (const image of [old, shared, current]) native.images.release(image.handle); }
});

test('desktop metadata follows actual overlay bytes, links, directories and deletion markers', t => {
  const { host, guest, gameRoot, restart } = fixture(t);
  const original = fs.statSync(path.join(gameRoot, 'data/Original.txt'));
  assert.equal(guest.statSync('/game/DATA/original.TXT').size, original.size);
  assert.equal(guest.statSync('/game/data/Original.txt').mtimeMs, original.mtimeMs);
  assert.equal(guest.statSync('/game/data').isDirectory(), true);
  guest.writeFileSync('/game/data/Original.txt', 'a longer overlay');
  assert.equal(guest.statSync('/game/data/Original.txt').size, Buffer.byteLength('a longer overlay'));
  assert.equal(fs.readFileSync(path.join(gameRoot, 'data/Original.txt'), 'utf8'), 'original');
  host.makeDirectory('data/empty');
  assert.equal(guest.lstatSync('/game/data/empty').isDirectory(), true);
  guest.rmdirSync('/game/data/empty');
  assert.equal(guest.existsSync('/game/data/empty'), false);
  guest.mkdirSync('/game/data/remove-me');
  guest.writeFileSync('/game/data/remove-me/file', 'data');
  assert.throws(() => guest.rmdirSync('/game/data/remove-me'), { code: 'ENOTEMPTY' });
  guest.rmSync('/game/data/remove-me', { recursive: true });
  assert.equal(guest.existsSync('/game/data/remove-me/file'), false);
  restart();
  assert.equal(guest.existsSync('/game/data/remove-me'), false);
});

test('case-only renames preserve requested spelling for original and overlay trees across remount', t => {
  const { guest, restart } = fixture(t);
  guest.renameSync('data/Original.txt', 'data/ORIGINAL.TXT');
  assert.ok(guest.readdirSync('data').includes('ORIGINAL.TXT'));
  assert.ok(!guest.readdirSync('data').includes('Original.txt'));
  assert.equal(guest.readFileSync('DATA/original.txt', 'utf8'), 'original');
  guest.writeFileSync('data/extra', 'overlay');
  guest.renameSync('data/extra', 'data/EXTRA');
  guest.renameSync('data', 'DATA');
  assert.ok(guest.readdirSync('.').includes('DATA'));
  const host = restart();
  assert.deepEqual(Array.from(host.readDirectory('data')).sort(), ['EXTRA', 'Keep.txt', 'ORIGINAL.TXT']);
  assert.equal(host.readText('data/extra'), 'overlay');
  assert.equal(fs.readFileSync(path.join(gameRoot, 'data/Original.txt'), 'utf8'), 'original');
});

test('recursive mkdir returns guest-visible first-created paths in sync, callback and promise APIs', async t => {
  const { guest, root } = fixture(t);
  const reference = path.join(root, 'reference');
  fs.mkdirSync(reference);
  for (const prefix of ['/save', '/game', '.']) {
    const first = prefix + '/created-' + (prefix === '/save' ? 'save' : prefix === '/game' ? 'game' : 'relative');
    const nodeFirst = fs.mkdirSync(path.join(reference, path.basename(first), 'nested'), { recursive: true });
    assert.equal(guest.mkdirSync(first + '/nested', { recursive: true }),
      prefix + '/' + path.relative(reference, nodeFirst));
    assert.equal(guest.mkdirSync(first + '/nested', { recursive: true }), undefined);
    const value = await new Promise((resolve, reject) => guest.mkdir(first + '/callback/deep',
      { recursive: true }, (error, result) => error ? reject(error) : resolve(result)));
    assert.equal(value, first + '/callback');
    assert.equal(await guest.promises.mkdir(first + '/promise/deep', { recursive: true }), first + '/promise');
  }
});

test('case-only directory rename recovers after destination installation', t => {
  const { guest, overlay, restart } = fixture(t);
  guest.writeFileSync('data/extra', 'retained');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === path.join(overlay, 'files/DATA')) throw new Error('case rename interrupted');
  });
  assert.throws(() => guest.renameSync('data', 'DATA'), /case rename interrupted/);
  t.mock.restoreAll();
  const host = restart();
  assert.ok(Array.from(host.readDirectory('.')).includes('DATA'));
  assert.equal(host.readText('data/extra'), 'retained');
  assert.equal(host.readText('data/original.txt'), 'original');
  assert.equal(fs.existsSync(path.join(overlay, 'rename.json')), false);
});

test('path append keeps writes through an existing overlay descriptor visible', t => {
  const { guest, restart } = fixture(t);
  const fd = guest.openSync('data/Original.txt', 'r+');
  try {
    guest.appendFileSync('DATA/original.txt', '!');
    guest.writeSync(fd, 'O', 0, 'utf8');
    assert.equal(guest.readFileSync('data/Original.txt', 'utf8'), 'Original!');
    assert.equal(restart().readText('data/Original.txt'), 'Original!');
  } finally { guest.closeSync(fd); }
});

test('failed rename journal publication leaves read-only descendants outside the overlay', t => {
  const { guest, restart, overlay } = fixture(t);
  guest.writeFileSync('data/extra', 'user version');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(overlay, 'rename.json')) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  assert.throws(() => guest.renameSync('data', 'moved'), { code: 'ENOSPC' });
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(path.join(overlay, 'files/data')), ['extra']);
  const host = restart();
  assert.equal(host.readText('data/extra'), 'user version');
  assert.equal(host.readText('data/Keep.txt'), 'keep');
  assert.equal(host.exists('moved'), false);
});

test('a merged directory rename retains open descendants through recovery', t => {
  const { guest, restart, overlay } = fixture(t);
  guest.writeFileSync('data/Original.txt', 'user version');
  guest.mkdirSync('data/nested');
  guest.writeFileSync('data/nested/item', 'before');
  const fd = guest.openSync('data/nested/item', 'r+');
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === path.join(overlay, 'files/moved')) throw new Error('destination unavailable');
      rename(from, to);
    });
    assert.throws(() => guest.renameSync('data', 'moved'), /destination unavailable/);
    t.mock.restoreAll();
    assert.equal(guest.readFileSync('data/Original.txt', 'utf8'), 'user version');
    assert.equal(guest.readFileSync('data/nested/item', 'utf8'), 'before');
    assert.equal(guest.existsSync('moved'), false);
    const host = restart();
    guest.writeSync(fd, 'after!', 0, 'utf8');
    assert.equal(host.readText('moved/nested/item'), 'after!');
    assert.equal(host.readText('moved/Original.txt'), 'user version');
    assert.equal(host.readText('moved/Keep.txt'), 'keep');
    assert.equal(host.exists('data'), false);
    guest.renameSync('moved', 'again');
    guest.writeSync(fd, 'latest', 0, 'utf8');
    assert.equal(restart().readText('again/nested/item'), 'latest');
  } finally { guest.closeSync(fd); }
});
