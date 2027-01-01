'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { CACHE_VERSION } = require('./asset-format.cjs');
const { encryptedMediaHeader, mediaHeader, decryptFile, encryptionSettings } = require('./encryption.cjs');
const { identity, hashFile, validatePreparedOutputs } = require('./media-cache.cjs');
const { installationReport } = require('./installation.cjs');

function supportsAudioViews({ native, preparationContext }) {
  return preparationContext !== 'offline' && typeof native.media?.installAudioViews === 'function';
}

async function registerAudioView(result, settings, source, logicalSource, file) {
  if (!settings.key || !settings.audio) throw new Error('cached decryption is unavailable');
  result.sourceBytes += (await fsp.stat(file)).size;
  result.audioViewEntries.push({ source, logicalSource, key: settings.key.toString('hex') });
}

function audioRecipe(input, indexOnly) {
  const { source, sourceHash, settings, extension, checkedSource, encryptionHash } = input;
  if (indexOnly) {
    const header = encryptedMediaHeader(checkedSource.header, settings.key, 'audio');
    if (!mediaHeader(header, extension)) throw new Error('decrypted media signature does not match encryption settings');
    return { decision: { source, sourceHash, recipe: null, encryptionSettingsSha256: encryptionHash,
      descriptor: null, workspaceConstrained: false, outputs: {} } };
  }
  const processor = 'audio-decryption-v1';
  return { ...input, audio: true, processor, key: identity({ processor, source, sourceHash, encryptionHash }) };
}

async function processAudio(job, stage, files, verifyHashes) {
  const { source, sourceHash, settings, extension, checkedSource, file, key, processor } = job;
  const decrypted = 'source' + extension;
  const output = await decryptFile(file, path.join(stage, decrypted), settings.key, extension, files, checkedSource.size);
  if (verifyHashes && await hashFile(file) !== sourceHash) throw new Error('source changed during audio preparation');
  const manifest = { version: CACHE_VERSION, key, source, sourceHash, processor, decrypted,
    descriptor: null, descriptorHash: identity(null), outputs: { [decrypted]: output.hash },
    dependencies: [{ source, hash: sourceHash }, { source: 'data/System.json', hash: settings.hash }],
    outcome: 'ordinary-choice' };
  if (!await validatePreparedOutputs(stage, manifest, files)) throw new Error('prepared output validation failed');
  return manifest;
}

async function rejectedAudioDependencies({ native, gameRoot, session }, source, settings) {
  const { files } = session;
  const resolve = name => native.assets.sourcePath ? native.assets.sourcePath(name) : path.join(gameRoot, name);
  const file = resolve(source);
  const systemFile = resolve('data/System.json');
  if (!file || !systemFile || files.receipts[systemFile]?.hash !== settings.hash) return;
  const checked = await files.inspect(file, 'source', { minimumHeaderBytes: 32 });
  // Audio views accept any supported signature regardless of the filename.
  let header;
  try { header = encryptedMediaHeader(checked.header, settings.key, 'audio'); }
  catch { /* A truncated or non-encrypted header also proves the refusal. */ }
  if (header && (mediaHeader(header, '.ogg') || mediaHeader(header, '.m4a'))) return;
  return [{ source, file, identity: files.receipts[file].identity, hash: checked.hash },
    { source: 'data/System.json', file: systemFile, identity: files.receipts[systemFile].identity, hash: settings.hash }];
}

async function installAudioViews(options, result, settings, reuseAudio) {
  const { native, gameRoot, session, logger = console } = options;
  const currentSettings = await encryptionSettings(native, gameRoot, session.files);
  if (currentSettings.error) throw currentSettings.error;
  if (currentSettings.hash !== settings.hash)
    throw new Error('audio encryption settings changed during preparation');
  const install = reuseAudio ? native.media.installAudioViewCatalog : native.media.installAudioViews;
  const audioReport = installationReport(install.call(native.media, result.audioViewEntries, true), 'audio views');
  result.audioViews = audioReport.accepted.length;
  if (result.audioViews + audioReport.rejected.length !== result.audioViewEntries.length)
    throw new Error('incomplete audio view installation report');
  if (!audioReport.rejected.length) return;
  const rejected = new Map(audioReport.rejected.map(item => [item.id.toLowerCase(), item.reason]));
  const accepted = [];
  for (const entry of result.audioViewEntries) {
    const { source } = entry;
    const reason = rejected.get(source.toLowerCase());
    if (!reason) { accepted.push(entry); continue; }
    const dependencies = await rejectedAudioDependencies(options, source, settings).catch(() => null);
    if (dependencies) result.ordinaryFailures.push({ source, reason, dependencies });
    else result.retryAudio.push(source);
    session.outcome('image:' + source, 'ordinary-failure', reason);
    logger.warn(`[pmjs] audio preparation fallback ${source}: ${reason}`);
  }
  if (accepted.length !== result.audioViews) throw new Error('invalid audio view rejection');
  result.audioViewEntries = accepted;
  result.failedFiles += audioReport.rejected.length;
  result.fallback += audioReport.rejected.length;
}

module.exports = { supportsAudioViews, registerAudioView, audioRecipe, processAudio, installAudioViews };
