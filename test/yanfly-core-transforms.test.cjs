'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { loadPmjsRuntime } = require('./helpers/runtime-context.cjs');
const { pinSourceFingerprint } = require('./helpers/reviewed-function-fixture.cjs');
const source = fs.readFileSync(require.resolve('../js/pmjs-plugins/yanfly/core-engine.js'), 'utf8');

function fixture(known = true) {
  const equivalents = new Map();
  const c = loadPmjsRuntime({
    __pmjsBuiltinRequire: require,
    pmjsPixiRenderPreflight: {
      registerTransformEquivalent(method, predecessor, round, valid) {
        equivalents.set(method, { predecessor, round, valid });
      }
    }
  });
  vm.runInContext(`
    function Sprite(parent) {
      this.parent = parent;
      this._boundsID = 0;
      this.visible = true;
      this.alpha = 0.5;
      this.children = [];
      this.worldTransform = {tx: 1.7, ty: -1.2};
      this.transform = {updateTransform() {}};
    }
    var Yanfly = {Core: {Sprite_updateTransform: function() {
      this.transform.updateTransform(this.parent.transform);
    }}};
    Sprite.prototype.updateTransform = function() {
      Yanfly.Core.Sprite_updateTransform.call(this);
      this.worldTransform.tx = Math.floor(this.worldTransform.tx);
      this.worldTransform.ty = Math.floor(this.worldTransform.ty);
    };
  `, c);
  const original = c.Sprite.prototype.updateTransform;
  let adapter = pinSourceFingerprint(source, 'reviewed', original);
  const predecessor = c.Yanfly.Core.Sprite_updateTransform;
  if (known) adapter = pinSourceFingerprint(adapter, 'reviewedContainer', predecessor);
  vm.runInContext(adapter, c);
  c.PMJS.phases.emit('afterGuestPlugins');
  const node = new c.Sprite({ worldAlpha: 0.5, transform: {} });
  return { c, node, equivalents, original };
}

test('rounded sprites visit visible children before flooring each parent', () => {
  const { c, node, equivalents, original } = fixture();
  const replacement = c.PMJS.plugins.yanflySpriteTransform;
  assert.equal(replacement.original, original);
  assert.equal(replacement.method, node.updateTransform);
  assert.ok(equivalents.has(original) && equivalents.has(node.updateTransform));
  const child = new c.Sprite(node);
  node.children.push(child, { visible: false });
  child.children.push({ visible: true, updateTransform() {
    assert.equal(child.worldAlpha, 0.125);
    assert.equal(node.worldTransform.tx, 1.7);
    node.worldTransform.tx = 7.9;
  } });
  node.updateTransform();
  assert.equal(node.worldTransform.tx, 7);
  assert.equal(child.worldTransform.ty, -2);
  assert.equal(child._boundsID, 1);
});

test('unknown or replaced predecessors retain their callbacks', () => {
  const { c, node, equivalents } = fixture();
  c.Yanfly.Core.Sprite_updateTransform = function() { this.worldTransform.tx = 31.8; };
  assert.equal(equivalents.get(node.updateTransform).valid(), false);
  node.updateTransform();
  assert.equal(node.worldTransform.tx, 31);
  const unknown = fixture(false);
  assert.equal(unknown.node.updateTransform, unknown.original);
});
