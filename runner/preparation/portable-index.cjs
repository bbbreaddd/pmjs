'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { hasPathPrefix, astcSettings, validStorageDecision } = require('./asset-format.cjs');
const { COMPILER_VERSION } = require('./map-demand.cjs');
const { fileIdentity } = require('./files.cjs');

const identity = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function tilePlanBytes(plan) {
  const { width, height, rgbaCount, rCount, rgCount } = plan;
  const counts = [rgbaCount, rCount, rgCount];
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 16384) ||
      !counts.every(n => Number.isSafeInteger(n) && n >= 0)) return 0;
  const tiles = Math.ceil(width / 16) * Math.ceil(height / 16);
  const representatives = rgbaCount + rCount + rgCount;
  return representatives <= tiles ? (tiles + representatives) * 4 : 0;
}

function compressPortableTilePlan(descriptor) {
  const plan = descriptor?.filteredTilePlan;
  if (!plan) return descriptor;
  const expected = tilePlanBytes(plan);
  if (!expected) throw new Error('invalid generated filtered tile plan size');
  const raw = zlib.inflateSync(Buffer.from(plan.data, 'base64'), { maxOutputLength: expected });
  if (raw.length !== expected) throw new Error('invalid generated filtered tile plan length');
  const data = zlib.brotliCompressSync(raw, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 },
  }).toString('base64');
  if (data.length >= plan.data.length) return descriptor;
  return { ...descriptor, filteredTilePlan: { ...plan, encoding: 'brotli', data } };
}

function restorePortableTilePlan(descriptor) {
  const plan = descriptor?.filteredTilePlan;
  if (!plan || plan.encoding === undefined) return descriptor;
  const { encoding, ...legacyPlan } = plan;
  const expected = tilePlanBytes(plan);
  if (encoding === 'brotli' && expected && typeof plan.data === 'string') {
    try {
      const raw = zlib.brotliDecompressSync(Buffer.from(plan.data, 'base64'), { maxOutputLength: expected });
      if (raw.length === expected) {
        const data = zlib.deflateSync(raw, { level: 1 }).toString('base64');
        return { ...descriptor, filteredTilePlan: { ...legacyPlan, data } };
      }
    } catch {}
  }
  const { texturePlan: _, filteredTilePlan: __, ...rest } = descriptor;
  return rest;
}

function readAssetIndex(file) {
  if (!file) return null;
  let descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.size > 64n * 1024n * 1024n) return null;
    const contents = Buffer.allocUnsafe(Number(before.size));
    for (let offset = 0; offset < contents.length;) {
      const read = fs.readSync(descriptor, contents, offset, contents.length - offset, offset);
      if (!read) return null;
      offset += read;
    }
    const expected = fileIdentity(before);
    if (fileIdentity(fs.fstatSync(descriptor, { bigint: true })) !== expected ||
        fileIdentity(fs.statSync(file, { bigint: true })) !== expected) return null;
    return { contents, identity: { loader: 1, sha256: crypto.createHash('sha256').update(contents).digest('hex') } };
  } catch { return null; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function loadAssetIndex(file, native, options, contents) {
  try {
    contents ??= readAssetIndex(file)?.contents;
    if (!contents) return null;
    const index = JSON.parse(contents);
    if (![1, 2, 3].includes(index.schema) || index.kind !== 'pmjs-asset-index') return null;
    const policies = {};
    if (index.schema === 3 && Array.isArray(index.images)) {
      index.images = index.images.filter(record => record && typeof record.source === 'string').map(record => {
        policies[record.source] = record.settings || {};
        return { ...record.calculated, source: record.source };
      });
    } else {
      for (const record of Array.isArray(index.images) ? index.images : []) {
        if (!record || typeof record.source !== 'string') continue;
        policies[record.source] = {
          ...(index.astc ? { astc: index.astc } : {}),
          ...((index.losslessPrefixes || []).some(prefix => hasPathPrefix(record.source, prefix)) ? { lossless: true } : {}) };
      }
      for (const recipe of options.assetPreparation.recipes)
        policies[recipe.source] = { ...policies[recipe.source], recipe };
    }
    const legacy = index.schema === 1;
    const baseImages = (legacy || index.sections?.images === 1) &&
      Array.isArray(index.images) && index.images.length <= 100000 &&
      (index.schema === 3 || index.recipesIdentity === identity(options.assetPreparation.recipes) &&
        JSON.stringify(index.losslessPrefixes || []) === JSON.stringify(options.assetPreparation.losslessPrefixes || []) &&
        JSON.stringify(astcSettings(index.astc)) === JSON.stringify(astcSettings(options.assetPreparation.astc)));
    const procA = index.processor, procB = native.assets.preparationVersion;
    const processorExact = JSON.stringify(procA) === JSON.stringify(procB);
    const decoderCompatible = processorExact || Boolean(
      procA && procB && typeof procA.decoder === 'string' && procA.decoder === procB.decoder &&
      typeof procA.colorManagement === 'string' && procA.colorManagement === procB.colorManagement &&
      Number.isSafeInteger(procA.pageSize) && procA.pageSize === procB.pageSize);
    const pageCodecCompatible = (legacy || index.pageCodec === options.assetPreparation.pageCodec) &&
      (legacy || index.pageCodec !== 'lz4' || (typeof native.assets.preparationLz4Version === 'string' &&
        index.pageCodecVersion === native.assets.preparationLz4Version));
    const imageCompatible = baseImages && decoderCompatible;
    const imageOutputsCompatible = imageCompatible && processorExact && pageCodecCompatible;
    const imageNegativeCompatible = imageCompatible && processorExact;
    const imageStorageCompatible = index.sections?.imageStorage === 1 &&
      index.imageStorageVersion === native.assets.imageStorageVersion &&
      index.imageStorageVersion === 1 && decoderCompatible;
    const compilationCompatible = (legacy || index.sections?.mapCompilation === 1) &&
      index.maps?.compiler === COMPILER_VERSION;
    const tilesCompatible = (legacy || index.sections?.tileOutputs === 1) &&
      index.tileProcessor === native.assets.tilePreparationVersion &&
      index.width === options.width && index.height === options.height;
    return { ...index, policies, imageOutputsCompatible, imageNegativeCompatible,
      images: imageCompatible ? index.images.filter(record => record && typeof record.source === 'string')
        .flatMap(record => {
          const { storage, ...rest } = record;
          if (rest.descriptor === null && !imageNegativeCompatible) return [];
          if (!rest.resolvedSettings) {
            const astc = astcSettings(index.astc);
            const allowAstc = astc.enabled && !(index.losslessPrefixes || []).some(prefix => hasPathPrefix(record.source, prefix));
            rest.resolvedSettings = { allowPalettes: index.allowPalettes ?? true, allowAstc, astcQuality: allowAstc ? astc.quality : null, pageCodec: index.pageCodec || 'png' };
          }
          if (!imageOutputsCompatible) {
            rest.outputs = [];
            if (rest.descriptor?.texturePlan === 'none') {
              const { texturePlan: _, ...descriptorRest } = rest.descriptor;
              rest.descriptor = descriptorRest;
            }
          }
          if (!imageNegativeCompatible && rest.descriptor &&
              (rest.descriptor.texturePlan !== undefined || rest.descriptor.filteredTilePlan !== undefined)) {
            const { texturePlan: _, filteredTilePlan: __, ...descriptorRest } = rest.descriptor;
            rest.descriptor = descriptorRest;
          }
          if (imageNegativeCompatible && rest.descriptor?.filteredTilePlan?.encoding !== undefined)
            rest.descriptor = restorePortableTilePlan(rest.descriptor);
          return [imageStorageCompatible && validStorageDecision(storage) ? { ...rest, storage } : rest];
        }) : [],
      negativeHints: !legacy && index.sections?.negativeHints === 1 &&
        Array.isArray(index.negativeHints) && index.negativeHints.length <= 100000 ? index.negativeHints : [],
      maps: compilationCompatible ? { ...index.maps,
        entries: tilesCompatible && Array.isArray(index.maps.entries) ? index.maps.entries : [],
        negativeEntries: tilesCompatible && Array.isArray(index.maps.negativeEntries) ? index.maps.negativeEntries : [] } : null };
  } catch { return null; }
}

function assetIndexArtifacts(index) {
  if (!index || ![1, 2, 3].includes(index.schema) || index.kind !== 'pmjs-asset-index')
    throw new Error('Unsupported bundle asset index');
  if (!Array.isArray(index.images)) throw new Error('Invalid bundle asset index images');
  const imageOutputs = index.schema === 3
    ? index.images.map(record => record?.calculated?.outputs)
    : index.images.map(record => record?.outputs);
  if (imageOutputs.some(outputs => !Array.isArray(outputs)))
    throw new Error('Invalid bundle asset index images');
  const mapIndex = index.maps;
  if (mapIndex !== null && mapIndex !== undefined &&
      (!mapIndex || typeof mapIndex !== 'object' || Array.isArray(mapIndex)))
    throw new Error('Invalid bundle map index');
  const maps = mapIndex?.entries ?? [];
  if (!Array.isArray(maps) || maps.some(entry => !entry || !Array.isArray(entry.outputs)))
    throw new Error('Invalid bundle map entries');
  const outputs = [...imageOutputs.flat(), ...maps.flatMap(entry => entry.outputs)];
  if (outputs.some(page => !page || typeof page.path !== 'string' || typeof page.hash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(page.hash))) throw new Error('Invalid generated asset reference');
  return outputs.map(({ path: file, hash }) => ({ path: file, hash }));
}

module.exports = { readAssetIndex, loadAssetIndex, assetIndexArtifacts, compressPortableTilePlan };
