'use strict';

const crypto = require('node:crypto');
const { Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGzip, gunzip } = require('node:zlib');
const { promisify } = require('node:util');
const { readBoundedFile } = require('./files.cjs');
const maximumStateBytes = 48 * 1024 * 1024;
const maximumDecodedStateBytes = 64 * 1024 * 1024;
const decompress = promisify(gunzip);
const checksumText = value => crypto.createHash('sha256').update(value).digest('hex');
const checksum = value => checksumText(JSON.stringify(value));

function validState(record) {
  return record?.version === 1 && record.data && record.checksum === checksum(record.data) &&
    ['files', 'results', 'indices', 'failures'].every(key => record.data[key] &&
      typeof record.data[key] === 'object' && !Array.isArray(record.data[key]));
}

async function readCacheMetadata(filename) {
  const bytes = await readBoundedFile(filename, maximumStateBytes, 'cached preparation metadata');
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes.toString('utf8');
  try {
    return (await decompress(bytes, { maxOutputLength: maximumDecodedStateBytes })).toString('utf8');
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE' || error.code?.startsWith('Z_'))
      throw new SyntaxError('invalid compressed preparation metadata: ' + error.message, { cause: error });
    throw error;
  }
}

async function readState(filename) {
  return JSON.parse(await readCacheMetadata(filename));
}

function* metadataChunks(header, serializedData, footer) {
  yield header;
  for (let offset = 0; offset < serializedData.length;) {
    let end = Math.min(offset + 64 * 1024, serializedData.length);
    const last = serializedData.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) --end;
    yield serializedData.slice(offset, end);
    offset = end;
  }
  yield footer;
}

async function writeCacheMetadata(handle, header, serializedData, footer) {
  const size = Buffer.byteLength(header) + Buffer.byteLength(serializedData) + Buffer.byteLength(footer);
  if (size > maximumDecodedStateBytes) throw new Error('preparation metadata exceeds the memory budget');
  const chunks = metadataChunks(header, serializedData, footer);
  if (size <= maximumStateBytes) {
    for (const chunk of chunks) await handle.writeFile(chunk);
    return;
  }
  let written = 0;
  await pipeline(chunks, createGzip({ level: 1 }), new Writable({
    write(chunk, encoding, done) {
      written += chunk.length;
      if (written > maximumStateBytes) return done(new Error('compressed preparation metadata exceeds the storage budget'));
      handle.writeFile(chunk).then(() => done(), done);
    },
  }));
}

module.exports = { maximumDecodedStateBytes, checksumText, checksum, readCacheMetadata, writeCacheMetadata, readState, validState };
