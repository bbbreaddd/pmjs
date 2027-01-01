'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../../../patches/omori/event-updates.js'), 'utf8');

function fixture(directTerrain = false, configure = () => {}) {
  const context = vm.createContext({
    PMJS: {
      omoriSearchQualification: { reviewedEventData: map => map.reviewed },
      plugins: { yedReflectionSprites: { canSkipEmptyModels: map => !map._reflection.length } },
      phases: { on(_phase, _id, callback) { callback(); } },
      optimizations: { register() {}, isEnabled: () => true, refuse() {} },
      methods: { matchesSource: method => typeof method === 'function' }
    }
  });
  vm.runInContext(`
    function Game_CharacterBase() {}
    function Game_Character() {}
    function Game_Event() {}
    function Game_Map() {
      this._events = [];
      this._reflection = [];
      this.reviewed = true;
    }
    Game_Character.prototype = Object.create(Game_CharacterBase.prototype);
    Game_Event.prototype = Object.create(Game_Character.prototype);
    var event = Game_Event.prototype, map = Game_Map.prototype, base = Game_CharacterBase.prototype;
    var Yanfly = { ECP: {}, MoveRoute: {}, Stop: {}, Slip: {}, Param: { SlipSpeed: 5 } };
    var ModernAlgebra = { EMF: {} }, _TDS_ = { CharacterMovementGraphics: {}, OmoriBASE: {} };
    var methods = { event, map, base, character: Game_Character.prototype,
      ecp: Yanfly.ECP, routes: Yanfly.MoveRoute, stop: Yanfly.Stop, slip: Yanfly.Slip,
      emf: ModernAlgebra.EMF, graphics: _TDS_.CharacterMovementGraphics, omori: _TDS_.OmoriBASE };
  `, context);
  const expected = vm.runInContext('(' + source.match(/var expected = (\{[\s\S]*?\n    \});/)[1] + ')', context);
  for (const [group, names] of Object.entries(expected)) {
    for (const name of Object.keys(names)) context.methods[group][name] = function() {};
  }
  vm.runInContext(`
    var $gameMap = new Game_Map();
    var guestUpdates = 0;
    map.updateEvents = function() { for (var model of this._events) model.update(); };
    base.updateAnimationCount = function() { if (this._stepAnime) this._animationCount++; };
    base.animationWait = function() {
      this.waitChecks++;
      return (9 - ($gameMap.ice ? Yanfly.Param.SlipSpeed : this._moveSpeed)) * 3;
    };
    event.updatePattern = function() { this._pattern++; };
    base.updateAnimation = function() {
      this.updateAnimationCount();
      if (this._animationCount >= this.animationWait()) {
        this.updatePattern();
        this._animationCount = 0;
      }
    };
    event.updateAlert = function() {
      if (!this._erased) {
        this._alertLock--;
        this.alertConditions();
      }
    };
    event.update = function() {
      guestUpdates++;
      this._stopCount++;
      this.updateAnimation();
      this.updateMovementGraphics();
      this.updateParallel();
      this.updateAlert();
    };
    base.updateMovementGraphics = function() { this.updateToast(); };
    base.updateToast = function() {
      var actor = this.movementGraphicsSource();
      if (actor && actor.toasted) this._stepAnime = true;
    };
    var model = Object.assign(new Game_Event(), {
      _moveType: 0, _isAlwaysUpdateMovement: null, _x: 1, _y: 2, _realX: 1, _realY: 2,
      _stopCount: 2, _alertLock: 5, _moveSpeed: 3, _stepAnime: true, _animationCount: 10,
      _pattern: 0, _chaseRange: 0, _fleeRange: 0, _staggerCount: 0, reflections: [], waitChecks: 0
    });
    $gameMap._events.push(model);
  `, context);
  if (directTerrain) vm.runInContext(`
    function Game_Unit() {}
    Game_Unit.prototype.inBattle = function() { return this._inBattle; };
    var $gameParty = new Game_Unit(), $dataTilesets = [{slippery: []}];
    var YED_TiledParameters = {'Half-tile movement': 'false'};
    Yanfly.Param.SlipRegion = 10;
    Yanfly.Param.SlipFrame = 2;
    Array.prototype.contains = function(value) { return this.indexOf(value) >= 0; };
    Object.defineProperties(map, {
      tiledData: {get() { return this._tiles; }},
      currentMapLevel: {configurable: true, get() { return this._level; }}
    });
    map.isHalfTile = function() { return false; };
    map.tileset = function() { return $dataTilesets[this._tilesetId]; };
    map.tilesetFlags = map.terrainTag = map.layeredTiles = map.tileId = function() {};
    Object.assign($gameMap, {_tilesetId: 0, _level: 0, _tiles: {width: 4, height: 4},
      _regions: [Array(16).fill(0), Array(16).fill(0)]});
    Object.assign(model, {_stepAnime: false, _pattern: 1, _originalPattern: 1, _animationCount: 0});
    var countCalls = 0;
    base.hasStepAnime = function() { return this._stepAnime; };
    base.updateAnimationCount = function() {
      countCalls++;
      if (this.hasStepAnime() || !this.isOriginalPattern()) this._animationCount++;
    };
    event.isOriginalPattern = function() { return this.pattern() === this._originalPattern; };
    base.pattern = function() {
      return $gameMap._regions[$gameMap._level][this._x + 4 * this._y] === 10 ? 2 : this._pattern;
    };
  `, context);
  configure(context);
  vm.runInContext(source, context);
  return context;
}

test('settled events preserve clocks and use the live animation wait on the first possible tick', () => {
  const c = fixture();
  c.$gameMap.updateEvents();
  assert.equal(c.guestUpdates, 0);
  assert.equal(c.model._stopCount, 3);
  assert.equal(c.model._alertLock, 4);
  assert.equal(c.model._animationCount, 11);
  assert.equal(c.model.waitChecks, 0);

  c.$gameMap.ice = true;
  c.$gameMap.updateEvents();
  assert.equal(c.model._animationCount, 0);
  assert.equal(c.model._pattern, 1);
  assert.equal(c.model.waitChecks, 1);
  assert.equal(c.PMJS.omoriSettledEventUpdates.diagnostics().updates, 2);
});

test('active movement targets, live reflections and late hooks run the ordinary update', () => {
  const c = fixture();
  c.$gameMap.updateEvents();
  c.model._targetX = 0;
  c.$gameMap.updateEvents();
  delete c.model._targetX;
  c.$gameMap._reflection.push({});
  c.$gameMap.updateEvents();
  c.$gameMap._reflection.length = 0;
  c.model.updateParallel = function() { this.custom = true; };
  c.$gameMap.updateEvents();
  assert.equal(c.guestUpdates, 3);
  assert.equal(c.model.custom, true);
});

test('stationary events can start a chase, flee or recover from a stagger', () => {
  const c = fixture();
  c.$gameMap.updateEvents();
  c.model._chaseRange = 3;
  c.$gameMap.updateEvents();
  c.model._chaseRange = 0;
  c.model._fleeRange = 4;
  c.$gameMap.updateEvents();
  c.model._fleeRange = 0;
  c.model._staggerCount = 2;
  c.$gameMap.updateEvents();
  assert.equal(c.guestUpdates, 3);
});

test('an alert hook installed after admission runs in the ordinary event update', () => {
  const c = fixture();
  c.$gameMap.updateEvents();
  c.model.alertConditions = function() { this.checkedAlert = true; };
  c.$gameMap.updateEvents();
  assert.equal(c.guestUpdates, 1);
  assert.equal(c.model.checkedAlert, true);
  assert.equal(c.model._alertLock, 3);
});

test('outside the map scope and on unread scripts, authored event updates remain live', () => {
  const c = fixture();
  c.model.update();
  c.$gameMap.reviewed = false;
  c.$gameMap.updateEvents();
  assert.equal(c.guestUpdates, 2);
});

test('settled parallel events run commands before updating the alert and return clocks', () => {
  const c = fixture(false, context => vm.runInContext(`
    var order = [];
    model._interpreter = {};
    model._trigger = 4;
    event.updateParallel = function() {
      order.push(['parallel', this._stopCount, this._animationCount]);
      this._alertLock = 10;
      this._returnPhase = true;
    };
    event.updateAlert = function() { order.push('alert'); this._alertLock--; };
    event.updateReturnPhase = function() { order.push(this._returnPhase); };
  `, context));
  c.$gameMap.updateEvents();
  assert.equal(c.guestUpdates, 0);
  assert.equal(c.model._alertLock, 9);
  assert.equal(JSON.stringify(c.order), '[["parallel",3,11],"alert",true]');
});

test('a late movement graphics source keeps authored toast updates live', () => {
  const c = fixture();
  c.model._stepAnime = false;
  c.$gameMap.updateEvents();
  assert.equal(c.guestUpdates, 0);
  c.model.movementGraphicsSource = () => ({ toasted: true });
  c.$gameMap.updateEvents();
  assert.equal(c.guestUpdates, 1);
  assert.equal(c.model._stepAnime, true);
});

test('direct settled animation reads changed region cells and uses the live map level', () => {
  const c = fixture(true);
  c.$gameMap.updateEvents();
  assert.equal(c.model._animationCount, 0);
  c.$gameMap._regions[0][9] = 10;
  c.$gameMap.updateEvents();
  assert.equal(c.model._animationCount, 1);
  c.$gameMap._level = 1;
  c.$gameMap.updateEvents();
  assert.equal(c.model._animationCount, 1);
  assert.equal(c.PMJS.omoriSettledEventUpdates.diagnostics().directCounts, 3);
  assert.equal(c.countCalls, 0);
  c.model.pattern = () => 2;
  c.$gameMap.updateEvents();
  assert.equal(c.model._animationCount, 2);
  assert.equal(c.countCalls, 1);
});

test('settled animation follows live map-level variables and their datastore replacement', () => {
  const c = fixture(true, context => vm.runInContext(`
    function Game_Variables() { this._data = []; }
    Game_Variables.prototype.value = function(id) { return this._data[id] || 0; };
    var $gameVariables = new Game_Variables();
    YED_TiledParameters['Map Level Variable'] = '26';
    Object.defineProperty(map, 'currentMapLevel', {
      get() { return $gameVariables.value(Number(YED_TiledParameters['Map Level Variable'])); }
    });
    $gameMap._regions[1][9] = 10;
  `, context));
  c.$gameMap.updateEvents();
  assert.equal(c.model._animationCount, 0);
  c.$gameVariables._data[26] = 1;
  c.$gameMap.updateEvents();
  assert.equal(c.model._animationCount, 1);
  c.$gameVariables._data = [];
  c.$gameMap.updateEvents();
  assert.equal(c.model._animationCount, 1);
  assert.equal(c.countCalls, 0);
});
