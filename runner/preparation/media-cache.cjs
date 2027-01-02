'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { stable } = require('./metadata.cjs');
const { CACHE_VERSION, workspaceFits, validDescriptor, descriptorOutputs, pageHeaderMatches } = require('./asset-format.cjs');
const { mediaHeader } = require('./encryption.cjs');

function identity(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}
async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function needsPremultipliedSamplingProof(descriptor) {
  return descriptor?.halo >= 2 && descriptor.pages.length > 0 &&
    !descriptor.safeLinearTrimmedSampling && !descriptor.safePremultipliedLinearTrimmedSampling &&
    !descriptor.framePages && descriptor.cells.every(cell => cell.fill[3] === 0) &&
    descriptor.cells.some(cell => cell.fill[0] || cell.fill[1] || cell.fill[2]);
}

async function validatePreparedOutputs(directory, manifest, files, reused = false) {
  const outputs = [...descriptorOutputs(manifest.descriptor), ...(manifest.decrypted ? [{ path: manifest.decrypted }] : [])];
  return files.validateOutputs(directory, outputs, page => manifest.outputs[page.path], async (page, file, checked) => {
    if (reused && checked.reused) return true;
    let header = checked.header;
    if (!header) {
      const handle = await fsp.open(file, 'r');
      header = Buffer.alloc(page.path.endsWith('.pml4') || page.path.endsWith('.pmtx') ? 32 : 24);
      try { if ((await handle.read(header, 0, header.length, 0)).bytesRead !== header.length) return false; }
      finally { await handle.close(); }
    }
    if (page.path === manifest.decrypted) {
      return mediaHeader(header, path.extname(page.path));
    }
    return pageHeaderMatches(header, page, checked.size);
  });
}

function manifestMismatch(manifest, key, job) {
  if (manifest.version !== CACHE_VERSION) return 'format-changed';
  if (manifest.key !== key) return 'key-changed-unknown';
  if (manifest.sourceHash !== job.sourceHash) return 'source-changed';
  if (job.encrypted && !job.directEncryptedImage && manifest.decrypted !== 'source' + job.extension)
    return 'key-changed-unknown';
  if (manifest.descriptorHash !== identity(manifest.descriptor) ||
      (manifest.decrypted !== undefined && !/^source\.(png|ogg|m4a)$/.test(manifest.decrypted)) ||
      (manifest.descriptor !== null && (job.audio || !validDescriptor(manifest.descriptor))))
    return 'descriptor-invalid';
  const expected = descriptorOutputs(manifest.descriptor).length + (manifest.decrypted ? 1 : 0);
  if (!manifest.outputs || Object.keys(manifest.outputs).length !== expected) return 'output-missing';
}

async function lookupMedia(session, job, workspaceBytes, repair) {
  const { key, keyInputs, source, audio, settings, encrypted, selectionPolicy, indexed } = job;
  const { files } = session;
  async function read(candidate, directory = session.directory('entries', candidate)) {
    let missReason;
    try {
      const manifest = await files.validatedManifest(directory, async (value, reused) => {
        missReason = manifestMismatch(value, candidate, job);
        if (missReason) return false;
        if (!await validatePreparedOutputs(directory, value, files, reused)) missReason = 'output-invalid';
        return !missReason;
      });
      return manifest ? { directory, manifest } : { missReason: missReason || 'missing-entry' };
    } catch (error) {
      return { missReason: error.code === 'ENOENT' ? 'missing-entry' : 'descriptor-invalid' };
    }
  }

  let cached = await read(key);
  const upgrade = !repair && cached.missReason === 'missing-entry';
  if (audio) {
    if (!upgrade) return cached;
    for (const name of session.store.consumers(source)) {
      if (!name.startsWith('entries/')) continue;
      const directory = path.join(session.root, name);
      const legacy = session.readManifest(directory);
      if (legacy?.source !== source || legacy.key === key || !legacy.processor?.processor ||
          !legacy.dependencies?.some(dep => dep.source === 'data/System.json' && dep.hash === settings.hash)) continue;
      const prior = await read(legacy.key, directory);
      if (prior.manifest) return prior;
    }
    return cached;
  }

  if (upgrade && encrypted) {
    for (const settingsHash of [settings.hash, settings.mediaHash]) {
      const prior = await read(identity({ ...keyInputs, encryption: { version: 1, settingsHash } }));
      if (prior.manifest) { cached = prior; break; }
    }
  }
  if (upgrade && !cached.manifest && !selectionPolicy && !indexed?.selection &&
      keyInputs.processorIdentity.processor === 'images-v28-premultiplied-trimmed-astcenc4.7') {
    const processorIdentity = { ...keyInputs.processorIdentity, processor: 'images-v27-auto-texture-chunks-astcenc4.7' };
    const prior = await read(identity({ ...keyInputs, processorIdentity }));
    if (prior.manifest && needsPremultipliedSamplingProof(prior.manifest.descriptor))
      return { ...cached, previousLayout: prior.manifest };
    if (prior.manifest) cached = prior;
  }
  if (cached.manifest?.workspaceConstrained && !workspaceFits(cached.manifest.workspaceBytes || 0, workspaceBytes))
    return { missReason: 'workspace-upgrade', fallbackEntry: cached };
  return cached;
}

module.exports = { lookupMedia, validatePreparedOutputs, identity, hashFile, needsPremultipliedSamplingProof };
