'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { gameInputs, engineContract, resolveTiled } = require('./map-sources.cjs');
const { performance } = require('node:perf_hooks');
const { installResources } = require('./installation.cjs');
const { decryptFile } = require('./encryption.cjs');
const { COMPILER_VERSION, MapRefusal, mapSettings, mapContract, geometryEstimate, compileRpgMap, compileTiledMap } = require('./map-demand.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const identity = object => hash(JSON.stringify(object));
const HASH = /^[a-f0-9]{64}$/;

const { packTiles, validTileDescriptor, validateEntry, portableRefusals } = require('./tile-pack.cjs');

async function prepareMapsPhase(options) {
  const { width, height, tileProcessor } = mapSettings(options);
  const { native, virtualFiles = {},
    shouldCancel = () => false, onProgress = () => {}, logger = console, verifyRegions = false, verifyHashes = false,
    preparationContext = 'live', portableIndex = null, portableAssetRoot = null, session } = options;
  if (!session) throw new Error('map preparation phase requires a preparation session');
  const cacheRoot = session.root;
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
    verifiedRegions: 0, identityRefreshes: 0, snapshotBytes: 0, additionalSnapshotBytes: 0, pageBytes: 0, durationMs: 0, cancelled: false, maps: [], index: {}, negativeDecisions: [], retryMaps: [], refusalReasons: {} };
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
  const previousSnapshotReceipts = Object.fromEntries(session.store.snapshots.filter(row => row.receipt).map(row => [row.receipt, row.hash]));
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
          const { hash: decryptedHash } = await decryptFile(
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
      generated: result.generated, hits: result.hits, fallback: result.refused + result.retryMaps.length, sourceBytes: result.snapshotBytes,
      elapsedMs: performance.now()-started });
  }
  try {
    report('discover', '', 0, 0);
    if (!native.assets || typeof native.assets.processTiles !== 'function' ||
        (!offline && typeof native.assets.installTileSets !== 'function'))
      throw new Error('tile preparation unavailable in this addon');

    const data = session.mapNames;
    result.total = data.length;
    if (!data.length) {
      if (!offline) { native.assets.installTileSets([]); native.assets.preparedMapIndex = {}; }
      session.store.finishMaps([], [], {});
      result.entries = [];
      result.validation = files.stats;
      return result;
    }
    report('discover', '', 0, 0);
    const game = gameInputs(native, files, virtualFiles, verifyHashes), mz = game.exists('js/rmmz_core.js');
    const systemInput = game.read('data/System.json'), sheetsInput = game.read('data/Tilesets.json');
    const system = JSON.parse(systemInput.bytes), sheets = JSON.parse(sheetsInput.bytes);
    const encryptionKey = system.hasEncryptedImages === true && typeof system.encryptionKey === 'string' &&
      /^[a-f0-9]{32}$/i.test(system.encryptionKey) ? Buffer.from(system.encryptionKey, 'hex') : null;
    const encryptionSettingsHash = encryptionKey && hash(encryptionKey);
    const tileSize = mz ? system.tileSize || 48 : 48;
    const contract = await engineContract(game, mz);
    const compilerHashes = [...contract.compilerDependencies.map(input => input.hash),
      identity({ tileSize, encryptionSettingsHash })];
    const sheetHashes = new Map();
    function sheetHash(id) {
      if (!sheetHashes.has(id)) {
        const sheet = sheets[id];
        sheetHashes.set(id, identity(sheet ? [sheet.tilesetNames, sheet.flags] : null));
      }
      return sheetHashes.get(id);
    }
    const sharedDependencies = [...contract.compilerDependencies, systemInput.dependency, sheetsInput.dependency,
      ...contract.pluginDependencies];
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
    const imported = portableIndex?.compiler === COMPILER_VERSION && portableIndex.mapInputs &&
      portableIndex.compilations ? portableIndex : null;
    const compilation = key => session.store.compilation(key, COMPILER_VERSION) || imported?.compilations[key];
    const compilations = {}, mapInputs = {};
    const validatedDependencies = new Map();
    async function unchangedDependencies(cached, companion) {
      if (!Array.isArray(cached.dependencies) || !cached.dependencies.length) return null;
      const dependencies = companion ? [companion] : [];
      for (const input of cached.dependencies.slice(dependencies.length)) {
        if (typeof input.logical !== 'string' || input.logical.includes('..') ||
            input.logical.startsWith('/') || !HASH.test(input.hash)) return null;
        const cacheKey = input.logical + '\0' + input.hash + '\0' + (input.file || '');
        let validated = !verifyHashes ? validatedDependencies.get(cacheKey) : undefined;
        if (validated === undefined) {
          if (game.resolve(input.logical) !== input.logical) {
            if (!verifyHashes) validatedDependencies.set(cacheKey, null);
            return null;
          }
          const captured = inspectSource(input.logical);
          const { file, identity: sourceIdentity } = captured || {};
          const valid = file && await digest(file) === input.hash;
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
    const mapSources = new Map(), declinedInputs = new Map();
    function compilationKey(dependencies, tiled, tilesetId, legacy = false) {
      // The companion document remains a tracked input but supplies no Tiled geometry.
      const inputs = tiled && !legacy ? dependencies.slice(1) : dependencies;
      const sheet = legacy ? sheetsInput.dependency.hash : tiled ? null : sheetHash(tilesetId);
      return identity({ compiler: COMPILER_VERSION, processor: tileProcessor, compilation: true,
        dependencies: [...compilerHashes, sheet, ...inputs.map(input => input.hash)], width, height });
    }

    function recordDemand(filename, tiled, dependencies, key, demand, previous) {
      mapSources.set(filename, dependencies);
      compilations[key] = demand;
      mapInputs[filename] = { tiled, dependencies, contractHash: demand.contractHash, compilationKey: key };
      return { demand, dependencies, cachedEntryKey: previous?.entryKey, cachedEntrySources: previous?.entrySources };
    }

    async function reuseDemand(filename, tiled, companion, repair) {
      const input = repair ? mapInputs[filename] :
        session.store.mapInput(filename, COMPILER_VERSION) || imported?.mapInputs[filename];
      if (input?.tiled !== tiled || !HASH.test(input.compilationKey)) return;
      const dependencies = await unchangedDependencies(input, companion).catch(() => null);
      if (!dependencies) return;
      const key = input.compilationKey;
      const cached = repair ? compilations[key] : compilation(key);
      if (!cached || key !== compilationKey(dependencies, tiled, cached.tilesetId, !Object.hasOwn(cached, 'tilesetId'))) return;
      if (input.contractHash !== null) {
        if (!cached.sources || !HASH.test(input.contractHash) || cached.contractHash !== input.contractHash) return;
        ++result.compilationHits;
        return recordDemand(filename, tiled, dependencies, key, cached, input);
      }

      const directory = session.directory('maps/entries', key);
      const previous = await measure('descriptorValidation', () => validateEntry(directory, key, files, measureSync));
      if (!previous?.reasonCode) return;
      await validateDependencies(verifyHashes ? [...sharedDependencies, ...dependencies] : dependencies);
      keys.push(key);
      mapSources.set(filename, dependencies);
      declinedInputs.set(filename, { input: { ...input, dependencies }, tilesetId: cached.tilesetId });
      ++result.hits;
      ++result.negativeHits;
      return previous;
    }

    async function resolveDemand(filename, mapId, repair) {
      const logical = 'data/' + filename;
      const tiledFile = 'maps/Map'+mapId+'.json';
      const tiled = game.exists(tiledFile);
      const companion = tiled && await game.dependency(logical);
      const previous = await reuseDemand(filename, tiled, companion, repair);
      if (previous) return previous;

      let refusal, compile, visualContract, demand, tilesetId = null;
      const input = game.read(tiled ? tiledFile : logical);
      const dependencies = tiled ? [companion, input.dependency] : [input.dependency];
      let map;
      try { map = JSON.parse(input.bytes); }
      catch (error) {
        // A short read or a decoder returning malformed bytes can be transient.
        if (!(error instanceof SyntaxError) || hash(input.bytes) !== input.dependency.hash ||
            !input.bytes.equals(await fsp.readFile(input.dependency.file))) throw error;
        refusal = { reasonCode: 'invalid-map-json', reason: error.message };
      }
      if (!refusal && tiled) {
        const resolved = await resolveTiled(game, map);
        dependencies.push(...resolved.dependencies);
        compile = () => compileTiledMap(resolved.map);
        visualContract = () => resolved.map;
      } else if (!refusal) {
        tilesetId = map?.tilesetId ?? null;
        compile = () => compileRpgMap({ map, tileset: sheets[map?.tilesetId], Tilemap: contract.Tilemap,
          mz, tileWidth: tileSize });
        visualContract = () => mapContract(map, sheets[map?.tilesetId], tileSize, tileSize);
      }
      const key = compilationKey(dependencies, tiled, tilesetId);
      if (!refusal) {
        try {
          const cached = compilation(key);
          if (cached?.sources) {
            demand = { ...cached, contract: visualContract() };
            ++result.compilationHits;
          } else demand = measureSync('compilation', compile);
          if (!demand.sources.length) refusal = { reasonCode: 'no-compact-tile-demand', reason: 'no compact tile demand' };
        } catch (error) {
          if (!(error instanceof MapRefusal)) throw error;
          refusal = { reasonCode: error.reasonCode, reason: error.message };
        }
      }
      if (refusal) {
        keys.push(key);
        await validateDependencies(verifyHashes ? [...sharedDependencies, ...dependencies] : dependencies);
        if (shouldCancel()) { result.cancelled = true; return; }
        mapSources.set(filename, dependencies);
        declinedInputs.set(filename, { tilesetId, input: { tiled, dependencies, contractHash: null, compilationKey: key, entryKey: key } });
        session.saveArtifact(session.directory('maps/entries', key), { filename, compiler: COMPILER_VERSION, key,
          dependencies: [...sharedDependencies, ...dependencies].map(input => ({ source: input.logical, hash: input.hash })),
          descriptor: null, descriptorHash: identity(null), outputs: [], outcome: 'ordinary-choice', ...refusal });
        ++result.generated;
        return refusal;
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
      demand.tilesetId = tilesetId;
      return recordDemand(filename, tiled, dependencies, key, demand);
    }

    async function prepareTiles(filename, index, repair, resolved) {
      const { demand, dependencies, cachedEntryKey, cachedEntrySources } = resolved;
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
      if (HASH.test(cachedEntryKey) && sameSources) {
        key = cachedEntryKey;
      } else {
        key = identity({ compiler: COMPILER_VERSION, processor: tileProcessor,
          demand, engine: contract.engineHash, width, height,
          sources: inputs.map(({ source, sourceHash, encryptionSettingsHash }) => ({ source, sourceHash, encryptionSettingsHash })) });
      }
      mapInputs[filename] = { ...mapInputs[filename], entryKey: key, entrySources };
      keys.push(key);
      let directory = session.directory('maps/entries', key);
      let manifest = await measure('descriptorValidation', () => validateEntry(directory, key, files, measureSync));
      let outcome = manifest ? 'reused-local' : 'generated';
      if (manifest) { ++result.hits; if (!manifest.descriptor) ++result.negativeHits; }
      else {
        report('pack', filename, index, data.length);
        const built = await session.produce('maps/entries', key, async stage => {
          const packed = await packTiles({ filename, key, inputs, demand, stage, files, native, width, height, tileProcessor,
            dependencies: [...sharedDependencies, ...dependencies], portableAssetRoot, result,
            indexed: !repair && indexedMaps.get(key), negative: !repair && indexedNegativeMaps.get(key) });
          if (!await validateEntry(stage, key, files, measureSync, packed)) throw new Error('tile output validation failed');
          await validateDependencies(verifyHashes ? [...sharedDependencies, ...dependencies] : dependencies);
          return packed;
        });
        if (!built) { result.cancelled = true; return; }
        ({ directory, manifest } = built);
        outcome = manifest.outcome;
        ++result.generated;
      }
      const allInputs = [...dependencies, ...inputs.map(input => sourceDependencies.get(input.source)).filter(Boolean)];
      await validateDependencies(allInputs);
      mapSources.set(filename, allInputs);
      return { key, inputs, directory, manifest, outcome };
    }

    async function registerMap(row, demand, prepared) {
      const { mapId, filename } = row;
      const { key, inputs, directory, manifest, outcome } = prepared;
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
      for (const page of descriptor.pages) result.pageBytes += await files.size(path.join(directory, page.path));
      if (!preparedEntries.has(key)) {
        const entry = { identity: key, directory, descriptor, outputs: manifest.outputs };
        preparedEntries.set(key, entry);
        retained.delete(key);
        entries.push(entry);
      }
      result.index[mapId] = { identity: key, renderer: demand.renderer, contractHash: demand.contractHash,
        sources: inputs.map(input => input.source),
        resolvedSources: Object.fromEntries(inputs.map(input => [input.source, input.resolvedSource || input.source])),
        tileWidth: demand.tileWidth, tileHeight: demand.tileHeight };
      row.selected = true; ++result.selected;
      session.outcome('map:' + filename, outcome);
    }

    function decline(row, { reason, reasonCode, key }) {
      row.reason = reason;
      row.reasonCode = reasonCode;
      ++result.refused;
      result.refusalReasons[reasonCode] = (result.refusalReasons[reasonCode] || 0) + 1;
      session.outcome('map:' + row.filename, 'ordinary-choice', reasonCode);
      if (portableRefusals.has(reasonCode))
        result.negativeDecisions.push({ mapId: row.mapId, identity: key, outcome: 'ordinary-choice', reasonCode, reason });
    }

    function retryMap(row, reason) {
      row.selected = false;
      row.reason = reason;
      result.retryMaps.push(row.filename);
      mapSources.delete(row.filename);
      session.outcome('map:' + row.filename, 'ordinary-failure', reason);
      logger.warn('[pmjs] map preparation will retry ' + row.filename + ': ' + reason);
    }

    async function prepareMap(filename, index, repair = false) {
      if (shouldCancel()) { result.cancelled = true; return; }
      const row = { mapId: Number(filename.match(/\d+/)[0]), filename, selected: false };
      report('compile', filename, index, orderedData.length);
      try {
        const resolved = await resolveDemand(filename, row.mapId, repair);
        if (result.cancelled) return;
        if (resolved.reasonCode) return decline(row, resolved);
        const { demand } = resolved;
        row.renderer = demand.renderer;
        row.features = demand.features;
        const prepared = await prepareTiles(filename, index, repair, resolved);
        if (result.cancelled) return;
        Object.assign(row, prepared.manifest.estimates);
        if (!prepared.manifest.descriptor) return decline(row, prepared.manifest);
        await registerMap(row, demand, prepared);
      } catch (error) {
        retryMap(row, error.message);
      } finally {
        result.maps.push(row);
        if (!result.cancelled) report('validate', filename, Math.min(index + 1, data.length), data.length);
      }
    }
    const preparedEntries = new Map(), retained = new Map(), retainedNames = new Set();
    const reuse = session.reuse?.mapChanges && session.reuse;
    const tileEntries = new Map(reuse ? reuse.maps.entries.map(entry => [entry.identity, entry]) : []);
    const ownedInputs = new Map();
    if (reuse) for (const dep of reuse.mapDependencies) for (const name of dep.owners || []) {
      if (!ownedInputs.has(name)) ownedInputs.set(name, []);
      ownedInputs.get(name).push(dep);
    }
    function retainMap(filename) {
      if (!reuse || reuse.mapChanges.has(filename)) return false;
      const mapId = Number(filename.match(/\d+/)[0]);
      const index = reuse.maps.index[mapId];
      const entry = tileEntries.get(index?.identity), deps = ownedInputs.get(filename);
      // A different configuration may own the latest database index.
      if (!entry || !deps?.length || !session.store.mapMatches(filename, entry.identity, COMPILER_VERSION) ||
          !entry.descriptor.sources.every(source => deps.some(dep => dep.logical === source.source &&
            dep.hash === (source.backingHash || source.sourceHash)))) return false;
      if (!session.retainCatalogEntry(entry.directory, entry.identity)) return false;
      for (const dep of deps) session.activeInputs.add(dep.file);
      retainedNames.add(filename);
      mapSources.set(filename, deps);
      keys.push(entry.identity);
      result.index[mapId] = index;
      if (!preparedEntries.has(entry.identity)) retained.set(entry.identity, entry);
      ++result.selected;
      ++result.hits;
      session.outcome('map:' + filename, 'reused-local');
      result.maps.push({ mapId, filename, selected: true, renderer: index.renderer });
      return true;
    }
    for (const [index, filename] of orderedData.entries()) {
      if (!shouldCancel() && retainMap(filename)) continue;
      await prepareMap(filename, index);
      if (result.cancelled) break;
    }
    if (!result.cancelled) {
      await validateDependencies(sharedDependencies);
      report('validate', '', data.length, data.length);
      if (!offline) {
        await installResources({
          assets: native.assets, kind: 'maps', entries, retained: [...retained.values()], result, shouldCancel,
          async beforeInstall(batch, retry) {
            if (retry) await validateDependencies(sharedDependencies);
            for (const entry of batch) for (const source of entry.descriptor.sources)
              source.sourceIdentity = sourceDependencies.get(source.source).sourceIdentity;
            report('install', '', data.length, data.length);
          },
          async onRejected(rejected, final) {
            const reasons = new Map(rejected.map(item => [item.id, item.reason]));
            const failures = result.maps.filter(row => reasons.has(result.index[row.mapId]?.identity));
            if (!final) result.maps = result.maps.filter(row => !reasons.has(result.index[row.mapId]?.identity));
            for (const key of reasons.keys()) {
              const entry = preparedEntries.get(key) || retained.get(key);
              session.discard(entry.directory);
              preparedEntries.delete(key);
              retained.delete(key);
            }
            for (const row of failures) {
              const key = result.index[row.mapId].identity;
              const reason = reasons.get(key);
              for (const dep of mapSources.get(row.filename))
                snapshots.delete(dep.hash);
              retainedNames.delete(row.filename);
              delete result.index[row.mapId];
              --result.selected;
              if (!final) {
                logger.warn('[pmjs] map preparation repair ' + row.filename + ': ' + reason);
                await prepareMap(row.filename, data.length, true);
                if (result.cancelled) break;
                continue;
              }
              retryMap(row, reason);
            }
          }
        });
      } else {
        for (const entry of entries) for (const source of entry.descriptor.sources)
          source.sourceIdentity = sourceDependencies.get(source.source).sourceIdentity;
        result.entries = entries;
      }
      result.retained = retainedNames.size;
      result.installed = Object.keys(result.index).length;
      result.maps.sort((a, b) => a.mapId - b.mapId);
      if (shouldCancel()) { result.cancelled = true; throw new Error('map preparation cancelled'); }
      if (!offline) native.assets.preparedMapIndex = result.index;
      report('cleanup', '', data.length, data.length);
      for (const entry of result.entries) for (const source of entry.descriptor.sources) {
        const hash = source.backingHash || source.sourceHash;
        snapshots.set(hash, source.snapshot);
        snapshotHashes.set(hash, source.sourceHash);
        const receipt = hash + ':' + encryptionSettingsHash;
        if (previousSnapshotReceipts[receipt] === source.sourceHash) encryptedSnapshots[receipt] = source.sourceHash;
      }
      const retainedKeys = [...keys];
      for (const snapshot of snapshots.values()) {
        const match = /^entries\/([^/]+)\//.exec(path.relative(cacheRoot, snapshot).split(path.sep).join('/'));
        if (match) retainedKeys.push(match[1]);
      }
      const hashes = [...snapshotHashes.values()];
      session.mapFiles = [...retainedKeys, ...hashes];
      session.mapDependencies = [...sharedDependencies];
      for (const [name, inputs] of mapSources)
        for (const input of inputs) session.mapDependencies.push({ ...input, owners: [name] });
      for (const [name, input] of Object.entries(mapInputs))
        session.store.saveMap(name, COMPILER_VERSION, input, compilations[input.compilationKey]);
      for (const [name, { input, tilesetId }] of declinedInputs)
        session.store.saveMap(name, COMPILER_VERSION, input, { tilesetId });
      session.store.finishMaps([...retainedNames, ...declinedInputs.keys(), ...Object.keys(mapInputs)], hashes, encryptedSnapshots);
      result.compilations = compilations;
      result.mapInputs = mapInputs;
    }
  } catch (error) {
    if (!offline) {
      native.assets.installTileSets && native.assets.installTileSets([]);
      native.assets.preparedMapIndex = {};
    }
    result.error = error.message;
    for (const row of result.maps) if (row.selected) { row.selected = false; row.reason = error.message; }
    result.selected = result.installed = 0; result.index = {};
    logger.warn('[pmjs] map preparation unavailable: '+error.message);
  } finally {
    native.assets?.releaseTileCache?.();
    result.fallback = result.error ? result.total : result.refused + result.retryMaps.length;
    result.durationMs = performance.now()-started;
  }
  return result;
}

module.exports = { prepareMapsPhase, validTileDescriptor, engineContract };
