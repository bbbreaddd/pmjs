'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readDatabase } = require('../helpers/preparation-db.cjs');
const { prepareGameAssets, summarizePreparation } = require('../../runner/preparation/index.cjs');
const { fixture, PNG, hash } = require('./fixtures.cjs');

test('gameplay preparation summaries preserve diagnostics without retaining activation payloads or callbacks', () => {
  const index = { map: { source: 'map.json' } };
  const data = { installed: 12, durationMs: 20, cancelled: false, invalidate() {},
    entries: [{ descriptor: { cells: [1, 2, 3] } }], records: { retained: true },
    maps: { durationMs: 10, installed: 3, entries: [index], index,
      compilations: { large: [index] }, mapInputs: { map: index },
      activation: { accepted: 3, rejected: [{ id: 'bad', reason: 'invalid' }] } },
    validation: { hashedFiles: 4, hashCategories: { images: 200 } } };
  const summary = summarizePreparation(data);
  assert.equal(summary.durationMs, 20);
  assert.equal(summary.cancelled, false);
  assert.equal(summary.entriesCount, 1);
  assert.equal(summary.maps.installed, 3);
  assert.equal(summary.maps.activation.rejectedCount, 1);
  assert.equal(summary.validation.hashCategories.images, 200);
  for (const key of ['records', 'invalidate', 'entries']) assert.equal(summary[key], undefined);
  for (const key of ['compilations', 'mapInputs', 'index', 'entries']) assert.equal(summary.maps[key], undefined);
  data.maps.activation.accepted = 99;
  assert.equal(summary.maps.activation.accepted, 3);
});

test('a phase-wide image capability failure retains prior cache entries', async () => {
  const f = fixture(), first = await f.run(), directory = first.images.entries[0].directory;
  const processImage = f.options.native.assets.processImage;
  delete f.options.native.assets.processImage;
  const unavailable = await f.run();
  assert.match(unavailable.images.error, /image preparation is unavailable/);
  assert.equal(fs.existsSync(directory), true);
  assert.equal(Object.keys(readDatabase(first.root).data.results).length, 1);
  f.options.native.assets.processImage = processImage;
  const recovered = await f.run();
  assert.equal(recovered.images.generated, 0);
  assert.equal(recovered.images.hits, 1);
  assert.equal(f.jobs.length, 1);
});

test('VFS-authorized in-root symlinks are prepared while escaping targets are rejected', async () => {
  const f = fixture(), source = path.join(f.gameRoot, 'img/pictures/linked.png');
  fs.symlinkSync('a.png', source);
  fs.symlinkSync(path.join(f.root, 'outside.png'), path.join(f.gameRoot, 'img/pictures/escape.png'));
  fs.writeFileSync(path.join(f.root, 'outside.png'), PNG);
  f.options.native.fs = { inventory: () => ['img/pictures/a.png', 'img/pictures/linked.png', 'img/pictures/escape.png'] };
  const result = await f.run();
  assert.equal(result.images.installed, 2);
  assert.equal(result.images.failedFiles, 1);
  assert.ok(f.warnings.some(message => message.includes('outside game root')));
});

test('uppercase VFS inventory paths are preserved and prepared', async () => {
  const f = fixture();
  fs.renameSync(path.join(f.gameRoot, 'img'), path.join(f.gameRoot, 'IMG'));
  fs.renameSync(path.join(f.gameRoot, 'IMG/pictures'), path.join(f.gameRoot, 'IMG/Pictures'));
  fs.renameSync(path.join(f.gameRoot, 'IMG/Pictures/a.png'), path.join(f.gameRoot, 'IMG/Pictures/A.png'));
  f.options.native.fs = { inventory: () => ['IMG/Pictures/A.png'] };
  const result = await f.run();
  assert.equal(result.images.total, 1);
  assert.equal(result.images.installed, 1);
  assert.equal(f.jobs[0], 'IMG/Pictures/A.png');
});

test('a deliberate original decision is remembered for unchanged inputs', async () => {
  const f = fixture();
  f.options.native.assets.processImage = () => { f.jobs.push('declined'); return null; };
  assert.equal((await f.run()).images.installed, 0);
  const warm = await f.run();
  assert.equal(warm.images.failedFiles, 0);
  assert.equal(warm.validation.hashedFiles, 0);
  assert.equal(f.jobs.length, 1);
});

test('processing failure preserves other assets and retries on the next launch', async () => {
  const f = fixture(), process = f.options.native.assets.processImage;
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  f.options.native.assets.processImage = (...args) => {
    if (args[0].endsWith('/a.png')) { f.jobs.push(args[0]); throw new Error('fixture decode failed'); }
    return process(...args);
  };
  const failed = await f.run();
  assert.equal(failed.images.failedFiles, 1);
  assert.equal(failed.images.installed, 1);
  assert.equal(f.installed[0].source, 'img/pictures/b.png');
  await f.run();
  assert.equal(f.jobs.filter(source => source.endsWith('/b.png')).length, 1);
  assert.equal(f.jobs.filter(source => source.endsWith('/a.png')).length, 2);
  assert.ok(f.warnings.some(message => message.includes('fixture decode failed')));
});

for (const permanent of [false, true]) test('native rejection repairs once and isolates fallback: permanent=' + permanent, async () => {
  const f = fixture(), install = f.options.native.assets.installPrepared;
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  let calls = 0;
  f.options.native.assets.installPrepared = (entries, capture, detailed, append) => {
    const rejected = entries.filter(entry => entry.source.endsWith('/a.png') && (permanent || calls === 0));
    const accepted = entries.filter(entry => !rejected.includes(entry));
    calls++; install(append ? [...f.installed, ...accepted] : accepted);
    return { accepted: accepted.map(entry => entry.source), rejected: rejected.map(entry => ({ id: entry.source, reason: 'fixture rejection' })) };
  };
  const result = await f.run();
  assert.equal(calls, 2);
  assert.equal(f.jobs.length, 3);
  assert.equal(result.images.installed, permanent ? 1 : 2);
  assert.ok(f.installed.some(entry => entry.source.endsWith('/b.png')));
});

function portProcessor(f, { decline = false } = {}) {
  const file = path.join(f.root, 'fixture.pmjs-processor.cjs'), calls = path.join(f.root, 'port-calls');
  fs.writeFileSync(file, `'use strict';
const fs = require('node:fs');
module.exports = { id: 'fixture', version: 1,
  discover({files}) { return files.filter(name => name.endsWith('.png')); },
  generate(bytes, {source}) { fs.appendFileSync(${JSON.stringify(calls)}, source + '\\n'); return ${decline ? 'null' : 'bytes'}; }
};`);
  f.options.native.assets.compressPortArtifact = bytes => Buffer.from(bytes);
  f.options.native.assets.decompressPortArtifact = bytes => Buffer.from(bytes);
  return { adapters: [file], calls, file };
}

test('images and discovered port data share checksums and discover new files on every launch', async () => {
  const f = fixture(), processor = portProcessor(f);
  const first = await f.run(processor);
  assert.equal(first.portArtifacts.size, 1);
  assert.deepEqual(fs.readFileSync(first.portArtifacts.get('fixture/a')), PNG);
  const warm = await f.run(processor);
  assert.equal(warm.validation.hashedFiles, 0);
  assert.equal(fs.readFileSync(processor.calls, 'utf8').trim().split('\n').length, 1);
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  const added = await f.run(processor);
  assert.equal(added.portArtifacts.size, 2);
  assert.equal(fs.readFileSync(processor.calls, 'utf8').trim().split('\n').length, 2);
  assert.equal(added.images.installed, 2);
});

test('port declines persist and processor changes invalidate only its derivations', async () => {
  const f = fixture(), processor = portProcessor(f, { decline: true });
  await f.run(processor); await f.run(processor);
  assert.equal(fs.readFileSync(processor.calls, 'utf8').trim().split('\n').length, 1);
  fs.appendFileSync(processor.file, '\n');
  await f.run(processor);
  assert.equal(fs.readFileSync(processor.calls, 'utf8').trim().split('\n').length, 2);
  assert.equal(f.jobs.length, 1);
});

test('runtime recipes override packaged defaults and invalid choices affect only their asset', async () => {
  const f = fixture(), seen = [], processImage = f.options.native.assets.processImage;
  f.options.native.assets.processImage = (...args) => { seen.push(args[2]); return processImage(...args); };
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/b.png'), PNG);
  const result = await f.run({ recipes: [{ source: 'img/pictures/a.png', sourceHash: hash(PNG), grid: [1,1] }],
    portableIndex: { policies: { 'img/pictures/a.png': { recipe: { grid: [2,2] } },
      'img/pictures/b.png': { recipe: { grid: [0,1] } } }, images: [] } });
  assert.equal(result.images.installed, 1);
  assert.equal(result.images.failedFiles, 1);
  assert.deepEqual(seen[0].grid, [1,1]);
  assert.ok(f.warnings.some(message => message.includes('b.png')));
});

test('rejection of one image does not invalidate an accepted map result', async () => {
  const { fixture: mapFixture } = require('../helpers/map-preparation.cjs');
  const f = mapFixture();
  let imageJobs = 0;
  f.native.assets.processImage = (source, directory) => {
    ++imageJobs;
    fs.writeFileSync(path.join(directory, 'page-0.png'), PNG);
    return { version: 1, width: 512, height: 512, pages: [{ path: 'page-0.png', width: 1, height: 1 }],
      cells: [{ rect: [0,0,512,512], crop: [0,0,1,1], page: 0, atlas: [0,0,1,1], fill: [0,0,0,0] }] };
  };
  const install = f.native.assets.installPrepared = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  const first = await prepareGameAssets({ ...f, maps: true, pageCodec: 'png' }); first.releaseCacheLease?.();
  f.native.assets.installPrepared = entries => ({ accepted: entries.filter(entry => entry.source.endsWith('C.png')).map(entry => entry.source),
    rejected: entries.filter(entry => entry.source.endsWith('B.png')).map(entry => ({ id: entry.source, reason: 'fixture rejection' })) });
  const rejected = await prepareGameAssets({ ...f, maps: true, pageCodec: 'png' }); rejected.releaseCacheLease?.();
  assert.equal(rejected.maps.generated, 0);
  assert.equal(rejected.maps.installed, 1);
  assert.equal(rejected.outcomeCounts['ordinary-failure'], 1);
  assert.equal(imageJobs, 3);
  f.native.assets.installPrepared = install;
});

test('runtime compression and lossless settings override packaged defaults', async () => {
  const f = fixture(), settings = [], processImage = f.options.native.assets.processImage;
  f.options.native.assets.preparationWorkspaceVersion = 1;
  f.options.native.assets.processImage = (...args) => { settings.push(args[5]); return processImage(...args); };
  const invalid = await f.run({ portableIndex: { policies: { 'img/pictures/a.png': { astc: 'invalid' } }, images: [] } });
  assert.equal(invalid.images.installed, 0);
  assert.equal(f.jobs.length, 0);
  const valid = await f.run({ astc: { enabled: true }, losslessPrefixes: [],
    portableIndex: { policies: { 'img/pictures/a.png': { lossless: false } }, images: [] } });
  assert.equal(valid.images.installed, 1);
  assert.equal(settings[0].allowAstc, true);
});

test('configuration transitions retain reusable original and replacement outputs after leases end', async () => {
  const f = fixture(), source = path.join(f.gameRoot, 'img/pictures/a.png');
  const original = await f.run({ preparationIdentity: hash('original') });
  const first = original.images.entries[0].directory;
  fs.appendFileSync(source, 'replacement');
  const modded = await f.run({ preparationIdentity: hash('modded') });
  const replacement = modded.images.entries[0].directory;
  assert.notEqual(first, replacement);
  assert.ok(fs.existsSync(first));
  fs.writeFileSync(source, PNG);
  const restored = await f.run({ preparationIdentity: hash('original') });
  assert.equal(restored.images.generated, 0);
  assert.equal(restored.images.entries[0].directory, first);
  assert.ok(fs.existsSync(replacement));
  for (let index = 0; index < 5; index++) {
    fs.writeFileSync(source, Buffer.concat([PNG, Buffer.from(String(index))]));
    await f.run({ preparationIdentity: hash('configuration-' + index) });
  }
  const state = readDatabase(original.root).data;
  assert.equal(state.indices.preparations.length, 4);
  assert.equal(Object.keys(state.results).length, 4);
  assert.equal(fs.existsSync(first), false);
});
