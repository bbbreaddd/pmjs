'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {loadPmjsRuntime, runModule} = require('../../helpers/runtime-context.cjs');

function fixture(reviewed = true) {
  class Event {
    screenX() { return this.x; }
    screenY() { return 100; }
    screenZ() { return 3; }
  }
  class Character {}
  const c = Object.assign(new Event(), {
    x: 900, _characterName: 'npc', _customFrameWidth: null, _customFrameHeight: null
  });
  const sprite = Object.assign(new Character(), {
    x: 900, y: 100, _character: c, _characterName: c._characterName, _horrorFiltersSource: c,
    children: [], _animationSprites: [], bitmap: {}, _frame: {width: 32, height: 48},
    anchor: {x: 0.5, y: 1}, scale: {x: 1, y: 1}, skew: {x: 0, y: 0}, pivot: {x: 0, y: 0}
  });
  const base = {Sprite_Character_update() {
    this.x = c.screenX();
    this._frame.x = c._pattern * 32;
    this.opacity = c._opacity;
    return 'ordinary';
  }};
  const icons = {Sprite_Character_update() {}};
  const graph = {reviewed, mods: {valid: true}};
  const ctx = loadPmjsRuntime({
    Game_Event: Event, Sprite_Character: Character, Graphics: {width: 640, height: 480},
    $gameMap: {}, $gameScreen: {_zoomScale: 1}, _TDS_: {OmoriBASE: base},
    Liquid: {Eventcons: icons}, Yanfly: {EML: {Sprite_Character_update() {}}},
    PMJS: {omori: {sourceIdentity: () => graph}, optimizations: {register() {}, isEnabled: () => true},
      phases: {on(_phase, _id, install) { install(); }}}
  }, ['js/pmjs-core/methods.js']);
  ctx.PMJS.methods.matchesSource = () => true;
  runModule(ctx, 'patches/omori/offscreen-characters.js');
  return {sprite, c, graph, icons, ctx, tick: () => base.Sprite_Character_update.call(sprite)};
}

test('offscreen events follow the camera and refresh appearance on the first tick inside the margin', () => {
  const {sprite, c, tick} = fixture();
  c.x = 737;
  c._pattern = 2;
  c._opacity = 90;
  tick();
  assert.deepEqual([sprite.x, sprite.y, sprite.z], [737, 100, 3]);
  assert.equal(sprite._frame.x, undefined);
  c.x = 736;
  assert.equal(tick(), 'ordinary');
  assert.deepEqual([sprite.x, sprite._frame.x, sprite.opacity], [736, 64, 90]);
  c.x = -900;
  assert.equal(tick(), 'ordinary');
  sprite.scale.x = -5;
  c.x = -160;
  assert.equal(tick(), 'ordinary');
});

test('pending work, effect sources and changed graphics still update at a distance', () => {
  const {sprite, c, tick, ctx} = fixture();
  for (const [owner, fields] of [
    [c, {_animationId: 2, _animationPlaying: true, _balloonId: 2, _balloonPlaying: true,
      _eventIndex: 1, _horrorFilters: {tvFilter: {}}, reflections: [{}], _characterName: 'changed', _bushDepth: 1}],
    [sprite, {_animationSprites: [{}], _balloonSprite: {}, _miniLabel: {}, _labelDelay: 0,
      _eventconSprite: {}, children: [{}], _horrorFilters: {glitchFilter: {}}, rotation: 1}],
    [ctx.$gameMap, {_reflection: [{}]}], [ctx.$gameScreen, {_zoomScale: 0.5}]
  ]) {
    for (const [key, value] of Object.entries(fields)) {
      const previous = owner[key];
      owner[key] = value;
      assert.equal(tick(), 'ordinary', key);
      owner[key] = previous;
    }
  }
  assert.equal(tick(), undefined);
});

test('unreviewed plugins and late changes use the original chain', () => {
  assert.equal(fixture(false).tick(), 'ordinary');
  const {graph, icons, tick} = fixture();
  graph.mods.valid = false;
  assert.equal(tick(), 'ordinary');
  graph.mods.valid = true;
  icons.Sprite_Character_update = () => {};
  assert.equal(tick(), 'ordinary');
});
