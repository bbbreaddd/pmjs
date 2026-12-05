'use strict';
(function() {
  var id='omori.priority-pool';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'eager priority sprite pool'});
  PMJS.phases.on('beforeBoot',id,function() {
    if(!PMJS.optimizations.isEnabled(id))return;
    var identity;
    try{identity=PMJS.omori.sourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'priority writer sources unavailable');return;}
    if(identity.digest!=='48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a') {
      PMJS.optimizations.refuse(id,'unrecognized priority writer sources');return;
    }
    var base=Tilemap.prototype.initialize, installed=new WeakSet(), deferred=new WeakMap();
    var parameters=PluginManager.parameters('YED_Tiled');
    var stats={installed:0,deferred:0,grown:0,omittedSprites:0};
    PMJS.omoriPriorityPool={diagnostics:function(){return Object.assign({},stats);}};
    function install(map) {
      var prototype=Object.getPrototypeOf(map);
      if(installed.has(prototype))return;
      var create=prototype._createPriorityTiles;
      if(!PMJS.methods.matchesSource(create,'59f1474108f9e83becfbf65329cf0448fd555d3e60a23895ccdf5cc7fd43543e'))return;
      var priority=prototype._isPriorityTile,getPriority=prototype._getPriority,getZ=prototype._getZIndex;
      var methods={_isPriorityTile:'5e12217040f5abf6272ec5421d73c234cce1f0860371f0cdf89197df0372aa6e',
        _getPriority:'8f23b6281737b5f857dde3c2d613244d4c43f3cbb7cf5cbb90febd001d391f57',
        _getZIndex:'2fdeac7553ac8ea51ccdf937cde52e16d28ddf1fcea1f2aa6c149c999e06986d'};
      if(!Object.keys(methods).every(function(key){return PMJS.methods.matchesSource(prototype[key],methods[key]);}))return;
      function noDemand(map) {
        if(identity.mods && !identity.mods.valid || map._isPriorityTile!==priority || map._getPriority!==getPriority || map._getZIndex!==getZ)return false;
        var layers=map.tiledData && map.tiledData.layers;
        if(!Array.isArray(layers))return false;
        var playerZ=parseInt(parameters['Z - Player']);
        return layers.every(function(layer){
          if(!layer || layer.layers || layer.chunks)return false;
          if(layer.type==='objectgroup')return Array.isArray(layer.objects) && !layer.objects.some(function(object){return object.visible && object.gid;});
          if(layer.type!=='tilelayer')return false;
          var p=layer.properties;
          return !p || !(parseInt(p.priority)>0 && parseInt(p.zIndex)===playerZ);
        });
      }
      prototype._createPriorityTiles=function() {
        var previous=deferred.get(this);
        if(previous){previous();return create.apply(this,arguments);}
        var pool=this._priorityTiles, size=parseInt(parameters['Priority Tiles Limit']);
        var descriptor=Object.getOwnPropertyDescriptor(Sprite,'_counter');
        if(!Array.isArray(pool) || pool.length || !noDemand(this) || !Number.isInteger(size) || size<0 || size>65536 ||
            !descriptor || !descriptor.writable || !Number.isSafeInteger(descriptor.value))return create.apply(this,arguments);
        var map=this, firstId=Sprite._counter;
        Sprite._counter+=size;stats.deferred++;stats.omittedSprites+=size;
        function assign(value){deferred.delete(map);Object.defineProperty(map,'_priorityTiles',{configurable:true,enumerable:true,writable:true,value:value});}
        function grow(){
          assign(pool);
          var counter=Sprite._counter;
          create.call(map);
          pool.forEach(function(sprite,index){sprite.spriteId=firstId+index;});
          if(Sprite._counter===counter+size)Sprite._counter=counter;
          stats.grown++;
          return pool;
        }
        deferred.set(map,grow);
        Object.defineProperty(map,'_priorityTiles',{configurable:true,enumerable:true,
          get:function(){return noDemand(map)?pool:grow();},set:assign});
      };
      installed.add(prototype);stats.installed++;
    }
    Tilemap.prototype.initialize=function() {
      if(this.tiledData && this._priorityTiles)install(this);
      return base.apply(this,arguments);
    };
  });
})();
