'use strict';

const { createHash } = require('node:crypto');
const { maximumDecodedStateBytes } = require('./metadata.cjs');

// Little-endian sections shared with the native catalog reader. Changing the
// field order or encoding requires a new wire version. JS decodes descriptors
// only when a partial preparation or a source relocation needs to edit them.
const wireVersion = 1;
const headerSize = 52;
const number = (io, value) => io.int(value);
const text = (io, value) => io.text(value);
const hash = (io, value) => io.hash(value);
const flag = (io, value) => {
  if (io.writing && typeof value !== 'boolean') throw new Error('expected catalog flag');
  return io.flag(value);
};
const optional = type => (io, value) => io.flag(value !== undefined) ? type(io, value) : undefined;
function list(type, limit, fixed = false) {
  return (io, values) => {
    const size = fixed ? limit : io.int(values?.length);
    if (size < 0 || size > limit || (io.writing && (!Array.isArray(values) || values.length !== size)))
      throw new Error('invalid catalog array');
    const result = io.writing ? undefined : [];
    for (let i = 0; i < size; ++i) {
      const item = type(io, values?.[i]);
      if (result) result.push(item);
    }
    return result;
  };
}
function record(fields, extras = false) {
  const keys = Object.keys(fields);
  return (io, value) => {
    const result = io.writing ? undefined : {};
    for (const key of keys) {
      const item = fields[key](io, value?.[key]);
      if (result && item !== undefined) result[key] = item;
    }
    // Preserve processor annotations for incremental edits. Native installers
    // skip the length-prefixed annotations without parsing them.
    if (extras) {
      if (io.writing) {
        const extra = Object.keys(value).filter(key => !Object.hasOwn(fields, key));
        io.text(extra.length ? JSON.stringify(Object.fromEntries(extra.map(key => [key, value[key]]))) : '');
      } else {
        const extra = io.text();
        if (extra) return { ...JSON.parse(extra), ...result };
      }
    }
    return result;
  };
}
const rect = list(number, 4, true);
const color = list((io, value) => io.byte(value), 4, true);
const storage = record({ width: number, height: number, channels: number, paletteBits: optional(number),
  source: color, swizzle: color }, true);
const page = { path: text, width: number, height: number };
const cell = record({ rect, crop: rect, fill: color, page: optional(number), atlas: optional(rect) });
const image = record({
  source: text, directory: text, sourceIdentity: text, sourceHash: hash, backingHash: hash,
  textureHash: optional(hash), pageHashes: list(hash, 10000), pageIdentities: list(text, 10000),
  descriptor: record({
    version: number, width: number, height: number, halo: optional(number), textureArtifact: optional(text),
    compression: optional(text), framePages: optional(flag), safeLinearTrimmedSampling: optional(flag),
    safePremultipliedLinearTrimmedSampling: optional(flag), compactEligible: optional(flag),
    uniform: optional(color), blockGrid: optional(list(number, 3, true)), blockChannels: optional(number),
    pages: list(record({ ...page, storage: optional(storage) }), 10000), cells: optional(list(cell, 10000))
  }, true)
});
const region = record({ rect, atlas: rect, page: number });
const tile = record({
  identity: text, directory: text, pageIdentities: list(text, 4096), snapshotIdentities: list(text, 512),
  descriptor: record({
    version: number, halo: number, pages: list(record({ ...page, hash }), 4096),
    sources: list(record({ source: text, snapshot: text, sourceIdentity: text, sourceHash: hash, backingHash: hash,
      width: number, height: number, regions: list(region, 65536) }, true), 512)
  }, true)
}, true);
const schemas = { entries: list(image, 100000), tiles: list(tile, 65536) };

function encode(schema, data) {
  let buffer = Buffer.allocUnsafe(16384), offset = 0;
  function space(size) {
    const at = offset;
    offset += size;
    if (offset > maximumDecodedStateBytes) throw new Error('catalog section too large');
    if (offset > buffer.length) {
      const next = Buffer.allocUnsafe(Math.min(maximumDecodedStateBytes, Math.max(offset, buffer.length * 2)));
      buffer.copy(next, 0, 0, at);
      buffer = next;
    }
    return at;
  }
  const io = {
    writing: true,
    int(value) {
      if (!Number.isInteger(value)) throw new Error('expected catalog integer');
      const at = space(4);
      buffer.writeInt32LE(value, at);
      return value;
    },
    byte(value) {
      if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error('invalid catalog byte');
      const at = space(1);
      buffer[at] = value;
    },
    flag(value) { io.byte(value ? 1 : 0); return value; },
    text(value) {
      if (typeof value !== 'string' || value.includes('\0')) throw new Error('invalid catalog string');
      const size = Buffer.byteLength(value);
      io.int(size);
      const at = space(size);
      buffer.write(value, at, size, 'utf8');
    },
    hash(value) {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('invalid catalog hash');
      const at = space(32);
      buffer.write(value, at, 32, 'hex');
    }
  };
  schema(io, data);
  return buffer.subarray(0, offset);
}

function decode(schema, bytes) {
  let offset = 0;
  function take(size) {
    if (size < 0 || size > bytes.length - offset) throw new Error('truncated catalog section');
    offset += size;
    return offset - size;
  }
  const io = {
    int: () => bytes.readInt32LE(take(4)),
    byte: () => bytes[take(1)],
    flag() {
      const byte = io.byte();
      if (byte > 1) throw new Error('invalid catalog flag');
      return byte === 1;
    },
    text: () => bytes.toString('utf8', take(io.int()), offset),
    hash: () => bytes.toString('hex', take(32), offset)
  };
  const result = schema(io);
  if (offset !== bytes.length) throw new Error('unexpected trailing catalog bytes');
  return result;
}

function digest(header, parts) {
  const hash = createHash('sha256').update(header.subarray(0, 20));
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function encodeCatalog(data, version, sections) {
  const { entries, tiles, ...metadata } = data;
  const parts = [Buffer.from(JSON.stringify(metadata)), sections?.entries ?? encode(schemas.entries, entries),
    sections?.tiles ?? encode(schemas.tiles, tiles)];
  if (parts.reduce((sum, part) => sum + part.length, headerSize) > maximumDecodedStateBytes)
    throw new Error('binary catalog exceeds memory budget');
  const header = Buffer.alloc(headerSize);
  header.write('PMJC');
  header.writeUInt32LE(wireVersion, 4);
  header.writeUInt32LE(version, 8);
  header.writeUInt32LE(parts[0].length, 12);
  header.writeUInt32LE(parts[1].length, 16);
  digest(header, parts).copy(header, 20);
  return [header, ...parts];
}

function decodeCatalog(bytes, version) {
  if (bytes.length < headerSize || bytes.length > maximumDecodedStateBytes ||
      bytes.toString('ascii', 0, 4) !== 'PMJC' || bytes.readUInt32LE(4) !== wireVersion ||
      bytes.readUInt32LE(8) !== version) throw new Error('unsupported binary catalog');
  if (!digest(bytes, [bytes.subarray(headerSize)]).equals(bytes.subarray(20, headerSize)))
    throw new Error('binary catalog checksum mismatch');
  const start = headerSize + bytes.readUInt32LE(12), end = start + bytes.readUInt32LE(16);
  if (end - start < 4 || end + 4 > bytes.length) throw new Error('invalid catalog section lengths');
  const data = JSON.parse(bytes.toString('utf8', headerSize, start));
  if (!data.root || 'entries' in data || 'tiles' in data) throw new Error('invalid binary catalog metadata');
  const sections = { entries: bytes.subarray(start, end), tiles: bytes.subarray(end) };
  return { data, sections };
}

function decodeEntries(name, bytes, bindings) {
  const entries = decode(schemas[name], bytes);
  if (bindings) {
    const rebind = source => { source.sourceIdentity = bindings[source.sourceIdentity] ?? source.sourceIdentity; };
    if (name === 'entries') entries.forEach(rebind);
    else for (const entry of entries) entry.descriptor.sources.forEach(rebind);
  }
  return entries;
}

function materialize(data, sections) {
  for (const name of Object.keys(schemas)) data[name] = decodeEntries(name, sections[name], sections.bindings);
}

// Startup summaries only need the count. Direct callers can still inspect
// the entries, without materializing them during summary enumeration.
function lazyEntries(result, name, sections) {
  const bytes = sections[name], bindings = sections.bindings;
  result.entriesCount = bytes.readUInt32LE();
  Object.defineProperty(result, 'entries', { configurable: true, enumerable: false, get() {
    const value = decodeEntries(name, bytes, bindings);
    Object.defineProperty(result, 'entries', { value, enumerable: true });
    return value;
  } });
}

module.exports = { encodeCatalog, decodeCatalog, materialize, lazyEntries };
