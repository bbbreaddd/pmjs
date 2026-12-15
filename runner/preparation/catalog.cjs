'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { acquireLock, adoptInstalledLease } = require('./lifetime.cjs');
const { automaticImageRecipes } = require('./recipes/yed-sideview.cjs');
const { loadPackedCache } = require('./packed-cache.cjs');
const { inventory, createInvalidators, installationReport } = require('./state.cjs');
const { readCacheMetadata, writeCacheMetadata } = require('./metadata.cjs');
const { discoverAdapterProcessors, discoverBundledProcessors, loadProcessor, selectedOutputs } = require('./processors.cjs');
const { CACHE_VERSION, PROCESSOR_IDENTITY } = require('./asset-format.cjs');
const { COMPILER_VERSION } = require('./map-demand.cjs');
const { fileIdentity, fileIdentityMatches, isFuseFilesystem } = require('./files.cjs');

// Bump when catalog contents or preparation decisions change incompatibly.
const CATALOG_VERSION = 10;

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

const catalogName = options => options.preparationIdentity ? 'startup-catalog-' + options.preparationIdentity + '.json' : 'startup-catalog.json';
const rebuildMarker = 'runtime-settings/rebuild-assets';
const processorDiscovery = options => options.portDescriptors?.length ? [] :
  [...new Set([...discoverBundledProcessors(options.bundleRoot), ...discoverAdapterProcessors(options.adapters)])].sort();

function signature(options) {
  const { native } = options;
  return { imageFormat: CACHE_VERSION, mapCompiler: COMPILER_VERSION,
    imageProcessor: options.processorIdentity || native.assets.preparationVersion || PROCESSOR_IDENTITY,
    tileProcessor: native.assets.tilePreparationVersion,
    lz4: native.assets.preparationLz4Version, images: options.images, maps: options.maps,
    allowPalettes: options.allowPalettes ?? false, pageCodec: options.pageCodec, workspaceBytes: options.workspaceBytes, recipes: options.recipes,
    astc: options.astc, losslessPrefixes: options.losslessPrefixes, policyOverrides: options.policyOverrides,
    portableIndex: options.portableIndexIdentity ?? (options.portableIndex ? hash(JSON.stringify(options.portableIndex)) : null),
    imageStorageVersion: native.assets.imageStorageVersion, width: options.width, height: options.height,
    sourceRoots: options.preparationIdentity ? [options.preparationIdentity, ...(options.sourceRoots || []).filter(root => !/^[a-f0-9]{64}$/.test(path.basename(root)))] : options.sourceRoots, bundleRoot: options.bundleRoot, virtualFiles: options.virtualFiles,
    portDescriptors: options.portDescriptors, adapters: options.adapters };
}

async function hashFile(file) {
  const checksum = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) checksum.update(chunk);
  return checksum.digest('hex');
}

function dependencySource(options, source) {
  const aliases = options.preparationAliases || {};
  return Object.keys(aliases).find(name => aliases[name] === source) || source;
}
async function dependencyHash(options, source, file) {
  if (source.toLowerCase() !== 'js/plugins.js') return hashFile(file);
  const bytes = await fsp.readFile(file);
  let text = Buffer.from(options.native.runtime?.gameFiles?.decode?.(source, bytes) || bytes).toString('utf8');
  for (const [name, alias] of Object.entries(options.preparationAliases || {}))
    text = text.replaceAll(path.posix.basename(name, '.js'), alias);
  return hash(text);
}
async function mapDependencies(options, session) {
  const started = performance.now();
  const dependencies = [...(session.mapDependencies || []),
    ...(session.completeMapDependencies ? [] : Object.values(session.data.indices.maps?.mapInputs || {}).flatMap(input => input.dependencies || []))];
  const unique = new Map();
  for (const dependency of dependencies) {
    const source = dependency.logical || dependency.source;
    if (!source) continue;
    const stable = options.preparationAliases?.[source] || source;
    const prior = unique.get(stable);
    if (prior && (prior.source !== source || prior.hash !== dependency.hash || prior.file !== dependency.file ||
        prior.sourceIdentity !== dependency.sourceIdentity))
      throw new Error('inconsistent map dependency: ' + stable);
    if (!prior) unique.set(stable, { ...dependency, source });
  }
  const result = [];
  for (const [stable, dependency] of unique) {
    const { assets } = options.native;
    const file = assets.sourcePath(dependency.source);
    const identity = fileIdentity(await fsp.stat(file, { bigint: true }));
    const digest = dependency.source.toLowerCase() === 'js/plugins.js'
      ? await dependencyHash(options, dependency.source, file) : dependency.hash;
    if (file !== dependency.file || assets.sourcePath(dependency.source) !== file ||
        (dependency.sourceIdentity && assets.sourceIdentity(dependency.source) !== dependency.sourceIdentity) ||
        (dependency.identity && dependency.identity !== identity) ||
        fileIdentity(await fsp.stat(file, { bigint: true })) !== identity)
      throw new Error('map dependency changed before catalog publication: ' + dependency.source);
    result.push({ source: stable, file, identity, hash: digest });
  }
  session.timings.catalogMapDependencies = {
    calls: 1, records: dependencies.length, inspected: unique.size, durationMs: performance.now() - started
  };
  return result;
}
function nativeInodeDrift(previous, current, filesystemTypes) {
  const pattern = /^(.*):(\d+):\d+:((?:\d+:){4}\d+)$/s;
  const before = pattern.exec(previous), after = pattern.exec(current);
  return before && after && before[1] === after[1] && before[2] === after[2] && before[3] === after[3] &&
    isFuseFilesystem(BigInt(after[2]), after[1], filesystemTypes);
}

async function rebindSource(assets, entry, expectedHash, verified, filesystemTypes) {
  const current = assets.sourceIdentity?.(entry.source);
  if (current === undefined || current === entry.sourceIdentity) return;
  if (!/^[a-f0-9]{64}$/.test(expectedHash || '')) throw new Error('missing source rebind checksum');
  // Keep the old identity so native readers verify the bytes when the source is first used.
  if (current && nativeInodeDrift(entry.sourceIdentity, current, filesystemTypes)) return;
  const file = assets.sourcePath(entry.source);
  if (!file) throw new Error('missing source rebind file: ' + entry.source);
  const key = file + '\0' + current;
  let actualHash = verified.get(key);
  if (actualHash === undefined) {
    actualHash = await hashFile(file);
    if (assets.sourceIdentity(entry.source) !== current || assets.sourcePath(entry.source) !== file)
      throw new Error('catalog source changed: ' + entry.source);
    verified.set(key, actualHash);
  }
  if (actualHash !== expectedHash) throw new Error('catalog source changed: ' + entry.source);
  entry.sourceIdentity = current;
}

async function discoveryDirectories(options, session) {
  const roots = [options.gameRoot, ...(options.sourceRoots || []).filter(root => !/^[a-f0-9]{64}$/.test(path.basename(root)))];
  const directories = new Set();
  for (const root of roots) {
    for (const name of ['img', 'audio', 'data', 'maps']) directories.add(path.join(root, name));
    for (const source of session.inventory) {
      if (!/^(img|audio|data|maps)\//i.test(source)) continue;
      let directory = path.dirname(source);
      while (directory !== '.') {
        directories.add(path.join(root, directory));
        directory = path.dirname(directory);
      }
    }
  }
  const result = [];
  for (const directory of directories) {
    const stat = await fsp.stat(directory, { bigint: true }).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    result.push({ directory, identity: stat ? fileIdentity(stat) : null });
  }
  return result;
}

async function saveCatalog(options, session, result) {
  const logger = options.logger || console;
  const info = message => (logger.info || logger.log)?.call(logger, message);
  const skip = reason => { (logger.warn || console.warn).call(logger, '[pmjs] startup catalog save skipped: ' + reason); return false; };
  const images = result.images || {}, maps = result.maps || {};
  const imageFailures = images.ordinaryFailures || [];
  const mapFailures = maps.ordinaryFailures || [];
  const ordinaryFailures = [
    ...imageFailures.map(item => ({ ...item, id: 'image:' + item.source })),
    ...mapFailures.map(item => ({ ...item, id: 'map:' + item.source }))
  ];
  const recordedFailures = new Set(ordinaryFailures.map(item => item.id));
  if (options.verifyHashes && !options.forceRebuild) return skip('verifyHashes without forceRebuild');
  if (result.cancelled) return skip('preparation cancelled');
  if (session.persistenceWarning) return skip('persistence warning: ' + session.persistenceWarning);
  if (images.error) return skip('images error: ' + images.error);
  if (maps.error) return skip('maps error: ' + maps.error);
  if ((images.failedFiles || 0) !== imageFailures.length) return skip('unrecorded image failure');
  if (images.installFailures) return skip('image install failures: ' + images.installFailures);
  const unrecordedFailure = [...session.outcomes.values()].find(item => item.outcome === 'ordinary-failure' && !recordedFailures.has(item.id));
  if (unrecordedFailure) return skip('unrecorded ordinary failure: ' + unrecordedFailure.id);
  const entries = images.entries || [], derived = images.decryptedEntries || [], tiles = maps.entries || [];
  if (entries.some(entry => !Array.isArray(entry.pageIdentities))) return skip('missing image page identities');
  if (derived.some(entry => !entry.fileIdentity)) return skip('missing derived file identity');
  if (tiles.some(entry => !Array.isArray(entry.pageIdentities) || !Array.isArray(entry.snapshotIdentities))) return skip('missing tile identities');
  const keys = new Set(Object.keys(session.data.results).map(value => value.split('/').at(-1)));
  for (const record of Object.values(session.data.results))
    for (const input of record?.descriptor?.sources || [])
      if (input.snapshot) keys.add(path.basename(input.snapshot, '.png'));
  for (const key of [...(session.data.indices.maps?.snapshots || []), ...(session.data.indices.maps?.keys || [])]) keys.add(key);
  const discoveredProcessors = processorDiscovery(options);
  const processorFiles = [...new Set([...discoveredProcessors, ...(session.processorFiles || [])])].sort();
  const processorHashes = Object.fromEntries(processorFiles.map(file => [file, hash(fs.readFileSync(file))]));
  for (const file of session.processorFiles || [])
    if (session.files.receipts[file]?.hash !== processorHashes[file]) return skip('processor file hash mismatch: ' + file);
  const artifactHashes = result.portArtifactHashes;
  if ([...result.portArtifacts.keys()].some(id => !/^[a-f0-9]{64}$/.test(artifactHashes[id] || ''))) return skip('missing port artifact hash');
  const data = { signature: signature(options), sourceRoots: options.sourceRoots || [], packedImages: !!session.packedFiles?.size, entries, derived, tiles, mapIndex: maps.index || {},
    storage: images.storageEntries || [], audio: images.audioViewEntries || [], ordinaryFailures,
    portArtifacts: [...result.portArtifacts], artifactHashes,
    portDependencies: [...(session.portDependencies?.values() || [])], portDiscoveries: session.portDiscoveries || [],
    automaticRecipes: session.automaticRecipes || null, imageSettingsHash: session.imageSettingsHash || null,
    mapDependencies: await mapDependencies(options, session), directories: await discoveryDirectories(options, session), discoveredProcessors, processorHashes, keys: [...keys] };
  const serialized = JSON.stringify(data);
  const filename = path.join(session.root, catalogName(options));
  const temporary = filename + '.stage-' + crypto.randomBytes(6).toString('hex');
  try {
    const handle = await fsp.open(temporary, 'wx');
    try { await writeCacheMetadata(handle, catalogHeader(hash(serialized)), serialized, '}'); }
    finally { await handle.close(); }
    await fsp.rename(temporary, filename);
    info('[pmjs] startup catalog saved');
    return true;
  } finally { await fsp.rm(temporary, { force: true }); }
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
    const invalidations = await fsp.readdir(path.join(root, 'invalidations')).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
    if (invalidations.some(name => /^[a-f0-9]{64}\.json$/.test(name))) throw new Error('pending asset invalidation');
    const started = performance.now(), timings = {};
    let phaseStarted = started;
    const finishPhase = name => {
      const now = performance.now();
      timings[name] = Number((now - phaseStarted).toFixed(1));
      phaseStarted = now;
    };
    const filename = path.join(root, catalogName(options));
    const contents = await readCacheMetadata(filename);
    readingCatalog = false;
    const data = readCatalogData(contents);
    finishPhase('readAndChecksum');
    const expected = signature(options);
    if (!data.signature || typeof data.signature !== 'object') throw new Error('missing catalog signature');
    const changed = [...new Set([...Object.keys(data.signature), ...Object.keys(expected)])]
      .filter(key => JSON.stringify(data.signature[key]) !== JSON.stringify(expected[key]));
    if (changed.length) {
      const safeFields = new Set([
        'imageFormat', 'mapCompiler', 'imageProcessor', 'tileProcessor', 'lz4',
        'images', 'maps', 'allowPalettes', 'pageCodec', 'workspaceBytes',
        'width', 'height', 'imageStorageVersion', 'sourceRoots', 'bundleRoot'
      ]);
      const formatBound = value => {
        const text = JSON.stringify(value);
        if (text === undefined) return 'undefined';
        return text.length > 80 ? text.slice(0, 77) + '...' : text;
      };
      const details = [];
      for (const key of changed) {
        if (!safeFields.has(key)) continue;
        const prev = data.signature[key];
        const next = expected[key];
        if (key === 'sourceRoots' && Array.isArray(prev) && Array.isArray(next)) {
          const prevSet = new Set(prev);
          const nextSet = new Set(next);
          const removed = prev.filter(item => !nextSet.has(item)).slice(0, 3);
          const added = next.filter(item => !prevSet.has(item)).slice(0, 3);
          details.push(`sourceRoots(removed=${JSON.stringify(removed)},added=${JSON.stringify(added)})`);
        } else {
          details.push(`${key}:${formatBound(prev)}->${formatBound(next)}`);
        }
      }
      const suffix = details.length ? ` (${details.join('; ')})` : '';
      throw new Error('catalog signature changed: ' + changed.join(', ') + suffix);
    }
    if (typeof data.packedImages !== 'boolean') throw new Error('invalid packed image catalog state');
    if (!['entries', 'derived', 'tiles', 'storage', 'audio', 'ordinaryFailures', 'portArtifacts', 'keys', 'portDependencies', 'portDiscoveries', 'mapDependencies', 'directories'].every(key => Array.isArray(data[key])) ||
        !data.mapIndex || typeof data.mapIndex !== 'object' || !data.artifactHashes ||
        !Array.isArray(data.discoveredProcessors) || !data.processorHashes ||
        JSON.stringify(data.discoveredProcessors) !== JSON.stringify(processorDiscovery(options))) throw new Error('catalog metadata or processor discovery changed');
    const filesystemTypes = new Map();
    for (const dependency of data.directories) {
      const stat = await fsp.stat(dependency.directory, { bigint: true }).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (stat ? !fileIdentityMatches(dependency.identity, stat, dependency.directory, filesystemTypes) : dependency.identity !== null)
        throw new Error('asset discovery directory changed: ' + dependency.directory);
    }
    if (options.images !== false) {
      const settingsFile = native.assets.sourcePath?.('data/System.json') || path.join(gameRoot, 'data/System.json');
      const settingsHash = await hashFile(settingsFile).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (settingsHash !== data.imageSettingsHash) throw new Error('image encryption settings changed');
      const automaticRecipes = options.automaticRecipes || await automaticImageRecipes({ native, gameRoot, logger });
      if (JSON.stringify(automaticRecipes) !== JSON.stringify(data.automaticRecipes)) throw new Error('automatic image recipes changed');
    }
    if (options.images === false) native.assets.installPackedFiles?.([]);
    const packed = options.images === false ? new Map() : await loadPackedCache(root, native, logger);
    if (packed === null || packed.damagedPacks?.length || data.packedImages !== (packed.size > 0)) throw new Error('packed image catalog changed');
    const releaseLease = await adoptInstalledLease(native.assets, root, data.keys);
    const relocated = JSON.stringify(data.sourceRoots) !== JSON.stringify(options.sourceRoots || []);
    const verifiedSources = new Map();
    const rebind = (entry, hash) => rebindSource(native.assets, entry, hash, verifiedSources, filesystemTypes);
    for (const entry of relocated ? data.derived : []) {
      await rebind(entry, entry.sourceHash);
      const settings = { source: 'data/System.json', sourceIdentity: entry.settingsIdentity };
      await rebind(settings, entry.settingsHash);
      entry.settingsIdentity = settings.sourceIdentity;
    }
    const derived = installationReport(await native.assets.installDerivedCatalog(data.derived, false, true), 'derived catalog');
    if (derived.rejected.length || derived.accepted.length !== data.derived.length) throw new Error('derived catalog rejected');
    finishPhase('discoveryAndDerived');
    let needsPort = false;
    try {
      for (const [file, expected] of Object.entries(data.processorHashes))
        if (hash(await fsp.readFile(file)) !== expected) throw new Error('processor file changed: ' + file);
      for (const dependency of data.portDependencies) {
        if (!dependency || typeof dependency.source !== 'string' || !/^[a-f0-9]{64}$/.test(dependency.hash || ''))
          throw new Error('invalid port source dependency');
        const file = native.assets.sourcePath?.(dependency.source) || path.join(gameRoot, dependency.source);
        const stat = await fsp.stat(file, { bigint: true });
        if (file !== dependency.file || !fileIdentityMatches(dependency.identity, stat, file, filesystemTypes)) {
          const current = fileIdentity(stat);
          if (await hashFile(file) !== dependency.hash || fileIdentity(await fsp.stat(file, { bigint: true })) !== current)
            throw new Error('port source changed: ' + dependency.source);
        }
      }
      if (data.portDiscoveries.length) {
        const files = await inventory(gameRoot, native, cacheRoot, options.sourceRoots);
        for (const discovery of data.portDiscoveries) {
          if (!Object.hasOwn(data.processorHashes, discovery.processor)) throw new Error('invalid port discovery processor');
          delete require.cache[discovery.processor];
          const processor = loadProcessor(discovery.processor);
          const inputs = [];
          const outputs = selectedOutputs(processor, files,
            source => native.assets.sourcePath?.(source) || path.join(gameRoot, source),
            (source, file, bytes) => inputs.push({ source, hash: hash(bytes) }));
          if (JSON.stringify(outputs.map(({ id, source }) => ({ id, source }))) !== JSON.stringify(discovery.outputs) ||
              JSON.stringify(inputs) !== JSON.stringify(discovery.inputs))
            throw new Error('port source discovery changed');
        }
      }
    } catch (error) {
      needsPort = true;
      info('[pmjs] port catalog requires preparation: ' + error.message);
    }
    let needsMaps = false;
    for (const dependency of data.mapDependencies) {
      try {
        const source = dependencySource(options, dependency.source);
        const file = native.assets.sourcePath(source);
        const stat = await fsp.stat(file, { bigint: true });
        if (source.toLowerCase() === 'js/plugins.js' || file !== dependency.file ||
            !fileIdentityMatches(dependency.identity, stat, file, filesystemTypes)) {
          const current = fileIdentity(stat);
          if (await dependencyHash(options, source, file) !== dependency.hash ||
              fileIdentity(await fsp.stat(file, { bigint: true })) !== current || native.assets.sourcePath(source) !== file) needsMaps = true;
          else Object.assign(dependency, { file, identity: current });
        }
      } catch { needsMaps = true; }
    }
    if ((needsMaps || needsPort) && !options.allowPartial) return null;
    if (data.portArtifacts.some(([id]) => !/^[a-f0-9]{64}$/.test(data.artifactHashes[id] || ''))) throw new Error('missing artifact checksum');
    for (const failure of data.ordinaryFailures) {
      if (!failure || typeof failure.source !== 'string' || typeof failure.reason !== 'string' ||
          !Array.isArray(failure.dependencies) || !failure.dependencies.length)
        throw new Error('invalid ordinary source failure');
      for (const dependency of failure.dependencies) {
        if (!dependency || !['source', 'file', 'identity', 'hash'].every(key => typeof dependency[key] === 'string') ||
            !/^[a-f0-9]{64}$/.test(dependency.hash)) throw new Error('invalid ordinary failure dependency');
        const resolve = () => native.assets.sourcePath
          ? native.assets.sourcePath(dependency.source) : path.join(gameRoot, dependency.source);
        const file = resolve();
        const changed = () => new Error('previously unprocessable source changed: ' + failure.source +
          ' (dependency: ' + dependency.source + ')');
        if (!file) throw changed();
        const stat = await fsp.stat(file, { bigint: true });
        if (file !== dependency.file || !fileIdentityMatches(dependency.identity, stat, file, filesystemTypes)) {
          const current = fileIdentity(stat);
          if (await hashFile(file) !== dependency.hash || fileIdentity(await fsp.stat(file, { bigint: true })) !== current ||
              resolve() !== file) throw changed();
          dependency.file = file;
          dependency.identity = current;
        }
      }
    }
    finishPhase('dependencies');
    for (const entry of relocated ? [...data.entries, ...data.storage] : []) await rebind(entry, entry.backingHash);
    finishPhase('imageRebind');
    const images = installationReport(await native.assets.installPreparedCatalog(data.entries, false, true), 'image catalog');
    if (images.rejected.length || images.accepted.length !== data.entries.length) throw new Error('image catalog rejected');
    finishPhase('preparedImageInstall');
    if (images.timings) timings.preparedImageNative = images.timings;
    if (native.assets.installImageStorage) {
      const storage = installationReport(await native.assets.installImageStorage(data.storage, true), 'image storage');
      if (storage.rejected.length || storage.accepted.length !== data.storage.length) throw new Error('storage catalog rejected');
    }
    finishPhase('imageStorageInstall');
    const installAudioCatalog = native.media?.installAudioViewCatalog || native.media?.installAudioViews;
    if (installAudioCatalog) {
      const audio = installationReport(installAudioCatalog.call(native.media, data.audio, true), 'audio views');
      if (audio.rejected.length || audio.accepted.length !== data.audio.length) throw new Error('audio catalog rejected');
      if (audio.timings) timings.audioViewNative = audio.timings;
    }
    finishPhase('audioViewInstall');
    if (options.maps && !needsMaps) {
      const bindings = new Map();
      for (const entry of relocated ? data.tiles : []) for (const source of entry.descriptor.sources) {
        const expectedHash = source.backingHash || source.sourceHash;
        const key = JSON.stringify([source.source, source.sourceIdentity, expectedHash]);
        const binding = bindings.get(key);
        if (binding) binding.sources.push(source);
        else bindings.set(key, { expectedHash, sources: [source] });
      }
      for (const { expectedHash, sources } of bindings.values()) {
        await rebind(sources[0], expectedHash);
        for (const source of sources.slice(1)) source.sourceIdentity = sources[0].sourceIdentity;
      }
      finishPhase('tileRebind');
      const tiles = installationReport(await native.assets.installTileSetCatalog(data.tiles, false, true), 'tile catalog');
      if (tiles.rejected.length || tiles.accepted.length !== data.tiles.length) throw new Error('tile catalog rejected');
      native.assets.preparedMapIndex = data.mapIndex;
      finishPhase('tileInstall');
    }
    info('[pmjs] startup catalog timing duration_ms=' + (performance.now() - started).toFixed(1) +
      ' phases=' + JSON.stringify(timings));
    const lease = releaseLease;
    const imageFailures = data.ordinaryFailures.filter(item => !item.id || item.id.startsWith('image:'));
    return { needsPreparation: needsMaps || needsPort, needsMaps, needsPort,
      portDependencies: data.portDependencies, portDiscoveries: data.portDiscoveries, processorFiles: Object.keys(data.processorHashes),
      automaticRecipes: data.automaticRecipes, imageSettingsHash: data.imageSettingsHash,
      mapDependencies: data.mapDependencies.map(dependency => ({ ...dependency, logical: dependencySource(options, dependency.source) })),
      images: { entries: data.entries, decryptedEntries: data.derived, storageEntries: data.storage, audioViewEntries: data.audio,
      installed: data.entries.length, failedFiles: imageFailures.length, fallback: imageFailures.length,
      ordinaryFailures: imageFailures, catalogHit: true }, maps: { entries: data.tiles, index: data.mapIndex,
      ordinaryFailures: data.ordinaryFailures.filter(item => item.id?.startsWith('map:')) },
      portArtifacts: needsPort ? new Map() : new Map(data.portArtifacts), portArtifactHashes: needsPort ? {} : data.artifactHashes, releaseCacheLease: lease,
      ...createInvalidators(root, native, logger) };
  } catch (error) {
    if (readingCatalog && error.code === 'ENOENT') info('[pmjs] startup catalog missing; preparing assets');
    else warn('[pmjs] startup catalog unavailable; preparing assets: ' + error.message);
    return null;
  } finally { releaseLock?.(); }
}

module.exports = { loadCatalog, saveCatalog, rebuildMarker };
