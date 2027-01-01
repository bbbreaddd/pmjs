'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const hostTimers = require('node:timers');
const { readAssetIndex, loadAssetIndex } = require('./portable-index.cjs');
const { guardMapInputs } = require('./dependencies.cjs');
const { startupFiles } = require('../filesystem/startup-files.cjs');
const { loadCatalog, rebuildMarker } = require('./catalog.cjs');
const { automaticImageRecipes } = require('./recipes/yed-sideview.cjs');
const { reader: portArtifactReader, discoverBundledProcessors } = require('./processors.cjs');
const { prepareGameAssets, summarizePreparation, clearPreparedResources } = require('./index.cjs');
const { createPreparationLog, stageProgress, progressLines } = require('./progress.cjs');

async function prepareStartupAssets(options, native, settings) {
  const preparationStarted = performance.now();
  console.log(`[pmjs] preparation event=start workspace_bytes=${options.assetPreparation.workspaceBytes} ` +
    `processor=${JSON.stringify(native.assets.preparationVersion || null)} ` +
    `lz4_version=${JSON.stringify(native.assets.preparationLz4Version || null)}`);
  const saveFilesRoot = path.join(options.saveRoot, 'game-files', 'files');
  const sourceRoots = [...(options.preparedGameRoots || [])];
  if (fs.existsSync(saveFilesRoot) && fs.readdirSync(saveFilesRoot).some(name =>
    /^(img|audio|data|maps|js)$/i.test(name))) {
    sourceRoots.push(saveFilesRoot);
  }
  if (!Object.hasOwn(options, 'rebuildRequest')) options.rebuildRequest = native.storage.readText(rebuildMarker);
  const rebuildRequest = options.rebuildRequest;
  options.verifiedRebuildRequest = null;
  let indexReceipts = null, indexed;
  let portableIndexIdentity = null;
  if (options.assetIndex) {
    try {
      const stat = fs.statSync(options.assetIndex, { bigint: true });
      if (stat.isFile() && stat.size <= 64n * 1024n * 1024n) {
        indexReceipts = startupFiles(
          path.join(options.assetPreparation.cacheRoot, 'asset-index-receipt.json'),
          1,
          Boolean(rebuildRequest)
        );
        portableIndexIdentity = { loader: 1, sha256: indexReceipts.hash(options.assetIndex, () => {
          indexed = readAssetIndex(options.assetIndex);
          return indexed?.identity.sha256;
        }) };
      }
    } catch { indexed = undefined; }
  }
  const preparationOptions = { gameRoot: options.gameRoot,
    virtualFiles: options.virtualFiles,
    sourceRoots, preparationIdentity: options.preparationIdentity, preparationAliases: options.preparationAliases,
    cacheRoot: options.assetPreparation.cacheRoot, native, ...options.assetPreparation,
    images: options.assetPreparation.enabled, recipes: options.assetPreparation.recipes,
    policyOverrides: options.assetPolicyOverrides, portableIndex: null,
    portableIndexIdentity,
    portableAssetRoot: portableIndexIdentity && path.dirname(options.assetIndex),
    bundleRoot: options.bundleRoot, portDescriptors: options.portDescriptors, adapters: options.preparationAdapters,
    width: options.width, height: options.height, fastStartup: true, allowPartial: true };
  if (preparationOptions.images !== false) {
    preparationOptions.automaticRecipes = await automaticImageRecipes({ native, gameRoot: options.gameRoot });
    if (preparationOptions.preparationIdentity) preparationOptions.preparationIdentity = require('node:crypto').createHash('sha256')
      .update(JSON.stringify([preparationOptions.preparationIdentity, preparationOptions.automaticRecipes])).digest('hex');
  }
  if (!Object.hasOwn(options, 'initialPreparationIdentity')) options.initialPreparationIdentity = preparationOptions.preparationIdentity;
  preparationOptions.initialPreparationIdentity = options.initialPreparationIdentity;
  if (rebuildRequest) { preparationOptions.verifyHashes = true; preparationOptions.forceRebuild = true; }
  const pendingMapChecks = new Map();
  if (!rebuildRequest) {
    const cached = await loadCatalog({ ...preparationOptions, pendingMapChecks });
    if (cached?.needsPreparation) preparationOptions.reuse = cached;
    if (cached && !cached.needsPreparation) {
      guardMapInputs(native.assets, pendingMapChecks, cached.invalidate);
      try { indexReceipts?.save(); } catch {}
      options.portArtifacts = Object.fromEntries(cached.portArtifacts);
      options.portArtifactHashes = cached.portArtifactHashes;
      console.log('[pmjs] using completed asset preparation catalog');
      return { preparation: summarizePreparation({ ...cached.images, maps: cached.maps }),
        cancelled: false, invalidate: cached.invalidate,
        invalidateCatalog: cached.invalidateCatalog };
    }
  }
  if (!preparationOptions.reuse || preparationOptions.reuse.needsImages || preparationOptions.reuse.needsMaps) {
    indexed ??= readAssetIndex(options.assetIndex);
    preparationOptions.portableIndexIdentity = indexed?.identity || null;
    preparationOptions.portableIndex = indexed ? loadAssetIndex(options.assetIndex, native, options, indexed.contents) : null;
    preparationOptions.portableAssetRoot = preparationOptions.portableIndex ? path.dirname(options.assetIndex) : null;
  }
  try { indexReceipts?.save(); } catch {}
  let cancelled = false;
  let preparationFailed = false;
  let preparationError;
  const failPreparation = error => {
    if (!preparationFailed) preparationError = error;
    preparationFailed = true;
    cancelled = true;
  };
  const screenStarted = performance.now();
  let screenUpdated = -Infinity;
  const refreshInterval = 500;
  const verifying = preparationOptions.verifyHashes || preparationOptions.verifyRegions;
  let current = { completed: 0, total: 0, phase: 'discover' };
  let stageBaseline = null;
  let menuVisible = false;
  const showProgress = (present = true, force = false) => {
    if (preparationFailed || (cancelled && !current.terminal) ||
        typeof native.runtime.preparationProgress !== 'function') return;
    const elapsedMs = performance.now() - screenStarted;
    // Give cached work one refresh interval to finish before allocating a loading screen.
    if (screenUpdated === -Infinity && !force && !verifying && !current.cold && current.phase !== 'wait' &&
        (elapsedMs < refreshInterval || current.terminal)) return;
    // Coalesce file notifications before formatting or crossing into native drawing.
    if (!force && !current.terminal && elapsedMs - screenUpdated < refreshInterval) return;
    screenUpdated = elapsedMs;
    const stepped = stageProgress(current, elapsedMs, stageBaseline);
    stageBaseline = stepped.baseline;
    const progress = stepped.progress;
    const hasOverall = progress.stageCount > 1 && progress.overallTotal > 0;
    const barCompleted = hasOverall ? (progress.overallCompleted || 0)
      : (progress.workTotal > 0 ? (progress.workCompleted ?? 0) : (progress.completed || 0));
    const barTotal = hasOverall ? progress.overallTotal
      : (progress.workTotal > 0 ? progress.workTotal : (progress.total || 0));
    native.runtime.preparationProgress({ ...progress, completed: barCompleted, total: barTotal,
      force, present, lines: progressLines(progress), fonts: options.preparationFonts });
  };
  showProgress();
  let activeLog;
  const pump = hostTimers.setInterval(() => {
    if (cancelled) return;
    try {
      if (!native.pollEvents()) {
        cancelled = true;
        return;
      }
      if (settings) {
        settings.update(native.input.snapshot());
        native.input.consumePressed();
        if (!settings.isOpen() && menuVisible) {
          settings.hide(); menuVisible = false;
          showProgress(true, true);
          return;
        }
        if (settings.isOpen()) {
          if (performance.now() - screenStarted - screenUpdated < 100) return;
          showProgress(false, true);
          settings.draw();
          menuVisible = true;
          native.renderFrame();
          native.swapFrame();
          return;
        }
      }
      activeLog?.heartbeat();
      showProgress();
    } catch (error) { failPreparation(error); }
  }, 16);
  let preparation, invalidate, invalidateCatalog, preparationStatus = 'failed', preparationThrew = false;
  try {
    const all = await prepareGameAssets({ ...preparationOptions, shouldCancel: () => cancelled,
      onProgress: progress => {
        if (progress.phase === 'start') {
          activeLog = createPreparationLog({ stage: progress.stage, codec: options.assetPreparation.pageCodec,
            cacheRoot: options.assetPreparation.cacheRoot, verifyHashes: options.assetPreparation.verifyHashes });
          stageBaseline = null;
        }
        activeLog?.progress(progress); current = progress;
        try { if (!settings?.isOpen()) showProgress(); } catch (error) { failPreparation(error); }
      },
      onPhaseComplete: (stage, value) => { if (stage !== 'port') activeLog?.finish(value); }
    });
    if (all.catalogSaved && rebuildRequest) options.verifiedRebuildRequest = rebuildRequest;
    console.log('[pmjs] preparation summary ' + JSON.stringify({
      catalog: preparationOptions.reuse?.diagnostics || { status: rebuildRequest ? 'verification' : 'miss' },
      ...all.summary
    }));
    preparation = summarizePreparation({ ...(all.images || {}), maps: all.maps, status: all.status, cancelled: all.cancelled,
      inventory: all.inventory, validation: all.validation });
    invalidate = all.invalidate;
    if (preparationOptions.reuse && !all.cancelled) guardMapInputs(native.assets, pendingMapChecks, invalidate);
    options.portArtifacts = Object.fromEntries(all.portArtifacts);
    options.portArtifactHashes = all.portArtifactHashes || {};
    invalidateCatalog = all.invalidateCatalog;
    preparationStatus = preparationFailed ? 'failed' : all.status;
  } catch (error) {
    preparationThrew = true;
    activeLog?.finish({ ...current, cancelled }, preparationFailed ? preparationError : error);
    throw preparationFailed ? preparationError : error;
  } finally {
    hostTimers.clearInterval(pump);
    try {
      if (typeof native.runtime.preparationClear === 'function') native.runtime.preparationClear();
    } catch (error) {
      if (!preparationThrew && !preparationFailed) throw error;
      console.warn('[pmjs] preparation cleanup failed:', error.message);
    }
    console.log(`[pmjs] preparation event=finish status=${preparationStatus} duration_ms=${(performance.now() - preparationStarted).toFixed(1)}`);
  }
  if (preparationFailed) throw preparationError;
  return { preparation, cancelled,
    invalidate, invalidateCatalog };
}

function createPreparationLifecycle(options, native, settings, {
  onPrepared = () => {}, onInvalid = () => {}
} = {}) {
  delete options.initialPreparationIdentity;
  const hasPortProcessors = Boolean(options.portDescriptors?.length || options.preparationAdapters?.length ||
    discoverBundledProcessors(options.bundleRoot).length);
  const enabled = options.assetPreparation.enabled || hasPortProcessors;
  const deferred = Boolean(enabled && native.runtime?.oneLoader && !hasPortProcessors);
  let initialPreparation;
  async function prepare() {
    if (!enabled) { clearPreparedResources(native); return null; }
    const startup = await prepareStartupAssets(options, native, settings);
    native.assets.preparationStats = startup.preparation;
    native.assets.portArtifact = portArtifactReader(options.portArtifacts || {},
      native.assets.decompressPortArtifact, { hashes: options.portArtifactHashes || {}, onInvalid });
    onPrepared(startup);
    return startup;
  }
  const lifecycle = {
    deferred,
    refreshing: false,
    activateInitial() {
      return initialPreparation ??= prepare().then(startup => {
        if (deferred && (startup?.cancelled || startup?.preparation.cancelled))
          throw new Error('asset preparation cancelled');
        return startup;
      });
    },
    // Overlay publishers serialize mounting and refresh as one operation.
    async refresh(roots, { preparationIdentity, preparationAliases } = {}) {
      if (deferred && initialPreparation) await initialPreparation;
      options.preparedGameRoots = roots;
      options.preparationIdentity = preparationIdentity;
      options.preparationAliases = preparationAliases;
      if (deferred && !initialPreparation) return;
      lifecycle.refreshing = true;
      try {
        clearPreparedResources(native);
        options.portArtifacts = {};
        options.portArtifactHashes = {};
        const startup = await prepare();
        if (startup?.cancelled || startup?.preparation.cancelled) throw new Error('asset preparation cancelled');
      } catch (error) {
        clearPreparedResources(native);
        options.verifiedRebuildRequest = null;
        throw error;
      } finally { lifecycle.refreshing = false; }
    },
    complete() {
      const request = options.verifiedRebuildRequest;
      if (request && native.storage.readText(rebuildMarker) === request) {
        try { native.storage.remove(rebuildMarker); }
        catch (error) { console.warn('[pmjs] cannot clear asset rebuild request: ' + error.message); }
      }
    }
  };
  return lifecycle;
}

function createInvalidations(native) {
  let pendingInvalidations = 0, retryInvalidationAt = 0;
  let invalidatePreparation, invalidatePreparationCatalog;
  const invalidatedMaps = new Set();
  native.assets.invalidateMapCatalog = mapId => {
    const entry = native.assets.preparedMapIndex?.[mapId];
    if (!entry || !invalidatePreparation || invalidatedMaps.has(entry.identity)) return;
    invalidatedMaps.add(entry.identity);
    recordPreparationInvalidation({ source: entry.identity, mapDemand: true }, 'map preparation',
      () => invalidatedMaps.delete(entry.identity));
  };
  const pendingInvalidationWrites = new Set();
  function queueInvalidation(operation, label, onFailure) {
    let write;
    write = Promise.resolve().then(operation).catch(async () => {
      await new Promise(resolve => hostTimers.setTimeout(resolve, 1000));
      await operation();
    }).catch(error => {
      onFailure?.();
      console.warn(`[pmjs] cannot record ${label} invalidation: ` + error.message);
    }).finally(() => pendingInvalidationWrites.delete(write));
    pendingInvalidationWrites.add(write);
  }
  function recordPreparationInvalidation(sources, label = 'preparation', onFailure) {
    const invalidate = invalidatePreparation;
    if (invalidate) queueInvalidation(() => invalidate(sources), label, onFailure);
  }
  async function drainPreparationInvalidations() {
    while (pendingInvalidationWrites.size)
      await Promise.allSettled([...pendingInvalidationWrites]);
  }
  function flushPreparationInvalidations(force = false) {
    if (typeof native.assets.consumePreparationInvalidations === 'function')
      pendingInvalidations |= native.assets.consumePreparationInvalidations();
    if (!pendingInvalidations || (!force && performance.now() < retryInvalidationAt)) return;
    console.warn('[pmjs] preparation invalidation queued');
    const failures = native.assets.consumePreparationFailures?.();
    const discard = invalidatePreparationCatalog;
    if (invalidatePreparation && failures?.length) {
      recordPreparationInvalidation(failures, 'preparation', () => {
        if (discard) queueInvalidation(discard, 'preparation catalog');
      });
    } else if (discard) queueInvalidation(discard, 'preparation catalog');
    pendingInvalidations = 0;
    retryInvalidationAt = performance.now() + 1000;
  }
  return {
    flush: flushPreparationInvalidations,
    drain: drainPreparationInvalidations,
    onPrepared(startup) {
      invalidatedMaps.clear();
      invalidatePreparation = startup.invalidate;
      invalidatePreparationCatalog = startup.invalidateCatalog;
    },
    onInvalid: id => recordPreparationInvalidation(id, 'prepared artifact')
  };
}

module.exports = { prepareStartupAssets, createPreparationLifecycle, createInvalidations };
