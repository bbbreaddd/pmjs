'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');
const { catalogPattern, catalogStem, checksumText, maximumDecodedStateBytes } = require('./metadata.cjs');

const filename = 'preparation.sqlite';
const schemaVersion = 4;
const schema = `
  CREATE TABLE sources(
    path TEXT PRIMARY KEY, identity TEXT NOT NULL, hash TEXT NOT NULL, header TEXT, digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE source_owners(
    path TEXT REFERENCES sources(path) ON DELETE CASCADE, phase TEXT, configuration TEXT,
    PRIMARY KEY(path,phase,configuration)
  ) WITHOUT ROWID;
  CREATE TABLE artifacts(
    id INTEGER PRIMARY KEY, directory TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, key TEXT NOT NULL, owner TEXT NOT NULL,
    processor TEXT, settings TEXT, outcome TEXT, failed INTEGER NOT NULL DEFAULT 0,
    descriptor TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT;
  CREATE INDEX by_key ON artifacts(key);
  CREATE INDEX by_owner ON artifacts(owner);
  CREATE TABLE source_versions(
    id INTEGER PRIMARY KEY, source TEXT NOT NULL, hash TEXT NOT NULL, UNIQUE(source,hash)
  ) STRICT;
  CREATE TABLE dependencies(
    artifact INTEGER REFERENCES artifacts(id) ON DELETE CASCADE, ordinal INTEGER,
    input INTEGER NOT NULL REFERENCES source_versions(id), PRIMARY KEY(artifact,ordinal)
  ) WITHOUT ROWID;
  CREATE INDEX consumers ON dependencies(input,artifact);
  CREATE TABLE outputs(
    artifact INTEGER REFERENCES artifacts(id) ON DELETE CASCADE,
    ordinal INTEGER, path TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(artifact,ordinal)
  ) WITHOUT ROWID;
  CREATE TABLE map_inputs(
    name TEXT PRIMARY KEY, compiler TEXT NOT NULL, compilation TEXT, artifact_key TEXT,
    contract_hash TEXT, tiled INTEGER, sources TEXT, digest TEXT NOT NULL
  ) STRICT;
  CREATE INDEX map_compilations ON map_inputs(compilation,compiler);
  CREATE TABLE map_sources(
    name TEXT REFERENCES map_inputs(name) ON DELETE CASCADE, ordinal INTEGER,
    logical TEXT NOT NULL, file TEXT, identity TEXT, hash TEXT NOT NULL, PRIMARY KEY(name,ordinal)
  ) WITHOUT ROWID;
  CREATE INDEX map_consumers ON map_sources(logical,name);
  CREATE TABLE compilations(key TEXT PRIMARY KEY, demand TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
  CREATE TABLE snapshots(hash TEXT PRIMARY KEY, receipt TEXT) STRICT;
  CREATE TABLE configurations(identity TEXT PRIMARY KEY, position INTEGER NOT NULL) STRICT;
  CREATE TABLE members(
    identity TEXT REFERENCES configurations(identity) ON DELETE CASCADE,
    artifact TEXT NOT NULL, previous INTEGER, PRIMARY KEY(identity,artifact,previous)
  ) WITHOUT ROWID;
  CREATE INDEX membership ON members(artifact);
  CREATE TABLE failures(owner TEXT PRIMARY KEY, reason TEXT NOT NULL) STRICT;
  CREATE TABLE metadata(name TEXT PRIMARY KEY, value BLOB NOT NULL, bytes INTEGER NOT NULL, digest TEXT NOT NULL) STRICT;
  PRAGMA user_version=${schemaVersion};`;

const phaseOf = name => name.startsWith('maps/') ? 'maps' : name.startsWith('port/') ? 'port' : 'images';
const json = value => JSON.stringify(value) ?? null;
function unpack(value) { return value === null ? undefined : JSON.parse(value); }

function corrupt(error) {
  const code = error?.errcode & 255;
  return code === 11 || code === 26; // SQLITE_CORRUPT or SQLITE_NOTADB, including extended codes.
}

class CorruptDatabase extends Error {}

function quarantine(root, error, logger) {
  const file = path.join(root, filename);
  logger.warn('[pmjs] preparation state unavailable; rebuilding: ' + error.message);
  fs.renameSync(file, file + '.damaged');
  for (const name of fs.readdirSync(root))
    if (catalogPattern.test(name)) fs.unlinkSync(path.join(root, name));
}

class AssetDatabase {
  constructor(db, logger, root) {
    this.root = root;
    this.db = db;
    this.logger = logger;
    this.statements = new Map();
    this.stats = { recordsRead: 0, decodedBytes: 0, byKind: {}, indexRowsReturned: 0 };
    this.timing = { calls: 0, durationMs: 0, rows: 0 };
    this.rows = 0;
  }

  statement(query) {
    if (corrupt(this.error)) throw this.error;
    if (!this.statements.has(query)) this.statements.set(query, this.db.prepare(query));
    return this.statements.get(query);
  }

  read(method, query, ...values) {
    try { return this.statement(query)[method](...values); }
    catch (error) {
      if (corrupt(error)) this.error = error;
      throw error;
    }
  }

  *iterate(query) {
    try { yield* this.statement(query).iterate(); }
    catch (error) {
      if (corrupt(error)) this.error = error;
      throw error;
    }
  }

  begin() {
    // The cache lock already serializes writers. Keep one SQLite snapshot for
    // the phase so each lookup needn't lock and recheck the database file.
    if (this.transaction || this.error) return;
    this.db.exec('BEGIN');
    this.transaction = true;
  }

  write(query, ...values) {
    if (corrupt(this.error)) throw this.error;
    if (this.error) return;
    try {
      this.begin();
      const result = this.statement(query).run(...values);
      this.rows += result.changes;
      return result.lastInsertRowid;
    } catch (error) {
      // A full or read-only disk must not prevent using validated outputs for this run.
      this.error = error;
    }
  }

  checkpoint() {
    if (this.error) throw this.error;
    if (!this.transaction) return;
    const started = performance.now();
    const { bytes } = this.read('get', `SELECT (page_count-freelist_count)*page_size +
      coalesce((SELECT sum(max(0,bytes-length(value))) FROM metadata),0) AS bytes
      FROM pragma_page_count,pragma_freelist_count,pragma_page_size`);
    if (bytes > maximumDecodedStateBytes) {
      this.db.exec('ROLLBACK');
      this.transaction = false;
      this.rows = 0;
      this.error = new Error(`preparation database size limit (bytes=${bytes} limit_bytes=${maximumDecodedStateBytes})`);
      throw this.error;
    }
    try { this.db.exec('COMMIT'); }
    catch (error) { this.error = error; throw error; }
    this.transaction = false;
    this.timing.rows += this.rows;
    this.rows = 0;
    ++this.timing.calls;
    this.timing.durationMs += performance.now() - started;
  }

  close() {
    this.db.close();
    if (corrupt(this.error)) {
      quarantine(this.root, this.error, this.logger);
      throw new CorruptDatabase(this.error.message, { cause: this.error });
    }
  }

  checked(kind, name, value, digest) {
    const text = JSON.stringify(value);
    if (checksumText(name + '\0' + text) !== digest) {
      this.logger.warn('[pmjs] preparation ' + kind + ' checksum mismatch: ' + name);
      return undefined;
    }
    this.stats.decodedBytes += Buffer.byteLength(text);
    ++this.stats.recordsRead;
    this.stats.byKind[kind] = (this.stats.byKind[kind] || 0) + 1;
    return value;
  }

  receipt(file) {
    const row = this.read('get', 'SELECT * FROM sources WHERE path=?', file);
    if (!row) return;
    const { identity, hash, header, digest } = row;
    return this.checked('files', file, { identity, hash, ...(header !== null && { header }) }, digest);
  }

  saveReceipt(file, { identity, hash, header }) {
    if (file.startsWith(this.root + path.sep) && file.includes('.stage-', this.root.length)) return;
    this.write(`INSERT INTO sources VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET
      identity=excluded.identity,hash=excluded.hash,header=excluded.header,digest=excluded.digest`, file, identity, hash, header ?? null,
      checksumText(file + '\0' + json({ identity, hash, header })));
  }

  directory(parent, key) {
    const match = this.read('all', 'SELECT directory FROM artifacts WHERE key=? AND failed=0 ORDER BY rowid DESC', key)
      .find(row => path.posix.dirname(row.directory) === parent);
    return match?.directory || parent + '/' + key;
  }

  artifact(directory) {
    const row = this.read('get', 'SELECT * FROM artifacts WHERE directory=?', directory);
    if (!row) return;
    const dependencies = this.read('all', `SELECT source,nullif(hash,'') AS hash FROM dependencies JOIN source_versions ON id=input
      WHERE artifact=? ORDER BY ordinal`, row.id);
    const outputs = this.read('all', 'SELECT path,hash FROM outputs WHERE artifact=? ORDER BY ordinal', row.id);
    const { key, owner, processor, settings, outcome, descriptor } = row;
    if (!this.checked('results', directory, [key, owner, processor, settings, outcome, descriptor, dependencies, outputs], row.digest)) return;
    const value = JSON.parse(descriptor);
    return { ...value, key, processor: unpack(processor), settings: unpack(settings), outcome: outcome ?? undefined,
      dependencies: dependencies.map(input => ({ ...input })),
      outputs: row.phase === 'maps' ? outputs.map(output => ({ ...output })) : Object.fromEntries(outputs.map(o => [o.path, o.hash])),
      ...(row.failed && { failed: true }) };
  }

  saveArtifact(directory, manifest) {
    const { key, processor, settings, outcome, dependencies = [], outputs = {}, failed, ...details } = manifest;
    const owner = details.id || details.filename || details.source || key;
    const inputs = dependencies.map(input => ({ source: input.source || input.logical, hash: input.hash ?? null }));
    const files = Array.isArray(outputs) ? outputs : Object.entries(outputs).map(([path, hash]) => ({ path, hash }));
    const fields = [key, owner, json(processor), json(settings), outcome ?? null, json(details)];
    const digest = checksumText(directory + '\0' + json([...fields, inputs, files]));
    const id = this.write('INSERT OR REPLACE INTO artifacts(directory,phase,key,owner,processor,settings,outcome,descriptor,digest,failed) VALUES(?,?,?,?,?,?,?,?,?,?)',
      directory, phaseOf(directory), ...fields, digest, +!!failed);
    if (!id) return;
    const versions = json(inputs);
    this.write(`INSERT OR IGNORE INTO source_versions(source,hash)
      SELECT value->>'source',coalesce(value->>'hash','') FROM json_each(?)`, versions);
    this.write(`INSERT INTO dependencies
      SELECT ?,item.key,v.id FROM json_each(?) item JOIN source_versions v
        ON v.source=item.value->>'source' AND v.hash=coalesce(item.value->>'hash','')`, id, versions);
    files.forEach(({ path, hash }, i) => this.write('INSERT INTO outputs VALUES(?,?,?,?)', id, i, path, hash));
  }

  consumers(source) {
    return this.read('all', `SELECT directory FROM artifacts WHERE key=? OR owner=?
      UNION SELECT directory FROM source_versions v JOIN dependencies ON input=v.id
        JOIN artifacts a ON a.id=artifact WHERE v.source=?
      UNION SELECT directory FROM artifacts JOIN map_inputs ON artifact_key=key
        JOIN map_sources USING(name) WHERE logical=?`, source, source, source, source).map(row => row.directory);
  }

  available(directory, key) {
    return !!this.read('get', 'SELECT 1 FROM artifacts WHERE directory=? AND key=? AND failed=0', directory, key);
  }

  discard(root, directory) {
    this.write('DELETE FROM artifacts WHERE directory=?', directory);
    const prefix = path.join(root, directory) + path.sep;
    this.write('DELETE FROM sources WHERE path>=? AND path<?', prefix, prefix.slice(0, -1) + String.fromCharCode(path.sep.charCodeAt(0)+1));
  }

  mapInput(name, compiler) {
    const row = this.read('get', 'SELECT * FROM map_inputs WHERE name=? AND compiler=?', name, compiler);
    if (!row) return;
    const dependencies = this.read('all', 'SELECT logical,file,identity AS sourceIdentity,hash FROM map_sources WHERE name=? ORDER BY ordinal', name).map(dep => ({ ...dep }));
    const value = { tiled: !!row.tiled, dependencies, contractHash: row.contract_hash, compilationKey: row.compilation,
      entryKey: row.artifact_key ?? undefined, entrySources: unpack(row.sources) };
    const valid = this.checked('mapInputs', name, value, row.digest);
    if (!valid) this.write('DELETE FROM map_inputs WHERE name=?', name);
    return valid;
  }

  compilation(key, compiler) {
    const row = this.read('get', `SELECT * FROM compilations WHERE key=?
      AND EXISTS (SELECT 1 FROM map_inputs WHERE compilation=key AND compiler=?)`, key, compiler);
    if (row && this.checked('compilations', key, row.demand, row.digest)) return JSON.parse(row.demand);
  }

  saveMap(name, compiler, input, demand) {
    const { tiled, contractHash, compilationKey, entryKey, entrySources } = input;
    const dependencies = input.dependencies.map(({logical,file,sourceIdentity,hash}) =>
      ({ logical, file: file ?? null, sourceIdentity: sourceIdentity ?? null, hash }));
    const digest = checksumText(name + '\0' + json({ tiled, dependencies, contractHash, compilationKey, entryKey, entrySources }));
    if (!this.read('get', 'SELECT 1 FROM map_inputs WHERE name=? AND compiler=? AND digest=?', name, compiler, digest)) {
      this.write('INSERT OR REPLACE INTO map_inputs VALUES(?,?,?,?,?,?,?,?)', name, compiler, compilationKey, entryKey ?? null,
        contractHash, +tiled, json(entrySources), digest);
      dependencies.forEach((dep, i) => this.write('INSERT INTO map_sources VALUES(?,?,?,?,?,?)',
        name, i, dep.logical, dep.file, dep.sourceIdentity, dep.hash));
    }
    const text = json(demand);
    this.write(`INSERT INTO compilations VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET demand=excluded.demand,
      digest=excluded.digest WHERE demand<>excluded.demand OR digest<>excluded.digest`,
      compilationKey, text, checksumText(compilationKey + '\0' + json(text)));
  }

  finishMaps(names, snapshots, encrypted) {
    this.write('DELETE FROM map_inputs WHERE name NOT IN (SELECT value FROM json_each(?))', json(names));
    this.write('DELETE FROM compilations WHERE key NOT IN (SELECT compilation FROM map_inputs WHERE compilation IS NOT NULL)');
    const receipts = new Map(Object.entries(encrypted).map(([key, hash]) => [hash, key]));
    this.currentSnapshots = new Set(snapshots);
    for (const hash of snapshots) this.write('INSERT OR IGNORE INTO snapshots VALUES(?,?)', hash, receipts.get(hash) ?? null);
  }

  get snapshots() { return this.read('all', 'SELECT * FROM snapshots'); }

  hasMaps() {
    return !!this.read('get', "SELECT 1 FROM artifacts WHERE phase='maps' LIMIT 1") ||
      !!this.read('get', 'SELECT 1 FROM map_inputs LIMIT 1');
  }

  mapMatches(name, key, compiler) {
    return !!this.read('get', 'SELECT 1 FROM map_inputs WHERE name=? AND artifact_key=? AND compiler=?', name, key, compiler);
  }

  fail(directory, recompile = false) {
    this.write('UPDATE artifacts SET failed=1 WHERE directory=?', directory);
    if (phaseOf(directory) !== 'maps') return;
    const { owner, key } = this.read('get', 'SELECT owner,key FROM artifacts WHERE directory=?', directory);
    if (!recompile) return key;
    const match = 'artifact_key=? OR (artifact_key IS NULL AND name=?)';
    this.write(`DELETE FROM compilations WHERE key IN (SELECT compilation FROM map_inputs WHERE ${match})`, key, owner);
    this.write(`DELETE FROM map_inputs WHERE ${match}`, key, owner);
    return key;
  }

  invalidate(root, requests, resolve, all) {
    if (all) {
      this.write('DELETE FROM sources');
      this.write('DELETE FROM map_inputs');
      this.write('DELETE FROM compilations');
      this.write('DELETE FROM snapshots');
      this.write('DELETE FROM failures');
      this.write('UPDATE artifacts SET failed=1');
      return null;
    }
    const targets = new Map(), unresolved = new Map();
    for (const request of requests) {
      const { source, owner } = request;
      const dirs = new Set(this.consumers(source));
      targets.set(request, dirs);
      if (path.isAbsolute(source)) {
        this.write('DELETE FROM sources WHERE path=?', source);
        for (const row of this.read('all', `SELECT directory FROM artifacts
          WHERE phase='images' AND (owner=? OR directory=?)`, owner ?? null, path.relative(root, path.dirname(source))))
          dirs.add(row.directory);
        if (!dirs.size) {
          if (!unresolved.has(source)) unresolved.set(source, new Set());
          targets.set(request, unresolved.get(source));
        }
      } else {
        const file = resolve(source);
        if (file) this.write('DELETE FROM sources WHERE path=?', file);
      }
    }
    // Older markers and virtual aliases may only identify a physical file.
    if (unresolved.size) {
      for (const { owner } of this.iterate("SELECT DISTINCT owner FROM artifacts WHERE phase='images'")) {
        const dirs = unresolved.get(resolve(owner));
        if (dirs) for (const row of this.read('all', "SELECT directory FROM artifacts WHERE phase='images' AND owner=?", owner))
          dirs.add(row.directory);
      }
    }

    // A catalog with only map identity failures can retry just those maps.
    const affected = new Map();
    function record(identity, retry) {
      if (!retry) return affected.set(identity, null);
      if (!affected.has(identity)) affected.set(identity, new Set());
      affected.get(identity)?.add(retry);
    }
    let known = true;
    for (const [{ source, configuration, mapDemand }, dirs] of targets) {
      let matched = false;
      for (const dir of dirs) {
        const members = this.read('all', 'SELECT identity FROM members WHERE artifact=?', dir);
        if (configuration && members.length && !members.some(row => row.identity === configuration)) continue;
        if (!members.length && (configuration || this.read('get', 'SELECT 1 FROM configurations LIMIT 1'))) known = false;
        const key = this.fail(dir, mapDemand);
        matched = true;
        const retry = key === source ? key : null;
        record('', retry);
        for (const { identity } of members) record(identity, retry);
      }
      if (!matched) known = false;
    }
    return known ? affected : null;
  }

  *imageOutputs() {
    yield* this.iterate(`SELECT directory AS artifact, path, hash FROM outputs JOIN artifacts ON id=artifact
      WHERE phase='images' AND failed=0`);
  }

  collectSources(session, configuration = '') {
    const { phaseStates, inputs, reuse, sourceRoots } = session;
    const expired = new Set();
    for (const [phase, paths] of inputs) {
      if (phaseStates.get(phase) !== 'completed') continue;
      const active = json([...paths]);
      this.write(`INSERT OR IGNORE INTO source_owners
        SELECT value,?,? FROM json_each(?) JOIN sources ON sources.path=value`, phase, configuration, active);
      for (const { path } of this.read('all', `SELECT path FROM source_owners WHERE phase=? AND configuration=?
          AND path NOT IN (SELECT value FROM json_each(?))`, phase, configuration, active)) {
        this.write('DELETE FROM source_owners WHERE path=? AND phase=? AND configuration=?', path, phase, configuration);
        expired.add(path);
      }
    }
    if (configuration) {
      const obsolete = "configuration<>'' AND configuration NOT IN (SELECT identity FROM configurations)";
      for (const row of this.read('all', 'SELECT path FROM source_owners WHERE ' + obsolete)) expired.add(row.path);
      if (expired.size) this.write('DELETE FROM source_owners WHERE ' + obsolete);
    }
    if (expired.size) this.write(`DELETE FROM sources WHERE path IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM source_owners WHERE path=sources.path)`, json([...expired]));
    if (reuse) return;
    // An interrupted phase can checkpoint receipts before ownership is recorded.
    const unknown = this.read('all', `SELECT path FROM sources WHERE instr(path,?)<>1 AND
      NOT EXISTS (SELECT 1 FROM source_owners WHERE path=sources.path)`, this.root + path.sep);
    for (const { path: file } of unknown) {
      const root = sourceRoots.find(root => file.startsWith(root + path.sep));
      if (!root) continue;
      const relative = path.relative(root, file);
      const phase = /^(img|audio)\//i.test(relative) ? 'images' : /^(maps|data|js)\//i.test(relative) ? 'maps' : 'port';
      if (phaseStates.get(phase) !== 'completed') continue;
      try { fs.lstatSync(file); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') this.write('DELETE FROM sources WHERE path=?', file);
      }
    }
  }

  collectSnapshots(root, obsolete) {
    const expired = this.snapshots.filter(row => !this.currentSnapshots.has(row.hash));
    if (!expired.length) return;
    // Other configurations can still use a snapshot. Encrypted inputs are
    // dependencies by backing hash, while their snapshots use the decoded hash.
    const used = new Set(this.read('all', `SELECT DISTINCT v.hash FROM artifacts a
      JOIN dependencies d ON d.artifact=a.id JOIN source_versions v ON v.id=d.input
      WHERE a.phase='maps'`).map(row => row.hash));
    for (const { hash, receipt } of expired) {
      if (used.has(hash) || used.has(receipt?.split(':')[0])) continue;
      this.write('DELETE FROM snapshots WHERE hash=?', hash);
      if (!/^[a-f0-9]{64}$/.test(hash)) continue;
      const file = 'maps/sources/' + hash + '.png';
      this.write('DELETE FROM sources WHERE path=?', path.join(root, file));
      obsolete.add(file);
    }
  }

  collect(root, phases, touched, outcomes) {
    const obsolete = new Set(), retained = new Set();
    const completed = [...phases].filter(([, status]) => status === 'completed').map(([phase]) => phase);
    const dropped = this.read('all', `SELECT directory FROM artifacts WHERE phase IN (SELECT value FROM json_each(?))
      AND directory NOT IN (SELECT value FROM json_each(?)) AND directory NOT IN (SELECT artifact FROM members)`, json(completed), json([...touched]));
    for (const {directory} of dropped) {
      this.discard(root, directory);
      obsolete.add(directory);
    }
    for (const { owner } of this.read('all', 'SELECT owner FROM failures')) {
      const phase = owner.startsWith('map:') ? 'maps' : owner.startsWith('port:') ? 'port' : 'images';
      if (completed.includes(phase) && !outcomes.has(owner)) this.failure(owner);
    }
    if (this.currentSnapshots && completed.includes('maps')) this.collectSnapshots(root, obsolete);
    this.write('DELETE FROM source_versions WHERE NOT EXISTS (SELECT 1 FROM dependencies WHERE input=source_versions.id)');
    for (const { directory } of this.iterate('SELECT directory FROM artifacts')) retained.add(path.basename(directory));
    for (const { hash } of this.snapshots) retained.add(hash);
    return { obsolete, retained };
  }

  addMembers(identity, artifacts, previous = false) {
    this.write('INSERT OR IGNORE INTO members SELECT ?,value,? FROM json_each(?)', identity, +previous, json(artifacts));
  }

  updateConfiguration(identity, initial, phases, touched) {
    const ids = this.read('all', 'SELECT identity FROM configurations ORDER BY position').map(row => row.identity);
    if (ids[0] !== identity) {
      const index = ids.indexOf(identity);
      if (index >= 0) ids.splice(index, 1);
      ids.unshift(identity);
      if (ids.length > 4) {
        // A warm launch never opens SQLite. Consult access times only on
        // eviction, retaining preparation order on ties or missing metadata.
        const candidates = ids.slice(1).reverse().filter(id => id !== initial);
        const times = candidates.map(id => {
          if (!/^[a-f0-9]{64}$/.test(id)) return null;
          const stem = path.join(this.root, catalogStem(id));
          try {
            const stat = fs.statSync(stem + '.bin', { throwIfNoEntry: false }) ||
              fs.statSync(stem + '.json', { throwIfNoEntry: false });
            return stat && Math.max(stat.mtimeMs, stat.atimeMs);
          } catch { return null; }
        });
        const expired = candidates[times.every(Number.isFinite) ? times.indexOf(Math.min(...times)) : 0];
        ids.splice(ids.indexOf(expired), 1);
        this.write('DELETE FROM configurations WHERE identity=?', expired);
      }
      ids.forEach((id, position) => this.write(`INSERT INTO configurations VALUES(?,?)
        ON CONFLICT(identity) DO UPDATE SET position=excluded.position WHERE position<>excluded.position`, id, position));
    }
    const current = this.read('all', 'SELECT artifact FROM members WHERE identity=? AND previous=0', identity);
    const next = new Set(touched);
    for (const { artifact } of current) if (phases.get(phaseOf(artifact)) !== 'completed') next.add(artifact);
    if (current.length !== next.size || current.some(row => !next.has(row.artifact))) {
      this.write('DELETE FROM members WHERE identity=? AND previous=1', identity);
      this.write('UPDATE members SET previous=1 WHERE identity=?', identity);
      this.addMembers(identity, [...next]);
    }
    return new Set(ids);
  }

  failure(owner, reason) {
    if (reason === undefined) {
      if (this.read('get', 'SELECT 1 FROM failures WHERE owner=?', owner)) this.write('DELETE FROM failures WHERE owner=?', owner);
    } else this.write('INSERT OR REPLACE INTO failures VALUES(?,?)', owner, reason);
  }

  metadata(name) {
    const row = this.read('get', 'SELECT * FROM metadata WHERE name=?', name);
    if (!row) return;
    if (row.bytes > maximumDecodedStateBytes) throw new SyntaxError('oversized metadata');
    const value = gunzipSync(row.value, { maxOutputLength: row.bytes }).toString();
    if (checksumText(value) !== row.digest) throw new SyntaxError('metadata checksum mismatch');
    return JSON.parse(value);
  }

  setMetadata(name, value) {
    const text = json(value);
    this.write('INSERT OR REPLACE INTO metadata VALUES(?,?,?,?)', name, gzipSync(text, { level: 1 }), Buffer.byteLength(text), checksumText(text));
  }
}

function openStore(root, logger = console, recover = true) {
  const file = path.join(root, filename);
  if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) throw new Error('preparation database is not a regular file');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE; PRAGMA cache_size=-2048');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    const store = new AssetDatabase(db, logger, root);
    if (version === schemaVersion) return store;
    if (version > schemaVersion) throw new Error('unsupported preparation database version');
    if (version) throw new SyntaxError('obsolete preparation database version ' + version);
    db.exec('BEGIN IMMEDIATE');
    store.transaction = true;
    db.exec(schema);
    store.invalid = true;
    return store;
  } catch (error) {
    db.close();
    if (!recover || !(error instanceof SyntaxError || corrupt(error))) throw error;
    quarantine(root, error, logger);
    return openStore(root, logger, false);
  }
}

module.exports = { CorruptDatabase, AssetDatabase, filename, openStore };
