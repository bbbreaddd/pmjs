'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../../../patches/omori/defeat-preparation.js'), 'utf8');
function fixture() {
  const context = vm.createContext({});
  vm.runInContext(`
    var updates = 0, sounds = [], prepared = [], fallbacks = [], clock = 0, known = true;
    var bitmap = { width:16, height:18, ready:true, isReady(){return this.ready;}, baseTexture:{mipmap:false} };
    var body = { bitmap:bitmap, texture:{baseTexture:bitmap.baseTexture}, _frame:{x:0,y:0,width:4,height:3},
      _colorTone:[0,0,0,0], _blendColor:[0,0,0,0] };
    var enemy = { isSideviewBattler(){return true;}, getSideviewMotion(){return {index:2};}, getSideviewFrames(){return 4;} };
    var sprite = { _enemy:enemy, _mainSprite:body, frameSizes(){return [4,3];} };
    var definition = { pages:[{conditions:{enemyValid:true,enemyHp:0},list:[{code:117,parameters:[331]}]}] };
    var $gameTroop = { troop(){return definition;} };
    var $dataCommonEvents = []; $dataCommonEvents[331] = {list:[{code:250,parameters:[{name:'BA_explosion_2'}]}]};
    var AudioManager = { loadSe(name){sounds.push(name);return {play(){throw Error('must not play');}};} };
    var NativeHost = {runtime:{monotonicNow(){return ++clock;}}};
    var PMJS = {optimizations:{register(){},isEnabled(){return true;},reportFallback(...args){fallbacks.push(args);}},
      phases:{on(phase,id,fn){fn();}}, methods:{fingerprint(){return known ? 'ab8cf912ff7b3d1fa21b4c5a3d8129062dcafedbcf0dc02156e9c34be8d91ce6' : 'unknown';}},
      pixi4:{prepareGrayFrames(texture,frames,offset){prepared.push({texture,frames,offset});return frames.length;}}};
    class Scene_Battle {constructor(){this._spriteset={_enemySprites:[sprite]};}update(){updates++;return 7;}}
    var scene = new Scene_Battle();
  `, context);
  vm.runInContext(source, context);
  return code => vm.runInContext(code, context);
}
test('defeat assets prepare once while authored sprite state and updates remain intact', () => {
  const run = fixture();
  const before = run('JSON.stringify([body._frame,body._colorTone,body._blendColor])');
  assert.equal(run('scene.update()'), 7);
  assert.equal(run('JSON.stringify(prepared[0].frames)'), '[[0,0,4,3]]');
  run('scene.update();scene.update();scene.update();');
  assert.equal(run('PMJS.omoriDefeatPreparation.diagnostics(scene).done'), false);
  run('scene.update()');
  assert.equal(run('PMJS.omoriDefeatPreparation.diagnostics(scene).done'), true);
  assert.equal(run('JSON.stringify(prepared.map(call => call.frames))'), '[[[0,0,4,3]],[[0,6,4,3]],[[4,6,4,3]],[[8,6,4,3]],[[12,6,4,3]]]');
  assert.ok(run('prepared.every(call => call.offset === -17)'));
  assert.equal(run('sounds.join()'), 'BA_explosion_2');
  assert.equal(run('JSON.stringify([body._frame,body._colorTone,body._blendColor])'), before);
  run('scene.update();scene.update()');
  assert.equal(run('updates'), 7);
  assert.equal(run('prepared.length'), 5);
  assert.equal(run('PMJS.omoriDefeatPreparation.diagnostics(scene).prepared'), 5);
});
test('loading bitmaps wait without blocking scene updates or repeating sound preparation', () => {
  const run = fixture();
  run('bitmap.ready=false;scene.update();scene.update()');
  assert.equal(run('updates'), 2);
  assert.equal(run('prepared.length'), 0);
  assert.equal(run('sounds.length'), 1);
  assert.equal(run('PMJS.omoriDefeatPreparation.diagnostics(scene).done'), false);
  run('bitmap.ready=true;body._frame.width=0;scene.update()');
  assert.equal(run('prepared.length'), 0);
  run('body._frame.width=4;for (var i = 0; i < 5; i++) scene.update()');
  assert.equal(run('PMJS.omoriDefeatPreparation.diagnostics(scene).done'), true);
});
test('unknown defeat events and unrelated troop pages keep first-use behavior', () => {
  for (const setup of ['known=false', 'definition.pages[0].conditions.enemyHp=50']) {
    const run = fixture(); run(setup + ';scene.update()');
    assert.equal(run('prepared.length'), 0);
    assert.equal(run('sounds.length'), 0);
  }
});
test('duplicate frames are omitted and unsupported motions remain ordinary', () => {
  const run = fixture(); run('body._frame.y=6;for (var i = 0; i < 6; i++) scene.update()');
  assert.equal(run('prepared.length'), 4);
  const replaced = fixture(); replaced('scene.update();body.texture={};for (var i = 0; i < 6; i++) scene.update()');
  assert.equal(replaced('prepared.length'), 1);
  assert.equal(replaced('PMJS.omoriDefeatPreparation.diagnostics(scene).done'), true);
  const unsupported = fixture(); unsupported('enemy.getSideviewFrames=()=>100;scene.update()');
  assert.equal(unsupported('prepared.length'), 0);
});
test('preparation errors fall back once and replacing the troop resets ownership', () => {
  const run = fixture();
  run('PMJS.pixi4.prepareGrayFrames=()=>{throw Error("unavailable")};scene.update();scene.update()');
  assert.equal(run('updates'), 2);
  assert.equal(run('fallbacks.length'), 1);
  run('definition={...definition};scene.update()');
  assert.equal(run('fallbacks.length'), 2);
  assert.equal(run('sounds.length'), 2);
});

test('eligibility errors fall back once while scene updates continue', () => {
  for (const setup of ['definition.pages=null', 'PMJS.methods.fingerprint=()=>{throw Error("hash failed")}',
    'Object.defineProperty(scene._spriteset._enemySprites, "slice", {value(){throw Error("snapshot failed")}})']) {
    const run = fixture();
    run(setup);
    assert.equal(run('scene.update()'), 7);
    assert.equal(run('scene.update()'), 7);
    assert.equal(run('updates'), 2);
    assert.equal(run('fallbacks.length'), 1);
    assert.equal(run('prepared.length'), 0);
    assert.equal(run('PMJS.omoriDefeatPreparation.diagnostics(scene).done'), true);
  }
});
