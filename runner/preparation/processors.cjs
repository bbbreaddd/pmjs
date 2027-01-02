'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { inventory } = require('./discovery.cjs');
const { fileIdentity, readBoundedFile } = require('./files.cjs');

const MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_PROCESSOR_FILES = 32;
const MAX_DISCOVERED_FILES = 100000;
const MAX_OUTPUTS = 4096;
const PROCESSOR_SUFFIX = '.pmjs-processor.cjs';
const ID = /^[a-z][a-z0-9_-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function relative(name) {
  return typeof name === 'string' && name.length > 0 && !name.includes('\\') &&
    !name.includes('\0') && !path.posix.isAbsolute(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..');
}
function fileInside(root, name) {
  if (!relative(name)) throw new Error('invalid port source path: ' + name);
  const actual = fs.realpathSync(path.join(root, ...name.split('/')));
  const base = fs.realpathSync(root);
  if (!actual.startsWith(base + path.sep) || !fs.statSync(actual).isFile())
    throw new Error('port source outside game: ' + name);
  return actual;
}
function loadProcessor(filename) {
  if (!filename.endsWith('.cjs')) throw new Error('port processor must be a .cjs file');
  const processor = require(filename);
  if (!processor || !ID.test(processor.id) || !Number.isSafeInteger(processor.version) ||
      processor.version < 1 || !(Array.isArray(processor.outputs) &&
      processor.outputs.length > 0 && processor.outputs.length <= MAX_OUTPUTS ||
      typeof processor.discover === 'function' && typeof processor.generate === 'function')) {
    throw new Error('invalid port processor manifest: ' + filename);
  }
  // `files` declares the self-contained sibling modules the entry file requires;
  // they are copied beside it so packaged processors resolve their own imports.
  const files = processor.files ?? [];
  if (!Array.isArray(files) || files.length > MAX_PROCESSOR_FILES) {
    throw new Error('invalid port processor file list: ' + filename);
  }
  const declared = new Set();
  for (const file of files) {
    if (typeof file !== 'string' || !relative(file) || file.endsWith(PROCESSOR_SUFFIX) ||
        declared.has(file) || !file.endsWith('.cjs')) {
      throw new Error('invalid port processor file: ' + filename);
    }
    declared.add(file);
  }
  const ids = new Set();
  for (const entry of processor.outputs || []) {
    if (!entry || !ID.test(entry.id) || !relative(entry.source) ||
        typeof entry.generate !== 'function' || ids.has(entry.id)) {
      throw new Error('invalid/duplicate port output: ' + filename);
    }
    ids.add(entry.id);
  }
  return processor;
}
function scanProcessorFiles(roots) {
  const found = new Set(), visited = new Set();
  function visit(directory) {
    let real;
    try { real = fs.realpathSync(directory); } catch { return; }
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
      const filename = path.join(real, entry.name);
      if (entry.isDirectory()) visit(filename);
      else if (entry.isFile() && entry.name.endsWith(PROCESSOR_SUFFIX)) found.add(filename);
    }
  }
  for (const root of roots || []) {
    try {
      const stat = fs.statSync(root);
      visit(stat.isDirectory() ? root : path.dirname(root));
    } catch (_) {}
  }
  return [...found].sort();
}
function discoverAdapterProcessors(adapterFiles) {
  return scanProcessorFiles(adapterFiles);
}
function discoverBundledProcessors(bundleRoot) {
  return bundleRoot ? scanProcessorFiles([path.join(bundleRoot, 'preparation')]) : [];
}
function selectedOutputs(processor, files, sourcePath, inspect) {
  if (typeof processor.discover !== 'function') return processor.outputs;
  if (files.length > MAX_DISCOVERED_FILES) throw new Error('too many game files for port discovery');
  const fileSet = new Set(files);
  const read = name => {
    if (!fileSet.has(name)) throw new Error('undeclared discovery source: ' + name);
    const filename = sourcePath(name);
    const descriptor = fs.openSync(filename, 'r');
    let bytes;
    try {
      const before = fs.fstatSync(descriptor, { bigint: true });
      if (!before.isFile() || before.size > BigInt(MAX_INPUT_BYTES)) throw new Error('oversized port input');
      bytes = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < bytes.length;) {
        const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
        if (!count) throw new Error('port discovery input changed while reading');
        offset += count;
      }
      if (fileIdentity(before) !== fileIdentity(fs.fstatSync(descriptor, { bigint: true })))
        throw new Error('port discovery input changed while reading');
    } finally { fs.closeSync(descriptor); }
    inspect?.(name, filename, bytes);
    return bytes;
  };
  const selected = processor.discover({ files, read });
  if (!Array.isArray(selected) || selected.length > MAX_OUTPUTS)
    throw new Error('port discovery must return 0-' + MAX_OUTPUTS + ' outputs');
  const found = new Set();
  return selected.map(item => {
    if (typeof item === 'string') item = { source: item };
    if (!item || typeof item.source !== 'string' || !fileSet.has(item.source))
      throw new Error('port discovery selected missing/invalid source');
    // Natural default: filename minus extension. Collisions require explicit IDs.
    const defaultId = path.posix.basename(item.source).replace(/\.[^.]+$/, '').toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-');
    const id = item.id || defaultId;
    if (!ID.test(id) || found.has(id)) throw new Error('invalid/duplicate discovered output: ' + id);
    found.add(id);
    return { id, source: item.source,
      generate: bytes => processor.generate(bytes, { id, source: item.source }) };
  });
}
function buildPortPreparation({ bundleRoot, processors = [], adapters = [] }) {
  processors = [...new Set([...processors, ...discoverAdapterProcessors(adapters)])];
  const descriptors = [];
  const used = new Set();
  for (const filename of processors) {
    const absolute = fs.realpathSync(filename);
    const processor = loadProcessor(absolute);
    // A package may be built without the user's game files. Keep the processor
    // in the bundle; the device will discover eligible inputs on first launch.
    if (used.has(processor.id)) throw new Error('duplicate port processor ID: ' + processor.id);
    used.add(processor.id);
    const directory = `preparation/${processor.id}`;
    const entryFile = `${directory}/${processor.id}${PROCESSOR_SUFFIX}`;
    const destination = path.join(bundleRoot, entryFile);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(absolute, destination, fs.constants.COPYFILE_EXCL);
    const packagedFiles = [];
    for (const file of processor.files ?? []) {
      const record = { path: `${directory}/${file}` };
      const source = fileInside(path.dirname(absolute), file);
      if (!fs.statSync(source).isFile()) throw new Error('missing port processor file: ' + file);
      const target = path.join(bundleRoot, record.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      record.sha256 = hash(fs.readFileSync(target));
      packagedFiles.push(record);
    }
    const records = [];
    descriptors.push({ id: processor.id, version: processor.version,
      processor: entryFile, processorSha256: hash(fs.readFileSync(destination)),
      ...(packagedFiles.length ? { files: packagedFiles } : {}),
      outputs: records });
  }
  return descriptors;
}
function verifyPortDescriptor(bundleRoot, records, verifyOutputs = true) {
  if (records === undefined) return [];
  if (!Array.isArray(records) || records.length > 32) throw new Error('invalid port preparation descriptors');
  const names = new Set(), ids = new Set();
  for (const desc of records) {
    if (!desc || !ID.test(desc.id) || ids.has(desc.id) ||
        (desc.version !== undefined && (!Number.isSafeInteger(desc.version) || desc.version < 1)) ||
        desc.processor !== `preparation/${desc.id}/${desc.id}${PROCESSOR_SUFFIX}` ||
        !HASH.test(desc.processorSha256) ||
        !Array.isArray(desc.outputs) || desc.outputs.length > MAX_OUTPUTS)
      throw new Error('invalid port preparation descriptor');
    ids.add(desc.id);
    const declaredFiles = desc.files ?? [];
    if (!Array.isArray(declaredFiles) || declaredFiles.length > MAX_PROCESSOR_FILES)
      throw new Error('invalid port processor file list');
    const directory = `preparation/${desc.id}`;
    const packaged = new Set([desc.processor]);
    for (const descriptor of declaredFiles) {
      if (!descriptor || typeof descriptor.path !== 'string' ||
          !relative(descriptor.path) || !descriptor.path.endsWith('.cjs') ||
          !descriptor.path.startsWith(directory + '/') || packaged.has(descriptor.path) ||
          !HASH.test(descriptor.sha256))
        throw new Error('invalid port processor file descriptor');
      packaged.add(descriptor.path);
    }
    const processor = fileInside(bundleRoot, desc.processor);
    if (hash(fs.readFileSync(processor)) !== desc.processorSha256)
      throw new Error('port processor hash mismatch');
    for (const descriptor of declaredFiles) {
      const file = fileInside(bundleRoot, descriptor.path);
      if (hash(fs.readFileSync(file)) !== descriptor.sha256)
        throw new Error('port processor file hash mismatch: ' + descriptor.path);
    }
    const outputs = new Set();
    for (const item of desc.outputs) {
      if (!item || !ID.test(item.id) || outputs.has(item.id) || !relative(item.source) ||
          !HASH.test(item.sourceSha256)) throw new Error('invalid port output descriptor');
      outputs.add(item.id);
      const expected = `assets/ports/${desc.id}/${item.id}.pma1`;
      if (item.file !== undefined || item.sha256 !== undefined) {
        if (item.file !== expected || !HASH.test(item.sha256)) throw new Error('invalid port output file');
        if (verifyOutputs) {
          const file = fileInside(bundleRoot, item.file);
          if (fs.statSync(file).size > MAX_OUTPUT_BYTES + 1024 * 1024 ||
              hash(fs.readFileSync(file)) !== item.sha256)
            throw new Error('port output hash mismatch');
        }
        names.add(item.file);
      }
    }
  }
  return names;
}
async function processorRecords({ bundleRoot, descriptors, adapters, logger, files, session }) {
  if (Array.isArray(descriptors) && descriptors.length) return descriptors.filter(desc => {
    const valid = desc && ID.test(desc.id) && relative(desc.processor);
    if (!valid) {
      session.outcome('port:declaration', 'ordinary-failure', 'invalid optional port processor declaration');
      logger.warn('[pmjs] invalid optional port processor declaration');
    }
    return valid;
  });
  const filenames = [...discoverBundledProcessors(bundleRoot), ...discoverAdapterProcessors(adapters)];
  const records = [];
  for (const filename of [...new Set(filenames)]) {
    try {
      delete require.cache[filename];
      const processor = loadProcessor(filename), helpers = [];
      for (const name of processor.files || []) {
        const file = fileInside(path.dirname(filename), name);
        helpers.push({ path: name, sha256: await files.hash(file, 'processor') });
      }
      records.push({ id: processor.id, version: processor.version, sourceFile: filename,
        processorSha256: await files.hash(filename, 'processor'), files: helpers, outputs: [] });
    } catch (error) {
      session.outcome('port:' + filename, 'ordinary-failure', error.message);
      logger.warn(`[pmjs] ignoring invalid port processor ${filename}: ${error.message}`);
    }
  }
  return records;
}

async function prepareForRun({ gameRoot, bundleRoot, descriptors, adapters = [],
  compressArtifact, decompressArtifact, logger = console, session = null }) {
  if (!session) throw new Error('port preparation requires a preparation session');
  const resolved = new Map(), assets = session.native.assets, files = session.files;
  session.processorFiles = new Set();
  session.portDependencies = new Map();
  session.portArtifactHashes = {};
  session.portDiscoveries = [];
  const sourcePath = logical => assets.sourcePath?.(logical) || fileInside(gameRoot, logical);
  const records = await processorRecords({ bundleRoot, descriptors, adapters, logger, files, session });
  for (const desc of records) {
    try {
      const processorFile = desc.sourceFile || fileInside(bundleRoot, desc.processor);
      session.processorFiles.add(processorFile);
      const processorHash = await files.hash(processorFile, 'processor');
      if (desc.processorSha256 && processorHash !== desc.processorSha256)
        throw new Error('port processor checksum changed');
      const helpers = [];
      for (const item of desc.files || []) {
        const filename = fileInside(desc.sourceFile ? path.dirname(processorFile) : bundleRoot, item.path);
        session.processorFiles.add(filename);
        const checksum = await files.hash(filename, 'processor');
        if (checksum !== item.sha256) throw new Error('port processor helper checksum changed');
        helpers.push([item.path, checksum]);
        delete require.cache[filename];
      }
      delete require.cache[processorFile];
      const processor = loadProcessor(processorFile);
      if (processor.id !== desc.id || desc.version !== undefined && processor.version !== desc.version) throw new Error('port processor identity changed');
      const identity = hash(Buffer.from(JSON.stringify([processorHash, helpers, processor.version])));
      const discoveryInputs = [];
      const outputs = selectedOutputs(processor, session.inventory, sourcePath, (source, filename, bytes) => {
        const receipt = files.inspectSync(filename, bytes, 'port-discovery');
        discoveryInputs.push({ source, file: filename, hash: receipt.hash });
        session.portDependencies.set(source, { source, file: filename, ...files.receipts[filename] });
      });
      if (typeof processor.discover === 'function') session.portDiscoveries.push({
        processor: processorFile, outputs: outputs.map(({ id, source }) => ({ id, source })),
        inputs: discoveryInputs.map(({ source, hash }) => ({ source, hash })) });
      for (const entry of outputs) {
        if (session.shouldCancel()) break;
        const id = desc.id + '/' + entry.id;
        try {
          const input = sourcePath(entry.source);
          if ((await fs.promises.stat(input)).size > MAX_INPUT_BYTES) throw new Error('port input exceeds preparation limit');
          const inputHash = await files.hash(input, 'port-input');
          session.portDependencies.set(entry.source, { source: entry.source, file: input, ...files.receipts[input] });
          const key = hash(Buffer.from(JSON.stringify([identity, entry.id, entry.source, inputHash, discoveryInputs.map(input => [input.source, input.hash])])));
          const directory = session.directory('port/' + desc.id, key);
          const output = path.join(directory, 'data.pma1');
          const previous = session.readManifest(directory);
          if (previous?.sourceHash === inputHash && previous.processor === identity) {
            if (previous.descriptor === null) { session.touch(directory); session.outcome('port:' + id, 'ordinary-choice'); continue; }
            if (await files.hash(output, 'output').catch(() => null) === previous.outputs['data.pma1']) {
              session.portArtifactHashes[id] = previous.outputs['data.pma1'];
              session.touch(directory); session.outcome('port:' + id, 'reused-local'); resolved.set(id, output); continue;
            }
          }
          const dependencies = [{ source: entry.source, hash: inputHash }, ...discoveryInputs.map(({ source, hash }) => ({ source, hash }))];
          let encoded, outcome = 'generated';
          const packaged = desc.outputs?.find(record => record.id === entry.id && record.source === entry.source && record.sourceSha256 === inputHash);
          if (packaged?.file) {
            try {
              const candidate = fileInside(bundleRoot, packaged.file);
              const bytes = await readBoundedFile(candidate, MAX_OUTPUT_BYTES + 1024 * 1024, 'packaged port output');
              if (hash(bytes) !== packaged.sha256) throw new Error('packaged output checksum mismatch');
              if (!decompressArtifact || decompressArtifact(bytes)) { encoded = bytes; outcome = 'reused-package'; }
            } catch (error) { logger.warn(`[pmjs] port preparation ${id}: packaged output unavailable: ${error.message}`); }
          }
          let declined = false;
          if (!encoded) {
            const bytes = await readBoundedFile(input, MAX_INPUT_BYTES, 'port input');
            if (hash(bytes) !== inputHash) throw new Error('port input changed while reading');
            const value = entry.generate ? entry.generate(bytes) : processor.generate(bytes, { id: entry.id, source: entry.source });
            declined = value === null;
            if (!declined) {
              if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array) || !value.length || value.length > MAX_OUTPUT_BYTES)
                throw new Error('invalid port preparation output');
              encoded = compressArtifact ? Buffer.from(compressArtifact(value)) : Buffer.from(value);
            }
          }
          for (const dependency of discoveryInputs)
            if (await files.hash(sourcePath(dependency.source), 'port-discovery') !== dependency.hash) throw new Error('port discovery input changed while preparing');
          if (sourcePath(entry.source) !== input || await files.hash(input, 'port-input') !== inputHash)
            throw new Error('port input changed while preparing');
          if (declined) {
            const record = { id, key, source: entry.source, sourceHash: inputHash, processor: identity, dependencies, outcome: 'ordinary-choice', descriptor: null, outputs: {} };
            session.saveArtifact(directory, record);
            session.outcome('port:' + id, 'ordinary-choice');
            continue;
          }
          const built = await session.produce('port/' + desc.id, key, async stage => {
            await fs.promises.writeFile(path.join(stage, 'data.pma1'), encoded, { flag: 'wx' });
            const outputHash = await files.hash(path.join(stage, 'data.pma1'), 'output');
            return { id, key, source: entry.source, sourceHash: inputHash, processor: identity,
              dependencies, outcome, descriptor: { id }, outputs: { 'data.pma1': outputHash } };
          });
          if (!built) break;
          session.outcome('port:' + id, outcome);
          session.portArtifactHashes[id] = built.manifest.outputs['data.pma1'];
          resolved.set(id, path.join(built.directory, 'data.pma1'));
        } catch (error) { session.outcome('port:' + id, 'ordinary-failure', error.message); logger.warn(`[pmjs] port preparation ${id} unavailable: ${error.message}`); }
      }
    } catch (error) {
      session.outcome('port:' + desc.id, 'ordinary-failure', error.message);
      logger.warn(`[pmjs] port preparation ${desc.id} unavailable: ${error.message}`);
    }
  }
  return resolved;
}

function reader(files, decompressArtifact, { hashes = {}, onInvalid = () => {} } = {}) {
  return name => {
    const file = typeof name === 'string' &&
      (files instanceof Map ? files.get(name) :
       Object.prototype.hasOwnProperty.call(files, name) ? files[name] : null);
    if (!file) return null;
    try {
      if (fs.statSync(file).size > MAX_OUTPUT_BYTES + 1024 * 1024) throw new Error('prepared artifact exceeds size limit');
      const bytes = fs.readFileSync(file);
      if (hashes[name] && hash(bytes) !== hashes[name]) throw new Error('prepared artifact checksum mismatch');
      const value = decompressArtifact ? decompressArtifact(bytes) : bytes;
      if (value === null || value === undefined) throw new Error('prepared artifact could not be decoded');
      return value;
    }
    catch { onInvalid(name); return null; }
  };
}

const processorDiscovery = options => options.portDescriptors?.length ? [] :
  [...new Set([...discoverBundledProcessors(options.bundleRoot), ...discoverAdapterProcessors(options.adapters)])].sort();

function processorInputs(options, session) {
  const prior = session.reuse?.needsPort ? null : session.reuse?.processorInputs;
  const discoveredProcessors = processorDiscovery(options);
  const files = session.processorFiles || Object.keys(prior?.processorHashes || {});
  const processorHashes = {};
  for (const file of [...new Set([...discoveredProcessors, ...files])].sort())
    processorHashes[file] = hash(fs.readFileSync(file));
  for (const file of files) {
    const expected = prior ? prior.processorHashes[file] : session.files.receipts[file]?.hash;
    if (expected !== processorHashes[file]) throw new Error('processor file hash mismatch: ' + file);
  }
  return { discoveredProcessors, processorHashes,
    portDependencies: prior?.portDependencies || [...(session.portDependencies?.values() || [])],
    portDiscoveries: prior?.portDiscoveries || session.portDiscoveries || [] };
}

async function validateProcessors(options, data, checks) {
  const { verifyDependency } = checks;
  const { native, gameRoot, cacheRoot } = options;
  if (JSON.stringify(data.discoveredProcessors) !== JSON.stringify(processorDiscovery(options)))
    throw new Error('processor discovery changed');
  for (const [file, expected] of Object.entries(data.processorHashes))
    if (hash(await fs.promises.readFile(file)) !== expected) throw new Error('processor file changed: ' + file);
  for (const dependency of data.portDependencies) {
    if (!dependency || typeof dependency.source !== 'string' || !/^[a-f0-9]{64}$/.test(dependency.hash || ''))
      throw new Error('invalid port source dependency');
    const resolve = () => native.assets.sourcePath?.(dependency.source) || path.join(gameRoot, dependency.source);
    if (!await verifyDependency(dependency, resolve))
      throw new Error('port source changed: ' + dependency.source);
  }
  if (data.portDiscoveries.length) {
    const files = await inventory(gameRoot, native, cacheRoot, options.sourceRoots);
    checks.inventory = files;
    for (const discovery of data.portDiscoveries) {
      if (!Object.hasOwn(data.processorHashes, discovery.processor)) throw new Error('invalid port discovery processor');
      delete require.cache[discovery.processor];
      const processor = loadProcessor(discovery.processor);
      const inputs = [];
      const outputs = selectedOutputs(processor, files,
        source => native.assets.sourcePath?.(source) || path.join(gameRoot, source),
        (source, file, bytes) => inputs.push({ source, hash: hash(bytes) }));
      if (JSON.stringify(outputs.map(({ id, source }) => ({ id, source }))) !== JSON.stringify(discovery.outputs) ||
          JSON.stringify(inputs) !== JSON.stringify(discovery.inputs))
        throw new Error('port source discovery changed');
    }
  }
}

module.exports = { processorInputs, validateProcessors, buildPortPreparation, verifyPortDescriptor, prepareForRun, reader,
  loadProcessor, selectedOutputs, relative, discoverAdapterProcessors, discoverBundledProcessors };
