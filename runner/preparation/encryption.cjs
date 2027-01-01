'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const fsp = fs.promises;
const path = require('node:path');
const { PNG } = require('./asset-format.cjs');
const ENCRYPTED_HEADER = Buffer.from('5250474d560000000003010000000000', 'hex');

function decryptedSource(source) {
  if (typeof source !== 'string' || source.includes('\\') || source.includes('\0') ||
      !source.split('/').every(part => part && part !== '.' && part !== '..')) return null;
  const image = source.match(/^(img\/.+)\.(png_|rpgmvp)$/i);
  if (image) return image[2].endsWith('_') ? source.slice(0, -1) : image[1] + '.png';
  const audio = source.match(/^(audio\/.+)\.(ogg_|m4a_|rpgmvo|rpgmvm)$/i);
  if (!audio) return null;
  if (audio[2].endsWith('_')) return source.slice(0, -1);
  return audio[1] + (audio[2].toLowerCase() === 'rpgmvo' ? '.ogg' : '.m4a');
}
async function encryptionSettings(native, gameRoot, files) {
  try {
    const file = typeof native.assets.sourcePath === 'function'
      ? native.assets.sourcePath('data/System.json') : path.join(gameRoot, 'data/System.json');
    if (!file) return { images: false, audio: false, key: null };
    try { await fsp.stat(file); }
    catch (error) {
      if (error.code === 'ENOENT') return { images: false, audio: false, key: null };
      throw error;
    }
    let sourceIdentity = native.assets.sourceIdentity?.('data/System.json');
    const read = () => native.fs?.readBytes ? Buffer.from(native.fs.readBytes('data/System.json')) : fsp.readFile(file);
    const data = await read();
    const current = native.assets.sourceIdentity?.('data/System.json');
    if (sourceIdentity !== undefined && current !== sourceIdentity) {
      if (!(await read()).equals(data) || native.assets.sourceIdentity('data/System.json') !== current)
        throw new Error('encryption settings changed while reading');
      sourceIdentity = current;
    }
    const system = JSON.parse(data);
    const images = system.hasEncryptedImages === true, audio = system.hasEncryptedAudio === true;
    const key = /^[a-f0-9]{32}$/i.test(system.encryptionKey) ? Buffer.from(system.encryptionKey, 'hex') : null;
    const settingsHash = enabled => crypto.createHash('sha256')
      .update(JSON.stringify([enabled, key?.toString('hex')])).digest('hex');
    const mediaHash = crypto.createHash('sha256').update(JSON.stringify([
      system.hasEncryptedImages ?? false, system.hasEncryptedAudio ?? false, key?.toString('hex')
    ])).digest('hex');
    return { images, audio, key, mediaHash, imageHash: settingsHash(images), audioHash: settingsHash(audio),
      tileSize: system.tileSize || 48,
      hash: files ? files.inspectSync(file, data, 'settings').hash : crypto.createHash('sha256').update(data).digest('hex'),
      sourceIdentity };
  } catch (cause) {
    return { error: new Error(`cannot read data/System.json encryption settings: ${cause.message}`, { cause }) };
  }
}
function mediaHeader(bytes, extension) {
  if (extension === '.png') return bytes.subarray(0, 8).equals(PNG) ||
    bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (extension === '.ogg') return bytes.subarray(0, 4).toString() === 'OggS' ||
    (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE') ||
    bytes.subarray(0, 3).toString() === 'ID3' ||
    bytes.length >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0;
  return extension === '.m4a' && bytes.subarray(4, 8).toString() === 'ftyp';
}
function encryptedMediaHeader(checkedHeader, key, kind = 'asset') {
  const prefix = checkedHeader || Buffer.alloc(0);
  if (prefix.length < 32 || !prefix.subarray(0, 16).equals(ENCRYPTED_HEADER))
    throw new Error('invalid encrypted ' + kind + ' header');
  const body = Buffer.from(prefix.subarray(16));
  for (let i = 0; i < 16; ++i) body[i] ^= key[i];
  return body;
}
async function decryptFile(file, output, key, extension, files, sourceSize) {
  const handle = await fsp.open(file, 'r');
  const prefix = Buffer.alloc(32);
  try { if ((await handle.read(prefix, 0, 32, 0)).bytesRead !== 32) throw new Error('encrypted asset is truncated'); }
  finally { await handle.close(); }
  const body = encryptedMediaHeader(prefix, key);
  if (!mediaHeader(body, extension)) {
    const error = new Error('decrypted media signature does not match encryption settings');
    if (extension === '.png') error.code = 'PMJS_IMAGE_DECODE';
    throw error;
  }
  async function* chunks() {
    yield body;
    yield* fs.createReadStream(file, { start: 32 });
  }
  return files.writeVerified(output, chunks(), { expectedSize: sourceSize - 16, category: 'other' });
}

module.exports = { decryptedSource, encryptionSettings, mediaHeader, encryptedMediaHeader, decryptFile };
