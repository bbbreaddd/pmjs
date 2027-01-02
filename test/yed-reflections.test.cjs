'use strict';

const { loadPmjsRuntime, runModule } = require('./helpers/runtime-context.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
function fixture(recognized = true, surfaces = [], enabled = true) {
  class Container {
    constructor() { this.children = []; this.visible = true; }
    addChild(child) { if (child.parent) child.parent.removeChild(child); this.children.push(child); child.parent = this; }
    addChildAt(child, index) {
      if (child.parent) child.parent.removeChild(child);
      this.children.splice(index, 0, child);
      child.parent = this;
    }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; }
    destroy() { this.destroyed = true; for (const child of this.children) child.destroy(); }
  }
  class Character {
    updateReflection() {}
    requestBalloon(id) { this._balloonId = id; }
    requestAnimation(id) { this._animationId = id; }
  }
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
      this._characterSprites[0]._character = this._characterSprites[1]._character;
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

function creationFixture({ enabled = true, recognized = true, updateEffects, effectVersion } = {}) {
  class Container {
    constructor() { this.children = []; }
    addChild(child) { if(child.parent)child.parent.removeChild(child);this.children.push(child);child.parent=this; }
    removeChild(child) { this.children.splice(this.children.indexOf(child),1);child.parent=null; }
    destroy() { this.destroyed=true;for(const child of this.children)child.destroy(); }
  }
  class Model {
    constructor() { this._animationId = this._balloonId = 0; }
    updateReflection() {
      this.reflections = context.$gameMap.isOnReflection(this) ? context.$gameMap._reflection.slice() : [];
    }
    requestAnimation(id) { this._animationId = id; }
    requestBalloon(id) { this._balloonId = id; }
    animationId() { return this._animationId; }
    balloonId() { return this._balloonId; }
    startAnimation() { this._animationId = 0; this._animationPlaying = true; }
    startBalloon() { this._balloonId = 0; this._balloonPlaying = true; }
    endAnimation() { this._animationPlaying = false; }
    endBalloon() { this._balloonPlaying = false; }
  }
  const models=[new Model(),new Model()],player=new Model(),validity={valid:true};
  player.followers=()=>({reverseEach(){}});
  class Map {
    constructor(){this._reflection=[];this.id=92;}
    mapId(){return this.id;}
    events(){return models.slice();}
    vehicles(){return [];}
    isOnReflection(){return this._reflection.length > 0;}
    tileWidth(){return 16;}
    tileHeight(){return 16;}
    isHalfTile(){return false;}
    isTiledMap(){return true;}
  }
  class Sprite extends Container {
    constructor(character){
      super();this._character=character;this.spriteId=Sprite._counter++;
      this._animationSprites=[];this.z=0;this.y=0;
    }
    update(){
      if (updateEffects) updateEffects(this);
      this._character.updateReflection();
      this.ticks=(this.ticks||0)+1;
      this.updateAnimation();
      this.updateBalloon();
    }
    startAnimation() { this._animationSprites.push({}); }
    startBalloon() { this._balloonSprite={}; }
    setupAnimation() {
      if(this._character.animationId()){this.startAnimation();this._character.startAnimation();}
    }
    setupBalloon() {
      if(this._character.balloonId()){this.startBalloon();this._character.startBalloon();}
    }
    updateAnimation() {
      this.setupAnimation();
      if(!this._animationSprites.length)this._character.endAnimation();
      if(!this._balloonSprite)this._character.endBalloon();
    }
    updateBalloon() { this.setupBalloon(); }
  }
  Sprite._counter=0;
  class Reflection extends Sprite {
    update(){super.update();this.updateReflect();}
    updateReflect(){}
    updatePosition(){}
  }
  class Tilemap extends Container {
    update(){for(const child of this.children.slice())child.update();}
    _compareChildOrder(a,b){return a.z-b.z || a.y-b.y || a.spriteId-b.spriteId;}
    addChildAt(child,index){
      if(child.parent)child.parent.removeChild(child);
      this.children.splice(index,0,child);child.parent=this;
    }
  }
  class Spriteset extends Container {
    constructor(){super();this._tilemap=new Tilemap();this.addChild(this._tilemap);}
    createCharacters(){this._characterSprites=models.concat(player).map(character=>new Sprite(character));for(const sprite of this._characterSprites)this._tilemap.addChild(sprite);}
    update(){this._tilemap.update();}
  }
  const known=new Set([Model.prototype.updateReflection,Map.prototype.isOnReflection,
    Map.prototype.tileWidth,Map.prototype.tileHeight,Map.prototype.isHalfTile,Map.prototype.isTiledMap,
    Model.prototype.endAnimation,Model.prototype.endBalloon,
    Reflection.prototype.update,Reflection.prototype.updateReflect,Reflection.prototype.updatePosition]);
  const context=loadPmjsRuntime({Sprite,Sprite_Character:Sprite,Game_CharacterBase:Model,Game_Map:Map,
    Spriteset_Map:Spriteset,$gameMap:new Map(),$gamePlayer:player,PIXI:{Container}});
  context.PMJS.methods.matchesSource=(fn, expected, replacement)=>recognized &&
    known.has(replacement && fn === replacement.method ? replacement.original : fn);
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
  const policy=enabled && context.PMJS.plugins.yedReflectionSprites?.deferCreation(()=>validity.valid,effectVersion);
  const initial=new Spriteset();initial.createCharacters();
  return {context,Sprite,Reflection,Spriteset,models,player,validity,policy,initial};
}
test('empty reflection updates follow live surfaces, overrides and source invalidation',()=>{
  const h=creationFixture(), map=h.context.$gameMap, character=h.models[0];
  map.tiledData={};
  character.updateReflection();
  const empty=character.reflections;
  character.updateReflection();
  assert.equal(character.reflections,empty);
  map._reflection.push({id:1});
  character.updateReflection();
  assert.deepEqual(character.reflections,[{id:1}]);
  map._reflection.length=0;
  character.updateReflection();
  assert.deepEqual(character.reflections,[]);
  let calls=0;
  map.isOnReflection=()=>{calls++;return false;};
  character.updateReflection();
  assert.equal(calls,1);
  delete map.isOnReflection;
  h.validity.valid=false;
  const previous=character.reflections;
  character.updateReflection();
  assert.notEqual(character.reflections,previous);
});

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

test('requested effects wake the mirror before traversal even when its ordinary peer consumes the request', () => {
  for (const [request, property] of [ ['requestAnimation', '_animationId'], ['requestBalloon', '_balloonId'] ]) {
    const { scene } = fixture();
    const [ordinary, mirror] = scene._characterSprites;
    const order = [];
    ordinary.update = () => { order.push('ordinary'); ordinary._character[property] = 0; };
    // This tilemap is already in depth order when the effect is requested.
    ordinary.spriteId = 1;
    mirror.spriteId = 2;
    const neighbor = Object.assign(new ordinary.constructor(), { spriteId: 3 });
    neighbor.update = () => order.push('neighbor');
    scene._tilemap.addChild(neighbor);
    scene._tilemap._compareChildOrder = (a, b) => a.spriteId - b.spriteId;
    ordinary._character[request](1);
    scene.update();
    assert.equal(mirror.ticks, 1);
    assert.equal(mirror._character[property], 0);
    assert.deepEqual(scene._tilemap.children, [ordinary, mirror, neighbor]);
    assert.deepEqual(order, ['ordinary', 'neighbor']);
    scene.update();
    assert.equal(mirror.ticks, 1);
  }
});

test('a request restores deferred reflections before traversal and updates only the affected mirror', () => {
  const h = creationFixture(), scene = new h.Spriteset();
  scene.createCharacters();
  const counter = h.Sprite._counter;
  h.models[0].requestAnimation(1);
  scene.update();
  const mirrors = scene._characterSprites.filter(sprite => sprite instanceof h.Reflection);
  assert.deepEqual(mirrors.map(sprite => sprite.ticks), [1]);
  h.context.$gameMap._reflection.push({});
  scene.update();
  assert.deepEqual(scene._characterSprites.filter(sprite => sprite instanceof h.Reflection).map(sprite => sprite.spriteId),
    [counter - 3, counter - 2, counter - 1]);
  assert.equal(h.Sprite._counter, counter);
});

test('a revised effect state wakes deferred mirrors after idle scans were skipped', () => {
  let version = 0;
  const h = creationFixture({effectVersion: () => version});
  const scene = new h.Spriteset();
  scene.createCharacters();
  scene.update();
  scene.update();
  assert.equal(h.policy.diagnostics().idleScansAvoided, 1);
  h.models[0]._horrorFilters = {tvFilter: {}};
  version++;
  scene.update();
  const mirrors = scene._characterSprites.filter(sprite => sprite instanceof h.Reflection);
  assert.deepEqual(mirrors.map(sprite => sprite.ticks), [1]);
  h.context.$gameMap._reflection.push({});
  scene.update();
  assert.equal(scene._characterSprites.filter(sprite => sprite instanceof h.Reflection).length, 3);
});


test('hidden reflections preserve filter draws in sprite order through cleanup and reactivation', () => {
  function run(recognized, deferred) {
    const draws = [];
    let seed = 42;
    const h = creationFixture({ recognized, updateEffects(sprite) {
      sprite._horrorFilters = { ...sprite._character._horrorFilters };
      if (sprite._horrorFilters.noiseFilter || sprite._horrorFilters.glitchFilter) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        draws.push([sprite.spriteId, seed]);
      }
    } });
    const scene = deferred ? new h.Spriteset() : h.initial;
    if (deferred) scene.createCharacters();
    const filters = h.models[0]._horrorFilters = { noiseFilter: {} };
    scene.update();
    const mirror = scene._characterSprites[3];
    assert.equal(mirror?.ticks, 1);
    if (recognized) {
      assert.equal(scene._tilemap.children.length, 4);
      assert.equal(h.policy.diagnostics().restored, deferred ? 1 : 0);
    }
    scene.update();
    filters.noiseFilter = undefined;
    scene.update();
    assert.equal(mirror._horrorFilters.noiseFilter, undefined);
    scene.update();
    if (recognized) assert.equal(mirror.ticks, 3);
    h.models[0]._horrorFilters = { glitchFilter: {} };
    scene.update();
    assert.equal(scene._characterSprites[3], mirror);
    assert.equal(mirror.parent, scene._tilemap);
    assert.equal(scene._tilemap.children[3], mirror);
    return draws;
  }
  for (const deferred of [false, true]) {
    assert.deepEqual(run(true, deferred), run(false, deferred));
  }
});

test('an active TV filter requires a real mirror even with an adjacent effect request', () => {
  for (const [request, flag] of [['requestBalloon', '_balloonPlaying'], ['requestAnimation', '_animationPlaying']]) {
    const h = creationFixture(), scene = new h.Spriteset();
    scene.createCharacters();
    h.player._horrorFilters = { tvFilter: {} };
    h.player[request](1);
    scene.update();
    assert.equal(h.player[flag], false);
    assert.equal(h.policy.diagnostics().effectsWithoutMirror, 0);
    const mirror = scene._characterSprites[3];
    scene.update();
    assert.equal(mirror.ticks, 2);
  }
});

test('a pending mirror from a replaced tilemap stays with its original owner', () => {
  const { scene } = fixture();
  const [ordinary, mirror] = scene._characterSprites;
  const holder = mirror.parent;
  ordinary._character.requestBalloon(1);
  scene._tilemap = new scene._tilemap.constructor();
  scene.update();
  assert.equal(mirror.parent, holder);
  assert.equal(mirror.ticks, undefined);
});

test('an adjacent deferred mirror clears the effect before the following child update', () => {
  for (const [request, flag] of [['requestBalloon', '_balloonPlaying'], ['requestAnimation', '_animationPlaying']]) {
    const h=creationFixture(), scene=new h.Spriteset();
    scene.createCharacters();
    const observer=new h.Sprite(h.player);
    observer.z=1;
    const observations=[];
    observer.update=()=>observations.push(h.player[flag]);
    scene._tilemap.addChild(observer);
    h.player[request](1);
    scene.update();
    assert.deepEqual(observations,[false]);
    assert.equal(h.policy.diagnostics().effectsWithoutMirror,1);
    assert.equal(h.policy.diagnostics().restored,0);
    assert.equal(Object.hasOwn(scene._characterSprites[2], 'update'), false);
  }
});

test('an intervening child observes the original playing flag before the real mirror clears it', () => {
  const h=creationFixture(), scene=new h.Spriteset();
  scene.createCharacters();
  const observer=new h.Sprite(h.player);
  observer.spriteId=scene._characterSprites[2].spriteId;
  const observations=[];
  observer.update=()=>observations.push(h.player._balloonPlaying);
  scene._tilemap.addChild(observer);
  h.player.requestBalloon(1);
  scene.update();
  assert.deepEqual(observations,[true]);
  assert.equal(h.player._balloonPlaying,false);
  assert.equal(h.policy.diagnostics().effectsWithoutMirror,0);
  assert.equal(h.policy.diagnostics().restored,1);
});

test('a replaced model callback keeps the real deferred mirror on the effect path', () => {
  const h=creationFixture(), scene=new h.Spriteset();
  scene.createCharacters();
  h.player.endBalloon=function(){this._balloonPlaying=false;this.ended=true;};
  h.player.requestBalloon(1);
  scene.update();
  assert.equal(h.player.ended,true);
  assert.equal(h.policy.diagnostics().effectsWithoutMirror,0);
  assert.equal(h.policy.diagnostics().restored,1);
});
