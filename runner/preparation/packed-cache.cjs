'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { inspectPacked, readBoundedFile, fileIdentity, fileIdentityMatches, coarseFileTime } = require('./files.cjs');
const { retainLeases } = require('./lifetime.cjs');
const { catalogPattern } = require('./metadata.cjs');
const { openStore } = require('./database.cjs');
const maximumPackBytes = 64 * 1024 * 1024;
const filename = 'packed-images.json';
const maximumIndexBytes = 16 * 1024 * 1024;
const maximumEntries = 100000;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const identity = fileIdentity;
const imageName = /^entries\/[a-f0-9]{64}(?:-[a-f0-9]{12})?\/(?:page-\d+\.pml4|texture\.pmtx)$/;
const packName = /^pack-[a-f0-9]{16}-\d+\.pmpk$/;

async function hashFile(file, expectedSize) {
  const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || Number(before.size) !== expectedSize) return null;
    const digest = crypto.createHash('sha256'), buffer = Buffer.alloc(256 * 1024);
    for (let offset = 0; offset < expectedSize;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expectedSize - offset), offset);
      if (!bytesRead) return null;
      digest.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (identity(before) !== identity(after)) return null;
    return { stat: after, hash: digest.digest('hex') };
  } finally { await handle.close(); }
}

async function readPackedIndex(root) {
  const entries = new Map(), file = path.join(root, filename);
  let contents;
  try {
    const stat = await fsp.lstat(file, { bigint: true });
    contents = await readBoundedFile(file, maximumIndexBytes, 'packed image index');
    entries.indexIdentity = identity(stat);
    if (coarseFileTime(stat)) entries.indexDigest = hash(contents);
  } catch (error) { if (error.code === 'ENOENT') return { entries, packs: [], damagedPacks: [] }; throw error; }
  const record = JSON.parse(contents);
  const data = record.data;
  if (record.version !== 1 || record.checksum !== hash(JSON.stringify(data)) ||
      !Array.isArray(data?.files) || data.files.length > maximumEntries || !Array.isArray(data.packs))
    throw new Error('invalid packed image index');
  let refreshed = false;
  const packs = new Set(), mountedPacks = [], damagedPacks = [], filesystemTypes = new Map();
  for (const pack of data.packs) {
    if (!packName.test(pack.name) || packs.has(pack.name) || !/^\d+(?::\d+){5}$/.test(pack.identity || '') ||
        Number(pack.identity.split(':')[2]) > maximumPackBytes) throw new Error('invalid prepared pack metadata');
    packs.add(pack.name);
    try {
      const packPath = path.join(root, pack.name);
      let stat = await fsp.lstat(packPath, { bigint: true });
      if (!stat.isFile()) throw new Error('prepared pack changed');
      if (!fileIdentityMatches(pack.identity, stat, packPath, filesystemTypes)) {
        const expectedSize = Number(pack.identity.split(':')[2]);
        const verified = /^[a-f0-9]{64}$/.test(pack.hash || '') && Number(stat.size) === expectedSize
          ? await hashFile(packPath, expectedSize) : null;
        if (!verified || verified.hash !== pack.hash || identity(verified.stat) !== identity(await fsp.lstat(packPath, { bigint: true })))
          throw new Error('prepared pack changed');
        stat = verified.stat;
        pack.identity = identity(stat);
        refreshed = true;
      }
      mountedPacks.push({ name: pack.name, identity: identity(stat), ...(pack.hash ? { hash: pack.hash } : {}) });
    } catch (error) { damagedPacks.push({ name: pack.name, reason: error.message }); }
  }
  const sizes = new Map(data.packs.map(pack => [pack.name, Number(pack.identity.split(':')[2])]));
  for (const item of data.files) {
    if (!imageName.test(item.name) || !packs.has(item.pack) ||
        !Number.isSafeInteger(item.offset) || !Number.isSafeInteger(item.size) ||
        item.offset < 0 || item.size <= 0 || item.offset > sizes.get(item.pack) - item.size ||
        !/^[a-f0-9]{64}$/.test(item.hash) || typeof item.header !== 'string' ||
        Buffer.from(item.header, 'base64').length !== Math.min(32, item.size))
      throw new Error('invalid packed image range');
    const file = path.join(root, item.name);
    if (entries.has(file)) throw new Error('duplicate packed image path');
    entries.set(file, { ...item, path: file, pack: path.join(root, item.pack) });
  }
  const damagedNames = new Set(damagedPacks.map(pack => pack.name));
  for (const [file, entry] of entries) if (damagedNames.has(path.basename(entry.pack))) entries.delete(file);
  return { entries, packs: mountedPacks, damagedPacks, refreshedIndex: refreshed ? data : null };
}

async function stillMounted(root, previous) {
  if (!previous?.size || !previous.indexIdentity) return false;
  const file = path.join(root, filename);
  const stat = await fsp.lstat(file, { bigint: true });
  if (identity(stat) !== previous.indexIdentity) return false;
  if (coarseFileTime(stat) && hash(await readBoundedFile(file, maximumIndexBytes, 'packed image index')) !== previous.indexDigest)
    return false;
  for (const pack of previous.packIdentities) {
    const current = await fsp.lstat(path.join(root, pack.name), { bigint: true });
    if (identity(current) !== pack.identity) return false;
  }
  return true;
}

async function loadPackedCache(root, native, logger = console, previous) {
  try {
    if (previous && await stillMounted(root, previous).catch(() => false)) return previous;
    const { entries, packs, damagedPacks, refreshedIndex } = await readPackedIndex(root);
    if (!entries.size && damagedPacks.length) throw new Error(damagedPacks[0].reason);
    if (entries.size && typeof native.assets.installPackedFiles !== 'function') throw new Error('packed image reader unavailable');
    let remaining = packs;
    for (;;) {
      let installError;
      try { native.assets.installPackedFiles?.([...entries.values()]); }
      catch (error) { installError = error; }
      const changed = [];
      for (const pack of remaining) {
        const stat = await fsp.lstat(path.join(root, pack.name), { bigint: true }).catch(() => null);
        if (!stat || identity(stat) !== pack.identity)
          changed.push({ name: pack.name, reason: 'prepared pack changed during mounting' });
      }
      if (!changed.length) {
        if (installError) throw installError;
        break;
      }
      const names = new Set(changed.map(pack => pack.name));
      for (const [file, entry] of entries) if (names.has(path.basename(entry.pack))) entries.delete(file);
      damagedPacks.push(...changed);
      remaining = remaining.filter(pack => !names.has(pack.name));
      if (!entries.size) throw new Error(changed[0].reason);
    }
    if (refreshedIndex && !damagedPacks.length) {
      try { await publishPackedIndex(root, refreshedIndex); }
      catch (error) { logger.warn('[pmjs] cannot refresh verified pack identities: ' + error.message); }
    }
    if (refreshedIndex || damagedPacks.length) delete entries.indexIdentity;
    entries.packIdentities = remaining;
    entries.damagedPacks = damagedPacks;
    for (const pack of damagedPacks) logger.warn('[pmjs] packed images unavailable in ' + pack.name + ': ' + pack.reason);
    if (entries.size) logger.info?.(`[pmjs] packed images files=${entries.size} packs=${new Set([...entries.values()].map(item => item.pack)).size}`);
    return entries;
  } catch (error) {
    logger.warn('[pmjs] packed images unavailable: ' + error.message);
    native.assets.installPackedFiles?.([]);
    return null;
  }
}

async function repairPackedCache(root, entries) {
  if (!entries?.damagedPacks?.length) return;
  const data = { packs: entries.packIdentities, files: [...entries.values()].map(item => ({
    name: item.name, pack: path.basename(item.pack), offset: item.offset, size: item.size, hash: item.hash, header: item.header
  })) };
  await publishPackedIndex(root, data);
  entries.damagedPacks = [];
}

async function syncDirectory(directory) {
  const handle = await fsp.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function publishPackedIndex(root, data, onPublished) {
  const serialized = JSON.stringify({ version: 1, checksum: hash(JSON.stringify(data)), data });
  if (Buffer.byteLength(serialized) > maximumIndexBytes) throw new Error('packed image index exceeds limit');
  const temporary = path.join(root, filename + '.stage-' + crypto.randomBytes(8).toString('hex'));
  try {
    const handle = await fsp.open(temporary, 'wx');
    try { await handle.writeFile(serialized); await handle.sync(); }
    finally { await handle.close(); }
    await syncDirectory(root);
    await fsp.rename(temporary, path.join(root, filename));
    onPublished?.();
    await syncDirectory(root);
  } finally { await fsp.rm(temporary, { force: true }); }
}

async function packCache(root, assets, { maximumBytes = maximumPackBytes, verifyHashes = false, compact = false } = {}) {
  root = await fsp.realpath(root);
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 32 || maximumBytes > maximumPackBytes)
    throw new Error('invalid prepared pack size');
  const token = assets.tryAcquirePreparationLock(root);
  if (!token) throw new Error('preparation cache is busy');
  const uncommitted = new Set();
  async function prunePacks(retained, syncBefore = false) {
    const stale = (await fsp.readdir(root)).filter(name =>
      (packName.test(name) && !retained.has(name)) || /^packed-images\.json\.stage-[a-f0-9]{16}$/.test(name));
    if (!stale.length) return;
    if (syncBefore) await syncDirectory(root);
    for (const name of stale) await fsp.unlink(path.join(root, name));
    await syncDirectory(root);
  }
  async function removeLooseFiles(files) {
    const directories = new Set(files.map(file => path.dirname(file)));
    for (const file of files) await fsp.unlink(file);
    for (const directory of directories) {
      await syncDirectory(directory);
      await fsp.rmdir(directory).catch(error => { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error; });
    }
    for (const directory of new Set([...directories].map(directory => path.dirname(directory)))) await syncDirectory(directory);
  }
  let output;
  try {
    await retainLeases(root, new Set());
    if ((await fsp.readdir(root)).some(name => /^\.lease-\d+-[a-f0-9]+\.json$/.test(name)))
      throw new Error('preparation cache has live readers');
    assets.installPackedFiles?.([]);
    const previous = await readPackedIndex(root).catch(() => ({ entries: new Map(), packs: [], invalid: true }));
    const state = openStore(root, console);
    const pending = new Map();
    try {
      if (state.invalid) throw new Error('invalid preparation state');
      for (const {artifact, path: name, hash} of state.imageOutputs()) {
        const relative = artifact + '/' + name;
        if (imageName.test(relative)) pending.set(relative, hash);
      }
    } finally { state.close(); }
    if (pending.size > maximumEntries) throw new Error('too many packed images');
    const current = new Map([...previous.entries.values()].filter(item => pending.has(item.name))
      .map(item => [item.name, { name: item.name, pack: path.basename(item.pack), offset: item.offset, size: item.size, hash: item.hash, header: item.header }]));
    let packs = new Map(previous.packs.map(pack => [pack.name, pack]));
    const loose = [], packed = new Map(), duplicates = [];
    for (const [name, expected] of [...pending].sort(([a], [b]) => a.localeCompare(b))) {
      const file = path.join(root, name);
      const stat = await fsp.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      let old = previous.entries.get(file);
      if (!stat && !old) throw new Error('prepared image is missing: ' + name);
      const size = stat ? stat.size : old.size;
      if ((stat && !stat.isFile()) || !size || size > maximumBytes) throw new Error('prepared image exceeds pack limit');
      if (stat && old?.hash === expected && old.size === size && !compact) {
        await inspectPacked(old, true);
        await inspectPacked({ ...old, pack: file, offset: 0 }, true);
        duplicates.push(file);
      } else if (stat) old = null;
      const item = { name, expected, file, size, old };
      if (!old) loose.push(item);
      else {
        if (!packed.has(old.pack)) packed.set(old.pack, []);
        packed.get(old.pack).push(item);
      }
    }
    const indexedCounts = new Map();
    for (const item of previous.entries.values()) indexedCounts.set(item.pack, (indexedCounts.get(item.pack) || 0) + 1);
    for (const [packPath, items] of packed) {
      if (compact) continue;
      const size = Number(packs.get(path.basename(packPath)).identity.split(':')[2]);
      let end = 0;
      const contiguous = items.slice().sort((a, b) => a.old.offset - b.old.offset).every(item => {
        const matches = item.old.offset === end;
        end += item.size;
        return matches;
      });
      if (size > maximumBytes || indexedCounts.get(packPath) !== items.length || !contiguous || end !== size ||
          items.some(item => item.old.hash !== item.expected)) continue;
      if (verifyHashes) for (const item of items) await inspectPacked(item.old, true);
      packed.delete(packPath);
    }
    const units = [...loose.map(item => [item]), ...packed.values()];
    for (const unit of units)
      if (unit.reduce((sum, item) => sum + item.size, 0) > maximumPackBytes)
        throw new Error('prepared pack ranges exceed pack limit');
    const work = units.flat();
    const positions = new Map(work.map((item, index) => [item.name, index]));
    const batches = [];
    let batch = [], batchBytes = 0;
    for (const unit of compact ? work.map(item => [item]) : units) {
      const size = unit.reduce((sum, item) => sum + item.size, 0);
      if (batchBytes + size > maximumBytes && batch.length) { batches.push(batch); batch = []; batchBytes = 0; }
      batch.push(...unit); batchBytes += size;
      if (batchBytes >= maximumBytes) { batches.push(batch); batch = []; batchBytes = 0; }
    }
    const retainedBefore = new Set([...current.values()].map(item => item.pack));
    const metadataChanged = previous.invalid || previous.damagedPacks?.length ||
      previous.entries.size !== current.size || previous.packs.length !== retainedBefore.size;
    if (batch.length || (!batches.length && metadataChanged)) batches.push(batch);
    if (!previous.invalid) await prunePacks(new Set([...previous.packs, ...(previous.damagedPacks || [])].map(pack => pack.name)), true);
    const prefix = crypto.randomBytes(8).toString('hex'), buffer = Buffer.alloc(256 * 1024);
    let sequence = 0;
    async function convertBatch(batch) {
      const sourcePacks = new Set();
      const replacements = [], originals = [], newPacks = [];
      let pack, used = 0;
      const finishPack = async () => {
        if (!output) return;
        await output.sync(); await output.close(); output = null;
        const packPath = path.join(root, pack);
        const stat = await fsp.lstat(packPath, { bigint: true });
        const verified = await hashFile(packPath, Number(stat.size));
        newPacks.push({ name: pack, identity: identity(verified ? verified.stat : stat), ...(verified ? { hash: verified.hash } : {}) });
      };
      for (const item of batch) {
        const packedSource = item.old ? current.get(item.name) : null;
        const inputPath = packedSource ? path.join(root, packedSource.pack) : item.file;
        if (packedSource) sourcePacks.add(packedSource.pack);
        const input = await fsp.open(inputPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const stat = await input.stat({ bigint: true });
          if (!stat.isFile() || (!item.old && Number(stat.size) !== item.size)) throw new Error('prepared image changed during packing');
          if (!output || used + item.size > maximumBytes) {
            await finishPack(); pack = `pack-${prefix}-${sequence++}.pmpk`; used = 0;
            const target = path.join(root, pack); output = await fsp.open(target, 'wx'); uncommitted.add(target);
          }
          const digest = crypto.createHash('sha256');
          let offset = 0, header = Buffer.alloc(0);
          while (offset < item.size) {
            const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, item.size - offset), (packedSource?.offset || 0) + offset);
            if (!bytesRead) throw new Error('truncated prepared image');
            const chunk = buffer.subarray(0, bytesRead);
            if (header.length < 32) header = Buffer.concat([header, chunk.subarray(0, 32 - header.length)]);
            digest.update(chunk); await output.writeFile(chunk); offset += bytesRead;
          }
          if (digest.digest('hex') !== item.expected || identity(stat) !== identity(await input.stat({ bigint: true })) ||
              identity(stat) !== identity(await fsp.lstat(inputPath, { bigint: true })))
            throw new Error('prepared image changed during packing');
          replacements.push({ name: item.name, pack, offset: used, size: item.size, hash: item.expected, header: header.toString('base64') });
          used += item.size;
          if (!item.old) originals.push(item.file);
        } finally { await input.close(); }
      }
      await finishPack();
      for (const item of replacements) current.set(item.name, item);
      for (const pack of newPacks) packs.set(pack.name, pack);
      const retained = new Set([...current.values()].map(item => item.pack));
      packs = new Map([...packs].filter(([name]) => retained.has(name)));
      const data = { packs: [...packs.values()], files: [...current.values()] };
      await publishPackedIndex(root, data, () => uncommitted.clear());
      for (const name of await fsp.readdir(root))
        if (catalogPattern.test(name)) await fsp.rm(path.join(root, name), { force: true });
      await removeLooseFiles(originals);
      await prunePacks(retained);
      return sourcePacks;
    }
    for (const batch of batches) {
      const sources = await convertBatch(batch);
      if (compact) for (const source of sources) {
        const carry = [...current.values()].filter(item => item.pack === source)
          .map(item => work[positions.get(item.name)]).sort((a, b) => positions.get(a.name) - positions.get(b.name));
        if (carry.length) await convertBatch(carry);
      }
    }
    if (duplicates.length) { await syncDirectory(root); await removeLooseFiles(duplicates); }
    return { files: current.size, packs: packs.size, bytes: [...current.values()].reduce((sum, item) => sum + item.size, 0) };
  } finally {
    try { await output?.close(); }
    finally {
      try { for (const file of uncommitted) await fsp.rm(file, { force: true }); }
      finally { assets.releasePreparationLock(token); }
    }
  }
}

module.exports = { loadPackedCache, packCache, repairPackedCache };
