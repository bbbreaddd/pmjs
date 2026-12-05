'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');
function fixture({priority=false,qualified=true}={}){
  let allocations=0;
  function Sprite(){this.spriteId=Sprite._counter++;allocations++;}Sprite._counter=10;
  function Tilemap(){}
  Tilemap.prototype.initialize=function(){this._createPriorityTiles();};
  function Tiled(){this.tiledData={layers:[{type:'tilelayer',properties:{priority:'1',zIndex:priority?'3':'1'}}]};this._priorityTiles=[];Tilemap.prototype.initialize.call(this);}
  Tiled.prototype=Object.create(Tilemap.prototype);
  Tiled.prototype._createPriorityTiles=function(){for(let i=0;i<4;i++)this._priorityTiles.push(new Sprite());};
  Tiled.prototype._isPriorityTile=function(){};Tiled.prototype._getPriority=function(){};Tiled.prototype._getZIndex=function(){};
  const c=loadPmjsRuntime({Sprite,Tilemap,PluginManager:{parameters:()=>({'Priority Tiles Limit':'4','Z - Player':'3'})},PMJS:{omori:{sourceIdentity:()=>({digest:qualified?'48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a':'unknown'})},
    methods:{matchesSource:()=>true},optimizations:{register(){},isEnabled:()=>true,refuse(){}},phases:{on(_phase,_id,fn){fn();}}}},[]);
  runModule(c,'patches/omori/priority-pool.js');
  return {c,Tiled,Sprite,allocations:()=>allocations};
}
test('zero-demand pools reserve ordering IDs without constructing sprites; changed demand restores the original pool',()=>{
  const f=fixture(),map=new f.Tiled();assert.equal(map._priorityTiles.length,0);assert.equal(f.allocations(),0);assert.equal(f.Sprite._counter,14);
  const character=new f.Sprite();assert.equal(character.spriteId,14);
  map.tiledData.layers[0].properties.zIndex='3';
  assert.deepEqual(map._priorityTiles.map(s=>s.spriteId),[10,11,12,13]);assert.equal(f.allocations(),5);assert.equal(f.Sprite._counter,15);
  assert.equal(f.c.PMJS.omoriPriorityPool.diagnostics().grown,1);
});
test('visible tile objects, unknown query methods, resize and explicit pool replacement preserve eager behavior',()=>{
  for(const change of [m=>m.tiledData.layers.push({type:'objectgroup',objects:[{visible:true,gid:1}]}),m=>m._isPriorityTile=function foreign(){}]){
    const f=fixture(),map=new f.Tiled();change(map);assert.equal(map._priorityTiles.length,4);assert.equal(f.allocations(),4);
  }
  const f=fixture(),map=new f.Tiled();map._createPriorityTiles();assert.equal(map._priorityTiles.length,8);assert.equal(f.Sprite._counter,18);
  const other=fixture(),replaced=new other.Tiled(),pool=[];replaced._priorityTiles=pool;assert.equal(replaced._priorityTiles,pool);
  assert.equal(other.allocations(),0);
});
test('priority maps and unreviewed source sets keep the ordinary pool',()=>{
  for(const options of [{priority:true},{qualified:false}]){const f=fixture(options),map=new f.Tiled();assert.equal(map._priorityTiles.length,4);assert.equal(f.allocations(),4);}
});
