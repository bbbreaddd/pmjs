'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'../../..');
function fixture(qualified=true,finalizer){
  const refusals=[],sources=new Map(),views=new Map();let nextHandle=10;
  const render={
    createTileSource(points,handles,columns,rows,tw,th){const id=nextHandle++;sources.set(id,{points:Array.from(points),columns,rows,tw,th,owners:1});return id;},
    retainTileLayer(id){const source=sources.get(id);if(!source)return false;source.owners++;return true;},
    releaseTileLayer(id){if(views.delete(id))return true;const source=sources.get(id);if(!source)return false;if(!--source.owners)sources.delete(id);return true;},
    createTileWindow(id,x,y,columns,rows,ox,oy){const source=sources.get(id);if(!source)return 0;const selected=[];
      for(let i=0;i<source.points.length;i+=9){const p=source.points.slice(i,i+9),cx=p[2]/source.tw,cy=p[3]/source.th;
        if(cx>=x&&cx<x+columns&&cy>=y&&cy<y+rows){p[2]-=ox;p[3]-=oy;selected.push(...p);}}
      if(!selected.length)return 0;const handle=nextHandle++;views.set(handle,selected);return handle;}
  };
  const context=vm.createContext({...finalizer && {FinalizationRegistry:finalizer},__pmjsBuiltinRequire:require,NativeHost:{render},
    nativeTextureSource:source=>source._nativeImage,
    pmjsAdoptNativeGeometry(rect,_kind,handle){if(rect._pmjsNativeLayer)render.releaseTileLayer(rect._pmjsNativeLayer);rect._pmjsNativeLayer=handle;},
    pmjsReleaseNativeGeometry(rect){if(rect._pmjsNativeLayer)render.releaseTileLayer(rect._pmjsNativeLayer);rect._pmjsNativeLayer=0;},
    PIXI:{Container:class{}},PMJS:{pixi4:{},
    optimizations:{register(){},isEnabled:()=>true,refuse:(...args)=>refusals.push(args)},
    methods:{matchesSource:fn=>!!fn.reviewed},phases:{on(_phase,_id,fn){fn();}}}});
  vm.runInContext(fs.readFileSync(path.join(root,'js/pmjs-plugins/yed/retained-tiles.js'),'utf8'),context);
  const layers=Array.from({length:4},(_,layerId)=>{
    const rect={pointsBuf:[],textures:[{baseTexture:{source:{_nativeImage:{handle:1}}}}],hasAnim:false,_pmjsNativeGeneration:0,
      addRect(texture,u,v,x,y,w,h){this.pointsBuf.push(u,v,x,y,w,h,0,0,texture);this._pmjsNativeGeneration++;}};
    const layer={layerId,children:[rect],position:{},clears:0,clear(){this.clears++;rect.pointsBuf.length=0;rect._pmjsNativeGeneration++;}};
    layer.clear.reviewed=true;return layer;
  });
  const map={tiledData:{orientation:'orthogonal',layers:layers.map((_,i)=>({type:'tilelayer',visible:true,properties:{},
      data:Array.from({length:30},(_,j)=>i===0?1:i===1?0:i===2?j%2+1:3)})),
    tilesets:[{firstgid:1,columns:4,tilewidth:16,tileheight:16,tiles:[{id:0},{id:1},{id:2,animation:[{tileid:2,duration:1},{tileid:3,duration:1}]}]}]},
    _layers:layers,_priorityTiles:[],bitmaps:[{}],_tileWidth:16,_tileHeight:16,_mapWidth:6,_mapHeight:5,_width:32,_height:16,
    origin:{x:0,y:0},_animFrame:{2:2},_animDuration:{2:1},
    _getTextureId:()=>0,_getAnimTileId(_texture,id){return id===2?this._animFrame[2]:id;},
    _isPriorityTile:()=>false,_updateAnimFrames(){this._animFrame[2]=this._animFrame[2]===2?3:2;this._animDuration[2]=1;}};
  const revision=(rect,points)=>rect.pointsBuf===points?rect._pmjsNativeGeneration:-1;
  if(qualified)revision.supports=rect=>layers.some(l=>l.children[0]===rect)&&!rect.unsupported;
  context.PMJS.pixi4.tilePointRevision=revision;
  vm.runInContext(fs.readFileSync(path.join(root,'patches/omori/static-tile-windows.js'),'utf8'),context);
  return {api:context.PMJS.yedRetainedTiles,map,layers,context,refusals,sources,views};
}

function points(f){return f.layers.map(l=>Array.from(l.children[0].pointsBuf));}
function compare(a,b,x,y){
  a.map.origin={x:x*16+3,y:y*16+5};b.map.origin={...a.map.origin};
  assert.equal(a.api.prepare(a.map,x,y),true);assert.equal(b.api.prepare(b.map,x,y),true);
  a.api.materializeStaticTiles(a.map);
  assert.deepEqual(points(a),points(b));
  assert.deepEqual(a.layers.map(l=>l.position),b.layers.map(l=>l.position));
  for(const layer of a.layers){const view=a.context.PMJS.pixi4.tileWindow(layer.children[0]);
    if(view)assert.deepEqual(view.handle?a.views.get(view.handle):[],Array.from(layer.children[0].pointsBuf));}
}
test('indexed windows preserve uniform, empty and nonuniform clipping without repainting',()=>{
  const a=fixture(),b=fixture(false);
  for(const x of [-4,-1,0,1,4,5,6,8])for(const y of [-3,-1,0,1,4,5,7])compare(a,b,x,y);
  assert.equal(a.api.staticLayerDiagnostics().staticLayers,3);
  assert.ok(a.api.staticLayerDiagnostics().views>0);
  assert.ok(a.api.staticLayerDiagnostics().viewReuses>0);
  assert.equal(a.layers[0].clears,0);assert.equal(a.layers[1].clears,0);assert.equal(a.layers[2].clears,0);
  assert.ok(a.layers[3].clears>0,'animated layer remains ordinary');
});
test('source, display, dimensions, bindings and resource release replace attachments',()=>{
  for(const change of [f=>{f.map.tiledData={...f.map.tiledData,layers:f.map.tiledData.layers.map(l=>({...l,data:l.data.map(g=>g===1?2:g)}))};},
    f=>{f.layers[0].children[0].textures=[{baseTexture:{source:{_nativeImage:{handle:2}}}}];},
    f=>{f.map._width=48;},f=>{f.context.pmjsReleaseNativeGeometry(f.layers[0].children[0]);}]){
    const a=fixture(),b=fixture(false);compare(a,b,1,1);change(a);change(b);compare(a,b,2,1);
    assert.ok(a.api.staticLayerDiagnostics().attachments>1);
  }
});
test('fallback materializes the last prepared arrays before ordinary callbacks run',()=>{
  const a=fixture(),b=fixture(false);compare(a,b,1,1);const observed=[[],[]];
  for(const [i,f] of [a,b].entries()){
    const layer=f.layers[3],clear=layer.clear;
    layer.clear=function(){observed[i].push(Array.from(f.layers[0].children[0].pointsBuf));return clear.call(this);};
  }
  compare(a,b,2,1);assert.deepEqual(observed[0],observed[1]);
  assert.ok(a.api.staticLayerDiagnostics().revocations>0);
});
test('cache eviction does not revoke live source ownership',()=>{
  const a=fixture(),b=fixture(false);compare(a,b,1,1);
  a.api.clearStaticTileCache();assert.equal(a.api.staticLayerDiagnostics().cacheBytes,0);
  compare(a,b,2,1);compare(a,b,3,1);
  a.api.releaseStaticTiles(a.map);a.api.invalidate(a.map);compare(a,b,1,1);
  assert.equal(a.sources.size,0);
});
test('source cache releases its ownership after the last layer owner retires',()=>{
  const registrations=new Map();let cleanup;
  class Registry{
    constructor(callback){cleanup=callback;}
    register(target,token){registrations.set(target,token);}
    unregister(token){for(const [target,value] of registrations)if(value===token)registrations.delete(target);}
  }
  const a=fixture(true,Registry);
  a.map.tiledData.layers[2].data.fill(1);
  assert.equal(a.api.prepare(a.map,1,1),true);
  assert.equal(a.sources.size,1,'identical layers share a source');
  const first=registrations.get(a.layers[0].children[0]),last=registrations.get(a.layers[2].children[0]);
  cleanup(first);
  assert.equal(a.sources.size,1,'remaining layer keeps shared geometry alive');
  assert.ok(a.api.staticLayerDiagnostics().cacheBytes>0);
  cleanup(last);
  assert.equal(a.sources.size,0,'retired source has no cache owner');
  assert.equal(a.api.staticLayerDiagnostics().cacheBytes,0);
  cleanup(last);
  assert.equal(a.sources.size,0,'repeated cleanup cannot release another owner');
});
test('wrapping and unreviewed sources remain ordinary',()=>{
  const a=fixture(),b=fixture(false);a.map.horizontalWrap=b.map.horizontalWrap=true;
  compare(a,b,-1,1);assert.equal(a.sources.size,0);assert.equal(fixture(false).refusals.length,1);
});
