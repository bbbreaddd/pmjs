'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { acquireLock, adoptInstalledLease } = require('./lifetime.cjs');
const { discoveryDirectories } = require('./discovery.cjs');
const { createInvalidators, applyPendingInvalidations } = require('./invalidations.cjs');
const { signature, inspectSources, planPreparation } = require('./plan.cjs');
const { mountDerived, installCatalog } = require('./installation.cjs');
const { processorInputs } = require('./processors.cjs');
const { dependencySource, mapDependencies } = require('./dependencies.cjs');
const { readBoundedFile } = require('./files.cjs');
const { encodeCatalog, decodeCatalog, materialize, lazyEntries } = require('./binary-catalog.cjs');
const { catalogStem, maximumDecodedStateBytes, readCacheMetadata, writeCacheMetadata } = require('./metadata.cjs');

// Bump when catalog contents or preparation decisions change incompatibly.
const CATALOG_VERSION = 12;

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const catalogHeader = checksum => `{"version":${CATALOG_VERSION},"checksum":"${checksum}","data":`;

function readCatalogData(contents) {
  const header = /^\{"version":(\d+),"checksum":"([a-f0-9]{64})","data":/.exec(contents);
  if (header && Number(header[1]) === CATALOG_VERSION && contents.endsWith('}')) {
    const serialized = contents.slice(header[0].length, -1);
    if (hash(serialized) === header[2]) return JSON.parse(serialized);
  }
  const record = JSON.parse(contents);
  if (record.version !== CATALOG_VERSION) throw new Error('catalog format version changed');
  if (record.checksum !== hash(JSON.stringify(record.data))) throw new Error('catalog checksum mismatch');
  return record.data;
}

const supportsBinary = options => typeof options.native?.assets?.installBinaryCatalog === 'function';
const rebuildMarker = 'runtime-settings/rebuild-assets';

async function saveCatalog(options, session, result) {
  const logger = options.logger || console;
  const info = message => (logger.info || logger.log)?.call(logger, message);
  const skip = reason => { (logger.warn || console.warn).call(logger, '[pmjs] startup catalog save skipped: ' + reason); return false; };
  const images = result.images || {}, maps = result.maps || {};
  const imageFailures = images.ordinaryFailures || [];
  const ordinaryFailures = imageFailures.map(item => ({ ...item, id: 'image:' + item.source }));
  const retryMaps = maps.retryMaps || [];
  const retryAudio = images.retryAudio || [];
  const recordedFailures = new Set([...ordinaryFailures.map(item => item.id), ...retryAudio.map(name => 'image:' + name), ...retryMaps.map(name => 'map:' + name)]);
  if (options.verifyHashes && !options.forceRebuild) return skip('verifyHashes without forceRebuild');
  if (result.cancelled) return skip('preparation cancelled');
  if (session.discoveryError) return skip('asset discovery failed: ' + session.discoveryError.message);
  if (session.persistenceWarning) return skip('persistence warning: ' + session.persistenceWarning);
  if (images.error) return skip('images error: ' + images.error);
  if (maps.error) return skip('maps error: ' + maps.error);
  if ((images.failedFiles || 0) !== imageFailures.length + retryAudio.length) return skip('unrecorded image failure');
  if (images.installFailures) return skip('image install failures: ' + images.installFailures);
  const unrecordedFailure = [...session.outcomes.values()].find(item => item.outcome === 'ordinary-failure' && !recordedFailures.has(item.id));
  if (unrecordedFailure) return skip('unrecorded ordinary failure: ' + unrecordedFailure.id);
  const entries = images.entries || [], derived = images.decryptedEntries || [], tiles = maps.entries || [];
  if (entries.some(entry => !Array.isArray(entry.pageIdentities))) return skip('missing image page identities');
  if (derived.some(entry => !entry.fileIdentity)) return skip('missing derived file identity');
  if (tiles.some(entry => !Array.isArray(entry.pageIdentities) || !Array.isArray(entry.snapshotIdentities))) return skip('missing tile identities');
  const keys = session.retained || new Set();
  const artifactHashes = result.portArtifactHashes;
  if ([...result.portArtifacts.keys()].some(id => !/^[a-f0-9]{64}$/.test(artifactHashes[id] || ''))) return skip('missing port artifact hash');
  const data = { root: session.root, signature: signature(options), sourceRoots: options.sourceRoots || [], packedImages: !!session.packedFiles?.size, entries, derived, tiles, mapIndex: maps.index || {}, mapNames: session.mapNames,
    workspaceLimit: images.workspaceLimit, storage: images.storageEntries || [], audio: images.audioViewEntries || [], ordinaryFailures, retryMaps, retryAudio,
    portArtifacts: [...result.portArtifacts], artifactHashes,
    ...processorInputs(options, session),
    ...(session.mediaInputs || session.reuse?.mediaInputs || { automaticRecipes: null, imageSettingsHash: null }),
    mapDependencies: await mapDependencies(options, session, maps),
    directories: await discoveryDirectories(options, session.directories),
    keys: [...keys] };
  await writeCatalog(path.join(session.root, catalogStem(options.preparationIdentity)), data, options);
  info('[pmjs] startup catalog saved');
  return true;
}

async function writeCatalog(stem, data, options, sections) {
  let parts;
  if (sections || supportsBinary(options)) {
    try { parts = encodeCatalog(data, CATALOG_VERSION, sections); }
    catch (error) {
      if (sections) materialize(data, sections);
      (options.logger || console).warn('[pmjs] using JSON startup catalog: ' + error.message);
    }
  }
  const filename = stem + (parts ? '.bin' : '.json');
  const temporary = filename + '.stage-' + crypto.randomBytes(6).toString('hex');
  try {
    const handle = await fsp.open(temporary, 'wx');
    try {
      if (parts) {
        for (const part of parts) await handle.writeFile(part);
      } else {
        const serialized = JSON.stringify(data);
        await writeCacheMetadata(handle, catalogHeader(hash(serialized)), serialized, '}');
      }
    } finally { await handle.close(); }
    // Always prefer binary when both generations exist. Keep the previous
    // JSON catalog usable until its replacement is published.
    if (!parts) await fsp.rm(stem + '.bin', { force: true });
    await fsp.rename(temporary, filename);
    if (parts) await fsp.rm(stem + '.json', { force: true });
  } finally { await fsp.rm(temporary, { force: true }); }
}

async function readCatalog(stem, options) {
  if (supportsBinary(options)) {
    try {
      const bytes = await readBoundedFile(stem + '.bin', maximumDecodedStateBytes, 'binary startup catalog');
      return decodeCatalog(bytes, CATALOG_VERSION);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { data: readCatalogData(await readCacheMetadata(stem + '.json')) };
}

async function markRetryMaps(root, name, sources) {
  const file = path.join(root, name);
  const { data, sections } = name.endsWith('.bin')
    ? decodeCatalog(await readBoundedFile(file, maximumDecodedStateBytes, 'binary startup catalog'), CATALOG_VERSION)
    : { data: readCatalogData(await readCacheMetadata(file)) };
  const retries = new Set(data.retryMaps);
  let matched = false;
  for (const [id, entry] of Object.entries(data.mapIndex)) {
    if (!sources.has(entry.identity)) continue;
    retries.add('Map' + id.padStart(3, '0') + '.json');
    matched = true;
  }
  if (!matched) return false;
  if (retries.size !== data.retryMaps.length) {
    data.retryMaps = [...retries];
    await writeCatalog(file.slice(0, -path.extname(file).length), data, {}, sections);
  }
  return true;
}

async function loadCatalog(options) {
  const { native, logger = console, shouldCancel = () => false } = options;
  const info = message => (logger.info || logger.log)?.call(logger, message);
  const warn = message => (logger.warn || console.warn).call(logger, message);
  if (options.verifyHashes || options.verifyRegions || typeof native.assets.installPreparedCatalog !== 'function' ||
      typeof native.assets.installDerivedCatalog !== 'function' ||
      (options.maps && typeof native.assets.installTileSetCatalog !== 'function')) {
    const reason = options.verifyHashes ? 'verifyHashes' : options.verifyRegions ? 'verifyRegions' : 'missing native catalog installer';
    info('[pmjs] startup catalog bypassed; preparing assets: ' + reason);
    return null;
  }
  let releaseLock;
  let readingCatalog = true;
  try {
    const gameRoot = await fsp.realpath(options.gameRoot);
    const cacheRoot = await fsp.realpath(options.cacheRoot);
    const root = path.join(cacheRoot, 'preparation-v1', hash(JSON.stringify(gameRoot)).slice(0, 16));
    releaseLock = await acquireLock(root, shouldCancel, () => {}, native.assets);
    if (!releaseLock) {
      warn('[pmjs] startup catalog unavailable; preparing assets: cannot acquire preparation lock');
      return null;
    }
    await applyPendingInvalidations({ root, native, logger });
    const started = performance.now(), timings = {};
    let phaseStarted = started;
    const finishPhase = name => {
      const now = performance.now();
      timings[name] = Number((now - phaseStarted).toFixed(1));
      phaseStarted = now;
    };
    const stem = path.join(root, catalogStem(options.preparationIdentity));
    let { data, sections } = await readCatalog(stem, options);
    const binary = !!sections;
    readingCatalog = false;
    finishPhase('readAndChecksum');
    if (typeof data.packedImages !== 'boolean') throw new Error('invalid packed image catalog state');
    if ((!binary && (!Array.isArray(data.entries) || !Array.isArray(data.tiles))) ||
        !['derived', 'storage', 'audio', 'ordinaryFailures', 'portArtifacts', 'keys', 'portDependencies', 'portDiscoveries', 'mapDependencies', 'directories'].every(key => Array.isArray(data[key])) ||
        !data.mapIndex || typeof data.mapIndex !== 'object' || !data.artifactHashes ||
        !Array.isArray(data.discoveredProcessors) || !data.processorHashes) throw new Error('invalid catalog metadata');
    // Older catalogs used absolute output paths without recording their root.
    const outside = file => !path.resolve(file).startsWith(root + path.sep);
    if (data.root ? data.root !== root :
        data.entries.some(entry => outside(entry.directory)) || data.tiles.some(entry => outside(entry.directory)) ||
        data.derived.some(entry => outside(entry.file)) || data.portArtifacts.some(([, file]) => outside(file)))
      throw new Error('preparation cache moved');
    if (data.portArtifacts.some(([id]) => !/^[a-f0-9]{64}$/.test(data.artifactHashes[id] || ''))) throw new Error('missing artifact checksum');
    const sources = await inspectSources(options, data, info);
    const releaseLease = await adoptInstalledLease(native.assets, root, data.keys);
    const packedFiles = await mountDerived(native, data, root, options, sources);
    finishPhase('discoveryAndDerived');
    const plan = await planPreparation(options, data, sources, info);
    finishPhase('dependencies');
    if (!plan) return null;
    const { refresh, relocated, needsPreparation, needsImages, needsMaps, needsPort, mapChanges,
      dependencyHashes, changedDependencies, changed, affected, directories } = plan;
    if (sections && needsPreparation) {
      materialize(data, sections);
      sections = undefined;
      finishPhase('decodeForUpdate');
    }
    const previousStorage = data.storage;
    const installedImages = await installCatalog(options, data, sections, plan, timings, finishPhase);
    if ((refresh || previousStorage !== data.storage || (relocated && !binary) || (!binary && supportsBinary(options))) && !needsPreparation) {
      if (sections && relocated) {
        materialize(data, sections);
        sections = undefined;
      }
      data.sourceRoots = options.sourceRoots || [];
      data.root = root;
      try { await writeCatalog(stem, data, options, sections); }
      catch (error) { warn('[pmjs] cannot refresh startup catalog: ' + error.message); }
      finishPhase('refresh');
    }
    info('[pmjs] startup catalog timing duration_ms=' + (performance.now() - started).toFixed(1) +
      ' dependency_hashed_files=' + dependencyHashes.files + ' dependency_hashed_bytes=' + dependencyHashes.bytes +
      ' phases=' + JSON.stringify(timings));
    const diagnostics = { format: binary ? 'binary' : 'json', status: needsPreparation ? 'partial' : 'hit', changedDependencies,
      changedSettings: changed, changedDirectories: [...affected],
      maps: needsMaps ? mapChanges?.size ?? 'all' : 0, images: !!needsImages, port: !!needsPort };
    info('[pmjs] startup catalog ' + JSON.stringify(diagnostics));
    const imageFailures = data.ordinaryFailures.filter(item => !item.id || item.id.startsWith('image:'));
    const result = { ...(needsPreparation && { relocated, rebind: plan.rebind, packedFiles, inventory: sources.checks.inventory, mapNames: data.mapNames }), needsPreparation, needsImages, needsMaps, needsPort, directories, diagnostics, mapChanges, keys: data.keys,
      processorInputs: { portDependencies: data.portDependencies, portDiscoveries: data.portDiscoveries,
        processorHashes: data.processorHashes },
      mediaInputs: { automaticRecipes: data.automaticRecipes, imageSettingsHash: data.imageSettingsHash,
        tileSize: data.tileSize, imageEncryptionHash: data.imageEncryptionHash, audioEncryptionHash: data.audioEncryptionHash },
      mapDependencies: data.mapDependencies.map(dependency => ({ ...dependency, logical: dependencySource(options, dependency.source) })),
      images: { workspaceLimit: data.workspaceLimit, entries: data.entries, decryptedEntries: data.derived, storageEntries: data.storage, audioViewEntries: data.audio,
      installed: installedImages, failedFiles: imageFailures.length, fallback: imageFailures.length,
      ordinaryFailures: imageFailures, catalogHit: true }, maps: { catalogHit: !needsMaps, entries: data.tiles, index: data.mapIndex,
      retryMaps: data.retryMaps || [] },
      portArtifacts: needsPort ? new Map() : new Map(data.portArtifacts), portArtifactHashes: needsPort ? {} : data.artifactHashes, releaseCacheLease: releaseLease,
      ...createInvalidators(root, native, logger, options.preparationIdentity, [gameRoot, ...(options.sourceRoots || [])]) };
    if (sections) {
      lazyEntries(result.images, 'entries', sections);
      lazyEntries(result.maps, 'tiles', sections);
    }
    return result;
  } catch (error) {
    if (readingCatalog && error.code === 'ENOENT') info('[pmjs] startup catalog missing; preparing assets');
    else warn('[pmjs] startup catalog unavailable; preparing assets: ' + error.message);
    return null;
  } finally { releaseLock?.(); }
}

module.exports = { loadCatalog, saveCatalog, markRetryMaps, rebuildMarker };
