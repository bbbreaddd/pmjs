'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');
function fixture(qualified=true){
  const mods={valid:true},tile={1:{collision:'full',arrowImpassable:'up'},2:{collision:'full',arrowImpassable:'left'},3:{arrowImpassable:'left&right'}};
  class Map{
    constructor(){this._collisionMap={};this._arrowCollisionMap={};this.tiledData={layers:[]};this.fallbacks=0;this.lookups=0;}
    width(){return 3;}height(){return 2;}isHalfTile(){return !!this.half;}
    _setupCollision(){this.fallbacks++;this._setupCollisionFull();this._setupCollisionArrow();}
    _setupCollisionFull(){} _setupCollisionArrow(){}
    _getTileProperties(id){this.lookups++;return tile[id] || {};}
    _getArrowBit(value){let bits=0;for(const name of value.split('&'))bits^={left:1,up:2,right:4,down:8}[name.trim().toLowerCase()]||0;return bits;}
    _initializeMapLevel(id){if(this._collisionMap[id])return;this._collisionMap[id]=Array(6).fill(0);this._arrowCollisionMap[id]=Array(6).fill(15);}
  }
  let refusal;
  const c=loadPmjsRuntime({Game_Map:Map,PMJS:{plugins:{},omori:{modSourceIdentity:()=>mods,sourceIdentity(){throw Error('unrelated plugin');}},
    optimizations:{register(){},isEnabled:()=>true,refuse(_id,_reason,detail){refusal=detail;}},phases:{on(_p,_id,fn){fn();}}}},['js/pmjs-core/methods.js']);
  c.PMJS.methods.matchesSource=fn=>qualified || fn!==Map.prototype._setupCollisionArrow;
  runModule(c,'patches/omori/tiled-collision.js');return {c,map:new Map(),mods,tile,refusal};
}
function layer(collision,data,extra={}){return {data,properties:{collision,...extra}};}
test('collision construction preserves quadrant offsets, levels, tile properties and arrow XOR overlap',()=>{
  const {map,tile}=fixture();map.tiledData.layers=[
    layer('full',[1,0,0,0,0,0]),layer('tile-base',[0,2,1,0,3,0]),
    layer('arrow',[0,1,1,0,0,0],{arrowImpassable:'left'}),
    layer('up-right',[0,0,1,0,0,0]),layer('down-left',[1,0,0,0,0,0]),layer('down-right',[0,1,0,0,0,0]),
    layer('up-left',[0,0,0,1,0,0],{level:'2'}),layer('unknown',[1,1,1,1,1,1])];
  map._setupCollision();assert.deepEqual(map._collisionMap[0],[1,1,1,1,0,1]);assert.deepEqual(map._collisionMap[2],[0,0,0,1,0,0]);
  assert.deepEqual(map._arrowCollisionMap[0],[15,15,12,15,10,15]);assert.equal(map.lookups,3);assert.equal(map.fallbacks,0);
  map._collisionMap={};map._arrowCollisionMap={};delete tile[2].collision;map._setupCollision();assert.deepEqual(map._collisionMap[0],[1,0,1,1,0,1]);assert.equal(map.lookups,6);
});
test('authored edge writes remain unclipped and duplicate arrow layers cancel',()=>{
  const {map}=fixture();const arrow=layer('arrow',[1,0,0,0,0,0],{arrowImpassable:'left&left&up'});
  map.tiledData.layers=[layer('up-right',[0,0,0,0,0,1]),arrow,arrow];map._setupCollision();
  assert.equal(map._collisionMap[0].length,7);assert.equal(map._collisionMap[0][6],1);assert.deepEqual(map._arrowCollisionMap[0],[15,15,15,15,15,15]);
});
test('half-tile maps, replaced helpers, unknown geometry and source invalidation delegate to authored setup',()=>{
  for(const edit of [f=>{f.map.half=true;},f=>{f.map._getTileProperties=()=>({});},f=>{f.map.width=()=>4;},f=>{f.mods.valid=false;},f=>{f.map.tiledData.layers=[layer('full',{})];}]){
    const f=fixture();edit(f);f.map._setupCollision();assert.equal(f.map.fallbacks,1);
  }
  const f=fixture(false);
  assert.equal(f.refusal.method,'Game_Map._setupCollisionArrow');
  f.map._setupCollision();assert.equal(f.map.fallbacks,1);
});


test('collision reconstruction invalidates search terrain qualification on optimized and fallback paths',()=>{
 const f=fixture();const seen=[];f.c.PMJS.omoriSearchQualification={invalidateMap(map){seen.push(map);}};
 f.map._setupCollision();f.map.half=true;f.map._setupCollision();
 assert.equal(seen.length,2);assert.equal(seen[0],f.map);assert.equal(seen[1],f.map);
});
