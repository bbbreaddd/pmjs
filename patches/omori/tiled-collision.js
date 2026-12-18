'use strict';
(function(){
  var id='omori.tiled-collision';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'authored collision-map construction'});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var mods;
    try{mods=PMJS.omori.modSourceIdentity && PMJS.omori.modSourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'collision sources unavailable');return;}
    var p=Game_Map.prototype;
    if(!PMJS.methods.canReplace(p,'_setupCollision')){PMJS.optimizations.refuse(id,'_setupCollision is not a writable method');return;}
    var hashes={
      width:'534c56c5ec894a95f7b3f04087821e890f7ce5942c767b710ccbeffbf5e881b0',
      height:'e73277cb4abb04863468ebe53d5a74c11abee87eb73f1c69141807c0be572955',
      _setupCollision:'44e5d554be06945d0780830c64d55ba0ba3845bd3688467566875baa1b7d524d',
      _setupCollisionFull:'bafc21447f1b633e0493738f3299f7e2811805cb33eea22b0988832082bff2e3',
      _setupCollisionArrow:'e15c016e357622b1f781d5968e7b19eef3673c6fe0dd3a49ebabbe11abd41c88',
      _getTileProperties:'c517ee5a1b4e4c648d5f719ab30e004b3d8b339d850ed1dd1a087e83e2135bde',
      _getArrowBit:'e9ef999c97df25b645c5dc91b6edfcf245b837274ff1ea811ad9358d945e561c',
      _initializeMapLevel:'fa93204772ea3889dbb30e9884be2fa27b46e86e7fe55505bd60b13748a17e0d',
      isHalfTile:'d70c76e7841074447fc5ccd4295d0e2a5fb2a71d8a7bdb1860b15ab93fe5ac0b'
    };
    for (var key of Object.keys(hashes)) {
      var mismatch = PMJS.methods.sourceMismatch('Game_Map.' + key, p[key], hashes[key],
        key === 'isHalfTile' && PMJS.plugins.yedHalfTile);
      if (mismatch) {
        PMJS.optimizations.refuse(id, 'unrecognized collision construction', mismatch);
        return;
      }
    }
    var original=p._setupCollision,methods={};
    Object.keys(hashes).forEach(function(key){if(key!=='_setupCollision')methods[key]=p[key];});
    var stats={maps:0,propertyLookups:0};
    PMJS.omoriTiledCollision={diagnostics:function(){return Object.assign({},stats);}};
    p._setupCollision=function(){
      if(PMJS.omoriSearchQualification)PMJS.omoriSearchQualification.invalidateMap(this);
      if(mods && !mods.valid ||
          !Object.keys(methods).every(function(key){return this[key]===methods[key];},this) || this.isHalfTile())return original.apply(this,arguments);
      var layers=this.tiledData && this.tiledData.layers;
      if(!Array.isArray(layers) || !layers.every(function(layer){return layer && (!layer.properties || !layer.properties.collision || Array.isArray(layer.data));}))return original.apply(this,arguments);
      var width=this.width(),size=width*this.height();
      if(!Number.isSafeInteger(size) || size<0)return original.apply(this,arguments);
      var map=this,properties=new Map(),bits=new Map();
      function tile(gid){
        if(!properties.has(gid)){properties.set(gid,methods._getTileProperties.call(map,gid));stats.propertyLookups++;}
        return properties.get(gid);
      }
      function arrow(value){
        if(!bits.has(value))bits.set(value,methods._getArrowBit.call(map,value));
        return bits.get(value);
      }
      for(var layer of layers){
        var config=layer.properties,kind=config && config.collision;
        if(!['full','up-left','up-right','down-left','down-right','tile-base'].includes(kind))continue;
        var level=parseInt(config.level)||0;this._initializeMapLevel(level);
        var collision=this._collisionMap[level];
        var offset=kind==='up-right'?1:kind==='down-left'?width:kind==='down-right'?width+1:0;
        for(var i=0;i<size;i++){
          var gid=layer.data[i];
          if(gid && (kind!=='tile-base' || tile(gid).collision==='full'))collision[i+offset]=1;
        }
      }
      for(var layer of layers){
        var config=layer.properties,kind=config && config.collision;
        if(kind!=='arrow' && kind!=='tile-base')continue;
        var level=parseInt(config.level)||0;this._initializeMapLevel(level);
        var collision=this._arrowCollisionMap[level];
        for(var i=0;i<size;i++){
          var gid=layer.data[i];
          if(!gid)continue;
          var impassable=kind==='tile-base'?tile(gid).arrowImpassable:config.arrowImpassable;
          if(impassable)collision[i]^=arrow(impassable);
        }
      }
      stats.maps++;
    };
  });
})();
