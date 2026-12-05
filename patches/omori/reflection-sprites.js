'use strict';
(function() {
  var id='omori.reflection-sprites', normal, guest;
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'ordinary reflection sprite construction'});
  PMJS.plugins.onLoading('YED_Tiled',id,function(){normal=Spriteset_Map.prototype.createCharacters;});
  PMJS.plugins.onLoaded('YED_Tiled',id,function(){guest=Spriteset_Map.prototype.createCharacters;});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var identity;
    try{identity=PMJS.omori.sourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'reflection writer sources unavailable');return;}
    if(identity.digest!=='48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a' ||
        !normal || !PMJS.methods.matchesSource(guest,'360be50d29482d1126b15bdb08c213765d7caac3dd5572993234b045bb59a841') ||
        !PMJS.plugins.yedReflectionSprites) {
      PMJS.optimizations.refuse(id,'unrecognized reflection construction');return;
    }
    var p=Spriteset_Map.prototype, create=p.createCharacters, update=p.update, ctor, states=new WeakMap();
    var stats={captured:false,deferred:0,restored:0};
    PMJS.omoriReflectionSprites={diagnostics:function(){return Object.assign({},stats);}};
    function characters(){
      var list=$gameMap.events().concat($gameMap.vehicles());
      $gamePlayer.followers().reverseEach(function(character){list.push(character);});
      list.push($gamePlayer);return list;
    }
    var wrapped=p.createCharacters=function(){
      var counter=Object.getOwnPropertyDescriptor(Sprite,'_counter');
      if(!ctor || p.createCharacters!==wrapped || this.createCharacters!==wrapped ||
          identity.mods && !identity.mods.valid || !Array.isArray($gameMap._reflection) || $gameMap._reflection.length ||
          !counter || !counter.writable || !Number.isSafeInteger(counter.value)) {
        var value=create.apply(this,arguments);
        if(!ctor){
          var sprite=this._characterSprites.find(function(candidate){
            return PMJS.methods.matchesSource(candidate.updateReflect,'ecf3960b4fb2252991db3e8e1594db1df648062a46daeaee1c1317131f892fd9');
          });
          if(sprite){ctor=sprite.constructor;stats.captured=true;}
        }
        return value;
      }
      normal.call(this);
      var list=characters();
      states.set(this,{map:$gameMap,mapId:$gameMap.mapId(),characters:list,firstId:Sprite._counter});
      Sprite._counter+=list.length;stats.deferred+=list.length;
    };
    p.update=function(){
      var state=states.get(this);
      if(state && (state.map!==$gameMap || state.mapId!==$gameMap.mapId() ||
          identity.mods && !identity.mods.valid || !Array.isArray($gameMap._reflection) || $gameMap._reflection.length)) {
        states.delete(this);
        var counter=Sprite._counter;
        state.characters.forEach(function(character,index){
          var sprite=new ctor(character);sprite.spriteId=state.firstId+index;
          this._characterSprites.push(sprite);this._tilemap.addChild(sprite);
        },this);
        if(Sprite._counter===counter+state.characters.length)Sprite._counter=counter;
        PMJS.plugins.yedReflectionSprites.register(this);stats.restored+=state.characters.length;
      }
      return update.apply(this,arguments);
    };
  });
})();
