'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { PNG, hasPathPrefix } = require('../asset-format.cjs');

function oliviaPictureGrid(name) {
  const match = /\[(\d+)x(\d+)\]/i.exec(name);
  return match && match.slice(1).map(value => Math.max(1, Number(value)));
}

async function automaticRecipe(file, source, sourceHash, header, frames = new Map(), { pictureGrid, olivia } = {}) {
  if (pictureGrid === null) return undefined;
  const frame = frames.get(source.toLowerCase()) ?? frames.get(source);
  let grid = pictureGrid;
  if (!grid && frame === undefined) {
    const name = path.basename(source);
    if (olivia && hasPathPrefix(source, 'img/pictures/')) grid = oliviaPictureGrid(name);
    else grid = name.match(/\[([1-9]\d*)[ \t]*x[ \t]*([1-9]\d*)\]\.png$/i)?.slice(1).map(Number);
    if (!grid && hasPathPrefix(source, 'img/sv_actors/')) grid = [9, 6];
    if (!grid && hasPathPrefix(source, 'img/characters/')) grid = /^[!$]*\$/.test(name) ? [3, 4] : [12, 8];
    if (!grid && !hasPathPrefix(source, 'img/parallaxes/')) return undefined;
  }
  if (!header) {
    const handle = await fsp.open(file, 'r');
    header = Buffer.alloc(24);
    try { if ((await handle.read(header, 0, 24, 0)).bytesRead !== 24) return undefined; }
    finally { await handle.close(); }
  }
  if (header.length < 24 || !header.subarray(0, 8).equals(PNG)) return undefined;
  const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
  if (!width || !height || frame === null) return undefined;
  if (frame) grid = [width / frame.width, height / frame.height];
  if (!grid && width >= 2048 && height >= 2048) {
    const divisions = extent => {
      for (let count = Math.ceil(extent / 1536); count <= extent; ++count)
        if (extent % count === 0) return count;
    };
    grid = [divisions(width), divisions(height)];
  }
  if (!grid || !grid.every(n => Number.isSafeInteger(n) && n > 0) || grid[0] > 4096 / grid[1] ||
      width % grid[0] || height % grid[1]) return undefined;
  return { source, sourceHash, grid };
}

module.exports = { automaticRecipe, oliviaPictureGrid };
