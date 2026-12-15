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

test('smaller pages can cost more on disk but must preserve retained memory and the texture path', () => {
  const base = {largest:100,retained:120,bytes:80,count:1,texture:0,plan:'none'};
  const smaller = {...base,largest:70,retained:95};
  assert.ok(prefer(smaller,base));
  assert.ok(prefer({...smaller,bytes:120},base));
  assert.ok(!prefer(base,base));
  assert.ok(!prefer({...base,bytes:40},base));
  for (const change of [{count:2},{retained:121},{texture:1},{plan:'dense8'}])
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

test('ordinary pictures must beat a single filtered texture at full source size', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { temporaryDirectory } = require('./helpers/temp.cjs');
  const { imageSelection } = require('../runner/preparation/offline/image-selection.cjs');
  const stage = temporaryDirectory('picture-');
  const options = {encryptionKey:'test'};
  const descriptor = {version:1, width:4, height:4, framePages:true,
    texturePlan:'filteredTiles', textureArtifact:'texture.pmtx', textureRetainedBytes:80,
    pages:[{path:'page-0.png', width:6, height:6}],
    cells:[{rect:[0,0,4,4], crop:[0,0,4,4], fill:[0,0,0,0], page:0, atlas:[0,0,4,4]}]};
  const storage = {width:4, height:4, channels:4, opaque:true};
  const assets = {
    preparationVersion:{pageSize:4},
    requiresOriginalUpload:() => false,
    async processImage() {
      for (const file of [...descriptor.pages.map(p => p.path), descriptor.textureArtifact])
        fs.writeFileSync(path.join(stage, file), 'output');
      return descriptor;
    },
    classifyImageStorage(input, settings) {
      assert.equal(input, 'source.rpgmvp');
      assert.equal(settings, options);
      return storage;
    }
  };
  const selector = imageSelection({assets, fs:{exists:() => false}}, console);
  const choose = (source = 'img/pictures/a.png') => selector.choose({
    input:'source.rpgmvp', options, policy:selector.identity(source), stage, cancelled:() => false
  });
  const result = await choose();
  assert.deepEqual(result.selection, {kind:'ordinary'});
  assert.equal(result.descriptor, null);
  assert.deepEqual(fs.readdirSync(stage), []);
  assert.equal((await choose('img/sv_actors/a.png')).descriptor, descriptor);
  storage.opaque = false;
  assert.equal((await choose()).descriptor, descriptor);
  storage.opaque = true;
  descriptor.textureRetainedBytes = 64;
  assert.equal((await choose()).descriptor, descriptor);
  descriptor.textureRetainedBytes = 80;
  descriptor.pages.push({path:'page-1.png',width:4,height:4});
  assert.equal((await choose()).descriptor, descriptor);
  assert.deepEqual(fs.readdirSync(stage).sort(), ['page-0.png','page-1.png','texture.pmtx']);
});
