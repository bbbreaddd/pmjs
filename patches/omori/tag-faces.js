'use strict';
(function() {
  var id='omori.tag-faces';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'eager tag portrait construction'});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id)) return;
    var identity;
    try {
      identity=PMJS.omori.sourceIdentity();
    } catch(error) {
      PMJS.optimizations.refuse(id,'tag sources unavailable');
      return;
    }
    var p=globalThis.Sprite_MapCharacterTag && Sprite_MapCharacterTag.prototype, create=p && p.createPartySprites;
    if(identity.digest!=='48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a' ||
        !PMJS.methods.matchesSource(create,'276cf9a2b9099b1e9573e015d8e36199150a9ca16d1a3d5f019b8ca7dd7f7c36')) {
      PMJS.optimizations.refuse(id,'unrecognized tag portrait construction');
      return;
    }
    var pending=new WeakMap(), initialized=new WeakSet();
    var refresh=p.refreshPartySprites, first=true;
    var stats={deferred:0,constructed:0};
    PMJS.omoriTagFaces={diagnostics:function(){return Object.assign({},stats);}};
    p.createPartySprites=function(){
      if(pending.has(this)) pending.get(this)();
      if(first || initialized.has(this) || this.constructor!==Sprite_MapCharacterTag ||
          this.refreshPartySprites!==refresh || identity.mods && !identity.mods.valid) {
        first=false;
        initialized.add(this);
        return create.apply(this,arguments);
      }
      initialized.add(this);
      var tag=this, actors=$gameParty.members().slice(), leader=$gameParty.leader();
      var fields=['_partySprites','_partySpritesContainer','_leaderSprite'];
      var marker=new PIXI.Container();
      marker.visible=false;
      this.addChild(marker);
      function construct(){
        if(!pending.has(tag)) return;
        pending.delete(tag);
        fields.forEach(function(key){delete tag[key];});
        var descriptor=Object.getOwnPropertyDescriptor(tag,'refreshPartySprites');
        var before=new Set(tag.children);
        var snapshot=tag.refreshPartySprites===refresh;
        if(snapshot) {
          tag.refreshPartySprites=function(){
            this._partySprites.forEach(function(sprite,index){
              sprite._faceSprite.actor=actors[index];
              sprite.visible=actors[index]!==undefined;
            });
            this._leaderSprite._faceSprite.actor=leader;
          };
        }
        try {
          create.call(tag);
          stats.constructed++;
        } finally {
          if(snapshot) {
            if(descriptor) {
              Object.defineProperty(tag,'refreshPartySprites',descriptor);
            } else {
              delete tag.refreshPartySprites;
            }
          }
          var at=tag.children.indexOf(marker);
          var added=tag.children.filter(function(child){return !before.has(child);});
          tag.removeChild(marker);
          added.forEach(function(child,index){tag.setChildIndex(child,at+index);});
          marker.destroy();
        }
      }
      pending.set(tag,construct);
      stats.deferred++;
      fields.forEach(function(key){
        Object.defineProperty(tag,key,{configurable:true,enumerable:true,
          get:function(){
            construct();
            return this[key];
          },
          set:function(value){
            construct();
            this[key]=value;
          }
        });
      });
    };
    var update=p.update;
    p.update=function(){
      if(this.refreshPartySprites!==refresh || identity.mods && !identity.mods.valid) {
        pending.get(this)?.();
      }
      return update.apply(this,arguments);
    };
  });
})();
