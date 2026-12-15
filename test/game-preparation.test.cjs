'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { GameFileLayer } = require('../runner/preparation/game-files.cjs');

test('unchanged game layers avoid staging payloads and changed layers retain reused members', t => {
  const root = temporaryDirectory('game-layer-reuse-');
  const write = fs.writeFileSync;
  let payloadWrites = 0;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (path.basename(file) === 'one') payloadWrites++;
    return write(file, ...args);
  });
  const publish = (second, added) => {
    const layer = new GameFileLayer(root, 'fixture');
    try {
      layer.write('data/one', Buffer.alloc(1024 * 1024, 7));
      layer.write('data/two', second);
      if (added) layer.write('data/three', added);
      return { ...layer.finish(), staged: fs.existsSync(path.join(layer.staging, 'data/one')) };
    } finally { layer.dispose(); }
  };
  const cold = publish('two');
  assert.equal(payloadWrites, 1);
  const warm = publish('two');
  assert.equal(payloadWrites, 1, 'warm publication must not rewrite the large payload');
  assert.equal(warm.root, cold.root);
  assert.equal(warm.changed, false);
  assert.equal(warm.staged, false);
  const changed = publish('changed', 'added');
  assert.equal(changed.changed, true);
  assert.equal(fs.readFileSync(path.join(changed.root, 'data/one')).length, 1024 * 1024);
  assert.equal(fs.readFileSync(path.join(changed.root, 'data/two'), 'utf8'), 'changed');
  assert.equal(fs.readFileSync(path.join(changed.root, 'data/three'), 'utf8'), 'added');
  const reduced = new GameFileLayer(root, 'fixture');
  try {
    reduced.write('data/one', Buffer.alloc(1024 * 1024, 7));
    const result = reduced.finish();
    assert.deepEqual(fs.readdirSync(path.join(result.root, 'data')), ['one']);
  } finally { reduced.dispose(); }
  fs.writeFileSync(path.join(changed.root, 'data/one'), 'corrupt');
  assert.equal(publish('changed', 'added').changed, true);
});

test('publication reclaims dead generations and staging while live generations remain readable', () => {
  const { spawnSync } = require('node:child_process');
  const root = temporaryDirectory('game-layer-lifetime-');
  const publish = text => {
    const layer = new GameFileLayer(root, 'fixture');
    try { layer.write('data/one', text); return layer.finish(); } finally { layer.dispose(); }
  };
  const live = publish('retained');
  const parent = path.dirname(live.root), abandoned = path.join(parent, '.build-abandoned');
  fs.mkdirSync(abandoned); fs.writeFileSync(path.join(abandoned, 'partial'), 'partial');
  const script = `const {GameFileLayer}=require(${JSON.stringify(require.resolve('../runner/preparation/game-files.cjs'))});
    const layer=new GameFileLayer(process.argv[1], 'fixture');
    layer.write('data/one', process.argv[2]); console.log(layer.finish().root); layer.dispose();`;
  const generations = [];
  for (let index = 0; index < 4; index++) {
    const result = spawnSync(process.execPath, ['-e', script, root, String(index)], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    generations.push(result.stdout.trim());
    assert.equal(fs.readFileSync(path.join(live.root, 'data/one'), 'utf8'), 'retained');
  }
  assert.equal(fs.existsSync(abandoned), false);
  assert.equal(fs.existsSync(generations[0]), false);
  assert.ok(fs.existsSync(generations.at(-1)));
  assert.ok(fs.readdirSync(parent).filter(name => /^[a-f0-9]{64}$/.test(name)).length <= 3);
});

test('unrelated JavaScript and randomized plugin filenames preserve preparation identity', () => {
  const root = temporaryDirectory('game-layer-identity-');
  const publish = (name, script, texture = 'image') => {
    const layer = new GameFileLayer(root, 'fixture');
    try {
      layer.write('img/pictures/a.png', texture);
      layer.write('js/plugins/' + name + '.js', script);
      return layer.finish();
    } finally { layer.dispose(); }
  };
  const first = publish('random-one', 'plugin');
  const second = publish('random-two', 'plugin');
  const third = publish('random-three', 'changed plugin');
  assert.notEqual(first.root, second.root);
  assert.equal(first.preparationIdentity, second.preparationIdentity);
  assert.equal(second.preparationIdentity, third.preparationIdentity);
  assert.notEqual(third.preparationIdentity, publish('random-three', 'changed plugin', 'replacement').preparationIdentity);
});

test('decoded layers retain payloads only when the consumer requests them', () => {
  const { createGameFiles } = require('../patches/omori/game-files.cjs');
  const written = [];
  const files = createGameFiles({ native: {}, read() {}, createLayer: () => ({
    write(name, bytes) { written.push([name, bytes.toString()]); }, finish: () => ({ root: 'published' }), dispose() {}
  }) });
  const retained = files.createLayer('retained');
  retained.write('data/file.KEL', Buffer.from('{}'));
  assert.equal(retained.finish().files[0].bytes.toString(), '{}');
  retained.dispose();
  const streaming = files.createLayer('streaming', { retainFiles: false });
  streaming.write('data/file.KEL', Buffer.from('{}'));
  assert.deepEqual(streaming.finish(), { root: 'published', files: [] });
  streaming.dispose();
  assert.deepEqual(written, [['data/file.json', '{}'], ['data/file.json', '{}']]);
});
