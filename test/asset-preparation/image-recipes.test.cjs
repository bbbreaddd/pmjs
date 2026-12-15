'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { prepareAssets } = require('../../runner/preparation/index.cjs');
const { validDescriptor } = require('../../runner/preparation/asset-format.cjs');
const { automaticRecipe } = require('../../runner/preparation/recipes/image.cjs');
const { PNG, fixture, encryptedFixture } = require('./fixtures.cjs');

test('automatic character grids retain ordinary and single-character logical layouts', async () => {
  for (const [name, width, height, grid] of [['ordinary.png', 12, 8, [12, 8]], ['!$single.png', 3, 4, [3, 4]]]) {
    const f = fixture();
    fs.unlinkSync(path.join(f.gameRoot, f.source));
    fs.mkdirSync(path.join(f.gameRoot, 'img/characters'));
    const png = Buffer.from(PNG); png.writeUInt32BE(width, 16); png.writeUInt32BE(height, 20);
    fs.writeFileSync(path.join(f.gameRoot, 'img/characters', name), png);
    let observed;
    f.native.assets.processImage = async (_source, _output, recipe) => { observed = recipe.grid; return null; };
    await prepareAssets(f);
    assert.deepEqual(observed, grid);
  }
});

test('battlers without metadata use only the stock grid or a named layout', async () => {
  for (const [width, height, expected] of [
    [360, 600, [9, 6]], [3376, 3624, undefined], [400, 800, undefined],
    [400, 101, undefined], [303, 404, undefined], [301, 401, undefined],
    [0, 600, undefined]
  ]) {
    const header = Buffer.from(PNG);
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    const recipe = await automaticRecipe(null, 'img/sv_actors/battler.png', '0'.repeat(64), header);
    assert.deepEqual(recipe?.grid, expected, `${width}x${height}`);
  }
  const header = Buffer.from(PNG);
  header.writeUInt32BE(360, 16);
  header.writeUInt32BE(600, 20);
  const explicit = await automaticRecipe(null, 'img/sv_actors/battler[4x1].png', '0'.repeat(64), header);
  assert.deepEqual(explicit.grid, [4, 1]);
  header.writeUInt32BE(301, 16);
  assert.equal(await automaticRecipe(null, 'img/sv_actors/battler[4x1].png', '0'.repeat(64), header), undefined);
});

function sideviewFixture(f = fixture(), encrypted = false) {
  const source = 'img/sv_actors/custom.png';
  const diskSource = encrypted ? source.replace(/\.png$/, '.rpgmvp') : source;
  fs.mkdirSync(path.join(f.gameRoot, 'img/sv_actors'), { recursive: true });
  fs.renameSync(path.join(f.gameRoot, encrypted ? f.encryptedImage : f.source), path.join(f.gameRoot, diskSource));
  const png = Buffer.from(PNG); png.writeUInt32BE(360, 16); png.writeUInt32BE(600, 20);
  fs.writeFileSync(path.join(f.gameRoot, diskSource), encrypted ? f.encrypt(png) : png);
  fs.mkdirSync(path.join(f.gameRoot, 'js'), { recursive: true });
  fs.mkdirSync(path.join(f.gameRoot, 'data'), { recursive: true });
  const manifest = path.join(f.gameRoot, 'js/plugins.js');
  const plugin = { name: 'YED_SideviewBattler', status: true, parameters: {} };
  const writePlugin = () => fs.writeFileSync(manifest, 'var $plugins = '+JSON.stringify([plugin])+';');
  writePlugin();
  const database = path.join(f.gameRoot, 'data/Enemies.json');
  const writeSize = height => fs.writeFileSync(database, JSON.stringify([null,
    { note: '<Sideview Battler: custom>\n<Sideview Battler Frames: 4>\n<Sideview Battler Size: 90, '+height+'>' }
  ]));
  writeSize(100);
  const observed = [];
  const process = f.native.assets.processImage;
  f.native.assets.processImage = async (name, output, recipe, input, ...args) => {
    observed.push(recipe?.grid);
    // Use the existing one-pixel output fixture; only recipe selection is under test.
    if (encrypted) return null;
    return process(name, output, recipe, input, ...args);
  };
  return { ...f, source, diskSource, png, plugin, writePlugin, writeSize, observed };
}

test('sideview recipes read encrypted game metadata without plaintext database copies', async () => {
  const f = sideviewFixture(), key = 'a'.repeat(32), iv = Buffer.alloc(16, 7);
  const database = path.join(f.gameRoot, 'data/Enemies.json');
  const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
  fs.writeFileSync(path.join(f.gameRoot, 'data/Enemies.KEL'),
    Buffer.concat([iv, cipher.update(fs.readFileSync(database)), cipher.final()]));
  fs.unlinkSync(database);
  fs.writeFileSync(path.join(f.gameRoot, 'js/main.js'), 'const key = "' + key + '";');
  f.native.fs = {
    exists: name => fs.existsSync(path.join(f.gameRoot, name)),
    readBytes: name => fs.existsSync(path.join(f.gameRoot, name)) ? fs.readFileSync(path.join(f.gameRoot, name)) : null
  };
  f.native.runtime = { gameFiles: require('../../patches/omori/game-files.cjs').createGameFiles({
    native: f.native, read: name => f.native.fs.readBytes(name) }) };
  const result = await prepareAssets(f);
  assert.equal(result.failedFiles, 0);
  assert.deepEqual(f.observed, [[4, 6]]);
  assert.equal(fs.existsSync(database), false);
  assert.deepEqual(f.warnings, []);
  result.releaseCacheLease();
});

test('sideview metadata changes invalidate saved decisions and disabling the plugin restores standard grids', async () => {
  const f = sideviewFixture();
  f.native.assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  f.native.assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  const cold = await prepareAssets(f);
  assert.deepEqual(f.observed, [[4, 6]]);
  const warm = await prepareAssets(f);
  assert.equal(warm.validation.hashedFiles, 0);
  f.writeSize(75);
  const changed = await prepareAssets(f);
  assert.equal(changed.generated, 1);
  assert.deepEqual(f.observed, [[4, 6], [4, 8]]);
  f.plugin.status = false; f.writePlugin();
  const disabled = await prepareAssets(f);
  assert.equal(disabled.generated, 1);
  assert.deepEqual(f.observed.at(-1), [9, 6]);
  for (const result of [cold, warm, changed, disabled]) result.releaseCacheLease();
  assert.deepEqual(f.warnings, []);
});

test('YED metadata lookup and cache identity normalize mixed-case VFS paths', async () => {
  const f = sideviewFixture();
  fs.renameSync(path.join(f.gameRoot, 'img'), path.join(f.gameRoot, 'IMG'));
  fs.renameSync(path.join(f.gameRoot, 'IMG/sv_actors'), path.join(f.gameRoot, 'IMG/SV_Actors'));
  f.source = 'IMG/SV_Actors/custom.png';
  const first = await prepareAssets(f);
  assert.deepEqual(f.observed, [[4, 6]]);
  f.writeSize(75);
  const changed = await prepareAssets(f);
  assert.equal(changed.generated, 1);
  assert.deepEqual(f.observed, [[4, 6], [4, 8]]);
});

test('explicit recipes override YED grids and metadata overrides portable negative hints', async () => {
  const f = sideviewFixture();
  const sourceHash = crypto.createHash('sha256').update(f.png).digest('hex');
  const hinted = await prepareAssets({ ...f, portableIndex: { negativeHints: [f.source], images: [{
    source: f.source, sourceHash, recipe: { source: f.source, sourceHash, grid: [9, 6] },
    encryptionSettingsSha256: null, descriptor: null, outputs: []
  }] } });
  assert.equal(hinted.indexedNegative, 0);
  assert.deepEqual(f.observed, [[4, 6]]);
  hinted.releaseCacheLease();
  const explicit = await prepareAssets({ ...f, recipes: [{ source: f.source, sourceHash, grid: [3, 4] }] });
  assert.deepEqual(f.observed.at(-1), [3, 4]);
  explicit.releaseCacheLease();
});

test('offline preparation reads YED metadata through the virtual filesystem', async () => {
  const f = sideviewFixture();
  const database = fs.readFileSync(path.join(f.gameRoot, 'data/Enemies.json'));
  fs.unlinkSync(path.join(f.gameRoot, 'data/Enemies.json'));
  f.native.fs = { readBytes(source) {
    if (source === 'data/Enemies.json') return database;
    const file = path.join(f.gameRoot, source);
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  } };
  const result = await prepareAssets({ ...f, preparationContext: 'offline' });
  assert.deepEqual(f.observed, [[4, 6]]);
  assert.equal(result.prepared, 1);
  assert.deepEqual(f.warnings, []);
});

test('packaged picture grids apply only to the source they were detected for', async () => {
  const f = sideviewFixture();
  const sourceHash = crypto.createHash('sha256').update(f.png).digest('hex');
  for (const [hash, expectedGrid] of [['0'.repeat(64), [4, 6]], [sourceHash, [3, 4]]]) {
    const prepared = await prepareAssets({ ...f, portableIndex: { policies: {
      [f.source]: { inferredRecipe: true, recipe: { source: f.source, sourceHash: hash, grid: [3, 4] } }
    } } });
    assert.deepEqual(f.observed.at(-1), expectedGrid);
    prepared.releaseCacheLease();
  }
});

test('encrypted sideview recipes follow metadata changes even when encrypted source bytes are unchanged', async () => {
  const f = sideviewFixture(encryptedFixture('MV'), true);
  const first = await prepareAssets(f);
  assert.deepEqual(f.observed, [[4, 6]]);
  assert.equal(first.decrypted, 2);
  const indexed = await prepareAssets({ ...f, preparationContext: 'offline' });
  assert.equal(indexed.generated, 0);
  assert.deepEqual(indexed.decisions.find(d => d.source === f.diskSource).recipe.grid, [4, 6]);
  f.writeSize(75);
  const changed = await prepareAssets(f);
  assert.deepEqual(f.observed, [[4, 6], [4, 8]]);
  assert.equal(changed.generated, 1, 'only the sideview source needs regeneration');
  first.releaseCacheLease(); changed.releaseCacheLease();
  assert.deepEqual(f.warnings, []);
});

test('large parallax images receive a bounded preparation layout', async () => {
  const f = fixture();
  fs.unlinkSync(path.join(f.gameRoot, f.source));
  const source = 'img/parallaxes/scenery.png';
  const file = path.join(f.gameRoot, source);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const png = Buffer.from(PNG);
  png.writeUInt32BE(3240, 16);
  png.writeUInt32BE(3240, 20);
  fs.writeFileSync(file, png);
  let observed;
  f.native.assets.processImage = async (_input, _output, recipe) => {
    observed = recipe;
    return null;
  };
  const result = await prepareAssets(f);
  assert.equal(result.completed, 1);
  assert.deepEqual(observed.grid, [3, 3]);
  assert.equal(observed.source, source);
  const generated = await automaticRecipe(file, source,
    crypto.createHash('sha256').update(png).digest('hex'));
  assert.deepEqual(generated.grid, [3, 3]);
  assert.equal(generated.source, source);
  const tooSmall = Buffer.from(png);
  tooSmall.writeUInt32BE(2047, 16);
  tooSmall.writeUInt32BE(3240, 20);
  fs.writeFileSync(file, tooSmall);
  assert.equal(await automaticRecipe(file, source, '0'.repeat(64)), undefined);
});

test('block-grid descriptors preserve whole block crops and merged fills within authored frames', () => {
  const cells = [];
  for (let row=0;row<2;++row) for (let column=0;column<4;++column)
    cells.push({ rect:[column*64,row*64,64,64], crop:[0,0,64,64], fill:[0,0,0,0],
      page:0, atlas:[column*66+1,row*66+1,64,64] });
  const descriptor = { version:1, width:256, height:128, halo:1, blockGrid:[64,128,128],
    pages:[{path:'page-0.png',width:264,height:132}], cells };
  assert.equal(validDescriptor(descriptor),true);
  const merged={...descriptor,pages:[],cells:[
    {rect:[0,0,128,128],crop:[0,0,0,0],fill:[255,255,255,0],page:-1,atlas:[0,0,0,0]},
    {rect:[128,0,128,128],crop:[0,0,0,0],fill:[255,255,255,0],page:-1,atlas:[0,0,0,0]}
  ]};
  assert.equal(validDescriptor(merged),true);
  const overlapping={...descriptor,cells:structuredClone(descriptor.cells)};
  overlapping.cells[1].rect=[...overlapping.cells[0].rect];
  assert.equal(validDescriptor(overlapping),false,'fixed-grid validation rejects duplicate block coverage');
  const partialFrameCells=[];
  for (const frameX of [0,100]) for (const [x,y,w,h] of [[0,0,64,64],[64,0,36,64],[0,64,64,36],[64,64,36,36]])
    partialFrameCells.push({rect:[frameX+x,y,w,h],crop:[0,0,0,0],fill:[0,0,0,0],page:-1,atlas:[0,0,0,0]});
  const partialFrames={version:1,width:200,height:100,blockGrid:[64,100,100],pages:[],cells:partialFrameCells};
  assert.equal(validDescriptor(partialFrames),true,'partial edge blocks remain distinct across authored frames');
  partialFrameCells[4].rect=[...partialFrameCells[0].rect];
  assert.equal(validDescriptor(partialFrames),false);
  for (const change of [
    d=>{d.blockGrid=[32,128,128];},
    d=>{d.blockGrid=[64,127,128];},
    d=>{d.blockGrid=[64,128];},
    d=>{d.cells[0].rect[0]=1;},
    d=>{d.cells[0].crop=[1,0,63,64];},
    d=>{d.cells[0].rect[2]=128;},
    d=>{d.uniform=[0,0,0,0];}
  ]) {
    const invalid=structuredClone(descriptor);change(invalid);
    assert.equal(validDescriptor(invalid),false);
  }
  assert.equal(validDescriptor({...merged,width:256*65537,blockGrid:[64,128,128]}),false);
  assert.equal(validDescriptor({...merged,cells:[{...merged.cells[0],rect:[0,0,256,128]}]}),false);
});

test('prepared block-grid metadata survives verified cache reuse', async () => {
  const f=fixture();
  f.native.assets.processImage=async ()=>({version:1,width:128,height:64,halo:1,blockGrid:[64,64,64],
    pages:[],cells:[
      {rect:[0,0,64,64],crop:[0,0,0,0],fill:[255,255,255,0],page:-1,atlas:[0,0,0,0]},
      {rect:[64,0,64,64],crop:[0,0,0,0],fill:[255,255,255,0],page:-1,atlas:[0,0,0,0]}
    ]});
  const cold=await prepareAssets(f);
  assert.deepEqual(cold.entries[0].descriptor.blockGrid,[64,64,64]);
  const warm=await prepareAssets(f);
  assert.equal(warm.generated,0);
  assert.deepEqual(warm.entries[0].descriptor.blockGrid,[64,64,64]);
});

test('filename grids preserve divisible animation frames and reject invalid or unrelated suffixes', async () => {
  for (const [name, width, height, expected] of [
    ['animation[2x2].png', 1632, 2708, [2, 2]],
    ['animation[3X1].PNG', 2448, 624, [3, 1]],
    ['animation[5 x3].png', 3200, 1440, [5, 3]],
    ['animation[5 X 3].png', 3200, 1440, [5, 3]],
    ['animation[5x 3].png', 3201, 1440, undefined],
    ['animation[64x64].png', 64, 64, [64, 64]],
    ['animation[2x2].png', 5, 8, undefined],
    ['animation[2x2].png', 0, 8, undefined],
    ['animation[0x2].png', 8, 8, undefined],
    ['animation[65x64].png', 65, 64, undefined],
    ['animation[9007199254740992x1].png', 8, 8, undefined],
    ['animation[2x2]copy.png', 8, 8, undefined],
    ['animation[Japanese].png', 8, 8, undefined]
  ]) {
    const f = fixture();
    fs.unlinkSync(path.join(f.gameRoot, f.source));
    const png = Buffer.from(PNG); png.writeUInt32BE(width, 16); png.writeUInt32BE(height, 20);
    fs.writeFileSync(path.join(f.gameRoot, 'img/pictures', name), png);
    let observed;
    f.native.assets.processImage = async (_source, _output, recipe) => { observed = recipe?.grid; return null; };
    await prepareAssets(f);
    assert.deepEqual(observed, expected, name);
  }
});

test('rejected encrypted picture grids suppress fallback only for the indexed bytes', async () => {
  for (const engine of ['MV', 'MZ']) {
    const f = encryptedFixture(engine);
    const logical = 'img/pictures/sheet[2 x2].png';
    const source = engine === 'MV' ? logical.replace('.png', '.rpgmvp') : logical + '_';
    fs.unlinkSync(path.join(f.gameRoot, f.encryptedImage));
    const png = Buffer.from(PNG);
    png.writeUInt32BE(12, 16); png.writeUInt32BE(12, 20);
    const encrypted = f.encrypt(png);
    fs.writeFileSync(path.join(f.gameRoot, source), encrypted);
    const sourceHash = crypto.createHash('sha256').update(encrypted).digest('hex');
    const seen = [];
    f.native.assets.processImage = async (_name, _output, recipe) => { seen.push(recipe?.grid); return null; };
    const portableIndex = { policies: { [source]: { skipFilenameHash: sourceHash } } };
    for (const options of [
      { portableIndex },
      { portableIndex, recipes: [{ source: logical, sourceHash, grid: [3, 2] }] },
      { portableIndex: { policies: { [source]: { skipFilenameHash: '0'.repeat(64) } } } }
    ]) {
      const result = await prepareAssets({ ...f, ...options });
      assert.equal(result.failedFiles, 0);
      result.releaseCacheLease();
    }
    assert.deepEqual(seen, [undefined, [3, 2], [2, 2]], engine);
  }
});

test('explicit recipes override filename grids', async () => {
  const f = fixture();
  const source = 'img/pictures/animation[2x2].png';
  fs.renameSync(path.join(f.gameRoot, f.source), path.join(f.gameRoot, source));
  const png = Buffer.from(PNG); png.writeUInt32BE(8, 16); png.writeUInt32BE(8, 20);
  fs.writeFileSync(path.join(f.gameRoot, source), png);
  const sourceHash = crypto.createHash('sha256').update(png).digest('hex');
  let observed;
  f.native.assets.processImage = async (_source, _output, recipe) => { observed = recipe.grid; return null; };
  await prepareAssets({ ...f, recipes: [{ source, sourceHash, grid: [4, 1] }] });
  assert.deepEqual(observed, [4, 1]);
});
