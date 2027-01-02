'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(require.resolve('../js/pmjs-mv/pathfinding.js'), 'utf8');
function fixture() {
  let ordinary = 0, enabled = true;
  function Character(x,y) { this.x=x;this.y=y; }
  const original=function(){ordinary++;return 7;};
  Character.prototype.findDirectionTo=original;
  Character.prototype.searchLimit=function(){return 15;};
  Character.prototype.deltaXFrom=function(x){return realm.$gameMap.deltaX(this.x,x);};
  Character.prototype.deltaYFrom=function(y){return realm.$gameMap.deltaY(this.y,y);};
  const map={blocked:new Set(),loop:false,w:7,h:7,width(){return this.w;},height(){return this.h;},
    roundXWithDirection(x,d){x+=d===6?1:d===4?-1:0;return this.loop?(x+this.w)%this.w:x;},
    roundYWithDirection(y,d){y+=d===2?1:d===8?-1:0;return this.loop?(y+this.h)%this.h:y;},
    deltaX(x,y){let d=x-y;if(this.loop && Math.abs(d)>this.w/2)d+=d<0?this.w:-this.w;return d;},
    deltaY(x,y){let d=x-y;if(this.loop && Math.abs(d)>this.h/2)d+=d<0?this.h:-this.h;return d;},
    distance(x,y,gx,gy){return Math.abs(this.deltaX(x,gx))+Math.abs(this.deltaY(y,gy));}};
  Character.prototype.canPass=function(x,y,d){return this.passable(x,y,d);};
  Character.prototype.passable=function(x,y,d){const m=realm.$gameMap,nx=m.roundXWithDirection(x,d),ny=m.roundYWithDirection(y,d);
    return nx>=0 && ny>=0 && nx<m.w && ny<m.h && !m.blocked.has(nx+','+ny);};
  map.isValid=function(x,y){return x>=0 && y>=0 && x<this.w && y<this.h;};
  map.isLoopHorizontal=function(){return this.loop;};map.isLoopVertical=function(){return this.loop;};
  map.roundX=function(x){return this.loop?(x+this.w)%this.w:x;};
  map.roundY=function(y){return this.loop?(y+this.h)%this.h:y;};
  function GameMap(){};GameMap.prototype=map;
  const realm={Game_CharacterBase:Character,Game_Map:GameMap,Game_Character:Character,$gameMap:map,PMJS:{optimizations:{register(){},isEnabled:()=>enabled,refuse(){enabled=false;}},
    methods:{matchesSource:fn=>fn===original || Object.values(map).includes(fn) || fn===Character.prototype.canPass || typeof fn==='function' && fn.name==='fixtureModulo',own(def){Character.prototype.findDirectionTo=def.replace(Character.prototype.findDirectionTo);}}}};
  vm.runInNewContext('Number.prototype.mod = function fixtureModulo(n) { return ((this % n) + n) % n; };\n'+source,realm);
  return {realm,map,character:new Character(1,1),ordinary:()=>ordinary,disable(){enabled=false;}};
}
test('orthogonal routing, occupied goals and changed blockers keep first-step choices',()=>{
  const h=fixture(),c=h.character;
  assert.equal(c.findDirectionTo(4,1),6);
  h.map.blocked.add('2,1');h.map.blocked.add('1,2');
  assert.equal(c.findDirectionTo(4,1),8);
  h.map.blocked.delete('2,1');h.map.blocked.add('4,1');
  assert.equal(c.findDirectionTo(4,1),6);
  assert.equal(c.findDirectionTo(1,1),0);assert.equal(h.ordinary(),0);
});
test('looping geometry and replacement maps use current geometry',()=>{
  const h=fixture(),c=h.character;h.map.loop=true;
  assert.equal(c.findDirectionTo(6,1),4);
  h.realm.$gameMap=Object.assign({},h.map,{loop:false,w:10,blocked:new Set()});
  assert.equal(c.findDirectionTo(6,1),6);
});
test('geometry changed by searchLimit is observed during neighbor selection', () => {
  const { realm, map, character } = fixture();
  const roundX = map.roundXWithDirection;
  let calls = 0;
  character.searchLimit = () => {
    map.roundXWithDirection = function(x, direction) {
      calls++;
      return roundX.call(this, x, direction);
    };
    return 3;
  };
  realm.PMJS.mv.pathfinding.prepareEventSearch = () => ({ canPass: () => true });
  assert.equal(character.findDirectionTo(3, 1), 6);
  assert.ok(calls > 0);
});
test('nested and disabled calls use the original; exceptions release the workspace',()=>{
  const h=fixture(),c=h.character,pass=c.passable;let nested=false;
  c.passable=function(x,y,d){if(!nested){nested=true;assert.equal(c.findDirectionTo(4,1),7);}return pass.call(this,x,y,d);};
  assert.equal(c.findDirectionTo(4,1),6);assert.equal(h.ordinary(),1);
  c.passable=()=>{throw new Error('blocked query');};assert.throws(()=>c.findDirectionTo(4,1),/blocked query/);
  c.passable=pass;assert.equal(c.findDirectionTo(4,1),6);
  h.disable();assert.equal(c.findDirectionTo(4,1),7);assert.equal(h.ordinary(),2);
});
test('a proved pure search stops at the distance bound while an unproved search completes',()=>{
  const h=fixture(),c=h.character;
  c.searchLimit=()=>3;
  let proofs=0;
  h.realm.PMJS.mv.pathfinding.isPureSearch=()=>{proofs++;return true;};
  assert.equal(c.findDirectionTo(6,6),2);
  const first=h.realm.PMJS.mv.pathfinding.diagnostics();
  assert.equal(first.finalized,1);assert.equal(proofs,1);
  h.realm.PMJS.mv.pathfinding.isPureSearch=()=>false;
  assert.equal(c.findDirectionTo(6,6),2);
  const second=h.realm.PMJS.mv.pathfinding.diagnostics();
  assert.equal(second.finalized,1);assert.ok(second.expanded-first.expanded>first.expanded);
});

test('reachable nearby goals avoid the pure-search world validation', () => {
  const h = fixture();
  h.realm.PMJS.mv.pathfinding.isPureSearch = () => { throw new Error('Unnecessary world validation'); };
  assert.equal(h.character.findDirectionTo(4, 1), 6);
  const stats = h.realm.PMJS.mv.pathfinding.diagnostics();
  assert.equal(stats.purityChecks, 0);
  assert.ok(stats.reachableGoals > 0);
});

test('occupied-goal shortcut follows a failed ordinary step and retains first-step choices', () => {
  for (const occupied of [false, true]) {
    const candidate = fixture(), reference = fixture();
    for (const h of [candidate, reference]) {
      h.map.blocked.add('4,1');
      h.character.isThrough = h.character.isDebugThrough = () => false;
      h.character.isCollidedWithCharacters = () => occupied;
    }
    const calls = [];
    const pass = candidate.character.passable;
    candidate.character.passable = function(x, y, d) { calls.push('pass'); return pass.call(this, x, y, d); };
    candidate.realm.PMJS.mv.pathfinding.isPureSearch = () => { calls.push('proof'); return true; };
    reference.realm.PMJS.mv.pathfinding.isPureSearch = () => false;
    assert.equal(candidate.character.findDirectionTo(4, 1), reference.character.findDirectionTo(4, 1));
    assert.equal(calls[calls.indexOf('proof') - 1], 'pass');
    assert.equal(candidate.realm.PMJS.mv.pathfinding.diagnostics().blockedGoals, occupied ? 1 : 0);
  }
});

test('event queries stay local to the search and never accelerate the player', () => {
  const h = fixture(), reference = fixture();
  let prepared = 0, passes = 0;
  h.realm.PMJS.mv.pathfinding.prepareEventSearch = function(mover) {
    prepared++;
    return { canPass(x,y,d) { passes++; return mover.canPass(x,y,d); }, isBlocked: () => false };
  };
  assert.equal(h.character.findDirectionTo(4,1), reference.character.findDirectionTo(4,1));
  assert.equal(prepared, 1); assert.ok(passes > 0);
  h.realm.$gamePlayer = h.character;
  assert.equal(h.character.findDirectionTo(4,1), reference.character.findDirectionTo(4,1));
  assert.equal(prepared, 1);
  let playerPasses = 0;
  h.realm.PMJS.mv.pathfinding.preparePlayerSearch = (mover) => ({
    canPass(x,y,d) { playerPasses++; return mover.canPass(x,y,d); }
  });
  assert.equal(h.character.findDirectionTo(4,1), reference.character.findDirectionTo(4,1));
  assert.equal(h.realm.PMJS.mv.pathfinding.diagnostics().playerQueries, 1);
  assert.ok(playerPasses > 0);
  assert.equal(prepared, 1);
  delete h.realm.$gamePlayer;
  h.realm.PMJS.mv.pathfinding.prepareEventSearch = () => { throw Error('event query'); };
  assert.throws(() => h.character.findDirectionTo(4,1), /event query/);
  h.realm.PMJS.mv.pathfinding.prepareEventSearch = () => null;
  assert.equal(h.character.findDirectionTo(4,1), reference.character.findDirectionTo(4,1));
});
