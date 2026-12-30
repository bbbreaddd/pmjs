'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { loadPmjsRuntime, runModule } = require('./helpers/runtime-context.cjs');

function fixture({ disabled = false, unknown = false, install = true } = {}) {
  const callbacks = [];
  const context = vm.createContext({ PMJS: {
    phases: { on(phase, key, callback) { callbacks.push(callback); } },
    methods: { matchesSource() { return !unknown; } },
    optimizations: { isEnabled() { return !disabled; } }
  } });
  vm.runInContext(`
    function Sprite() {}
    Sprite.prototype.synchronizeHorrorFiltersWithSource = function() {
      if (this._horrorFiltersSource) this.sourceUpdates = (this.sourceUpdates || 0) + 1;
    };
    Sprite.prototype.updateHorrorNoise = function() { this.noiseUpdates = (this.noiseUpdates || 0) + 1; };
    Sprite.prototype.updateHorrorGlitch = function() {};
    Sprite.prototype.updateHorrorTV = function() {};
    Sprite.prototype.updateHorrorEffects = function() {
      if (this._horrorFilters.noiseFilter) this.updateHorrorNoise();
    };
    var Olivia = { HorrorEffects: { ___Sprite_update___: function() {
      for (var child of this.children) if (child.update) child.update();
    } } };
    Sprite.prototype.update = function() {
      this.synchronizeHorrorFiltersWithSource();
      Olivia.HorrorEffects.___Sprite_update___.call(this);
      this.updateHorrorEffects();
    };
    function Sprite_Base() {
      this.children = []; this._hiding = true; this.visible = false; this.layerId = -1;
      this._animationSprites = []; this._horrorFilters = {}; this._horrorFiltersSource = null;
    }
    Sprite_Base.prototype = Object.create(Sprite.prototype);
    Sprite_Base.prototype.updateVisibility = function() { this.visible = !this._hiding; };
    Sprite_Base.prototype.updateAnimationSprites = function() {
      for (var item of this._animationSprites) item.ticks++;
    };
    Sprite_Base.prototype.update = function() {
      Sprite.prototype.update.call(this); this.updateVisibility(); this.updateAnimationSprites();
    };
    Sprite_Base.prototype.startAnimation = function(animation) {
      this.parent.addChild(animation); this._animationSprites.push(animation);
    };
    function Tilemap() {
      this.animationCount = 0; this.animationFrame = 0; this.touches = 0;
      this._priorityTiles = [new Sprite_Base(), new Sprite_Base()];
      this.children = this._priorityTiles.slice();
      this.bitmaps = [{ touch: () => this.touches++ }];
    }
    Tilemap.prototype.update = function() {
      this.animationCount++; this.animationFrame = Math.floor(this.animationCount / 30);
      var length = this.children.length;
      for (var i = 0; i < length; i++) if (this.children[i] && this.children[i].update) this.children[i].update();
      for (var j = 0; j < this.bitmaps.length; j++) if (this.bitmaps[j]) this.bitmaps[j].touch();
    };
  `, context);
  const original = context.Tilemap.prototype.update;
  vm.runInContext(fs.readFileSync(require.resolve('../js/pmjs-plugins/yed/priority-updates.js'), 'utf8'), context);
  if (install) callbacks[0]();
  return { context, map: new context.Tilemap(), original };
}

function parkPool(context, map) {
  context.PIXI = { Container: class {
    constructor() { this.children = []; }
    addChild(child) { if (child.parent) child.parent.removeChild(child); this.children.push(child); child.parent = this; }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; }
  } };
  map.addChild = context.PIXI.Container.prototype.addChild;
  map.removeChild = context.PIXI.Container.prototype.removeChild;
  for (const child of map.children) child.parent = map;
  vm.runInContext(fs.readFileSync(require.resolve('../js/pmjs-plugins/yed/retained-tiles.js'), 'utf8'), context);
  context.PMJS.yedRetainedTiles.deferPriorityTiles(map);
}

test('inactive priority sprites retain state, children and bitmap servicing', () => {
  const reference = fixture({ install: false }), candidate = fixture();
  const children = candidate.map.children.slice();
  for (let i = 0; i < 40; i++) { reference.map.update(); candidate.map.update(); }
  assert.equal(candidate.context.PMJS.yedPriorityUpdates.diagnostics().skipped, 80);
  assert.equal(candidate.map.animationCount, reference.map.animationCount);
  assert.equal(candidate.map.animationFrame, reference.map.animationFrame);
  assert.equal(candidate.map.touches, reference.map.touches);
  assert.deepEqual(candidate.map.children, children);
  assert.equal(candidate.map.children[0].visible, false);
});

test('priority reuse, animations, children, filter sources and active effects keep updates', () => {
  const { context, map } = fixture();
  const child = map.children[0];
  child.layerId = 1; child._hiding = false; map.update();
  assert.equal(child.visible, true);
  child.layerId = -1; child._hiding = true; map.update();
  assert.equal(child.visible, false);
  child._animationSprites.push({ ticks: 0 }); map.update();
  assert.equal(child._animationSprites[0].ticks, 1);
  child._animationSprites.length = 0;
  let updates = 0; child.children.push({ update() { updates++; } }); map.update();
  assert.equal(updates, 1); child.children.length = 0;
  child._horrorFiltersSource = {}; map.update(); assert.equal(child.sourceUpdates, 1);
  child._horrorFiltersSource = null; child._horrorFilters.noiseFilter = {}; map.update();
  assert.equal(child.noiseUpdates, 1);
  child._horrorFilters = {};
  const before = context.PMJS.yedPriorityUpdates.diagnostics().skipped; map.update();
  assert.equal(context.PMJS.yedPriorityUpdates.diagnostics().skipped, before + 2);
});

test('instance and later prototype overrides retain their callbacks', () => {
  const { context, map } = fixture();
  let count = 0;
  map.children[0].updateAnimationSprites = () => count++;
  map.update(); assert.equal(count, 1);
  context.Olivia.HorrorEffects.___Sprite_update___ = function() { count++; };
  map.update(); assert.equal(count, 4);
});

test('pool replacement and malformed entries preserve ordinary children', () => {
  const { context, map } = fixture();
  map._priorityTiles = [null, map.children[0]];
  let count = 0; map.children.push({ update() { count++; } });
  map.update(); assert.equal(count, 1);
  assert.equal(context.PMJS.yedPriorityUpdates.diagnostics().skipped, 1);
});

test('replacement effect namespace keeps the new delegated behavior', () => {
  const { context, map } = fixture();
  let updates = 0;
  context.Olivia.HorrorEffects = { ___Sprite_update___() { updates++; } };
  map.update();
  assert.equal(updates, 2);
  assert.equal(context.PMJS.yedPriorityUpdates.diagnostics().skipped, 0);
});

test('unknown compositions and disabled painting do not replace update', () => {
  for (const options of [{ disabled: true }, { unknown: true }]) {
    const { context, original } = fixture(options);
    assert.equal(context.Tilemap.prototype.update, original);
    assert.equal(context.PMJS.yedPriorityUpdates.diagnostics().installed, false);
  }
});

test('only reviewed inactive pool callbacks can be parked', () => {
  const { context, map } = fixture();
  const child = map.children[0], api = context.PMJS.yedPriorityUpdates;
  assert.equal(api.canDefer(child), true);
  child.updateAnimationSprites = () => {};
  assert.equal(api.canDefer(child), false);
  delete child.updateAnimationSprites;
  child._animationSprites.push({ ticks: 0 });
  assert.equal(api.canDefer(child), false);
  child._animationSprites.length = 0;
  context.Olivia.HorrorEffects.___Sprite_update___ = () => {};
  assert.equal(api.canDefer(child), false);
});

test('later shared callback changes restore a parked pool before ordinary traversal', () => {
  const { context, map } = fixture();
  parkPool(context, map);
  assert.equal(map.children.length, 1);
  assert.equal(map.children[0].children.length, 2);
  let callbacks = 0;
  context.Sprite_Base.prototype.updateAnimationSprites = () => callbacks++;
  map.update();
  assert.equal(callbacks, 2);
  assert.ok(map._priorityTiles.every(sprite => sprite.parent === map));
  map.update(); assert.equal(callbacks, 4);
});

test('later per-instance callbacks and effects restore only affected parked sprites', () => {
 for(const kind of ['callback','animation','child','source','effect']) {
  const { context, map } = fixture();
  parkPool(context, map);
  const child=map._priorityTiles[0],other=map._priorityTiles[1];let callbacks=0;
  if(kind==='callback')child.updateAnimationSprites=()=>callbacks++;
  if(kind==='animation')child._animationSprites.push({ticks:0});
  if(kind==='child')child.children.push({update(){callbacks++;}});
  if(kind==='source')child._horrorFiltersSource={};
  if(kind==='effect')child._horrorFilters.noiseFilter={};
  map.update();
  assert.equal(child.parent,map,kind);
  assert.notEqual(other.parent,map,kind);
  if(kind==='callback'||kind==='child')assert.equal(callbacks,1,kind);
  if(kind==='animation')assert.equal(child._animationSprites[0].ticks,1);
  if(kind==='source')assert.equal(child.sourceUpdates,1);
  if(kind==='effect')assert.equal(child.noiseUpdates,1);
 }
});

test('an animation started on a parked sprite uses its visible tilemap parent', () => {
 const {context,map}=fixture();
 parkPool(context, map);
 const child=map._priorityTiles[0],animation={ticks:0};
 child.startAnimation(animation);
 assert.equal(child.parent,map);
 assert.equal(animation.parent,map);
});

function poolFixture({ priority = false, qualified = true } = {}) {
  let allocations = 0;
  const parameters = { 'Priority Tiles Limit': '4', 'Z - Player': '3' }, validity = { valid: true };
  function Sprite() { this.spriteId = Sprite._counter++; allocations++; }
  Sprite._counter = 10;
  Sprite.prototype.hide = function() { this.visible = false; };
  function Tilemap() {}
  Tilemap.prototype.initialize = function() { this._createPriorityTiles(); };
  function Tiled() {
    this.children = [];
    this.tiledData = { layers: [{ type: 'tilelayer', properties: { priority: '1', zIndex: priority ? '3' : '1' } }] };
    this._priorityTiles = [];
    Tilemap.prototype.initialize.call(this);
  }
  Tiled.prototype = Object.create(Tilemap.prototype);
  Tiled.prototype.addChild = function(sprite) { this.children.push(sprite); sprite.parent = this; };
  Tiled.prototype._createPriorityTiles = function() {
    for (let index = 0; index < parseInt(parameters['Priority Tiles Limit']); index++) {
      const sprite = new Sprite();
      sprite.z = sprite.zIndex = parseInt(parameters['Z - Player']);
      sprite.layerId = -1;
      sprite.hide();this.addChild(sprite);this._priorityTiles.push(sprite);
    }
  };
  Tiled.prototype._isPriorityTile = function() {};
  Tiled.prototype._getPriority = function() {};
  Tiled.prototype._getZIndex = function() {};
  const context = loadPmjsRuntime({ Sprite, Sprite_Base: Sprite, Tilemap,
    PluginManager: { parameters: () => parameters }, PMJS: {
      methods: { matchesSource: () => qualified },
      optimizations: { isEnabled: () => true }, phases: { on() {} }
    } }, []);
  runModule(context, 'js/pmjs-plugins/yed/priority-updates.js');
  const policy = context.PMJS.yedPriorityUpdates.deferCreation(() => validity.valid);
  return { context, Tiled, Sprite, parameters, validity, policy, allocations: () => allocations };
}

test('zero-demand pools reserve IDs and grow before changed demand is painted', () => {
  const h = poolFixture(), map = new h.Tiled();
  assert.equal(map._priorityTiles.length, 0);assert.equal(h.allocations(), 0);assert.equal(h.Sprite._counter, 14);
  const character = new h.Sprite();assert.equal(character.spriteId, 14);
  map.tiledData.layers[0].properties.zIndex = '3';
  assert.deepEqual(map._priorityTiles.map(sprite => sprite.spriteId), [10,11,12,13]);
  assert.equal(h.allocations(), 5);assert.equal(h.Sprite._counter, 15);
  assert.equal(h.policy.diagnostics().grown, 1);
});
test('deferred pools preserve original size, Z and IDs when plugin parameters change', () => {
  const h = poolFixture(), map = new h.Tiled(), character = new h.Sprite();
  h.parameters['Priority Tiles Limit'] = '8';h.parameters['Z - Player'] = '6';
  map.tiledData.layers[0].properties.zIndex = '6';
  const pool = map._priorityTiles;
  assert.equal(pool.length, 4);assert.ok(pool.every(sprite => sprite.z === 3 && sprite.zIndex === 3));
  assert.deepEqual(pool.map(sprite => sprite.spriteId), [10,11,12,13]);
  assert.ok(pool.every(sprite => sprite.spriteId !== character.spriteId));
  assert.equal(h.Sprite._counter, 15);
  map._createPriorityTiles();
  assert.equal(pool.length, 12);assert.ok(pool.slice(4).every(sprite => sprite.z === 6));
  assert.equal(new Set(pool.map(sprite => sprite.spriteId)).size, 12);
});
test('pool demand, method changes, source invalidation and replacement retain ordinary ownership', () => {
  for (const mutate of [
    map => map.tiledData.layers.push({type:'objectgroup',objects:[{visible:true,gid:1}]}),
    map => { map._isPriorityTile = function foreign() {}; }
  ]) {
    const h = poolFixture(), map = new h.Tiled();mutate(map);
    assert.equal(map._priorityTiles.length, 4);assert.equal(h.allocations(), 4);
  }
  const h = poolFixture(), map = new h.Tiled();h.validity.valid = false;
  assert.equal(map._priorityTiles.length, 4);
  const other = poolFixture(), replaced = new other.Tiled(), pool = [];
  replaced._priorityTiles = pool;assert.equal(replaced._priorityTiles, pool);assert.equal(other.allocations(), 0);
});
test('priority-bearing maps and unrecognized pool producers keep eager construction', () => {
  for (const options of [{priority:true},{qualified:false}]) {
    const h = poolFixture(options), map = new h.Tiled();
    assert.equal(map._priorityTiles.length, 4);assert.equal(h.allocations(), 4);
  }
});

test('indexed priority sprites consume reserved IDs on demand and retain ownership on fallback', () => {
  const h = poolFixture({ priority: true });
  const map = new h.Tiled();
  map._pmjsIndexedPaintLoops = true;
  const pool = map._priorityTiles;
  const ensure = h.context.PMJS.yedPriorityUpdates.ensureCapacity;
  const character = new h.Sprite();
  assert.equal(character.spriteId, 14);
  assert.equal(pool.length, 0);
  ensure(map, 1);
  const first = pool[0];
  ensure(map, 2);
  assert.deepEqual(pool.map(sprite => sprite.spriteId), [10, 11]);
  h.validity.valid = false;
  assert.equal(map._priorityTiles, pool);
  assert.equal(pool[0], first);
  assert.deepEqual(pool.map(sprite => sprite.spriteId), [10, 11, 12, 13]);
  assert.deepEqual(map.children, pool);
  assert.equal(h.Sprite._counter, 15);
});

test('indexed priority growth stops at the original limit even when more tiles appear', () => {
  const h = poolFixture({ priority: true });
  const map = new h.Tiled();
  map._pmjsIndexedPaintLoops = true;
  for (const count of [1, 5, 6]) h.context.PMJS.yedPriorityUpdates.ensureCapacity(map, count);
  assert.deepEqual(map._priorityTiles.map(sprite => sprite.spriteId), [10, 11, 12, 13]);
  assert.equal(h.allocations(), 4);
  assert.equal(new h.Sprite().spriteId, 14);
});

test('a visible priority tile updates only while its update has something to do', () => {
  const { map } = fixture();
  const [tile, hidden] = map._priorityTiles;
  let calls = 0;
  tile.layerId = 3; tile._hiding = false; tile.visible = true;
  const run = () => map.update();
  run();
  assert.equal(tile.visible, true);
  tile.visible = false; run();
  assert.equal(tile.visible, true, 'the ordinary update shows the tile again');
  tile._hiding = true; run();
  assert.equal(tile.visible, false);
  tile._hiding = false; run();
  const animation = { ticks: 0 };
  tile._animationSprites.push(animation); run(); run();
  assert.equal(animation.ticks, 2);
  tile._animationSprites.length = 0;
  tile._horrorFilters.noiseFilter = {}; run();
  assert.equal(tile.noiseUpdates, 1);
  tile._horrorFilters.noiseFilter = null;
  tile._horrorFiltersSource = {}; run();
  assert.equal(tile.sourceUpdates, 1);
  tile._horrorFiltersSource = null;
  tile.children.push({ update() { calls++; } }); run();
  assert.equal(calls, 1);
  tile.children.length = 0;
  tile.update = function() { calls++; }; run();
  assert.equal(calls, 2);
  assert.equal(hidden.visible, false);
});

test('quiet visible priority tiles are skipped', () => {
  const { context, map } = fixture();
  const tile = map._priorityTiles[0];
  tile.layerId = 3; tile._hiding = false; tile.visible = true;
  map.update();
  const { skipped, ordinary } = context.PMJS.yedPriorityUpdates.diagnostics();
  assert.deepEqual([skipped, ordinary], [2, 0]);
});
