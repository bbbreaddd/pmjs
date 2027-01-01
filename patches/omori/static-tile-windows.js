'use strict';

(function() {
  var id='omori.static-tile-windows';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'ordinary tile-window painting and validation'});
  PMJS.phases.on('afterGuestPlugins',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var api=PMJS.yedRetainedTiles,render=NativeHost.render,revision=PMJS.pixi4 && PMJS.pixi4.tilePointRevision;
    var missing;
    if (!api) missing = 'yedRetainedTiles';
    else if (!revision) missing = 'pixi4.tilePointRevision';
    else if (!revision.supports) missing = 'tilePointRevision.supports';
    else if (!render.createTileSource) missing = 'render.createTileSource';
    else if (!render.createTileWindow) missing = 'render.createTileWindow';
    else if (!render.retainTileLayer) missing = 'render.retainTileLayer';
    else if (typeof FinalizationRegistry!=='function') missing = 'FinalizationRegistry';
    if (missing) {
      PMJS.optimizations.refuse(id,'static tile source services unavailable', { missing: missing });return;
    }
    var crypto=__pmjsBuiltinRequire('node:crypto'),Buffer=__pmjsBuiltinRequire('node:buffer').Buffer;
    var plans=new WeakMap(),windows=new WeakMap(),cache=new Map(),cacheBytes=0,cacheLimit=8*1024*1024;
    var reviewedAnimation='77cb7812f66610870bc0f6b774091f760ea9bed6b4cad7bf2988778d491306c7';
    var stats={attachments:0,sources:0,cacheHits:0,views:0,viewReuses:0,nativeViews:0,nonuniformLayers:0,staticLayers:0,materializations:0,revocations:0};
    var sourceFinalizer=new FinalizationRegistry(releaseSource);
    function releaseSource(token){
      var source=token.source;
      if(!source)return;
      token.source=null;
      if(source.handle)render.releaseTileLayer(source.handle);
      if(--source.users===0 && cache.get(source.key)===source){
        cache.delete(source.key);cacheBytes-=source.bytes;render.releaseTileLayer(source.handle);
      }
    }
    function handles(rect){
      if(!rect.textures.length)return null;
      var result=[];
      for(var texture of rect.textures){
        var image=texture && texture.baseTexture && nativeTextureSource(texture.baseTexture.source);
        if(!image || !image.handle)return null;
        result.push(image.handle);
      }
      return result;
    }
    function usedBindings(source, bindings){
      var slots=new Set();
      for(var i=8;i<source.points.length;i+=9)slots.add(source.points[i]);
      for(var cell of source.animated)slots.add(cell.texture);
      return Array.from(slots,function(slot){return {slot:slot,handle:bindings[slot]};});
    }
    function compile(map,meta,bindings,size,previous){
      var width=map._mapWidth,height=map._mapHeight,tw=map._tileWidth,th=map._tileHeight;
      if(!Number.isInteger(tw) || !Number.isInteger(th) || meta.data.length!==width*height)return null;
      var uniform=true,gid=meta.data[0] || 0;
      for(var index=1;index<meta.data.length;index++)if((meta.data[index] || 0)!==gid){uniform=false;break;}
      var wrapX=map.horizontalWrap,wrapY=map.verticalWrap;
      var columns=uniform?size[0]:width+(wrapX?size[0]-1:0);
      var rows=uniform?size[1]:height+(wrapY?size[1]-1:0);
      if(columns*rows>1048576)return null;
      var animated=[],points=[],offsets=new Uint32Array(rows*(columns+1)),materials=new Map();
      for(var y=0;y<rows;y++){
        var rowOffset=(wrapY?y%height:y)*width;
        for(var x=0;x<columns;x++){
          offsets[y*(columns+1)+x]=points.length/9;
          var tileId=uniform?gid:meta.data[rowOffset+(wrapX?x%width:x)] || 0;
          if(!tileId)continue;
          if(!Number.isInteger(tileId) || tileId<0 || tileId>=0x10000000)return null;
          var material=materials.get(tileId);
          if(!material){
            var texture=map._getTextureId(tileId),set=map.tiledData.tilesets[texture];
            var local=set?tileId-set.firstgid:0,tile=set && set.tiles && set.tiles[local];
            if(!set || set.tilewidth!==tw || set.tileheight!==th || texture<0 || texture>=bindings.length)return null;
            if(tile && tile.animation && tile.animation.length){
              animated.push({x:x,y:y,texture:texture,local:local,columns:set.columns});continue;
            }
            material=[local%set.columns*tw,Math.floor(local/set.columns)*th,texture];materials.set(tileId,material);
          }
          points.push(material[0],material[1],x*tw,y*th,tw,th,0,0,material[2]);
        }
        offsets[y*(columns+1)+columns]=points.length/9;
      }
      var bytes=points.length/9*760+offsets.byteLength+animated.length*32;
      if(bytes>cacheLimit)return null;
      if(!points.length)return {handle:0,users:0,points:new Float32Array(),offsets:offsets,columns:columns,rows:rows,uniform:uniform,empty:true,animated:animated};
      var typed=new Float32Array(points);
      var key=crypto.createHash('sha256').update(JSON.stringify([uniform,columns,rows,tw,th,bindings,animated])).update(Buffer.from(typed.buffer)).digest('hex');
      var source=cache.get(key);
      if(source){cache.delete(key);cache.set(key,source);stats.cacheHits++;return source;}
      if(previous && previous.key===key){stats.cacheHits++;return previous;}
      while(cache.size && cacheBytes+bytes>cacheLimit){
        var oldest=cache.keys().next().value,removed=cache.get(oldest);cache.delete(oldest);cacheBytes-=removed.bytes;
        render.releaseTileLayer(removed.handle);
      }
      var handle=render.createTileSource(typed,bindings,columns,rows,tw,th);
      if(!handle)return null;
      source={handle:handle,key:key,users:0,points:typed,offsets:offsets,columns:columns,rows:rows,uniform:uniform,bytes:bytes,empty:false,animated:animated};
      cache.set(key,source);cacheBytes+=bytes;stats.sources++;return source;
    }
    function materialize(entry,map){
      var source=entry.source,points=entry.points;
      points.length=0;
      if(!source.empty){
        var left=Math.max(0,Math.min(source.columns,entry.sx)),right=Math.max(0,Math.min(source.columns,entry.sx+entry.columns));
        var top=Math.max(0,Math.min(source.rows,entry.sy)),bottom=Math.max(0,Math.min(source.rows,entry.sy+entry.rows));
        for(var y=top;y<bottom;y++){
          var base=y*(source.columns+1);
          for(var tile=source.offsets[base+left];tile<source.offsets[base+right];tile++){
            var at=tile*9,p=source.points;
            points.push(p[at],p[at+1],p[at+2]-entry.ox,p[at+3]-entry.oy,p[at+4],p[at+5],0,0,p[at+8]);
          }
        }
      }
      if(entry.animatedLayer){
        var quads=[];
        for(var at=0;at<points.length;at+=9)quads.push(points.slice(at,at+9));
        var animated=entry.animatedLayer.pointsBuf;
        for(var at=0;at<animated.length;at+=9)quads.push(animated.slice(at,at+9));
        quads.sort(function(a,b){return a[3]-b[3] || a[2]-b[2];});
        points.length=0;for(var quad of quads)points.push.apply(points,quad);
      }
      stats.materializations++;
    }
    function detach(map,plan,replacing){
      for(var entry of plan.entries){
        materialize(entry,map);windows.delete(entry.rect);
        pmjsReleaseNativeGeometry(entry.rect,'tile');
        if(entry.animatedLayer)pmjsReleaseNativeGeometry(entry.animatedLayer,'tile');
        sourceFinalizer.unregister(entry.token);
        if (!replacing) releaseSource(entry.token);
      }
      plan.entries=[];plan.selected=new Set();plan.revoked=true;stats.revocations++;
    }
    function attach(map,size,previous){
      var previousSources=previous && new Map(previous.map(function(entry){return [entry.layer,entry.source];}));
      var plan={data:map.tiledData,layers:map._layers,sourceLayers:map.tiledData.layers,sets:map.tiledData.tilesets,setRefs:map.tiledData.tilesets.slice(),
        width:map._mapWidth,height:map._mapHeight,tw:map._tileWidth,th:map._tileHeight,vw:map._width,vh:map._height,
        wrapX:map.horizontalWrap,wrapY:map.verticalWrap,
        selected:new Set(),entries:[],writers:[],pending:false,
        animation:PMJS.methods.matchesSource(map._getAnimTileId,reviewedAnimation)?map._getAnimTileId:null};
      plans.set(map,plan);stats.attachments++;
      for(var layer of map._layers){
        if(!PMJS.methods.matchesSource(layer.clear,'f48e7ac944b486108578f079eae8a59d66d186a4f1bd87bfe781e62b77f18e29') ||
            !layer.children.every(function(rect){return revision.supports(rect);}))return plan;
        plan.writers.push({layer:layer,clear:layer.clear,children:layer.children.map(function(rect){return {rect:rect,clear:rect.clear,addRect:rect.addRect};})});
      }
      for(var layer of map._layers){
        var meta=map.tiledData.layers[layer.layerId],rect=layer.children[0];
        if(!meta || meta.type!=='tilelayer' || !meta.visible || layer.children.length!==1 || map._isPriorityTile(layer.layerId))continue;
        var bindings=handles(rect);
        if(!bindings){plan.pending=true;continue;}
        var source=compile(map,meta,bindings,size,previousSources?.get(layer));
        if(!source)continue;
        if(source.handle && !render.retainTileLayer(source.handle))continue;
        source.users++;
        var token={source:source};sourceFinalizer.register(rect,token,token);
        var entry={layer:layer,rect:rect,points:rect.pointsBuf,meta:meta,cells:meta.data,textures:rect.textures,
          bindings:bindings,used:usedBindings(source,bindings),source:source,token:token,handle:0,
          empty:true,x:null,y:null,sx:0,sy:0,columns:0,rows:0,ox:0,oy:0};
        if(source.animated.length)entry.animatedLayer={pointsBuf:[],textures:rect.textures,parent:rect.parent,_pmjsNativeGeneration:0};
        plan.entries.push(entry);plan.selected.add(layer);windows.set(rect,entry);stats.staticLayers++;if(!source.uniform && !source.empty)stats.nonuniformLayers++;
      }
      return plan;
    }
    function current(map,plan){
      if(plan.data!==map.tiledData || plan.layers!==map._layers || plan.sourceLayers!==map.tiledData.layers ||
          plan.sets!==map.tiledData.tilesets || plan.setRefs.length!==map.tiledData.tilesets.length ||
          plan.setRefs.some(function(set,index){return set!==map.tiledData.tilesets[index];}) || plan.width!==map._mapWidth || plan.height!==map._mapHeight ||
          plan.tw!==map._tileWidth || plan.th!==map._tileHeight || plan.vw!==map._width || plan.vh!==map._height ||
          map.horizontalWrap!==plan.wrapX || map.verticalWrap!==plan.wrapY ||
          plan.pending || plan.writers.length!==map._layers.length)return false;
      for(var i=0;i<plan.writers.length;i++){
        var writer=plan.writers[i];
        if(map._layers[i]!==writer.layer || writer.clear!==writer.layer.clear || writer.children.length!==writer.layer.children.length)return false;
        for(var j=0;j<writer.children.length;j++){
          var item=writer.children[j];
          if(writer.layer.children[j]!==item.rect || item.clear!==item.rect.clear || item.addRect!==item.rect.addRect)return false;
        }
      }
      for(var entry of plan.entries){
        if(!revision.supports(entry.rect) || map.tiledData.layers[entry.layer.layerId]!==entry.meta || !entry.meta.visible ||
            entry.cells!==entry.meta.data || entry.rect.pointsBuf!==entry.points || entry.handle!==entry.rect._pmjsNativeLayer || entry.textures!==entry.rect.textures ||
            map._isPriorityTile(entry.layer.layerId))return false;
        if(entry.textures.length!==entry.bindings.length)return false;
        for(var binding of entry.used){
          var texture=entry.textures[binding.slot],base=texture && texture.baseTexture;
          var live=base && nativeTextureSource(base.source);
          if(!live || live.handle!==binding.handle)return false;
        }
      }
      return true;
    }
    api.staticLayers=function(map,x,y,size){
      var plan=plans.get(map);
      if(PMJS.pixi4.tilePointRevision!==revision){if(plan && !plan.revoked)detach(map,plan);return null;}
      if(plan && plan.revoked && plan.data===map.tiledData && plan.layers===map._layers)return null;
      size=size || [Math.ceil(map._width/map._tileWidth)+1,Math.ceil(map._height/map._tileHeight)+1];
      if(!plan || !current(map,plan)){
        var previous=plan && plan.entries.length ? plan.entries : null;
        if(previous)detach(map,plan,true);
        try {
          plan=attach(map,size,previous);
        } finally {
          // A new view can share the original source when only its viewport
          // or rectangle ownership changed. Release the replaced owners now.
          if(previous)for(var entry of previous)releaseSource(entry.token);
        }
      }
      for(var entry of plan.entries){
        var source=entry.source;
        var sx=plan.wrapX?((x%plan.width)+plan.width)%plan.width:x;
        var sy=plan.wrapY?((y%plan.height)+plan.height)%plan.height:y;
        var columns=size[0],rows=size[1],ox=sx*plan.tw,oy=sy*plan.th;
        if(source.uniform){
          sx=plan.wrapX?0:Math.max(0,Math.min(columns,-x));
          sy=plan.wrapY?0:Math.max(0,Math.min(rows,-y));
          if(!plan.wrapX)columns=Math.max(0,Math.min(size[0],plan.width-x)-sx);
          if(!plan.wrapY)rows=Math.max(0,Math.min(size[1],plan.height-y)-sy);
          ox=oy=0;
        }
        if(entry.animatedLayer)updateAnimatedView(map,plan,entry,sx,sy,columns,rows,ox,oy);
        if(entry.x!==null && entry.sx===sx && entry.sy===sy && entry.columns===columns && entry.rows===rows){stats.viewReuses++;continue;}
        var count=0,left=Math.max(0,Math.min(source.columns,sx)),right=Math.max(0,Math.min(source.columns,sx+columns));
        var top=Math.max(0,Math.min(source.rows,sy)),bottom=Math.max(0,Math.min(source.rows,sy+rows));
        if(!source.empty)for(var row=top;row<bottom;row++)count+=source.offsets[row*(source.columns+1)+right]-source.offsets[row*(source.columns+1)+left];
        var handle=count?render.createTileWindow(source.handle,sx,sy,columns,rows,ox,oy):0;
        if(!handle && count){
          detach(map,plan);return null;
        }
        pmjsAdoptNativeGeometry(entry.rect,'tile',handle);
        entry.handle=handle;entry.empty=!handle;entry.x=x;entry.y=y;entry.sx=sx;entry.sy=sy;
        entry.columns=columns;entry.rows=rows;entry.ox=ox;entry.oy=oy;stats.views++;if(handle)stats.nativeViews++;
      }
      return plan.entries.length || plan.pending?plan.selected:null;
    };

    function updateAnimatedView(map,plan,entry,x,y,columns,rows,ox,oy) {
      var previous=entry.animatedView;
      var resolver=map._getAnimTileId;
      var indexed=resolver===plan.animation;
      var sameView=previous && previous.x===x && previous.y===y &&
        previous.columns===columns && previous.rows===rows && previous.ox===ox && previous.oy===oy &&
        previous.resolver===resolver && previous.indexed===indexed;
      var visible=sameView ? previous.visible : [], types=sameView ? previous.types : [];
      if(!sameView) {
        var cells=entry.source.animated, byTexture=new Map();
        var left=0,right=cells.length;
        while(left<right) {
          var middle=(left+right)>>>1;
          if(cells[middle].y<y)left=middle+1;
          else right=middle;
        }
        for(var i=left;i<cells.length && cells[i].y<y+rows;i++) {
          var cell=cells[i];
          if(cell.x<x || cell.x>=x+columns)continue;
          var type;
          if(indexed){
            var byId=byTexture.get(cell.texture);
            if(!byId)byTexture.set(cell.texture,byId=new Map());
            type=byId.get(cell.local);
            if(type===undefined){
              type=types.length;
              types.push(cell);byId.set(cell.local,type);
            }
          }else{
            type=types.length;
            types.push(cell);
          }
          visible.push({cell:cell,type:type});
        }
      }

      var frames=new Array(types.length), changed=!sameView;
      for(var i=0;i<types.length;i++) {
        var cell=types[i], frame=resolver.call(map,cell.texture,cell.local);
        frames[i]=frame;
        if(!changed && !Object.is(frame,previous.frames[i]))changed=true;
      }
      if(!changed)return;
      var points=[];
      for(var i=0;i<visible.length;i++) {
        var item=visible[i],cell=item.cell,frame=frames[item.type];
        points.push(frame%cell.columns*plan.tw,Math.floor(frame/cell.columns)*plan.th,
          cell.x*plan.tw-ox,cell.y*plan.th-oy,plan.tw,plan.th,0,0,cell.texture);
      }
      entry.animatedLayer.pointsBuf=points;
      entry.animatedLayer._pmjsNativeGeneration++;
      entry.animatedView={x:x,y:y,columns:columns,rows:rows,ox:ox,oy:oy,visible:visible,types:types,frames:frames,resolver:resolver,indexed:indexed};
    }
    PMJS.pixi4.tileWindow=function(rect){return windows.get(rect) || null;};
    api.materializeStaticTiles=function(map){var plan=plans.get(map);if(plan)for(var entry of plan.entries)materialize(entry,map);};
    api.releaseStaticTiles=function(map){var plan=plans.get(map);if(plan)detach(map,plan);};
    api.invalidateStaticTiles=function(map){var plan=plans.get(map);if(plan && !plan.revoked)detach(map,plan);plans.delete(map);};
    api.clearStaticTileCache=function(){for(var source of cache.values())render.releaseTileLayer(source.handle);cache.clear();cacheBytes=0;};
    api.staticLayerDiagnostics=function(map){
      var plan=map && plans.get(map),active=plan && !plan.revoked?{
        layers:plan.entries.length,nonuniformViews:plan.entries.filter(function(e){return e.handle && !e.source.uniform;}).length,
        views:plan.entries.filter(function(e){return e.handle;}).length}:null;
      return Object.assign({cacheBytes:cacheBytes,active:active},stats);
    };
  });
})();
