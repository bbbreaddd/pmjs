'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../../../patches/omori/offscreen-tile-objects.js'), 'utf8');

function fixture() {
  const context = vm.createContext({
    PMJS: {
      optimizations: { register() {}, isEnabled: () => true },
      phases: { on(_phase, _id, install) { install(); } },
      omori: { sourceIdentity: () => ({ reviewed: true }) },
      yedRetainedTiles: {}
    }
  });
  vm.runInContext(`
    function Sprite(x) {
      Object.assign(this, { x, y: 100, width: 32, height: 32, layerId: 0,
        visible: true, renderable: true, children: [], alpha: 1,
        anchor: {x:.5,y:1}, pivot: {x:0,y:0}, scale: {x:1,y:1}, skew: {x:0,y:0}
      });
    }
    var Sprite_Base = Sprite;
    function Scene_Map() {}
    var stage = new Scene_Map(), SceneManager = {_scene:stage};
    var $gameScreen = {_zoomScale:1};
    var nativeSceneScreen = true, nativeSceneFilterDepth = 0, nativeSceneFilterResolution = 1;
    var nativeSceneRenderer = {screen:{width:640,height:480}}, nativeTransformParent = {};
    var far = new Sprite(1000), near = new Sprite(20), child = new Sprite(900);
    child.children.push({});
    var objects = [far, near, child], observed, fail = false;
    var parent = {worldTransform:{a:1,b:0,c:0,d:1,tx:0,ty:0},parent:stage};
    var map = {parent,x:0,y:0,scale:{x:1,y:1},skew:{x:0,y:0},pivot:{x:0,y:0},
      tiledData:{layers:[{type:'objectgroup'}]}};
    for (const sprite of objects) sprite.parent = map;
    stage._spriteset = {_tilemap:map};
    var Graphics = {
      width:640,height:480,
      render() {
        PMJS.yedRetainedTiles.prepareObjectView(map, objects);
        observed = objects.map(node => node.visible);
        if (fail) throw new Error('render failed');
      }
    };
  `, context);
  vm.runInContext(source, context);
  return context;
}

test('offscreen tile objects regain visibility after rendering and after an exception', () => {
  const c = fixture();
  c.Graphics.render(c.stage);
  assert.deepEqual(Array.from(c.observed), [false, true, true]);
  assert.equal(c.far.visible, true);
  c.fail = true;
  assert.throws(() => c.Graphics.render(c.stage), /render failed/);
  assert.equal(c.far.visible, true);
});

test('filtered screens and custom tile effects keep the ordinary render path', () => {
  const c = fixture();
  c.parent._filters = [{}];
  c.Graphics.render(c.stage);
  assert.deepEqual(Array.from(c.observed), [true, true, true]);
  c.parent._filters = null;
  c.far.updateTransform = () => { throw new Error('unexpected call'); };
  c.Graphics.render(c.stage);
  assert.deepEqual(Array.from(c.observed), [true, true, true]);
});
