'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGzip, gunzip } = require('node:zlib');
const { promisify } = require('node:util');
const { performance } = require('node:perf_hooks');
const { acquireLock, adoptInstalledLease, retainLeases } = require('./preparation-lifetime.cjs');
const { fileIdentity, preparationFiles, writeJson } = require('./preparation-files.cjs');
const maximumStateBytes = 48 * 1024 * 1024;
const maximumDecodedStateBytes = 64 * 1024 * 1024;
const decompress = promisify(gunzip);
const checksumText = value => crypto.createHash('sha256').update(value).digest('hex');
const checksum = value => checksumText(JSON.stringify(value));
function installationReport(value, operation) {
  if (!value || !Array.isArray(value.accepted) || !Array.isArray(value.rejected))
    throw new Error('invalid ' + operation + ' installation report');
  return value;
}
const inside = (root, name) => {
  const relative = path.relative(root, path.resolve(name));
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative))
    throw new Error('preparation path outside cache');
  return relative.split(path.sep).join('/');
};

function validState(record) {
  return record?.version === 1 && record.data && record.checksum === checksum(record.data) &&
    ['files', 'results', 'indices', 'failures'].every(key => record.data[key] &&
      typeof record.data[key] === 'object' && !Array.isArray(record.data[key]));
}

async function readCacheMetadata(filename) {
  const handle = await fsp.open(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new SyntaxError('cached preparation metadata is not a regular file');
    if (stat.size > BigInt(maximumStateBytes))
      throw new SyntaxError('cached preparation metadata exceeds the memory budget');
    bytes = Buffer.allocUnsafe(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('cached preparation metadata changed while reading');
      offset += bytesRead;
    }
    if (fileIdentity(stat) !== fileIdentity(await handle.stat({ bigint: true })))
      throw new Error('cached preparation metadata changed while reading');
  } finally { await handle.close(); }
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

function writeState(handle, current, serializedData) {
  return writeCacheMetadata(handle, `{"version":1,"checksum":${JSON.stringify(current)},"data":`, serializedData, '}\n');
}

async function inventory(gameRoot, native, cacheRoot, sourceRoots = []) {
  if (native.fs?.inventory) return native.fs.inventory().filter(source => {
    const physical = native.assets.sourcePath(source);
    return physical && (!path.resolve(physical).startsWith(cacheRoot + path.sep) ||
      sourceRoots.some(root => path.resolve(physical).startsWith(root + path.sep)));
  }).sort((a,b) => a.localeCompare(b, 'en'));
  const files = [];
  async function visit(logical) {
    if (native.fs?.readDirectory) {
      const names = native.fs.readDirectory(logical || '.') ?? (logical ? [] : await fsp.readdir(gameRoot));
      for (const name of [...names].sort()) {
        const source = logical ? logical + '/' + name : name;
        const resolved = native.fs.resolvePath?.(source) || native.assets.sourcePath?.(source) || path.join(gameRoot, source);
        const directory = native.fs.isDirectory ? native.fs.isDirectory(source) :
          (await fsp.stat(path.join(gameRoot, source)).catch(() => null))?.isDirectory();
        if (directory) {
          if (path.resolve(resolved) !== cacheRoot && !path.resolve(resolved).startsWith(cacheRoot + path.sep)) await visit(source);
        }
        else {
          const physical = native.assets.sourcePath?.(source);
          if (physical && !(path.resolve(physical).startsWith(cacheRoot + path.sep) && native.assets.hasDecrypted?.(source))) files.push(source);
        }
      }
    } else {
      for (const entry of (await fsp.readdir(path.join(gameRoot, logical), { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
        const source = logical ? logical + '/' + entry.name : entry.name;
        if (path.resolve(gameRoot, source).startsWith(cacheRoot + path.sep)) continue;
        if (entry.isDirectory()) await visit(source);
        else if (entry.isFile()) files.push(source);
      }
    }
  }
  await visit('');
  return files;
}

async function reclaimLegacyOutputs(cacheRoot, assets, logger) {
  for (const [root, children] of [[cacheRoot, ['entries']], [path.join(cacheRoot, 'maps'), ['entries', 'sources']]]) {
    if (!children.some(name => fs.existsSync(path.join(root, name)))) continue;
    const token = assets.tryAcquirePreparationLock(root);
    if (!token) continue;
    try {
      const retained = new Set();
      await retainLeases(root, retained);
      for (const child of children) {
        const directory = path.join(root, child);
        const names = await fsp.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
        for (const name of names) {
          const key = name.replace(/\.png$/, '');
          if (/^[a-f0-9]{64}$/.test(key) && !retained.has(key)) await fsp.rm(path.join(directory, name), { recursive: true, force: true });
        }
      }
    } catch (error) { logger.warn('[pmjs] obsolete preparation output cleanup failed: ' + error.message); }
    finally { assets.releasePreparationLock(token); }
  }
}

async function openPreparation({ gameRoot, cacheRoot, native, verifyHashes = false, images = true,
  shouldCancel = () => false, onProgress = () => {}, logger = console, offline = false, sourceRoots = [], preparationIdentity, initialPreparationIdentity }) {
  gameRoot = await fsp.realpath(gameRoot);
  sourceRoots = [gameRoot, ...await Promise.all(sourceRoots.map(root => fsp.realpath(root).catch(() => null)))].filter(Boolean);
  await fsp.mkdir(cacheRoot, { recursive: true });
  cacheRoot = await fsp.realpath(cacheRoot);
  const root = path.join(path.resolve(cacheRoot), 'preparation-v1', checksum(gameRoot).slice(0, 16));
  await fsp.mkdir(root, { recursive: true });
  const releaseLock = await acquireLock(root, shouldCancel,
    () => onProgress({ phase: 'wait', completed: 0, total: 0 }), native.assets);
  if (!releaseLock) return null;
  try {
    try {
      for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
        if (entry.isFile() && /^(?:preparation-state|startup-catalog(?:-[a-f0-9]{64})?)\.json\.stage-[a-f0-9]{12}$/.test(entry.name))
          await fsp.rm(path.join(root, entry.name), { force: true });
      }
    } catch (error) { logger.warn('[pmjs] preparation staging cleanup deferred: ' + error.message); }
    await applyPendingInvalidations({ root, native, logger });
    const filename = path.join(root, 'preparation-state.json');
    let saved = {}, verifiedChecksum = null;
    try {
      const record = await readState(filename);
      if (validState(record)) {
        saved = record.data;
        if (Object.keys(saved).join(',') === 'files,results,indices,failures')
          verifiedChecksum = record.checksum;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn('[pmjs] preparation state unavailable; rebuilding: ' + error.message);
    }
    const data = { files: saved.files || {}, results: saved.results || {}, indices: saved.indices || {}, failures: saved.failures || {} };
    const pending = new Map(), touched = new Set(), directories = new Map();
    for (const [name, record] of Object.entries(data.results)) {
      if (!record?.key) continue;
      directories.set(path.posix.dirname(name) + '/' + record.key, name);
    }
    let lastChecksum = saved.files ? verifiedChecksum || checksum(data) : null;
    let stateDirty = false;
    let finalizedState = false;
    const checkpointSerialization = { calls: 0, durationMs: 0 }, checkpointWrite = { calls: 0, durationMs: 0 };
    const session = { root, gameRoot, sourceRoots, data, native, offline, logger, shouldCancel, pending, touched, invalidated: 0,
      timings: { checkpointSerialization, checkpointWrite },
      phaseStates: new Map(), repairSources: new Set(), outcomes: new Map(),
      markDirty() { stateDirty = true; },
      setIndex(name, value, verifiedUnchanged = false) {
        const previous = data.indices[name];
        const sameList = (left, right) => Array.isArray(left) && Array.isArray(right) &&
          left.length === right.length && left.every((item, index) => item === right[index]);
        if (verifiedUnchanged && name === 'maps' && previous && value && previous.compiler === value.compiler &&
            previous.compilationsHash === value.compilationsHash && previous.mapInputsHash === value.mapInputsHash &&
            sameList(previous.keys, value.keys) && sameList(previous.snapshots, value.snapshots) &&
            JSON.stringify(previous.encryptedSnapshots) === JSON.stringify(value.encryptedSnapshots) &&
            sameList(previous.recompileMapInputs, value.recompileMapInputs)) return false;
        if (previous === value) return false;
        data.indices[name] = value;
        stateDirty = true;
        return true;
      },
      outcome(id, outcome, reason) {
        const previous = session.outcomes.get(id)?.outcome;
        if (outcome === 'reused-local' && ['generated', 'reused-package'].includes(previous)) outcome = previous;
        session.outcomes.set(id, { id, outcome, ...(reason ? { reason } : {}) });
        if (outcome === 'ordinary-failure') {
          if (data.failures[id] !== reason) { data.failures[id] = reason; stateDirty = true; }
        } else if (Object.hasOwn(data.failures, id)) { delete data.failures[id]; stateDirty = true; }
      },
      directory(parent, key) {
        return path.join(root, directories.get(parent + '/' + key) || parent + '/' + key);
      },
      newDirectory(parent, key) { return path.join(root, parent, key + "-" + crypto.randomBytes(6).toString("hex")); },
      async checkpoint() {
        if (!stateDirty) return true;
        const serializationStarted = performance.now();
        const serializedData = JSON.stringify(data);
        ++checkpointSerialization.calls;
        if (Buffer.byteLength(serializedData) + 128 > maximumDecodedStateBytes) {
          if (!session.persistenceWarning) logger.warn('[pmjs] preparation state exceeds the storage budget; keeping the previous checkpoint');
          session.persistenceWarning = true;
          checkpointSerialization.durationMs += performance.now() - serializationStarted;
          return false;
        }
        const current = checksumText(serializedData);
        checkpointSerialization.durationMs += performance.now() - serializationStarted;
        if (current === lastChecksum) {
          stateDirty = false;
          delete session.persistenceWarning;
          return true;
        }
        const temporary = filename + '.stage-' + crypto.randomBytes(6).toString('hex');
        const writeStarted = performance.now();
        try {
          const handle = await fsp.open(temporary, 'wx');
          try {
            await writeState(handle, current, serializedData);
            await handle.sync();
          }
          finally { await handle.close(); }
          await fsp.rename(temporary, filename);
          lastChecksum = current;
          stateDirty = false;
          delete session.persistenceWarning;
          return true;
        } catch (error) {
          if (!session.persistenceWarning) logger.warn('[pmjs] preparation state could not be saved: ' + error.message);
          session.persistenceWarning = true;
          return false;
        } finally {
          ++checkpointWrite.calls;
          checkpointWrite.durationMs += performance.now() - writeStarted;
          await fsp.rm(temporary, { force: true }).catch(() => {});
        }
      },
      readManifest(directory) {
        const relative = inside(root, directory);
        const value = pending.get(relative) || data.results[relative];
        return value?.failed ? null : value;
      },
      touch(directory) { const key = inside(root, directory); if (Object.hasOwn(data.results, key)) touched.add(key); },
      discard(directory) {
        const key = inside(root, directory);
        if (Object.hasOwn(data.results, key)) { ++session.invalidated; stateDirty = true; }
        delete data.results[key]; touched.delete(key);
      },
      startPhase(name) { session.phaseStates.set(name, 'active'); },
      finishPhase(name, state) { session.phaseStates.set(name, state); },
      writeManifest(directory, manifest) {
        pending.set(inside(root, directory), manifest);
      },
      publishManifest(from, to) {
        const relative = inside(root, to), value = pending.get(inside(root, from));
        if (!value) throw new Error('missing staged preparation result');
        const sourceDirectory = path.resolve(from), destinationDirectory = path.resolve(to);
        const outputs = Array.isArray(value.outputs) ? value.outputs.map(output => output?.path) :
          value.outputs && typeof value.outputs === 'object' ? Object.keys(value.outputs) : [];
        for (const output of outputs) {
          if (typeof output !== 'string' || !output || path.isAbsolute(output)) continue;
          const file = path.resolve(sourceDirectory, output);
          if (!file.startsWith(sourceDirectory + path.sep)) continue;
          const receipt = session.files.receipts[file];
          if (!receipt) continue;
          const destination = path.resolve(destinationDirectory, file.slice(sourceDirectory.length + 1));
          session.files.receipts[destination] = receipt;
          data.files[destination] = receipt;
          delete session.files.receipts[file]; delete data.files[file];
          stateDirty = true;
        }
        data.results[relative] = value;
        stateDirty = true;
        directories.set(path.posix.dirname(relative) + '/' + value.key, relative);
        pending.delete(inside(root, from));
        touched.add(relative);
      },
      async finish(publishCatalog) {
        const retainedConfigurations = new Set();
        if (preparationIdentity) {
          const configurations = data.indices.preparations || [];
          const previous = configurations.find(item => item.identity === preparationIdentity);
          const results = new Set((previous?.results || []).filter(key => {
            const phase = key.startsWith('maps/') ? 'maps' : key.startsWith('port/') ? 'port' : 'images';
            return session.phaseStates.get(phase) !== 'completed';
          }));
          for (const key of touched) results.add(key);
          const sameResults = previous && JSON.stringify([...results].sort()) === JSON.stringify([...previous.results].sort());
          const current = { identity: preparationIdentity, results: [...results],
            previousResults: (sameResults ? previous.previousResults : previous?.results) || [] };
          data.indices.preparations = [current, ...configurations.filter(item => item.identity !== preparationIdentity)].slice(0, 4);
          const initial = configurations.find(item => item.identity === initialPreparationIdentity);
          if (initial && !data.indices.preparations.some(item => item.identity === initial.identity))
            data.indices.preparations[data.indices.preparations.length - 1] = initial;
          for (const configuration of data.indices.preparations)
            for (const key of [...configuration.results, ...(configuration.previousResults || [])]) retainedConfigurations.add(key);
          stateDirty = true;
        }
        for (const key of Object.keys(data.results)) {
          const phase = key.startsWith('maps/') ? 'maps' : key.startsWith('port/') ? 'port' : 'images';
          if (session.phaseStates.get(phase) === 'completed' && !touched.has(key) && !retainedConfigurations.has(key)) {
            delete data.results[key]; ++session.invalidated; stateDirty = true;
          }
        }
        for (const id of Object.keys(data.failures)) {
          const phase = id.startsWith('map:') ? 'maps' : id.startsWith('port:') ? 'port' : 'images';
          if (session.phaseStates.get(phase) === 'completed' && !session.outcomes.has(id)) {
            delete data.failures[id]; stateDirty = true;
          }
        }
        const retained = new Set(Object.keys(data.results).map(value => value.split('/').at(-1)));
        for (const record of Object.values(data.results))
          for (const input of record?.descriptor?.sources || [])
            if (input.snapshot) retained.add(path.basename(input.snapshot, '.png'));
        for (const key of [...(data.indices.maps?.snapshots || []), ...(data.indices.maps?.keys || [])]) retained.add(key);
        for (const [file, receipt] of Object.entries(session.files.receipts)) {
          if (data.files[file] !== receipt) { data.files[file] = receipt; stateDirty = true; }
        }
        for (const file of Object.keys(data.files)) if (!session.files.receipts[file]) {
          const relative = path.relative(root, file).split(path.sep).join('/');
          const owner = relative.startsWith('entries/') ? 'images' : relative.startsWith('maps/') ? 'maps' :
            relative.startsWith('port/') ? 'port' : null;
          const complete = owner ? session.phaseStates.get(owner) === 'completed' :
            session.phaseStates.get('images') === 'completed' && session.phaseStates.get('maps') === 'completed';
          if (complete) {
            delete data.files[file]; stateDirty = true;
          }
        }
        const committed = await session.checkpoint();
        if (!offline) {
          session.releaseLease = await adoptInstalledLease(native.assets, root, retained);
        }
        if (!committed) return;
        finalizedState = true;
        try {
          if (session.packedFiles === null && session.phaseStates.get('images') === 'completed')
            await fsp.rename(path.join(root, 'packed-images.json'), path.join(root, 'packed-images.invalid.json'));
          else if (session.phaseStates.get('images') === 'completed')
            await require('./packed-cache.cjs').repairPackedCache(root, session.packedFiles);
          const catalog = path.join(root, preparationIdentity ? 'startup-catalog-' + preparationIdentity + '.json' : 'startup-catalog.json');
          if (publishCatalog) {
            if (!await publishCatalog() && fs.existsSync(catalog)) return;
          } else await fsp.rm(catalog, { force: true });
          if (preparationIdentity) {
            const identities = new Set(data.indices.preparations.map(item => item.identity));
            for (const name of await fsp.readdir(root)) {
              const match = /^startup-catalog-([a-f0-9]{64})\.json$/.exec(name);
              if (match && !identities.has(match[1])) await fsp.rm(path.join(root, name), { force: true });
            }
          }
          await retainLeases(root, retained);
          async function prune(directory, nested = false) {
            for (const entry of await fsp.readdir(directory, { withFileTypes: true }).catch(error => {
              if (error.code === 'ENOENT') return []; throw error;
            })) {
              const file = path.join(directory, entry.name);
              if (nested && entry.isDirectory()) { await prune(file); continue; }
              const key = entry.name.replace(/\.png$/, '');
              const stage = entry.isDirectory() && /^\.stage-[a-zA-Z0-9]{6}$/.test(entry.name) ||
                entry.isFile() && /^(?:\.stage-[a-f0-9]{12}\.png|[a-f0-9]{64}\.png\.stage-[a-f0-9]{12})$/.test(entry.name);
              if (stage || /^[a-f0-9]{64}(?:-[a-f0-9]{12})?$/.test(key) && !retained.has(key))
                await fsp.rm(file, { recursive: true, force: true });
            }
          }
          for (const name of ['entries', 'maps/entries', 'maps/sources']) await prune(path.join(root, name));
          await prune(path.join(root, 'port'), true);
          await reclaimLegacyOutputs(cacheRoot, native.assets, logger);
        } catch (error) { logger.warn('[pmjs] preparation cleanup deferred: ' + error.message); }
      },
      async close() {
        try { if (!finalizedState) await session.checkpoint(); }
        finally { releaseLock(); }
      }
    };
    if (images === false) native.assets.installPackedFiles?.([]);
    session.packedFiles = images === false ? new Map() : await require('./packed-cache.cjs').loadPackedCache(root, native, logger);
    session.files = await preparationFiles(session, verifyHashes);
    const started = performance.now();
    session.inventory = await inventory(path.resolve(gameRoot), native, path.dirname(root), sourceRoots);
    session.inventoryMs = performance.now() - started;
    session.retain = async keys => retainLeases(root, keys);
    return session;
  } catch (error) { releaseLock(); throw error; }
}

async function invalidateResults({ root, native, sources, logger = console }) {
  const release = await acquireLock(root, () => false, () => {}, native.assets);
  try {
    const directory = path.join(root, 'invalidations');
    await fsp.mkdir(directory, { recursive: true });
    for (const request of sources) {
      const file = path.join(directory, checksum(request) + '.json');
      if (fs.existsSync(file)) continue;
      const temporary = file + '.stage-' + crypto.randomBytes(6).toString('hex');
      try {
        await writeJson(temporary, { version: 1, request });
        await fsp.rename(temporary, file);
      } finally { await fsp.rm(temporary, { force: true }); }
    }
    logger.info?.('[pmjs] preparation invalidation queued count=' + sources.length + ' deferred=true');
  } finally { release(); }
}

async function invalidateCatalog({ root, native, logger = console }) {
  const release = await acquireLock(root, () => false, () => {}, native.assets);
  try {
    const catalogs = (await fsp.readdir(root)).filter(name => /^startup-catalog(?:-[a-f0-9]{64})?\.json$/.test(name));
    const existed = catalogs.length > 0;
    for (const name of catalogs) await fsp.rm(path.join(root, name), { force: true });
    if (existed) logger.warn('[pmjs] startup catalog invalidated');
  } finally { release(); }
}

// The caller holds the preparation lock; full state work stays before guest execution.
async function applyPendingInvalidations({ root, native, logger = console }) {
  try {
    const directory = path.join(root, 'invalidations');
    const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []; throw error;
    });
    try {
      for (const entry of entries) {
        if (entry.isFile() && /^[a-f0-9]{64}\.json\.stage-[a-f0-9]{12}$/.test(entry.name))
          await fsp.rm(path.join(directory, entry.name), { force: true });
      }
    } catch (error) { logger.warn('[pmjs] invalidation staging cleanup deferred: ' + error.message); }
    const markers = entries.filter(entry => /^[a-f0-9]{64}\.json$/.test(entry.name)).map(entry => path.join(directory, entry.name));
    if (!markers.length) return;
    for (const name of await fsp.readdir(root))
      if (/^startup-catalog(?:-[a-f0-9]{64})?\.json$/.test(name)) await fsp.rm(path.join(root, name), { force: true });
    const sources = [];
    let invalidateAll = false;
    const malformed = [];
    for (const file of markers) {
      try {
        const marker = JSON.parse(await fsp.readFile(file, 'utf8'));
        if (!marker || marker.version !== 1 || !(typeof marker.request === 'string' ||
            marker.request && typeof marker.request.source === 'string'))
          throw new Error('invalid preparation invalidation marker');
        sources.push(marker.request);
      } catch (error) {
        if (!(error instanceof SyntaxError) && error.message !== 'invalid preparation invalidation marker') throw error;
        malformed.push(file);
        invalidateAll = true;
      }
    }
    const filename = path.join(root, 'preparation-state.json');
    let saved;
    try { saved = await readState(filename); }
    catch (error) {
      if (error.code !== 'ENOENT') {
        if (!(error instanceof SyntaxError)) throw error;
        logger.warn('[pmjs] preparation state unavailable; rebuilding: ' + error.message);
      }
    }
    if (!validState(saved)) {
      saved = { version: 1, data: { files: {}, results: {}, indices: {}, failures: {} } };
      invalidateAll = true;
    }
    const requestsBySource = new Map();
    for (const value of sources) {
      const request = value && typeof value === 'object' ? value : { source: value, mapDemand: false };
      const previous = requestsBySource.get(request.source);
      requestsBySource.set(request.source, { source: request.source,
        mapDemand: !!request.mapDemand || !!previous?.mapDemand });
    }
    const requests = [...requestsBySource.values()];
    let changed = invalidateAll;
    if (invalidateAll) { saved.data.files = {}; saved.data.indices = {}; saved.data.failures = {}; }
    for (const [key, record] of Object.entries(saved.data.results)) {
      if (!record || typeof record !== 'object') continue;
      const request = requests.find(({ source }) => record.source === source || record.filename === source || record.key === source || record.id === source ||
        record.source && native.assets.sourcePath?.(record.source) === source ||
        record.decrypted && path.join(root, key, record.decrypted) === source);
      if (request || invalidateAll) {
        if (!record.failed) { record.failed = true; changed = true; }
        if (request?.mapDemand && record.filename && saved.data.indices.maps) {
          const mapInputs = saved.data.indices.maps.mapInputs || {};
          const mapInput = mapInputs[record.filename];
          if (mapInput?.compilationKey && saved.data.indices.maps.compilations)
            delete saved.data.indices.maps.compilations[mapInput.compilationKey];
          delete mapInputs[record.filename];
          const recompile = new Set(saved.data.indices.maps.recompileMapInputs || []);
          recompile.add(record.filename);
          saved.data.indices.maps.recompileMapInputs = [...recompile];
          saved.data.indices.maps.mapInputsHash = checksum(mapInputs);
          if (saved.data.indices.maps.compilations)
            saved.data.indices.maps.compilationsHash = checksum(saved.data.indices.maps.compilations);
          changed = true;
        }
      }
    }
    if (!changed) {
      for (const file of markers) await fsp.rm(file, { force: true });
      return;
    }
    const temporary = filename + '.stage-' + crypto.randomBytes(6).toString('hex');
    try {
      const handle = await fsp.open(temporary, 'wx');
      try {
        const serializedData = JSON.stringify(saved.data);
        await writeState(handle, checksumText(serializedData), serializedData);
        await handle.sync();
      }
      finally { await handle.close(); }
      await fsp.rename(temporary, filename);
    } finally { await fsp.rm(temporary, { force: true }); }
    for (const file of markers) {
      if (malformed.includes(file)) await fsp.rename(file, path.join(directory, 'quarantined-marker.json'));
      else await fsp.rm(file, { force: true });
    }
  } catch (error) { logger.warn('[pmjs] cannot apply preparation invalidations: ' + error.message); }
}

function createInvalidators(root, native, logger) {
  return {
    invalidate: source => invalidateResults({ root, native,
      sources: Array.isArray(source) ? source : [source], logger }),
    invalidateCatalog: () => invalidateCatalog({ root, native, logger }),
  };
}

module.exports = { readCacheMetadata, writeCacheMetadata, readState, validState, openPreparation, inventory, invalidateResults, invalidateCatalog, createInvalidators, installationReport };
