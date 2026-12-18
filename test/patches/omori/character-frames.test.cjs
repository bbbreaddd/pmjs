'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');
function fixture(qualified=true){
  const mods={valid:true},calls=[];
  class Sprite{
    constructor(){this.bitmap={width:144,height:256};this._tileId=0;this._isBigCharacter=false;this._bushDepth=0;
      this._character={_customFrameWidth:null,_customFrameHeight:null,_customFrameX:null,_customFrameY:null,
        isSingleFrame(){calls.push('single');return !!this.single;},isEmfCharacter(){calls.push('emf');return !!this.emf;},emfCharacterState(){return {frameNum:6};},
        characterIndex(){calls.push('index');return 5;},pattern(){calls.push('pattern');return 2;},direction(){calls.push('direction');return 6;}};
      this.frames=[];}
    updateCharacterFrame(){this.fallback=(this.fallback||0)+1;}
    updateHalfBodySprites(){calls.push('half');if(this._bushDepth>0){this._upperBody={setFrame:(...args)=>{this.upper=args;}};this._lowerBody={setFrame:(...args)=>{this.lower=args;}};}}
    setFrame(...args){calls.push('set');this.frames.push(args);}
  }
  const custom={};for(const key of ['patternWidth','patternHeight','characterBlockX','characterBlockY','characterPatternX','characterPatternY']){Sprite.prototype[key]=function(){throw new Error('composed helper called');};custom['Sprite_Character_'+key]=function(){};}
  const base={Sprite_Character_updateCharacterFrame(){}},emf={SpriteCharacter_patternWidth(){}};
  const c=loadPmjsRuntime({Sprite_Character:Sprite,_TDS_:{CustomCharacterRectangles:custom,OmoriBASE:base},ModernAlgebra:{EMF:emf},$gameMap:{tileWidth:()=>32,tileHeight:()=>48},
    PMJS:{omori:{modSourceIdentity:()=>mods,sourceIdentity(){throw Error('unrelated plugin');}},optimizations:{register(){},isEnabled:()=>true,refuse(){}},phases:{on(_p,_id,fn){fn();}}}},['js/pmjs-core/methods.js']);
  c.PMJS.methods.matchesSource=()=>qualified;
  runModule(c,'patches/omori/character-frames.js');return {c,mods,calls,custom,base,emf,Sprite,sprite:new Sprite()};
}
test('compiled character frames retain ordinary, big, extra-frame, custom and single-frame coordinates',()=>{
  for(const [edit,expected] of [
    [()=>{},[60,192,12,32]],
    [s=>{s._isBigCharacter=true;},[96,128,48,64]],
    [s=>{s._character.emf=true;},[30,192,6,32]],
    [s=>{Object.assign(s._character,{_customFrameWidth:20,_customFrameHeight:30,_customFrameX:7,_customFrameY:9});},[140,270,20,30]],
    [s=>{s._character.single=true;},[0,0,144,256]],
    [s=>{s.bitmap={width:0,height:0};},[0,0,0,0]],
    [s=>{s._tileId=1;},[160,288,32,48]]
  ]){const f=fixture();edit(f.sprite);f.sprite.updateCharacterFrame();assert.deepEqual(f.sprite.frames,[expected]);assert.equal(f.c.PMJS.omoriCharacterFrames.diagnostics().compiled,1);}
});
test('bush splitting and observable character calls retain their order',()=>{
  const f=fixture();f.sprite._bushDepth=8;f.sprite.updateCharacterFrame();
  assert.deepEqual(f.sprite.upper,[60,192,12,24]);assert.deepEqual(f.sprite.lower,[60,216,12,8]);assert.deepEqual(f.sprite.frames,[[60,192,0,32]]);
  assert.deepEqual(f.calls,['single','emf','index','pattern','index','direction','half','set']);
  const single=fixture();single.sprite._character.single=true;single.sprite.updateCharacterFrame();assert.deepEqual(single.calls,['single','set']);
});
test('foreign helpers, changed alias owners, source invalidation and subclasses preserve original dispatch',()=>{
  for(const edit of [f=>{f.sprite.patternWidth=()=>1;},f=>{f.custom.Sprite_Character_patternWidth=()=>1;},f=>{f.c.ModernAlgebra.EMF={};},f=>{f.mods.valid=false;},f=>{f.sprite.constructor=function Other(){};}]){
    const f=fixture();edit(f);f.sprite.updateCharacterFrame();assert.equal(f.sprite.fallback,1);assert.equal(f.c.PMJS.omoriCharacterFrames.diagnostics().compiled,0);
  }
  const unknown=fixture(false);unknown.sprite.updateCharacterFrame();assert.equal(unknown.sprite.fallback,1);
});

test('every replaced frame helper and alias returns to ordinary dispatch',()=>{
  for(const key of ['patternWidth','patternHeight','characterBlockX','characterBlockY','characterPatternX','characterPatternY']){
    for(const alias of [false,true]){
      const f=fixture();
      if(alias)f.custom['Sprite_Character_'+key]=()=>0;
      else f.sprite[key]=()=>0;
      f.sprite.updateCharacterFrame();
      assert.equal(f.sprite.fallback,1,key+(alias?' alias':' helper'));
      assert.equal(f.sprite.frames.length,0);
    }
  }
  for(const edit of [f=>{f.base.Sprite_Character_updateCharacterFrame=()=>0;},f=>{f.emf.SpriteCharacter_patternWidth=()=>0;}]){
    const f=fixture();edit(f);f.sprite.updateCharacterFrame();assert.equal(f.sprite.fallback,1);
  }
});

test('removing a character alias owner at runtime delegates to the authored method',()=>{
  for(const key of ['_TDS_', 'ModernAlgebra']){
    const f=fixture();
    f.c[key]=null;
    f.sprite.updateCharacterFrame();
    assert.equal(f.sprite.fallback,1);
  }
});
