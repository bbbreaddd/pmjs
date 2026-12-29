var posixPath = globalThis.__pmjsBuiltinRequire('path').posix;
function normalizePath(path) {
  return posixPath.normalize(String(path).replace(/\\/g, '/'));
}
function dirname(path) { return posixPath.dirname(path); }

function decodeResourceUrlPath(url) {
  return decodeURIComponent(url.split('?')[0].replace(/%(?![0-9a-f]{2})/gi, '%25'));
}

function gamePath(path) {
  var normalized = normalizePath(path);
  if (normalized === '/game') return '.';
  if (normalized.indexOf('/game/') === 0) return normalized.slice(6);
  return normalized.charAt(0) === '/' ? normalized.slice(1) : normalized;
}

function gameReadPath(path) {
  var resolved = gamePath(path);
  var files = PMJS.config.virtualFiles || {};
  if (files.overrides) {
    var overridden = resolveFileOverride(resolved, files.overrides, function(candidate) {
      return NativeHost.fs.exists(candidate);
    });
    if (overridden !== null) return resolveGameFile(overridden);
  }
  var extension = pathModule.extname(resolved);
  var replacement = (files.extensionAliases || {})[extension.toLowerCase()];
  return resolveGameFile(replacement === undefined
    ? resolved : resolved.slice(0, -extension.length) + replacement);
}

function resolveGameFile(path) {
  var files = NativeHost.runtime && NativeHost.runtime.gameFiles;
  return files && files.resolve(path) || path;
}

function readGameBytes(path) {
  var files = NativeHost.runtime && NativeHost.runtime.gameFiles;
  return files ? files.readBytes(path) : NativeHost.fs.readBytes(path);
}

function readGameBytesAsync(path) {
  var files = NativeHost.runtime && NativeHost.runtime.gameFiles;
  return files ? files.readBytesAsync(path)
    : NativeHost.fs.readBytesAsync(path);
}

function needsDecodedGameRead(path) {
  var files = NativeHost.runtime && NativeHost.runtime.gameFiles;
  return files && files.needsDecodedRead && files.needsDecodedRead(path);
}

function gameDirectoryEntries(path, entries) {
  var aliases = PMJS.config.virtualFiles &&
    PMJS.config.virtualFiles.directoryEntryAliases || {};
  var directories = normalizePath(path).replace(/\/$/, '').toLowerCase().split('/');
  var extensions;
  for (var index = directories.length - 1; index >= 0; index--) {
    extensions = aliases[directories[index]];
    if (extensions) break;
  }
  if (!extensions) return entries;
  var seen = new Set();
  return entries.map(function(name) {
    var extension = pathModule.extname(name);
    var replacement = extensions[extension.toLowerCase()];
    return replacement === undefined
      ? name : name.slice(0, -extension.length) + replacement;
  }).filter(function(name) {
    var key = name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

var nativeSaveDirectories =
  globalThis.PMJS_RUNTIME_ENGINE === 'mv' || globalThis.PMJS_RUNTIME_ENGINE === 'mz' ? ['save'] : [];
var configuredSaveDirectories = PMJS.config.virtualFiles && PMJS.config.virtualFiles.saveDirectories;
if (configuredSaveDirectories !== undefined) {
  if (!Array.isArray(configuredSaveDirectories)) throw new TypeError('virtualFiles.saveDirectories must be an array');
  configuredSaveDirectories.forEach(function(directory) {
    if (typeof directory !== 'string' || !directory || directory.charAt(0) === '/' ||
        directory.charAt(0) === '\\' || directory.replace(/\\/g, '/').split('/').includes('..')) {
      throw new TypeError('save directory mounts must be game-relative directories');
    }
    directory = normalizePath(directory).replace(/\/$/, '');
    if (directory === '.') throw new TypeError('the game root cannot be a save directory mount');
    if (!nativeSaveDirectories.includes(directory)) nativeSaveDirectories.push(directory);
  });
}
nativeSaveDirectories.sort(function(left, right) { return right.length - left.length; });

function writablePath(path) {
  var normalized = normalizePath(path);
  if (normalized === '/save' || normalized === '/save/') return '';
  if (normalized.indexOf('/save/') === 0) return normalized.slice(6);
  var relative = normalized.indexOf('/game/') === 0 ? normalized.slice(6) : normalized;
  if (relative.charAt(0) === '/') return null;
  for (var index = 0; index < nativeSaveDirectories.length; index++) {
    var directory = nativeSaveDirectories[index];
    if (relative === directory) return '';
    if (relative.indexOf(directory + '/') === 0) return relative.slice(directory.length + 1);
  }
  return null;
}

var pathModule = Object.assign({}, posixPath, {
  resolve: function() {
    return posixPath.resolve.apply(posixPath, ['/game'].concat(Array.prototype.slice.call(arguments)));
  },
  relative: function(from, to) {
    return posixPath.relative(pathModule.resolve(from), pathModule.resolve(to));
  }
});
pathModule.posix = pathModule;

function fsReadDescriptor(fd, options) {
  var handle = fsDescriptor(fd), chunks = [];
  for (;;) {
    var buffer = Buffer.allocUnsafe(64 * 1024);
    var count = handle.read(buffer, 0, buffer.length, null);
    if (!count) break;
    chunks.push(buffer.subarray(0, count));
  }
  var bytes = Buffer.concat(chunks);
  var encoding = typeof options === 'string' ? options : options && options.encoding;
  return encoding ? bytes.toString(encoding) : bytes;
}

function fsReadContents(path, options) {
  if (typeof path === 'number') return fsReadDescriptor(path, options);
  var writable = writablePath(path);
  var host = writable !== null && NativeHost.storage ? NativeHost.storage : NativeHost.fs;
  var resolved = writable !== null && NativeHost.storage ? writable : gameReadPath(path);
  var result = host === NativeHost.fs ? readGameBytes(resolved) : host.readBytes(resolved);
  return fsDecodeContents(path, options, result);
}

function fsReadContentsAsync(path, options) {
  if (typeof path === 'number') return fsReadDescriptor(path, options);
  var writable = writablePath(path);
  var host = writable !== null && NativeHost.storage ? NativeHost.storage : NativeHost.fs;
  var resolved = writable !== null && NativeHost.storage ? writable : gameReadPath(path);
  return (host === NativeHost.fs ? readGameBytesAsync(resolved) : host.readBytesAsync(resolved)).then(function(result) {
    return fsDecodeContents(path, options, result);
  });
}

function fsDecodeContents(path, options, result) {
  var writable = writablePath(path);
  var encoding = typeof options === 'string' ? options : options && options.encoding;
  var missingFiles = PMJS.config.missingTextFiles || {};
  if (result === null && writable !== null &&
      Object.prototype.hasOwnProperty.call(missingFiles, writable)) {
    result = Buffer.from(String(missingFiles[writable]), 'utf8');
  }
  if (result === null) {
    var error = new Error('ENOENT: ' + path);
    error.code = 'ENOENT';
    throw error;
  }
  var buffer = ArrayBuffer.isView(result)
    ? Buffer.from(result.buffer, result.byteOffset, result.byteLength)
    : Buffer.from(result);
  return encoding ? buffer.toString(encoding) : Buffer.from(buffer);
}

function fsCloseDiscardedReader(reader) {
  Promise.resolve().then(function() { return reader.close(); }).catch(function(error) {
    console.error('[pmjs] file close failed:', error);
  });
}

// Stream descriptors live as long as their stream. Ordinary open() handles
// stay in the descriptor table until the caller closes them.
var fsStreamHandles = new WeakMap();
var fsStreamFinalizer = new FinalizationRegistry(function(discard) { discard(); });

function registerStreamReader(stream, reader, descriptor) {
  // Neither shutdown nor finalization may retain the stream that owns the reader.
  var token = {}, removeStopListener;
  function release() {
    if (descriptor !== null) fsDescriptors.delete(descriptor);
    if (removeStopListener) removeStopListener();
    fsStreamFinalizer.unregister(token);
    var opened = reader;
    reader = null;
    return opened;
  }
  function discard() {
    var opened = release();
    if (opened) fsCloseDiscardedReader(opened);
  }
  fsStreamFinalizer.register(stream, discard, token);
  if (PMJS.tasks.onStop) removeStopListener = PMJS.tasks.onStop(discard);
  return release;
}

function bufferedStreamReader(contents, offset) {
  if (contents === null) return null;
  var bytes = Buffer.from(contents);
  function read(size) {
    var chunk = bytes.subarray(offset, offset + size);
    offset += chunk.length;
    return chunk;
  }
  return {
    read: read,
    readAt: function(size, at) { return bytes.subarray(at, at + size); },
    readAsync: async function(size) { return read(size); },
    stat: function(options) {
      return { size: options && options.bigint ? BigInt(bytes.length) : bytes.length,
        isFile: function() { return true; }, isDirectory: function() { return false; },
        isSymbolicLink: function() { return false; } };
    },
    close: function() { bytes = null; }
  };
}

function descriptorStreamReader(fd, position, autoClose) {
  return {
    readAsync: function(size) {
      var buffer = Buffer.allocUnsafe(size);
      var count = fsModule.readSync(fd, buffer, 0, size, position);
      if (position !== undefined) position += count;
      return buffer.subarray(0, count);
    },
    close: function() {
      if (autoClose && fsDescriptors.has(fd)) fsModule.closeSync(fd);
    }
  };
}

function FsReadStream(path, options) {
  options = typeof options === 'string' ? { encoding: options } : options || {};
  var start = options.start === undefined ? 0 : options.start;
  var end = options.end === undefined ? Infinity : options.end;
  function validateRange(value, name, infinity) {
    var error;
    if (typeof value !== 'number') {
      error = new TypeError(name + ' must be a number'); error.code = 'ERR_INVALID_ARG_TYPE';
    } else if (!(infinity && value === Infinity) && (!Number.isSafeInteger(value) || value < 0)) {
      error = new RangeError(name + ' must be a non-negative safe integer'); error.code = 'ERR_OUT_OF_RANGE';
    }
    if (error) throw error;
  }
  validateRange(start, 'start', false);
  validateRange(end, 'end', true);
  if (start > end) {
    var rangeError = new RangeError('start must not exceed end');
    rangeError.code = 'ERR_OUT_OF_RANGE'; throw rangeError;
  }
  var Readable = globalThis.__pmjsBuiltinRequire('stream').Readable;
  var reader, descriptor = null, demand = 0, queued = false, position = start;
  var releaseReader;
  function detachReader() {
    fsStreamHandles.delete(stream);
    stream.fd = null;
    reader = null;
    return releaseReader && releaseReader();
  }
  function discardReader() {
    var closing = detachReader();
    if (closing) fsCloseDiscardedReader(closing);
  }
  function scheduleRead() {
    if (!reader || !demand || queued || stream.destroyed) return;
    queued = true;
    PMJS.tasks.enqueue(function() {
      if (stream.destroyed) { queued = false; return; }
      var size = Math.min(demand, end === Infinity ? Infinity : end - position + 1);
      var reading = reader;
      demand = 0;
      Promise.resolve().then(function() { return size > 0 ? reading.readAsync(size) : Buffer.alloc(0); }).then(function(contents) {
        PMJS.tasks.enqueue(function() {
          queued = false;
          if (stream.destroyed) return;
          position += contents.byteLength;
          if (!contents.byteLength) { stream.push(null); return; }
          stream.push(contents);
          if (!stream.destroyed && position > end) stream.push(null);
          scheduleRead();
        }, { discard: discardReader });
      }, function(error) {
        PMJS.tasks.enqueue(function() { queued = false; stream.destroy(error); }, { discard: discardReader });
      });
    }, { discard: discardReader });
  }

  var stream = new Readable({
    encoding: options.encoding,
    highWaterMark: options.highWaterMark === undefined ? 64 * 1024 : options.highWaterMark,
    read: function(size) { demand = size || 1; scheduleRead(); },
    destroy: function(error, callback) {
      var closing = detachReader();
      Promise.resolve().then(function() { if (closing) return closing.close(); }).then(
        function() { callback(error); }, function(closeError) { callback(error || closeError); });
    }
  });
  var guestStream = typeof PMJS.tasks.wrapNodeEmitter === 'function'
    ? PMJS.tasks.wrapNodeEmitter(stream, ['emit', 'push', 'read']) : stream;
  if (options.fd != null) {
    stream.fd = options.fd;
    reader = descriptorStreamReader(options.fd, options.start, options.autoClose !== false);
    releaseReader = registerStreamReader(stream, reader, null);
    return guestStream;
  }
  stream.fd = null;
  stream.path = path;
  PMJS.tasks.enqueue(function() {
    if (stream.destroyed) return;
    Promise.resolve().then(function() {
      var writable = writablePath(path);
      var host = writable !== null && NativeHost.storage ? NativeHost.storage : NativeHost.fs;
      var resolved = writable !== null && NativeHost.storage ? writable : gameReadPath(path);
      var opening = host === NativeHost.fs && needsDecodedGameRead(resolved)
        ? readGameBytesAsync(resolved).then(function(bytes) { return bufferedStreamReader(bytes, start); })
        : host.openReadAsync(resolved, start);
      return opening.then(function(opened) {
        var missingFiles = PMJS.config.missingTextFiles || {};
        if (!opened && writable !== null && Object.prototype.hasOwnProperty.call(missingFiles, writable)) {
          opened = bufferedStreamReader(Buffer.from(String(missingFiles[writable]), 'utf8'), start);
        }
        if (!opened) {
          var error = new Error('ENOENT: ' + path); error.code = 'ENOENT'; throw error;
        }
        PMJS.tasks.enqueue(function() {
          if (stream.destroyed) { fsCloseDiscardedReader(opened); return; }
          reader = opened;
          if (opened.descriptor || opened.stat) {
            var fs = globalThis.__pmjsBuiltinRequire('fs');
            descriptor = nextFsDescriptor++;
            fsStreamHandles.set(stream, {
              read: function(buffer, offset, length, at) {
                if (offset && typeof offset === 'object') {
                  at = offset.position; length = offset.length; offset = offset.offset;
                }
                var target = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
                offset = offset === undefined ? 0 : offset;
                length = length === undefined ? target.length - offset : length;
                var sequential = at == null || at === -1;
                if (!sequential && opened.descriptor) return fs.readSync(opened.descriptor(), target, offset, length, at);
                if (![offset, length].every(Number.isSafeInteger) || offset < 0 || length < 0 ||
                    offset + length > target.length || (!sequential && (!Number.isSafeInteger(at) || at < 0))) {
                  throw new RangeError('invalid file read range');
                }
                var chunk = sequential ? opened.read(length) : opened.readAt(length, at);
                if (sequential) position += chunk.byteLength;
                return Buffer.from(chunk).copy(target, offset);
              },
              write: function() { throw Object.assign(new Error('file is read-only'), { code: 'EBADF' }); },
              stat: function(options) {
                return opened.descriptor ? fs.fstatSync(opened.descriptor(), options) : opened.stat(options);
              },
              sync: function() { if (opened.descriptor) fs.fsyncSync(opened.descriptor()); },
              close: function() { stream.destroy(); }
            });
            fsDescriptors.set(descriptor, new WeakRef(stream));
            stream.fd = descriptor;
          }
          releaseReader = registerStreamReader(stream, opened, descriptor);
          stream.emit('open', descriptor);
          stream.emit('ready');
          scheduleRead();
        }, { discard: function() {
          fsCloseDiscardedReader(opened);
        } });
      });
    }).catch(function(error) { PMJS.tasks.enqueue(function() { stream.destroy(error); }); });
  });
  return guestStream;
}

// Callbacks given to game code follow NW.js uncaught-exception semantics (see scheduler.js).
function deliverNodeCallback(callback) {
  PMJS.tasks.enqueue(callback, { errorMode: 'uncaught' });
}
var readFileCallbackWarningEmitted = false;
function warnMissingReadFileCallback() {
  if (readFileCallbackWarningEmitted) return;
  readFileCallbackWarningEmitted = true;
  var warning = new Error('Calling an asynchronous function without callback is deprecated.');
  warning.name = 'DeprecationWarning';
  warning.code = 'DEP0013';
  if (!globalThis.process || !globalThis.process.emit || !globalThis.process.emit('warning', warning)) {
    console.warn(warning.stack || warning);
  }
}

function ensureAsyncCallback(callback) {
  if (typeof callback === 'function') return callback;
  warnMissingReadFileCallback();
  return function(error) { if (error) throw error; };
}

var fsModule = {
  existsSync: function(path) {
    var writable = writablePath(path);
    return writable !== null && NativeHost.storage
      ? (writable === '' || NativeHost.storage.exists(writable))
      : NativeHost.fs.exists(gameReadPath(path));
  },
  readFileSync: function(path, options) {
    return fsReadContents(path, options);
  },
  readFile: function(path, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    callback = ensureAsyncCallback(callback);
    PMJS.tasks.enqueue(function() {
      Promise.resolve().then(function() { return fsReadContentsAsync(path, options); }).then(
        function(result) { deliverNodeCallback(function() { return callback(null, result); }); },
        function(error) { deliverNodeCallback(function() { return callback(error, null); }); });
    });
  },
  createReadStream: function(path, options) { return new FsReadStream(path, options); },
  writeFileSync: function(path, contents, options) {
    var encoding = typeof options === 'string' ? options : options && options.encoding;
    var flag = typeof options === 'object' && options ? options.flag : 'w';
    if (flag !== undefined && ['w', 'wx', 'a', 'ax'].indexOf(flag) < 0) {
      throw Object.assign(new Error('unsupported filesystem write flag: ' + flag), { code: 'EINVAL' });
    }
    var bytes = ArrayBuffer.isView(contents)
      ? Buffer.from(contents.buffer, contents.byteOffset, contents.byteLength)
      : Buffer.from(String(contents), encoding || 'utf8');
    if (typeof path === 'number') {
      var handle = fsDescriptor(path);
      for (var offset = 0; offset < bytes.length;) {
        var written = handle.write(bytes, offset, bytes.length - offset, null);
        if (!written) throw Object.assign(new Error('file write made no progress'), { code: 'EIO' });
        offset += written;
      }
      return;
    }
    var writable = writablePath(path);
    var host = writable !== null ? NativeHost.storage : NativeHost.fs;
    if (!host) throw new Error('EACCES: ' + path);
    var resolved = writable !== null ? writable : gameReadPath(path);
    if (flag === 'a' && writable !== null) {
      var missingFiles = PMJS.config.missingTextFiles || {};
      if (Object.prototype.hasOwnProperty.call(missingFiles, resolved) && !host.exists(resolved)) {
        var initial = Buffer.from(String(missingFiles[resolved]), 'utf8');
        try {
          host.writeBytes(resolved, Buffer.concat([initial, bytes]), { exclusive: true });
          return;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
    }
    if (typeof host.writeBytes === 'function') host.writeBytes(resolved, bytes, {
      flag: flag || 'w',
      readPrevious: flag === 'a' && writable === null && needsDecodedGameRead(resolved)
        ? function() { return readGameBytes(resolved); } : undefined
    });
    else if (writable !== null && (flag || 'w') === 'w' && typeof contents === 'string' && (!encoding || encoding === 'utf8')) {
      host.writeText(resolved, contents);
    } else throw new Error('filesystem byte writes are unavailable');
  },
  writeFile: function(path, contents, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    callback = ensureAsyncCallback(callback);
    var error = null;
    try { fsModule.writeFileSync(path, contents, options); } catch (caught) { error = caught; }
    deliverNodeCallback(function() { return callback(error); });
  },
  appendFileSync: function(path, contents, options) {
    var flag = typeof options === 'object' && options && options.flag !== undefined ? options.flag : 'a';
    var encoding = typeof options === 'string' ? options : options && options.encoding;
    fsModule.writeFileSync(path, contents, { flag: flag, encoding: encoding });
  },
  mkdirSync: function(path, options) {
    var writable = writablePath(path);
    var host = writable !== null ? NativeHost.storage : NativeHost.fs;
    if (!host) throw new Error('EACCES: ' + path);
    if (writable === '' && !(options && options.recursive)) throw Object.assign(new Error('EEXIST: ' + path), { code: 'EEXIST' });
    if (writable === '') return;
    var relative = writable !== null ? writable : gamePath(path);
    var first = (host.mkdir || host.makeDirectory).call(host, relative, options);
    if (first === undefined || !(options && options.recursive)) return;
    var normalized = normalizePath(path);
    if (String(path).indexOf('./') === 0) normalized = './' + normalized;
    if (writable !== null) first = posixPath.relative(host.resolvePath(''), first);
    var suffix = posixPath.relative(first, relative);
    return suffix ? normalized.split('/').slice(0, -suffix.split('/').length).join('/') : normalized;
  },
  mkdir: function(path, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    callback = ensureAsyncCallback(callback);
    var result, error = null;
    try { result = fsModule.mkdirSync(path, options); } catch (caught) { error = caught; }
    deliverNodeCallback(function() { return callback(error, result); });
  },
  unlinkSync: function(path) {
    var writable = writablePath(path);
    var host = writable !== null ? NativeHost.storage : NativeHost.fs;
    if (!host) throw new Error('EACCES: ' + path);
    if (fsModule.lstatSync(path).isDirectory()) throw Object.assign(new Error('EISDIR: ' + path), { code: 'EISDIR' });
    var files = NativeHost.runtime && NativeHost.runtime.gameFiles;
    var resolved = writable !== null ? writable : gameReadPath(path);
    if (writable === null && files && typeof files.remove === 'function') files.remove(resolved);
    else host.remove(resolved);
  },
  unlink: function(path, callback) {
    callback = ensureAsyncCallback(callback);
    var error = null;
    try { fsModule.unlinkSync(path); } catch (caught) { error = caught; }
    deliverNodeCallback(function() { return callback(error); });
  },
  renameSync: function(from, to) {
    var source = writablePath(from);
    var destination = writablePath(to);
    if ((source === null) !== (destination === null)) {
      var error = new Error('EXDEV: ' + from);
      error.code = 'EXDEV';
      throw error;
    }
    var host = source !== null ? NativeHost.storage : NativeHost.fs;
    var files = NativeHost.runtime && NativeHost.runtime.gameFiles;
    if (source === null && files && typeof files.rename === 'function') files.rename(gameReadPath(from), gameReadPath(to));
    else host.rename(source !== null ? source : gameReadPath(from),
      destination !== null ? destination : gameReadPath(to));
  },
  rename: function(from, to, callback) {
    callback = ensureAsyncCallback(callback);
    var error = null;
    try { fsModule.renameSync(from, to); } catch (caught) { error = caught; }
    deliverNodeCallback(function() { return callback(error); });
  },
  readdirSync: function(path, options) {
    if (!fsModule.statSync(path).isDirectory()) throw Object.assign(new Error('ENOTDIR: ' + path),
      { code: 'ENOTDIR', path: String(path), syscall: 'scandir' });
    var writable = writablePath(path);
    var entries = writable !== null && NativeHost.storage
      ? NativeHost.storage.readDirectory(writable)
      : NativeHost.fs.readDirectory(gamePath(path));
    if (entries === null) throw Object.assign(new Error('ENOENT: ' + path), { code: 'ENOENT' });
    var names = writable !== null ? entries : gameDirectoryEntries(path, entries);
    if (options && options.withFileTypes) return names.map(function(name) {
      var stats = fsModule.lstatSync(pathModule.join(String(path), name));
      return { name: name, isFile: stats.isFile.bind(stats), isDirectory: stats.isDirectory.bind(stats),
        isSymbolicLink: stats.isSymbolicLink.bind(stats) };
    });
    var encoding = typeof options === 'string' ? options : options && options.encoding;
    return encoding === 'buffer' ? names.map(function(name) { return Buffer.from(name); }) : names;
  },
  statSync: function(path, options) { return fsMetadata('stat', path, options); },
  lstatSync: function(path, options) { return fsMetadata('lstat', path, options); },
  accessSync: function(path, mode) { return fsMetadata('access', path, mode || 0); },
  rmdirSync: function(path, options) { return fsMetadata('removeDirectory', path, options); },
  rmSync: function(path, options) {
    if (options && options.force && !fsModule.existsSync(path)) return;
    if (fsModule.statSync(path).isDirectory()) {
      if (!options || !options.recursive) throw Object.assign(new Error('EISDIR: ' + path), { code: 'EISDIR' });
      return fsMetadata('removeDirectory', path, options);
    }
    return fsModule.unlinkSync(path);
  },
  realpathSync: function(path) { fsModule.statSync(path); return pathModule.resolve(path); },
  copyFileSync: function(source, destination, flags) {
    if (flags && (flags & 1) && fsModule.existsSync(destination)) {
      throw Object.assign(new Error('EEXIST: ' + destination), { code: 'EEXIST' });
    }
    fsModule.writeFileSync(destination, fsModule.readFileSync(source));
  },
  stat: function(path, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    if (typeof callback !== 'function') throw new TypeError('stat requires a callback');
    var result, error = null;
    try { result = fsModule.statSync(path, options); } catch (caught) { error = caught; }
    deliverNodeCallback(function() { return callback(error, result); });
  }
};

var fsDescriptors = new Map(), nextFsDescriptor = 3;
function fsDescriptor(fd) {
  var handle = fsDescriptors.get(fd);
  if (handle instanceof WeakRef) handle = fsStreamHandles.get(handle.deref());
  if (!handle) throw Object.assign(new Error('bad file descriptor: ' + fd), { code: 'EBADF' });
  return handle;
}
function decodedFileHandle(raw, name) {
  var bytes, position = 0;
  try {
    if (!raw.stat().isFile()) return raw;
    var contents = readGameBytes(name);
    if (contents === null) throw Object.assign(new Error('ENOENT: ' + name), { code: 'ENOENT' });
    bytes = Buffer.from(contents);
  } catch (error) { raw.close(); throw error; }
  return {
    read: function(buffer, offset, length, at) {
      if (offset && typeof offset === 'object') {
        at = offset.position; length = offset.length; offset = offset.offset;
      }
      var target = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      offset = offset === undefined ? 0 : offset;
      length = length === undefined ? target.length - offset : length;
      var sequential = at == null || at === -1;
      at = sequential ? position : Number(at);
      if (![offset, length, at].every(Number.isSafeInteger) || offset < 0 || length < 0 ||
          at < 0 || offset + length > target.length) throw new RangeError('invalid file read range');
      var count = bytes.copy(target, offset, Math.min(at, bytes.length), Math.min(at + length, bytes.length));
      if (sequential) position += count;
      return count;
    },
    write: function() { throw Object.assign(new Error('file is read-only'), { code: 'EBADF' }); },
    stat: function(options) {
      var result = raw.stat(options);
      result.size = typeof result.size === 'bigint' ? BigInt(bytes.length) : bytes.length;
      return result;
    },
    sync: function() { raw.sync(); },
    close: function() { bytes = null; raw.close(); }
  };
}
fsModule.openSync = function(path, flags, mode) {
  var writable = writablePath(path), host = writable !== null ? NativeHost.storage : NativeHost.fs;
  if (!host || !host.openFile) throw Object.assign(new Error('file descriptors unavailable: ' + path), { code: 'ENOSYS' });
  var resolved = writable !== null ? writable : gameReadPath(path);
  var constants = fsModule.constants;
  var readOnly = typeof flags === 'number'
    ? !(flags & (constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | constants.O_APPEND))
    : flags === undefined || flags === 'r' || flags === 'rs' || flags === 'sr';
  var decode = writable === null && needsDecodedGameRead(resolved);
  var handle = host.openFile(resolved, flags, mode, decode && !readOnly ? readGameBytes : undefined);
  if (decode && readOnly) handle = decodedFileHandle(handle, resolved);
  var fd = nextFsDescriptor++; fsDescriptors.set(fd, handle); return fd;
};
fsModule.closeSync = function(fd) {
  var handle = fsDescriptor(fd);
  try { handle.close(); } finally { fsDescriptors.delete(fd); }
};
fsModule.readSync = function(fd, buffer, offset, length, position) { return fsDescriptor(fd).read(buffer, offset, length, position); };
fsModule.writeSync = function(fd) { return fsDescriptor(fd).write.apply(null, Array.prototype.slice.call(arguments, 1)); };
fsModule.fstatSync = function(fd, options) { return fsDescriptor(fd).stat(options); };
fsModule.fsyncSync = function(fd) { return fsDescriptor(fd).sync(); };
fsModule.open = function(path, flags, mode, callback) {
  if (typeof mode === 'function') { callback = mode; mode = undefined; }
  var result, error = null;
  try { result = fsModule.openSync(path, flags, mode); } catch (caught) { error = caught; }
  deliverNodeCallback(function() { callback(error, result); });
};
['close', 'fstat', 'fsync'].forEach(function(method) {
  fsModule[method] = function(fd, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    var result, error = null;
    try { result = fsModule[method + 'Sync'](fd, options); } catch (caught) { error = caught; }
    deliverNodeCallback(function() { callback(error, result); });
  };
});
fsModule.read = function(fd, buffer, offset, length, position, callback) {
  if (arguments.length <= 4) {
    callback = arguments[arguments.length - 1];
    var options = {};
    if (ArrayBuffer.isView(buffer)) {
      if (arguments.length === 4 && offset) options = offset;
    } else {
      if (arguments.length === 3 && buffer) options = buffer;
      buffer = options.buffer ?? Buffer.alloc(16384);
    }
    offset = options.offset ?? 0;
    length = options.length ?? buffer.byteLength - offset;
    position = options.position ?? null;
  }
  if (typeof callback !== 'function') throw new TypeError('read callback must be a function');
  var count = 0, error = null;
  try { count = fsModule.readSync(fd, buffer, offset, length, position); } catch (caught) { error = caught; }
  deliverNodeCallback(function() { callback(error, count, buffer); });
};
fsModule.write = function(fd) {
  var args = Array.prototype.slice.call(arguments, 1), callback = args.pop(), count, error = null;
  try { count = fsModule.writeSync.apply(null, [fd].concat(args)); } catch (caught) { error = caught; }
  deliverNodeCallback(function() { callback(error, count, args[0]); });
};
if (PMJS.tasks && typeof PMJS.tasks.onStop === 'function') PMJS.tasks.onStop(function() {
  for (var handle of fsDescriptors.values()) {
    if (!(handle instanceof WeakRef)) handle.close();
  }
  fsDescriptors.clear();
});

function fsMetadata(method, path, options) {
  var writable = writablePath(path);
  var host = writable !== null ? NativeHost.storage : NativeHost.fs;
  try { return host[method](writable !== null ? writable : gameReadPath(path), options); }
  catch (error) {
    if ((method === 'stat' || method === 'lstat') && options && options.throwIfNoEntry === false && error.code === 'ENOENT') return;
    if (error.code) {
      error.path = String(path);
      if (!error.syscall) error.syscall = method;
    }
    throw error;
  }
}
fsModule.constants = globalThis.__pmjsBuiltinRequire('fs').constants;
['appendFile', 'readdir', 'lstat', 'access', 'rmdir', 'rm', 'realpath', 'copyFile'].forEach(function(name) {
  fsModule[name] = function() {
    var args = Array.prototype.slice.call(arguments), callback = args.pop();
    if (typeof callback !== 'function') throw new TypeError(name + ' requires a callback');
    var result, error = null;
    try { result = fsModule[name + 'Sync'].apply(fsModule, args); } catch (caught) { error = caught; }
    deliverNodeCallback(function() {
      if (['access', 'rmdir', 'rm', 'appendFile', 'copyFile'].indexOf(name) >= 0) return callback(error);
      return callback(error, result);
    });
  };
});
fsModule.promises = {};
['readFile', 'writeFile', 'appendFile', 'mkdir', 'unlink', 'rename', 'readdir', 'stat',
  'lstat', 'access', 'rmdir', 'rm', 'realpath', 'copyFile'].forEach(function(name) {
  fsModule.promises[name] = function() {
    var args = Array.prototype.slice.call(arguments);
    return new Promise(function(resolve, reject) {
      args.push(function(error, result) { if (error) reject(error); else resolve(result); });
      fsModule[name].apply(fsModule, args);
    });
  };
});
