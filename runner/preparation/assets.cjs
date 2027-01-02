'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { automaticImageRecipes } = require('./recipes/yed-sideview.cjs');
const { installationReport, installResources, installStorage } = require('./installation.cjs');
const { imagePolicy, maxWorkspaceBytes, hasPathPrefix, safeSource,
  validRecipes, validStorageDecision, descriptorOutputs } = require('./asset-format.cjs');
const { decryptedSource, encryptionSettings } = require('./encryption.cjs');
const { lookupMedia } = require('./media-cache.cjs');
const { audioRecipe, processAudio, registerAudioView, installAudioViews, supportsAudioViews } = require('./audio.cjs');
const { resolveImage, processImage } = require('./image-processor.cjs');

function sourceFile(native, gameRoot, source) {
  if (typeof native.assets.sourcePath === 'function') {
    const file = native.assets.sourcePath(source);
    if (!file) throw new Error('source is unavailable');
    return file;
  }
  return path.join(gameRoot, source);
}

async function prepareAssetsPhase(options) {
  const { gameRoot, native, onProgress = () => {}, shouldCancel = () => false, logger = console,
    workspaceBytes = maxWorkspaceBytes, preparationContext = 'live',
    materializeAudio = true, portableIndex = null, session } = options;
  if (!session) throw new Error('asset preparation phase requires a preparation session');
  const cacheRoot = session.root;
  const policy = imagePolicy(options);
  const { pageCodec, recipes } = policy;
  if (!['live', 'offline'].includes(preparationContext)) throw new Error('invalid preparation context');
  if (!['png', 'lz4'].includes(pageCodec)) throw new Error('assetPreparation.pageCodec must be png or lz4');
  if (!Number.isSafeInteger(workspaceBytes) || workspaceBytes < 0 || workspaceBytes > maxWorkspaceBytes)
    throw new Error('assetPreparation.workspaceBytes must be an integer from 0 to 268435456');
  const offline = preparationContext === 'offline';
  const audioViewSupport = supportsAudioViews(options);
  const indexedImages = new Map();
  for (const record of portableIndex?.images || []) {
    const records = indexedImages.get(record.source);
    if (records) records.push(record);
    else indexedImages.set(record.source, [record]);
  }
  const started = performance.now();
  const result = { enabled: true, total: 0, completed: 0, generated: 0, hits: 0, negativeHits: 0,
    fallback: 0, failedFiles: 0, installFailures: 0, prepared: 0, installed: 0, decrypted: 0, sourceBytes: 0, cacheBytes: 0,
    ordinarySelected: 0, indexedNegative: 0, indexedLayoutAttempts: 0, indexedZeroPage: 0,
    indexedPageCopies: 0, unindexedProcessed: 0, processingMs: 0, cacheMissReasons: {},
    cancelled: false, entries: [], decryptedEntries: [], audioViewEntries: [], audioViews: 0, retryAudio: [], ordinaryFailures: [], decisions: [], storageEntries: [], durationMs: 0 };


  let terminalPhase = 'complete', activationStarted = false;
  let workTotal = 0, workCompleted = 0;
  const isAudioViewSource = source => audioViewSupport && hasPathPrefix(source, 'audio/') && decryptedSource(source) !== null;
  const report = (phase, source = '', terminal = false) => onProgress({
    phase, source, terminal, completed: result.completed, total: result.total,
    remaining: result.total - result.completed, workCompleted, workTotal,
    generated: result.generated, hits: result.hits,
    fallback: result.fallback, sourceBytes: result.sourceBytes, elapsedMs: performance.now() - started
  });
  async function clearIndexes() {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => native.assets.installPrepared([])),
      Promise.resolve().then(() => native.assets.installImageStorage?.([])),
      Promise.resolve().then(() => native.assets.installDecrypted?.([])),
      Promise.resolve().then(() => native.media?.installAudioViews?.([]))
    ]);
    for (const value of results) if (value.status === 'rejected')
      logger.warn('[pmjs] cannot clear preparation index: '+value.reason.message);
  }
  const cancelled = () => { if (shouldCancel()) result.cancelled = true; return result.cancelled; };
  try {
    report('discover');
    if (cancelled()) return result;
    validRecipes(recipes);
    if (pageCodec === 'lz4') {
      if (native.assets?.preparationWorkspaceVersion !== 1 || typeof native.assets?.preparationLz4Version !== 'string')
        throw new Error('LZ4 image preparation is unavailable in this addon; requires preparationWorkspaceVersion 1 and preparationLz4Version');
    }
    if (!native.assets || typeof native.assets.processImage !== 'function' ||
        (!offline && typeof native.assets.installPrepared !== 'function')) {
      throw new Error('image preparation is unavailable in this addon');
    }

    const automaticRecipes = options.automaticRecipes || await automaticImageRecipes({ native, gameRoot, logger });
    const frames = new Map(automaticRecipes.sideview);
    report('discover');
    const inventorySources = session.inventory.filter(source => safeSource(source) || decryptedSource(source));
    const sourceSet = new Set(inventorySources);
    const resolveGameFile = native.runtime?.gameFiles?.resolve;
    const sources = typeof resolveGameFile === 'function'
      ? inventorySources.filter(source => {
          const logical = decryptedSource(source);
          if (!logical || !sourceSet.has(logical)) return true;
          const resolved = resolveGameFile(source);
          return !resolved || resolved === source;
        })
      : inventorySources;
    const settings = await encryptionSettings(native, gameRoot, session.files);
    session.mediaInputs = { automaticRecipes, imageSettingsHash: settings.hash || null,
      imageEncryptionHash: settings.imageHash, tileSize: settings.tileSize,
      audioEncryptionHash: sources.some(source => hasPathPrefix(source, 'audio/')) ? settings.audioHash : null };
    result.total = sources.length;
    workTotal = sources.filter(source => !isAudioViewSource(source)).length;
    if (settings.error) throw settings.error;
    report('discover');
    if (cancelled()) return result;
    if (!sources.length) {
      report('install');
      if (cancelled()) return result;
      if (!offline) {
        await native.assets.installPrepared([]);
        await native.assets.installImageStorage?.([]);
        if (native.assets.installDecrypted) await native.assets.installDecrypted([]);
        if (audioViewSupport) native.media.installAudioViews([]);
      }
      return result;
    }
    await fsp.mkdir(path.join(cacheRoot, 'entries'), { recursive: true });
    report('validate');
    const files = session.files;
    result.validation = files.stats;
    async function refreshIdentity(source, expectedHash, previous) {
      const current = native.assets.sourceIdentity?.(source);
      if (current === undefined || current === previous) return current;
      const file = sourceFile(native, gameRoot, source);
      if (await files.hash(file) !== expectedHash || native.assets.sourceIdentity(source) !== current)
        throw new Error('source changed while validating '+source);
      return current;
    }
    const prior = !options.verifyHashes && !options.forceRebuild && session.reuse?.needsImages &&
      (settings.hash || null) === session.reuse.mediaInputs.imageSettingsHash &&
      JSON.stringify(automaticRecipes) === JSON.stringify(session.reuse.mediaInputs.automaticRecipes) && session.reuse.images;
    const reusable = new Map(prior ? prior.entries.map(entry => [entry.source, entry]) : []);
    for (const alias of prior?.decryptedEntries || []) reusable.delete(alias.logicalSource);
    const failuresBySource = new Map((prior?.ordinaryFailures || []).map(failure => [failure.source, failure]));
    const audioBySource = prior && audioViewSupport && native.media.installAudioViewCatalog
      ? new Map(prior.audioViewEntries.map(entry => [entry.source, entry])) : null;
    let reuseAudio = !!audioBySource;
    const storageBySource = new Map(prior ? prior.storageEntries.map(entry => [entry.source, entry]) : []);
    const retained = [];
    result.retained = 0;
    function trackWorkspace(manifest) {
      if (manifest.workspaceConstrained)
        result.workspaceLimit = Math.min(result.workspaceLimit ?? maxWorkspaceBytes, manifest.workspaceBytes || 0);
    }
    async function retainImage(source, entry) {
      if (!entry.sourceIdentity || sourceSet.has(decryptedSource(source))) return false;
      if (session.reuse.relocated) {
        try { await session.reuse.rebind(entry, entry.backingHash); }
        catch { return false; }
      } else if (native.assets.sourceIdentity?.(source) !== entry.sourceIdentity) return false;
      if (!session.retainCatalogEntry(entry.directory)) return false;
      session.activeInputs.add(sourceFile(native, gameRoot, source));
      session.outcome('image:' + source, 'reused-local');
      if (prior.workspaceLimit != null)
        result.workspaceLimit = Math.min(result.workspaceLimit ?? maxWorkspaceBytes, prior.workspaceLimit);
      retained.push(entry);
      ++result.retained;
      const storage = storageBySource.get(source);
      if (storage) result.storageEntries.push({ ...storage, sourceIdentity: entry.sourceIdentity });
      ++result.hits;
      return true;
    }
    const recipeMap = new Map(recipes.map(recipe => [recipe.source.toLowerCase(), recipe]));
    const imageContext = { options, policy, automaticRecipes, frames, indexedImages, recipeMap };

    async function inspectSource(source, logicalSource, file, audio, repair) {
      const encrypted = source !== logicalSource;
      const extension = path.extname(logicalSource).toLowerCase();
      if (encrypted && (!settings.key || !(audio ? settings.audio : settings.images) ||
          (!offline && typeof native.assets.installDecrypted !== 'function'))) throw new Error('cached decryption is unavailable');
      if (encrypted && fs.existsSync(path.join(gameRoot, logicalSource))) throw new Error('plaintext source path already exists');
      const sourceIdentity = native.assets.sourceIdentity?.(source);
      const checkedSource = await files.inspect(file, 'source', {
        minimumHeaderBytes: encrypted && extension === '.png' ? 40 : 0,
        deferSourceCheck: !audio && !repair && (!encrypted || native.assets.encryptedImagePreparation === true)
      });
      const sourceHash = checkedSource.hash;
      result.sourceBytes += checkedSource.size;
      return { source, logicalSource, sourceHash, sourceIdentity, encrypted, extension, file, checkedSource, settings,
        encryptionHash: audio ? settings.audioHash : settings.imageHash };
    }

    function confirmSource({ source, sourceIdentity }) {
      if (sourceIdentity !== undefined && native.assets.sourceIdentity(source) !== sourceIdentity)
        throw new Error('source changed during cache lookup');
    }

    async function registerMedia(job, { directory, manifest }, built, sourceIdentity) {
      const { source, sourceHash, logicalSource, encrypted, encryptionHash, indexed } = job;
      trackWorkspace(manifest);
      let cacheBytes = 0, storageEntry, decision, decryptedEntry, imageEntry;
      const entrySource = manifest.decrypted || !encrypted ? logicalSource : source;
      if (validStorageDecision(indexed?.storage))
        storageEntry = { source: entrySource, sourceIdentity,
          backingHash: manifest.decrypted ? manifest.outputs[manifest.decrypted] : sourceHash, storage: indexed.storage };
      if (offline) decision = { source, sourceHash, logicalSource, key: manifest.key, directory,
        settings: job.portableSettings || {}, recipe: job.recipe || null,
        ...(job.resolvedSettings && { resolvedSettings: { ...job.resolvedSettings,
          ...(manifest.workspaceConstrained && { workspaceBytes: manifest.workspaceBytes }) } }),
        encryptionSettingsSha256: encrypted ? encryptionHash : null,
        ...(manifest.selection ? { selection: manifest.selection } : {}),
        ...(manifest.comparisons ? { comparisons: manifest.comparisons } : {}),
        descriptor: manifest.descriptor, workspaceConstrained: manifest.workspaceConstrained === true,
        outputs: Object.fromEntries(Object.entries(manifest.outputs)
          .filter(([name]) => name !== manifest.decrypted)) };
      if (manifest.decrypted) {
        decryptedEntry = { source, logicalSource, file: path.join(directory, manifest.decrypted),
          sourceIdentity, sourceHash, settingsIdentity: settings.sourceIdentity,
          settingsHash: settings.hash, fileHash: manifest.outputs[manifest.decrypted] };
        cacheBytes += await files.size(path.join(directory, manifest.decrypted));
      }
      let installDescriptor = manifest.descriptor;
      if (installDescriptor && indexed?.descriptor) {
        installDescriptor = { ...installDescriptor, pages: installDescriptor.pages.map(page => {
          const known = indexed.descriptor.pages.find(p => p.path === page.path && p.width === page.width && p.height === page.height);
          const output = indexed.outputs?.find(o => path.basename(o.path) === page.path);
          return known?.storage && output?.hash === manifest.outputs[page.path]
            ? { ...page, storage: known.storage } : page;
        }) };
      }
      if (installDescriptor) {
        for (const page of descriptorOutputs(installDescriptor)) cacheBytes += await files.size(path.join(directory, page.path));
        imageEntry = { source: entrySource, directory, descriptor: installDescriptor, sourceHash, sourceIdentity,
          backingHash: manifest.decrypted ? manifest.outputs[manifest.decrypted] : sourceHash,
          pageHashes: installDescriptor.pages.map(page => manifest.outputs[page.path]),
          ...(installDescriptor.textureArtifact ? { textureHash: manifest.outputs[installDescriptor.textureArtifact] } : {}),
          ...(manifest.decrypted ? { decryptedFile: path.join(directory, manifest.decrypted) } : {}) };
      }
      result.cacheBytes += cacheBytes;
      if (storageEntry) result.storageEntries.push(storageEntry);
      if (decision) result.decisions.push(decision);
      if (decryptedEntry) result.decryptedEntries.push(decryptedEntry);
      if (imageEntry) result.entries.push(imageEntry);
      else if ((indexed?.selection || manifest.selection)?.kind === 'ordinary') ++result.ordinarySelected;
      else if (!manifest.decrypted) result.fallback++;
      if (built) ++result.generated;
      else {
        ++result.hits;
        if (!manifest.descriptor && !manifest.decrypted) ++result.negativeHits;
      }
      session.outcome('image:' + source, built ? manifest.outcome : manifest.descriptor ? 'reused-local' : 'ordinary-choice');
    }

    async function prepareSource(source, repair = false) {
      if (cancelled()) return;
      report('validate', source);
      const failure = failuresBySource.get(source);
      if (!repair && failure) {
        for (const dependency of failure.dependencies) session.activeInputs.add(dependency.file);
        result.ordinaryFailures.push(failure);
        session.outcome('image:' + source, 'ordinary-failure', failure.reason);
        ++result.failedFiles;
        ++result.fallback;
        ++result.completed;
        if (!isAudioViewSource(source)) ++workCompleted;
        return;
      }
      const entry = reusable.get(source);
      if (!repair && entry && await retainImage(source, entry)) {
        ++result.completed;
        ++workCompleted;
        return;
      }
      const audio = hasPathPrefix(source, 'audio/');
      let input, sourcePhase = 'validate';
      try {
        const logicalSource = decryptedSource(source) || source;
        if (audio && audioViewSupport) {
          const view = audioBySource?.get(source);
          if (view && view.logicalSource === logicalSource && settings.audio && view.key === settings.key?.toString('hex')) {
            result.audioViewEntries.push(view);
          } else {
            reuseAudio = false;
            await registerAudioView(result, settings, source, logicalSource, sourceFile(native, gameRoot, source));
          }
          ++result.completed;
          report('audio-view', source);
          return;
        }
        const file = sourceFile(native, gameRoot, source);
        input = await inspectSource(source, logicalSource, file, audio, repair);
        let job = audio ? audioRecipe(input, offline && !materializeAudio) : await resolveImage(input, imageContext, repair);
        if (job?.decision) {
          confirmSource(input);
          result.decisions.push(job.decision);
          session.outcome('image:' + source, 'ordinary-choice');
          ++result.completed;
          ++workCompleted;
          report('audio-index', source);
          return;
        }
        let cached = job && await lookupMedia(session, job, workspaceBytes, repair);
        // Only an installed image can defer verification to its native reader.
        // Never generate a new artifact or record a refusal under an unchecked key.
        const nativeCheck = cached?.manifest && (input.encrypted
          ? job.directEncryptedImage && !cached.manifest.decrypted && cached.manifest.descriptor
          : cached.manifest.descriptor || validStorageDecision(job.indexed?.storage));
        if (input.checkedSource.deferred && !nativeCheck) {
          const checkedSource = await files.inspect(file, 'source');
          if (!job || checkedSource.hash !== input.sourceHash) {
            input = { ...input, checkedSource, sourceHash: checkedSource.hash };
            job = await resolveImage(input, imageContext, repair);
            cached = await lookupMedia(session, job, workspaceBytes, repair);
          }
        }
        confirmSource(input);
        if (cached.manifest) {
          await registerMedia(job, cached, false, input.sourceIdentity);
        } else {
          const { missReason, previousLayout, fallbackEntry } = cached;
          result.cacheMissReasons[missReason] = (result.cacheMissReasons[missReason] || 0) + 1;
          sourcePhase = 'prepare';
          report('prepare', source);
          if (cancelled()) return;
          let built;
          try {
            built = await session.produce('entries', job.key, stage => audio
              ? processAudio(job, stage, files, options.verifyHashes)
              : processImage(job, stage, { options, policy, result, cancelled, files, previousLayout }));
            if (!built) { result.cancelled = true; return; }
          } catch (error) {
            if (!fallbackEntry) throw error;
            logger.warn(`[pmjs] workspace improvement failed for ${source}; reusing prior prepared output: ${error.message}`);
          }
          const current = await refreshIdentity(source, input.sourceHash, input.sourceIdentity);
          await registerMedia(job, built || fallbackEntry, !!built, current);
          if (built && fallbackEntry) session.discard(fallbackEntry.directory);
        }
      } catch (error) {
        if (audio && audioViewSupport) result.retryAudio.push(source);
        if (error.code === 'PMJS_IMAGE_DECODE' && input?.sourceHash) {
          const { file, sourceHash, encrypted } = input;
          const checked = await files.inspect(file, 'source');
          if (checked.hash === sourceHash) {
            const dependencies = [{ source, file, identity: files.receipts[file].identity, hash: sourceHash }];
            if (encrypted) {
              const file = sourceFile(native, gameRoot, 'data/System.json');
              if (await files.hash(file, 'settings') !== settings.hash) throw new Error('encryption settings changed during preparation');
              dependencies.push({ source: 'data/System.json', file, identity: files.receipts[file].identity, hash: settings.hash });
            }
            result.ordinaryFailures.push({ source, reason: error.message, dependencies });
          }
        }
        session.outcome('image:' + source, 'ordinary-failure', error.message);
        result.fallback += 1;
        result.failedFiles += 1;
        logger.warn(`[pmjs] asset preparation fallback ${source}: ${error.message}`);
      }
      if (repair) return;
      result.completed += 1;
      workCompleted += 1;
      report(sourcePhase, source);
    }
    for (const source of sources) {
      if (cancelled()) break;
      await prepareSource(source);
    }
    if (!cancelled()) {
      report('install');
      if (cancelled()) return result;
      if (settings.hash)
        settings.sourceIdentity = await refreshIdentity('data/System.json', settings.hash, settings.sourceIdentity);
      if (result.decryptedEntries.length) {
        for (const entry of result.decryptedEntries) {
          entry.sourceIdentity = await refreshIdentity(entry.source, entry.sourceHash, entry.sourceIdentity);
          entry.settingsIdentity = settings.sourceIdentity;
        }
      }
      if (offline) {
        result.prepared = result.installed = result.entries.length;
        result.decrypted = result.decryptedEntries.length;
        return result;
      }
      activationStarted = true;
      if (audioViewSupport) await installAudioViews(options, result, settings, reuseAudio);
      result.prepared = result.entries.length + retained.length;
      await installResources({
        assets: native.assets, kind: 'images', entries: result.entries, retained, result, shouldCancel: cancelled,
        async beforeInstall(batch) {
          const rejected = [];
          if (native.assets.installDecrypted) {
            const derived = installationReport(await native.assets.installDecrypted(result.decryptedEntries, true, true), 'decrypted images');
            rejected.push(...derived.rejected);
            result.decrypted = result.decryptedEntries.filter(entry => native.assets.hasDecrypted(entry.logicalSource)).length;
            for (let i = batch.length - 1; i >= 0; --i) {
              const entry = batch[i];
              if (!entry.decryptedFile) continue;
              if (!native.assets.hasDecrypted(entry.source) || native.assets.sourcePath(entry.source) !== entry.decryptedFile) {
                batch.splice(i, 1);
                continue;
              }
              entry.sourceIdentity = native.assets.sourceIdentity(entry.source);
              delete entry.decryptedFile;
            }
          }
          return rejected;
        },
        async onRejected(rejected, final) {
          const repairs = new Map();
          for (const item of rejected) {
            const id = item.id || item.source;
            const alias = result.decryptedEntries.find(entry => entry.logicalSource === id || entry.source === id);
            const source = alias?.source || id;
            if (!source || repairs.has(source)) continue;
            repairs.set(source, alias?.logicalSource || source);
            for (const name of session.store.consumers(source)) {
              if (!name.startsWith('entries/')) continue;
              const record = session.readManifest(path.join(session.root, name));
              if (record?.source === source) session.discard(path.join(session.root, name));
            }
            if (final) session.outcome('image:' + source, 'ordinary-failure', item.reason);
          }
          if (final) return;
          const aliases = new Set(repairs.values());
          result.decryptedEntries = result.decryptedEntries.filter(entry => !repairs.has(entry.source));
          result.storageEntries = result.storageEntries.filter(entry => !aliases.has(entry.source));
          for (const source of repairs.keys()) await prepareSource(source, true);
        }
      });
      if (native.assets.installImageStorage) {
        const decrypted = new Set(result.decryptedEntries.map(entry => entry.logicalSource));
        result.storageEntries = result.storageEntries.filter(entry => {
          if (!decrypted.has(entry.source)) return true;
          if (!native.assets.hasDecrypted(entry.source)) return false;
          entry.sourceIdentity = native.assets.sourceIdentity(entry.source);
          return true;
        });
        result.storageEntries = await installStorage(native.assets, result.storageEntries);
      }
      const failures = result.prepared - result.installed + result.decryptedEntries.length - result.decrypted;
      result.fallback += failures;
      result.installFailures += Math.max(failures, result.activation.rejected.length);
      if (result.installed < result.prepared)
        logger.warn(`[pmjs] prepared image index installed ${result.installed}/${result.prepared}; remaining images use ordinary loading`);
      report('cleanup');
    }
  } catch (error) {
    terminalPhase = 'error';
    result.error = error.message;
    result.fallback += result.total - result.completed;
    logger.warn(`[pmjs] asset preparation unavailable: ${error.message}`);
  } finally {
    result.durationMs = performance.now() - started;
    cancelled();
    if (result.cancelled && activationStarted) {
      await clearIndexes();
      result.installed = result.decrypted = result.audioViews = 0;
    }
    report(result.cancelled ? 'cancelled' : terminalPhase, '', true);
  }
  return result;
}

module.exports = { prepareAssetsPhase };
