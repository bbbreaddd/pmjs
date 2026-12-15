'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { makeHarness, packetNode, preparedHarness } = require('../helpers/scene-encoder-harness.cjs');

test('reviewed transform preparation matches guest state and post-child rounding order', () => {
  function fixture(harness) {
    const { sandbox, sprite } = harness;
    const root = new sandbox.PIXI.Container(); root.x = -4.25; root.alpha = 0.5; root._boundsID = 0;
    const outer = sprite(); outer.x = 2.75; outer.alpha = 0.8; outer._boundsID = 0;
    const inner = sprite(); inner.x = 0.5; inner.alpha = 0.6; inner._boundsID = 0;
    root.addChild(outer); outer.addChild(inner);
    const predecessor = sandbox.PIXI.Container.prototype.updateTransform;
    const method = function() { predecessor.call(this); this.worldTransform.tx = Math.floor(this.worldTransform.tx); };
    outer.updateTransform = method;
    sandbox.pmjsPixiRenderPreflight.registerTransformEquivalent(method, predecessor,
      node => { node.worldTransform.tx = Math.floor(node.worldTransform.tx); }, () => true);
    return root;
  }
  const fast = preparedHarness(), guest = preparedHarness();
  const accelerated = fixture(fast), reference = fixture(guest);
  fast.sandbox.renderNativeStage(accelerated);
  guest.sandbox.renderNativeStage(reference, undefined, 1, false, false, null, { worldState: 'pixi' });
  function state(root) {
    return [root, root.children[0], root.children[0].children[0]].map(node =>
      [node.worldTransform.tx, node.worldTransform.ty, node.worldAlpha, node._boundsID, node.transform._worldID]);
  }
  assert.deepEqual(state(accelerated), state(reference));
  assert.deepEqual(state(accelerated).map(entry => entry[0]), [-4.25, -2, -1]);
  assert.deepEqual(fast.submitted.at(-1), guest.submitted.at(-1));
  const before = state(accelerated);
  fast.sandbox.renderNativeStage(accelerated, undefined, 1, false, true);
  assert.deepEqual(state(accelerated), before, 'skipping transforms invokes no preparation hooks');
  let calls = 0;
  const child = accelerated.children[0];
  const prior = child.updateTransform;
  child.updateTransform = function() { calls++; prior.call(this); this.worldTransform.tx += 10; };
  assert.equal(fast.sandbox.pmjsPixiRenderPreflight.transformPlan(accelerated), null);
  fast.sandbox.renderNativeStage(accelerated);
  assert.equal(calls, 1);
  assert.equal(fast.submitted.at(-1).values[41 + 4], 8, 'encoding consumes the final effective hook result');
});

test('nested rendering restores transform preparation and root state', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const stage = new sandbox.PIXI.Container();
  const capturing = sprite(), following = sprite();
  stage.addChild(capturing); stage.addChild(following);
  following.x = 3;
  const nested = new sandbox.PIXI.Container();
  nested.addChild(sprite());
  const bindings = [];
  const outerRenderer = { bindTexture() { bindings.push('outer'); } };
  const innerRenderer = { bindTexture() { bindings.push('inner'); } };
  const predecessor = sandbox.PIXI.Container.prototype.updateTransform;
  capturing.updateTransform = function() {
    predecessor.call(this);
    sandbox.renderNativeStage(nested, { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 0 },
      1, false, false, null, { renderer: innerRenderer });
  };
  sandbox.renderNativeStage(stage, { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 0 },
    1, false, false, null, { renderer: outerRenderer });
  assert.deepEqual(bindings, ['inner', 'outer', 'outer']);
  assert.equal(sandbox.nativeSceneRenderer, null);
  assert.equal(following.worldTransform.tx, 3);
  const packet = harness.submitted.at(-1);
  assert.equal(packetNode(packet, 2).x, 13, 'outer packet consumes the restored world state');
  assert.ok(packetNode(packet, 2).flags & 524288);
  assert.equal(stage.parent, null);
  assert.equal(nested.parent, null);
});

test('temporary preparation parents are restored before encoding and absent on skipped renders', () => {
  const harness = preparedHarness(), { sandbox } = harness;
  const stage = new sandbox.PIXI.Container(), parent = new sandbox.PIXI.Container();
  parent.addChild(stage);
  let updates = 0;
  const original = stage.updateTransform;
  stage.updateTransform = function() {
    updates++; assert.equal(this.parent, sandbox.nativeTransformParent); original.call(this);
  };
  const encode = sandbox.submitNativeScene;
  sandbox.submitNativeScene = function(root, background) {
    assert.equal(root.parent, parent);
    return encode(root, background);
  };
  sandbox.renderNativeStage(stage);
  sandbox.renderNativeStage(stage, undefined, 1, false, true);
  assert.equal(updates, 1);
  assert.equal(stage.parent, parent);
});

test('explicit local mode composes the hierarchy and root projection without world hooks', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const parent = new sandbox.PIXI.Container();
  const root = parent.addChild(new sandbox.PIXI.Container());
  const child = root.addChild(sprite());
  root.x = 4; root.y = 5; root.alpha = 0.5;
  child.x = 7; child.y = 8; child.alpha = 0.75;
  for (const node of [root, child]) {
    node.transform.worldTransform.tx = 999;
    node.worldAlpha = 0.125;
    node.updateTransform = () => { throw new Error('authored world hook'); };
  }
  sandbox.pmjsPixiRenderPreflight.transformPlan = () => { throw new Error('world-plan census'); };
  sandbox.PMJS.pixi4.setStageRenderOptions(root, { worldState: 'local' });
  function render(projection) {
    sandbox.renderNativeStage(root, projection, 1, false, false, null,
      sandbox.PMJS.pixi4.getStageRenderOptions(root));
    return harness.submitted.at(-1);
  }
  let packet = render();
  assert.deepEqual(packet.values.slice(0, 7), [1, 0, 0, 1, 4, 5, 0.5]);
  assert.deepEqual(packet.values.slice(41, 48), [1, 0, 0, 1, 7, 8, 0.75]);
  assert.equal(packet.metadata[7 + 1], 0, 'child inherits the root through the native hierarchy');
  assert.equal(packet.metadata[5] & 524288, 0);
  assert.equal(packet.metadata[12] & 524288, 0);
  child.x = 9;
  packet = render({ a: 2, b: 0.5, c: -0.25, d: 3, tx: 10, ty: 20 });
  assert.deepEqual(packet.values.slice(0, 7), [2, 0.5, -0.25, 3, 16.75, 37, 0.5]);
  assert.equal(packet.values[45], 9, 'later local changes remain live');
  assert.equal(root.transform.worldTransform.tx, 999, 'world state is untouched');
  assert.equal(child.transform.worldTransform.tx, 999);
  assert.equal(root.worldAlpha, 0.125);
  assert.equal(root.parent, parent);
});

test('local mode retains window and per-node preparation', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container(), window = root.addChild(new sandbox.Window());
  const calls = [];
  for (const method of ['_updateCursor', '_updateArrows', '_updatePauseSign', '_updateContents']) {
    window[method] = () => { calls.push(method); };
  }
  const child = window.addChild(sprite());
  for (let i = 0; i < 3; i++) window.addChild(sprite());
  const prepare = sandbox.PMJS.pixi4.scenePreparation.prepare;
  sandbox.PMJS.pixi4.scenePreparation.prepare = function(node, resolution, prepared) {
    assert.equal(prepared, false);
    if (node === child) child.x = 17;
    return prepare(node, resolution, prepared);
  };
  sandbox.renderNativeStage(root, undefined, 1, false, false, null, { worldState: 'local' });
  assert.deepEqual(calls, ['_updateCursor', '_updateArrows', '_updatePauseSign', '_updateContents']);
  assert.equal(harness.submitted.at(-1).values[2 * 41 + 4], 17);
});

test('local encoding observes later window callbacks and children exposed during preparation', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const earlier = root.addChild(sprite());
  const window = root.addChild(new sandbox.Window());
  const exposed = window.addChild(new sandbox.Window());
  exposed.visible = false;
  const inserted = sprite(), calls = [];
  for (const target of [window, exposed]) {
    for (const method of ['_updateCursor', '_updateArrows', '_updatePauseSign', '_updateContents']) {
      target[method] = () => calls.push([target, method]);
    }
  }
  window._updateContents = () => {
    calls.push([window, '_updateContents']);
    earlier.x = 17.5;
    exposed.visible = true;
    exposed.addChild(inserted);
  };
  exposed._updateContents = () => {
    calls.push([exposed, '_updateContents']);
    inserted.x = -2.25;
  };
  const prepare = sandbox.PMJS.pixi4.scenePreparation.prepare;
  sandbox.PMJS.pixi4.scenePreparation.prepare = function(...args) {
    assert.equal(calls.length, 8, 'all window callbacks precede encoding');
    return prepare(...args);
  };
  sandbox.renderNativeStage(root, undefined, 1, false, false, null, { worldState: 'local' });
  const packet = harness.submitted.at(-1);
  assert.equal(packet.values[41 + 4], 17.5);
  assert.equal(packet.values[4 * 41 + 4], -2.25);
  assert.deepEqual(calls.map(([target]) => target), [window, window, window, window,
    exposed, exposed, exposed, exposed]);
});

test('skipUpdateTransform overrides local mode while default world-hook behavior is unchanged', () => {
  const harness = preparedHarness(), { sandbox } = harness;
  const root = new sandbox.PIXI.Container();
  root.x = 12;
  root.transform.worldTransform.tx = 30;
  root.worldAlpha = 0.25;
  let calls = 0;
  const update = root.updateTransform;
  root.updateTransform = function() { calls++; update.call(this); };
  const projection = { a: 2, b: 0, c: 0, d: 2, tx: 5, ty: 3 };
  sandbox.renderNativeStage(root, projection, 1, false, true, null, { worldState: 'local' });
  const skipped = harness.submitted.at(-1);
  assert.deepEqual(skipped.values.slice(0, 7), [2, 0, 0, 2, 65, 3, 0.25]);
  assert.ok(skipped.metadata[5] & 524288);
  assert.equal(calls, 0);
  sandbox.renderNativeStage(root);
  assert.equal(calls, 1, 'unspecified mode still invokes the effective world hook');
  assert.equal(harness.submitted.at(-1).values[4], 12);
});

test('nested local rendering restores outer world state after success and errors', () => {
  const harness = preparedHarness(), { sandbox, sprite } = harness;
  const outer = new sandbox.PIXI.Container(), inner = new sandbox.PIXI.Container();
  outer.addChild(sprite()); inner.addChild(sprite());
  outer.x = 3; inner.x = 7;
  const parent = new sandbox.PIXI.Container(); parent.addChild(inner);
  const projection = { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 0 };
  sandbox.renderNativeStage(outer, projection, 1, false, false, null, { worldState: 'pixi' }, () => {
    for (const fail of [false, true]) {
      const render = () => sandbox.renderNativeStage(inner, projection, 1, false, false, null,
        { worldState: 'local' }, () => {
          assert.equal(sandbox.nativeSceneUsePixiWorldState, false);
          assert.equal(sandbox.nativeSceneRootUsesWorldTransform, false);
          assert.equal(inner.parent, parent);
          if (fail) throw new Error('nested bind failure');
        });
      if (fail) assert.throws(render, /nested bind failure/);
      else render();
      assert.equal(sandbox.nativeSceneUsePixiWorldState, true);
      assert.equal(sandbox.nativeSceneTransformsPrepared, true);
      assert.equal(sandbox.nativeSceneRootUsesWorldTransform, true);
      assert.equal(inner.parent, parent);
    }
  });
  assert.equal(harness.submitted.at(-1).values[4], 13);
  assert.ok(harness.submitted.at(-1).metadata[5] & 524288);
  assert.equal(sandbox.nativeSceneUsePixiWorldState, false);
  assert.equal(sandbox.nativeSceneTransformsPrepared, false);
  assert.equal(sandbox.nativeSceneRootUsesWorldTransform, false);
  assert.equal(sandbox.nativeSceneRootTransform, sandbox.nativeIdentityTransform);
  assert.equal(outer.parent, null);
});

test('skipUpdateTransform uses the rendered root world transform', () => {
  const harness = preparedHarness();
  const { sandbox } = harness;
  const root = new sandbox.PIXI.Container();
  root.x = 12;
  root.transform.worldTransform.tx = 0;
  sandbox.renderNativeStage(root,
    { a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 3 }, 1, false, true);
  assert.equal(harness.submitted[0].values[4], 5);
  assert.equal(harness.submitted[0].values[5], 3);
  assert.equal(root.parent, null);
  sandbox.renderNativeStage(root,
    { a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 3 }, 1, false, false);
  assert.equal(harness.submitted[1].values[4], 17);
  assert.equal(harness.submitted[1].values[5], 3);
});

test('encoders observe state instead of advancing semantics', () => {
  function readModule(relative) {
    return fs.readFileSync(path.join(__dirname, '../..', relative), 'utf8');
  }
  const encoders = readModule('js/pmjs-pixi4/scene-encoders.js');
  const prepare = readModule('js/pmjs-mv/render-prepare.js') + '\n' +
    readModule('js/pmjs-pixi4/scene-prepare.js');
  const classify = readModule('js/pmjs-pixi4/scene-classify.js');

  ['_paintAllTiles', '_sortChildren', 'updateText(',
    '.validate(', '_updateCursor', '_updateArrows', '_updatePauseSign',
    '_updateContents', 'nativeSceneFilter(', 'nativeRectangleMask(',
    'nativeAlphaMask('].forEach(forbidden => {
    assert.ok(encoders.indexOf(forbidden) < 0,
      'scene-encoders.js must not advance semantics: ' + forbidden);
  });

  ['nativeSceneRecord', 'nativeSceneFilterMarker', 'scene.submit',
    'filterPlan', 'nativeSceneEmission'].forEach(forbidden => {
    assert.ok(prepare.indexOf(forbidden) < 0,
      'scene-prepare.js must not encode packets: ' + forbidden);
  });

  ['nativeSceneRecord', 'prepareNativeSceneNode', 'nativeSceneFilter(',
    'ensureNative'].forEach(forbidden => {
    assert.ok(classify.indexOf(forbidden) < 0,
      'scene-classify.js must stay side-effect free: ' + forbidden);
  });
});

test('MV preparation patches indexed YED animation without rebuilding tiles', () => {
  const source = fs.readFileSync(path.join(__dirname, '../..',
    'js/pmjs-mv/render-prepare.js'), 'utf8');
  class Tilemap {}
  const sandbox = { Tilemap, Window: function Window() {}, Math,
    nativeTileRebuilds: 0 };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.prepare = prepareNativeMvSceneNode;', sandbox);

  const pending = { 3: true };
  const node = Object.assign(new Tilemap(), {
    origin: { x: 0, y: 0 }, roundPixels: true,
    _margin: 0, _tileWidth: 48, _tileHeight: 48,
    _lastStartX: 0, _lastStartY: 0,
    _lastAnimationFrame: 1, animationFrame: 2,
    _needsRepaint: false,
    _pmjsIndexedAnimation: true,
    _needsAnimRepaint: true,
    _pmjsChangedAnimKeys: pending,
    _updateLayerPositions() {},
    _sortChildren() {},
    _paintAllTiles() { this.fullRepaints = (this.fullRepaints || 0) + 1; },
    _paintAnimTiles(keys) { this.patched = keys; }
  });

  sandbox.prepare(node);

  assert.equal(node.fullRepaints, undefined);
  assert.equal(node.patched, pending);
  assert.equal(node._pmjsChangedAnimKeys, null);
  assert.equal(node._needsAnimRepaint, false);
  assert.equal(node._lastAnimationFrame, 2);
  assert.equal(node._frameUpdated, true);
  assert.equal(sandbox.nativeTileRebuilds, 0);
});

test('MV preparation keeps animation-frame rebuilds for ordinary tilemaps', () => {
  const source = fs.readFileSync(path.join(__dirname, '../..',
    'js/pmjs-mv/render-prepare.js'), 'utf8');
  class Tilemap {}
  const sandbox = { Tilemap, Window: function Window() {}, Math,
    nativeTileRebuilds: 0 };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.prepare = prepareNativeMvSceneNode;', sandbox);

  const node = Object.assign(new Tilemap(), {
    origin: { x: 0, y: 0 }, roundPixels: true,
    _margin: 0, _tileWidth: 48, _tileHeight: 48,
    _lastStartX: 0, _lastStartY: 0,
    _lastAnimationFrame: 1, animationFrame: 2,
    _needsRepaint: false,
    _updateLayerPositions() {},
    _sortChildren() {},
    _paintAllTiles() { this.fullRepaints = (this.fullRepaints || 0) + 1; }
  });

  sandbox.prepare(node);

  assert.equal(node.fullRepaints, 1);
  assert.equal(node._lastAnimationFrame, 2);
  assert.equal(node._frameUpdated, true);
  assert.equal(sandbox.nativeTileRebuilds, 1);
});

test('MV preparation sorts tilemap children after their ordering inputs move', () => {
  const source = fs.readFileSync(path.join(__dirname, '../..',
    'js/pmjs-mv/render-prepare.js'), 'utf8');
  class Tilemap {}
  const sandbox = { Tilemap, Window: function Window() {}, Math,
    nativeTileRebuilds: 0 };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.prepare = prepareNativeMvSceneNode;', sandbox);
  const first = { name: 'A', z: 0, y: 30, spriteId: 1 };
  const second = { name: 'B', z: 0, y: 20, spriteId: 2 };
  const node = Object.assign(new Tilemap(), {
    children: [first, second], origin: { x: 0, y: 0 }, roundPixels: true,
    _margin: 0, _tileWidth: 48, _tileHeight: 48,
    _lastStartX: 0, _lastStartY: 0, _needsRepaint: false,
    _updateLayerPositions() {}, _paintAllTiles() {},
    _compareChildOrder(a, b) {
      return (a.z - b.z) || (a.y - b.y) || (a.spriteId - b.spriteId);
    },
    _sortChildren() { this.children.sort(this._compareChildOrder.bind(this)); }
  });
  sandbox.prepare(node);
  assert.deepEqual(node.children.map(child => child.name), ['B', 'A']);
});

test('an unknown stage transform executes once before encoding', () => {
  const harness = makeHarness(), { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container(); root.addChild(sprite());
  let transforms = 0;
  root.updateTransform = () => { transforms++; };
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  assert.equal(transforms, 1);
  assert.equal(harness.submitted.at(-1).metadata[12] & 4096, 0);
});

test('bitmap bake and clear share quantized triangle coefficient construction', () => {
  const harness = makeHarness(), { sandbox } = harness;
  const coordinates = [0.123456789, 0.987654321, 21.23456789, 2.3456789, 4.567891, 19.87654321];
  const material = sandbox.nativeTrianglePaintParameters(coordinates.concat([-1,-1,30,30,1,1,1,.5,4,10]), 4, 'canvas-crop');
  assert.deepEqual(Array.from(material.slice(16,22)),
    Array.from(sandbox.nativeTriangleClipNormals(Float32Array.from(coordinates))));
});

test('unknown stage hooks run in default and explicitly requested guest preparation', () => {
  const harness = makeHarness(), { sandbox, sprite } = harness;
  sandbox.Sprite = function() {};
  sandbox.Sprite.prototype.updateTransform = function() {};
  sandbox.PIXI.Sprite.prototype.updateTransform = function() {};
  const scene = new sandbox.PIXI.Container(); scene.addChild(sprite());
  let calls=0; scene.updateTransform=()=>{calls++;};
  sandbox.renderNativeStage(scene, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(scene));
  assert.equal(calls,1);
  sandbox.PMJS.pixi4.setStageRenderOptions(scene, {worldState:'pixi'});
  sandbox.renderNativeStage(scene, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(scene));
  assert.equal(calls,2);
});

test('prepared Pixi world records preserve singular parents and root projection without inversion', () => {
  const h = makeHarness(), { sandbox, sprite } = h;
  const stage = new sandbox.PIXI.Container(), parent = sprite(), child = sprite();
  stage.addChild(parent); parent.addChild(child);
  for (const node of [stage, parent, child]) node.worldTransform = node.transform.worldTransform;
  Object.assign(parent.worldTransform, { a: 0, d: 0, tx: 20, ty: 30 });
  Object.assign(child.worldTransform, { a: 0, d: 0, tx: 20, ty: 30 });
  stage.worldAlpha = 1; parent.worldAlpha = 0.5; child.worldAlpha = 0.25;
  sandbox.renderNativeStage(stage, { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 20 },
    1, false, true, null, { worldState: 'pixi' });
  const packet = h.submitted.at(-1);
  assert.equal(packet.version, 30);
  assert.deepEqual(packet.values.slice(41, 48), [0, 0, 0, 0, 30, 50, 0.5]);
  assert.deepEqual(packet.values.slice(82, 89), [0, 0, 0, 0, 30, 50, 0.25]);
  assert.ok(packet.metadata[7 + 5] & 524288);
});
