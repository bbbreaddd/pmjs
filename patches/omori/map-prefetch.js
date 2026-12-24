'use strict';
(function(){
  var id='omori.map-prefetch';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'load destination images on transfer'});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var identity;
    try{identity=PMJS.omori.sourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'map sources unavailable');return;}
    if(!identity.reviewed && !identity.dependencies?.prefetch){
      PMJS.optimizations.refuse(id,'unreviewed map image sources',{digest:identity.digest});return;
    }
    var unavailable = !NativeHost.assets ? 'NativeHost.assets' :
      !NativeHost.assets.mapPreparationEnabled ? 'map preparation disabled' :
      typeof NativeHost.images.loadAsync !== 'function' ? 'images.loadAsync' :
      typeof NativeHost.images.loadEncryptedAsync !== 'function' ? 'images.loadEncryptedAsync' : null;
    if (unavailable) {
      PMJS.optimizations.refuse(id, 'prepared map image loading unavailable', unavailable);
      return;
    }
    var budget=16*1024*1024,generation=0,current,held=[],bytes=0;
    var stats={requested:0,loaded:0,released:0,failed:0,bytes:0,maps:[],readyImages:[]};
    PMJS.omoriMapPrefetch={diagnostics:function(){return Object.assign({},stats,{maps:stats.maps.slice(),readyImages:stats.readyImages.slice()});}};
    var images=NativeHost.images,loadPlain=images.loadAsync,loadEncrypted=images.loadEncryptedAsync;
    var releaseHandle=images.release,extension=globalThis.Decrypter?.extToEncryptExt;
    function release(image){releaseHandle.call(images,image.handle);stats.released++;}
    function eligible(){
      return !(identity.mods && !identity.mods.valid) && !(PMJS.tasks && PMJS.tasks.stopped) &&
        NativeHost.images===images && images.loadAsync===loadPlain && images.loadEncryptedAsync===loadEncrypted &&
        images.release===releaseHandle && globalThis.Decrypter?.extToEncryptExt===extension;
    }
    function clear(){generation++;held.forEach(release);held=[];bytes=stats.bytes=0;stats.readyImages=[];stats.maps=[];current=undefined;}
    function relevant(token,owner){return token===generation && current===owner && owner===globalThis.$dataMap &&
      eligible();}
    if(PMJS.tasks && PMJS.tasks.onStop)PMJS.tasks.onStop(clear);
    function neighbors(){
      var ids=new Set();
      ($dataMap.events || []).forEach(function(event){
        (event && event.pages || []).forEach(function(page){
          var list=page.list || [],teleport=list.some(function(command){return command.code===117 && command.parameters[0]===31;});
          list.forEach(function(command){
            if(command.code===201 && command.parameters[0]===0)ids.add(command.parameters[1]);
            if(!teleport || command.code!==355 && command.code!==655)return;
            String(command.parameters[0]).split('\n').forEach(function(line){
              var match=line.match(/^\s*\$gameVariables\.setValue\(\s*9\s*,\s*(\d+)\s*\)\s*;?\s*$/);
              if(match)ids.add(Number(match[1]));
            });
          });
        });
      });
      return Array.from(ids).filter(function(mapId){return Number.isInteger(mapId) && mapId>0 && mapId!==$gameMap.mapId();}).slice(0,2);
    }
    function prepare(){
      if(!eligible()){clear();return;}
      if(current===$dataMap)return;
      clear();current=$dataMap;
      var token=generation,owner=current,queue=[],seen=new Set();stats.maps=neighbors();
      stats.maps.forEach(function(mapId){
        var entry=NativeHost.assets.preparedMapIndex && NativeHost.assets.preparedMapIndex[mapId];
        if(!entry || entry.renderer!=='tiled' || !entry.identity || !Array.isArray(entry.sources))return;
        entry.sources.forEach(function(source){
          if(typeof source!=='string' || !/^img\/tilesets\/[^/]+\.png$/i.test(source))return;
          var key=entry.identity+'\0'+source;
          if(!seen.has(key)){seen.add(key);queue.push({source:source,identity:entry.identity});}
        });
      });
      function next(){
        if(!relevant(token,owner)){if(token===generation)clear();return;}
        if(!queue.length || held.length>=4)return;
        var entry=queue.shift(),source=entry.source,load;
        try{
          var retain=PMJS.images.shouldRetainPixels(source);
          if(NativeHost.fs.exists(source))load=NativeHost.images.loadAsync(source,retain,entry.identity);
          else if(globalThis.Decrypter && Decrypter.hasEncryptedImages && globalThis.$dataSystem && $dataSystem.encryptionKey)
            load=NativeHost.images.loadEncryptedAsync(Decrypter.extToEncryptExt(source),$dataSystem.encryptionKey,retain,entry.identity);
          else {next();return;}
          stats.requested++;
        }catch(error){stats.failed++;next();return;}
        function complete(image){
          if(!relevant(token,owner)){if(token===generation)clear();if(image)release(image);return;}
          if(!image){stats.failed++;next();return;}
          var size=image.width*image.height*4;
          if(!Number.isSafeInteger(size) || size<0 || bytes+size>budget){release(image);next();return;}
          held.push(image);stats.readyImages.push({source:source,identity:entry.identity,handle:image.handle});bytes+=size;stats.bytes=bytes;stats.loaded++;next();
        }
        Promise.resolve(load).then(complete,function(){complete(null);});
      }
      if(PMJS.tasks && PMJS.tasks.enqueue)PMJS.tasks.enqueue(next);else next();
    }
    var start=Scene_Map.prototype.start;
    Scene_Map.prototype.start=function(){var value=start.apply(this,arguments);prepare();return value;};
  });
})();
