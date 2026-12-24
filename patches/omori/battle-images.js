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
      ['faceset_states','player_box','bar_gradients','statelist','target_selected',
        'ACS_Bubble','battle_speech_tail'].forEach(function(name){add('loadSystem',name);});
      add('loadPicture','battle_lowhealth');
      add('loadBattleback1',$gameMap.battleback1Name());
      add('loadBattleback2',$gameMap.battleback2Name());
      var enemyMethod=$gameSystem.isSideView()?'loadSvEnemy':'loadEnemy';
      var enemies=$gameTroop.members();
      enemies.forEach(function(enemy){
        add(enemyMethod,enemy.battlerName(),enemy.battlerHue());
      });
      enemies.forEach(function(enemy){
        // Asking svBattlerName() here would advance the game's random stream.
        var choices=enemy.enemy().sideviewBattler;
        if(choices && choices.length===1)add('loadSvActor',choices[0]);
      });
      return queue;
    }

    var update=Scene_Map.prototype.update, terminate=Scene_Map.prototype.terminate;
    var start=Scene_Battle.prototype.start, reservation=Symbol(id), battle, queue, sheets;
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
    Scene_Map.prototype.terminate=function(){
      try{return terminate.apply(this,arguments);}
      finally{if(battle && cancelled())release();}
    };
    Scene_Battle.prototype.start=function(){
      try{return start.apply(this,arguments);}
      finally{release();}
    };
  });
})();
