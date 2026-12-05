'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');
function fixture(qualified=true){
  class Container{
    constructor(){this.children=[];}
    addChild(c){this.children.push(c);c.parent=this;}
    removeChild(c){this.children.splice(this.children.indexOf(c),1);c.parent=null;}
    setChildIndex(c,i){this.children.splice(this.children.indexOf(c),1);this.children.splice(i,0,c);}
    destroy(){this.destroyed=true;}
  }
  const actors=[{id:1},{id:2}],mods={valid:true};let allocations=0;
  class Tag extends Container{
    constructor(){super();this.addChild({name:'background'});this.createPartySprites();this.addChild({name:'later'});}
    createPartySprites(){allocations++;this._partySpritesContainer={name:'party'};this.addChild(this._partySpritesContainer);this._partySprites=Array.from({length:4},()=>({_faceSprite:{}}));this._leaderSprite={name:'leader',_faceSprite:{}};this.addChild(this._leaderSprite);this.refreshPartySprites();}
    refreshPartySprites(){this._partySprites.forEach((s,i)=>{s._faceSprite.actor=actors[i];s.visible=actors[i]!==undefined;});this._leaderSprite._faceSprite.actor=actors[0];}
    update(){this.updates=(this.updates||0)+1;}
    show(){this.refreshPartySprites();this.showing=true;}
  }
  const c=loadPmjsRuntime({Sprite_MapCharacterTag:Tag,PIXI:{Container},$gameParty:{members:()=>actors,leader:()=>actors[0]},
    PMJS:{omori:{sourceIdentity:()=>({digest:qualified?'48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a':'unknown',mods})},
      methods:{matchesSource:()=>true},optimizations:{register(){},isEnabled:()=>true,refuse(){}},phases:{on(_phase,_id,fn){fn();}}}},[]);
  runModule(c,'patches/omori/tag-faces.js');return {Tag,c,actors,mods,allocations:()=>allocations};
}
test('idle tag keeps its own updates and restores original portraits and child order on access',()=>{
  const f=fixture(),first=new f.Tag(),tag=new f.Tag();for(let i=0;i<20;i++)tag.update();
  assert.equal(f.allocations(),1);assert.equal(tag.updates,20);
  const original=f.actors.slice();f.actors.splice(0,2,{id:3});
  assert.equal(tag._partySprites[0]._faceSprite.actor,original[0]);assert.equal(tag._leaderSprite._faceSprite.actor,original[0]);
  assert.deepEqual(tag.children.map(c=>c.name),first.children.map(c=>c.name));
  assert.equal(Object.hasOwn(tag,'refreshPartySprites'),false);
  tag.show();assert.equal(tag._partySprites[0]._faceSprite.actor,f.actors[0]);assert.equal(tag._partySprites[1].visible,false);assert.equal(f.allocations(),2);
});
test('first use materializes before ordinary refresh, and invalidated or unknown sources stay eager',()=>{
  const f=fixture();new f.Tag();const tag=new f.Tag();tag.show();assert.equal(f.allocations(),2);assert.equal(tag.showing,true);
  const deferred=new f.Tag();f.mods.valid=false;deferred.update();assert.equal(f.allocations(),3);new f.Tag();assert.equal(f.allocations(),4);
  const unknown=fixture(false);new unknown.Tag();new unknown.Tag();assert.equal(unknown.allocations(),2);
});
