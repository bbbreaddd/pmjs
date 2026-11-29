'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { parsePluginManifest } = require('./plugin-manifest.cjs');
const { performance } = require('node:perf_hooks');
const { resolveFileOverride } = require('./file-overrides.cjs');
const { installationReport } = require('./preparation-state.cjs');
const { COMPILER_VERSION, mapContract, geometryEstimate, engineTilemap, compileRpgMap, compileTiledMap } = require('./map-demand.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const identity = object => hash(JSON.stringify(object));
const HASH = /^[a-f0-9]{64}$/;

async function ordinaryUpperBound(inputs, renderer, files) {
  if (renderer === 'mz') return inputs.length * 1024 * 1024 * 4;
  let bytes = 0;
  for (const input of inputs) {
    const { header } = await files.inspect(input.file, 'map-source');
    if (!header || header.length < 24 || header.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
        header.readUInt32BE(8) !== 13 || header.toString('ascii', 12, 16) !== 'IHDR') return Infinity;
    const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
    if (!width || !height || width > 8192 || height > 8192) return Infinity;
    // Decoded sources use at most four bytes per pixel; grayscale can use less.
    bytes += width * height * 4;
  }
  return bytes;
}

function validTileDescriptor(d) {
  const rect = r => Array.isArray(r) && r.length === 4 && r.every(Number.isSafeInteger) && r[0] >= 0 && r[1] >= 0 && r[2] > 0 && r[3] > 0;
  if (!d || d.version !== 1 || !Number.isInteger(d.halo) || d.halo < 1 || d.halo > 32 || !Array.isArray(d.pages) || !d.pages.length || d.pages.length > 4096 ||
      !Array.isArray(d.sources) || !d.sources.length || d.sources.length > 512) return false;
  for (const page of d.pages) if (!/^tiles-\d+\.png$/.test(page.path) ||
    !Number.isSafeInteger(page.width) || !Number.isSafeInteger(page.height) ||
    page.width < 1 || page.height < 1 || page.width > 2048 || page.height > 2048) return false;
  for (const source of d.sources) {
    if (!Number.isSafeInteger(source.width) || !Number.isSafeInteger(source.height) ||
        source.width < 1 || source.height < 1 || source.width > 8192 || source.height > 8192 ||
        source.width*source.height*4 > 128*1024*1024 ||
        !Array.isArray(source.regions) || source.regions.length > 65536) return false;
    for (const r of source.regions) {
      if (!rect(r.rect) || !rect(r.atlas) || !Number.isInteger(r.page) || !d.pages[r.page] ||
          r.rect[0]+r.rect[2] > source.width || r.rect[1]+r.rect[3] > source.height ||
          r.rect[2] !== r.atlas[2] || r.rect[3] !== r.atlas[3]) return false;
      const page = d.pages[r.page];
      if (r.atlas[0] < d.halo || r.atlas[1] < d.halo || r.atlas[0]+r.atlas[2]+d.halo > page.width ||
          r.atlas[1]+r.atlas[3]+d.halo > page.height) return false;
    }
  }
  return true;
}
async function validateEntry(directory, key, files, measureSync = (_, operation) => operation()) {
  async function validate(manifest, reused) {
    if (manifest.key !== key || manifest.compiler !== COMPILER_VERSION ||
        manifest.descriptorHash !== measureSync('descriptorHash', () => identity(manifest.descriptor)) ||
        (manifest.descriptor && !validTileDescriptor(manifest.descriptor)) ||
        !Array.isArray(manifest.outputs)) return false;
    if (manifest.outputs.length !== (manifest.descriptor ? manifest.descriptor.pages.length : 0)) return false;
    if (manifest.outputs.some(page => !page || !/^tiles-\d+\.png$/.test(page.path) || !HASH.test(page.hash))) return false;
    return files.validateOutputs(directory, manifest.outputs, page => page.hash, async (page, file, checked) => {
      if (reused && checked.reused) return true;
      let bytes = checked.header;
      if (!bytes) {
        const handle = await fsp.open(file, 'r');
        bytes = Buffer.alloc(24);
        try { if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return false; }
        finally { await handle.close(); }
      }
      const expected = manifest.descriptor.pages.find(p => p.path === page.path);
      return !!expected && bytes.length >= 24 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
        bytes.readUInt32BE(16) === expected.width && bytes.readUInt32BE(20) === expected.height;
    });
  }
  try {
    return await files.validatedManifest(directory, validate);
  } catch (_) { return null; }
}

function gameInputs(native, files, virtualFiles, verifyHashes = false) {
  const parsedInputs = new Map();
  if (!native.fs || typeof native.fs.readBytes !== 'function' || typeof native.fs.readDirectory !== 'function')
    throw new Error('game filesystem unavailable for map preparation');
  function resolve(logical) {
    const prepared = native.runtime?.gameFiles?.resolve?.(logical);
    if (prepared) return prepared;
    return resolveFileOverride(logical, virtualFiles.overrides || {}, source => native.fs.exists(source)) || logical;
  }
  function read(logical) {
    return readResolved(resolve(logical));
  }
  function readResolved(logical) {
    const file = native.assets.sourcePath(logical), sourceIdentity = native.assets.sourceIdentity(logical);
    const contents = native.fs.readBytes(logical);
    if (!file || contents === null) throw new Error('missing game input '+logical);
    const bytes = Buffer.from(contents);
    const capturedIdentity = native.assets.sourceIdentity(logical);
    if (capturedIdentity !== sourceIdentity && (native.assets.sourcePath(logical) !== file || hash(fs.readFileSync(file)) !== hash(bytes)))
      throw new Error('game input changed while reading '+logical);
    const checked = files.inspectSync(file, bytes, 'map-input');
    if (native.assets.sourceIdentity(logical) !== capturedIdentity) throw new Error('game input changed while recording '+logical);
    const decoded = native.runtime?.gameFiles?.decode?.(logical, bytes) ?? bytes;
    return { bytes: Buffer.from(decoded), dependency: { logical, file, sourceIdentity: capturedIdentity, hash: checked.hash } };
  }
  function readJson(logical) {
    logical = resolve(logical);
    const file = native.assets.sourcePath(logical), sourceIdentity = native.assets.sourceIdentity(logical);
    const cached = parsedInputs.get(file);
    if (!verifyHashes && sourceIdentity && cached && cached.dependency.sourceIdentity === sourceIdentity &&
        native.assets.sourcePath(logical) === file && native.assets.sourceIdentity(logical) === sourceIdentity)
      return { value: cached.value, dependency: { ...cached.dependency, logical } };
    const { bytes, dependency } = readResolved(logical), value = JSON.parse(bytes);
    if (!verifyHashes) {
      const pending = [value];
      while (pending.length) {
        const item = pending.pop();
        if (!item || typeof item !== 'object') continue;
        for (const child of Object.values(item)) if (child && typeof child === 'object') pending.push(child);
        Object.freeze(item);
      }
      parsedInputs.set(dependency.file, { value, dependency });
    }
    return { value, dependency: { ...dependency } };
  }
  async function dependency(logical) {
    logical = resolve(logical);
    const file = native.assets.sourcePath(logical);
    const sourceIdentity = native.assets.sourceIdentity(logical);
    if (!file || !sourceIdentity) throw new Error('missing game input ' + logical);
    const checked = await files.inspect(file, 'map-input');
    const capturedIdentity = native.assets.sourceIdentity(logical);
    if (native.assets.sourcePath(logical) !== file || capturedIdentity !== sourceIdentity)
      throw new Error('game input changed while hashing ' + logical);
    return { logical, file, sourceIdentity: capturedIdentity, hash: checked.hash };
  }
  return { read, readJson, dependency, resolve, dependencies: native.runtime?.gameFiles?.dependencies,
    exists: logical => native.fs.exists(resolve(logical)),
    directory: logical => native.fs.readDirectory(logical) || [] };
}
async function engineContract(game, mz) {
  const engine = game.read('js/'+(mz ? 'rmmz_core.js' : 'rpg_core.js'));
  const compilerDependencies = [engine.dependency];
  for (const logical of game.dependencies || []) compilerDependencies.push(await game.dependency(logical));
  const pluginDependencies = [];
  const manifest = game.exists('js/plugins.js') ? game.read('js/plugins.js') : null;
  if (manifest) {
    pluginDependencies.push(manifest.dependency);
    for (const plugin of parsePluginManifest(manifest.bytes.toString('utf8')).plugins)
      if (plugin.status) pluginDependencies.push(await game.dependency('js/plugins/'+plugin.name+'.js'));
  }
  return { Tilemap: engineTilemap(engine.bytes.toString('utf8'), mz), engineHash: engine.dependency.hash,
    compilerDependencies, pluginDependencies };
}
async function resolveTiled(game, map) {
  const dependencies = [];
  for (const tileset of map.tilesets || []) if (tileset.source) {
    const { value, dependency } = game.readJson('maps/'+path.posix.basename(tileset.source.replaceAll('\\', '/')));
    dependencies.push(dependency);
    Object.assign(tileset, value);
  }
  return { map, dependencies };
}
function isPortableNegativeReason(reason) {
  return reason === 'no visual tile demand' ||
    reason === 'no compact tile demand' ||
    reason === 'packed allocations and geometry are not smaller' ||
    reason === 'tile rectangle cannot be packed exactly';
}

function mapRefusalReasonKey(reason) {
  if (reason === 'no visual tile demand') return 'no-visual-tile-demand';
  if (reason === 'packed allocations and geometry are not smaller') return 'not-smaller';
  if (typeof reason !== 'string' || !reason) return 'declined';
  if (reason.startsWith('missing tile source ')) return 'missing-tile-source';
  if (/^[a-z0-9 -]{1,48}$/i.test(reason)) return reason.toLowerCase().replace(/\s+/g, '-');
  return 'unsupported-or-declined';
}

async function prepareMapsPhase({ gameRoot, cacheRoot, native, width = 816, height = 624,
  virtualFiles = {},
  shouldCancel = () => false, onProgress = () => {}, logger = console, verifyRegions = false, verifyHashes = false,
  preparationContext = 'live', portableIndex = null, portableAssetRoot = null, session }) {
  if (!session) throw new Error('map preparation phase requires a preparation session');
  cacheRoot = session.root;
  if (!['live', 'offline'].includes(preparationContext)) throw new Error('invalid preparation context');
  const offline = preparationContext === 'offline';
  const indexedMaps = new Map(), indexedNegativeMaps = new Map();
  for (const entry of portableIndex?.entries || []) {
    if (!indexedMaps.has(entry.identity)) indexedMaps.set(entry.identity, entry);
  }
  for (const entry of portableIndex?.negativeEntries || []) {
    if (entry && typeof entry.identity === 'string' && !indexedNegativeMaps.has(entry.identity))
      indexedNegativeMaps.set(entry.identity, entry);
  }
  const started = performance.now(), root = path.join(cacheRoot, 'maps');
  const result = { enabled: true, selected: 0, refused: 0, generated: 0, hits: 0, negativeHits: 0,
    installed: 0, compilationHits: 0, indexedCopies: 0, indexedReplays: 0, indexedNegative: 0, nativePacks: 0, earlyRefusals: 0, processingMs: 0,
    verifiedRegions: 0, identityRefreshes: 0, snapshotBytes: 0, additionalSnapshotBytes: 0, pageBytes: 0, durationMs: 0, cancelled: false, maps: [], index: {}, negativeDecisions: [], ordinaryFailures: [], refusalReasons: {} };
  const timings = result.timings = {};
  function recordTiming(name, started) {
    const time = timings[name] ||= { calls: 0, durationMs: 0 };
    ++time.calls;
    time.durationMs += performance.now() - started;
  }
  async function measure(name, operation) {
    const started = performance.now();
    try { return await operation(); }
    finally { recordTiming(name, started); }
  }
  function measureSync(name, operation) {
    const started = performance.now();
    try { return operation(); }
    finally { recordTiming(name, started); }
  }
  const inspectSource = logical => measureSync('sourceInspection', () => {
    if (native.assets.inspectPreparationSource) return native.assets.inspectPreparationSource(logical);
    const file = native.assets.sourcePath(logical);
    return file && { file, identity: native.assets.sourceIdentity(logical) };
  });
  const files = session.files;
  const digest = file => files.hash(file, 'map-input');
  const entries = [], keys = [], snapshots = new Map(), snapshotHashes = new Map(), sourceDependencies = new Map();
  const previousSnapshotReceipts = session.data.indices.maps?.encryptedSnapshots || {};
  const encryptedSnapshots = {};
  result.snapshotReceiptHits = result.snapshotDecryptions = 0;
  async function captureSnapshot(input) {
    let snapshot = snapshots.get(input.sourceHash);
    if (snapshot) {
      input.snapshotHash = snapshotHashes.get(input.sourceHash) || input.sourceHash;
      return snapshot;
    }
    // Existing decrypted cache files already provide leased, immutable bytes.
    if (!input.encrypted && path.resolve(input.file).startsWith(path.resolve(cacheRoot, 'entries')+path.sep)) {
      snapshot = input.file;
      snapshotHashes.set(input.sourceHash, input.sourceHash);
    } else if (input.encrypted) {
      const receiptKey = input.sourceHash + ':' + input.encryptionSettingsHash;
      const expected = previousSnapshotReceipts[receiptKey];
      if (!verifyHashes && HASH.test(expected || '')) {
        const candidate = path.join(root, 'sources', expected+'.png');
        if (await digest(candidate).catch(() => null) === expected) {
          snapshot = candidate;
          snapshotHashes.set(input.sourceHash, expected);
          ++result.snapshotReceiptHits;
        }
      }
      if (!snapshot) {
        const temporary = path.join(root, 'sources', '.stage-'+crypto.randomBytes(6).toString('hex')+'.png');
        await fsp.mkdir(path.dirname(temporary), { recursive: true });
        try {
          ++result.snapshotDecryptions;
          const size = await files.size(input.file);
          const { hash: decryptedHash } = await require('./asset-preparation.cjs').decryptFile(
            input.file, temporary, input.encryptionKey, '.png', files, size);
          if (await digest(input.file) !== input.sourceHash ||
              native.assets.sourceIdentity(input.resolvedSource) !== input.sourceIdentity)
            throw new Error('tile source changed while decrypting');
          snapshot = path.join(root, 'sources', decryptedHash+'.png');
          if (await digest(snapshot).catch(() => null) !== decryptedHash) {
            await files.publish(temporary, snapshot);
            if (await digest(snapshot) !== decryptedHash) throw new Error('decrypted snapshot changed during publication');
            result.additionalSnapshotBytes += await files.size(snapshot);
          }
          snapshotHashes.set(input.sourceHash, decryptedHash);
        } finally { await fsp.rm(temporary, { force: true }); }
      }
      encryptedSnapshots[receiptKey] = snapshotHashes.get(input.sourceHash);
    } else {
      snapshot = path.join(root, 'sources', input.sourceHash+'.png');
      if (await digest(snapshot).catch(() => null) !== input.sourceHash) {
        const temporary = snapshot+'.stage-'+crypto.randomBytes(6).toString('hex');
        try {
          await files.copyVerified(input.file, temporary, input.sourceHash, 'snapshot');
          await files.publish(temporary, snapshot);
          if (await digest(snapshot) !== input.sourceHash) throw new Error('snapshot changed during publication');
        } finally { await fsp.rm(temporary, { force: true }); }
        result.additionalSnapshotBytes += await files.size(snapshot);
      }
      snapshotHashes.set(input.sourceHash, input.sourceHash);
    }
    snapshots.set(input.sourceHash, snapshot);
    result.snapshotBytes += await files.size(snapshot);
    input.snapshotHash = snapshotHashes.get(input.sourceHash);
    return snapshot;
  }
  function report(phase, source, completed, total) {
    onProgress({ phase: 'map-'+phase, source, completed, total, remaining: total-completed,
      generated: result.generated, hits: result.hits, fallback: result.refused, sourceBytes: result.snapshotBytes,
      elapsedMs: performance.now()-started });
  }
  try {
    report('discover', '', 0, 0);
    if (!native.assets || typeof native.assets.processTiles !== 'function' ||
        (!offline && typeof native.assets.installTileSets !== 'function'))
      throw new Error('tile preparation unavailable in this addon');

    const data = [...new Set(session.inventory.map(file => native.runtime?.gameFiles?.canonical?.(file) || file)
      .filter(file => /^data\/Map\d+\.json$/i.test(file)).map(file => file.slice(5)))].sort();
    result.total = data.length;
    if (!data.length) {
      if (!offline) { native.assets.installTileSets([]); native.assets.preparedMapIndex = {}; }
      session.setIndex('maps', null);
      result.entries = [];
      result.validation = files.stats;
      return result;
    }
    report('discover', '', 0, 0);
    const game = gameInputs(native, files, virtualFiles, verifyHashes), mz = game.exists('js/rmmz_core.js');
    const systemInput = game.read('data/System.json'), sheetsInput = game.read('data/Tilesets.json');
    const system = JSON.parse(systemInput.bytes), sheets = JSON.parse(sheetsInput.bytes);
    const encryptionKey = system.hasEncryptedImages && typeof system.encryptionKey === 'string' &&
      /^[a-f0-9]{32}$/i.test(system.encryptionKey) ? Buffer.from(system.encryptionKey, 'hex') : null;
    const encryptionSettingsHash = encryptionKey && identity([systemInput.dependency.hash, encryptionKey.toString('hex')]);
    const contract = await engineContract(game, mz);
    const compilerDependencies = [...contract.compilerDependencies, systemInput.dependency, sheetsInput.dependency];
    const compilerHashes = compilerDependencies.map(input => input.hash);
    const sharedDependencies = [...compilerDependencies, ...contract.pluginDependencies];
    session.mapDependencies = [...sharedDependencies];
    const checkedDependencies = new Map();
    async function validateDependencies(dependencies) {
      return measure('dependencyValidation', async () => {
        for (const dependency of dependencies) {
          if (dependency.logical && game.resolve(dependency.logical) !== dependency.logical)
            throw new Error('map dependency binding changed during preparation: '+dependency.logical);
          const checked = checkedDependencies.get(dependency.file);
          if (!verifyHashes && checked && checked.hash === dependency.hash &&
              checked.logical === dependency.logical && checked.sourceIdentity === dependency.sourceIdentity &&
              (!dependency.logical || measureSync('sourceIdentity', () => native.assets.sourceIdentity(dependency.logical)) === checked.sourceIdentity))
            continue;
          const captured = dependency.logical && inspectSource(dependency.logical);
          if (dependency.logical && captured?.file !== dependency.file || await digest(dependency.file) !== dependency.hash)
            throw new Error('map dependency changed during preparation: '+(dependency.logical || dependency.file));
          if (dependency.logical) {
            const current = native.assets.inspectPreparationSource ? inspectSource(dependency.logical) :
              { file: dependency.file, identity: native.assets.sourceIdentity(dependency.logical) };
            if (!current?.identity || captured.identity !== current.identity || current.file !== dependency.file)
              throw new Error('map dependency changed while validating: '+dependency.logical);
            // Link-count changes alter stat identity without changing captured content.
            if (current.identity !== dependency.sourceIdentity) { dependency.sourceIdentity=current.identity; ++result.identityRefreshes; }
          }
          checkedDependencies.set(dependency.file, { ...dependency });
        }
      });
    }
    await fsp.mkdir(path.join(root, 'entries'), { recursive: true });
    await fsp.mkdir(path.join(root, 'sources'), { recursive: true });
    report('validate', '', 0, data.length);
    result.validation = files.stats;
    let imported = null;
    if (portableIndex?.compiler === COMPILER_VERSION &&
        portableIndex.compilations && typeof portableIndex.compilations === 'object' &&
        portableIndex.mapInputs && typeof portableIndex.mapInputs === 'object') {
      const rebound = {};
      const reboundDependencies = new Map();
      for (const [name, entry] of Object.entries(portableIndex.mapInputs)) {
        if (!/^Map\d+\.json$/i.test(name) || !Array.isArray(entry?.dependencies)) continue;
        const dependencies = [];
        for (const dependency of entry.dependencies) {
          if (typeof dependency.logical !== 'string' || dependency.logical.includes('..') ||
              dependency.logical.startsWith('/') || !HASH.test(dependency.hash)) break;
          const cacheKey = dependency.logical + '\0' + dependency.hash;
          let resolved = reboundDependencies.get(cacheKey);
          if (resolved === undefined) {
            if (game.resolve(dependency.logical) !== dependency.logical) {
              reboundDependencies.set(cacheKey, null);
              break;
            }
            const file = native.assets.sourcePath(dependency.logical);
            if (!file || await digest(file).catch(() => null) !== dependency.hash) {
              reboundDependencies.set(cacheKey, null);
              break;
            }
            resolved = { logical: dependency.logical, file,
              sourceIdentity: native.assets.sourceIdentity(dependency.logical), hash: dependency.hash };
            reboundDependencies.set(cacheKey, resolved);
          } else if (resolved === null) {
            break;
          }
          dependencies.push({ ...resolved });
        }
        if (dependencies.length === entry.dependencies.length)
          rebound[name] = { ...entry, dependencies };
      }
      imported = { compiler: COMPILER_VERSION, compilations: portableIndex.compilations,
        compilationsHash: identity(portableIndex.compilations), mapInputs: rebound,
        mapInputsHash: identity(rebound) };
    }
    if (session.data.indices.maps?.compiler !== COMPILER_VERSION) session.setIndex('maps', null);
    const previousIndex = session.data.indices.maps || imported;
    const recompileMapInputs = new Set(previousIndex?.recompileMapInputs || []);
    const previousCompilationsValid = !!previousIndex?.compilations &&
      previousIndex.compilationsHash === identity(previousIndex.compilations);
    const previousInputsValid = !!previousIndex?.mapInputs &&
      previousIndex.mapInputsHash === identity(previousIndex.mapInputs);
    const previousCompilations = previousCompilationsValid ? previousIndex.compilations : {};
    const previousInputs = previousInputsValid ? previousIndex.mapInputs : {};
    const compilations = {}, mapInputs = {};
    const validatedDependencies = new Map();
    async function unchangedDependencies(cached) {
      if (!Array.isArray(cached.dependencies) || !cached.dependencies.length) return null;
      const dependencies = [];
      for (const input of cached.dependencies) {
        if (typeof input.logical !== 'string' || !HASH.test(input.hash)) return null;
        const cacheKey = input.logical + '\0' + input.hash + '\0' + (input.file || '');
        let validated = !verifyHashes ? validatedDependencies.get(cacheKey) : undefined;
        if (validated === undefined) {
          if (game.resolve(input.logical) !== input.logical) {
            if (!verifyHashes) validatedDependencies.set(cacheKey, null);
            return null;
          }
          const captured = inspectSource(input.logical);
          const { file, identity: sourceIdentity } = captured || {};
          const valid = file && file === input.file && await digest(file) === input.hash;
          const checked = valid && inspectSource(input.logical);
          if (!checked || checked.identity !== sourceIdentity || checked.file !== file) {
            if (!verifyHashes) validatedDependencies.set(cacheKey, null);
            return null;
          }
          validated = { logical: input.logical, file, sourceIdentity, hash: input.hash };
          if (!verifyHashes) validatedDependencies.set(cacheKey, validated);
        } else if (validated === null) {
          return null;
        }
        dependencies.push({ ...validated });
      }
      return dependencies;
    }
    const orderedData = Array.isArray(portableIndex?.preparationOrder) && portableIndex.preparationOrder.length
      ? (() => {
          const rank = new Map();
          portableIndex.preparationOrder.forEach((id, i) => {
            if (Number.isSafeInteger(id) && !rank.has(id)) rank.set(id, i);
          });
          return data.map((filename, originalIndex) => ({
            filename,
            originalIndex,
            rank: rank.get(Number(filename.match(/\d+/)[0])) ?? (portableIndex.preparationOrder.length + originalIndex)
          })).sort((a, b) => a.rank - b.rank || a.originalIndex - b.originalIndex).map(item => item.filename);
        })()
      : data;
    const installationDependencies = new Map();
    async function prepareMap(filename, index, repair = false) {
      if (shouldCancel()) { result.cancelled = true; return; }
      const mapId = Number(filename.match(/\d+/)[0]);
      report('compile', filename, index, orderedData.length);
      let declined = false;
      let stage, dependencies, row = { mapId, filename, selected: false };
      try {
        const tiledFile = 'maps/Map'+mapId+'.json';
        const tiled = game.exists(tiledFile), cachedInputs = repair ? mapInputs[filename] : previousInputs[filename];
        let demand, compile, visualContract, cachedEntryKey, cachedEntrySources;
        const compilationKey = inputs => identity({ compiler: COMPILER_VERSION, processor: native.assets.tilePreparationVersion,
          compilation: true, dependencies: [...compilerHashes, ...inputs.map(input => input.hash)], width, height });
        if (!recompileMapInputs.has(filename) && cachedInputs && cachedInputs.tiled === tiled) {
          dependencies = await unchangedDependencies(cachedInputs).catch(() => null);
          if (dependencies) {
            const key = compilationKey(dependencies);
            const cached = repair ? compilations[key] : previousCompilations[key];
            if (cached && HASH.test(cachedInputs.contractHash)) {
              demand = { ...cached, contractHash: cachedInputs.contractHash };
              if (HASH.test(cachedInputs.entryKey || '') && Array.isArray(cachedInputs.entrySources)) {
                cachedEntryKey = cachedInputs.entryKey;
                cachedEntrySources = cachedInputs.entrySources;
              }
            }
          }
        }
        if (!demand) {
          if (tiled) {
            dependencies = [await game.dependency('data/'+filename)];
            const tiledInput = game.read(tiledFile);
            dependencies.push(tiledInput.dependency);
            const resolved = await resolveTiled(game, JSON.parse(tiledInput.bytes));
            dependencies.push(...resolved.dependencies);
            compile = () => compileTiledMap(resolved.map);
            visualContract = () => resolved.map;
          } else {
            const input = game.read('data/'+filename);
            dependencies = [input.dependency];
            const map = JSON.parse(input.bytes);
            compile = () => compileRpgMap({ map, tileset: sheets[map.tilesetId], Tilemap: contract.Tilemap,
              mz, tileWidth: mz ? system.tileSize || 48 : 48 });
            visualContract = () => mapContract(map, sheets[map.tilesetId],
              mz ? system.tileSize || 48 : 48, mz ? system.tileSize || 48 : 48);
          }
        }
        const refusalKey = compilationKey(dependencies);
        const refusalDirectory = path.join(root,'entries',refusalKey);
        const refusal = await measure('descriptorValidation', () => validateEntry(refusalDirectory, refusalKey, files, measureSync));
        if (refusal && !recompileMapInputs.has(filename)) {
          await validateDependencies(verifyHashes ? [...sharedDependencies, ...dependencies] : dependencies);
          session.mapDependencies.push(...dependencies);
          declined = true; keys.push(refusalKey); ++result.hits; ++result.negativeHits; throw new Error(refusal.reason);
        }
        try {
          const cached = recompileMapInputs.has(filename) ? null : previousCompilations[refusalKey];
          if (demand) ++result.compilationHits;
          else if (cached) {
            const { renderer, ...prepared } = cached;
            delete prepared.contract;
            demand = { renderer, contract: visualContract(), ...prepared };
            ++result.compilationHits;
          } else demand = measureSync('compilation', compile);
          recompileMapInputs.delete(filename);
          if (!demand.sources.length) throw new Error('no compact tile demand');
        } catch (error) {
          recompileMapInputs.delete(filename);
          declined = true;
          keys.push(refusalKey);
          stage = await fsp.mkdtemp(path.join(root,'entries','.stage-'));
          files.writeManifest(stage, { filename, compiler: COMPILER_VERSION, key: refusalKey,
            descriptor: null, descriptorHash: identity(null), outputs: [], reason: error.message });
          await validateDependencies(verifyHashes ? [...sharedDependencies, ...dependencies] : dependencies);
          if (shouldCancel()) { result.cancelled=true; return; }
          await fsp.rm(refusalDirectory,{recursive:true,force:true});
          await fsp.rename(stage,refusalDirectory); files.publishManifest(stage, refusalDirectory); stage=null; ++result.generated;
          session.mapDependencies.push(...dependencies);
          throw error;
        }
        if (demand.contract) {
          demand.contractHash = identity(demand.contract);
          delete demand.contract;
        }
        if (demand.geometryDensity) {
          demand.geometryBytes = geometryEstimate(demand, width, height);
          delete demand.geometryDensity;
          delete demand.geometryWidth;
          delete demand.geometryHeight;
          delete demand.loopHorizontal;
          delete demand.loopVertical;
        }
        compilations[refusalKey] = { ...demand };
        mapInputs[filename] = { tiled, dependencies, contractHash: demand.contractHash, compilationKey: refusalKey };
        row.renderer = demand.renderer;
        row.features = demand.features;
        let inputs = [];
        for (const input of demand.sources) {
          let dependency = sourceDependencies.get(input.source);
          if (!dependency || verifyHashes) {
            let resolvedSource = input.source;
            let file = native.assets.sourcePath(resolvedSource);
            let encrypted = false;
            if (!file && encryptionKey && /\.png$/i.test(input.source)) {
              const candidate = input.source.replace(/\.png$/i, mz ? '.png_' : '.rpgmvp');
              const candidateFile = native.assets.sourcePath(candidate);
              if (candidateFile) { resolvedSource = candidate; file = candidateFile; encrypted = true; }
            }
            if (!file) { inputs.push({ ...input, file: null, sourceHash: null }); continue; }
            const sourceIdentity = native.assets.sourceIdentity(resolvedSource);
            if (!dependency || dependency.sourceIdentity !== sourceIdentity || dependency.file !== file) {
              dependency = { logical: resolvedSource, file, sourceIdentity, hash: await digest(file), encrypted };
              sourceDependencies.set(input.source, dependency);
              if (resolvedSource !== input.source) sourceDependencies.set(resolvedSource, dependency);
            }
            if (native.assets.sourceIdentity(resolvedSource) !== sourceIdentity) throw new Error('tile source changed while hashing');
          }
          const { logical: resolvedSource, file, sourceIdentity, hash: sourceHash, encrypted } = dependency;
          inputs.push({ ...input, resolvedSource, file, sourceHash, sourceIdentity,
            ...(encrypted ? { encrypted: true, encryptionKey, encryptionSettingsHash } : {}) });
        }
        const merged = new Map();
        for (const input of inputs) {
          const prior = input.sourceIdentity && merged.get(input.sourceIdentity);
          if (prior) {
            const rectangles = new Map([...prior.rectangles,...input.rectangles].map(rect=>[rect.join(','),rect]));
            prior.rectangles = [...rectangles.values()];
          } else merged.set(input.sourceIdentity || input.source,input);
        }
        inputs = [...merged.values()];
        const entrySources = inputs.map(({ source, sourceHash }) => ({ source, hash: sourceHash }));
        const sameSources = Array.isArray(cachedEntrySources) && cachedEntrySources.length === entrySources.length &&
          entrySources.every((input, index) => HASH.test(input.hash || '') &&
            cachedEntrySources[index]?.source === input.source && cachedEntrySources[index]?.hash === input.hash);
        let key;
        if (cachedEntryKey && sameSources) {
          key = cachedEntryKey;
        } else {
          key = identity({ compiler: COMPILER_VERSION, processor: native.assets.tilePreparationVersion,
            demand, dependencies: dependencies.map(dependency => dependency.hash), engine: contract.engineHash, width, height,
            sources: inputs.map(({ source, sourceHash }) => ({ source, sourceHash })) });
        }
        mapInputs[filename] = { ...mapInputs[filename], entryKey: key, entrySources };
        keys.push(key);
        let directory = session.directory('maps/entries', key);
        let manifest = await measure('descriptorValidation', () => validateEntry(directory, key, files, measureSync));
        let outcome = manifest ? 'reused-local' : 'generated';
        if (manifest) { ++result.hits; if (!manifest.descriptor) ++result.negativeHits; }
        else {
          report('pack', filename, index, data.length);
          if (fs.existsSync(directory)) directory = session.newDirectory('maps/entries', key);
          stage = await fsp.mkdtemp(path.join(root, 'entries', '.stage-'));
          let descriptor, reason;
          const geometryBytes = geometryEstimate(demand, width, height);
          const missing = inputs.filter(input => !input.file);
          if (missing.length) reason = 'missing tile source '+missing.map(input => input.source).join(', ');
          else if (inputs.every(input => !input.rectangles.length)) reason = 'no visual tile demand';
          if (!reason && geometryBytes >= await ordinaryUpperBound(inputs, demand.renderer, files)) {
            reason = 'packed allocations and geometry are not smaller';
            ++result.earlyRefusals;
          }
          if (!reason && !session.repairSources.has(key)) {
            const negative = indexedNegativeMaps.get(key);
            if (negative && negative.outcome === 'ordinary-choice' && isPortableNegativeReason(negative.reason)) {
              reason = negative.reason;
              ++result.indexedNegative;
            }
          }
          const indexed = Array.isArray(portableIndex?.entries) ? indexedMaps.get(key) : null;
          if (!reason && !session.repairSources.has(key) && portableAssetRoot && indexed &&
              validTileDescriptor(indexed.descriptor) &&
              indexed.descriptor.sources.length === inputs.length &&
              indexed.outputs?.length === indexed.descriptor.pages.length) {
            try {
              for (let i = 0; i < indexed.outputs.length; ++i) {
                const page = indexed.outputs[i], expected = indexed.descriptor.pages[i];
                if (!/^assets\/maps\/[a-f0-9]{64}\/tiles-\d+\.png$/.test(page.path) ||
                    path.basename(page.path) !== expected.path || !HASH.test(page.hash))
                  throw new Error('invalid indexed map page');
                const source = path.join(portableAssetRoot, page.path);
                const checked = await files.copyVerified(source, path.join(stage, expected.path), page.hash, 'map-import');
                const header = checked.header;
                if (header.length < 24 || header.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
                    header.readUInt32BE(16) !== expected.width || header.readUInt32BE(20) !== expected.height)
                  throw new Error('indexed map page header differs');
              }
              descriptor = indexed.descriptor;
              ++result.indexedCopies; outcome = 'reused-package';
            } catch (_) {
              for (const page of indexed.descriptor.pages)
                await fsp.rm(path.join(stage, page.path), { force: true });
            }
          }
          if (!reason && !descriptor && !session.repairSources.has(key) && indexed &&
              validTileDescriptor(indexed.descriptor) &&
              indexed.descriptor.sources.length === inputs.length &&
              typeof native.assets.replayTiles === 'function') {
            const processingStarted = performance.now();
            try {
              descriptor = await native.assets.replayTiles(inputs, stage, indexed.descriptor);
              ++result.indexedReplays;
            } catch (error) {
              if (error.code !== 'PMJS_TILE_UNSUPPORTED') throw error;
              for (const page of indexed.descriptor.pages)
                await fsp.rm(path.join(stage, page.path), { force: true });
            } finally { result.processingMs += performance.now() - processingStarted; }
          }
          if (!reason && !descriptor) {
            const processingStarted = performance.now();
            try { ++result.nativePacks; descriptor = await native.assets.processTiles(inputs, stage); }
            catch (error) { if (error.code !== 'PMJS_TILE_UNSUPPORTED') throw error; reason = error.message; }
            finally { result.processingMs += performance.now() - processingStarted; }
          }
          if (descriptor && (!validTileDescriptor(descriptor) || descriptor.sources.length !== inputs.length)) throw new Error('invalid tile descriptor');
          const pageBytes = descriptor ? descriptor.pages.reduce((n, p) => n+p.width*p.height*4, 0) : 0;
          // Both straight and premultiplied pages are prewarmed. Retained CPU
          // geometry and four additional vertex attributes are included in admission.
          const metadataBytes = descriptor ? descriptor.sources.reduce((sum,source)=>sum+192+source.regions.length*36,256)+descriptor.pages.length*128 : 0;
          const ordinaryBytes = demand.renderer === 'mz' ? inputs.length*1024*1024*4 : descriptor?.ordinaryBytes || 0;
          const compactBytes = pageBytes*2+geometryBytes+metadataBytes;
          if (!reason && compactBytes >= ordinaryBytes) reason = 'packed allocations and geometry are not smaller';
          if (reason) {
            for (const page of descriptor?.pages || []) await fsp.rm(path.join(stage, page.path));
            descriptor = null;
          }
          const outputs = [];
          for (const page of descriptor ? descriptor.pages : []) outputs.push({ path: page.path, hash: await files.hash(path.join(stage, page.path), 'output') });
          manifest = { filename, compiler: COMPILER_VERSION, processor: native.assets.tilePreparationVersion,
            dependencies: [...sharedDependencies, ...dependencies, ...inputs].map(input => ({ source: input.logical || input.source, hash: input.hash || input.sourceHash })),
            settings: { width, height }, outcome: descriptor ? outcome : 'ordinary-choice', key, descriptor, descriptorHash: identity(descriptor), outputs,
            reason, estimates: { pageBytes, geometryBytes, metadataBytes, ordinaryBytes, compactBytes } };
          // Publish the complete result only after its outputs validate.
          files.writeManifest(stage, manifest);
          if (!await validateEntry(stage, key,files)) throw new Error('tile output validation failed');
          if (shouldCancel()) { result.cancelled = true; return; }
          await validateDependencies(verifyHashes ? [...sharedDependencies, ...dependencies] : dependencies);
          await fsp.rename(stage, directory); files.publishManifest(stage, directory); stage = null; ++result.generated;
        }
        await validateDependencies([...dependencies, ...inputs.map(input => sourceDependencies.get(input.source)).filter(Boolean)]);
        Object.assign(row, manifest.estimates);
        if (!manifest.descriptor) {
          declined = true;
          if (manifest.outcome === 'ordinary-choice' && isPortableNegativeReason(manifest.reason)) {
            result.negativeDecisions.push({
              mapId: Number(mapId),
              identity: key,
              outcome: 'ordinary-choice',
              reason: manifest.reason
            });
          }
          throw new Error(manifest.reason);
        }
        for (const input of inputs) input.snapshot = await measure('snapshotCapture', () => captureSnapshot(input));
        if (verifyRegions) result.verifiedRegions += await native.assets.processTiles(inputs, directory, manifest.descriptor);
        const pageHashes = new Map(manifest.outputs.map(output => [output.path, output.hash]));
        const descriptor = { ...manifest.descriptor,
          pages: manifest.descriptor.pages.map(page => ({ ...page, hash: pageHashes.get(page.path) })),
          sources: manifest.descriptor.sources.map((source, i) => ({ ...source,
            source: inputs[i].resolvedSource || inputs[i].source, snapshot: inputs[i].snapshot,
            sourceHash: inputs[i].snapshotHash || inputs[i].sourceHash, backingHash: inputs[i].sourceHash,
            sourceIdentity: inputs[i].sourceIdentity }))
        };
        installationDependencies.set(filename, [...dependencies,
          ...inputs.map(input => sourceDependencies.get(input.source))]);
        entries.push({ identity: key, directory, descriptor, outputs: manifest.outputs });
        result.index[mapId] = { identity: key, renderer: demand.renderer, contractHash: demand.contractHash,
          sources: inputs.map(input => input.source),
          resolvedSources: Object.fromEntries(inputs.map(input => [input.source, input.resolvedSource || input.source])),
          tileWidth: demand.tileWidth, tileHeight: demand.tileHeight };
        row.selected = true; ++result.selected;
        session.outcome('map:' + filename, outcome);
        for (const page of descriptor.pages) result.pageBytes += await files.size(path.join(directory, page.path));
      } catch (error) {
        row.reason = error.message; ++result.refused;
        if (declined) {
          const reasonKey = mapRefusalReasonKey(error.message);
          result.refusalReasons[reasonKey] = (result.refusalReasons[reasonKey] || 0) + 1;
          session.outcome('map:' + filename, 'ordinary-choice', reasonKey);
        } else {
          session.outcome('map:' + filename, 'ordinary-failure', error.message);
          if (dependencies?.length) {
            const failureDependencies = dependencies
              .filter(dep => dep && typeof dep.logical === 'string' && typeof dep.file === 'string' &&
                HASH.test(dep.hash || '') && typeof (files.receipts[dep.file]?.identity || dep.sourceIdentity) === 'string')
              .map(dep => ({ source: dep.logical, file: dep.file,
                identity: files.receipts[dep.file]?.identity || dep.sourceIdentity, hash: dep.hash }));
            if (failureDependencies.length === dependencies.length)
              result.ordinaryFailures.push({ source: filename, reason: error.message, dependencies: failureDependencies });
          }
          logger.warn('[pmjs] map preparation ordinary ' + filename + ': ' + error.message);
        }
      } finally {
        if (stage) await fsp.rm(stage, { recursive: true, force: true });
        result.maps.push(row);
      }
      report('validate', filename, Math.min(index + 1, data.length), data.length);
    }
    for (const [index, filename] of orderedData.entries()) {
      await prepareMap(filename, index);
      if (result.cancelled) break;
    }
    if (!result.cancelled) {
      await validateDependencies(sharedDependencies);
      report('validate', '', data.length, data.length);
      await files.save();
      if (!offline) {
        const activate = (batch, append = false) => {
          for (const entry of batch) for (const source of entry.descriptor.sources)
            source.sourceIdentity = sourceDependencies.get(source.source).sourceIdentity;
          report('install', '', data.length, data.length);
          const installed = measureSync('nativeInstallation', () =>
            installationReport(native.assets.installTileSets(batch, true, true, append), 'tile sets'));
          if (installed.timings) {
            const { convertedEntries, conversionMs, validationMs } = installed.timings;
            for (const [name, durationMs] of [['nativeConversion', conversionMs], ['nativeValidation', validationMs]]) {
              const timing = timings[name] ||= { calls: 0, durationMs: 0 };
              timing.calls += convertedEntries;
              timing.durationMs += durationMs;
            }
          }
          return installed;
        };
        const removeRejected = (batch, rejected) => {
          const reasons = new Map(rejected.map(item => [item.id, item.reason]));
          for (const entry of batch) if (reasons.has(entry.identity)) {
            session.discard(entry.directory);
            session.repairSources.add(entry.identity);
            for (const source of entry.descriptor.sources) {
              const dependency = sourceDependencies.get(source.source);
              snapshots.delete(dependency.hash);
            }
          }
          return result.maps.filter(row => reasons.has(result.index[row.mapId]?.identity)).map(row => {
            const reason = reasons.get(result.index[row.mapId].identity);
            delete result.index[row.mapId];
            row.selected = false;
            row.reason = reason;
            --result.selected;
            return { row, reason };
          });
        };
        const initial = activate(entries);
        const repairs = removeRejected(entries, initial.rejected);
        const accepted = new Set(initial.accepted);
        const installed = entries.filter(entry => accepted.has(entry.identity));
        entries.length = 0;
        if (repairs.length && !shouldCancel()) {
          const repairRows = new Set(repairs.map(item => item.row));
          result.maps = result.maps.filter(row => !repairRows.has(row));
          for (const { row, reason } of repairs) {
            logger.warn('[pmjs] map preparation repair ' + row.filename + ': ' + reason);
            await prepareMap(row.filename, data.length, true);
            if (result.cancelled) break;
          }
          if (!result.cancelled && entries.length) {
            await validateDependencies(sharedDependencies);
            const retry = activate(entries, true);
            const retryAccepted = new Set(retry.accepted);
            installed.push(...entries.filter(entry => retryAccepted.has(entry.identity)));
            for (const { row, reason } of removeRejected(entries, retry.rejected)) {
              ++result.refused;
              session.outcome('map:' + row.filename, 'ordinary-failure', reason);
              const dependencies = installationDependencies.get(row.filename).map(dep => ({
                source: dep.logical, file: dep.file, hash: dep.hash,
                identity: files.receipts[dep.file]?.hash === dep.hash ? files.receipts[dep.file].identity : undefined
              }));
              if (dependencies.every(dep => typeof dep.identity === 'string'))
                result.ordinaryFailures.push({ source: row.filename, reason, dependencies, kind: 'installation' });
              logger.warn('[pmjs] map preparation ordinary ' + row.filename + ': ' + reason);
            }
            result.activation = { accepted: [...initial.accepted, ...retry.accepted], rejected: retry.rejected };
          } else result.activation = { accepted: initial.accepted, rejected: [] };
        } else result.activation = initial;
        entries.splice(0, entries.length, ...installed);
      } else {
        for (const entry of entries) for (const source of entry.descriptor.sources)
          source.sourceIdentity = sourceDependencies.get(source.source).sourceIdentity;
      }
      result.installed = entries.length;
      result.maps.sort((a, b) => a.mapId - b.mapId);
      if (shouldCancel()) { result.cancelled = true; throw new Error('map preparation cancelled'); }
      if (!offline) native.assets.preparedMapIndex = result.index;
      result.entries = entries;
      report('cleanup', '', data.length, data.length);
      const retainedKeys = [...keys];
      for (const snapshot of snapshots.values()) {
        const match = /^entries\/([^/]+)\//.exec(path.relative(cacheRoot, snapshot).split(path.sep).join('/'));
        if (match) retainedKeys.push(match[1]);
      }
      const reusablePreviousIndex = previousIndex === session.data.indices.maps &&
        previousCompilationsValid && previousInputsValid;
      const nextIndex = { compiler: COMPILER_VERSION, keys: retainedKeys, snapshots: [...snapshotHashes.values()], encryptedSnapshots,
        compilations, compilationsHash: identity(compilations), mapInputs, mapInputsHash: identity(mapInputs),
        recompileMapInputs: [...recompileMapInputs] };
      result.compilations = compilations;
      result.mapInputs = mapInputs;
      session.setIndex('maps', nextIndex, reusablePreviousIndex);
      await files.save();

    }
  } catch (error) {
    if (!offline) {
      native.assets.installTileSets && native.assets.installTileSets([]);
      native.assets.preparedMapIndex = {};
    }
    result.error = error.message;
    for (const row of result.maps) if (row.selected) { row.selected = false; row.reason = error.message; }
    result.refused += result.selected; result.selected = result.installed = 0; result.index = {};
    logger.warn('[pmjs] map preparation unavailable: '+error.message);
  } finally {
    native.assets?.releaseTileCache?.();
    result.durationMs = performance.now()-started;
  }
  return result;
}
async function prepareMaps(options) {
  const onProgress = options.onProgress || (() => {});
  const result = await require('./preparation.cjs').prepareGameAssets({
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

module.exports = { prepareMapsPhase, prepareMaps, validTileDescriptor, validateEntry, identity, engineContract };
