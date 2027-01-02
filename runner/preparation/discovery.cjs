'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileIdentity, fileIdentityMatches, coarseFileTime } = require('./files.cjs');
const { safeSource } = require('./asset-format.cjs');
const { decryptedSource } = require('./encryption.cjs');

const emptyInventory = digest([]);
function digest(names) {
  return crypto.createHash('sha256').update(JSON.stringify(names)).digest('hex');
}

async function discoveryDirectories(options, previous, info, affected) {
  const roots = [options.gameRoot, ...(options.sourceRoots || []).filter(root => !/^[a-f0-9]{64}$/.test(path.basename(root)))];
  const overrides = Object.values(options.virtualFiles?.overrides || {}).flatMap(rules => Object.values(rules));
  const saved = new Map(previous?.map(item => [item.directory, item]));
  const directories = [], filesystemTypes = new Map(), fields = new Set();
  let changed = false, recovered = 0;

  function relevant(source) {
    if (overrides.some(suffix => source.toLowerCase().endsWith(suffix.toLowerCase()))) return true;
    if (/^img\//i.test(source)) return safeSource(source) || decryptedSource(source);
    if (/^audio\//i.test(source)) {
      if (decryptedSource(source)) return true;
      if (!/\.(ogg|m4a)$/i.test(source)) return false;
      const encrypted = source.replace(/\.(ogg|m4a)$/i, ext => ext.toLowerCase() === '.ogg' ? '.rpgmvo' : '.rpgmvm');
      const { assets } = options.native;
      return !assets.sourcePath || assets.sourcePath(source + '_') || assets.sourcePath(encrypted);
    }
    const canonical = options.native.runtime?.gameFiles?.canonical?.(source) || source;
    return /^(?:data\/(?:Map\d+|System|Tilesets)|maps\/Map\d+)\.json$/i.test(canonical);
  }

  function invalidate(directory, group, reason) {
    if (!affected || !group) throw new Error('asset discovery directory changed: ' + directory + ' ' + reason);
    affected.add(group);
  }

  async function visit(root, relative) {
    const directory = path.join(root, relative);
    const old = saved.get(directory);
    saved.delete(directory);
    const stat = await fs.stat(directory, { bigint: true });
    let record = old;
    const matches = old && fileIdentityMatches(old.identity, stat, directory, filesystemTypes);
    if (!matches || coarseFileTime(stat)) {
      const identity = fileIdentity(stat);
      const names = [], children = [];
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) children.push(entry.name);
        else if (relevant(relative + '/' + entry.name))
          names.push((entry.isFile() ? 'f:' : entry.isSymbolicLink() ? 'l:' : 'other:') + entry.name);
      }
      if (fileIdentity(await fs.stat(directory, { bigint: true })) !== identity)
        throw new Error('asset discovery directory changed during scan: ' + directory);
      const group = /^img\/tilesets(?:\/|$)/i.test(relative) ? 'img/tilesets' : relative.split('/')[0].toLowerCase();
      record = { directory, group, identity, children: children.sort(), inventoryHash: digest(names.sort()) };
      if (!matches || record.inventoryHash !== old.inventoryHash ||
          JSON.stringify(record.children) !== JSON.stringify(old.children)) changed = true;
      if (previous && !old && names.length)
        invalidate(directory, group, 'inventory=new');
      if (old) {
        const before = old.identity.split(':'), after = identity.split(':');
        const differences = ['dev', 'ino', 'size', 'mtime', 'ctime', 'birthtime'].filter((field, i) => before[i] !== after[i]);
        if (record.inventoryHash !== old.inventoryHash)
          invalidate(directory, old.inventoryHash && group, 'fields=' + differences.join(',') +
            ' inventory=' + (old.inventoryHash ? 'changed' : 'missing'));
        for (const field of differences) fields.add(field);
        if (!matches && record.inventoryHash === old.inventoryHash) ++recovered;
      }
    }
    directories.push(record);
    for (const child of record.children) await visit(root, relative + '/' + child);
  }

  for (const root of new Set(roots)) {
    const names = await fs.readdir(root, { withFileTypes: true });
    for (const entry of names) {
      if (entry.isDirectory() && /^(img|audio|data|maps)$/i.test(entry.name)) await visit(root, entry.name);
    }
  }
  for (const old of saved.values()) {
    if (old.inventoryHash !== emptyInventory) invalidate(old.directory, old.group, 'inventory=removed');
  }
  if (recovered) info?.('[pmjs] startup catalog directory inventory matched count=' + recovered + ' fields=' + [...fields].join(','));
  return previous && !changed && !saved.size ? previous : directories;
}

async function inventory(gameRoot, native, cacheRoot, sourceRoots = []) {
  if (native.fs?.inventory) return native.fs.inventory().filter(source => {
    const physical = native.assets.sourcePath(source);
    return physical && (!path.resolve(physical).startsWith(cacheRoot + path.sep) ||
      sourceRoots.some(root => path.resolve(physical).startsWith(root + path.sep)));
  }).sort((a,b) => a.localeCompare(b, 'en'));
  const files = [];
  async function visit(logical) {
    if (native.fs?.readDirectory) {
      const names = native.fs.readDirectory(logical || '.') ?? (logical ? [] : await fs.readdir(gameRoot));
      for (const name of [...names].sort()) {
        const source = logical ? logical + '/' + name : name;
        const resolved = native.fs.resolvePath?.(source) || native.assets.sourcePath?.(source) || path.join(gameRoot, source);
        const directory = native.fs.isDirectory ? native.fs.isDirectory(source) :
          (await fs.stat(path.join(gameRoot, source)).catch(() => null))?.isDirectory();
        if (directory) {
          if (path.resolve(resolved) !== cacheRoot && !path.resolve(resolved).startsWith(cacheRoot + path.sep)) await visit(source);
        }
        else {
          const physical = native.assets.sourcePath?.(source);
          if (physical && !(path.resolve(physical).startsWith(cacheRoot + path.sep) && native.assets.hasDecrypted?.(source))) files.push(source);
        }
      }
    } else {
      for (const entry of (await fs.readdir(path.join(gameRoot, logical), { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
        const source = logical ? logical + '/' + entry.name : entry.name;
        if (path.resolve(gameRoot, source).startsWith(cacheRoot + path.sep)) continue;
        if (entry.isDirectory()) await visit(source);
        else if (entry.isFile()) files.push(source);
      }
    }
  }
  await visit('');
  return files;
}

module.exports = { inventory, discoveryDirectories };
