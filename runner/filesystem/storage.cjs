'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const readerFinalizer = new FinalizationRegistry(descriptor => fs.closeSync(descriptor));

function fileHandle(filename, flags, mode, changed = () => {}) {
  let descriptor = fs.openSync(filename, flags, mode);
  const token = {};
  function current() {
    if (descriptor === undefined) throw Object.assign(new Error('file is closed'), { code: 'EBADF' });
    return descriptor;
  }
  const handle = {
    read(...args) { return fs.readSync(current(), ...args); },
    write(...args) { const count = fs.writeSync(current(), ...args); changed(); return count; },
    stat(options) { return fs.fstatSync(current(), options); },
    sync() { fs.fsyncSync(current()); },
    close() {
      const fd = current(); descriptor = undefined; readerFinalizer.unregister(token); fs.closeSync(fd);
    }
  };
  readerFinalizer.register(handle, descriptor, token);
  return handle;
}

function syncDirectory(directory) {
  const descriptor = fs.openSync(directory, 'r');
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function createStorage(root) {
  const saveRoot = path.resolve(root);
  makeDirectory(saveRoot);
  const canonicalRoot = fs.realpathSync(saveRoot);
  // Advance before mutation attempts, including failures after partial changes.
  let mutationGeneration = 0;

  function makeDirectory(directory) {
    const first = fs.mkdirSync(directory, { recursive: true });
    if (!first) return;
    for (let current = directory; ; current = path.dirname(current)) {
      syncDirectory(current);
      if (current === path.dirname(first)) break;
    }
    return first;
  }
  function checkContained(filename, links = 0) {
    let resolved;
    try { resolved = fs.realpathSync(filename); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      let stat;
      try { stat = fs.lstatSync(filename); }
      catch (missing) { if (missing.code !== 'ENOENT') throw missing; }
      if (stat && stat.isSymbolicLink()) {
        if (links >= 40) throw Object.assign(new Error('save symlink loop'), { code: 'ELOOP' });
        return checkContained(path.resolve(path.dirname(filename), fs.readlinkSync(filename)), links + 1);
      }
      return checkContained(path.dirname(filename), links);
    }
    if (resolved !== canonicalRoot && !resolved.startsWith(canonicalRoot + path.sep)) {
      throw Object.assign(new Error(`save path escapes root: ${filename}`), { code: 'EACCES' });
    }
  }
  function resolve(relative, followFinal = true) {
    const value = String(relative).replace(/\\/g, '/');
    if (!value || value.startsWith('/') || value.split('/').includes('..')) {
      throw new Error(`invalid save path: ${relative}`);
    }
    const resolved = path.resolve(saveRoot, value);
    if (resolved !== saveRoot && !resolved.startsWith(saveRoot + path.sep)) {
      throw new Error(`save path escapes root: ${relative}`);
    }
    let current = saveRoot;
    for (const component of path.relative(saveRoot, resolved).split(path.sep)) {
      current = path.join(current, component);
      if (followFinal || current !== resolved) checkContained(current);
    }
    return resolved;
  }

  return {
    resolvePath(relative) {
      if (relative !== '' && relative !== '.') return resolve(relative);
      checkContained(saveRoot);
      return saveRoot;
    },
    openFile(relative, flags, mode) {
      const filename = this.resolvePath(relative);
      const writing = typeof flags === 'number' ? flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND) : /[wa+]/.test(flags);
      if (writing) ++mutationGeneration;
      return fileHandle(filename, flags, mode, () => { ++mutationGeneration; });
    },
    stat(relative, options) { return fs.statSync(this.resolvePath(relative), options); },
    lstat(relative, options) {
      return fs.lstatSync(relative === '' || relative === '.' ? this.resolvePath(relative) : resolve(relative, false), options);
    },
    access(relative, mode) { return fs.accessSync(this.resolvePath(relative), mode); },
    mkdir(relative, options) {
      mutationGeneration++;
      return fs.mkdirSync(resolve(relative), options);
    },
    removeDirectory(relative, options) {
      mutationGeneration++;
      const directory = resolve(relative);
      if (options && options.recursive) fs.rmSync(directory, options);
      else fs.rmdirSync(directory);
      syncDirectory(path.dirname(directory));
    },
    generation() { return mutationGeneration; },
    readText(relative) {
      try { return fs.readFileSync(resolve(relative), 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    readBytes(relative) {
      try { return fs.readFileSync(resolve(relative)); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async readBytesAsync(relative) {
      try { return await fs.promises.readFile(resolve(relative)); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async openReadAsync(relative, start = 0) {
      if (!Number.isSafeInteger(start) || start < 0) throw new RangeError('invalid read position');
      let file;
      try { file = await fs.promises.open(resolve(relative), 'r'); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      let position = start, reading = false, closed = false;
      return {
        descriptor() { return file.fd; },
        read(size) {
          if (reading) throw new Error('file read already in progress');
          const bytes = Buffer.allocUnsafe(size);
          const count = fs.readSync(file.fd, bytes, 0, size, position);
          position += count;
          return bytes.subarray(0, count);
        },
        async readAsync(maxBytes) {
          if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 0xffffffff) {
            throw new RangeError('invalid read size');
          }
          if (closed) throw Object.assign(new Error('read after close'), { code: 'EBADF' });
          if (reading) throw new Error('file read already in progress');
          reading = true;
          try {
            const bytes = Buffer.allocUnsafe(maxBytes);
            const { bytesRead } = await file.read(bytes, 0, maxBytes, position);
            position += bytesRead;
            return bytes.subarray(0, bytesRead);
          } finally { reading = false; }
        },
        close() {
          if (closed) return;
          closed = true;
          return file.close();
        }
      };
    },
    openRead(relative, start = 0) {
      if (!Number.isSafeInteger(start) || start < 0) throw new RangeError('invalid read position');
      let descriptor;
      try { descriptor = fs.openSync(resolve(relative), 'r'); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      let position = start;
      const token = {};
      const reader = {
        read(maxBytes) {
          if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 0xffffffff) {
            throw new RangeError('invalid read size');
          }
          const bytes = Buffer.allocUnsafe(maxBytes);
          const count = fs.readSync(descriptor, bytes, 0, maxBytes, position);
          position += count;
          return bytes.subarray(0, count);
        },
        close() {
          if (descriptor === undefined) return;
          const captured = descriptor;
          descriptor = undefined;
          readerFinalizer.unregister(token);
          fs.closeSync(captured);
        }
      };
      readerFinalizer.register(reader, descriptor, token);
      return reader;
    },
    writeBytes(relative, contents, options = {}) {
      mutationGeneration++;
      const destination = resolve(relative);
      makeDirectory(path.dirname(destination));
      const flag = options.flag || 'w';
      if (flag === 'wx' || flag === 'ax') {
        const descriptor = fs.openSync(destination, flag, 0o600);
        try { fs.writeFileSync(descriptor, contents); fs.fsyncSync(descriptor); }
        finally { fs.closeSync(descriptor); }
        syncDirectory(path.dirname(destination));
        return;
      }
      if (flag === 'a') {
        // Append in place to avoid reading and rewriting large existing save files.
        // A failed append may leave a partial suffix; replacement writes stay atomic.
        const descriptor = fs.openSync(destination, 'a', 0o600);
        try { fs.writeFileSync(descriptor, contents); fs.fsyncSync(descriptor); }
        finally { fs.closeSync(descriptor); }
        syncDirectory(path.dirname(destination));
        return;
      }
      if (flag !== 'w') throw Object.assign(new Error(`unsupported write flag: ${flag}`), { code: 'EINVAL' });
      const temporary = destination + '.tmp-' + randomBytes(8).toString('hex');
      let descriptor = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, contents);
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = undefined;
        if (options.exclusive) {
          try { fs.linkSync(temporary, destination); }
          catch (error) {
            if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
            fs.copyFileSync(temporary, destination, fs.constants.COPYFILE_EXCL);
            const published = fs.openSync(destination, 'r');
            try { fs.fsyncSync(published); } finally { fs.closeSync(published); }
          }
        } else fs.renameSync(temporary, destination);
        syncDirectory(path.dirname(destination));
      } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        try { fs.unlinkSync(temporary); } catch (_) {}
      }
    },
    writeText(relative, contents) { return this.writeBytes(relative, Buffer.from(String(contents), 'utf8')); },
    async writeTextAsync(relative, contents) {
      mutationGeneration++;
      const destination = resolve(relative);
      const directory = path.dirname(destination);
      const first = await fs.promises.mkdir(directory, { recursive: true });
      const syncDir = async dir => {
        const handle = await fs.promises.open(dir, 'r');
        try { await handle.sync(); } finally { await handle.close(); }
      };
      if (first) {
        for (let current = directory; ; current = path.dirname(current)) {
          await syncDir(current);
          if (current === path.dirname(first)) break;
        }
      }
      const temporary = destination + '.tmp-' + randomBytes(8).toString('hex');
      let handle = await fs.promises.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(String(contents), 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        await fs.promises.rename(temporary, destination);
        await syncDir(directory);
      } finally {
        if (handle) await handle.close();
        try { await fs.promises.unlink(temporary); } catch (_) {}
      }
    },
    exists: relative => fs.existsSync(resolve(relative)),
    isDirectory(relative) {
      try { return fs.statSync(resolve(relative)).isDirectory(); }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    },
    readDirectory(relative) {
      try { return fs.readdirSync(this.resolvePath(relative)); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    makeDirectory(relative) {
      mutationGeneration++;
      return makeDirectory(resolve(relative));
    },
    remove(relative) {
      mutationGeneration++;
      const destination = resolve(relative, false);
      try { fs.unlinkSync(destination); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      syncDirectory(path.dirname(destination));
    },
    rename(from, to) {
      mutationGeneration++;
      const source = resolve(from);
      const destination = resolve(to);
      makeDirectory(path.dirname(destination));
      fs.renameSync(source, destination);
      syncDirectory(path.dirname(destination));
      if (path.dirname(source) !== path.dirname(destination)) syncDirectory(path.dirname(source));
    },
  };
}

function createGameFilesystem(host, root) {
  if (typeof host.updateWritableOverlay !== 'function') {
    throw new Error('writable filesystem requires native overlay updates');
  }
  const overlayRoot = path.resolve(root);
  const files = createStorage(path.join(overlayRoot, 'files'));
  const deleted = createStorage(path.join(overlayRoot, 'deleted'));
  const transactions = createStorage(overlayRoot);
  const changedPaths = new Set();
  const changedMarkers = new Set();

  function normalize(relative) {
    const value = String(relative).replace(/\\/g, '/');
    const normalized = path.posix.normalize(value);
    if (!value || normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) {
      throw new Error(`invalid game write path: ${relative}`);
    }
    return normalized.replace(/\/$/, '');
  }
  const key = name => name.replace(/[A-Z]/g, value => value.toLowerCase());
  const marker = name => createHash('sha256').update(key(name)).digest('hex');
  function hide(name) {
    changedMarkers.add(marker(name));
    deleted.writeText(marker(name), key(name));
  }
  function error(code, name) {
    return Object.assign(new Error(`${code}: ${name}`), { code });
  }
  function physical(name) {
    let directory = path.join(overlayRoot, 'files');
    for (const component of name.split('/')) {
      const entries = fs.existsSync(directory) && fs.statSync(directory).isDirectory()
        ? fs.readdirSync(directory) : [];
      directory = path.join(directory, entries.find(entry => key(entry) === key(component)) || component);
    }
    return directory;
  }
  function parents(name) {
    const parent = path.posix.dirname(name);
    if (!host.isDirectory(parent)) throw error(host.exists(parent) ? 'ENOTDIR' : 'ENOENT', parent);
    files.makeDirectory(path.relative(path.join(overlayRoot, 'files'), path.dirname(physical(name))) || '.');
  }
  function publish() {
    if (!changedPaths.size && !changedMarkers.size) return;
    host.updateWritableOverlay(Array.from(changedPaths, name =>
      path.relative(path.join(overlayRoot, 'files'), physical(name))), Array.from(changedMarkers));
    changedPaths.clear(); changedMarkers.clear();
  }
  function mutate(names, operation) {
    try {
      if (recoverRename()) publish();
      names.filter(name => name !== '.').forEach(name => changedPaths.add(name));
      return operation();
    }
    finally { publish(); }
  }
  function mergeStagedFiles(staged, directory) {
    for (const child of fs.readdirSync(staged, { withFileTypes: true })) {
      const from = path.join(staged, child.name), to = path.join(directory, child.name);
      const existing = fs.lstatSync(to, { throwIfNoEntry: false });
      if (!existing) fs.renameSync(from, to);
      else if (existing.isDirectory() && child.isDirectory()) mergeStagedFiles(from, to);
      else throw error('EEXIST', to);
    }
    syncDirectory(directory);
    syncDirectory(staged);
  }
  function recoverRename(cleanOrphans = false) {
    const contents = transactions.readText('rename.json');
    const intent = contents === null ? null : JSON.parse(contents);
    let source, destination;
    if (contents !== null && (!intent || typeof intent.source !== 'string' ||
        typeof intent.destination !== 'string' || typeof intent.staging !== 'string' ||
        typeof intent.directory !== 'boolean' ||
        (intent.move !== undefined && typeof intent.move !== 'boolean'))) {
      throw new Error('invalid game filesystem rename journal');
    }
    if (intent) {
      source = normalize(intent.source); destination = normalize(intent.destination);
      if (!/^rename-[a-zA-Z0-9]+$/.test(intent.staging) || source === '.' || destination === '.') {
        throw new Error('invalid game filesystem rename journal');
      }
    }
    if (cleanOrphans) {
      let removed = false;
      for (const entry of fs.readdirSync(overlayRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && /^rename-[a-zA-Z0-9]+$/.test(entry.name) &&
            (!intent || entry.name !== intent.staging)) {
          fs.rmSync(path.join(overlayRoot, entry.name), { recursive: true, force: true });
          removed = true;
        }
      }
      if (removed) syncDirectory(overlayRoot);
    }
    if (!intent) return;
    changedPaths.add(source); changedPaths.add(destination);
    const staging = path.join(overlayRoot, intent.staging);
    const value = path.join(staging, 'value');
    const caseOnly = key(source) === key(destination);
    const sourcePath = physical(source);
    const destinationPath = caseOnly
      ? path.join(physical(path.posix.dirname(destination)), path.posix.basename(destination))
      : physical(destination);
    function moveEntry(from) {
      // A staged symlink can be dangling until it reaches the destination.
      for (const directory of [path.dirname(from), path.dirname(destinationPath)]) {
        transactions.resolvePath(path.relative(overlayRoot, directory));
      }
      fs.renameSync(from, destinationPath);
    }
    if (intent.move) {
      // The journal precedes the inode move. A missing source means it already moved.
      if (sourcePath !== destinationPath && fs.lstatSync(sourcePath, { throwIfNoEntry: false })) {
        if (intent.directory && fs.existsSync(value)) {
          files.resolvePath(path.relative(path.join(overlayRoot, 'files'), sourcePath));
          transactions.resolvePath(path.relative(overlayRoot, value));
          mergeStagedFiles(value, sourcePath);
        }
        moveEntry(sourcePath);
      } else if (!fs.lstatSync(destinationPath, { throwIfNoEntry: false })) {
        throw error('ENOENT', destination);
      }
      syncDirectory(path.dirname(destinationPath));
      if (path.dirname(sourcePath) !== path.dirname(destinationPath)) syncDirectory(path.dirname(sourcePath));
    } else if (fs.lstatSync(value, { throwIfNoEntry: false })) {
      if (caseOnly && fs.existsSync(physical(source))) {
        fs.rmSync(physical(source), { recursive: true, force: true });
        syncDirectory(path.dirname(destinationPath));
      }
      if (intent.directory && fs.existsSync(physical(destination))) fs.rmdirSync(physical(destination));
      moveEntry(value);
      syncDirectory(path.dirname(destinationPath));
      syncDirectory(staging);
    }
    hide(source);
    if (intent.directory) hide(destination);
    if (!intent.move && !caseOnly && fs.lstatSync(sourcePath, { throwIfNoEntry: false })) {
      fs.rmSync(sourcePath, { recursive: true, force: true });
      syncDirectory(path.dirname(sourcePath));
    }
    fs.rmSync(staging, { recursive: true, force: true });
    transactions.remove('rename.json');
    return true;
  }
  function stageMissing(name, destination, upper) {
    const entry = upper && fs.lstatSync(upper, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) return;
    const source = resolvedPath(name);
    if (fs.lstatSync(source).isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), destination);
      syncDirectory(path.dirname(destination));
    } else if (host.isDirectory(name)) {
      transactions.makeDirectory(path.relative(overlayRoot, destination));
      for (const child of host.readDirectory(name)) {
        stageMissing(name + '/' + child, path.join(destination, child), entry && path.join(upper, child));
      }
    } else {
      const bytes = host.readBytes(name);
      if (bytes === null) throw error('ENOENT', name);
      transactions.writeBytes(path.relative(overlayRoot, destination), Buffer.from(bytes));
    }
  }
  recoverRename(true);
  host.mountWritableOverlay(overlayRoot);
  changedPaths.clear(); changedMarkers.clear();
  function resolvedPath(relative) {
    const value = host.resolvePath(relative);
    if (value === null) throw error('ENOENT', relative);
    return value;
  }
  return Object.assign(host, {
    openFile(relative, flags, mode, readPrevious) {
      const name = normalize(relative);
      if (typeof flags === 'string') flags = flags.replace(/^x([wa])/, '$1x');
      const writing = typeof flags === 'number' ? flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND) : /[wa+]/.test(flags);
      if (!writing) return fileHandle(resolvedPath(name), flags, mode);
      return mutate([name], () => {
        const exists = host.exists(name), exclusive = typeof flags === 'number' ? flags & fs.constants.O_EXCL : flags.includes('x');
        if (exists && exclusive) throw error('EEXIST', name);
        if (exists && host.isDirectory(name)) throw error('EISDIR', name);
        const truncate = typeof flags === 'number' ? flags & fs.constants.O_TRUNC : flags.startsWith('w');
        const create = typeof flags === 'number' ? flags & fs.constants.O_CREAT : /^[wa]/.test(flags);
        if (!exists && !create) throw error('ENOENT', name);
        parents(name);
        const relativeTarget = path.relative(path.join(overlayRoot, 'files'), physical(name));
        const target = files.resolvePath(relativeTarget);
        if (exists && !truncate) {
          if (readPrevious) {
            const decoded = Buffer.from(readPrevious(name));
            const current = files.readBytes(relativeTarget);
            if (current === null || !current.equals(decoded)) files.writeBytes(relativeTarget, decoded);
          } else if (!fs.existsSync(target)) {
            fs.copyFileSync(resolvedPath(name), target);
          }
        }
        return fileHandle(target, flags, mode, () => mutate([name], () => {}));
      });
    },
    stat(relative, options) { return fs.statSync(resolvedPath(relative), options); },
    lstat(relative, options) {
      const name = normalize(relative);
      const link = fs.lstatSync(physical(name), { ...options, throwIfNoEntry: false });
      if (link?.isSymbolicLink()) return link;
      return fs.lstatSync(resolvedPath(relative), options);
    },
    access(relative, mode) {
      const physicalPath = resolvedPath(relative);
      // Writes target the overlay, never the read-only source tree.
      fs.accessSync(physicalPath, mode & ~fs.constants.W_OK);
      if (mode & fs.constants.W_OK) fs.accessSync(overlayRoot, fs.constants.W_OK);
    },
    removeDirectory(relative, options) {
      const name = normalize(relative);
      return mutate([name], () => {
        if (name === '.') throw error('EBUSY', name);
        if (!host.exists(name)) {
          if (options && options.force) return;
          throw error('ENOENT', name);
        }
        if (!host.isDirectory(name)) throw error('ENOTDIR', name);
        if (!(options && options.recursive) && host.readDirectory(name).length) throw error('ENOTEMPTY', name);
        hide(name);
        const directory = physical(name);
        if (fs.existsSync(directory)) {
          fs.rmSync(directory, { recursive: true });
          syncDirectory(path.dirname(directory));
        }
      });
    },
    writeBytes(relative, contents, options = {}) {
      const name = normalize(relative);
      return mutate([name], () => {
        if (host.isDirectory(name)) throw error('EISDIR', name);
        parents(name);
        const destination = path.relative(path.join(overlayRoot, 'files'), physical(name));
        const flag = options.flag || 'w';
        if (flag !== 'w' && flag !== 'wx' && flag !== 'a' && flag !== 'ax') {
          throw error('EINVAL', name);
        }
        if ((flag === 'wx' || flag === 'ax') && host.exists(name)) throw error('EEXIST', name);
        if (flag === 'a') {
          const previous = options.readPrevious ? options.readPrevious() :
            files.exists(destination) ? null : host.readBytes(name);
          if (previous === null || (options.readPrevious && files.readBytes(destination)?.equals(previous))) {
            files.writeBytes(destination, contents, { flag: 'a' });
          } else {
            files.writeBytes(destination, Buffer.concat([Buffer.from(previous), Buffer.from(contents)]));
          }
        } else {
          files.writeBytes(destination, contents, { flag: flag === 'ax' ? 'wx' : flag });
        }
      });
    },
    makeDirectory(relative, options = {}) {
      const name = normalize(relative);
      return mutate([name], () => {
        if (host.exists(name)) {
          if (options && options.recursive && host.isDirectory(name)) return;
          throw error('EEXIST', name);
        }
        let first = name;
        if (!(options && options.recursive)) parents(name);
        else {
          let parent = path.posix.dirname(name);
          while (parent !== '.') {
            if (host.exists(parent) && !host.isDirectory(parent)) throw error('ENOTDIR', parent);
            if (!host.exists(parent)) first = parent;
            parent = path.posix.dirname(parent);
          }
        }
        files.makeDirectory(path.relative(path.join(overlayRoot, 'files'), physical(name)));
        if (options && options.recursive) return first;
      });
    },
    remove(relative) {
      const name = normalize(relative);
      return mutate([name], () => {
        const entry = this.lstat(name);
        if (entry.isDirectory()) throw error('EISDIR', name);
        hide(name);
        const filename = physical(name);
        if (fs.lstatSync(filename, { throwIfNoEntry: false })) {
          fs.unlinkSync(filename);
          syncDirectory(path.dirname(filename));
        }
      });
    },
    rename(from, to, readPrevious) {
      const source = normalize(from), destination = normalize(to);
      return mutate([source, destination], () => {
        if (source === '.' || destination === '.') throw error('EBUSY', source);
        const sourceEntry = this.lstat(source);
        if (source === destination) return;
        if (key(destination).startsWith(key(source) + '/')) throw error('EINVAL', destination);
        const directory = sourceEntry.isDirectory();
        if (key(source) !== key(destination) && host.exists(destination)) {
          if (host.isDirectory(destination) && key(source).startsWith(key(destination) + '/')) {
            throw error('ENOTEMPTY', destination);
          }
          if (directory !== host.isDirectory(destination)) throw error(directory ? 'ENOTDIR' : 'EISDIR', destination);
          if (directory && host.readDirectory(destination).length) throw error('ENOTEMPTY', destination);
        }
        parents(destination);
        const staging = fs.mkdtempSync(path.join(overlayRoot, 'rename-'));
        try {
          const sourcePath = physical(source), value = path.join(staging, 'value');
          const upper = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
          const decoded = !directory && readPrevious ? readPrevious(source) : null;
          const move = !!upper && (decoded === null || upper.isFile() &&
            files.readBytes(path.relative(path.join(overlayRoot, 'files'), sourcePath)).equals(decoded));
          if (directory) {
            // Keep lower files private until the journal commits the move.
            stageMissing(source, value, upper && sourcePath);
          } else if (move) {
            syncDirectory(overlayRoot);
          } else if (decoded !== null) {
            transactions.writeBytes(path.relative(overlayRoot, value), decoded);
          } else {
            stageMissing(source, value);
          }
          // Publish recovery intent before changing either visible path.
          transactions.writeText('rename.json', JSON.stringify({ source, destination, directory, move,
            staging: path.basename(staging) }));
          recoverRename();
        } finally {
          // A committed intent retains its staging tree until recovery completes.
          if (!transactions.exists('rename.json')) fs.rmSync(staging, { recursive: true, force: true });
        }
      });
    }
  });
}

function createSaveRecovery(saveRoot, saves) {
  const root = fs.realpathSync(path.resolve(saveRoot));
  if (path.dirname(root) === root) throw new Error('save recovery requires a save subdirectory');
  saves ||= createStorage(root);
  const recoveryRoot = root + '.pmjs-recovery';
  function recovery() {
    const location = fs.lstatSync(recoveryRoot, { throwIfNoEntry: false });
    if (location && !location.isDirectory()) throw new Error('invalid save recovery directory');
    return createStorage(recoveryRoot);
  }
  return {
    capture(name) {
      const bytes = saves.readBytes(name);
      if (bytes !== null) return () => recovery().writeBytes(name, bytes);
    },
    restore(name) {
      if (!fs.existsSync(recoveryRoot)) return false;
      const bytes = recovery().readBytes(name);
      if (bytes === null) return false;
      saves.writeBytes(name, bytes, { exclusive: true });
      return true;
    }
  };
}

module.exports = { createStorage, createGameFilesystem, createSaveRecovery };
