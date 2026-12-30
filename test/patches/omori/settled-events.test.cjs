'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../../patches/omori/settled-events.js'), 'utf8');

// A reduced engine: the methods the patch names, with their game behavior.
const engine = `
function Game_CharacterBase() {}
function Game_Character() {} Game_Character.prototype = Object.create(Game_CharacterBase.prototype);
function Game_Event(state) { Object.assign(this, state); } Game_Event.prototype = Object.create(Game_Character.prototype);
var base = Game_CharacterBase.prototype, character = Game_Character.prototype, event = Game_Event.prototype;
base.isMoving = function() { return this._realX !== this._x || this._realY !== this._y; };
base.isJumping = function() { return this._jumpCount > 0; };
base.isStopping = function() { return !this.isMoving() && !this.isJumping(); };
base.updateStop = function() { this._stopCount++; if (this._target) this._targetX = this._target.x; if (this._targetX != null) this.log.push('chase target'); };
character.isMoveRouteForcing = function() { return this._moveRouteForcing; };
character.updateStop = function() { base.updateStop.call(this); if (this._moveRouteForcing) this.log.push('forced route'); };
event.updateStop = function() { if (this._locked) this._stopCount = 0; character.updateStop.call(this); if (!this.isMoveRouteForcing()) this.updateSelfMovement(); };
event.preventSelfMovement = function() { return this._moveType === 0; };
event.updateSelfMovement = function() {
  if (this._isAlwaysUpdateMovement === undefined) this._isAlwaysUpdateMovement = null;
  if (!this.preventSelfMovement()) this.log.push('self movement');
};
base.hasStepAnime = function() { return this._stepAnime; };
base.hasWalkAnime = function() { return this._walkAnime; };
base.isEmfCharacter = function() { return this._isEmfCharacter; };
base.isDashing = function() { return false; };
base.onSlipperyFloor = function() { return $gameMap.isSlippery(this._x, this._y); };
base.slipperyPose = function() { return this.onSlipperyFloor() && !this._stepAnime; };
base.pattern = function() { return this.slipperyPose() ? 2 : this._isEmfCharacter ? this._pattern : this._pattern < 3 ? this._pattern : 1; };
event.isOriginalPattern = function() { return this.pattern() === this._originalPattern; };
base.realMoveSpeed = function() { return this.onSlipperyFloor() && Yanfly.Param.SlipSpeed > 0 ? Yanfly.Param.SlipSpeed : this._moveSpeed; };
base.animationWait = function() { return this._isEmfCharacter ? 3 : (9 - this.realMoveSpeed()) * 3; };
base.updateAnimationCount = function() {
  if (this.isMoving() && this.hasWalkAnime()) this._animationCount += 1.5;
  else if (this.hasStepAnime() || !this.isOriginalPattern()) this._animationCount++;
};
base.updatePattern = function() {
  if (this._patternLocked) return;
  if (!this.hasStepAnime() && this._stopCount > 0) this._pattern = this._originalPattern; else this._pattern = (this._pattern + 1) % 4;
};
base.updateAnimation = function() { this.updateAnimationCount(); if (this._animationCount >= this.animationWait()) { this.updatePattern(); this._animationCount = 0; } };
base.updateReflection = function() { this.reflections = $gameMap.isOnReflection(this) ? ['mirror'] : []; };
base.canUpdateMovementGraphics = function() { return false; };
base.movementGraphicsSource = function() { return null; };
base.updateToast = function() {}; base.updateMovementGraphics = function() { this.updateToast(); };
base.updateSpinning = function() { if (this._spinCount > 0) { this._spinCount--; this._direction = 10 - this._direction; } };
base.updateCustomFrameAnimation = function() { if (this._customFrameAnimation) this._pattern = this._customFrameAnimation.frame; };
base.update = function() {
  if (this.isStopping()) this.updateStop();
  if (this.isJumping()) { this._jumpCount--; } else if (this.isMoving()) { this._realX = this._x; this._realY = this._y; }
  this.updateAnimation(); this.updateReflection(); this.updateMovementGraphics(); this.updateSpinning(); this.updateCustomFrameAnimation();
};
event.checkEventTriggerAuto = function() { if (this._trigger === 3) this.log.push('autorun'); };
event.updateParallel = function() { if (this._interpreter) { this.log.push('parallel'); if (this._interpreter.act) this._interpreter.act(this); } };
event.alertConditions = function() { return (this._chasePlayer || this._fleePlayer) && !this._alertPlayer; };
event.updateAlert = function() {
  if (this._erased) return;
  this._alertLock--; if (this.alertConditions()) { this._alertPlayer = true; this._alertTimer = 9; } if (this._alertPlayer) this._alertTimer--;
};
event.updateReturnPhase = function() { if (this._returnPhase) this._returnFrames--; };
event.update = function() { character.update.call(this); this.checkEventTriggerAuto(); this.updateParallel(); this.updateAlert(); this.updateReturnPhase(); };
function Game_Map() { this._reflection = []; this._regions = [[0, 0, 0, 0]]; this._slippery = []; this._events = []; }
Game_Map.prototype.tileset = function() { return { slippery: this._slippery }; };
Game_Map.prototype.regionId = function(x) { return this._regions[0][x]; };
Game_Map.prototype.isSlippery = function(x) { return this.regionId(x) === Yanfly.Param.SlipRegion || this._slippery.indexOf(x) >= 0; };
Game_Map.prototype.isOnReflection = function() { return this._reflection.length > 0; };
Game_Map.prototype.updateEvents = function() { this._events.forEach(function(target) { if (target) target.update(); }); };
var Yanfly = { Param: { SlipRegion: 10, SlipSpeed: 5 } }, $gameMap = new Game_Map();
`;

function world({ patched = true, mismatch = null, reviewed = true, mods = null } = {}) {
  const refused = [];
  let install;
  const context = vm.createContext({ PMJS: {
    omori: { sourceIdentity: () => ({ reviewed, mods }) }, methods: { sourceMismatch: () => mismatch },
    optimizations: { register() {}, isEnabled: () => true, refuse(_id, reason) { refused.push(reason); } },
    phases: { on(_phase, _id, callback) { install = callback; } } } });
  vm.runInContext(engine, context);
  if (patched) { vm.runInContext(source, context); install(); }
  return { context, refused, run: code => vm.runInContext(code, context) };
}

let seed = 7;
const random = n => Math.floor((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 4294967296 * n);
const rarely = (value, other) => random(30) === 0 ? value : other;
function state() {
  const x = random(4), pattern = random(4);
  return { log: [], _x: x, _y: 0, _realX: rarely(x + 0.5, x), _realY: 0, _jumpCount: rarely(2, 0),
    _moveType: rarely(3, 0), _moveRouteForcing: rarely(true, false), _locked: rarely(true, false), _trigger: random(5),
    _stopCount: random(5), _animationCount: random(20), _moveSpeed: 1 + random(6), _pattern: pattern, _originalPattern: random(3),
    _stepAnime: random(2) === 0, _walkAnime: true, _isEmfCharacter: rarely(true, false), _direction: 2, _spinCount: rarely(3, 0),
    _customFrameAnimation: rarely({ frame: 2 }, null), _target: rarely({ x: 3 }, undefined), _targetX: rarely(1, null),
    _patternLocked: rarely(true, false), _isAlwaysUpdateMovement: rarely(undefined, null), _erased: rarely(true, false),
    _alertLock: random(5), _alertTimer: 0, _alertPlayer: rarely(true, false), _chasePlayer: rarely(true, false), _fleePlayer: rarely(true, false),
    _returnPhase: rarely(true, false), _returnFrames: 4, _interpreter: rarely({}, null), reflections: rarely(['old'], []) };
}

test('every event ends each step in the state of the ordinary update', () => {
  const settled = [];
  for (let round = 0; round < 300; round++) {
    const states = Array.from({ length: 12 }, state);
    const setup = `$gameMap._reflection = ${rarely('["m"]', '[]')}; $gameMap._regions = [[0, ${rarely(10, 0)}, 0, 0]]; $gameMap._slippery = ${rarely('[2]', '[]')};`;
    const results = [false, true].map(patched => {
      const w = world({ patched });
      w.context.states = structuredClone(states);
      w.run(setup + '$gameMap._events = states.map(function(s) { return new Game_Event(s); }); $gameMap._events.splice(3, 0, null);');
      w.run('$gameMap._events.forEach(function(e) { if (e && e._interpreter) e._interpreter.act = function(t) { if (t._stopCount % 3 === 0) t._erased = true; }; });');
      const steps = [];
      for (let step = 0; step < 25; step++) { w.run('$gameMap.updateEvents()'); steps.push(w.run('JSON.stringify($gameMap._events)')); }
      if (patched) settled.push(w.run('PMJS.omoriSettledEvents.diagnostics().settled'));
      return steps;
    });
    assert.deepEqual(results[1], results[0]);
  }
  const total = settled.reduce((a, b) => a + b);
  assert.ok(total > 30000, String(total));
});

test('late overrides, direct calls and derived events use the ordinary update', () => {
  const w = world();
  w.context.plain = { ...state(), log: [], _realX: 1, _x: 1, _jumpCount: 0, _moveType: 0, _moveRouteForcing: false, _locked: false, _trigger: 0,
    _isEmfCharacter: false, _spinCount: 0, _customFrameAnimation: null, _target: undefined, _targetX: null, _isAlwaysUpdateMovement: null };
  const settled = () => w.run('PMJS.omoriSettledEvents.diagnostics().settled');
  w.run('$gameMap._events = [new Game_Event(plain)]; $gameMap.updateEvents()');
  assert.equal(settled(), 1);
  w.run('$gameMap._events[0].update()');
  assert.equal(settled(), 1);
  w.run('function Prefab() {} Prefab.prototype = Object.create(Game_Event.prototype); var p = Object.assign(new Prefab(), plain); $gameMap._events = [p]; $gameMap.updateEvents()');
  assert.equal(settled(), 1);
  w.run('$gameMap._events = [new Game_Event(plain)]; event.updateAlert = function() { this.log.push("late"); }; $gameMap.updateEvents()');
  assert.equal(settled(), 1);
  assert.ok(w.run('$gameMap._events[0].log').includes('late'));
});

test('a map whose region grid is replaced is checked again for slippery cells', () => {
  const w = world();
  w.run('$gameMap.updateEvents()');
  assert.equal(w.run('PMJS.omoriSettledEvents.diagnostics().slippery'), false);
  w.run('$gameMap._regions = [[0, 10]]; $gameMap.updateEvents()');
  assert.equal(w.run('PMJS.omoriSettledEvents.diagnostics().slippery'), true);
});

test('unknown sources keep the ordinary update', () => {
  for (const options of [{ mismatch: { method: 'x' } }, { reviewed: false }]) {
    const w = world(options);
    assert.equal(w.refused.length, 1);
    assert.equal(w.run('PMJS.omoriSettledEvents'), undefined);
  }
  const w = world({ mods: { valid: false } });
  w.context.plain = state();
  w.run('$gameMap._events = [new Game_Event(plain)]; $gameMap.updateEvents()');
  assert.equal(w.run('PMJS.omoriSettledEvents.diagnostics().settled'), 0);
});
