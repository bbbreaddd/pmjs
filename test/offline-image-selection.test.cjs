'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { animationCells, animationGrid } = require('../runner/preparation/offline/animation-grids.cjs');
const { prefer } = require('../runner/preparation/offline/image-selection.cjs');

function database(frame, override = {}) {
  const files = {
    'js/rpg_sprites.js': `Sprite_Animation.prototype.updateCellSprite = function(sprite, cell) {
      var pattern = cell[0]; if (pattern >= 0) {
      var sx = pattern % 5 * 192; var sy = Math.floor(pattern % 100 / 5) * 192;
      var mirror = this._mirror; sprite.bitmap = pattern < 100 ? this._bitmap1 : this._bitmap2;
      sprite.setFrame(sx,sy,192,192); } };`,
    'js/plugins.js': 'var $plugins = [];',
    'data/Animations.json': JSON.stringify([null, {animation1Name:'A',animation2Name:'B',frames:[frame]}]),
    ...override
  };
  return animationCells(name => files[name]);
}

test('MV cells use independent slot bounds and reject incompatible data', () => {
  const cells = database([[4],[-1],[100],[105]]);
  const a = cells.get('img/animations/a.png'), b = cells.get('img/animations/b.png');
  assert.deepEqual(animationGrid(a,960,192),[5,1]);
  assert.deepEqual(animationGrid(b,960,384),[5,2]);
  assert.equal(animationGrid(b,960,192),null);
  assert.equal(animationGrid(b,961,384),null);
  assert.equal(animationGrid(b,960,385),null);
  assert.equal(animationGrid(database([[200]]).get('img/animations/b.png'),960,384),null);
  assert.equal(database([[0]],{'js/rmmz_core.js':'MZ'}).size,0);
  assert.equal(database([[0]],{'js/plugins.js':'var $plugins = [{"name":"Test","status":true}];',
    'js/plugins/Test.js':'Sprite_Animation.prototype.updateCellSprite = function(){};'}).size,0);
});

test('layout selection keeps ties and rejects new transitions and storage regressions', () => {
  const base = {largest:100,retained:120,bytes:80,count:1,texture:0,plan:'none'};
  const smaller = {...base,largest:70,retained:95};
  assert.ok(prefer(smaller,base));
  assert.ok(!prefer(base,base));
  for (const change of [{count:2},{retained:121},{bytes:81},{texture:1},{plan:'dense8'}])
    assert.ok(!prefer({...smaller,...change},base));
});

test('a shortened MV row cannot change the stride of subsequent rows', () => {
  assert.deepEqual(animationGrid({max: 2}, 576, 192), [3, 1]);
  assert.equal(animationGrid({max: 3}, 576, 192), null);
  assert.equal(animationGrid({max: 2}, 576, 384), null);
});

test('offline alternatives run sequentially, publish only the winner and clean up failed candidates', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { temporaryDirectory } = require('./helpers/temp.cjs');
  const { imageSelection } = require('../runner/preparation/offline/image-selection.cjs');
  const stage = temporaryDirectory('select-');
  const calls = [];
  const assets = {
    requiresOriginalUpload: () => false,
    async processImage(source, directory, recipe) {
      const mode = !recipe ? 'baseline' : recipe.framePages ? 'frames' : 'cells';
      calls.push(mode);
      if (mode === 'frames') {
        fs.writeFileSync(path.join(directory, 'partial'), 'partial');
        throw new Error('unsupported frame layout');
      }
      const size = recipe ? 2 : 4;
      fs.writeFileSync(path.join(directory, 'page-0.png'), Buffer.alloc(size, size));
      return {version: 1, width: 960, height: 192, ordinaryRetainedBytes: size * size * 4,
        pages: [{path: 'page-0.png', width: size, height: size}],
        cells: [{rect: [0,0,960,192], crop: [0,0,2,2], fill: [0,0,0,0], page: 0, atlas: [0,0,2,2]}]};
    }
  };
  const choose = imageSelection({assets, fs: {exists: () => false}}, console).choose;
  const result = await choose({stage, policy: {animation: {max: 4}}, cancelled: () => false});
  assert.deepEqual(result.selection, {kind: 'cells', grid: [5,1]});
  assert.deepEqual(calls, ['baseline', 'cells', 'frames']);
  assert.deepEqual(fs.readdirSync(stage), ['page-0.png']);
  assert.deepEqual(fs.readFileSync(path.join(stage, 'page-0.png')), Buffer.alloc(2, 2));
  assets.requiresOriginalUpload = () => true;
  assert.deepEqual((await choose({})).selection, {kind: 'ordinary'});
  assert.equal(calls.length, 3);
});
