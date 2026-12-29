'use strict';
(function(){
  var id='omori.battle-images';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'load images during battle creation'});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var identity;
    try{identity=PMJS.omori.sourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'battle sources unavailable');return;}
    if(!identity.reviewed && !identity.dependencies?.battle){PMJS.optimizations.refuse(id,'unrecognized battle sources', { pluginGraph: identity.digest });return;}

    var manager=ImageManager, releaseReservation=manager.releaseReservation;
    var loaders=['loadSystem','loadPicture','loadBattleback1','loadBattleback2','loadSvEnemy','loadEnemy',
      'loadSvActor','loadBitmap','loadNormalBitmap'].map(function(key){return [key,manager[key]];});
    function eligible(){
      return !(identity.mods && !identity.mods.valid) && ImageManager===manager &&
        manager.releaseReservation===releaseReservation &&
        loaders.every(function(entry){return manager[entry[0]]===entry[1];});
    }
    function requests(){
      var queue=[],seen=new Set();
      function add(method,name,hue){
        if(!name)return;
        var key=JSON.stringify([method,name,hue]);
        if(seen.has(key))return;
        seen.add(key);
        queue.push(function(){
          var bitmap=ImageManager[method](name,hue);
          // Keep completed decodes through the first sprite update even when
          // the map already fills the cache. Preserve guest reservations.
          var items=ImageManager._imageCache._items;
          for(var key in items){
            var item=items[key];
            if(item.bitmap===bitmap && item.reservationId==null)item.reservationId=reservation;
          }
          if(method==='loadSvActor')sheets.push(bitmap);
        });
      }
      battleImages(add,$gameTroop.members());
      return queue;
    }
    function commonImages(add){
      ['faceset_states','player_box','bar_gradients','statelist','target_selected',
        'ACS_Bubble','battle_speech_tail'].forEach(function(name){add('loadSystem',name);});
      add('loadPicture','battle_lowhealth');
    }
    function battleImages(add,enemies){
      commonImages(add);
      add('loadBattleback1',$gameMap.battleback1Name());
      add('loadBattleback2',$gameMap.battleback2Name());
      var enemyMethod=$gameSystem.isSideView()?'loadSvEnemy':'loadEnemy';
      enemies.forEach(function(enemy){
        add(enemyMethod,enemy.battlerName(),enemy.battlerHue());
      });
      enemies.forEach(function(enemy){
        // Asking svBattlerName() here would advance the game's random stream.
        var choices=enemy.enemy().sideviewBattler;
        if(choices && choices.length===1)add('loadSvActor',choices[0]);
      });
    }

    var update=Scene_Map.prototype.update, terminate=Scene_Map.prototype.terminate;
    var start=Scene_Battle.prototype.start, reservation=Symbol(id), battle, queue, sheets, transition;
    function release(){
      if(!battle)return;
      releaseReservation.call(manager,reservation);
      battle=queue=sheets=null;
    }
    function cancelled(){
      return SceneManager._nextScene!==battle || !eligible();
    }
    Scene_Map.prototype.update=function(){
      var result=update.apply(this,arguments);
      if(transition)warmAtlas(this);
      if(battle && cancelled())release();
      if(this._encounterEffectDuration>0 && SceneManager.isNextScene(Scene_Battle) &&
          eligible()){
        if(!battle){
          battle=SceneManager._nextScene;
          queue=requests();
          sheets=[];
        }
        // Bound concurrent sheet reads without waiting for the slowest one.
        for(var i=0;i<3 && queue.length;i++){
          if(sheets.length===2){
            var ready=sheets.findIndex(function(bitmap){return bitmap.isReady();});
            if(ready<0)break;
            sheets.splice(ready,1);
          }
          queue.shift()();
        }
      }
      return result;
    };
    var uiImages=['enemy_box','enemy_box_gradients','hp_icon'].map(name=>['loadSystem',name]);
    commonImages((method,name)=>uiImages.push([method,name]));
    var battleMembers=globalThis.Game_Party?.prototype.battleMembers;
    var portrait=globalThis.Game_Actor?.prototype.battleStatusFaceName;
    var cacheGet=globalThis.ImageCache?.prototype.get;
    // Keep existing portraits recent without loading missing ones or changing
    // reservations. Only the battle itself should call custom face selectors.
    function touchPortraits(){
      var cache=manager._imageCache;
      if(!battleMembers || !portrait || !cacheGet || $gameParty.battleMembers!==battleMembers || cache?.get!==cacheGet)return;
      for(var actor of $gameParty.battleMembers()){
        if(actor.battleStatusFaceName!==portrait)continue;
        var name=actor.battleStatusFaceName();
        if(name)cache.get('img/faces/'+encodeURIComponent(name)+'.png:0');
      }
    }
    // The atlas gates the scene change itself. Once the transition picture
    // is ready, spread the shared UI requests across its movement.
    function warmAtlas(scene){
      var pending=transition;
      if(scene!==pending.scene || SceneManager._nextScene || !eligible() ||
          pending.sprite.bitmap!==pending.bitmap || pending.sprite._pictureName!==pending.name){
        transition=null;
        return;
      }
      if(!pending.bitmap.isReady())return;
      if(pending.index<0){
        touchPortraits();
        // The target cursor reads the sheet size synchronously on creation.
        manager.loadSystem('ACSArrows');
        manager.loadSystem('cursor_menu');
        manager.loadBitmap('img/atlases/','battleATLAS',0,false);
        pending.index=0;
        return;
      }
      var image=uiImages[pending.index++];
      manager[image[0]](image[1]);
      if(pending.index===uiImages.length)transition=null;
    }
    if(identity.reviewed && globalThis.Sprite_Picture){
      var loadPicture=Sprite_Picture.prototype.loadBitmap;
      Sprite_Picture.prototype.loadBitmap=function(){
        var result=loadPicture.apply(this,arguments);
        var scene=SceneManager._scene;
        if(this._pictureId===69 && this.bitmap && scene instanceof Scene_Map && BattleManager._showEncounterEffect===false &&
            /^(?:bt_|battle_transition_curtain$)/.test(this._pictureName) && eligible()){
          transition={scene:scene,sprite:this,bitmap:this.bitmap,name:this._pictureName,index:-1};
        }
        return result;
      };
    }
    // Scripted encounters skip the map timer. Dispatch a single native batch
    // before window construction so ordinary sprite loads can share the work.
    var folders={loadSystem:'system',loadPicture:'pictures',loadBattleback1:'battlebacks1',
      loadBattleback2:'battlebacks2',loadEnemy:'enemies',loadSvEnemy:'sv_enemies',loadSvActor:'sv_actors'};
    function warmBattleImages(){
      if(!identity.reviewed || !eligible() || !globalThis.NativeHost?.images?.flushLoads)return;
      var members=$gameTroop.members();
      if(members.length!==1 || members[0].enemy().sideviewBattler?.length!==1)return;
      var images=NativeHost.images,queued=false;
      function warm(method,name,hue){
        if(!name || !/^[^/\\]+$/.test(name))return;
        var folder='img/'+folders[method]+'/';
        if(manager._imageCache._items[folder+encodeURIComponent(name)+'.png:'+(hue||0)])return;
        var source=folder+name+'.png';
        var load;
        try{
          var retain=PMJS.images.shouldRetainPixels(source);
          if(NativeHost.fs.exists(source))load=images.loadAsync(source,retain,'',true);
          else if(globalThis.Decrypter?.hasEncryptedImages && globalThis.$dataSystem?.encryptionKey)
            load=images.loadEncryptedAsync(Decrypter.extToEncryptExt(source),$dataSystem.encryptionKey,retain,'',true);
          else return;
        }catch(_){return;}
        queued=true;
        // Drop only our reference. The normal loader owns retries and errors.
        load.then(function(image){if(image)images.release(image.handle);},function(){});
      }
      try{battleImages(warm,members);}
      finally{if(queued)images.flushLoads();}
    }
    Scene_Map.prototype.terminate=function(){
      transition=null;
      if(!battle && SceneManager.isNextScene(Scene_Battle))warmBattleImages();
      try{return terminate.apply(this,arguments);}
      finally{if(battle && cancelled())release();}
    };
    Scene_Battle.prototype.start=function(){
      try{return start.apply(this,arguments);}
      finally{release();}
    };
  });
})();
