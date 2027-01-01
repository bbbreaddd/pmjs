'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { discoveryDirectories } = require('./discovery.cjs');
const { encryptionSettings } = require('./encryption.cjs');
const { automaticImageRecipes } = require('./recipes/yed-sideview.cjs');
const { CACHE_VERSION, imagePolicy, workspaceFits } = require('./asset-format.cjs');
const { COMPILER_VERSION, mapSettings } = require('./map-demand.cjs');
const { stable } = require('./metadata.cjs');
const { deferMapInput, sourceChecks, dependencySource } = require('./dependencies.cjs');
const { validateProcessors } = require('./processors.cjs');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function signature(options) {
  const images = options.images !== false, maps = Boolean(options.maps);
  return { images, maps,
    ...(images && { ...imagePolicy(options), imageFormat: CACHE_VERSION, imageStorageVersion: options.native.assets.imageStorageVersion }),
    ...(maps && { ...mapSettings(options), mapCompiler: COMPILER_VERSION, mapDecisions: 1 }),
    portableIndex: options.portableIndexIdentity ?? (options.portableIndex ? hash(JSON.stringify(options.portableIndex)) : null),
    sourceRoots: options.preparationIdentity ? [options.preparationIdentity, ...(options.sourceRoots || []).filter(root => !/^[a-f0-9]{64}$/.test(path.basename(root)))] : options.sourceRoots, bundleRoot: options.bundleRoot, virtualFiles: options.virtualFiles,
    portDescriptors: options.portDescriptors, adapters: options.adapters };
}

function compareSettings(options, data) {
  const expected = signature(options);
  if (!data.signature || typeof data.signature !== 'object') throw new Error('missing catalog signature');
  const unordered = new Set(['imageProcessor', 'tileProcessor', 'astc', 'policyOverrides', 'recipes']);
  const serialize = (key, value) => JSON.stringify(unordered.has(key) ? stable(value) : value);
  const changed = [...new Set([...Object.keys(data.signature), ...Object.keys(expected)])]
    .filter(key => serialize(key, data.signature[key]) !== serialize(key, expected[key]));
  if (expected.images && !workspaceFits(data.workspaceLimit, options.workspaceBytes)) changed.push('workspaceBytes');
  if (changed.includes('bundleRoot') && !data.discoveredProcessors?.length && !data.portArtifacts?.length &&
      !Object.keys(data.processorHashes || {}).length && !expected.portDescriptors?.length) {
    changed.splice(changed.indexOf('bundleRoot'), 1);
  }
  const mapFields = ['width', 'height', 'tileProcessor', 'mapCompiler', 'mapDecisions'];
  const needsMaps = changed.length > 0 && options.allowPartial && expected.maps &&
    changed.every(field => mapFields.includes(field));
  if (changed.length && !needsMaps) {
    const visible = new Set(['width', 'height', 'images', 'maps', 'pageCodec', 'workspaceBytes', 'imageFormat', 'mapCompiler']);
    const details = changed.filter(key => visible.has(key)).map(key =>
      key + ':' + JSON.stringify(data.signature[key]) + '->' + JSON.stringify(expected[key]));
    throw new Error('catalog signature changed: ' + changed.join(', ') + (details.length ? ' (' + details.join(', ') + ')' : ''));
  }
  return { changed, needsMaps };
}

async function checkMedia(options, data, checks) {
  const { native, gameRoot, logger = console } = options;
  let refresh = false, needsMaps = false;
  const settingsFile = native.assets.sourcePath?.('data/System.json') || path.join(gameRoot, 'data/System.json');
  const settingsHash = await checks.rawHash(settingsFile).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (settingsHash !== data.imageSettingsHash) {
    const settings = await encryptionSettings(native, gameRoot);
    if (!data.imageEncryptionHash || settings.imageHash !== data.imageEncryptionHash || settings.hash !== settingsHash ||
        (data.audioEncryptionHash && settings.audioHash !== data.audioEncryptionHash))
      throw new Error('image encryption settings changed');
    for (const entry of data.derived) {
      entry.settingsIdentity = settings.sourceIdentity;
      entry.settingsHash = settingsHash;
    }
    for (const failure of data.ordinaryFailures) {
      if (!failure.id?.startsWith('image:')) continue;
      for (const input of failure.dependencies)
        if (input.source === 'data/System.json' && input.hash === data.imageSettingsHash) input.hash = settingsHash;
    }
    if (settings.tileSize === data.tileSize) {
      for (const input of data.mapDependencies)
        if (input.source === 'data/System.json' && input.file === settingsFile && input.hash === data.imageSettingsHash)
          input.hash = settingsHash;
    } else if (options.maps) needsMaps = true;
    data.tileSize = settings.tileSize;
    data.imageSettingsHash = settingsHash;
    refresh = true;
  }
  const automaticRecipes = options.automaticRecipes || await automaticImageRecipes({ native, gameRoot, logger });
  if (JSON.stringify(automaticRecipes) !== JSON.stringify(data.automaticRecipes)) throw new Error('automatic image recipes changed');
  return { refresh, needsMaps };
}

async function changedMaps(options, data, checks, pending) {
  const { native } = options;
  const { verifyDependency } = checks;
  const checkTileSize = options.images === false && data.mapDependencies.some(input => input.source === 'js/rmmz_core.js');
  const retries = options.maps ? data.retryMaps : [];
  if (!Array.isArray(retries) || retries.some(name => typeof name !== 'string' || !/^Map\d+\.json$/i.test(name)))
    throw new Error('invalid map retry list');
  const affectedMaps = new Set(retries);
  let changedDependencies = 0;

  // verifyDependency only offers files whose resolved path and identity still match,
  // even if another file moved to a different overlay.
  function postpone(dependency, source, stat) {
    return dependency.nativeTileCheck === true && typeof native.assets.installBinaryCatalog === 'function' ||
      deferMapInput(pending, data.mapIndex, dependency, source, stat);
  }
  for (const dependency of data.mapDependencies) {
    const source = dependencySource(options, dependency.source);
    try {
      if (await verifyDependency(dependency, () => native.assets.sourcePath(source), {
        plugin: source.toLowerCase() === 'js/plugins.js' ? source : null,
        force: checkTileSize && source === 'data/System.json',
        defer: pending ? stat => postpone(dependency, source, stat) : null
      })) continue;
    } catch { /* Missing or unreadable inputs must be reconsidered by the processor. */ }
    ++changedDependencies;
    if (!options.allowPartial || !dependency.owners?.length)
      return { needsMaps: true, changedDependencies, mapChanges: null };
    for (const name of dependency.owners) affectedMaps.add(name);
  }
  return { changedDependencies, needsMaps: affectedMaps.size > 0, mapChanges: affectedMaps.size ? affectedMaps : null };
}

async function checkFailures(options, data, { verifyDependency }) {
  const { native, gameRoot } = options;
  for (const failure of data.ordinaryFailures) {
    if (!failure || typeof failure.source !== 'string' || typeof failure.reason !== 'string' ||
        !Array.isArray(failure.dependencies) || !failure.dependencies.length)
      throw new Error('invalid ordinary source failure');
    for (const dependency of failure.dependencies) {
      if (!dependency || !['source', 'file', 'identity', 'hash'].every(key => typeof dependency[key] === 'string') ||
          !/^[a-f0-9]{64}$/.test(dependency.hash)) throw new Error('invalid ordinary failure dependency');
      const resolve = () => native.assets.sourcePath
        ? native.assets.sourcePath(dependency.source) : path.join(gameRoot, dependency.source);
      if (!await verifyDependency(dependency, resolve))
        throw new Error('previously unprocessable source changed: ' + failure.source +
          ' (dependency: ' + dependency.source + ')');
    }
  }
}

async function inspectSources(options, data, info) {
  const settings = compareSettings(options, data);
  const checks = sourceChecks(options, data.sourceRoots);
  const affected = new Set();
  const directories = await discoveryDirectories(options, data.directories, info, options.allowPartial ? affected : null);
  const media = options.images === false ? {} : await checkMedia(options, data, checks);
  const tilesChanged = affected.has('img/tilesets');
  const needsImages = options.images !== false && (tilesChanged || affected.has('img') || affected.has('audio') || !!data.retryAudio?.length);
  const rebuildMaps = options.maps && (settings.needsMaps || media.needsMaps || tilesChanged || affected.has('maps') || affected.has('data'));
  if (affected.size) info('[pmjs] asset discovery changed: ' + [...affected].join(', '));
  const refresh = directories !== data.directories || media.refresh;
  data.directories = directories;
  const relocated = JSON.stringify(data.sourceRoots) !== JSON.stringify(options.sourceRoots || []);
  return { needsImages, rebuildMaps, relocated, settings, checks, affected, directories, refresh };
}

async function planPreparation(options, data, sources, info) {
  const { needsImages, rebuildMaps, relocated, checks, affected, directories, refresh, settings } = sources;
  let needsPort = false;
  try {
    await validateProcessors(options, data, checks);
  } catch (error) {
    needsPort = true;
    info('[pmjs] port catalog requires preparation: ' + error.message);
  }
  const { needsMaps, changedDependencies, mapChanges } = rebuildMaps
    ? { needsMaps: true, changedDependencies: 0, mapChanges: null }
    : await changedMaps(options, data, checks, options.pendingMapChecks);
  if ((needsMaps || needsPort) && !options.allowPartial) return null;
  await checkFailures(options, data, checks);
  return { needsImages, needsMaps, needsPort, needsPreparation: needsImages || needsMaps || needsPort,
    mapChanges, changedDependencies, changed: settings.changed, affected, directories,
    refresh: refresh || checks.changed, relocated, rebind: checks.rebind, dependencyHashes: checks.dependencyHashes };
}

function preparationTasks(options, session, mapCount) {
  const { reuse } = session;
  return {
    images: options.images !== false && (!reuse || reuse.needsImages),
    maps: options.maps && (!reuse || reuse.needsMaps) && (mapCount > 0 || session.store.hasMaps()),
    port: (!reuse || reuse.needsPort) && Boolean(options.portDescriptors?.length || options.adapters?.length || options.bundleRoot)
  };
}

module.exports = { signature, inspectSources, planPreparation, preparationTasks };
