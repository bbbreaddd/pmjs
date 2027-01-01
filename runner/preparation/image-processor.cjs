'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { validatePreparedOutputs, identity, hashFile, needsPremultipliedSamplingProof } = require('./media-cache.cjs');
const { automaticRecipe } = require('./recipes/image.cjs');
const { CACHE_VERSION, workspaceFits, maxWorkspaceBytes, HASH, PNG, hasPathPrefix,
  astcSettings, validRecipes, validDescriptor,
  descriptorOutputs, portableImagePath, pageHeaderMatches } = require('./asset-format.cjs');
const { mediaHeader, encryptedMediaHeader, decryptFile } = require('./encryption.cjs');

function validSelection({selection, descriptor, recipe}) {
  if (recipe?.crop || recipe?.backdrop || recipe?.framePages) return false;
  if (selection.kind === 'ordinary') return descriptor === null && selection.grid === undefined;
  if (!descriptor || descriptor.compression || descriptor.framePages || descriptor.textureArtifact ||
      descriptor.pages?.length !== 1 || !Array.isArray(selection.grid) || selection.grid.length !== 2) return false;
  const [columns, rows] = selection.grid;
  if (selection.kind === 'whole') return !!recipe && columns === 1 && rows === 1;
  return !recipe && selection.kind === 'cells' && Number.isInteger(columns) && columns > 0 && columns <= 5 &&
    Number.isInteger(rows) && rows > 0 && (rows === 1 || columns === 5) &&
    descriptor.width === columns * 192 && descriptor.height === rows * 192;
}

function compatiblePortableImage(record, input, recipe, explicitRecipe, resolved, options) {
  const { portableIndex, workspaceBytes = maxWorkspaceBytes } = options;
  const { descriptor, resolvedSettings: stored, encryptionSettingsSha256 } = record;
  if (record.sourceHash !== input.sourceHash || identity(record.recipe) !== identity(recipe || null)) return false;
  if (input.encrypted) {
    const { encryptionHash, settings } = input;
    if (![encryptionHash, settings.mediaHash, settings.hash].includes(encryptionSettingsSha256)) return false;
  } else if (encryptionSettingsSha256 !== null) return false;

  if (record.selection && (explicitRecipe || portableIndex.imageOutputsCompatible !== true ||
      stored?.pageCodec !== resolved.pageCodec || !validSelection(record))) return false;
  if (record.workspaceConstrained === true || descriptor?.workspaceConstrained === true) {
    if (!Number.isSafeInteger(stored?.workspaceBytes) || !workspaceFits(stored.workspaceBytes, workspaceBytes)) return false;
  }
  if (stored && (stored.allowPalettes !== resolved.allowPalettes || stored.allowAstc !== resolved.allowAstc ||
      stored.astcQuality !== resolved.astcQuality)) return false;
  if (descriptor === null)
    return portableIndex?.imageNegativeCompatible !== false && Array.isArray(record.outputs) && !record.outputs.length;
  return validDescriptor(descriptor);
}

async function resolveImage(input, context, repair) {
  const { source, logicalSource, sourceHash, encrypted, extension, file, checkedSource, settings, encryptionHash } = input;
  const { automaticRecipes, frames, recipeMap, indexedImages, policy: imagePolicy, options } = context;
  const { native, portableIndex, selector, pictureGrids, preparationContext } = options;
  const { imageProcessor: processorIdentity, pageCodec, astc, losslessPrefixes, allowPalettes, policyOverrides } = imagePolicy;
  const offline = preparationContext === 'offline';
  const policy = portableIndex?.policies?.[source] || {};
  if (typeof policy !== 'object' || Array.isArray(policy) ||
      policy.lossless !== undefined && typeof policy.lossless !== 'boolean') throw new Error('invalid image policy');
  if (policy.astc !== undefined) astcSettings(policy.astc);
  if (policy.recipe !== undefined && (!policy.recipe || typeof policy.recipe !== 'object' || Array.isArray(policy.recipe)))
    throw new Error('invalid explicit image recipe');
  const explicitRecipe = recipeMap.get(logicalSource.toLowerCase());
  const indexedRecipe = policy.inferredRecipe && policy.recipe?.sourceHash !== sourceHash ? null : policy.recipe;
  let recipe = policyOverrides.recipes && explicitRecipe ? explicitRecipe : indexedRecipe || explicitRecipe;
  if (recipe) { recipe = { ...recipe, source: logicalSource, sourceHash }; validRecipes([recipe]); }
  const pictureGrid = policy.skipFilenameHash === sourceHash ? null : pictureGrids?.get(logicalSource.toLowerCase());
  let decryptedHeader;
  let validEncryptedPng = false;
  let encryptedJpeg = false;
  if (encrypted && extension === '.png') {
    try { decryptedHeader = encryptedMediaHeader(checkedSource.header, settings.key); }
    catch (error) {
      if (checkedSource.deferred) return null; // Recheck the file before recording a refusal.
      error.code = 'PMJS_IMAGE_DECODE';
      throw error;
    }
    validEncryptedPng = decryptedHeader.subarray(0, 8).equals(PNG);
    encryptedJpeg = !validEncryptedPng && mediaHeader(decryptedHeader, '.png');
  }
  if (!recipe && (!encrypted || validEncryptedPng))
    recipe = await automaticRecipe(file, logicalSource, sourceHash, decryptedHeader || checkedSource.header, frames,
      { pictureGrid, olivia: automaticRecipes.olivia });
  const directEncryptedImage = native.assets.encryptedImagePreparation === true && encrypted && extension === '.png' && validEncryptedPng;
  const imageAstc = astcSettings(policyOverrides.astc ? astc : policy.astc || astc);
  const lossless = policyOverrides.losslessPrefixes
    ? losslessPrefixes.some(prefix => hasPathPrefix(logicalSource, prefix))
    : policy.lossless ?? losslessPrefixes.some(prefix => hasPathPrefix(logicalSource, prefix));
  const allowAstc = imageAstc.enabled && !lossless;
  const keyInputs = { version: CACHE_VERSION, processorIdentity, sourceHash, source, recipe: recipe || null, allowAstc, allowPalettes,
    automaticRecipes: { version: automaticRecipes.version, frame: frames.get(logicalSource.toLowerCase()) },
    astcQuality: allowAstc ? imageAstc.quality : null,
    ...(encrypted ? { encryption: { version: 1, settingsHash: encryptionHash }, characterLayout: 'mz-standard-v1',
      ...(directEncryptedImage ? { encryptedView: 1 } : {}), ...(encryptedJpeg ? { ordinaryJpeg: true } : {}) } : {}) };
  const selectionPolicy = offline && selector && !explicitRecipe && !allowAstc &&
    extension === '.png' && !encryptedJpeg && (!encrypted || directEncryptedImage) &&
    !recipe?.crop && !recipe?.backdrop && !recipe?.framePages
    ? selector.identity(logicalSource.toLowerCase(), pictureGrid) : null;
  if (selectionPolicy) keyInputs.selectionPolicy = selectionPolicy;
  const resolvedSettings = { allowPalettes, allowAstc, astcQuality: keyInputs.astcQuality, pageCodec };
  const indexed = !encryptedJpeg && !repair && indexedImages.get(source)?.find(record =>
    compatiblePortableImage(record, input, recipe, explicitRecipe, resolvedSettings, options));
  if (indexed?.selection) {
    keyInputs.selection = indexed.selection;
    if (indexed.descriptor) keyInputs.layout = identity(indexed.descriptor);
  }
  const portableSettings = { astc: imageAstc, lossless };
  if (explicitRecipe) portableSettings.recipe = explicitRecipe;
  else if (pictureGrid === null) portableSettings.skipFilenameHash = sourceHash;
  else if (pictureGrid && recipe) {
    portableSettings.recipe = recipe;
    portableSettings.inferredRecipe = true;
  }
  return { ...input, recipe, key: identity(keyInputs), keyInputs, selectionPolicy, indexed, directEncryptedImage,
    resolvedSettings, portableSettings, decryptedHeader, encryptedJpeg, checkRecipe: !!(explicitRecipe || policy.recipe) };
}

async function processImage(job, stage, { options, policy, result, cancelled, files, previousLayout }) {
  const { source, logicalSource, sourceHash, encrypted, extension, file, checkedSource, settings, key,
    selectionPolicy, directEncryptedImage, decryptedHeader, encryptedJpeg, checkRecipe, recipe } = job;
  const { allowAstc, allowPalettes, pageCodec } = job.resolvedSettings;
  const { astc: imageAstc } = job.portableSettings;
  const indexed = job.indexed || (previousLayout && { descriptor: previousLayout.descriptor });
  const { native, portableIndex, portableAssetRoot, selector, preparationContext, workspaceBytes = maxWorkspaceBytes, verifyHashes } = options;
  const offline = preparationContext === 'offline';
  const { imageProcessor: processorIdentity } = policy;
  const decrypted = encrypted && !directEncryptedImage ? 'source' + extension : undefined;
  let input = file;
  if (decrypted) {
    input = path.join(stage, decrypted);
    await decryptFile(file, input, settings.key, extension, files, checkedSource.size);
  }
  if (cancelled()) return;
  let selection, comparisons;
  let descriptor = null, copied = false, processorWorkspaceConstrained = false;
  const indexedFallback = indexed?.descriptor === null;
  if (indexedFallback) ++result.indexedNegative;
  const indexedDescriptor = indexed?.descriptor;
  if (indexedDescriptor && portableIndex?.imageOutputsCompatible !== false &&
      (indexedDescriptor.compression === 'astc-4x4' || indexedDescriptor.pages.every(p => p.path.endsWith(pageCodec === 'lz4' ? '.pml4' : '.png'))) &&
      (!(indexedDescriptor.framePages || needsPremultipliedSamplingProof(indexedDescriptor)) || !native.assets.preparationVersion ||
        portableIndex?.processor && identity(portableIndex.processor) === identity(native.assets.preparationVersion)) &&
      portableAssetRoot && Array.isArray(indexed.outputs) &&
      indexed.outputs.length === descriptorOutputs(indexed.descriptor).length) {
    const pages = descriptorOutputs(indexed.descriptor);
    try {
      for (let i = 0; i < pages.length; ++i) {
        const item = indexed.outputs[i];
        if (typeof item?.path !== 'string' || !HASH.test(item.hash) ||
            item.path !== portableImagePath(item.path.split('/')[2], pages[i].path)) throw new Error('invalid indexed page');
        const candidate = path.join(portableAssetRoot, item.path);
        const checked = await files.copyVerified(candidate, path.join(stage, pages[i].path), item.hash);
        if (!pageHeaderMatches(checked.header, pages[i], checked.size))
          throw new Error('indexed page header differs');
      }
      descriptor = indexed.descriptor;
      copied = true;
      if (pages.length) ++result.indexedPageCopies;
      else ++result.indexedZeroPage;
    } catch (_) {
      for (const page of pages) await fsp.rm(path.join(stage, page.path), { force: true });
    }
  }
  if (recipe && checkRecipe) {
    const header = directEncryptedImage ? decryptedHeader : (await files.inspect(input, 'source')).header;
    if (header?.length >= 24 && header.subarray(0, 8).equals(PNG)) {
      const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
      const [columns, rows] = recipe.grid;
      if (width % columns || height % rows || recipe.crop &&
          (recipe.crop[0] + recipe.crop[2] > width / columns || recipe.crop[1] + recipe.crop[3] > height / rows))
        throw new Error('explicit image recipe is not applicable to the current dimensions');
    }
  }
  if (!copied && !indexedFallback && extension === '.png' && !encryptedJpeg) {
    if (indexed) ++result.indexedLayoutAttempts;
    else ++result.unindexedProcessed;
    const processingStarted = performance.now();
    try {
      const options = { workspaceBytes, allowPalettes, allowAstc, astcQuality: imageAstc.quality,
        ...(pageCodec === 'lz4' ? { pageCodec } : {}), ...(indexed?.storage ? { storage: indexed.storage } : {}),
        ...(offline ? { exportFilteredTilePlan: true } : {}),
        ...(directEncryptedImage ? { encryptionKey: settings.key } : {}) };
      if (selectionPolicy) {
        ({ descriptor, selection, comparisons } = await selector.choose({ source, logicalSource, sourceHash,
          recipe, stage, input, options, policy: selectionPolicy, cancelled }));
      } else {
        const effective = indexed?.selection?.grid
          ? { source: logicalSource, sourceHash, grid: indexed.selection.grid } : recipe;
        descriptor = await native.assets.processImage(source, stage, effective || null, input,
          ...(native.assets.preparationWorkspaceVersion === 1
            ? [indexed?.descriptor || null, options] : indexed ? [indexed.descriptor] : []));
      }
      if (descriptor?.resultVersion === 1 && descriptor.workspaceConstrained === true && descriptor.descriptor === null) {
        processorWorkspaceConstrained = true;
        descriptor = null;
      }
    }
    finally { result.processingMs += performance.now() - processingStarted; }
  }
  if (cancelled()) return;
  if (descriptor?.compression && !allowAstc) throw new Error('lossless image policy forbids compressed output');
  if (descriptor !== null && !validDescriptor(descriptor)) throw new Error('processor returned invalid logical image descriptor');
  if (!descriptor?.compression && descriptor?.pages.some(p => !p.path.endsWith(pageCodec === 'lz4' ? '.pml4' : '.png')))
    throw new Error('processor returned a different page codec');
  // Ordinary boot assumes game assets remain unchanged while preparing.
  if (verifyHashes && await hashFile(file) !== sourceHash) throw new Error('source changed during image preparation');
  const outputs = {};
  if (decrypted) outputs[decrypted] = await files.hash(input);
  for (const page of descriptorOutputs(descriptor)) outputs[page.path] = await files.hash(path.join(stage, page.path), 'output');
  // Cache entries are disposable and hash-validated; locks, leases and indexes still flush.
  const workspaceConstrained = descriptor?.workspaceConstrained === true ||
    indexed?.workspaceConstrained === true || indexed?.descriptor?.workspaceConstrained === true || processorWorkspaceConstrained;
  const constrainedWorkspaceBytes = descriptor?.workspaceConstrained === true || processorWorkspaceConstrained ? workspaceBytes :
    indexed?.resolvedSettings?.workspaceBytes;
  const manifest = { version: CACHE_VERSION, key, source, sourceHash, descriptor, descriptorHash: identity(descriptor), outputs,
    ...(selection ? { selection } : {}), ...(comparisons ? { comparisons } : {}),
    ...(decrypted ? { decrypted } : {}),
    workspaceConstrained,
    ...(workspaceConstrained ? { workspaceBytes: constrainedWorkspaceBytes ?? workspaceBytes } : {}),
    settings: { recipe, allowAstc, astcQuality: imageAstc.quality }, processor: processorIdentity,
    dependencies: [{ source, hash: sourceHash }, ...(encrypted ? [{ source: 'data/System.json', hash: settings.hash }] : [])],
    outcome: descriptor ? copied ? 'reused-package' : 'generated' : 'ordinary-choice' };
  if (!await validatePreparedOutputs(stage, manifest, files)) throw new Error('prepared output validation failed');
  return manifest;
}

module.exports = { resolveImage, processImage };
