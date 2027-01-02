'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');

const HASH = /^[a-f0-9]{64}$/;
const RECEIPT_HEADER_BYTES = 64;
const READ_SIZE = 256 * 1024;
const FUSE_SUPER_MAGIC = 0x65735546;
const EXFAT_SUPER_MAGIC = 0x2011bab0;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const fileIdentity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':');

function coarseFileTime(stat) {
  return stat.mtimeNs === stat.ctimeNs && stat.mtimeNs % 1000000000n === 0n;
}

function fileIdentityMatches(expected, stat, file, filesystemTypes = new Map()) {
  const actual = fileIdentity(stat);
  if (expected === actual) return true;
  if (!/^\d+(?::\d+){5}$/.test(expected || '')) return false;
  const before = expected.split(':');
  const after = actual.split(':');
  if (before.length !== 6 || before.some((value, index) => index !== 1 && value !== after[index])) return false;
  return volatileInodes(stat.dev, file, filesystemTypes, stat.birthtimeNs);
}

function volatileInodes(device, file, filesystemTypes, birthtimeNs) {
  if (!filesystemTypes.has(device)) {
    let type;
    try { type = fs.statfsSync(file).type; } catch (_) { type = null; }
    filesystemTypes.set(device, type);
  }
  const type = filesystemTypes.get(device);
  // Native identities omit birth time and require a checksum on inode drift.
  return type === FUSE_SUPER_MAGIC || (type === EXFAT_SUPER_MAGIC && (birthtimeNs === undefined || birthtimeNs > 0n));
}

// Small inputs need no stream or thread-pool round trip. Callers check the
// file identity again after hashing and must copy any bytes they retain.
function readSmallFile(file, size, buffer) {
  if (size === undefined || size > (buffer?.length ?? READ_SIZE)) return;
  const bytes = buffer ? buffer.subarray(0, Number(size)) : Buffer.allocUnsafe(Number(size));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw new Error('preparation input changed while verifying');
      offset += count;
    }
    return bytes;
  } finally { fs.closeSync(fd); }
}

async function hashLargeFile(file, size, buffer) {
  const hasher = crypto.createHash('sha256');
  let header = Buffer.alloc(0);
  const handle = await fsp.open(file, 'r');
  try {
    let total = 0;
    while (total < size) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      total += bytesRead;
      if (!bytesRead || total > size) throw new Error('preparation input changed while verifying');
      const chunk = buffer.subarray(0, bytesRead);
      hasher.update(chunk);
      if (header.length < RECEIPT_HEADER_BYTES) header = Buffer.concat([header, chunk.subarray(0, RECEIPT_HEADER_BYTES - header.length)]);
    }
  } finally { await handle.close(); }
  return { checksum: hasher.digest('hex'), header };
}

async function readBoundedFile(file, maximumBytes, label) {
  const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new SyntaxError(label + ' is not a regular file');
    if (before.size > BigInt(maximumBytes)) throw new SyntaxError(label + ' exceeds preparation limit');
    const bytes = Buffer.allocUnsafe(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error(label + ' changed while reading');
      offset += bytesRead;
    }
    if (fileIdentity(before) !== fileIdentity(await handle.stat({ bigint: true })))
      throw new Error(label + ' changed while reading');
    return bytes;
  } finally { await handle.close(); }
}

async function writeJson(file, value, flush = true) {
  const handle = await fsp.open(file, 'wx');
  try {
    await handle.writeFile(JSON.stringify(value) + '\n');
    if (flush) await handle.sync();
  } finally { await handle.close(); }
}

async function preparationFiles(session, verifyHashes = false) {
  const previous = file => files[file] || session.store.receipt(file);
  const files = {}, known = new Map(), filesystemTypes = new Map();
  let readBuffer, lastYield = performance.now();
  const stats = { hashedFiles: 0, hashedBytes: 0, reusedFiles: 0,
    copiedFiles: 0, copiedBytes: 0, publicationReuses: 0, inspections: 0, inspectionMs: 0, hashedBytesByCategory: {} };
  function saveReceipt(file, receipt, cached = files[file]) {
    if (session.activeInputs && !file.startsWith(session.root + path.sep)) session.activeInputs.add(file);
    const same = cached && cached.identity === receipt.identity && cached.hash === receipt.hash &&
      cached.header === receipt.header;
    const stored = same ? cached : receipt;
    if (!same) session.store.saveReceipt(file, stored);
    files[file] = stored;
    return stored;
  }
  const identity = fileIdentity;
  function recordInspection(file, cached, matching, signature, checksum, header) {
    // Coarse timestamps still require hashing. Inode drift alone needn't dirty the database.
    const identity = matching && cached.hash === checksum ? cached.identity : signature;
    saveReceipt(file, { identity, hash: checksum, ...(header && { header: header.toString('base64') }) }, cached);
  }
  function matchesReceipt(receipt, signature, file, stat, allowInodeDrift) {
    if (!receipt || !HASH.test(receipt.hash)) return false;
    if (receipt.identity === signature) return true;
    return allowInodeDrift && fileIdentityMatches(receipt.identity, stat, file, filesystemTypes);
  }
  function containedGameFile(file) {
    return (session.sourceRoots || [session.gameRoot]).some(root => {
      if (!root) return false;
      const relative = path.relative(root, file);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
  }
  async function inspectPath(file) {
    const link = fs.lstatSync(file, { bigint: true });
    if (!link.isSymbolicLink() || !containedGameFile(file)) return { file, stat: link };
    const resolved = await fsp.realpath(file);
    if (!containedGameFile(resolved)) throw new Error('preparation symlink target outside game root');
    const stat = await fsp.stat(resolved, { bigint: true });
    if (!stat.isFile()) throw new Error('preparation input is not a regular file');
    return { file: resolved, stat, gameRooted: true };
  }
  async function inspect(file, category, options) {
    if (performance.now() - lastYield >= 16) {
      await new Promise(setImmediate);
      lastYield = performance.now();
    }
    const started = performance.now();
    try { return await inspectFile(file, category, options); }
    finally { ++stats.inspections; stats.inspectionMs += performance.now() - started; }
  }
  async function inspectFile(file, category = 'other', { minimumHeaderBytes = 0, deferSourceCheck = false } = {}) {
    file = path.resolve(file);
    const packed = session.packedFiles?.get(file);
    if (packed) {
      const checked = await inspectPacked(packed, verifyHashes);
      if (checked.reused) ++stats.reusedFiles;
      else {
        ++stats.hashedFiles; stats.hashedBytes += checked.size;
        stats.hashedBytesByCategory[category] = (stats.hashedBytesByCategory[category] || 0) + checked.size;
      }
      return checked;
    }
    const inspected = await inspectPath(file), actual = inspected.file, before = inspected.stat;
    if (!before.isFile()) throw new Error('preparation input is not a regular file');
    const signature = identity(before);
    const cached = previous(file);
    const retained = known.get(signature);
    // Native image loads check ambiguous sources and pages against their hashes.
    // Inputs used to make build decisions need verification here instead.
    const coarse = coarseFileTime(before);
    const lazy = !session.offline && session.phaseStates?.get('images') === 'active' &&
      (deferSourceCheck || category === 'output');
    const matching = !verifyHashes && matchesReceipt(cached, signature, actual, before, !inspected.gameRooted);
    const receipt = matching && (!coarse || lazy) ? cached : null;
    let header = retained?.header || (receipt?.header ? Buffer.from(receipt.header, "base64") : undefined);
    let checksum = retained?.hash || receipt?.hash;
    const reused = !!checksum;
    if (reused) {
      ++stats.reusedFiles;
      if ((header?.length || 0) < Math.min(minimumHeaderBytes, Number(before.size))) {
        header = Buffer.alloc(Math.min(RECEIPT_HEADER_BYTES, Number(before.size)));
        const handle = await fsp.open(actual, 'r');
        try {
          const { bytesRead } = await handle.read(header, 0, header.length, 0);
          if (bytesRead !== header.length || identity(await handle.stat({ bigint: true })) !== signature ||
              identity((await inspectPath(file)).stat) !== signature)
            throw new Error('preparation input changed while upgrading header');
        } finally { await handle.close(); }
      }
    } else {
      const buffer = readBuffer || Buffer.allocUnsafe(READ_SIZE);
      readBuffer = undefined;
      try {
        const bytes = readSmallFile(actual, before.size, buffer);
        if (bytes) {
          checksum = digest(bytes);
          header = Buffer.from(bytes.subarray(0, RECEIPT_HEADER_BYTES));
        } else {
          ({ checksum, header } = await hashLargeFile(actual, before.size, buffer));
        }
      } finally { readBuffer ||= buffer; }
      ++stats.hashedFiles; stats.hashedBytes += Number(before.size);
      stats.hashedBytesByCategory[category] = (stats.hashedBytesByCategory[category] || 0) + Number(before.size);
      const after = fs.statSync(actual, { bigint: true });
      if (!after.isFile() || identity(after) !== signature ||
          inspected.gameRooted && await fsp.realpath(file) !== actual)
        throw new Error('preparation input changed while verifying');
    }
    recordInspection(file, cached, matching, signature, checksum, header);
    if (!coarse || !reused) known.set(signature, { hash: checksum, header });
    return { hash: checksum, reused, size: Number(before.size), header, deferred: coarse && !!receipt && !retained };
  }
  function inspectSync(file, bytes, category = 'other') {
    file = path.resolve(file);
    const link = fs.lstatSync(file, { bigint: true });
    let stat = link;
    if (link.isSymbolicLink()) {
      if (!containedGameFile(file)) throw new Error('preparation input symlink is not authorized');
      const actual = fs.realpathSync(file);
      if (!containedGameFile(actual)) throw new Error('preparation symlink target outside game root');
      stat = fs.statSync(actual, { bigint: true });
    }
    if (!stat.isFile()) throw new Error('preparation input is not a regular file');
    if (BigInt(bytes.length) !== stat.size) throw new Error('preparation input size changed while reading');
    const signature = identity(stat), retained = known.get(signature), cached = previous(file);
    const matching = !verifyHashes && matchesReceipt(cached, signature, file, stat, !link.isSymbolicLink());
    const receipt = matching && !coarseFileTime(stat) ? cached : null;
    let checksum = retained?.hash || receipt?.hash;
    if (!checksum) {
      checksum = digest(bytes);
      ++stats.hashedFiles; stats.hashedBytes += bytes.length;
      stats.hashedBytesByCategory[category] = (stats.hashedBytesByCategory[category] || 0) + bytes.length;
    } else ++stats.reusedFiles;
    const header = Buffer.from(bytes.subarray(0, RECEIPT_HEADER_BYTES));
    recordInspection(file, cached, matching, signature, checksum, header);
    known.set(signature, { hash: checksum, header });
    return { hash: checksum, size: bytes.length, header };
  }
  async function size(file) {
    file = path.resolve(file);
    const verified = files[file]?.identity.split(':')[2];
    return session.packedFiles?.get(file)?.size ?? (verified === undefined ? (await fsp.stat(file)).size : Number(verified));
  }
  async function hash(file, category) { return (await inspect(file, category)).hash; }
  async function writeVerified(target, chunks, { expectedHash, expectedSize, category = 'output' } = {}) {
    if (expectedHash !== undefined && !HASH.test(expectedHash)) throw new Error('invalid expected output checksum');
    let output, created = false;
    try {
      output = await fsp.open(target, 'wx'); created = true;
      const hasher = crypto.createHash('sha256');
      let header = Buffer.alloc(0), size = 0;
      for await (const chunk of chunks) {
        size += chunk.length;
        if (expectedSize !== undefined && size > expectedSize) throw new Error('output size differs');
        hasher.update(chunk);
        if (header.length < RECEIPT_HEADER_BYTES) header = Buffer.concat([header, chunk.subarray(0, RECEIPT_HEADER_BYTES - header.length)]);
        await output.writeFile(chunk);
      }
      ++stats.hashedFiles; stats.hashedBytes += size;
      stats.hashedBytesByCategory[category] = (stats.hashedBytesByCategory[category] || 0) + size;
      const checksum = hasher.digest('hex');
      if (expectedHash !== undefined && checksum !== expectedHash) throw new Error('copied input checksum differs');
      if (expectedSize !== undefined && size !== expectedSize) throw new Error('output size differs');
      const written = await output.stat({ bigint: true });
      await output.close(); output = undefined;
      if (!written.isFile() || Number(written.size) !== size ||
          identity(written) !== identity(await fsp.lstat(target, { bigint: true })))
        throw new Error('output changed while writing');
      const signature = identity(written);
      saveReceipt(path.resolve(target), { identity: signature, hash: checksum, header: header.toString("base64") });
      known.set(signature, { hash: checksum, header });
      return { hash: checksum, header, size };
    } catch (error) {
      if (created) await fsp.rm(target, { force: true });
      throw error;
    } finally { await output?.close(); }
  }
  async function copyVerified(source, target, expectedHash, category = 'import') {
    if (!HASH.test(expectedHash)) throw new Error('invalid expected copy checksum');
    const input = await fsp.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const before = await input.stat({ bigint: true });
      if (!before.isFile()) throw new Error('copy input is not a regular file');
      async function* chunks() {
        const buffer = Buffer.alloc(256 * 1024);
        for (;;) {
          const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          yield buffer.subarray(0, bytesRead);
        }
        if (identity(before) !== identity(await input.stat({ bigint: true })) ||
            identity(before) !== identity(await fsp.lstat(source, { bigint: true })))
          throw new Error('copy input changed while copying');
      }
      const checked = await writeVerified(target, chunks(), { expectedHash, expectedSize: Number(before.size), category });
      ++stats.copiedFiles; stats.copiedBytes += checked.size;
      return checked;
    } finally { await input.close(); }
  }
  async function publish(source, target) {
    const from = path.resolve(source), to = path.resolve(target), receipt = files[from];
    const before = receipt && await fsp.lstat(from, { bigint: true }).catch(() => null);
    await fsp.rename(source, target);
    // Directory renames preserve child identities, so inspect can reuse them directly.
    if (!before?.isFile() || identity(before) !== receipt.identity) return;
    const after = await fsp.lstat(to, { bigint: true });
    // A directly renamed file may acquire a new ctime; retain the other identity fields.
    if (!after.isFile() || ['dev', 'ino', 'size', 'mtimeNs', 'birthtimeNs'].some(key => before[key] !== after[key])) return;
    const signature = identity(after);
    saveReceipt(to, { ...receipt, identity: signature });
    known.set(signature, known.get(receipt.identity) || { hash: receipt.hash });
    ++stats.publicationReuses;
  }
  async function validatedManifest(directory, validate) {
    const value = session.readManifest(directory);
    if (!value || !await validate(value, !verifyHashes)) return null;
    session.touch(directory);
    return value;
  }
  async function validateOutputs(directory, outputs, checksumOf, validate) {
    for (const output of outputs) {
      const expected = checksumOf(output);
      if (!HASH.test(expected || '')) return false;
      const file = path.join(directory, output.path);
      const checked = await inspect(file, 'output');
      if (checked.hash !== expected || !await validate(output, file, checked)) return false;
    }
    return true;
  }
  function moveReceipts(from, to, outputs) {
    for (const name of Array.isArray(outputs) ? outputs.map(item => item.path) : Object.keys(outputs || {})) {
      if (!name || typeof name !== 'string' || path.isAbsolute(name)) continue;
      const file = path.resolve(from, name);
      if (!file.startsWith(path.resolve(from) + path.sep) || !files[file]) continue;
      saveReceipt(path.resolve(to, name), files[file]);
      delete files[file];
    }
  }
  return { hash, inspect, inspectSync, size, writeVerified, copyVerified, publish, validatedManifest, validateOutputs, moveReceipts, stats, receipts: files };

}

async function inspectPacked(item, verify) {
  if (verify) {
    const handle = await fsp.open(item.pack, 'r');
    try {
      const before = fileIdentity(await handle.stat({ bigint: true }));
      const digest = crypto.createHash('sha256'), buffer = Buffer.alloc(256 * 1024);
      for (let offset = 0; offset < item.size;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, item.size - offset), item.offset + offset);
        if (!bytesRead) throw new Error('truncated prepared pack');
        digest.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
      }
      if (digest.digest('hex') !== item.hash || before !== fileIdentity(await handle.stat({ bigint: true })))
        throw new Error('packed image checksum differs');
    } finally { await handle.close(); }
  }
  return { hash: item.hash, size: item.size, header: Buffer.from(item.header, 'base64'), reused: !verify };
}

module.exports = { inspectPacked, readSmallFile, readBoundedFile, preparationFiles, writeJson, fileIdentity, fileIdentityMatches, coarseFileTime, volatileInodes };
