'use strict';

const CACHE_VERSION = 1;
const PROCESSOR_IDENTITY = { processor: 'images-v16-color-managed-astcenc4.7', decoder: 'png-rgba-color-v2', colorManagement: 'none', pageSize: 2048 };
const HASH = /^[a-f0-9]{64}$/;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function imagePolicy(options) {
  const { native, astc, recipes, losslessPrefixes, allowPalettes = false, pageCodec = 'lz4' } = options;
  const processor = options.processorIdentity || native?.assets?.preparationVersion || PROCESSOR_IDENTITY;
  return {
    imageProcessor: pageCodec === 'lz4' ? { ...processor, pageCodec: native?.assets?.preparationLz4Version } : processor,
    pageCodec, allowPalettes, recipes: recipes || [],
    astc: astcSettings(astc), losslessPrefixes: validLosslessPrefixes(losslessPrefixes || []),
    policyOverrides: options.policyOverrides || { astc: astc !== undefined,
      losslessPrefixes: losslessPrefixes !== undefined, recipes: recipes !== undefined }
  };
}

const maxWorkspaceBytes = 256 * 1024 * 1024;
function workspaceFits(limit, requested = maxWorkspaceBytes) {
  return limit == null || requested <= limit;
}

function hasPathPrefix(source, prefix) {
  return typeof source === 'string' && source.toLowerCase().startsWith(prefix.toLowerCase());
}
function validLosslessPrefixes(value = []) {
  if (!Array.isArray(value) || value.some(prefix => {
    if (typeof prefix !== 'string' || !hasPathPrefix(prefix, 'img/') || prefix.includes('\\') || prefix.includes('\0')) return true;
    const parts = (prefix.endsWith('/') ? prefix.slice(0, -1) : prefix).split('/');
    return parts.some(part => !part || part === '.' || part === '..');
  })) throw new Error('assetPreparation.losslessPrefixes must contain safe image path prefixes');
  return value.slice();
}
function astcSettings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (value.enabled !== undefined && typeof value.enabled !== 'boolean') ||
      (value.quality !== undefined && !['fast', 'medium', 'thorough'].includes(value.quality)))
    throw new Error('assetPreparation.astc requires a boolean enabled and quality fast, medium or thorough');
  return { enabled: value.enabled ?? false, quality: value.quality ?? 'medium' };
}
function safeSource(source) {
  return typeof source === 'string' && hasPathPrefix(source, 'img/') &&
    !source.includes('\\') && !source.includes('\0') &&
    source.split('/').every(part => part && part !== '.' && part !== '..') && /\.png$/i.test(source);
}
function pageHeaderMatches(header, page, size) {
  if (page.path === 'texture.pmtx') return header?.length >= 28 && header.subarray(0, 4).toString() === 'PMTX' &&
    header.readUInt32LE(4) === 1 && header.readUInt32LE(12) === page.width && header.readUInt32LE(16) === page.height;
  if (page.path.endsWith('.astc')) {
    const dimension = offset => header.readUIntLE(offset, 3);
    return header.length >= 16 && header.readUInt32LE(0) === 0x5ca1ab13 &&
      header[4] === 4 && header[5] === 4 && header[6] === 1 && dimension(7) === page.width &&
      dimension(10) === page.height && dimension(13) === 1 &&
      size === 16 + Math.ceil(page.width / 4) * Math.ceil(page.height / 4) * 16;
  }
  if (page.path.endsWith('.pml4')) {
    if (!header || header.length < 32) return false;
    const version = header.readUInt32LE(4), width = header.readUInt32LE(8), height = header.readUInt32LE(12);
    const decoded = header.readUInt32LE(16), length = header.readUInt32LE(20), count = width * height;
    return header.toString('ascii', 0, 4) === 'PML4' && [1, 2, 3].includes(version) &&
      width === page.width && height === page.height &&
      (version === 1 ? decoded === count * 4 :
        version === 2 ? decoded >= 8 && decoded <= count * 4 :
          decoded >= count + 8 && decoded <= count + 1028) &&
      length > 0 && length === size - 32;
  }
  return header.length >= 24 && header.subarray(0, 8).equals(PNG) &&
    header.readUInt32BE(16) === page.width && header.readUInt32BE(20) === page.height;
}
function validRecipes(value) {
  if (!Array.isArray(value)) throw new Error('asset recipes must be an array');
  const sources = new Set();
  for (const recipe of value) {
    const key = typeof recipe?.source === 'string' ? recipe.source.toLowerCase() : '';
    if (!recipe || !safeSource(recipe.source) || !HASH.test(recipe.sourceHash) || sources.has(key)) {
      throw new Error('asset recipes require unique safe image paths and SHA-256 sourceHash');
    }
    sources.add(key);
    if (!Array.isArray(recipe.grid) || recipe.grid.length !== 2 ||
        !recipe.grid.every(n => Number.isSafeInteger(n) && n > 0) || recipe.grid[0] * recipe.grid[1] > 4096) {
      throw new Error(`invalid asset recipe grid: ${recipe.source}`);
    }
    if (recipe.crop !== undefined && (!Array.isArray(recipe.crop) || recipe.crop.length !== 4 ||
        !recipe.crop.every(n => Number.isSafeInteger(n) && n >= 0) || !recipe.crop[2] || !recipe.crop[3])) {
      throw new Error(`invalid asset recipe crop: ${recipe.source}`);
    }
    if (recipe.framePages !== undefined && typeof recipe.framePages !== 'boolean') throw new Error(`invalid frame pages recipe: ${recipe.source}`);
    if (recipe.backdrop !== undefined && !rgba(recipe.backdrop)) throw new Error(`invalid asset recipe backdrop: ${recipe.source}`);
  }
  return value;
}
function rgba(value) {
  return Array.isArray(value) && value.length === 4 && value.every(n => Number.isInteger(n) && n >= 0 && n <= 255);
}
function rect(value, positive = true) {
  return Array.isArray(value) && value.length === 4 && value.every(n => Number.isSafeInteger(n) && n >= 0) &&
    (positive ? value[2] > 0 && value[3] > 0 : true);
}
function validStorageDecision(value) {
  return value && value.version === 1 &&
    [value.width, value.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 16384) &&
    [0, 8, 16].includes(value.paletteBits) && [1, 2, 4].includes(value.channels) &&
    (value.sourceChannels === undefined || [1, 2, 4].includes(value.sourceChannels)) &&
    Array.isArray(value.source) && value.source.length === 4 &&
    value.source.every(n => Number.isInteger(n) && n >= 0 && n < 4) &&
    Array.isArray(value.swizzle) && value.swizzle.length === 4 &&
    value.swizzle.every(n => Number.isInteger(n) && (n >= 0 && n < value.channels || n === 4 || n === 5)) &&
    (!value.paletteBits || value.channels === 4) &&
    (value.pixelFactsVersion === undefined || value.pixelFactsVersion === 1 &&
      typeof value.opaque === 'boolean' && typeof value.allZero === 'boolean' &&
      !(value.opaque && value.allZero));
}

function portableImagePath(key, name) {
  if (!HASH.test(key) || !/^(?:page-\d+\.(?:png|pml4|astc)|texture\.pmtx)$/.test(name))
    throw new Error('invalid portable image path');
  return 'assets/images/' + key + '/' + name;
}

function descriptorOutputs(d) {
  return d ? [...d.pages, ...(d.textureArtifact ? [{ path: d.textureArtifact, width: d.width, height: d.height }] : [])] : [];
}
function validDescriptor(d) {
  if (!d || d.version !== 1 || !Number.isSafeInteger(d.width) || !Number.isSafeInteger(d.height) ||
      d.width < 1 || d.height < 1 || d.width > 16384 || d.height > 16384 || d.width * d.height > 33554432 || !Array.isArray(d.pages) || !Array.isArray(d.cells) || d.pages.length > 4096 || d.cells.length > 4096) return false;
  if (d.workspaceConstrained !== undefined && typeof d.workspaceConstrained !== 'boolean') return false;
  if (d.compression !== undefined) {
    return d.compression === 'astc-4x4' && d.width <= 8192 && d.height <= 8192 &&
      d.width * d.height <= 32 * 1024 * 1024 && d.halo === 1 && d.uniform === undefined &&
      d.blockGrid === undefined && d.cells.length === 0 && [1, 2].includes(d.pages.length) &&
      d.pages.every((p, i) => p && p.path === `page-${i}.astc` && p.width === d.width && p.height === d.height);
  }
  if (d.uniform !== undefined && !rgba(d.uniform)) return false;
  if (d.halo !== undefined && (!Number.isInteger(d.halo) || d.halo < 1 || d.halo > 2048)) return false;
  if (d.textureArtifact !== undefined && (d.textureArtifact !== 'texture.pmtx' || d.framePages !== true || d.uniform !== undefined || d.compression !== undefined)) return false;
  if (d.texturePlan !== undefined && !['none', 'dense8', 'dense16', 'sparse16', 'sparse24', 'filteredTiles'].includes(d.texturePlan)) return false;
  if (d.filteredTilePlan !== undefined) {
    const p = d.filteredTilePlan;
    if (!p || typeof p !== 'object' || !Number.isSafeInteger(p.width) || !Number.isSafeInteger(p.height) ||
        p.width !== d.width || p.height !== d.height ||
        !Number.isSafeInteger(p.rgbaCount) || p.rgbaCount < 0 ||
        !Number.isSafeInteger(p.rCount) || p.rCount < 0 ||
        !Number.isSafeInteger(p.rgCount) || p.rgCount < 0 ||
        typeof p.data !== 'string' || !p.data.length) return false;
  }
  if (d.framePages !== undefined && typeof d.framePages !== 'boolean') return false;
  if (d.safeLinearTrimmedSampling !== undefined && typeof d.safeLinearTrimmedSampling !== 'boolean') return false;
  if (d.safePremultipliedLinearTrimmedSampling !== undefined && typeof d.safePremultipliedLinearTrimmedSampling !== 'boolean') return false;
  if (d.compactEligible !== undefined && typeof d.compactEligible !== 'boolean') return false;
  if (d.blockChannels !== undefined && (!d.blockGrid || ![0, 1, 2].includes(d.blockChannels))) return false;
  if (d.blockGrid !== undefined) {
    const g = d.blockGrid;
    if (d.uniform !== undefined || !Array.isArray(g) || g.length !== 3 || g[0] !== 64 ||
        !g.every(n => Number.isSafeInteger(n) && n > 0) || d.width % g[1] || d.height % g[2] ||
        Math.ceil(g[1] / 64) * Math.ceil(g[2] / 64) * (d.width / g[1]) * (d.height / g[2]) > 65536) return false;
  }
  if (d.pages.some(p => !p || !/^page-\d+\.(png|pml4|astc)$/.test(p.path) || !Number.isInteger(p.width) ||
      !Number.isInteger(p.height) || p.width < 1 || p.height < 1 || p.width > 2048 || p.height > 2048)) return false;
  if (d.pages.some(p => p.storage !== undefined && (!validStorageDecision(p.storage) ||
      p.storage.width !== p.width || p.storage.height !== p.height))) return false;
  if (new Set(d.pages.map(p => p.path)).size !== d.pages.length) return false;
  let area = 0;
  let occupiedBlocks;
  let blocksPerFrameX = 0, blocksPerFrameY = 0, blocksAcross = 0;
  if (d.blockGrid) {
    const [, frameWidth, frameHeight] = d.blockGrid;
    blocksPerFrameX = Math.ceil(frameWidth / 64);
    blocksPerFrameY = Math.ceil(frameHeight / 64);
    blocksAcross = blocksPerFrameX * (d.width / frameWidth);
    const totalBlocks = blocksAcross * blocksPerFrameY * (d.height / frameHeight);
    occupiedBlocks = new Uint8Array(totalBlocks);
  }
  for (let i = 0; i < d.cells.length; ++i) {
    const c = d.cells[i];
    if (!c || !rect(c.rect) || !rect(c.crop, false) || !rgba(c.fill) ||
        ((c.crop[2] === 0) !== (c.crop[3] === 0)) ||
        c.rect[0] + c.rect[2] > d.width || c.rect[1] + c.rect[3] > d.height ||
        c.crop[0] + c.crop[2] > c.rect[2] || c.crop[1] + c.crop[3] > c.rect[3]) return false;
    if (d.blockGrid) {
      const [, fw, fh] = d.blockGrid;
      const [x, y, w, h] = c.rect, lx = x % fw, ly = y % fh;
      if (lx + w > fw || ly + h > fh || lx % 64 || ly % 64 ||
          ((lx + w) % 64 && lx + w !== fw) || ((ly + h) % 64 && ly + h !== fh) ||
          (c.crop[2] && (w !== Math.min(64, fw - lx) || h !== Math.min(64, fh - ly) ||
            c.crop[0] !== 0 || c.crop[1] !== 0 || c.crop[2] !== w || c.crop[3] !== h))) return false;
    }
    if (c.crop[2] && c.crop[3]) {
      const page = d.pages[c.page];
      if (!Number.isInteger(c.page) || !page || !rect(c.atlas) ||
          c.atlas[2] !== c.crop[2] || c.atlas[3] !== c.crop[3] ||
          c.atlas[0] + c.atlas[2] > page.width || c.atlas[1] + c.atlas[3] > page.height ||
          (d.halo !== undefined && (c.atlas[0] < d.halo || c.atlas[1] < d.halo ||
            c.atlas[0] + c.atlas[2] + d.halo > page.width || c.atlas[1] + c.atlas[3] + d.halo > page.height))) return false;
    }
    if (occupiedBlocks) {
      const [, frameWidth, frameHeight] = d.blockGrid;
      const [x, y, w, h] = c.rect;
      const frameX = Math.floor(x / frameWidth), frameY = Math.floor(y / frameHeight);
      const localX = x % frameWidth, localY = y % frameHeight;
      const firstBlockX = frameX * blocksPerFrameX + Math.floor(localX / 64);
      const lastBlockX = frameX * blocksPerFrameX + Math.ceil((localX + w) / 64);
      const firstBlockY = frameY * blocksPerFrameY + Math.floor(localY / 64);
      const lastBlockY = frameY * blocksPerFrameY + Math.ceil((localY + h) / 64);
      for (let blockY = firstBlockY; blockY < lastBlockY; ++blockY) {
        for (let blockX = firstBlockX; blockX < lastBlockX; ++blockX) {
          const index = blockY * blocksAcross + blockX;
          if (occupiedBlocks[index]) return false;
          occupiedBlocks[index] = 1;
        }
      }
    } else {
      for (let j = 0; j < i; ++j) {
        const other = d.cells[j].rect;
        if (c.rect[0] < other[0] + other[2] && other[0] < c.rect[0] + c.rect[2] &&
            c.rect[1] < other[1] + other[3] && other[1] < c.rect[1] + c.rect[3]) return false;
      }
    }
    area += c.rect[2] * c.rect[3];
  }
  return area === d.width * d.height || (d.uniform !== undefined && d.cells.length === 0 && d.pages.length === 0);
}

module.exports = { imagePolicy, workspaceFits, maxWorkspaceBytes, CACHE_VERSION, PROCESSOR_IDENTITY, HASH, PNG, hasPathPrefix, safeSource,
  validLosslessPrefixes, astcSettings, validRecipes, validStorageDecision, validDescriptor,
  descriptorOutputs, portableImagePath, pageHeaderMatches };
