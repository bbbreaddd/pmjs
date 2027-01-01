'use strict';

const { loadPackedCache } = require('./packed-cache.cjs');

function installationReport(value, operation) {
  if (!value || !Array.isArray(value.accepted) || !Array.isArray(value.rejected))
    throw new Error('invalid ' + operation + ' installation report');
  return value;
}

function installBatch(assets, kind, batch, mode) {
  const catalog = mode === 'catalog';
  const installer = kind === 'maps'
    ? catalog ? assets.installTileSetCatalog : assets.installTileSets
    : catalog ? assets.installPreparedCatalog : assets.installPrepared;
  const report = installationReport(installer.call(assets, batch, !catalog, true, mode === 'append'),
    kind === 'maps' ? 'tile sets' : catalog ? 'image catalog' : 'prepared images');
  if (report.accepted.length + report.rejected.length !== batch.length)
    throw new Error('incomplete ' + kind + ' installation report');
  return report;
}

async function installResources({ assets, kind, entries, retained, result, shouldCancel, beforeInstall, onRejected }) {
  const identity = kind === 'maps' ? entry => entry.identity : entry => entry.source;
  const installed = [];
  const timings = result.timings ||= {};
  function install(batch, mode) {
    const started = performance.now();
    const report = installBatch(assets, kind, batch, mode);
    const timing = timings.nativeInstallation ||= { calls: 0, durationMs: 0 };
    ++timing.calls;
    timing.durationMs += performance.now() - started;
    if (report.timings && kind === 'maps') {
      const { convertedEntries, conversionMs, validationMs } = report.timings;
      for (const [name, durationMs] of [['nativeConversion', conversionMs], ['nativeValidation', validationMs]]) {
        const item = timings[name] ||= { calls: 0, durationMs: 0 };
        item.calls += convertedEntries;
        item.durationMs += durationMs;
      }
    }
    const accepted = new Set(report.accepted);
    for (const entry of batch) if (accepted.has(identity(entry))) installed.push(entry);
    return report.rejected;
  }

  let rejected = [];
  for (let attempt = 0; attempt < 2; ++attempt) {
    const batch = entries.splice(0);
    rejected = await beforeInstall(batch, attempt) || [];
    if (!attempt && retained.length) {
      rejected.push(...install(retained, 'catalog'));
      result.retained = installed.length;
    }
    if (batch.length || (!attempt && !retained.length))
      rejected.push(...install(batch, attempt || retained.length ? 'append' : 'replace'));
    if (!rejected.length || shouldCancel()) break;
    await onRejected(rejected, attempt === 1);
    if (attempt === 1 || shouldCancel()) break;
  }
  result.entries = installed;
  result.installed = installed.length;
  result.activation = { accepted: installed.map(identity), rejected };
}

async function installStorage(assets, entries, catalog = false) {
  const install = catalog && assets.installImageStorageCatalog || assets.installImageStorage;
  if (!install) return entries;
  const report = installationReport(await install.call(assets, entries, true), 'image storage');
  if (report.accepted.length + report.rejected.length !== entries.length)
    throw new Error('incomplete image storage installation report');
  if (!report.rejected.length) return entries;
  const accepted = new Set(report.accepted);
  return entries.filter(entry => {
    if (accepted.has(entry.source)) return true;
    if (catalog && (!entry.sourceIdentity || assets.sourceIdentity?.(entry.source) !== entry.sourceIdentity))
      throw new Error('storage catalog source changed');
    return false;
  });
}

async function mountDerived(native, data, root, options, sources) {
  const { needsImages, relocated, checks: { rebind } } = sources;
  if (options.images === false) native.assets.installPackedFiles?.([]);
  const packed = options.images === false ? new Map() : await loadPackedCache(root, native, options.logger || console);
  if (!packed || packed.damagedPacks?.length || data.packedImages !== (packed.size > 0))
    throw new Error('packed image catalog changed');
  for (const entry of relocated && !needsImages ? data.derived : []) {
    await rebind(entry, entry.sourceHash);
    const settings = { source: 'data/System.json', sourceIdentity: entry.settingsIdentity };
    await rebind(settings, entry.settingsHash);
    entry.settingsIdentity = settings.sourceIdentity;
  }
  // The image phase validates materialized outputs and installs the current
  // aliases. Never mount an obsolete alias while rediscovering its source.
  if (needsImages) native.assets.installDecrypted?.([]);
  else {
    const derived = installationReport(await native.assets.installDerivedCatalog(data.derived, false, true), 'derived catalog');
    if (derived.rejected.length || derived.accepted.length !== data.derived.length) throw new Error('derived catalog rejected');
  }
  return packed;
}

async function installCatalog(options, data, sections, plan, timings, finishPhase) {
  const { needsImages, needsMaps, relocated, rebind } = plan;
  const { native } = options;
  let installedImages = 0;
  if (sections) {
    if (relocated) {
      const report = { identities: Object.create(null) };
      installedImages = native.assets.installBinaryCatalog(sections.entries, sections.tiles, report);
      if (report.bytes === undefined) throw new Error('missing catalog relocation report');
      sections.bindings = report.identities;
      plan.dependencyHashes.files += Object.keys(report.identities).length;
      plan.dependencyHashes.bytes += report.bytes;
    } else installedImages = native.assets.installBinaryCatalog(sections.entries, sections.tiles);
    if (installedImages !== sections.entries.readUInt32LE()) throw new Error('binary catalog rejected');
    finishPhase('binaryInstall');
    native.assets.preparedMapIndex = data.mapIndex;
  }
  if (!needsImages) {
    if (!sections) {
      for (const entry of relocated ? data.entries : []) await rebind(entry, entry.backingHash);
      finishPhase('imageRebind');
      const images = installBatch(native.assets, 'images', data.entries, 'catalog');
      if (images.rejected.length || images.accepted.length !== data.entries.length) throw new Error('image catalog rejected');
      finishPhase('preparedImageInstall');
      if (images.timings) timings.preparedImageNative = images.timings;
      installedImages = images.accepted.length;
    }
    if (relocated) for (const entry of data.storage) await rebind(entry, entry.backingHash);
    data.storage = await installStorage(native.assets, data.storage, true);
    finishPhase('imageStorageInstall');
    const installAudioCatalog = native.media?.installAudioViewCatalog || native.media?.installAudioViews;
    if (installAudioCatalog) {
      const audio = installationReport(installAudioCatalog.call(native.media, data.audio, true), 'audio views');
      if (audio.rejected.length || audio.accepted.length !== data.audio.length) throw new Error('audio catalog rejected');
      if (audio.timings) timings.audioViewNative = audio.timings;
    }
    finishPhase('audioViewInstall');
  }
  if (!sections && options.maps && (!needsMaps || plan.mapChanges)) {
    const bindings = new Map();
    const retained = plan.mapChanges && new Set(Object.entries(data.mapIndex)
      .filter(([id]) => !plan.mapChanges.has('Map' + id.padStart(3, '0') + '.json'))
      .map(([, entry]) => entry.identity));
    for (const entry of relocated ? data.tiles : []) for (const source of entry.descriptor.sources) {
      if (retained && !retained.has(entry.identity)) continue;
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
    if (needsMaps) return installedImages;
    const tiles = installBatch(native.assets, 'maps', data.tiles, 'catalog');
    if (tiles.rejected.length || tiles.accepted.length !== data.tiles.length) throw new Error('tile catalog rejected');
    native.assets.preparedMapIndex = data.mapIndex;
    finishPhase('tileInstall');
  }
  return installedImages;
}

module.exports = { installationReport, installResources, installStorage, mountDerived, installCatalog };
