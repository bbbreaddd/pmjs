'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { acquireLock, adoptInstalledLease, retainLeases } = require('./lifetime.cjs');
const { inventory, discoveryDirectories } = require('./discovery.cjs');
const { preparationFiles } = require('./files.cjs');
const { checksum, catalogPattern, catalogStem } = require('./metadata.cjs');
const { openStore } = require('./database.cjs');
const { applyPendingInvalidations } = require('./invalidations.cjs');
const { repairPackedCache, loadPackedCache } = require('./packed-cache.cjs');

const cleanupPath = /^(?:(?:entries|maps\/entries|port\/[A-Za-z0-9_-]+)\/[a-f0-9]{64}(?:-[a-f0-9]{12})?|maps\/sources\/[a-f0-9]{64}\.png)$/;

const inside = (root, name) => {
  const relative = path.relative(root, path.resolve(name));
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative))
    throw new Error('preparation path outside cache');
  return relative.split(path.sep).join('/');
};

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

async function openPreparation(options) {
  let { gameRoot, cacheRoot, native, verifyHashes = false, images = true,
    shouldCancel = () => false, onProgress = () => {}, logger = console, offline = false,
    sourceRoots = [], preparationIdentity, initialPreparationIdentity } = options;
  gameRoot = await fsp.realpath(gameRoot);
  sourceRoots = [gameRoot, ...await Promise.all(sourceRoots.map(root => fsp.realpath(root).catch(() => null)))].filter(Boolean);
  await fsp.mkdir(cacheRoot, { recursive: true });
  cacheRoot = await fsp.realpath(cacheRoot);
  const root = path.join(path.resolve(cacheRoot), 'preparation-v1', checksum(gameRoot).slice(0, 16));
  await fsp.mkdir(root, { recursive: true });
  const releaseLock = await acquireLock(root, shouldCancel,
    () => onProgress({ phase: 'wait', completed: 0, total: 0 }), native.assets);
  if (!releaseLock) return null;
  let store;
  try {
    try {
      for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
        const stage = /^(.*)\.stage-[a-f0-9]{12}$/.exec(entry.name);
        if (entry.isFile() && stage && (stage[1] === 'preparation-state.json' || catalogPattern.test(stage[1])))
          await fsp.rm(path.join(root, entry.name), { force: true });
      }
    } catch (error) { logger.warn('[pmjs] preparation staging cleanup deferred: ' + error.message); }
    await applyPendingInvalidations({ root, native, logger });
    store = openStore(root, logger);
    const reuse = store.invalid || offline || verifyHashes || options.verifyRegions || options.forceRebuild ? null : options.reuse;
    const touched = new Set(), discarded = new Set(), records = {};
    const phaseStates = new Map(), outcomes = new Map();
    const session = { root, gameRoot, sourceRoots, native, offline, reuse, logger, shouldCancel, store, records, invalidated: 0,
      timings: { checkpointWrite: store.timing, database: store.stats },
      phaseStates, outcomes, inputs: new Map(),
      startPhase(name) {
        store.begin();
        phaseStates.set(name, 'active');
        session.inputs.set(name, new Set());
        session.activeInputs = session.inputs.get(name);
      },
      finishPhase(name, state) {
        phaseStates.set(name, state);
        session.activeInputs = null;
      },
      retainCatalogEntry(directory, identity = path.basename(directory).split('-')[0]) {
        const key = inside(root, directory);
        if (!store.available(key, identity)) return false;
        touched.add(key);
        return true;
      },
      outcome(id, outcome, reason) {
        const previous = outcomes.get(id)?.outcome;
        if (outcome === 'reused-local' && ['generated', 'reused-package'].includes(previous)) outcome = previous;
        outcomes.set(id, { id, outcome, ...(reason ? { reason } : {}) });
        store.failure(id, outcome === 'ordinary-failure' ? reason : undefined);
      },
      directory(parent, key) { return path.join(root, store.directory(parent, key)); },
      async checkpoint() {
        try {
          store.checkpoint();
          delete session.persistenceWarning;
          return true;
        } catch (error) {
          if (!session.persistenceWarning) logger.warn('[pmjs] preparation state could not be saved: ' + error.message);
          session.persistenceWarning = true;
          return false;
        }
      },
      readManifest(directory) {
        const key = inside(root, directory);
        const value = records[key] || store.artifact(key);
        if (value) records[key] = value;
        return value?.failed ? null : value;
      },
      touch(directory) { touched.add(inside(root, directory)); },
      discard(directory) {
        const key = inside(root, directory);
        store.discard(root, key);
        discarded.add(key);
        delete records[key];
        touched.delete(key);
        ++session.invalidated;
      },
      async produce(parent, key, build) {
        const base = path.join(root, parent);
        const prefix = path.join(base, '.stage-');
        const stage = await fsp.mkdtemp(prefix).catch(async error => {
          if (error.code !== 'ENOENT') throw error;
          await fsp.mkdir(base, { recursive: true });
          return fsp.mkdtemp(prefix);
        });
        let published = false;
        try {
          const manifest = await build(stage);
          if (!manifest || shouldCancel()) return null;
          const target = path.join(base, key);
          const directory = fs.existsSync(target) ? target + '-' + crypto.randomBytes(6).toString('hex') : target;
          await fsp.rename(stage, directory);
          published = true;
          session.files.moveReceipts(stage, directory, manifest.outputs);
          session.saveArtifact(directory, manifest);
          return { directory, manifest };
        } finally {
          if (!published) await fsp.rm(stage, { recursive: true, force: true });
        }
      },
      saveArtifact(directory, manifest) {
        const name = inside(root, directory);
        store.saveArtifact(name, manifest);
        records[name] = manifest;
        touched.add(name);
        discarded.delete(name);
      },
      async finish(publishCatalog) {
        const identities = preparationIdentity &&
          store.updateConfiguration(preparationIdentity, initialPreparationIdentity, phaseStates, touched);
        store.collectSources(session, preparationIdentity || '');
        const { obsolete, retained } = store.collect(root, phaseStates, touched, outcomes);
        session.invalidated += obsolete.size;
        for (const key of discarded) obsolete.add(key);
        for (const name of obsolete) delete records[name];
        // A lease can outlive the row it protected. Keep superseded paths until
        // a later preparation observes that cleanup actually removed them.
        let pending;
        try { pending = store.metadata('pendingCleanup'); }
        catch (error) {
          if (!(error instanceof SyntaxError || error.code?.startsWith('Z_'))) throw error;
          logger.warn('[pmjs] ignoring damaged cleanup list: ' + error.message);
        }
        if (!Array.isArray(pending)) pending = [];
        for (const name of pending)
          if (cleanupPath.test(name) && fs.existsSync(path.join(root, name))) obsolete.add(name);
        if (pending.length || obsolete.size) store.setMetadata('pendingCleanup', [...obsolete]);
        const superseded = new Set([...obsolete].map(name => path.basename(name, '.png')));
        const installed = new Set([...touched].map(name => path.basename(name)));
        for (const key of reuse?.keys || []) if (!superseded.has(key)) installed.add(key);
        for (const key of session.mapFiles || []) installed.add(key);
        for (const key of installed) retained.add(key);
        session.retained = installed;
        const committed = await session.checkpoint();
        if (!offline) {
          session.releaseLease = await adoptInstalledLease(native.assets, root, installed);
        }
        if (!committed) return;

        try {
          if (session.packedFiles === null && session.phaseStates.get('images') === 'completed')
            await fsp.rename(path.join(root, 'packed-images.json'), path.join(root, 'packed-images.invalid.json'));
          else if (session.phaseStates.get('images') === 'completed')
            await repairPackedCache(root, session.packedFiles);
          const catalogs = ['.bin', '.json'].map(ext => path.join(root, catalogStem(preparationIdentity) + ext));
          if (publishCatalog) {
            if (!await publishCatalog() && catalogs.some(file => fs.existsSync(file))) return;
          } else for (const file of catalogs) await fsp.rm(file, { force: true });
          if (identities) {
            for (const name of await fsp.readdir(root)) {
              const match = catalogPattern.exec(name);
              if (match?.[1] && !identities.has(match[1])) await fsp.rm(path.join(root, name), { force: true });
            }
          }
          await retainLeases(root, retained);
          if (reuse) {
            // Full sweeps also collect abandoned stages and old snapshots. A
            // partial refresh may reclaim only the results it superseded.
            for (const name of obsolete) {
              if (cleanupPath.test(name) && !retained.has(path.basename(name, '.png')))
                await fsp.rm(path.join(root, name), { recursive: true, force: true });
            }
            return;
          }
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
        try { if (!store.invalid || store.rows) await session.checkpoint(); }
        finally { try { store.close(); } finally { releaseLock(); } }
      }
    };
    if (images === false) native.assets.installPackedFiles?.([]);
    session.packedFiles = images === false ? new Map() : await loadPackedCache(root, native, logger, reuse?.packedFiles);
    session.files = await preparationFiles(session, verifyHashes);
    const started = performance.now();
    if (options.fastStartup) {
      try { session.directories = reuse?.directories || await discoveryDirectories(options); }
      catch (error) { session.discoveryError = error; }
    }
    // A targeted map retry already checked the discovery directories. Only
    // media and port processors need the rest of the game's inventory.
    if (reuse?.mapChanges && !reuse.needsImages && !reuse.needsPort && Array.isArray(reuse.mapNames) &&
        reuse.mapNames.every(name => /^Map\d+\.json$/i.test(name))) {
      session.inventory = [];
      session.mapNames = reuse.mapNames;
    } else {
      session.inventory = reuse?.inventory || await inventory(path.resolve(gameRoot), native, path.dirname(root), sourceRoots);
      if (options.maps) session.mapNames = [...new Set(session.inventory
        .map(file => native.runtime?.gameFiles?.canonical?.(file) || file)
        .filter(file => /^data\/Map\d+\.json$/i.test(file)).map(file => file.slice(5)))].sort();
    }
    session.inventoryMs = performance.now() - started;
    return session;
  } catch (error) { try { store?.close?.(); } finally { releaseLock(); } throw error; }
}

module.exports = { openPreparation, inventory, ...require('./invalidations.cjs') };
