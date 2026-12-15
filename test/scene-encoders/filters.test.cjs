'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { makeHarness, packetNode, submitOnly } = require('../helpers/scene-encoder-harness.cjs');

test('active blur filter takes the advanced lane and stays correct', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const filtered = sprite();
  filtered._filters = [new sandbox.PIXI.filters.BlurFilter(4, 2)];
  root.addChild(filtered);
  const packet = submitOnly(harness, root);
  assert.deepEqual(harness.counts,
    { filterPlans: 1, rectMasks: 0, alphaMasks: 0 });
  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 6, 1, 7]);
});

test('filter parameter mutation re-renders without changing structure', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const filter = new sandbox.PIXI.filters.BlurFilter(4, 2);
  const filtered = sprite();
  filtered._filters = [filter];
  root.addChild(filtered);
  const first = submitOnly(harness, root);
  filter.blur = 8;
  const second = submitOnly(harness, root);
  assert.equal(first.count, second.count);
  assert.deepEqual(
    first.metadata.filter((_, index) => index % 7 === 0),
    second.metadata.filter((_, index) => index % 7 === 0));

  assert.notDeepEqual(first.values, second.values);
  assert.equal(first.values[41 + 7], 2);
  assert.equal(second.values[41 + 7], 4);
});

test('unsupported filters render unfiltered and log the filter', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const filtered = sprite();
  filtered._filters = [{ enabled: true }];
  root.addChild(filtered);
  root.addChild(sprite());
  harness.submitted.length = 0;
  harness.compatHits.length = 0;
  assert.equal(sandbox.submitNativeScene(root), true);
  assert.equal(harness.submitted.length, 1);
  assert.deepEqual(harness.compatHits,
    [['render.filter', 'Sprite:Object']]);
  assert.deepEqual(harness.submitted[0].metadata.filter((_, index) => index % 7 === 0),
    [0, 1, 1]);
});

test('effect resolution returns a clip without changing an earlier plan', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const node = sprite();
  const clip = { left: 1, top: 2, right: 3, bottom: 4 };
  const previous = sandbox.resolveNativeAdvancedEffects(node, null,
    [{ enabled: true }], null, null, -1, clip);
  const plan = sandbox.resolveNativeAdvancedEffects(node, null,
    [{ enabled: true }], null, null, -1, null);
  assert.equal(previous.clip, clip);
  assert.equal(plan.blur, 0);
  assert.equal(plan.groups.length, 0);
  assert.equal(plan.clip, null);
});

test('aborted visual encoders preserve a neutral transformed parent for children', () => {
  const harness = makeHarness();
  const { sandbox, makeTexture, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const texture = makeTexture(16, 16);
  texture.rotate = 1;
  const failed = new sandbox.PIXI.extras.TilingSprite(texture, 16, 16);
  failed.x = 30;
  failed.y = 12;
  failed.alpha = 0.4;
  failed.addChild(sprite(8, 8));
  root.addChild(failed);
  harness.submitted.length = 0;
  assert.equal(sandbox.submitNativeScene(root), true);
  const packet = harness.submitted[0];
  assert.deepEqual(harness.compatHits,
    [['render.texture-rotation', '1']]);
  assert.equal(packet.count, 3);
  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0),
    [0, 0, 1]);
  assert.equal(packetNode(packet, 2).parent, 1,
    'child must remain parented to the degraded node');
  assert.equal(packet.values[41 + 4], 30);
  assert.equal(packet.values[41 + 5], 12);
  assert.ok(Math.abs(packet.values[41 + 6] - 0.4) < 0.000001);
});

test('a filter with a built-in constructor name cannot impersonate its shader', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  const impostor = class BlurFilter {
    constructor() { this.enabled = true; this.blur = 3; this.quality = 1; }
  };
  const filtered = sprite();
  filtered._filters = [new impostor()];
  root.addChild(filtered);
  assert.equal(sandbox.submitNativeScene(root), true);
  assert.equal(harness.submitted.length, 1);
  assert.deepEqual(harness.compatHits,
    [['render.filter', 'Sprite:BlurFilter']]);
  assert.deepEqual(harness.submitted[0].metadata.filter((_, index) => index % 7 === 0),
    [0, 1]);
});

test('filtered scenes submit and keep readiness', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  root.addChild(sprite());
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  assert.equal(harness.submitted.length, 1);
  assert.equal(sandbox.renderNativeStage._ready, true);
  const filtered = sprite();
  filtered._filters = [{ enabled: true }];
  root.addChild(filtered);
  const parent = root.parent;
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  assert.equal(harness.submitted.length, 2);
  assert.equal(sandbox.renderNativeStage._ready, true);
  assert.equal(root.parent, parent);
  assert.deepEqual(harness.compatHits.slice(-1),
    [['render.filter', 'Sprite:Object']]);
});

test('production counts filter hits without quitting', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  root.addChild(sprite());
  sandbox.NativeHost.runtime.env = () => undefined;
  const filtered = sprite();
  filtered._filters = [{ enabled: true }];
  root.addChild(filtered);
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  assert.equal(harness.submitted.length, 2);
  assert.equal(sandbox.renderNativeStage._ready, true);
  assert.deepEqual(harness.compatHits,
    [['render.filter', 'Sprite:Object'], ['render.filter', 'Sprite:Object']]);
});

test('strict and headless hits throw with the capability', () => {
  for (const [setting, value] of [
    ['PMJS_STRICT_COMPAT', '1'], ['PMJS_DIALOG_MODE', 'headless'],
    ['PMJS_DIALOG_MODE', 'strict']
  ]) {
    const harness = makeHarness();
    const { sandbox, sprite } = harness;
    const root = new sandbox.PIXI.Container();
    const filtered = sprite();
    filtered._filters = [{ enabled: true }];
    root.addChild(filtered);
    sandbox.NativeHost.runtime.env = name =>
      name === setting ? value : undefined;
    sandbox.PMJS.compat.hit = (kind, detail) => {
      harness.compatHits.push([kind, String(detail)]);
      throw new Error('unsupported native capability: ' + kind);
    };
    assert.throws(() => sandbox.renderNativeStage(root),
      /unsupported native capability: render\.filter/);
    assert.equal(harness.submitted.length, 0);
    assert.equal(sandbox.renderNativeStage._ready, false);
  }
});

test('PMJS_STRICT_COMPAT rejects an unsupported filter before submission', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  sandbox.NativeHost.runtime.env = name =>
    name === 'PMJS_STRICT_COMPAT' ? '1' : undefined;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../..',
    'js/pmjs-core/compatibility.js'), 'utf8'), sandbox);
  const root = new sandbox.PIXI.Container();
  const filtered = sprite();
  filtered._filters = [{ enabled: true }];
  root.addChild(filtered);
  assert.throws(() => sandbox.renderNativeStage(root),
    /unsupported native capability: render\.filter/);
  assert.equal(harness.submitted.length, 0);
  assert.equal(sandbox.renderNativeStage._ready, false);
});

test('native submit failure clears readiness and restores the stage parent', () => {
  const harness = makeHarness();
  const { sandbox, sprite } = harness;
  const root = new sandbox.PIXI.Container();
  root.addChild(sprite());
  sandbox.renderNativeStage(root, undefined, undefined, undefined, false, null, sandbox.PMJS.pixi4.getStageRenderOptions(root));
  const parent = root.parent;
  sandbox.NativeHost.scene.submit = () => { throw new Error('addon rejected packet'); };

  assert.throws(() => sandbox.renderNativeStage(root), /addon rejected packet/);
  assert.equal(sandbox.renderNativeStage._ready, false);
  assert.equal(root.parent, parent);
  assert.equal(harness.submitted.length, 1);
});

for (const filters of [undefined, null, []]) {
  test(`scene filter selection inspects current filters=${String(filters)}`, () => {
    const harness = makeHarness();
    const root = new harness.sandbox.PIXI.Container();
    root._filters = filters;
    const selected = [];
    const preflight = harness.sandbox.pmjsPixiRenderPreflight;
    const select = preflight.filters;
    preflight.filters = (node, producer) => { selected.push(node); return select(node, producer); };
    submitOnly(harness, root);
    assert.equal(selected.includes(root), true);
  });
}

test('empty filtered containers retain their filter scope', () => {
  const harness = makeHarness(), { sandbox } = harness;
  const root = new sandbox.PIXI.Container(), empty = new sandbox.PIXI.Container();
  empty._filters = [new sandbox.PIXI.filters.BlurFilter(4, 1)];
  root.addChild(empty);
  const packet = submitOnly(harness, root);
  assert.deepEqual(packet.metadata.filter((_, index) => index % 7 === 0), [0, 6, 0, 7]);
});
