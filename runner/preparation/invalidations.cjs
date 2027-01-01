'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { acquireLock } = require('./lifetime.cjs');
const { writeJson } = require('./files.cjs');
const { checksum, catalogPattern } = require('./metadata.cjs');
const { CorruptDatabase, openStore } = require('./database.cjs');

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
    const catalogs = (await fsp.readdir(root)).filter(name => catalogPattern.test(name));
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
    const sources = [];
    let invalidateAll = false;
    const malformed = [];
    for (const file of markers) {
      try {
        const marker = JSON.parse(await fsp.readFile(file, 'utf8'));
        if (!marker || marker.version !== 1 || !(typeof marker.request === 'string' ||
            marker.request && typeof marker.request.source === 'string' &&
            (marker.request.configuration === undefined || typeof marker.request.configuration === 'string') &&
            (marker.request.owner === undefined || typeof marker.request.owner === 'string')))
          throw new Error('invalid preparation invalidation marker');
        sources.push(marker.request);
      } catch (error) {
        if (!(error instanceof SyntaxError) && error.message !== 'invalid preparation invalidation marker') throw error;
        malformed.push(file);
        invalidateAll = true;
      }
    }
    const requestsBySource = new Map();
    for (const value of sources) {
      const request = value && typeof value === 'object' ? value : { source: value, mapDemand: false };
      const key = JSON.stringify([request.source, request.configuration]);
      const previous = requestsBySource.get(key);
      requestsBySource.set(key, { ...request, mapDemand: !!request.mapDemand || !!previous?.mapDemand });
    }
    const requests = [...requestsBySource.values()];
    const store = openStore(root, logger);
    try {
      const affected = store.invalidate(root, requests, source => native.assets.sourcePath?.(source), invalidateAll || store.invalid);
      for (const name of await fsp.readdir(root)) {
        const catalog = catalogPattern.exec(name);
        if (!catalog) continue;
        const identity = catalog[1] || '';
        if (affected && !affected.has(identity)) continue;
        const retries = affected?.get(identity);
        if (retries) {
          try {
            if (await require('./catalog.cjs').markRetryMaps(root, name, retries)) continue;
          } catch (error) { logger.warn('[pmjs] cannot mark map retries: ' + error.message); }
        }
        await fsp.rm(path.join(root, name), { force: true });
      }
      store.checkpoint();
    } finally { store.close(); }
    for (const file of markers) {
      if (malformed.includes(file)) await fsp.rename(file, path.join(directory, 'quarantined-marker.json'));
      else await fsp.rm(file, { force: true });
    }
  } catch (error) {
    if (error instanceof CorruptDatabase) throw error;
    throw new Error('cannot apply preparation invalidations: ' + error.message, { cause: error });
  }
}

function createInvalidators(root, native, logger, configuration, sourceRoots = []) {
  sourceRoots = [...sourceRoots].sort((a, b) => b.length - a.length);
  function identify(source) {
    if (typeof source !== 'string' || !path.isAbsolute(source)) return source;
    const layer = sourceRoots.find(directory => source.startsWith(directory + path.sep));
    return { source, configuration, owner: layer && path.relative(layer, source) };
  }
  return {
    invalidate: source => invalidateResults({ root, native,
      sources: (Array.isArray(source) ? source : [source]).map(identify), logger }),
    invalidateCatalog: () => invalidateCatalog({ root, native, logger }),
  };
}

module.exports = { applyPendingInvalidations, invalidateResults, invalidateCatalog, createInvalidators };
