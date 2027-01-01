'use strict';

const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const test = require('node:test');

const source = readFileSync(require.resolve('../../../patches/omori/idle-map-queries.js'), 'utf8');

function boot() {
  const context = vm.createContext({});
  vm.runInContext(`
    let install, touchCalls = 0, encounterCalls = 0, iceSteps = 0;
    const PMJS = {
      optimizations: { register() {}, isEnabled() { return true; } },
      phases: { on(phase, id, callback) { install = callback; } },
      omori: { sourceIdentity() { return {reviewed: true}; } },
      omoriSearchQualification: { reviewedEventData() { return true; } },
      methods: { matchesSource(method) { return typeof method === 'function'; } }
    };
    function Game_Player() { this._vehicleType = 'walk'; this._encounterCount = 20; }
    Game_Player.prototype.canMove = function() { return !$gameMap.isEventRunning(); };
    Game_Player.prototype.executeEncounter = function() {
      encounterCalls++;
      return !$gameMap.isEventRunning() && this._encounterCount <= 0;
    };
    Game_Player.prototype.isMoving = function() { return this.moving; };
    Game_Player.prototype.onSlipperyFloor = function() { return $gameMap.isSlippery(); };
    Game_Player.prototype.updateSlippery = function() {
      if ($gameMap.isEventRunning()) return;
      if (this.onSlipperyFloor() && !this.isMoving()) iceSteps++;
    };
    function Scene_Map() { this._touchCount = 0; }
    Scene_Map.prototype.isActive = function() { return true; };
    Scene_Map.prototype.isMapTouchOk = function() { return this.isActive() && $gamePlayer.canMove(); };
    Scene_Map.prototype.processMapTouch = function() {
      touchCalls++;
      if (TouchInput.isTriggered()) $gameTemp._destinationX = 2;
    };
    Scene_Map.prototype.updateDestination = function() {
      if (this.isMapTouchOk()) this.processMapTouch();
      else { $gameTemp.clearDestination(); this._touchCount = 0; }
    };
    function Game_Interpreter() { this._list = null; }
    Game_Interpreter.prototype.isRunning = function() { return !!this._list; };
    function Game_Event() {}
    Game_Event.prototype.isStarting = function() { return this._starting; };
    function Game_Map() { this._events = []; this._interpreter = new Game_Interpreter(); }
    Game_Map.prototype.events = function() { return this._events.filter(Boolean); };
    Game_Map.prototype.isAnyEventStarting = function() { return this.events().some(e => e.isStarting()); };
    Game_Map.prototype.isEventRunning = function() { return this._interpreter.isRunning() || this.isAnyEventStarting(); };
    Game_Map.prototype.isSlippery = function() { return this.ice; };
    function Game_Temp() { this.clearDestination(); }
    Game_Temp.prototype.clearDestination = function() { this._destinationX = this._destinationY = null; };
    const touched = {triggered: false};
    const TouchInput = {isTriggered() { return touched.triggered; }, isCancelled() { return false; }};
    var _TDS_ = {MapCharacterTag: {Game_Player_canMove() {}}};
    const Yanfly = {Stop: {Game_Player_canMove() {}}, RCE: {Game_Player_canMove() {}}};
    var $gameMap = new Game_Map(), $gameTemp = new Game_Temp(), $gamePlayer = new Game_Player();
    const scene = new Scene_Map();
  `, context);
  vm.runInContext(source, context);
  vm.runInContext('install()', context);
  return js => vm.runInContext(js, context);
}

test('an idle touch poll skips the query and retains active touches and destinations', () => {
  const run = boot();
  assert.equal(run('scene.updateDestination(); touchCalls'), 0);
  assert.equal(run('touched.triggered = true; scene.updateDestination(); $gameTemp._destinationX'), 2);
  assert.equal(run(`
    touched.triggered = false;
    $gameMap._interpreter._list = [];
    scene.updateDestination();
    $gameTemp._destinationX
  `), null);
  assert.equal(run('PMJS.omoriIdleMapQueries.diagnostics().touch'), 1);
});

test('due encounters and a changed event query use the ordinary encounter method', () => {
  const run = boot();
  assert.equal(run('$gamePlayer.executeEncounter()'), false);
  assert.equal(run('encounterCalls'), 0);
  assert.equal(run('$gamePlayer._encounterCount = 0; $gamePlayer.executeEncounter()'), true);
  assert.equal(run(`
    $gamePlayer._encounterCount = 20;
    $gameMap.isEventRunning = () => true;
    $gamePlayer.executeEncounter()
  `), false);
  assert.equal(run('encounterCalls'), 2);
});

test('automatic ice steps wait for the active movement to finish', () => {
  const run = boot();
  assert.equal(run(`
    $gameMap.ice = true;
    $gamePlayer.moving = true;
    $gamePlayer.updateSlippery();
    iceSteps
  `), 0);
  assert.equal(run('PMJS.omoriIdleMapQueries.diagnostics().sliding'), 1);
  assert.equal(run('$gamePlayer.moving = false; $gamePlayer.updateSlippery(); iceSteps'), 1);
  assert.equal(run('$gameMap._interpreter._list = []; $gamePlayer.updateSlippery(); iceSteps'), 1);
});
