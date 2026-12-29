'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');

function fixture(reviewed=true){
  const calls=[],items={},mods={valid:true},touches=[];
  class ImageCache { get(key){touches.push(key);} }
  class Game_Actor { battleStatusFaceName(){return this.name;} }
  class Game_Party { battleMembers(){return this.actors;} }
  class MapScene{terminate(){} update(){return 42;}}
  class Battle{start(){return 'started';}}
  class Picture{
    loadBitmap(){this.bitmap={isReady:()=>this.ready};}
  }
  const manager={_imageCache:Object.assign(new ImageCache(),{_items:items}),releaseReservation(id){
    for(const item of Object.values(items))if(item.reservationId===id)delete item.reservationId;
  }};
  manager.loadBitmap=(...args)=>calls.push(args);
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
    Sprite_Picture:Picture,BattleManager:{_showEncounterEffect:false},Game_Party,Game_Actor,ImageCache,
    $gameMap:{battleback1Name:()=>'back',battleback2Name:()=>''},$gameSystem:{isSideView:()=>false},
    $gameTroop:{members:()=>[enemy(['a','b']),enemy(['single']),enemy(['second']),enemy(['third'])]},
    PMJS:{omori:{sourceIdentity:()=>({reviewed,mods})},optimizations:{register(){},isEnabled:()=>true,refuse(){}},
      phases:{on(_p,_id,fn){fn();}}}},[]);
  runModule(c,'patches/omori/battle-images.js');
  return {c,enemy,scene:new MapScene(),calls,items,mods,sceneManager,manager,touches};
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

function scriptedBattle(){
  const f=fixture(), loads=[], released=[], batches=[];
  f.c.$gameTroop.members=()=>[f.enemy(['single'])];
  f.c.PMJS.images={shouldRetainPixels:()=>false};
  f.c.NativeHost={fs:{exists:()=>true},images:{
    loadAsync(...args){loads.push(args);return Promise.resolve({handle:loads.length});},
    flushLoads(){batches.push(loads.length);},
    release(handle){released.push(handle);}
  }};
  return {...f,loads,released,batches};
}

function encounterPicture(){
  const f=fixture();
  f.c.$gameParty=new f.c.Game_Party();
  f.c.$gameParty.actors=['Dream Face',undefined].map(name=>Object.assign(new f.c.Game_Actor(),{name}));
  f.sceneManager._scene=f.scene;
  f.sceneManager._nextScene=null;
  f.picture=Object.assign(new f.c.Sprite_Picture(),{_pictureId:69,_pictureName:'bt_faraway'});
  return f;
}

test('shared battle images wait for the encounter picture and keep map reservations intact',()=>{
  const f=encounterPicture();
  f.picture.loadBitmap();
  f.scene.update();
  assert.deepEqual(f.calls,[]);
  f.picture.ready=true;
  f.scene.update();
  assert.deepEqual(f.touches,['img/faces/Dream%20Face.png:0']);
  assert.deepEqual(f.calls.slice(0,2),[['loadSystem','ACSArrows',undefined],['loadSystem','cursor_menu',undefined]]);
  assert.deepEqual(f.calls[2],['img/atlases/','battleATLAS',0,false]);
  for(let i=1;i<=11;i++){
    f.scene.update();
    assert.equal(f.calls.length,3+i);
  }
  f.scene.update();
  assert.equal(f.calls.length,14);
  assert.equal(f.calls.at(-1)[1],'battle_lowhealth');
  assert.equal(f.items.back.reservationId,17);
});

test('custom face selectors are left to the battle',()=>{
  const f=encounterPicture();
  f.c.$gameParty.actors[0].battleStatusFaceName=()=>assert.fail('speculative face selection');
  f.picture.loadBitmap();
  f.picture.ready=true;
  f.scene.update();
  assert.deepEqual(f.touches,[]);
  assert.equal(f.calls.length,3);
});

test('the remaining UI requests stop if the picture is removed during the transition',()=>{
  const f=encounterPicture();
  f.picture.loadBitmap();
  f.picture.ready=true;
  f.scene.update();
  f.picture._pictureName='';
  f.scene.update();
  assert.equal(f.calls.length,3);
});

test('unrelated, replaced and interrupted pictures leave battle images alone',()=>{
  const unrelated=encounterPicture();
  unrelated.picture._pictureName='unrelated';
  unrelated.picture.loadBitmap();
  unrelated.picture.ready=true;
  unrelated.scene.update();
  assert.deepEqual(unrelated.calls,[]);
  for(const alter of [
    f=>f.picture.bitmap={},
    f=>f.sceneManager._nextScene={},
    f=>f.mods.valid=false
  ]){
    const f=encounterPicture();
    f.picture.loadBitmap();
    alter(f);
    f.picture.ready=true;
    f.scene.update();
    assert.deepEqual(f.calls,[]);
  }
});

test('a scripted battle dispatches one native batch outside the guest cache and releases each reference',async()=>{
  const f=scriptedBattle();
  f.items['img/system/statelist.png:0']={bitmap:{}};
  f.scene.terminate();
  assert.deepEqual(f.batches,[10]);
  assert.ok(!f.loads.some(([path])=>path==='img/system/statelist.png'));
  assert.deepEqual(f.loads.at(-1),['img/sv_actors/single.png',false,'',true]);
  assert.ok(f.loads.some(([path])=>path==='img/battlebacks1/back.png'));
  assert.ok(f.loads.some(([path])=>path==='img/system/player_box.png'));
  assert.deepEqual(f.calls,[]);
  await Promise.resolve();
  assert.deepEqual(f.released,f.loads.map((_,i)=>i+1));

  for(const [path] of f.loads)f.items[path+':0']={bitmap:{}};
  f.items['img/enemies/enemy.png:30']={bitmap:{}};
  f.c.$gameMap.battleback1Name=()=>'new back';
  f.items['img/battlebacks1/new%20back.png:0']={bitmap:{}};
  f.scene.terminate();
  assert.deepEqual(f.batches,[10]);
  assert.equal(f.loads.length,10);
});

test('a failed encrypted prefetch leaves battle startup to the ordinary loader',async()=>{
  const {c,scene,sceneManager,released,loads}=scriptedBattle();
  c.NativeHost.fs.exists=()=>false;
  c.Decrypter={hasEncryptedImages:true,extToEncryptExt:path=>path.replace('.png','.rpgmvp')};
  c.$dataSystem={encryptionKey:'test-key'};
  c.NativeHost.images.loadEncryptedAsync=(...args)=>{
    loads.push(args);
    return Promise.reject(new Error('read failed'));
  };
  scene.terminate();
  await Promise.resolve();
  assert.deepEqual(loads.at(-1),['img/sv_actors/single.rpgmvp','test-key',false,'',true]);
  assert.deepEqual(released,[]);
  assert.equal(sceneManager._nextScene.start(),'started');
});

test('unrelated scenes, ordinary encounters and random battlers skip native warming',()=>{
  for(const alter of [
    f=>f.mods.valid=false,
    f=>f.sceneManager._nextScene=null,
    f=>f.manager.loadBitmap=()=>{},
    f=>f.c.$gameTroop.members=()=>[f.enemy(['a']),f.enemy(['b'])],
    f=>f.scene._encounterEffectDuration=30,
    f=>f.c.$gameTroop.members=()=>[f.enemy(['a','b'])]
  ]){
    const f=scriptedBattle();
    alter(f);
    f.scene.update();
    f.scene.terminate();
    assert.deepEqual(f.loads,[]);
  }
});
