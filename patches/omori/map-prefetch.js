'use strict';
(function(){
  var id='omori.map-prefetch';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'load destination images on transfer'});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var identity;
    try{identity=PMJS.omori.sourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'map sources unavailable');return;}
    if(identity.digest!=='48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a' ||
        !NativeHost.assets || !NativeHost.assets.mapPreparationEnabled ||
        typeof NativeHost.images.loadAsync!=='function' || typeof NativeHost.images.loadEncryptedAsync!=='function'){
      PMJS.optimizations.refuse(id,'prepared map image loading unavailable');return;
    }
    var budget=16*1024*1024,generation=0,current,held=[],bytes=0;
    var stats={requested:0,loaded:0,released:0,failed:0,bytes:0,maps:[],readyImages:[]};
    PMJS.omoriMapPrefetch={diagnostics:function(){return Object.assign({},stats,{maps:stats.maps.slice(),readyImages:stats.readyImages.slice()});}};
    function release(image){NativeHost.images.release(image.handle);stats.released++;}
    function clear(){generation++;held.forEach(release);held=[];bytes=stats.bytes=0;}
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
      if(current===$dataMap)return;
      clear();current=$dataMap;stats.readyImages=[];
      if(identity.mods && !identity.mods.valid)return;
      var token=generation,queue=[],seen=new Set();stats.maps=neighbors();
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
        if(token!==generation || identity.mods && !identity.mods.valid || PMJS.tasks && PMJS.tasks.stopped || !queue.length || held.length>=4)return;
        var entry=queue.shift(),source=entry.source,load;
        try{
          var retain=PMJS.images.shouldRetainPixels(source);
          if(NativeHost.fs.exists(source))load=NativeHost.images.loadAsync(source,retain,entry.identity);
          else if(globalThis.Decrypter && Decrypter.hasEncryptedImages && globalThis.$dataSystem && $dataSystem.encryptionKey)
            load=NativeHost.images.loadEncryptedAsync(Decrypter.extToEncryptExt(source),$dataSystem.encryptionKey,retain,entry.identity);
          else {next();return;}
          stats.requested++;
        }catch(error){stats.failed++;next();return;}
        Promise.resolve(load).then(function(image){
          if(!image){stats.failed++;next();return;}
          if(token!==generation || PMJS.tasks && PMJS.tasks.stopped){release(image);return;}
          var size=image.width*image.height*4;
          if(!Number.isSafeInteger(size) || size<0 || bytes+size>budget){release(image);return;}
          held.push(image);stats.readyImages.push({source:source,identity:entry.identity,handle:image.handle});bytes+=size;stats.bytes=bytes;stats.loaded++;next();
        },function(){stats.failed++;next();});
      }
      if(PMJS.tasks && PMJS.tasks.enqueue)PMJS.tasks.enqueue(next);else next();
    }
    var start=Scene_Map.prototype.start;
    Scene_Map.prototype.start=function(){var value=start.apply(this,arguments);prepare();return value;};
  });
})();
