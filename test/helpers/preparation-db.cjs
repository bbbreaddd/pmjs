'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { AssetDatabase, filename, openStore } = require('../../runner/preparation/database.cjs');

function withDatabase(root, inspect, readOnly = false) {
  const db = new DatabaseSync(path.join(root, filename), { readOnly });
  const store = new AssetDatabase(db, console, root);
  try {
    const result = inspect(store, db);
    store.checkpoint();
    return result;
  } finally { store.close(); }
}

function saveImageOutputs(root, results) {
  const store = openStore(root);
  try {
    store.write('DELETE FROM artifacts');
    for (const [directory, { outputs }] of Object.entries(results))
      store.saveArtifact(directory, { key: path.basename(directory), outputs });
    store.checkpoint();
  } finally { store.close(); }
}

function readDatabase(root) {
  return withDatabase(root, (store, db) => {
    const rows = table => db.prepare('SELECT * FROM ' + table).all();
    const files = Object.fromEntries(rows('sources').map(row => [row.path, store.receipt(row.path)]));
    const results = Object.fromEntries(rows('artifacts').map(row => [row.directory, store.artifact(row.directory)]));
    const failures = Object.fromEntries(rows('failures').map(row => [row.owner, row.reason]));
    const indices = Object.fromEntries(rows('metadata').map(row => [row.name, store.metadata(row.name)]));
    const inputs = rows('map_inputs');
    if (inputs.length) indices.maps = { compiler: inputs[0].compiler,
      snapshots: store.snapshots.map(row => row.hash),
      mapInputs: Object.fromEntries(inputs.map(row => [row.name, store.mapInput(row.name, row.compiler)])),
      compilations: Object.fromEntries(rows('compilations').map(row => [row.key, store.compilation(row.key, inputs[0].compiler)])) };
    indices.preparations = rows('configurations');
    return { data: { files, results, indices, failures } };
  }, true);
}

module.exports = { withDatabase, readDatabase, saveImageOutputs };
