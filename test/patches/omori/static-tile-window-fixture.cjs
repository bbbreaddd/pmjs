'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'../../..');
function fixture(qualified=true,finalizer,nativeRender,staticSource){
  const refusals=[],sources=new Map(),views=new Map();let nextHandle=10;
  const render={
    createTileSource(points,handles,columns,rows,tw,th){const id=nativeRender?nativeRender.createTileSource(points,handles,columns,rows,tw,th):nextHandle++;sources.set(id,{points:Array.from(points),columns,rows,tw,th,owners:1});return id;},
    retainTileLayer(id){if(nativeRender && !nativeRender.retainTileLayer(id))return false;const source=sources.get(id);if(!source)return false;source.owners++;return true;},
    releaseTileLayer(id){if(nativeRender)nativeRender.releaseTileLayer(id);if(views.delete(id))return true;const source=sources.get(id);if(!source)return false;if(!--source.owners)sources.delete(id);return true;},
    createTileWindow(id,x,y,columns,rows,ox,oy){const source=sources.get(id);if(!source)return 0;const selected=[];
      for(let i=0;i<source.points.length;i+=9){const p=source.points.slice(i,i+9),cx=p[2]/source.tw,cy=p[3]/source.th;
        if(cx>=x&&cx<x+columns&&cy>=y&&cy<y+rows){p[2]-=ox;p[3]-=oy;selected.push(...p);}}
      if(!selected.length)return 0;const handle=nativeRender?nativeRender.createTileWindow(id,x,y,columns,rows,ox,oy):nextHandle++;views.set(handle,selected);return handle;}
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
    _isPriorityTile:()=>false,_updateAnimFrames(){if(this._animFrame[2]>3)this._animFrame[2]=2;this._animDuration[2]=1;}};
  const revision=(rect,points)=>rect.pointsBuf===points?rect._pmjsNativeGeneration:-1;
  if(qualified)revision.supports=rect=>layers.some(l=>l.children[0]===rect)&&!rect.unsupported;
  context.PMJS.pixi4.tilePointRevision=revision;
  vm.runInContext(staticSource || fs.readFileSync(path.join(root,'patches/omori/static-tile-windows.js'),'utf8'),context);
  return {api:context.PMJS.yedRetainedTiles,map,layers,context,refusals,sources,views};
}

module.exports={fixture};
