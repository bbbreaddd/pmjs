'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {temporaryDirectory} = require('./helpers/temp.cjs');
const {detect, scanList, offlineRecipeResolver} = require('../runner/preparation/offline/picture-grids.cjs');

const command = (code, parameters = [], indent = 0) => ({code, parameters, indent});
const show = (name, indent = 0) => command(231, [5, name], indent);
const setup = (columns = 5, indent = 0) =>
  command(355, [`this.setupPictureCustomFrames(5, 3200, 1440, ${columns}, 3);`], indent);

test('reports each authored layout, including subregions, fractional cells and missing images', () => {
  const root = temporaryDirectory('omori-picture-grids-');
  try {
    fs.mkdirSync(path.join(root, 'data'));
    fs.mkdirSync(path.join(root, 'img/pictures'), {recursive: true});
    const header = Buffer.alloc(24);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(header);
    header.writeUInt32BE(3200, 16);
    header.writeUInt32BE(1440, 20);
    for (const name of ['misleading[4x2]', 'conflict', 'wrong', 'uncertain', 'mixed-script', 'Alias', 'dynamic-slot']) {
      fs.writeFileSync(path.join(root, 'img/pictures', name + '.png'), header);
    }
    fs.writeFileSync(path.join(root, 'data/CommonEvents.json'), JSON.stringify([
      {id: 1, list: [show('misleading[4x2]'), command(355, ['// dimensions from event']),
        command(655, ['var id = 5;']),
        command(655, ['this.setupPictureCustomFrames(id, 3200, 1440, 5, 3);'])]},
      {id: 2, list: [show('conflict'), setup(),
        command(355, ['this.setupPictureCustomFrames(5, 3200, 960, 5, 2);'])]},
      {id: 3, list: [show('wrong'),
        command(355, ['this.setupPictureCustomFrames(5, 3200, 1921, 5, 3);']),
        command(355, ['this.setPictureAnimation(5, [1, 11, 16], 3);'])]},
      {id: 4, list: [show('uncertain'), setup(),
        command(355, ['this.setupPictureCustomFrames(5, width(), 1440, 5, 3);'])]},
      {id: 5, list: [show('missing'), setup()]},
      {id: 6, list: [show('mixed-script'), setup(), command(355, ['const id = 5;']),
        command(655, ['this.setupPictureCustomFrames(id, 3200, 1440, 10, 3);']),
        command(655, ['this.extra();'])]},
      {id: 7, list: [show('alias'), setup()]},
      {id: 8, list: [show('Alias'), setup(10)]},
      {id: 9, list: [show('dynamic-slot'), setup(),
        command(655, ['this.setupPictureCustomFrames($pictureId, 3200, 1440, 10, 3);'])]}
    ]));
    const {pictures, verified, rejected, unresolved} = detect(root);
    const lookup = name => pictures.find(item => item.image === `img/pictures/${name}.png`);
    const [normal] = lookup('misleading[4x2]').layouts;
    assert.deepEqual([normal.columns, normal.rows, normal.cellWidth, normal.cellHeight], [5, 3, 640, 480]);
    assert.deepEqual(lookup('conflict').layouts.map(item => item.status), ['full-image', 'subregion']);
    const [clipped] = lookup('wrong').layouts;
    assert.equal(clipped.status, 'extends-past-image');
    assert.equal(clipped.fractional, true);
    assert.deepEqual(clipped.frames[11].sampled, [640, 1280, 640, 160]);
    assert.equal(clipped.frames[11].clipped, true);
    assert.deepEqual(clipped.frames.filter(frame => frame.observed).map(frame => frame.index), [1, 11]);
    assert.deepEqual(clipped.invalidFrameIndexes, [16]);
    assert.equal(lookup('uncertain').hasUnresolvedSetup, true);
    assert.equal(lookup('mixed-script').hasUnresolvedSetup, true);
    assert.equal(lookup('dynamic-slot').hasUnresolvedSetup, true);
    assert.equal(lookup('Alias').layouts.length, 2);
    assert.equal(rejected.find(item => item.image === 'img/pictures/Alias.png').reason, 'conflicting authored grids');
    assert.deepEqual(verified.map(item => item.image), ['img/pictures/misleading[4x2].png']);
    assert.equal(lookup('missing').layouts[0].status, 'missing-image');
    assert.equal(lookup('missing').layouts[0].frames[0].sampled, undefined);
    assert.deepEqual(unresolved.map(item => item.name), ['uncertain', 'mixed-script', 'dynamic-slot']);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('merges picture slots only when both branches agree', () => {
  const records = [];
  scanList([
    command(111), show('left', 1), setup(5, 1),
    command(411), show('right', 1), setup(5, 1), command(412), setup(),
    command(111), show('shared', 1), command(411), show('shared', 1),
    command(412), setup()
  ], {}, item => records.push(item));
  assert.deepEqual(records.map(item => item.name || item.reason), [
    'left', 'right', 'picture slot has no unambiguous binding', 'shared'
  ]);
});

test('does not infer a grid across erases, dynamic scripts, or common-event calls', () => {
  const records = [];
  scanList([
    show('erased'), command(235, [5]), setup(),
    show('unknown'), command(117, [42]), setup(),
    show('dynamic'), command(355, ['this.setupPictureCustomFrames(5, width(), 1440, 5, 3);']),
    show('jumped'), command(119, ['end']), show('skipped'), setup(),
    command(118, ['end']), setup()
  ], {}, item => records.push(item));
  assert.deepEqual(records.map(item => item.reason), [
    'picture slot has no unambiguous binding', 'picture slot has no unambiguous binding',
    'unsupported script', 'picture slot has no unambiguous binding'
  ]);
});

test('traces literal animation frames inside a loop that preserves picture bindings', () => {
  const records = [];
  scanList([
    show('sheet'), setup(), command(112),
    command(111, [1], 1), command(113, [], 2), command(412, [], 1),
    command(355, ['this.setPictureAnimation(5, [3, 4, 5], 6, 0);'], 1),
    command(122, [78, 78, 1, 0, 1], 1), command(413)
  ], {}, item => records.push(item));
  assert.deepEqual([...records[0].observedFrames], [3, 4, 5]);
});

test('reads enabled MV and MZ plugin layouts and encrypted image headers', async () => {
  const root = temporaryDirectory('picture-grids-games-');
  try {
    const create = (game, engine, plugin, name, events) => {
      const directory = path.join(root, game);
      for (const dir of ['data', 'js', 'img/pictures']) fs.mkdirSync(path.join(directory, dir), {recursive: true});
      const key = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
      fs.writeFileSync(path.join(directory, 'data/System.json'), JSON.stringify({encryptionKey: key.toString('hex')}));
      fs.writeFileSync(path.join(directory, 'data/CommonEvents.json'), JSON.stringify(events));
      fs.writeFileSync(path.join(directory, 'js', engine === 'MZ' ? 'rmmz_core.js' : 'rpg_core.js'), '');
      fs.writeFileSync(path.join(directory, 'js/plugins.js'),
        'var $plugins = ' + JSON.stringify([{name: plugin, status: true}]) + ';');
      const header = Buffer.alloc(24);
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(header);
      header.writeUInt32BE(640, 16);
      header.writeUInt32BE(960, 20);
      for (let index = 0; index < key.length; index++) header[index] ^= key[index];
      fs.writeFileSync(path.join(directory, 'img/pictures', name + (engine === 'MZ' ? '.png_' : '.rpgmvp')),
        Buffer.concat([Buffer.from('5250474d560000000003010000000000', 'hex'), header]));
      return directory;
    };
    const mv = create('Game A/www', 'MV', 'Olivia_AnimatedPictures', 'picture[1x2]', []);
    const mz = create('Game B', 'MZ', 'PictureAnimation', 'picture', [
      {id: 1, list: [command(357, ['PictureAnimation', 'INIT', '', {cellNumber: '2', direction: 'vertical'}]), show('picture')]}
    ]);
    for (const project of [mv, mz]) {
      const report = detect(project);
      const [layout] = report.pictures[0].layouts;
      assert.deepEqual([layout.columns, layout.rows, layout.cellWidth, layout.cellHeight], [1, 2, 640, 480]);
      assert.equal(layout.frames[0].usage, 'unknown');
      assert.equal(report.verified.length, 1);
      assert.equal(report.rejected.length, 0);
    }
    const header = Buffer.from('89504e470d0a1a0a0000000d4948445200000280000003c0', 'hex');
    const resolve = await offlineRecipeResolver(mv);
    const spaced = 'img/pictures/picture[1 x2].png';
    assert.equal(await resolve(spaced, '', header), undefined);
    assert.deepEqual((await resolve('img/pictures/picture[1X2]extra.png', '', header)).grid, [1, 2]);
    const manifest = path.join(mv, 'js/plugins.js');
    fs.writeFileSync(manifest, 'var $plugins = [{"name":"Olivia_AnimatedPictures","status":false}];');
    assert.equal(detect(mv).pictures.length, 0);
    const generic = await offlineRecipeResolver(mv);
    assert.deepEqual((await generic(spaced, '', header)).grid, [1, 2]);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('standard MV showPicture and literal pinning preserve the bound picture', () => {
  const reports = [];
  scanList([command(355, ["$gameScreen.showPicture(7, 'sign', 1, 462, -200, 100, 100, 255, 0);"]),
    command(655, ['var id = 7; this.pinPictureToMap(id, true);']),
    command(655, ['this.setupPictureCustomFrames(id, 384, 274, 2, 1);'])], {}, r => reports.push(r));
  assert.deepEqual(reports.map(r => [r.name, r.columns, r.rows]), [['sign', 2, 1]]);
});
