'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');
function fixture(qualified=true){
  let loading,loaded,boot;
  const players=[{id:1},{id:2}],player={id:3,followers:()=>({reverseEach(){}})};
  const map={_reflection:[],id:92,mapId(){return this.id;},events:()=>players.slice(),vehicles:()=>[]};
  class Sprite{constructor(character){this._character=character;this.spriteId=Sprite._counter++;}}Sprite._counter=0;
  class Reflect extends Sprite{updateReflect(){}}
  function chars(){return map.events().concat(player);}
  function normal(){this._characterSprites=chars().map(c=>new Sprite(c));for(const s of this._characterSprites)this._tilemap.addChild(s);}
  function Spriteset(){this._tilemap={children:[],addChild(s){this.children.push(s);}};}
  Spriteset.prototype.createCharacters=normal;Spriteset.prototype.update=function(){this.updates=(this.updates||0)+1;};
  const registered=[];
  const mods={valid:true};
  const c=loadPmjsRuntime({Sprite,Sprite_Character:Sprite,Spriteset_Map:Spriteset,$gameMap:map,$gamePlayer:player,
    PMJS:{omori:{sourceIdentity:()=>({digest:qualified?'48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a':'unknown',mods})},
      optimizations:{register(){},isEnabled:()=>true,refuse(){}},methods:{matchesSource:fn=>typeof fn==='function'},
      plugins:{onLoading(_name,_id,fn){loading=fn;},onLoaded(_name,_id,fn){loaded=fn;},yedReflectionSprites:{register(set){registered.push(set._characterSprites.filter(s=>s instanceof Reflect));}}},
      phases:{on(_phase,_id,fn){boot=fn;}}}},[]);
  runModule(c,'patches/omori/reflection-sprites.js');loading();
  Spriteset.prototype.createCharacters=function(){normal.call(this);for(const character of chars()){const sprite=new Reflect(character);this._characterSprites.push(sprite);this._tilemap.addChild(sprite);}};
  loaded();
  const guest=Spriteset.prototype.createCharacters;
  Spriteset.prototype.createCharacters=function(){guest.call(this);c.PMJS.plugins.yedReflectionSprites.register(this);};
  boot();
  return {c,map,mods,Sprite,Reflect,Spriteset,players,registered};
}
test('maps without reflection surfaces omit dormant sprites while preserving normal identities and ordering IDs',()=>{
  const f=fixture(),initial=new f.Spriteset();initial.createCharacters();assert.equal(initial._characterSprites.length,6);
  f.map.id=95;const map=new f.Spriteset();map.createCharacters();
  assert.equal(map._characterSprites.length,3);assert.equal(f.Sprite._counter,12);
  const normals=map._characterSprites.slice(),next=new f.Sprite({});assert.equal(next.spriteId,12);
  f.players.push({id:4});f.map._reflection.push({});map.update();
  assert.deepEqual(map._characterSprites.slice(0,3),normals);
  assert.deepEqual(map._characterSprites.slice(3).map(s=>s.spriteId),[9,10,11]);
  assert.deepEqual(map._characterSprites.slice(3).map(s=>s._character.id),[1,2,3]);
  assert.equal(f.Sprite._counter,13);assert.equal(f.registered.at(-1).length,3);
  map.update();assert.equal(map._characterSprites.length,6);
});
test('reflection maps and unrecognized source sets retain eager construction',()=>{
  for(const qualified of [false,true]){
    const f=fixture(qualified),initial=new f.Spriteset();initial.createCharacters();f.map._reflection.push({});
    const map=new f.Spriteset();map.createCharacters();assert.equal(map._characterSprites.length,6);
  }
});
test('source invalidation restores original character references before updating',()=>{
  const f=fixture(),initial=new f.Spriteset();initial.createCharacters();const map=new f.Spriteset();map.createCharacters();
  f.mods.valid=false;map.update();assert.equal(map._characterSprites.length,6);assert.equal(map.updates,1);
});
