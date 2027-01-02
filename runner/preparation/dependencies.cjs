'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { readSmallFile, fileIdentity, fileIdentityMatches, coarseFileTime, volatileInodes } = require('./files.cjs');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

async function hashFile(file, stats, size) {
  const bytes = readSmallFile(file, size);
  if (bytes) {
    stats.bytes += bytes.length;
    ++stats.files;
    return hash(bytes);
  }
  const checksum = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) {
    checksum.update(chunk);
    stats.bytes += chunk.length;
  }
  ++stats.files;
  return checksum.digest('hex');
}

function dependencySource(options, source) {
  const aliases = options.preparationAliases || {};
  return Object.keys(aliases).find(name => aliases[name] === source) || source;
}
async function pluginHash(options, source, file, stats = { files: 0, bytes: 0 }) {
  const bytes = await fsp.readFile(file);
  ++stats.files;
  stats.bytes += bytes.length;
  let text = Buffer.from(options.native.runtime?.gameFiles?.decode?.(source, bytes) || bytes).toString('utf8');
  for (const [name, alias] of Object.entries(options.preparationAliases || {}))
    text = text.replaceAll(path.posix.basename(name, '.js'), alias);
  return hash(text);
}
async function mapDependencies(options, session, maps) {
  const started = performance.now();
  const dependencies = session.mapDependencies || (!session.reuse?.needsMaps && session.reuse?.mapDependencies) || [];
  const unique = new Map();
  for (const dependency of dependencies) {
    const source = dependency.logical || dependency.source;
    if (!source) continue;
    const stable = options.preparationAliases?.[source] || source;
    const prior = unique.get(stable);
    if (prior && (prior.source !== source || prior.hash !== dependency.hash || prior.file !== dependency.file ||
        (prior.sourceIdentity && dependency.sourceIdentity && prior.sourceIdentity !== dependency.sourceIdentity)))
      throw new Error('inconsistent map dependency: ' + stable);
    if (!prior) unique.set(stable, { ...dependency, source, owners: dependency.owners && new Set(dependency.owners) });
    else if (!dependency.owners) delete prior.owners;
    else for (const owner of dependency.owners) prior.owners?.add(owner);
  }
  // Only defer a tile source if every consumer will verify those same bytes
  // through its native tile descriptor. Ordinary maps have no such guard.
  const tiles = new Map(maps.entries?.map(entry => [entry.identity, entry.descriptor.sources]));
  function coveredByTiles(input) {
    return /^img\/tilesets\//i.test(input.source) && input.owners?.size > 0 && [...input.owners].every(name => {
      const id = Number(/^Map(\d+)\.json$/i.exec(name)?.[1]);
      const entry = maps.index?.[id];
      return entry && tiles.get(entry.identity)?.some(source =>
        source.source === input.source && source.backingHash === input.hash);
    });
  }
  const result = [];
  for (const [stable, dependency] of unique) {
    const { assets } = options.native;
    const file = assets.sourcePath(dependency.source);
    const identity = fileIdentity(await fsp.stat(file, { bigint: true }));
    const digest = dependency.source.toLowerCase() === 'js/plugins.js'
      ? await pluginHash(options, dependency.source, file) : dependency.hash;
    if (file !== dependency.file || assets.sourcePath(dependency.source) !== file ||
        (dependency.sourceIdentity && assets.sourceIdentity(dependency.source) !== dependency.sourceIdentity) ||
        (dependency.identity && dependency.identity !== identity) ||
        fileIdentity(await fsp.stat(file, { bigint: true })) !== identity)
      throw new Error('map dependency changed before catalog publication: ' + dependency.source);
    result.push({ source: stable, file, identity, hash: digest,
      ...(dependency.owners && { owners: [...dependency.owners].sort() }),
      ...(coveredByTiles(dependency) && { nativeTileCheck: true }) });
  }
  session.timings.catalogMapDependencies = {
    calls: 1, records: dependencies.length, inspected: unique.size, durationMs: performance.now() - started
  };
  return result;
}
function nativeInodeDrift(previous, current, filesystemTypes) {
  const pattern = /^(.*):(\d+):\d+:((?:\d+:){4}\d+)$/s;
  const before = pattern.exec(previous), after = pattern.exec(current);
  return before && after && before[1] === after[1] && before[2] === after[2] && before[3] === after[3] &&
    volatileInodes(BigInt(after[2]), after[1], filesystemTypes);
}

async function rebindSource(assets, entry, expectedHash, verified, filesystemTypes, rawHash) {
  const current = assets.sourceIdentity?.(entry.source);
  if (current === undefined || current === entry.sourceIdentity) return;
  if (!/^[a-f0-9]{64}$/.test(expectedHash || '')) throw new Error('missing source rebind checksum');
  // Keep the old identity so native readers verify the bytes when the source is first used.
  if (current && nativeInodeDrift(entry.sourceIdentity, current, filesystemTypes)) return;
  const file = assets.sourcePath(entry.source);
  if (!file) throw new Error('missing source rebind file: ' + entry.source);
  const key = file + '\0' + current;
  let actualHash = verified.get(key);
  if (actualHash === undefined) {
    actualHash = await rawHash(file);
    if (assets.sourceIdentity(entry.source) !== current || assets.sourcePath(entry.source) !== file)
      throw new Error('catalog source changed: ' + entry.source);
    verified.set(key, actualHash);
  }
  if (actualHash !== expectedHash) throw new Error('catalog source changed: ' + entry.source);
  entry.sourceIdentity = current;
}

const maxDeferredMapBytes = 512 * 1024;

function deferMapInput(pending, index, dependency, source, stat) {
  // Keep shared inputs, negative decisions and large files on the eager path.
  if (!stat.isFile() || stat.size > maxDeferredMapBytes || dependency.owners?.length !== 1) return false;
  const match = /^(?:data|maps)\/Map(\d+)\.[^/]+$/i.exec(source);
  const id = match && Number(match[1]);
  if (!id || !index[id] || dependency.owners[0] !== 'Map' + String(id).padStart(3, '0') + '.json') return false;
  if (!pending.has(id)) pending.set(id, []);
  pending.get(id).push({ entry: index[id], source, file: dependency.file, identity: fileIdentity(stat),
    size: Number(stat.size), expected: dependency.hash });
  return true;
}

// Only live startup may postpone these reads. The map index gates both prefetch
// and rendering, so a changed document cannot select the cached tile set.
function guardMapInputs(assets, pending, invalidate) {
  const index = assets.preparedMapIndex;
  const filesystemTypes = new Map();
  for (const [id, inputs] of pending) {
    const entry = index?.[id];
    if (!entry || entry !== inputs[0].entry) continue;
    Object.defineProperty(index, id, { configurable: true, enumerable: true, get() {
      let valid = false;
      try {
        valid = inputs.every(({ source, file, identity, size, expected }) =>
          assets.sourcePath(source) === file && hash(readSmallFile(file, size, Buffer.allocUnsafe(size))) === expected &&
          fileIdentityMatches(identity, fs.statSync(file, { bigint: true }), file, filesystemTypes) &&
          assets.sourcePath(source) === file);
      } catch { /* Fall back to ordinary loading if the input disappeared. */ }
      delete index[id];
      index[id] = entry;
      if (valid) return entry;
      if (assets.invalidateMapCatalog) assets.invalidateMapCatalog(id);
      else invalidate({ source: entry.identity, mapDemand: true }).catch(error => console.warn(error.message));
      delete index[id];
      return undefined;
    } });
  }
}

function sourceChecks(options, previousRoots = []) {
  const movedRoots = previousRoots.filter(root => !options.sourceRoots?.includes(root));
  const { native } = options;
  const verifiedSources = new Map(), filesystemTypes = new Map();
  const dependencyHashes = { files: 0, bytes: 0 };
  let refresh = false;
  const rebind = (entry, hash) => rebindSource(native.assets, entry, hash, verifiedSources, filesystemTypes, rawHash);
  // A launch can encounter the same file in media settings, maps and port
  // inputs. Only raw byte hashes can be shared across these checks.
  async function rawHash(file, stat = fs.statSync(file, { bigint: true }), current = fileIdentity(stat)) {
    const key = file + '\0' + current;
    if (verifiedSources.has(key)) return verifiedSources.get(key);
    const digest = await hashFile(file, dependencyHashes, stat.size);
    if (fileIdentity(fs.statSync(file, { bigint: true })) !== current)
      throw new Error('preparation source changed while hashing');
    verifiedSources.set(key, digest);
    return digest;
  }

  let lastYield = performance.now();
  async function verifyDependency(dependency, resolve, { force, plugin, defer } = {}) {
    // Keep large dependency scans responsive without a worker handoff per stat.
    if (performance.now() - lastYield >= 16) {
      await new Promise(setImmediate);
      lastYield = performance.now();
    }
    const file = resolve();
    if (!file) return false;
    const stat = fs.statSync(file, { bigint: true });
    const matches = file === dependency.file && fileIdentityMatches(dependency.identity, stat, file, filesystemTypes);
    if (matches && !plugin && !force && (!coarseFileTime(stat) || defer?.(stat))) {
      dependency.identity = fileIdentity(stat);
      return true;
    }
    const current = fileIdentity(stat);
    if (plugin) {
      if (await pluginHash(options, plugin, file, dependencyHashes) !== dependency.hash ||
          fileIdentity(fs.statSync(file, { bigint: true })) !== current) return false;
    } else if (await rawHash(file, stat, current) !== dependency.hash) return false;
    if (resolve() !== file) return false;
    // A verified file in a rotating layer will move again on the next launch.
    const moved = file !== dependency.file && movedRoots.some(root => dependency.file.startsWith(root + path.sep));
    if (!matches && !moved) refresh = true;
    Object.assign(dependency, { file, identity: current });
    return true;
  }
  return { dependencyHashes, verifyDependency, rawHash, rebind, get changed() { return refresh; } };
}

module.exports = { deferMapInput, guardMapInputs, dependencySource, mapDependencies, sourceChecks };
