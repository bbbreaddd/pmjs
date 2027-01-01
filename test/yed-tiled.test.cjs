'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const crypto = require('node:crypto');
const runtime = path.resolve(__dirname, '..');
const adapter = fs.readFileSync(path.join(runtime, 'js/pmjs-plugins/yed/tiled.js'), 'utf8');
const methodNames = [...adapter.matchAll(/^    ([\w]+): '[a-f0-9]{64}'/gm)].map(match => match[1]);

test('native preparation accepts retained work once and preserves guest fallback', () => {
  function Tilemap() {}
  const context = vm.createContext({ Tilemap, nativeTileRebuilds: 0 });
  vm.runInContext(fs.readFileSync(path.join(runtime, 'js/pmjs-mv/render-prepare.js'), 'utf8'), context);
  const node = new Tilemap();
  const calls = [];
  Object.assign(node, {
    origin: { x: 3, y: 2 }, _margin: 0, _tileWidth: 16, _tileHeight: 16,
    _needsRepaint: true,
    _pmjsPrepareTiles() { calls.push('retained'); return true; },
    _updateLayerPositions() { calls.push('position'); },
    _paintAllTiles() { calls.push('paint'); },
    _sortChildren() { calls.push('sort'); }
  });
  context.prepareNativeMvSceneNode(node);
  assert.deepEqual(calls, ['retained']);
  assert.equal(context.nativeTileRebuilds, 0);
  node._pmjsPrepareTiles = () => false;
  context.prepareNativeMvSceneNode(node);
  assert.deepEqual(calls, ['retained', 'position', 'paint', 'sort']);
  assert.equal(context.nativeTileRebuilds, 1);
});

function fixture(options = {}) {
  function Guest() { this.calls = []; this.origin = { x: 2, y: 3 }; this._tileWidth = this._tileHeight = 16; }
  Guest.prototype = Object.fromEntries(methodNames.map(name => [name,
    new Function('this.calls.push(' + JSON.stringify(name) + ');')]));
  Guest.prototype.constructor = Guest;
  if (options.orderedChildren) {
    Guest.prototype._compareChildOrder = function(a, b) {
      return (a.z || 0) === (b.z || 0) ?
        ((a.y || 0) === (b.y || 0) ?
          (a.priority || 0) - (b.priority || 0) || a.spriteId - b.spriteId : (a.y || 0) - (b.y || 0)) :
        (a.z || 0) - (b.z || 0);
    };
    Guest.prototype._sortChildren = function() {
      this.calls.push('_sortChildren');
      this.children.sort(this._compareChildOrder.bind(this));
    };
  }
  if (options.deferredPool) {
    Guest.prototype._createPriorityTiles = function() {
      this._priorityTiles = [{ layerId: -1, _hiding: true }, { layerId: -1, _hiding: true }];
      this.children = this._priorityTiles.slice();
      for (const child of this.children) child.parent = this;
      this._priorityTilesCount = 0;
    };
    Guest.prototype.removeChild = function(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; };
    Guest.prototype.addChild = function(child) { this.children.push(child); child.parent = this; };
    Guest.prototype._paintPriorityTile = function() { this._priorityTiles[this._priorityTilesCount++].layerId = 0; };
  }
  const original = { ...Guest.prototype };
  Object.setPrototypeOf(Guest.prototype, { updateTransform: original.updateTransform });
  delete Guest.prototype.updateTransform;
  let source = adapter;
  for (const name of methodNames) {
    const digest = crypto.createHash('sha256').update(Function.prototype.toString.call(original[name])).digest('hex');
    source = source.replace(new RegExp('(' + name + ": ')[a-f0-9]{64}"), '$1' + digest);
  }
  if (options.unknown) Guest.prototype[options.unknown] = function() { this.calls.push('unknown'); };
  const operations = [];
  const transformPreparations = [];
  const warnings = [];
  const context = { console: { ...console, warn(message) {
    if (message.includes('tilemap.yed-indexed-')) warnings.push(message);
  } },
    __pmjsBuiltinRequire: require, TiledTilemap: Guest,
    pmjsPixiRenderPreflight: { registerTransformPreparation(method, prepare, verify) {
      transformPreparations.push({ method, prepare, verify });
    } },
    Spriteset_Map: function() {}, Game_CharacterBase: function() {}, Game_Map: function() {}, PIXI: { Container: { prototype: {
      updateTransform() { this.calls.push('container'); }
    } } }, PMJS: { maps: {}, yedPriorityUpdates: { canDefer: () => true }, yedRetainedTiles: {
      supported(map) { return map.supported !== false; },
      prepare(map, x, y) { operations.push(['prepare', x, y]); return options.fail !== 'prepare'; },
      paint(map, x, y) { operations.push(['paint', x, y]); return options.fail !== 'paint'; },
      updatePositions(map, x, y) { operations.push(['positions', x, y]); return true; },
      updateAnimation() { operations.push(['animation']); return true; },
      flushAnimation() { operations.push(['flush']); return true; },
      restorePriorityTiles(map) { map.poolRestored = true; },
      invalidate() { operations.push(['invalidate']); }
    } } };
  context.Spriteset_Map.prototype.loadTileset = function() {
    this.contractBeforeLoad = context.PMJS.maps.tiledContract && context.PMJS.maps.tiledContract();
    this.loaded = true;
  };
  if (options.privateConstructor) delete context.TiledTilemap;
  context.PMJS_GAME_CONFIG = { disableOptimizations: options.disabled || [] };
  vm.createContext(context);
  for (const file of ['pmjs-core/config','pmjs-core/optimizations','pmjs-rpgmaker/lifecycle','pmjs-core/methods','pmjs-rpgmaker/plugins']) {
    vm.runInContext(fs.readFileSync(path.join(runtime,'js',file+'.js'),'utf8'),context);
  }

  if (options.realRetained) {
    vm.runInContext(fs.readFileSync(path.join(runtime, 'js/pmjs-plugins/yed/retained-tiles.js'), 'utf8'), context);
    const invalidate = context.PMJS.yedRetainedTiles.invalidate;
    context.PMJS.yedRetainedTiles.invalidate = function(map) { operations.push(['invalidate']); return invalidate(map); };
  }
  if (options.halfTile) {
    context.Game_Map.prototype.isHalfTile = options.halfTile;
    if (options.reviewHalfTile) {
      const digest = crypto.createHash('sha256').update(options.halfTile.toString()).digest('hex');
      source = source.replace('d70c76e7841074447fc5ccd4295d0e2a5fb2a71d8a7bdb1860b15ab93fe5ac0b', digest);
    }
  }
  if (options.mapLevel) {
    const property = vm.runInContext(`({
      get currentMapLevel() {
        const id = parseInt(YED_TiledParameters['Map Level Variable']);
        return id ? $gameVariables.value(id) : this._currentMapLevel;
      },
      set currentMapLevel(value) { this._currentMapLevel = value; }
    })`, context);
    const descriptor = Object.getOwnPropertyDescriptor(property, 'currentMapLevel');
    const owner = Object.create(Object.getPrototypeOf(context.Game_Map.prototype));
    Object.setPrototypeOf(context.Game_Map.prototype, owner);
    Object.defineProperty(owner, 'currentMapLevel', descriptor);
    const hash = crypto.createHash('sha256').update(descriptor.get.toString()).digest('hex');
    source = source.replace('cd9c0d777cfc22b9405f01ae0b87db05fc8bc5d215aa81e858f0cba04439ef27', hash);
  }
  vm.runInContext(source, context);
  context.PMJS.plugins.execute('YED_Tiled', function() {});
  context.PMJS.phases.emit('afterGuestPlugins');
  return { context, Guest, original, operations, warnings, transformPreparations };
}

const painting = 'tilemap.yed-indexed-paint-loops';
const animation = 'tilemap.yed-indexed-animation';

test('reviewed guest producers remain unchanged while retained entry points activate', () => {
  const { Guest, original, operations } = fixture();
  for (const name of ['_paintTile','_paintTilesLayer','_paintObjectLayers']) {
    assert.equal(Guest.prototype[name], original[name]);
  }
  const map = new Guest();
  map._paintAllTiles(4, 5);
  map._updateAnim();
  map.updateTransform();
  assert.deepEqual(operations, [['paint',4,5],['animation'],['prepare',0,0]]);
  assert.deepEqual(map.calls, ['_sortChildren','container']);
});

test('sorted tile children skip the sort and live depth changes restore guest order', () => {
  const { context, Guest } = fixture({ orderedChildren: true });
  const map = new Guest();
  map.children = vm.runInContext('Array.from({length: 40}, (_, spriteId) => ({spriteId}))', context);
  map.updateTransform();
  assert.deepEqual(map.calls, ['container']);

  for (const [key, value] of [['z', -1], ['y', -1], ['priority', -1], ['spriteId', -1]]) {
    const sprite = map.children.pop();
    const previous = sprite[key];
    sprite[key] = value;
    map.children.push(sprite);
    map.calls.length = 0;
    map.updateTransform();
    assert.deepEqual(map.calls, ['_sortChildren', 'container']);
    assert.equal(map.children.shift(), sprite);
    sprite[key] = previous;
    map.children.push(sprite);
  }

  map.children.sort = function(compare) {
    map.calls.push('custom sort');
    return Array.prototype.sort.call(this, compare);
  };
  map.calls.length = 0;
  map.updateTransform();
  assert.deepEqual(map.calls, ['_sortChildren', 'custom sort', 'container']);
});

test('map level variable lookup follows live values, configuration, and parser changes', () => {
  const { context } = fixture({mapLevel: true});
  assert.ok(context.PMJS.plugins.yedMapLevel);
  const map = new context.Game_Map();
  const settings = context.YED_TiledParameters = {'Map Level Variable': '4'};
  const values = {4: 3, 6: 7};
  context.$gameVariables = {value: id => values[id]};
  assert.equal(map.currentMapLevel, 3);
  values[4] = 9;
  assert.equal(map.currentMapLevel, 9);
  settings['Map Level Variable'] = '6';
  assert.equal(map.currentMapLevel, 7);
  context.parseInt = () => 4;
  assert.equal(map.currentMapLevel, 9);
  delete context.parseInt;
  settings['Map Level Variable'] = '0';
  map.currentMapLevel = 1;
  assert.equal(map.currentMapLevel, 1);
});

test('disabled painting leaves guest rendering methods untouched and refuses dependent animation', () => {
  const { context, Guest, original } = fixture({ disabled: [painting] });
  for (const name of methodNames) assert.equal(Guest.prototype[name], original[name]);
  assert.equal(context.PMJS.optimizations.reason(animation), 'refused: requires '+painting);
});

test('hideOnLevel can skip the pool scan until a live layer declares level visibility', () => {
  const { Guest, context } = fixture();
  const map = new Guest();
  const properties = vm.runInContext('({})', context);
  map._layers = [{ layerId: 0 }];
  map.tiledData = { layers: [{ properties }] };
  map.hideOnLevel(0);
  assert.deepEqual(map.calls, []);
  properties.hideOnLevel = 0;
  map.hideOnLevel(0);
  assert.deepEqual(map.calls, ['hideOnLevel']);
});

test('disabled animation preserves guest refresh producer while retaining painting', () => {
  const { Guest, original } = fixture({ disabled: [animation] });
  assert.equal(Guest.prototype._updateAnim, original._updateAnim);
  assert.notEqual(Guest.prototype._paintAllTiles, original._paintAllTiles);
  assert.equal(Guest.prototype._pmjsIndexedAnimation, false);
});

test('unknown method composition refuses both paths', () => {
  const { context, Guest, original } = fixture({ unknown: '_getAnimTileId' });
  assert.equal(Guest.prototype._paintAllTiles, original._paintAllTiles);
  assert.match(context.PMJS.optimizations.reason(painting), /^refused:/);
  assert.match(context.PMJS.optimizations.reason(animation), /^refused:/);
});

test('instance override permanently restores guest behavior and invalidates retained state once', () => {
  const { context, Guest, operations, warnings } = fixture();
  context.PMJS.optimizations.finalize();
  const map = new Guest();
  map._getPriority = function() { return 9; };
  map._paintAllTiles(0,0);
  map._paintAllTiles(0,0);
  assert.deepEqual(map.calls, ['_paintAllTiles','_paintAllTiles']);
  assert.deepEqual(operations, [['invalidate']]);
  assert.equal(map._pmjsIndexedAnimation, false);
  assert.equal(map._needsRepaint, true);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every(line => line.includes('refused for this use: tilemap methods changed after installation')));
  assert.equal(context.PMJS.optimizations.isEnabled(painting), true);
  const other = new Guest();
  other._paintAllTiles(0, 0);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(operations.at(-1), ['paint', 0, 0]);
});

test('the wrapped transform checks live tile data once before preparation', () => {
  const { Guest, context, operations } = fixture();
  const map = new Guest();
  let checks = 0;
  context.PMJS.yedRetainedTiles.supported = value => { checks++; return value.supported !== false; };
  map.updateTransform();
  assert.equal(checks, 1);
  assert.deepEqual(operations, [['prepare', 0, 0]]);
});

test('unsupported instance falls back without invoking retained producer', () => {
  const { Guest, operations, warnings } = fixture();
  const map = new Guest(); map.supported = false;
  map.updateTransform();
  assert.deepEqual(map.calls, ['updateTransform']);
  assert.deepEqual(operations, [['invalidate']]);
  assert.ok(warnings.every(line => line.includes('tilemap data or instance contract unsupported')));
});

test('retained animation data rejection restores the guest update before changing animation state', () => {
  const { Guest, operations } = fixture({ realRetained: true });
  const map = new Guest();
  map._animDuration = { 1: 5 };
  map._animFrame = { 1: 2 };
  map._updateAnim();
  assert.deepEqual(map.calls, ['_updateAnim']);
  assert.deepEqual(map._animDuration, { 1: 5 });
  assert.deepEqual(map._animFrame, { 1: 2 });
  assert.deepEqual(operations, [['invalidate']]);
  assert.equal(map._pmjsIndexedAnimation, false);
  assert.equal(map._needsRepaint, true);
});

test('retained animation validates map data once per update', () => {
  const { Guest } = fixture({ realRetained: true });
  const map = Object.assign(new Guest(), { _layers: [], _priorityTiles: [], bitmaps: [],
    _mapWidth: 10, _mapHeight: 10, _width: 160, _height: 160, _animDuration: {} });
  let reads = 0;
  Object.defineProperty(map, 'tiledData', { get() { reads++; return { layers: [], tilesets: [] }; } });
  map._updateAnim();
  assert.equal(reads, 1);
  assert.deepEqual(map.calls, []);
});

test('a replaced retained animation callback keeps the outer support check', () => {
  const { context, Guest, operations } = fixture({ realRetained: true });
  let calls = 0;
  context.PMJS.yedRetainedTiles.updateAnimation = function() { calls++; return true; };
  const map = new Guest();
  map._updateAnim();
  assert.equal(calls, 0);
  assert.deepEqual(map.calls, ['_updateAnim']);
  assert.deepEqual(operations, [['invalidate']]);
});

test('a replaced support predicate remains authoritative for retained animation', () => {
  const { context, Guest } = fixture({ realRetained: true });
  let calls = 0;
  context.PMJS.yedRetainedTiles.supported = function() { calls++; return false; };
  const map = Object.assign(new Guest(), { tiledData: { layers: [], tilesets: [] },
    _layers: [], _priorityTiles: [], bitmaps: [], _mapWidth: 10, _mapHeight: 10,
    _width: 160, _height: 160, _animDuration: { 1: 5 }, _animFrame: { 1: 2 } });
  map._updateAnim();
  assert.equal(calls, 1);
  assert.deepEqual(map.calls, ['_updateAnim']);
  assert.deepEqual(map._animDuration, { 1: 5 });
});

test('late method overrides bypass retained animation and retain ordinary guest behavior', () => {
  const { Guest, operations } = fixture();
  const map = new Guest();
  map._getAnimTileId = () => 42;
  map._updateAnim();
  assert.deepEqual(map.calls, ['_updateAnim']);
  assert.deepEqual(operations, [['invalidate']]);
});

test('method validation preserves getter order and stops at the first changed method', () => {
  const { Guest, operations } = fixture();
  const map = new Guest(), update = map._updateAnim, reads = [];
  for (const name of methodNames.slice(0, 3)) {
    const value = name === methodNames[2] ? function replacement() {} : map[name];
    Object.defineProperty(map, name, { get() { reads.push(name); return value; } });
  }
  Object.defineProperty(map, methodNames[3], { get() { assert.fail('must stop after the first mismatch'); } });
  update.call(map);
  assert.deepEqual(reads, methodNames.slice(0, 3));
  assert.deepEqual(map.calls, ['_updateAnim']);
  assert.deepEqual(operations, [['invalidate']]);
});

test('late prototype replacement invalidates the public map contract', () => {
  const { context, Guest } = fixture();
  assert.equal(context.PMJS.maps.tiledContract(), true);
  Guest.prototype._paintTile = function() {};
  assert.equal(context.PMJS.maps.tiledContract(), 'tiled-producer-changed');
});

test('map contract rejects unsupported geometry and flip encodings', () => {
  const { context } = fixture();
  const contract = context.PMJS.maps.tiledContract;
  assert.equal(contract({ layers:[],tilesets:[],orientation:'orthogonal' }),true);
  assert.equal(contract({ layers:[],tilesets:[],infinite:true }),'unreviewed-tiled-layer-geometry');
  assert.equal(contract({ layers:[],tilesets:[{ spacing:1 }] }),'unreviewed-tiled-tileset-geometry');
  assert.equal(contract({ layers:[{ data:[0x80000001] }],tilesets:[] }),'unreviewed-tiled-flips');
});

test('failed retained preparation returns to guest transform and invalidates once', () => {
  const { Guest, operations, warnings } = fixture({ fail: 'prepare' });
  const map = new Guest();
  map.updateTransform(); map.updateTransform();
  assert.deepEqual(map.calls, ['updateTransform', 'updateTransform']);
  assert.deepEqual(operations, [['prepare', 0, 0], ['invalidate']]);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every(line => line.includes('retained tile preparation rejected')));
});

test('failed retained painting invokes the guest producer', () => {
  const { Guest, operations, warnings } = fixture({ fail: 'paint' });
  const map = new Guest(); map._paintAllTiles(3, 4);
  assert.deepEqual(map.calls, ['_paintAllTiles']);
  assert.deepEqual(operations, [['paint', 3, 4], ['invalidate']]);
  assert.ok(warnings.every(line => line.includes('retained tile operation rejected: _paintAllTiles')));
});

test('late instance transform overrides remain effective', () => {
  const { Guest, operations } = fixture();
  const map = new Guest();
  map.updateTransform = function() { this.calls.push('custom-transform'); };
  map.updateTransform(); map._paintAllTiles(0, 0);
  assert.deepEqual(map.calls, ['custom-transform', '_paintAllTiles']);
  assert.deepEqual(operations, [['invalidate']]);
});

test('private reached constructor qualifies before guest resource loading', () => {
  const { context, Guest, original } = fixture({ privateConstructor: true });
  context.$gameMap = { isTiledMap() { return true; } };
  context.PMJS.methods.install();
  context.PMJS.optimizations.finalize();
  const spriteset = new context.Spriteset_Map();
  spriteset._tilemap = new Guest();
  spriteset.loadTileset();
  assert.equal(spriteset.contractBeforeLoad, true);
  assert.equal(spriteset.loaded, true);
  assert.notEqual(Guest.prototype._paintAllTiles, original._paintAllTiles);
});

test('qualified batch loading runs after tilemap activation and before refresh', () => {
  const { context, Guest } = fixture({ privateConstructor: true });
  const prototype = context.Spriteset_Map.prototype;
  const bitmaps = [], calls = [], tilesets = [{ image: 'A.png' }, { image: 'B.png' }];
  context.$gameMap = { isTiledMap: () => true, tiledData: { tilesets } };
  context.PMJS.maps.loadParserTilesets = function(sets, target) {
    assert.equal(context.PMJS.maps.tiledContract(), true);
    assert.equal(sets, tilesets);
    assert.equal(target, bitmaps);
    calls.push('load');
  };
  const id = 'test.yed-tileset-batch';
  context.PMJS.optimizations.register({ id, owner: 'test', fallback: 'guest load' });
  context.PMJS.plugins.enableYedTilesetBatch(id, prototype.loadTileset.toString());
  context.PMJS.methods.install();
  const spriteset = new context.Spriteset_Map();
  spriteset._tilemap = new Guest();
  spriteset._tilemap.bitmaps = bitmaps;
  spriteset._tilemap.refreshTileset = () => calls.push('refresh');
  spriteset.loadTileset();
  assert.deepEqual(calls, ['load', 'refresh']);
  assert.equal(spriteset._tileset, tilesets);
  assert.equal(spriteset.loaded, undefined);

  spriteset._tileset = undefined;
  context.PMJS.maps.loadParserTilesets = () => { throw new Error('load failed'); };
  assert.throws(() => spriteset.loadTileset(), /load failed/);
  assert.deepEqual(calls, ['load', 'refresh']);
  assert.equal(spriteset._tileset, undefined);

  context.$gameMap.isTiledMap = () => false;
  spriteset.loadTileset();
  assert.equal(spriteset.loaded, true);
});

test('disabled and unrecognized tileset batches retain guest loading', () => {
  const id = 'test.yed-tileset-batch';
  for (const disabled of [[], [id]]) {
    const { context, Guest } = fixture({ privateConstructor: true, disabled });
    context.$gameMap = { isTiledMap: () => true };
    context.PMJS.maps.loadParserTilesets = () => assert.fail('unexpected batch');
    context.PMJS.optimizations.register({ id, owner: 'test', fallback: 'guest load' });
    const original = context.Spriteset_Map.prototype.loadTileset;
    context.PMJS.plugins.enableYedTilesetBatch(id, disabled.length ? original.toString() : 'wrong source');
    context.PMJS.methods.install();
    const spriteset = new context.Spriteset_Map();
    spriteset._tilemap = new Guest();
    spriteset.loadTileset();
    assert.equal(spriteset.loaded, true);
  }
});

test('unknown private constructors reach guest loading after policy finalization', () => {
  const { context, Guest, original } = fixture({ privateConstructor: true, unknown: '_paintTile' });
  context.$gameMap = { isTiledMap() { return true; } };
  context.PMJS.methods.install();
  context.PMJS.optimizations.finalize();
  const spriteset = new context.Spriteset_Map();
  spriteset._tilemap = new Guest();
  spriteset.loadTileset();
  assert.equal(spriteset.loaded, true);
  assert.equal(spriteset.contractBeforeLoad, 'unreviewed-tiled-methods');
  assert.equal(Guest.prototype._paintAllTiles, original._paintAllTiles);
  assert.equal(context.PMJS.optimizations.isEnabled(painting), true);
});

test('late private constructors respect disabled painting without changing animation policy', () => {
  const { context, Guest, original } = fixture({ privateConstructor: true, disabled: [painting] });
  context.$gameMap = { isTiledMap() { return true; } };
  context.PMJS.methods.install();
  context.PMJS.optimizations.finalize();
  const spriteset = new context.Spriteset_Map();
  spriteset._tilemap = new Guest();
  spriteset.loadTileset();
  assert.equal(spriteset.loaded, true);
  assert.equal(Guest.prototype._paintAllTiles, original._paintAllTiles);
  assert.equal(context.PMJS.optimizations.isEnabled(animation), true);
});

test('native preparation hook returns false for unsupported instance', () => {
  const { Guest, operations } = fixture();
  const map = new Guest(); map.supported = false;
  assert.equal(map._pmjsPrepareTiles(), false);
  assert.equal(map.poolRestored, true);
  assert.deepEqual(operations, [['invalidate']]);
  assert.deepEqual(map.calls, []);
});

test('native planning defers data checks and preparation falls back after a live data change', () => {
  const { context, Guest, operations, transformPreparations } = fixture();
  const map = new Guest(), registration = transformPreparations[0];
  let checks = 0;
  context.PMJS.yedRetainedTiles.supported = value => { checks++; return value.supported !== false; };
  assert.equal(registration.verify(map), true);
  assert.equal(checks, 0);
  map.supported = false;
  delete map.origin;
  context.PMJS.pixi4 = {};
  vm.runInContext(fs.readFileSync(path.join(runtime, 'js/pmjs-pixi4/scene-prepare.js'), 'utf8'), context);
  const plan = new WeakMap([[map, { method: map.updateTransform, nativePreparation: true,
    equivalent: { kind: 'container', prepare: registration.prepare, verify: registration.verify } }]]);
  context.PMJS.pixi4.scenePreparation.transforms(plan, map);
  assert.equal(checks, 1);
  assert.deepEqual(map.calls, ['updateTransform']);
  assert.deepEqual(operations, [['invalidate']]);
  assert.equal(map.poolRestored, true);
});

test('qualification reports the specific changed method without splitting eligibility', () => {
  const { context } = fixture({ unknown: '_updateAnimFrames' });
  for (const id of [painting, animation]) {
    const record = context.PMJS.optimizations.dump().find(entry => entry.id === id);
    assert.equal(record.enabled, false);
    assert.equal(record.refusalReason, 'unrecognized tile preparation composition');
    assert.equal(record.refusalDetail, 'TiledTilemap._updateAnimFrames');
  }
});

test('deferred priority sprites join ordinary painting and restore before unsupported fallback', () => {
  const { Guest, context } = fixture({ deferredPool: true, realRetained: true });
  context.PIXI.Container = class { constructor() { this.children = []; }
    addChild(s) { if (s.parent) s.parent.removeChild(s); this.children.push(s); s.parent = this; }
    removeChild(s) { this.children.splice(this.children.indexOf(s), 1); s.parent = null; } };
  Guest.prototype.addChild = context.PIXI.Container.prototype.addChild;
  const map = new Guest(); map._createPriorityTiles();
  context.PMJS.yedRetainedTiles.deferPriorityTiles(map);
  const holder = map.children[0];
  assert.equal(holder.visible, false);
  const first = map._priorityTiles[0], second = map._priorityTiles[1];
  map._paintPriorityTile();
  assert.deepEqual(map.children, [holder, first]);
  assert.equal(first.parent, map);
  assert.equal(second.parent, holder);
  assert.equal(map._pmjsPrepareTiles(), false);
  assert.deepEqual(map.children, [holder, first, second]);
});

test('ordinary priority paint requests its next slot and fallback restores the remaining pool', () => {
  const { Guest, context } = fixture({ deferredPool: true, realRetained: true });
  const map = new Guest();
  map._priorityTiles = [];
  map._priorityTilesCount = 0;
  context.PMJS.yedPriorityUpdates.ensureCapacity = (owner, count = 4) => {
    while (owner._priorityTiles.length < count) owner._priorityTiles.push({ layerId: -1 });
  };
  map._paintPriorityTile();
  assert.deepEqual(map._priorityTiles.map(sprite => sprite.layerId), [0]);
  assert.equal(map._pmjsPrepareTiles(), false);
  assert.deepEqual(map._priorityTiles.map(sprite => sprite.layerId), [0, -1, -1, -1]);
});

test('half-tile query reuses only unchanged strings and follows live parameter changes', () => {
  function halfTile() { return false; }
  const { context: c } = fixture({ halfTile, reviewHalfTile: true });
  const map = new c.Game_Map(), cache = c.PMJS.plugins.yedHalfTile;
  assert.equal(c.PMJS.methods.matchesSource(map.isHalfTile, halfTile.toString(), cache), true);
  assert.equal(c.PMJS.methods.matchesSource(() => map.isHalfTile(), halfTile.toString(), cache), false);
  assert.equal(c.PMJS.methods.matchesSource(map.isHalfTile, halfTile.toString()), false);
  let reads = 0;
  c.YED_TiledParameters = { get 'Half-tile movement'() { reads++; return 'False'; } };
  assert.equal(map.isHalfTile(), false);
  assert.equal(map.isHalfTile(), false);
  assert.equal(reads, 2);
  assert.equal(cache.hits, 1);
  c.YED_TiledParameters = { 'Half-tile movement': 'TrUE' };
  assert.equal(map.isHalfTile(), true);
  assert.equal(map.isHalfTile(), true);
  assert.equal(cache.hits, 2);
  vm.runInContext("String.prototype.toLowerCase = () => 'false'", c);
  assert.equal(map.isHalfTile(), false);
  const custom = { toLowerCase() { assert.equal(this, custom); return 'true'; } };
  c.YED_TiledParameters['Half-tile movement'] = custom;
  assert.equal(map.isHalfTile(), true);
  assert.equal(cache.hits, 2);
  delete c.YED_TiledParameters['Half-tile movement'];
  assert.throws(() => map.isHalfTile(), { name: 'TypeError' });
});

test('unreviewed half-tile queries keep guest behavior', () => {
  const halfTile = () => true;
  const { context: c } = fixture({ halfTile });
  assert.equal(c.Game_Map.prototype.isHalfTile, halfTile);
  assert.equal(c.PMJS.plugins.yedHalfTile, undefined);
});
