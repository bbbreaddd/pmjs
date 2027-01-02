'use strict';

const path = require('node:path');
const { openPreparation, inventory, createInvalidators } = require('./state.cjs');
const { CorruptDatabase } = require('./database.cjs');
const { supportsAudioViews } = require('./audio.cjs');
const { prepareAssetsPhase } = require('./assets.cjs');
const { prepareMapsPhase } = require('./maps.cjs');
const { preparationTasks } = require('./plan.cjs');
const { saveCatalog } = require('./catalog.cjs');
const { prepareForRun } = require('./processors.cjs');

function clearPreparedResources(native) {
  native.assets.installPrepared?.([]);
  native.assets.installDecrypted?.([]);
  native.assets.installPackedFiles?.([]);
  native.assets.installImageStorage?.([]);
  native.assets.installTileSets?.([]);
  native.assets.preparedMapIndex = {};
  native.media?.installAudioViews?.([]);
  native.assets.portArtifact = () => null;
}

function phaseStatus(value, cancelled = false) {
  if (cancelled || value.cancelled) return 'cancelled';
  if (value.error) return 'failed';
  if (value.failedFiles || value.installFailures || value.retryMaps?.length || value.installed < value.prepared)
    return 'partial';
  return 'complete';
}

async function prepareGameAssets(options) {
  try { return await prepareOnce(options); }
  catch (error) {
    if (!(error instanceof CorruptDatabase)) throw error;
    if (options.preparationContext !== 'offline') clearPreparedResources(options.native);
    return prepareOnce({ ...options, reuse: null });
  }
}

async function prepareOnce(options) {
  const { native, logger = console, shouldCancel = () => false,
    onProgress = () => {}, preparationContext = 'live' } = options;
  const offline = preparationContext === 'offline';
  let session;
  try { session = await openPreparation({ ...options, offline }); }
  catch (error) {
    if (offline || error instanceof CorruptDatabase) throw error;
    clearPreparedResources(native);
    logger.warn('[pmjs] preparation unavailable: ' + error.message);
    const discovered = await inventory(options.gameRoot, native, path.resolve(options.cacheRoot)).catch(() => []);
    const total = discovered.filter(source => /^(img\/.+\.(png|png_|rpgmvp)|audio\/.+\.(ogg_|m4a_|rpgmvo|rpgmvm))$/i.test(source)).length;
    const images = { error: error.message, entries: [], decryptedEntries: [], installed: 0, prepared: 0,
      generated: 0, hits: 0, fallback: 0, failedFiles: 0, total, completed: 0, sourceBytes: 0, durationMs: 0 };
    onProgress({ ...images, stage: 'images', phase: 'discover', source: '', remaining: total, elapsedMs: 0 });
    onProgress({ ...images, stage: 'images', phase: 'error', source: '', remaining: total, elapsedMs: 0, terminal: true });
    return completeResult({ portArtifacts: new Map(), images });
  }
  if (!session) return completeResult({ cancelled: true, images: { cancelled: true }, portArtifacts: new Map() });
  try {
    const result = { cancelled: false, root: session.root, portArtifacts: new Map() };
    const { reuse } = session;
    const mapFilesCount = session.mapNames?.length || 0;
    const tasks = preparationTasks(options, session, mapFilesCount);
    const imagesEnabled = tasks.images, mapsEnabled = tasks.maps;
    const audioViewSupport = supportsAudioViews(options);
    let imagesWorkTotal = imagesEnabled
      ? session.inventory.filter(source => /^img\/.+\.(png|png_|rpgmvp)$/i.test(source) ||
          (!audioViewSupport && /^audio\/.+\.(ogg_|m4a_|rpgmvo|rpgmvm)$/i.test(source))).length
      : 0;
    let imagesWorkDone = 0;
    let mapsTotal = mapFilesCount;
    let mapsDone = 0;
    const stageCount = (imagesEnabled ? 1 : 0) + (mapsEnabled ? 1 : 0);
    const withOverall = (name, progress) => {
      if (name === 'images') {
        if (progress.workTotal > 0) {
          imagesWorkTotal = progress.workTotal;
          imagesWorkDone = progress.workCompleted || 0;
        } else if (progress.total > 0) {
          imagesWorkTotal = progress.total;
          imagesWorkDone = progress.completed || 0;
        }
      } else if (name === 'maps') {
        imagesWorkDone = imagesWorkTotal;
        if (progress.total > 0) {
          mapsTotal = progress.total;
          mapsDone = progress.completed || 0;
        }
      }
      if (name !== 'images' && name !== 'maps') return { ...progress, stage: name };
      return {
        ...progress,
        stage: name,
        stageIndex: name === 'images' ? 1 : (imagesEnabled ? 2 : 1),
        stageCount,
        overallCompleted: imagesWorkDone + mapsDone,
        overallTotal: imagesWorkTotal + mapsTotal
      };
    };
    const phase = async (name, run) => {
      if (session.phaseStates.size) await session.checkpoint();
      session.startPhase(name);
      onProgress(withOverall(name, { phase: 'start', cold: !!session.store.invalid, source: '', completed: 0, total: 0 }));
      let value;
      try {
        value = await run(progress => onProgress(withOverall(name, progress)));
        const status = phaseStatus(value, shouldCancel());
        session.finishPhase(name, status === 'partial' || status === 'complete' ? 'completed' : status);
        if (name !== 'port') value.status = status;
        options.onPhaseComplete?.(name, value);
        return value;
      } catch (error) {
        session.finishPhase(name, shouldCancel() ? 'cancelled' : 'failed');
        throw error;
      }
    };
    if (reuse) {
      if (!tasks.images) result.images = reuse.images;
      if (!reuse.needsMaps) result.maps = reuse.maps;
      result.portArtifacts = reuse.portArtifacts;
    }
    if (tasks.images) result.images = await phase('images', onProgress => prepareAssetsPhase({
      ...options, session, onProgress }));
    if (offline)
      for (const entry of result.images?.decryptedEntries || []) native.assets.addDerived?.(entry.logicalSource, entry.file);
    if (!shouldCancel() && tasks.maps)
      result.maps = await phase('maps', onProgress => prepareMapsPhase({ ...options, session, onProgress,
        portableIndex: options.portableIndex?.maps }));
    if (!shouldCancel() && tasks.port)
      result.portArtifacts = await phase('port', () => prepareForRun({ ...options, session,
        descriptors: options.portDescriptors,
        compressArtifact: native.assets.compressPortArtifact,
        decompressArtifact: native.assets.decompressPortArtifact }));
    result.cancelled = shouldCancel() || result.images?.cancelled || result.maps?.cancelled || false;
    if (!result.cancelled) {
      try {
        result.portArtifactHashes = session.portArtifactHashes || reuse?.portArtifactHashes || {};
        await session.finish(options.fastStartup ? async () => {
          try { result.catalogSaved = await saveCatalog(options, session, result); }
          catch (error) { logger.warn('[pmjs] cannot save startup catalog: ' + error.message); }
          return result.catalogSaved;
        } : null);
      }
      catch (error) {
        if (offline) throw error;
        logger.warn('[pmjs] preparation lease unavailable; using originals: ' + error.message);
        clearPreparedResources(native);
        if (result.images) Object.assign(result.images, { error: error.message, status: 'failed', installed: 0, decrypted: 0 });
        if (result.maps) Object.assign(result.maps, { error: error.message, status: 'failed', installed: 0, index: {} });
        result.portArtifacts = new Map();
        for (const id of session.outcomes.keys()) session.outcome(id, 'ordinary-failure', error.message);
      }
    }
    if (result.images?.error) {
      if (!offline) {
        native.assets.installPrepared?.([]);
        native.assets.installDecrypted?.([]);
        native.assets.installPackedFiles?.([]);
        native.assets.installImageStorage?.([]);
        native.media?.installAudioViews?.([]);
      }
      Object.assign(result.images, { installed: 0, decrypted: 0, audioViews: 0 });
    }
    if (result.maps?.error) Object.assign(result.maps, { installed: 0, index: {} });
    result.records = session.records;
    if (offline) result.fileReceipts = session.files.receipts;
    result.portArtifactHashes ||= {};
    result.outcomes = [...session.outcomes.values()];
    result.invalidated = session.invalidated;
    result.validation = session.files.stats;
    result.timings = session.timings;
    result.inventory = { files: session.inventory.length, durationMs: session.inventoryMs };
    result.releaseCacheLease = session.releaseLease;
    Object.assign(result, createInvalidators(session.root, native, logger, options.preparationIdentity, session.sourceRoots));
    completeResult(result);
    const refusalReasons = result.maps?.refusalReasons && Object.keys(result.maps.refusalReasons).length
      ? ` refusalReasons=${JSON.stringify(result.maps.refusalReasons)}` : '';
    const cacheMissReasons = result.images?.cacheMissReasons && Object.keys(result.images.cacheMissReasons).length
      ? ` cacheMissReasons=${JSON.stringify(result.images.cacheMissReasons)}` : '';
    logger.info?.(`[pmjs] preparation inventory=${result.inventory.files} scan_ms=${result.inventory.durationMs.toFixed(1)} ` +
      `outcomes=${JSON.stringify(result.outcomeCounts)}${refusalReasons}${cacheMissReasons} hashed_files=${result.validation.hashedFiles} hashed_bytes=${result.validation.hashedBytes} reused_files=${result.validation.reusedFiles}`);
    return result;
  } catch (error) {
    if (!offline) clearPreparedResources(native);
    logger.warn('[pmjs] preparation unavailable: ' + error.message);
    throw error;
  } finally { await session.close(); }
}

function completeResult(result) {
  const { images = {}, maps = {}, validation, timings, outcomes = [] } = result;
  const cache = {}, reasons = new Map();
  let ordinaryChoices = 0, mapFailures = 0;
  for (const { id, outcome, reason } of outcomes) {
    cache[outcome] = (cache[outcome] || 0) + 1;
    if (outcome === 'ordinary-choice') {
      if (id.startsWith('image:')) ++ordinaryChoices;
      if (reason) reasons.set(reason, (reasons.get(reason) || 0) + 1);
    } else if (outcome === 'ordinary-failure' && id.startsWith('map:')) ++mapFailures;
  }
  const tiles = maps.index ? Object.keys(maps.index).length : maps.entriesCount ?? maps.entries?.length ?? 0;
  const phases = [images.status || phaseStatus(images), maps.status || phaseStatus(maps)];
  result.status = result.cancelled || phases.includes('cancelled') ? 'cancelled' :
    phases.includes('failed') ? 'failed' :
      phases.includes('partial') || cache['ordinary-failure'] ? 'partial' : 'complete';
  result.outcomeCounts = cache;
  result.summary = {
    status: result.status,
    images: { discovered: images.total ?? images.installed ?? 0,
      retained: images.retained ?? (images.catalogHit ? images.installed : 0),
      prepared: images.prepared ?? images.installed ?? 0, installed: images.installed || 0,
      decrypted: images.decrypted || 0, storageDecisions: images.storageEntries?.length || 0,
      ordinaryChoices, failed: (images.failedFiles || 0) + (images.error ? 1 : 0) },
    maps: { discovered: maps.total ?? tiles, retained: maps.retained ?? (maps.catalogHit ? tiles : 0),
      selected: maps.selected ?? tiles, installed: maps.installed ?? tiles, refused: maps.refused || 0, failed: mapFailures },
    cache: { reused: cache['reused-local'] || 0, generated: cache.generated || 0,
      imported: cache['reused-package'] || 0, invalidated: result.invalidated || 0 },
    commonRefusals: [...reasons].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3),
    timings: { ...timings, maps: maps.timings, fileInspection: {
      calls: validation?.inspections || 0, durationMs: validation?.inspectionMs || 0
    } }
  };
  return result;
}

function summarizePreparation(value) {
  const summary = {};
  for (const [key, item] of Object.entries(value || {})) {
    if (item === null || ['number', 'boolean', 'string'].includes(typeof item)) summary[key] = item;
    else if (Array.isArray(item)) summary[key + 'Count'] = item.length;
  }
  for (const key of ['maps', 'inventory', 'validation', 'activation', 'phaseMs', 'hashCategories']) {
    const item = value?.[key];
    if (item && typeof item === 'object' && !Array.isArray(item)) summary[key] = summarizePreparation(item);
  }
  return summary;
}

async function prepareAssets(options) {
  const onProgress = options.onProgress || (() => {});
  const result = await prepareGameAssets({
    ...options,
    maps: false,
    onProgress: value => {
      if (value.phase !== 'start') onProgress(value);
    }
  });
  if (result.images) result.images.releaseCacheLease = result.releaseCacheLease;
  return result.images;
}

async function prepareMaps(options) {
  const onProgress = options.onProgress || (() => {});
  const result = await prepareGameAssets({
    ...options,
    portableIndex: { maps: options.portableIndex },
    images: false,
    maps: true,
    onProgress: value => {
      if (value.phase !== 'start') onProgress(value);
    }
  });
  if (result.maps) result.maps.releaseCacheLease = result.releaseCacheLease;
  return result.maps;
}

module.exports = { phaseStatus, prepareGameAssets, prepareAssets, prepareMaps, summarizePreparation, clearPreparedResources };
