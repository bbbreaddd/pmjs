'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readDatabase } = require('../helpers/preparation-db.cjs');
const { temporaryDirectory } = require('../helpers/temp.cjs');
const { preparationLocks } = require('../helpers/preparation-lock.cjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');

function fixture() {
  const root = temporaryDirectory('pmjs-preparation-');
  const gameRoot = path.join(root, 'game');
  fs.mkdirSync(path.join(gameRoot, 'img/pictures'), { recursive: true });
  const source = 'img/pictures/a.png';
  fs.writeFileSync(path.join(gameRoot, source), PNG);
  let jobs = 0;
  let installs = [];
  const processImage = async (name, output) => {
    jobs += 1;
    fs.writeFileSync(path.join(output, 'page-0.png'), PNG);
    return { version: 1, width: 1, height: 1, pages: [{ path: 'page-0.png', width: 1, height: 1 }],
      cells: [{ rect: [0, 0, 1, 1], crop: [0, 0, 1, 1], fill: [0, 0, 0, 0], page: 0, atlas: [0, 0, 1, 1] }] };
  };
  const native = { assets: { ...preparationLocks(), processImage, installPrepared(entries) { installs.push(entries); return { accepted: entries.map(entry => entry.source), rejected: [] }; } } };
  const warnings = [];
  return { root, gameRoot, source, native, pageCodec: 'png', cacheRoot: path.join(root, 'cache'),
    logger: { warn(message) { warnings.push(message); } }, warnings,
    get jobs() { return jobs; }, get installs() { return installs; } };
}

function cachePath(f) {
  return path.join(f.cacheRoot, 'preparation-v1', crypto.createHash('sha256').update(JSON.stringify(path.resolve(f.gameRoot))).digest('hex').slice(0,16));
}

function stateFile(f) { return path.join(cachePath(f), 'preparation.sqlite'); }

function manifests(f) {
  if (!fs.existsSync(stateFile(f))) return [];
  return Object.keys(readDatabase(cachePath(f)).data.results)
    .filter(name => name.startsWith('entries/')).map(name => path.join(cachePath(f), name, 'manifest.json'));
}

function coarseTimestamp(t, file) {
  const same = fs.statSync(file, { bigint: true });
  same.ctimeNs = same.mtimeNs = 1000000000n;
  for (const name of ['lstatSync', 'statSync']) {
    const stat = fs[name];
    t.mock.method(fs, name, (name, opts) => name === file && opts?.bigint ? same : stat(name, opts));
  }
}

function encryptedFixture(engine = 'MZ') {
  const f = fixture();
  const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const systemFile = path.join(f.gameRoot, 'data/System.json');
  fs.mkdirSync(path.dirname(systemFile), { recursive: true });
  fs.writeFileSync(systemFile, JSON.stringify({ hasEncryptedImages: true, hasEncryptedAudio: true,
    encryptionKey: key.toString('hex') }));
  const encrypt = bytes => {
    const body = Buffer.from(bytes);
    for (let i = 0; i < 16; ++i) body[i] ^= key[i];
    return Buffer.concat([Buffer.from('5250474d560000000003010000000000', 'hex'), body]);
  };
  const encryptedImage = engine === 'MV' ? f.source.replace(/\.png$/, '.rpgmvp') : f.source + '_';
  const encryptedAudio = 'audio/bgm/theme.' + (engine === 'MV' ? 'rpgmvo' : 'ogg_');
  fs.renameSync(path.join(f.gameRoot, f.source), path.join(f.gameRoot, encryptedImage));
  fs.writeFileSync(path.join(f.gameRoot, encryptedImage), encrypt(PNG));
  const audio = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(28), Buffer.from('LOOPSTART=12\0LOOPLENGTH=96')]);
  fs.mkdirSync(path.join(f.gameRoot, 'audio/bgm'), { recursive: true });
  fs.writeFileSync(path.join(f.gameRoot, encryptedAudio), encrypt(audio));
  let aliases = new Map();
  const id = file => {
    if (!fs.existsSync(file)) return null;
    const stat = fs.statSync(file, { bigint: true });
    return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs,
      crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')].join(':');
  };
  const assets = f.native.assets;
  const originalProcess = assets.processImage;
  assets.processImage = (source, output, recipe, file) => {
    assert.deepEqual(fs.readFileSync(file), PNG, 'processor receives plaintext');
    return originalProcess(source, output, recipe);
  };
  assets.hasDecrypted = source => {
    const entry = aliases.get(source);
    return !!entry && id(path.join(f.gameRoot, entry.source)) === entry.sourceIdentity &&
      id(systemFile) === entry.settingsIdentity && id(entry.file) === entry.fileIdentity;
  };
  assets.sourcePath = source => assets.hasDecrypted(source) ? aliases.get(source).file :
    (fs.existsSync(path.join(f.gameRoot, source)) ? path.join(f.gameRoot, source) : null);
  assets.sourceIdentity = source => {
    const file = assets.sourcePath(source);
    return file ? id(file) : null;
  };
  assets.installDecrypted = entries => {
    aliases = new Map(entries.map(entry => [entry.logicalSource, { ...entry, fileIdentity: id(entry.file) }]));
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  return { ...f, encrypt, audio, encryptedImage, encryptedAudio, systemFile, get jobs() { return f.jobs; }, get installs() { return f.installs; } };
}

module.exports = { PNG, fixture, coarseTimestamp, manifests, cachePath, encryptedFixture };
