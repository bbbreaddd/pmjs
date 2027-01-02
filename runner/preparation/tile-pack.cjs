'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { COMPILER_VERSION, geometryEstimate } = require('./map-demand.cjs');
const { checksum: identity } = require('./metadata.cjs');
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
async function validateEntry(directory, key, files, measureSync = (_, operation) => operation(), staged) {
  async function validate(manifest, reused) {
    if (manifest.key !== key || manifest.compiler !== COMPILER_VERSION ||
        manifest.descriptorHash !== measureSync('descriptorHash', () => identity(manifest.descriptor)) ||
        (manifest.descriptor ? !validTileDescriptor(manifest.descriptor) :
          manifest.outcome !== 'ordinary-choice' || !manifest.reasonCode) ||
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
    if (staged) return await validate(staged, false);
    return await files.validatedManifest(directory, validate);
  } catch (_) { return null; }
}

const portableRefusals = new Set(['no-visual-tile-demand', 'not-smaller', 'inexact-rectangle']);

async function packTiles({ filename, key, inputs, demand, dependencies, stage, files, native,
    width, height, tileProcessor, indexed, negative, portableAssetRoot, result }) {
  let outcome = 'generated';
  let descriptor, reason, reasonCode;
  const geometryBytes = geometryEstimate(demand, width, height);
  const missing = inputs.filter(input => !input.file);
  if (missing.length) {
    reasonCode = 'missing-tile-source';
    reason = 'missing tile source ' + missing.map(input => input.source).join(', ');
  } else if (inputs.every(input => !input.rectangles.length)) {
    reasonCode = 'no-visual-tile-demand';
    reason = 'no visual tile demand';
  } else if (geometryBytes >= await ordinaryUpperBound(inputs, demand.renderer, files)) {
    reasonCode = 'not-smaller';
    ++result.earlyRefusals;
  } else if (negative?.outcome === 'ordinary-choice' && portableRefusals.has(negative.reasonCode) &&
      typeof negative.reason === 'string') {
    ({ reasonCode, reason } = negative);
    ++result.indexedNegative;
  }
  if (!reasonCode && portableAssetRoot && indexed &&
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
  if (!reasonCode && !descriptor && indexed &&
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
  if (!reasonCode && !descriptor) {
    const processingStarted = performance.now();
    try { ++result.nativePacks; descriptor = await native.assets.processTiles(inputs, stage); }
    catch (error) {
      if (error.code !== 'PMJS_TILE_UNSUPPORTED' || !['tile-budget', 'inexact-rectangle'].includes(error.reasonCode)) throw error;
      reasonCode = error.reasonCode;
      reason = error.message;
    }
    finally { result.processingMs += performance.now() - processingStarted; }
  }
  if (descriptor && (!validTileDescriptor(descriptor) || descriptor.sources.length !== inputs.length)) throw new Error('invalid tile descriptor');
  const pageBytes = descriptor ? descriptor.pages.reduce((n, p) => n+p.width*p.height*4, 0) : 0;
  // Both straight and premultiplied pages are prewarmed. Retained CPU
  // geometry and four additional vertex attributes are included in admission.
  const metadataBytes = descriptor ? descriptor.sources.reduce((sum,source)=>sum+192+source.regions.length*36,256)+descriptor.pages.length*128 : 0;
  const ordinaryBytes = demand.renderer === 'mz' ? inputs.length*1024*1024*4 : descriptor?.ordinaryBytes || 0;
  const compactBytes = pageBytes*2+geometryBytes+metadataBytes;
  if (!reasonCode && compactBytes >= ordinaryBytes) reasonCode = 'not-smaller';
  if (reasonCode === 'not-smaller') reason = 'packed allocations and geometry are not smaller';
  if (reasonCode) {
    for (const page of descriptor?.pages || []) await fsp.rm(path.join(stage, page.path));
    descriptor = null;
  }
  const outputs = [];
  for (const page of descriptor ? descriptor.pages : []) outputs.push({ path: page.path, hash: await files.hash(path.join(stage, page.path), 'output') });
  return { filename, compiler: COMPILER_VERSION, processor: tileProcessor,
    dependencies: [...dependencies, ...inputs].map(input => ({ source: input.logical || input.source, hash: input.hash || input.sourceHash })),
    settings: { width, height }, outcome: descriptor ? outcome : 'ordinary-choice', key, descriptor, descriptorHash: identity(descriptor), outputs,
    reasonCode, reason, estimates: { pageBytes, geometryBytes, metadataBytes, ordinaryBytes, compactBytes } };
}

module.exports = { packTiles, validTileDescriptor, validateEntry, portableRefusals };
