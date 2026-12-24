'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');

function fixture(reviewed=true){
  const calls=[],items={},mods={valid:true};
  class MapScene{terminate(){} update(){return 42;}}
  class Battle{start(){return 'started';}}
  const manager={_imageCache:{_items:items},releaseReservation(id){
    for(const item of Object.values(items))if(item.reservationId===id)delete item.reservationId;
  }};
  for(const method of ['loadBattleback1','loadEnemy','loadSvActor','loadSystem','loadPicture']){
    manager[method]=(name,hue)=>{
      calls.push([method,name,hue]);
      items[name]??={bitmap:{isReady:()=>items[name].ready}};
      return items[name].bitmap;
    };
  }
  items.back={bitmap:{},reservationId:17};
  const enemy=choices=>({battlerName:()=>'enemy',battlerHue:()=>30,enemy:()=>({sideviewBattler:choices}),
    svBattlerName(){throw Error('random choice');}});
  const sceneManager={_nextScene:new Battle(),isNextScene(type){return this._nextScene instanceof type;}};
  const c=loadPmjsRuntime({Scene_Map:MapScene,Scene_Battle:Battle,SceneManager:sceneManager,ImageManager:manager,
    $gameMap:{battleback1Name:()=>'back',battleback2Name:()=>''},$gameSystem:{isSideView:()=>false},
    $gameTroop:{members:()=>[enemy(['a','b']),enemy(['single']),enemy(['second']),enemy(['third'])]},
    PMJS:{omori:{sourceIdentity:()=>({reviewed,mods})},optimizations:{register(){},isEnabled:()=>true,refuse(){}},
      phases:{on(_p,_id,fn){fn();}}}},[]);
  runModule(c,'patches/omori/battle-images.js');
  return {scene:new MapScene(),calls,items,mods,sceneManager,manager};
}

test('encounter loads distinct images in bounded batches without choosing random variants or stealing reservations',()=>{
  const {scene,calls,items,sceneManager}=fixture();
  assert.equal(scene.update(),42);
  assert.equal(calls.length,0);
  scene._encounterEffectDuration=30;
  for(let i=0;i<20;i++){scene.update();assert.equal(calls.length,Math.min((i+1)*3,12));}
  assert.deepEqual(calls.slice(8,11),[['loadBattleback1','back',undefined],['loadEnemy','enemy',30],['loadSvActor','single',undefined]]);
  items.second.ready=true;
  scene.update();
  assert.equal(calls[12][1],'third');
  assert.ok(items.enemy.reservationId);
  assert.equal(sceneManager._nextScene.start(),'started');
  assert.equal(items.back.reservationId,17);
  assert.equal(items.enemy.reservationId,undefined);
});

test('unreviewed sources and invalidated mods skip encounter loading',()=>{
  for(const reviewed of [false,true]){
    const {scene,calls,mods}=fixture(reviewed);
    mods.valid=!reviewed;
    scene._encounterEffectDuration=20;
    scene.update();
    assert.deepEqual(calls,[]);
  }
});

test('a redirected transition releases its images',()=>{
  const {scene,calls,items,sceneManager}=fixture();
  scene._encounterEffectDuration=30;
  scene.update();
  assert.equal(calls.length,3);
  sceneManager._nextScene=null;
  scene.terminate();
  assert.equal(items.faceset_states.reservationId,undefined);
});

test('replacing an encounter loader drains reservations without calling the new loader',()=>{
  const {scene,calls,items,manager}=fixture();
  scene._encounterEffectDuration=30;
  scene.update();
  assert.ok(items.faceset_states.reservationId);
  manager.loadSystem=()=>assert.fail('replacement loader used for prefetch');
  scene.update();
  assert.equal(items.faceset_states.reservationId,undefined);
  assert.equal(calls.length,3);
});
