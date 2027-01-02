'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parsePluginManifest } = require('../plugin-manifest.cjs');
const { resolveFileOverride } = require('../filesystem/file-overrides.cjs');
const { engineTilemap } = require('./map-demand.cjs');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function gameInputs(native, files, virtualFiles, verifyHashes = false) {
  const parsedInputs = new Map();
  if (!native.fs || typeof native.fs.readBytes !== 'function' || typeof native.fs.readDirectory !== 'function')
    throw new Error('game filesystem unavailable for map preparation');
  function resolve(logical) {
    const prepared = native.runtime?.gameFiles?.resolve?.(logical);
    if (prepared) return prepared;
    return resolveFileOverride(logical, virtualFiles.overrides || {}, source => native.fs.exists(source)) || logical;
  }
  function read(logical) {
    return readResolved(resolve(logical));
  }
  function readResolved(logical) {
    const file = native.assets.sourcePath(logical), sourceIdentity = native.assets.sourceIdentity(logical);
    const contents = native.fs.readBytes(logical);
    if (!file || contents === null) throw new Error('missing game input '+logical);
    const bytes = Buffer.from(contents);
    const capturedIdentity = native.assets.sourceIdentity(logical);
    if (capturedIdentity !== sourceIdentity && (native.assets.sourcePath(logical) !== file || hash(fs.readFileSync(file)) !== hash(bytes)))
      throw new Error('game input changed while reading '+logical);
    const checked = files.inspectSync(file, bytes, 'map-input');
    if (native.assets.sourceIdentity(logical) !== capturedIdentity) throw new Error('game input changed while recording '+logical);
    const decoded = native.runtime?.gameFiles?.decode?.(logical, bytes) ?? bytes;
    return { bytes: Buffer.from(decoded), dependency: { logical, file, sourceIdentity: capturedIdentity, hash: checked.hash } };
  }
  function readJson(logical) {
    logical = resolve(logical);
    const file = native.assets.sourcePath(logical), sourceIdentity = native.assets.sourceIdentity(logical);
    const cached = parsedInputs.get(file);
    if (!verifyHashes && sourceIdentity && cached && cached.dependency.sourceIdentity === sourceIdentity &&
        native.assets.sourcePath(logical) === file && native.assets.sourceIdentity(logical) === sourceIdentity)
      return { value: cached.value, dependency: { ...cached.dependency, logical } };
    const { bytes, dependency } = readResolved(logical), value = JSON.parse(bytes);
    if (!verifyHashes) {
      const pending = [value];
      while (pending.length) {
        const item = pending.pop();
        if (!item || typeof item !== 'object') continue;
        for (const child of Object.values(item)) if (child && typeof child === 'object') pending.push(child);
        Object.freeze(item);
      }
      parsedInputs.set(dependency.file, { value, dependency });
    }
    return { value, dependency: { ...dependency } };
  }
  async function dependency(logical) {
    logical = resolve(logical);
    const file = native.assets.sourcePath(logical);
    const sourceIdentity = native.assets.sourceIdentity(logical);
    if (!file || !sourceIdentity) throw new Error('missing game input ' + logical);
    const checked = await files.inspect(file, 'map-input');
    const capturedIdentity = native.assets.sourceIdentity(logical);
    if (native.assets.sourcePath(logical) !== file || capturedIdentity !== sourceIdentity)
      throw new Error('game input changed while hashing ' + logical);
    return { logical, file, sourceIdentity: capturedIdentity, hash: checked.hash };
  }
  return { read, readJson, dependency, resolve, dependencies: native.runtime?.gameFiles?.dependencies,
    exists: logical => native.fs.exists(resolve(logical)),
    directory: logical => native.fs.readDirectory(logical) || [] };
}
async function engineContract(game, mz) {
  const engine = game.read('js/'+(mz ? 'rmmz_core.js' : 'rpg_core.js'));
  const compilerDependencies = [engine.dependency];
  for (const logical of game.dependencies || []) compilerDependencies.push(await game.dependency(logical));
  const pluginDependencies = [];
  const manifest = game.exists('js/plugins.js') ? game.read('js/plugins.js') : null;
  if (manifest) {
    pluginDependencies.push(manifest.dependency);
    for (const plugin of parsePluginManifest(manifest.bytes.toString('utf8')).plugins)
      if (plugin.status) pluginDependencies.push(await game.dependency('js/plugins/'+plugin.name+'.js'));
  }
  return { Tilemap: engineTilemap(engine.bytes.toString('utf8'), mz), engineHash: engine.dependency.hash,
    compilerDependencies, pluginDependencies };
}
async function resolveTiled(game, map) {
  const dependencies = [];
  for (const tileset of map.tilesets || []) if (tileset.source) {
    const { value, dependency } = game.readJson('maps/'+path.posix.basename(tileset.source.replaceAll('\\', '/')));
    dependencies.push(dependency);
    Object.assign(tileset, value);
  }
  return { map, dependencies };
}

module.exports = { gameInputs, engineContract, resolveTiled };
