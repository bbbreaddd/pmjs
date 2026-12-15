'use strict';

const path = require('node:path');
const { openPreparation, inventory, createInvalidators } = require('./state.cjs');
const { prepareAssetsPhase } = require('./assets.cjs');
const { prepareMapsPhase } = require('./maps.cjs');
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

async function prepareGameAssets(options) {
  const { native, logger = console, shouldCancel = () => false,
    onProgress = () => {}, preparationContext = 'live' } = options;
  const offline = preparationContext === 'offline';
  let session;
  try { session = await openPreparation({ ...options, offline }); }
  catch (error) {
    if (offline) throw error;
    clearPreparedResources(native);
    logger.warn('[pmjs] preparation unavailable: ' + error.message);
    const discovered = await inventory(options.gameRoot, native, path.resolve(options.cacheRoot)).catch(() => []);
    const total = discovered.filter(source => /^(img\/.+\.(png|png_|rpgmvp)|audio\/.+\.(ogg_|m4a_|rpgmvo|rpgmvm))$/i.test(source)).length;
    const images = { error: error.message, entries: [], decryptedEntries: [], installed: 0, prepared: 0,
      generated: 0, hits: 0, fallback: 0, failedFiles: 0, total, completed: 0, sourceBytes: 0, durationMs: 0 };
    onProgress({ ...images, stage: 'images', phase: 'discover', source: '', remaining: total, elapsedMs: 0 });
    onProgress({ ...images, stage: 'images', phase: 'error', source: '', remaining: total, elapsedMs: 0, terminal: true });
    return { portArtifacts: new Map(), images };
  }
  if (!session) return { cancelled: true, images: { cancelled: true }, portArtifacts: new Map() };
  const result = { cancelled: false, root: session.root, portArtifacts: new Map() };
  const canonical = file => native.runtime?.gameFiles?.canonical?.(file) || file;
  const imagesEnabled = options.images !== false;
  const mapFilesCount = options.maps
    ? new Set(session.inventory.map(canonical).filter(file => /^data\/Map\d+\.json$/i.test(file))).size
    : 0;
  const mapsEnabled = Boolean(options.maps && (mapFilesCount > 0 || session.data.indices.maps));
  const audioViewSupport = preparationContext !== 'offline' && typeof native?.media?.installAudioViews === 'function';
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
    onProgress(withOverall(name, { phase: 'start', source: '', completed: 0, total: 0 }));
    let value;
    try {
      for (let attempt = 0; attempt < 2; ++attempt) {
        value = await run(progress => onProgress(withOverall(name, progress)));
        const rejected = name === 'images' ? value?.activation?.rejected || [] : [];
        for (const item of rejected) {
          logger.warn(`[pmjs] preparation ${name}/${item.id}: ${item.reason}; using original if repair fails`);
          session.repairSources.add(item.id);
          const encryptedSource = value.decryptedEntries?.find(entry => entry.logicalSource === item.id)?.source;
          for (const record of Object.values(session.data.results))
            if (record?.source === item.id || (encryptedSource && record?.source === encryptedSource) || record?.key === item.id) {
              if (record.source) session.repairSources.add(record.source);
              if (!record.failed) { record.failed = true; session.markDirty(); }
              ++session.invalidated;
              if (attempt === 1) session.outcome('image:' + record.source, 'ordinary-failure', item.reason);
            }
          }
        if (!rejected.length || shouldCancel()) break;
        if (attempt === 0) await session.checkpoint();
      }
      const cancelled = shouldCancel() || value?.cancelled;
      session.finishPhase(name, cancelled ? 'cancelled' : value?.error ? 'failed' : 'completed');
      options.onPhaseComplete?.(name, value);
      return value;
    } catch (error) {
      session.finishPhase(name, shouldCancel() ? 'cancelled' : 'failed');
      throw error;
    }
  };
  try {
    if (options.reuse) {
      result.images = options.reuse.images;
      session.automaticRecipes = options.reuse.automaticRecipes;
      session.imageSettingsHash = options.reuse.imageSettingsHash;
      if (!options.reuse.needsMaps) {
        result.maps = options.reuse.maps;
        session.mapDependencies = options.reuse.mapDependencies;
        session.completeMapDependencies = true;
      }
      result.portArtifacts = options.reuse.portArtifacts;
      session.portDependencies = new Map(options.reuse.portDependencies.map(input => [input.source, input]));
      session.portDiscoveries = options.reuse.portDiscoveries;
      session.processorFiles = new Set(options.reuse.processorFiles);
      if (!options.reuse.needsPort)
        for (const file of session.processorFiles) await session.files.hash(file, 'processor');
    }
    if (options.images !== false && !options.reuse) result.images = await phase('images', onProgress => prepareAssetsPhase({
      ...options, session, onProgress }));
    if (offline)
      for (const entry of result.images?.decryptedEntries || []) native.assets.addDerived?.(entry.logicalSource, entry.file);
    if (!shouldCancel() && options.maps && (!options.reuse || options.reuse.needsMaps) && (session.inventory.some(file => /^data\/Map\d+\.json$/i.test(native.runtime?.gameFiles?.canonical?.(file) || file)) || session.data.indices.maps))
      result.maps = await phase('maps', onProgress => prepareMapsPhase({ ...options, session, onProgress,
        portableIndex: options.portableIndex?.maps }));
    if (!shouldCancel() && (!options.reuse || options.reuse.needsPort) && (options.portDescriptors?.length || options.adapters?.length || options.bundleRoot))
      result.portArtifacts = await phase('port', () => prepareForRun({ ...options, session,
        descriptors: options.portDescriptors,
        compressArtifact: native.assets.compressPortArtifact,
        decompressArtifact: native.assets.decompressPortArtifact }));
    result.cancelled = shouldCancel() || result.images?.cancelled || result.maps?.cancelled || false;
    if (!result.cancelled) {
      try {
        const artifactHashes = () => Object.fromEntries(Object.entries(session.data.results)
          .filter(([key, record]) => record?.id && record.outputs?.['data.pma1'] &&
            result.portArtifacts.get(record.id) === path.join(session.root, key, 'data.pma1'))
          .map(([, record]) => [record.id, record.outputs['data.pma1']]));
        await session.finish(options.fastStartup ? async () => {
          result.portArtifactHashes = artifactHashes();
          try { result.catalogSaved = await saveCatalog(options, session, result); }
          catch (error) { logger.warn('[pmjs] cannot save startup catalog: ' + error.message); }
          return result.catalogSaved;
        } : null);
        result.portArtifactHashes ??= artifactHashes();
      }
      catch (error) {
        if (offline) throw error;
        logger.warn('[pmjs] preparation lease unavailable; using originals: ' + error.message);
        clearPreparedResources(native);
        if (result.images) Object.assign(result.images, { error: error.message, installed: 0, decrypted: 0 });
        if (result.maps) Object.assign(result.maps, { error: error.message, installed: 0, index: {} });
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
    result.records = session.data.results;
    if (offline) result.fileReceipts = session.files.receipts;
    result.portArtifactHashes ||= {};
    result.outcomes = [...session.outcomes.values()];
    result.invalidated = session.invalidated;
    result.outcomeCounts = {};
    for (const { outcome } of result.outcomes) result.outcomeCounts[outcome] = (result.outcomeCounts[outcome] || 0) + 1;
    result.validation = session.files.stats;
    result.timings = session.timings;
    result.inventory = { files: session.inventory.length, durationMs: session.inventoryMs };
    result.releaseCacheLease = session.releaseLease;
    Object.assign(result, createInvalidators(session.root, native, logger));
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

module.exports = { prepareGameAssets, prepareAssets, prepareMaps, summarizePreparation, clearPreparedResources };
