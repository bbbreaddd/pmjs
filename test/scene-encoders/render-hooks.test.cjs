'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { makeHarness, submitOnly } = require('../helpers/scene-encoder-harness.cjs');

test('childless custom renderer labels log a visual leaf', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const custom = sprite();
  custom.pluginName = 'customChaos';
  root.addChild(custom);
  assert.equal(sandbox.submitNativeScene(root), true);
  assert.deepEqual(harness.compatHits,
    [['render.renderer-plugin', 'Sprite:renderer=customchaos:visual-leaf']]);
  assert.deepEqual(harness.submitted[0].metadata.filter((_, index) => index % 7 === 0),
    [0, 0]);
});

test('rendered frames report exact versus degraded counts', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  root.addChild(sprite());
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  assert.equal(sandbox.renderNativeStage._framesTotal, 1);
  assert.equal(sandbox.renderNativeStage._framesDegraded || 0, 0);
  const filtered = sprite();
  filtered._filters = [{ enabled: true }];
  root.addChild(filtered);
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  assert.equal(sandbox.renderNativeStage._framesTotal, 2);
  assert.equal(sandbox.renderNativeStage._framesDegraded, 1);
});

test('reached custom render hooks reject before submitting an approximation', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  class WeirdSprite extends sandbox.PIXI.Sprite {
    _renderWebGL() {}
  }
  const root = new sandbox.PIXI.Container();
  const subclass = new WeirdSprite(harness.makeTexture(32, 32));
  root.addChild(subclass);
  root.addChild(sprite());
  assert.throws(() => sandbox.submitNativeScene(root), /render.render-method/);
  assert.deepEqual(harness.compatHits,
    [['render.render-method', 'WeirdSprite._renderWebGL']]);
  assert.equal(harness.submitted.length, 0);
  root.children.length = 0;
  harness.submitted.length = 0;
  harness.compatHits.length = 0;
  const instance = sprite();
  instance.renderWebGL = function() {};
  root.addChild(instance);
  assert.throws(() => sandbox.submitNativeScene(root), /render.render-method/);
  assert.deepEqual(harness.compatHits,
    [['render.render-method', 'Sprite.renderWebGL']]);
  assert.equal(harness.submitted.length, 0);
});

test('late prototype render patches are reported on the next traversal', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const stock = sprite();
  root.addChild(stock);
  submitOnly(harness, root);
  sandbox.PIXI.Sprite.prototype._renderWebGL = function() {};
  assert.throws(() => sandbox.submitNativeScene(root), /render.render-method/);
  assert.deepEqual(harness.compatHits,
    [['render.render-method', 'Sprite._renderWebGL']]);
  assert.equal(harness.submitted.length, 1, 'only the earlier supported frame was submitted');
});

test('plain sprite segments cannot conceal overridden render hooks', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  for (let index = 0; index < 5; index++) root.addChild(sprite());
  root.children[3]._renderWebGL = function() {};
  assert.throws(() => sandbox.submitNativeScene(root), /render.render-method/);
  assert.deepEqual(harness.compatHits,
    [['render.render-method', 'Sprite._renderWebGL']]);
  assert.equal(harness.submitted.length, 0);
});

test('unreached render hooks and Canvas-only overrides do not report unsupported drawing', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const hidden = root.addChild(sprite());
  hidden.visible = false;
  hidden.renderWebGL = function() {};
  const hiddenParent = root.addChild(new sandbox.PIXI.Container());
  hiddenParent.renderable = false;
  hiddenParent.addChild(sprite())._renderWebGL = function() {};
  const detached = sprite();
  detached._renderWebGL = function() {};
  root.addChild(sprite()).renderCanvas = function() {};
  submitOnly(harness, root);

  const particles = root.addChild(new sandbox.PIXI.particles.ParticleContainer());
  particles.addChild(sprite()).renderWebGL = function() {};
  submitOnly(harness, root);
});

test('strict render-hook rejection precedes submission and restores the stage parent', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  sandbox.NativeHost.runtime.env = name =>
    name === 'PMJS_STRICT_COMPAT' ? '1' : undefined;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../..',
    'js/pmjs-core/compatibility.js'), 'utf8'), sandbox);
  const parent = new sandbox.PIXI.Container();
  const root = parent.addChild(new sandbox.PIXI.Container());
  for (let index = 0; index < 6; index++) root.addChild(sprite());
  root.children[4]._renderWebGL = function() {
    throw new Error('unsupported hook must not be invoked');
  };
  assert.throws(() => sandbox.renderNativeStage(root),
    /unsupported native capability: render\.render-method: Sprite\._renderWebGL/);
  assert.equal(harness.submitted.length, 0);
  assert.equal(sandbox.renderNativeStage._ready, false);
  assert.equal(root.parent, parent);
  delete root.children[4]._renderWebGL;
  sandbox.renderNativeStage(root);
  assert.equal(harness.submitted.length, 1);
  assert.equal(sandbox.renderNativeStage._ready, true);
});

test('a rejected render override permits recovery on the same objects', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const child = root.addChild(sprite());
  child.renderWebGL = function() {};
  assert.throws(() => sandbox.renderNativeStage(root), /render.render-method/);
  assert.throws(() => sandbox.renderNativeStage(root), /render.render-method/);
  assert.equal(harness.submitted.length, 0);
  delete child.renderWebGL;
  sandbox.renderNativeStage(root);
  assert.equal(sandbox.renderNativeStage._framesTotal, 1);
  assert.equal(sandbox.renderNativeStage._framesDegraded || 0, 0);
});

test('structural tile layers cannot bypass render-method reporting', () => {
  const harness = makeHarness();
  const { sandbox } = harness;
  const root = new sandbox.PIXI.Container();
  root.addChild({ pointsBuf: [], textures: [], renderWebGL() {} });
  assert.throws(() => sandbox.submitNativeScene(root), /render.render-method/);
  assert.deepEqual(harness.compatHits, [
    ['render.render-method', 'Object.renderWebGL']
  ]);
});

test('real compatibility observations preserve exact frames while unsupported hits degrade them', () => {
  for (const strict of [false, true]) {
    const h = makeHarness(), { sandbox, sprite } = h;
    sandbox.NativeHost.runtime = { env: name => name === 'PMJS_STRICT_COMPAT' && strict ? '1' : undefined };
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/pmjs-core/compatibility.js'), 'utf8'), sandbox);
    const root = new sandbox.PIXI.Container(), cached = sprite();
    cached._cacheAsBitmap = true;
    cached._cacheData = { sprite: sprite() };
    root.addChild(cached);
    const render = () => sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null,
      sandbox.PMJS.pixi4.getStageRenderOptions(root));
    render(); render();
    assert.equal(sandbox.PMJS.compat.count('render.'), 0);
    assert.equal(sandbox.renderNativeStage._framesDegraded || 0, 0);
    const custom = sprite(); custom.pluginName = 'custom'; root.addChild(custom);
    if (strict) {
      const submissions = h.submitted.length;
      assert.throws(render, /unsupported native capability/);
      assert.equal(h.submitted.length, submissions);
    } else {
      render(); render();
      assert.equal(sandbox.renderNativeStage._framesDegraded, 2);
    }
  }
});
