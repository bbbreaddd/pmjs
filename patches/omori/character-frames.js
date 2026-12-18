'use strict';
(function(){
  var id='omori.character-frames';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'composed character frame helpers'});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var mods;
    try{mods=PMJS.omori.modSourceIdentity && PMJS.omori.modSourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'frame sources unavailable');return;}
    var p=Sprite_Character.prototype;
    if(!PMJS.methods.canReplace(p,'updateCharacterFrame')){PMJS.optimizations.refuse(id,'updateCharacterFrame is not a writable method');return;}
    var original=p.updateCharacterFrame;
    var custom=globalThis._TDS_ && _TDS_.CustomCharacterRectangles,base=globalThis._TDS_ && _TDS_.OmoriBASE;
    var emf=globalThis.ModernAlgebra && ModernAlgebra.EMF;
    var hashes={patternWidth:'b1bfbf3b8cf68f9a0affbdebd062f1a2e0678aedc2928a33bbe05ed2d5fcda20',
      patternHeight:'c7c648b4ac8f4b5099de26a264a516827ca8cc24ba409119c1592dcc0d3c3b67',
      characterBlockX:'46a829c6b4265898fc47a2077aa9ef5b91640ea111dc46c5877647085d547994',
      characterBlockY:'c7a6a1180963924d85e5690fca7d4c3214723a1ba5745819d6ae8c1276a1a1f4',
      characterPatternX:'19ee1460e719357be72cf38ed13dceca5b29a4ba8dd9c42ffd05f7c503d37c09',
      characterPatternY:'6d975bc75b8541627c0d60f094d9dfb073b1451f1b715c16ecad858d69ff89c5'};
    var stock={patternWidth:'11f74cb7dc64c70c7bdca47d687d45670d0e9b9846b52a4539832565055945d6',
      patternHeight:'6bcbe7b8a62bed13e40f7f299222c571593ee561cc9d1b6e484d0a006318d7d3',
      characterBlockX:'76d7c5af3b172bb03cb15aedf693673a32e4760c0c7a95a79bc420a5983317d1',
      characterBlockY:'20953a88f0212e8821f2ed3cc0e3557ecf2988c1082a7c3dbc6444f89cea6de6',
      characterPatternX:'d8367f4faa2dd88f43d512d35c9c2af9873798f219bac91f4589c9d88f1c6b95',
      characterPatternY:'d82f8f1ef9c986740a1d6e0aed4c655f17a2847ddfe3305a5737859694d8c59d'};
    var names=Object.keys(hashes),aliases={};
    var check = PMJS.methods.sourceMismatch;
    var mismatch = !custom && { missing: '_TDS_.CustomCharacterRectangles' } ||
      !base && { missing: '_TDS_.OmoriBASE' } || !emf && { missing: 'ModernAlgebra.EMF' } ||
      check('Sprite_Character.updateCharacterFrame', original, '61f013f3e685102f24712e68f58e322320f9d8eeff9a2829c9f892eca7385b61') ||
      check('_TDS_.OmoriBASE.Sprite_Character_updateCharacterFrame', base.Sprite_Character_updateCharacterFrame, 'cad75eb891c406dd62c3020730a506d6d3e18677989b51047e86162c58b102dd') ||
      check('ModernAlgebra.EMF.SpriteCharacter_patternWidth', emf.SpriteCharacter_patternWidth, '46d44179ca8be450446e5486f0833d96341cccf2818bc772256de52f0ab5e3f6');
    for (var key of names) {
      if (mismatch) break;
      mismatch = check('Sprite_Character.' + key, p[key], hashes[key]) ||
        check('_TDS_.CustomCharacterRectangles.Sprite_Character_' + key, custom['Sprite_Character_' + key], stock[key]);
    }
    if (mismatch) {
      PMJS.optimizations.refuse(id, 'unrecognized character frame composition', mismatch);
      return;
    }
    var methods={};names.forEach(function(key){methods[key]=p[key];aliases[key]=custom['Sprite_Character_'+key];});
    var baseFrame=base.Sprite_Character_updateCharacterFrame,emfWidth=emf.SpriteCharacter_patternWidth;
    var stats={compiled:0,fallback:0};
    PMJS.omoriCharacterFrames={diagnostics:function(){return Object.assign({},stats);}};
    p.updateCharacterFrame=function(){
      var valid=this.constructor===Sprite_Character && this._character && this.bitmap &&
        !(mods && !mods.valid) && globalThis._TDS_ && _TDS_.CustomCharacterRectangles===custom &&
        _TDS_.OmoriBASE===base && globalThis.ModernAlgebra && ModernAlgebra.EMF===emf;
      valid=valid &&
        this.patternWidth===methods.patternWidth &&
        this.patternHeight===methods.patternHeight &&
        this.characterBlockX===methods.characterBlockX &&
        this.characterBlockY===methods.characterBlockY &&
        this.characterPatternX===methods.characterPatternX &&
        this.characterPatternY===methods.characterPatternY &&
        custom.Sprite_Character_patternWidth===aliases.patternWidth &&
        custom.Sprite_Character_patternHeight===aliases.patternHeight &&
        custom.Sprite_Character_characterBlockX===aliases.characterBlockX &&
        custom.Sprite_Character_characterBlockY===aliases.characterBlockY &&
        custom.Sprite_Character_characterPatternX===aliases.characterPatternX &&
        custom.Sprite_Character_characterPatternY===aliases.characterPatternY &&
        base.Sprite_Character_updateCharacterFrame===baseFrame &&
        emf.SpriteCharacter_patternWidth===emfWidth;
      if(!valid){stats.fallback++;return original.apply(this,arguments);}
      stats.compiled++;
      var c=this._character;
      if(c.isSingleFrame()){this.setFrame(0,0,this.bitmap.width,this.bitmap.height);return;}
      var pw=c._customFrameWidth;
      if(pw===null){
        pw=this._tileId>0?$gameMap.tileWidth():this.bitmap.width/(this._isBigCharacter?3:12);
        if(c.isEmfCharacter())pw=pw*3/c.emfCharacterState().frameNum;
      }
      var ph=c._customFrameHeight;
      if(ph===null)ph=this._tileId>0?$gameMap.tileHeight():this.bitmap.height/(this._isBigCharacter?4:8);
      var fx=c._customFrameX;
      var bx=fx!==null?fx:this._isBigCharacter?0:c.characterIndex()%4*3;
      var px=c._customFrameX!==null?0:c.pattern();
      var sx=(bx+px)*pw;
      var fy=c._customFrameY;
      var by=fy!==null?fy:this._isBigCharacter?0:Math.floor(c.characterIndex()/4)*4;
      var py=c._customFrameY!==null?0:(c.direction()-2)/2;
      var sy=(by+py)*ph;
      this.updateHalfBodySprites();
      if(this._bushDepth>0){
        var depth=this._bushDepth;
        this._upperBody.setFrame(sx,sy,pw,ph-depth);
        this._lowerBody.setFrame(sx,sy+ph-depth,pw,depth);
        this.setFrame(sx,sy,0,ph);
      }else this.setFrame(sx,sy,pw,ph);
    };
  });
})();
