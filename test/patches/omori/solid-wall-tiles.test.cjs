'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const text = fs.readFileSync(path.join(__dirname, '../../../patches/omori/solid-wall-tiles.js'), 'utf8');

function world({ reviewed = true, mods = null, bytes = 'stage image' } = {}) {
  const refused = [], reads = [];
  let install;
  const known = crypto.createHash('sha256').update('stage image').digest('hex');
  const context = vm.createContext({ Buffer, __pmjsBuiltinRequire: require,
    readGameBytes(file) { reads.push(file); if (bytes === null) throw new Error('missing'); return Buffer.from(bytes); },
    PMJS: { yedRetainedTiles: {}, omori: { sourceIdentity: () => ({ reviewed, mods }) },
      optimizations: { register() {}, isEnabled: () => true, refuse(_id, reason) { refused.push(reason); } },
      phases: { on(_phase, _id, callback) { install = callback; } } } });
  vm.runInContext(text.replace(/5553ef80[0-9a-f]+/, known), context);
  install();
  return { solid: context.PMJS.yedRetainedTiles.solidTile, refused, reads };
}

test('only the checked tile of an unchanged image is solid, and each file is read once', () => {
  const { solid, reads } = world();
  const stage = { image: '../img/tilesets/DW_SweetheartStage.png' };
  assert.equal(solid(stage, 1), true);
  assert.equal(solid(stage, 1), true);
  assert.equal(solid(stage, 2), false);
  assert.equal(solid({ image: '../img/tilesets/Other.png' }, 1), false);
  assert.equal(solid({ image: 'constructor' }, 1), false);
  assert.equal(solid({}, 1), false);
  assert.deepEqual(reads, ['img/tilesets/DW_SweetheartStage.png']);
});

test('changed, missing and modded images keep one sprite for every tile', () => {
  for (const bytes of ['another image', null]) assert.equal(world({ bytes }).solid({ image: 'DW_SweetheartStage.png' }, 1), false);
  for (const options of [{ reviewed: false }, { mods: { valid: true } }]) {
    const { solid, refused } = world(options);
    assert.equal(solid, undefined);
    assert.equal(refused.length, 1);
  }
});
