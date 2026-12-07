'use strict';

const { loadPmjsRuntime, runModule } = require('./helpers/runtime-context.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
function fixture(recognized = true, surfaces = [], enabled = true) {
  class Container {
    constructor() { this.children = []; this.visible = true; }
    addChild(child) { if (child.parent) child.parent.removeChild(child); this.children.push(child); child.parent = this; }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; }
    destroy() { this.destroyed = true; for (const child of this.children) child.destroy(); }
  }
  class Character { updateReflection() {} }
  class Map { constructor() { this._reflection = []; } isOnReflection() {} }
  class Ordinary extends Container { update() { this.ticks = (this.ticks || 0) + 1; } }
  class Reflection extends Ordinary {
    constructor() { super(); this._character = new Character(); }
    update() { super.update(); this.updateReflect(); }
    updateReflect() { this.visible = context.$gameMap._reflection.length > 0; }
    updatePosition() {}
  }
  class Spriteset extends Container {
    constructor() { super(); this._tilemap = new Container(); this.addChild(this._tilemap); }
    createCharacters() {
      this._characterSprites = [new Ordinary(), new Reflection()];
      this._characterSprites.forEach(sprite => this._tilemap.addChild(sprite));
      return 'created';
    }
    update() { this._tilemap.children.slice().forEach(sprite => sprite.update()); }
  }
  const known = new Set([Spriteset.prototype.createCharacters, Character.prototype.updateReflection,
    Map.prototype.isOnReflection, Reflection.prototype.update, Reflection.prototype.updateReflect,
    Reflection.prototype.updatePosition]);
  const context = loadPmjsRuntime({
    console: { log() {}, error() {} },
    PMJS_GAME_CONFIG: enabled ? {} : { disableOptimizations: ['tilemap.yed-reflection-sprites'] },
    PIXI: { Container }, Spriteset_Map: Spriteset, Game_CharacterBase: Character,
    Game_Map: Map, $gameMap: new Map(),
  });
  context.PMJS.methods.matchesSource = fn => recognized && known.has(fn);
  runModule(context, 'js/pmjs-plugins/yed/tiled.js');
  context.PMJS.plugins.snapshotEffectiveManifest([{ name: 'YED_Tiled', status: true }]);
  context.PMJS.plugins.execute('YED_Tiled', () => {});
  context.PMJS.plugins.finish();
  context.PMJS.phases.emit('afterGuestPlugins');
  context.PMJS.phases.emit('afterPlugins');
  context.PMJS.methods.install();
  context.PMJS.optimizations.finalize();
  context.$gameMap._reflection = surfaces;
  const scene = new Spriteset();
  assert.equal(scene.createCharacters(), 'created');
  return {
    scene, context,
    refused: () => !context.PMJS.optimizations.isEnabled('tilemap.yed-reflection-sprites'),
  };
}
test('empty maps retain reflection ownership without updating duplicate sprites', () => {
  const h = fixture(), s = h.scene, members = s._characterSprites;
  s.update(); s.update();
  assert.equal(members[0].ticks, 2);
  assert.equal(members[1].ticks, undefined);
  assert.equal(s._characterSprites, members);
  assert.equal(members[1].parent.visible, false);
  s.destroy();
  assert.equal(members[1].destroyed, true);
});
test('live reflection changes restore the same sprites before their next update', () => {
  const h = fixture(), s = h.scene, mirror = s._characterSprites[1];
  h.context.$gameMap._reflection.push({}); s.update();
  assert.equal(mirror.parent, s._tilemap); assert.equal(mirror.ticks, 1); assert.equal(mirror.visible, true);
  h.context.$gameMap._reflection.length = 0; s.update();
  assert.equal(mirror.ticks, 1); assert.equal(mirror.parent.visible, false);
  const disabled = fixture(true, [], false), dm = disabled.scene._characterSprites[1];
  disabled.scene.update();
  assert.equal(dm.parent, disabled.scene._tilemap); assert.equal(dm.ticks, 1);
});
test('maps with reflection areas keep ordinary reflection updates from creation', () => {
  const h = fixture(true, [{}]), s = h.scene, mirror = s._characterSprites[1];
  assert.equal(mirror.parent, s._tilemap);
  s.update(); s.update();
  assert.equal(mirror.ticks, 2);
  assert.equal(mirror.visible, true);
});
test('active balloons and animations keep updating until their cleanup completes', () => {
  for (const property of ['_balloonSprite', '_animationSprites']) {
    const h = fixture(), s = h.scene, mirror = s._characterSprites[1];
    mirror[property] = property === '_animationSprites' ? [{}] : {};
    s.update();
    assert.equal(mirror.parent, s._tilemap); assert.equal(mirror.ticks, 1);
    mirror[property] = property === '_animationSprites' ? [] : null;
    s.update();
    assert.equal(mirror.parent.visible, false); assert.equal(mirror.ticks, 1);
  }
});
test('unknown methods, unknown reflection state and replacement maps retain updates', () => {
  for (const mutate of [
    h => { h.scene._characterSprites[1].update = function() { this.custom = true; }; },
    h => { h.context.$gameMap.isOnReflection = function() { return true; }; },
    h => { h.context.$gameMap._reflection = null; h.scene._characterSprites[1].updateReflect = function() {}; },
    h => { h.context.$gameMap = new h.context.Game_Map(); }
  ]) {
    const h = fixture(); mutate(h); h.scene.update();
    assert.equal(h.scene._characterSprites[1].parent, h.scene._tilemap);
  }
  const h = fixture(false); h.scene.update();
  assert.equal(h.refused(), true); assert.equal(h.scene._characterSprites[1].ticks, 1);
});

function creationFixture({ enabled = true, recognized = true } = {}) {
  class Container {
    constructor() { this.children = []; }
    addChild(child) { if(child.parent)child.parent.removeChild(child);this.children.push(child);child.parent=this; }
    removeChild(child) { this.children.splice(this.children.indexOf(child),1);child.parent=null; }
    destroy() { this.destroyed=true;for(const child of this.children)child.destroy(); }
  }
  class Model { updateReflection() {} }
  const models=[new Model(),new Model()],player=new Model(),validity={valid:true};
  player.followers=()=>({reverseEach(){}});
  class Map {
    constructor(){this._reflection=[];this.id=92;}
    mapId(){return this.id;}
    events(){return models.slice();}
    vehicles(){return [];}
    isOnReflection(){}
  }
  class Sprite extends Container {
    constructor(character){super();this._character=character;this.spriteId=Sprite._counter++;}
    update(){this._character.updateReflection();this.ticks=(this.ticks||0)+1;}
  }
  Sprite._counter=0;
  class Reflection extends Sprite {
    update(){super.update();this.updateReflect();}
    updateReflect(){}
    updatePosition(){}
  }
  class Tilemap extends Container { update(){for(const child of this.children.slice())child.update();} }
  class Spriteset extends Container {
    constructor(){super();this._tilemap=new Tilemap();this.addChild(this._tilemap);}
    createCharacters(){this._characterSprites=models.concat(player).map(character=>new Sprite(character));for(const sprite of this._characterSprites)this._tilemap.addChild(sprite);}
    update(){this._tilemap.update();}
  }
  const known=new Set([Model.prototype.updateReflection,Map.prototype.isOnReflection,
    Reflection.prototype.update,Reflection.prototype.updateReflect,Reflection.prototype.updatePosition]);
  const context=loadPmjsRuntime({Sprite,Sprite_Character:Sprite,Game_CharacterBase:Model,Game_Map:Map,
    Spriteset_Map:Spriteset,$gameMap:new Map(),$gamePlayer:player,PIXI:{Container}});
  context.PMJS.methods.matchesSource=fn=>recognized && known.has(fn);
  runModule(context,'js/pmjs-plugins/yed/tiled.js');
  context.PMJS.plugins.snapshotEffectiveManifest([{name:'YED_Tiled',status:true}]);
  context.PMJS.plugins.execute('YED_Tiled',()=>{
    const normal=Spriteset.prototype.createCharacters;
    Spriteset.prototype.createCharacters=function(){
      normal.call(this);
      for(const character of models.concat(player)){
        const sprite=new Reflection(character);this._characterSprites.push(sprite);this._tilemap.addChild(sprite);
      }
    };
    known.add(Spriteset.prototype.createCharacters);
  });
  context.PMJS.plugins.finish();context.PMJS.phases.emit('afterGuestPlugins');
  context.PMJS.phases.emit('afterPlugins');context.PMJS.methods.install();context.PMJS.optimizations.finalize();
  const policy=enabled && context.PMJS.plugins.yedReflectionSprites?.deferCreation(()=>validity.valid);
  const initial=new Spriteset();initial.createCharacters();
  return {context,Sprite,Reflection,Spriteset,models,player,validity,policy,initial};
}
test('deferred reflections share parking ownership and preserve original character references and IDs',()=>{
  const h=creationFixture(),scene=new h.Spriteset();scene.createCharacters();
  assert.equal(scene._characterSprites.length,3);assert.equal(h.Sprite._counter,12);
  const character=new h.Sprite({});assert.equal(character.spriteId,12);
  h.models.push({});h.context.$gameMap._reflection.push({});scene.update();
  const mirrors=scene._characterSprites.filter(sprite=>sprite instanceof h.Reflection);
  assert.deepEqual(mirrors.map(sprite=>sprite.spriteId),[9,10,11]);
  assert.deepEqual(mirrors.map(sprite=>sprite._character),h.models.slice(0,2).concat(h.player));
  assert.equal(h.Sprite._counter,13);assert.equal(h.policy.diagnostics().restored,3);
  scene.update();assert.equal(scene._characterSprites.length,6);
  scene.destroy();assert.ok(mirrors.every(sprite=>sprite.destroyed));
});
test('replaced reflection callbacks restore omitted sprites before ordinary traversal',()=>{
  for(const mutate of [
    h=>{h.Reflection.prototype.update=function(){this.foreign=(this.foreign||0)+1;};},
    h=>{h.Reflection.prototype.updateReflect=function(){this.foreign=(this.foreign||0)+1;};},
    h=>{h.context.Game_CharacterBase.prototype.updateReflection=function(){};},
    h=>{h.context.$gameMap.isOnReflection=function(){return true;};},
    h=>{h.models[0].updateReflection=function(){};},
    h=>{h.validity.valid=false;},
    h=>{h.context.$gameMap.id=95;}
  ]){
    const h=creationFixture(),scene=new h.Spriteset();scene.createCharacters();mutate(h);scene.update();
    const mirrors=scene._characterSprites.filter(sprite=>sprite instanceof h.Reflection);
    assert.equal(mirrors.length,3);assert.equal(h.policy.diagnostics().restored,3);
    if(mirrors[0].foreign!==undefined)assert.equal(mirrors[0].foreign,1);
  }
});
test('reflection construction remains eager for surfaces, changed callbacks and disabled creation',()=>{
  for(const mutate of [
    h=>{h.context.$gameMap._reflection.push({});},
    h=>{h.Reflection.prototype.update=function(){};},
    h=>{h.models[0].updateReflection=function(){};},
    h=>{h.validity.valid=false;}
  ]){
    const h=creationFixture();mutate(h);const scene=new h.Spriteset();scene.createCharacters();
    assert.equal(scene._characterSprites.length,6);assert.equal(h.policy.diagnostics().deferred,0);
  }
  const ordinary=creationFixture({enabled:false}),scene=new ordinary.Spriteset();scene.createCharacters();
  assert.equal(scene._characterSprites.length,6);
  const unknown=creationFixture({recognized:false});assert.equal(unknown.policy,undefined);
});
