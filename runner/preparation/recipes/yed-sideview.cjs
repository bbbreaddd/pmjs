'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parsePluginManifest } = require('../../plugin-manifest.cjs');
async function readImageMetadata(read, logger = console) {
  let olivia = false;
  const frames = new Map();
  try {
    const manifest = await read('js/plugins.js');
    if (manifest === null) return { frames, olivia };
    const { plugins } = parsePluginManifest(manifest.toString('utf8'));
    olivia = plugins.some(p => p?.status && p.name === 'Olivia_AnimatedPictures');
    const plugin = plugins.find(p => p?.status && p.name === 'YED_SideviewBattler');
    if (!plugin) return { frames, olivia };
    const parameters = plugin.parameters || {};
    for (const file of ['data/Actors.json', 'data/Enemies.json']) {
      const bytes = await read(file);
      if (bytes === null) continue;
      const records = JSON.parse(bytes);
      if (!Array.isArray(records)) throw new Error('invalid sideview battler database');
      for (const record of records) {
        if (!record) continue;
        let filename = '', standard = false;
        let width = Number(parameters['Default Frame Width'] || 0);
        let height = Number(parameters['Default Frame Height'] || 0);
        for (const line of String(record.note || '').split(/[\r\n]+/)) {
          const name = line.match(/<Sideview Battler:[ ]*(.*)>/i);
          if (name) filename = name[1];
          if (/<Sideview Battler Default>/i.test(line)) standard = true;
          const size = line.match(/<Sideview Battler Size:[ ]*(\d+),[ ]*(\d+)>/i);
          if (size) { width = Number(size[1]); height = Number(size[2]); }
        }
        if (!filename || standard || filename.includes('\\') || filename.includes('\0') ||
            filename.split('/').some(part => !part || part === '.' || part === '..')) continue;
        const source = 'img/sv_actors/' + filename.toLowerCase() + '.png';
        const valid = [width, height].every(n => Number.isSafeInteger(n) && n > 0);
        const previous = frames.get(source);
        const conflict = frames.has(source) && (!previous || previous.width !== width || previous.height !== height);
        frames.set(source, valid && !conflict ? { width, height } : null);
      }
    }
    return { frames, olivia };
  } catch (error) {
    logger.warn('[pmjs] YED_SideviewBattler preparation metadata unavailable: ' + error.message);
    return { frames: new Map(), olivia };
  }
}

async function yedSideviewFrames(read, logger) {
  return (await readImageMetadata(read, logger)).frames;
}

async function automaticImageRecipes({ native, gameRoot, logger }) {
  const { frames, olivia } = await readImageMetadata(async source => {
    if (native?.fs?.readBytes) {
      const reader = native.runtime?.gameFiles;
      const logical = reader?.resolve?.(source) || source;
      const bytes = native.fs.readBytes(logical);
      return bytes === null ? null : Buffer.from(reader?.decode?.(logical, bytes) ?? bytes);
    }
    const file = typeof native?.assets?.sourcePath === 'function'
      ? native.assets.sourcePath(source) : path.join(gameRoot, source);
    if (!file) return null;
    try { return await fs.promises.readFile(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }, logger);
  return { version: 1, olivia, sideview: [...frames].sort(([a], [b]) => a.localeCompare(b)) };
}

module.exports = { yedSideviewFrames, automaticImageRecipes };
