'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.resolve(__dirname, '../../../patches/omori/step-prop-batches.js'), 'utf8');

function fixture(configure = () => {}) {
  const released = [];
  class Container {
    constructor() {
      this.children = [];
      this.position = {set: (x, y) => Object.assign(this, {x, y})};
    }
    addChild(child) { return this.addChildAt(child, this.children.length); }
    addChildAt(child, index) { this.children.splice(index, 0, child); child.parent = this; return child; }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; }
    destroy() {}
  }
  class RectTileLayer extends Container {
    constructor(z, textures) { super(); this.points = []; this.textures = textures; }
    addRect(...point) { this.points.push(point); }
  }
  class Game_CharacterBase {
    setOpacity(value) { this._opacity = value; }
  }
  class Game_Character extends Game_CharacterBase {}
  class Game_Event extends Game_Character {
    constructor(x, pattern) {
      super();
      Object.assign(this, {_realX: x, _realY: x, _opacity: 255, _priorityType: 0, _moveType: 0,
        _trigger: 2, _stepAnime: true, _stepAnimationBehavior: 'LEFT TO RIGHT', _pattern: pattern,
        _characterName: 'Prop', _animationCount: 0});
    }
    start() { this.started = true; }
    hasStepAnime() { return this._stepAnime; }
    isOriginalPattern() { return this._pattern === this.originalPattern; }
    isMoving() { return false; }
    isJumping() { return false; }
    bushDepth() { return 0; }
    opacity() { return this._opacity; }
    isTransparent() { return false; }
    tileId() { return 0; }
    characterName() { return this._characterName; }
    pattern() { return this._pattern; }
    animationWait() { return 9; }
    screenX() { return this._realX * 48 + camera.x + (this._spriteOffsetX || 0); }
    screenY() { return this._realY * 48 + camera.y + (this._spriteOffsetY || 0); }
    balloonId() { return 0; }
    animationId() { return 0; }
    tick() {
      if (!this._stepAnime) return;
      if (++this._animationCount === 9) {
        this._animationCount = 0;
        this._pattern = (this._pattern + 1) % 3;
      }
    }
  }
  class Sprite_Character extends Container {
    constructor(event, spriteId) {
      super();
      Object.assign(this, {_character: event, spriteId, z: 1, visible: true, renderable: true,
        alpha: 1, tint: 0xffffff, anchor: {x: 0.5, y: 1}, scale: {x: 1, y: 1},
        bitmap: {isReady: () => true}, texture: {baseTexture: base, _frame: {x: 0, y: 0, width: 48, height: 48}}});
      this.updates = 0;
      this.update();
    }
    patternWidth() { return 48; }
    patternHeight() { return 48; }
    characterBlockX() { return (this._character._characterIndex || 0) % 4 * 3; }
    characterBlockY() { return Math.floor((this._character._characterIndex || 0) / 4) * 4; }
    characterPatternX() { return this._character.pattern(); }
    characterPatternY() { return ((this._character._direction || 2) - 2) / 2; }
    setFrame(x, y, width, height) { this.texture._frame = {x, y, width, height}; }
    hide() { this.visible = false; }
    update() {
      if (this._labelDelay > 0) this._labelDelay--;
      this.x = this._character.screenX();
      this.y = this._character.screenY();
      if (!this.skipFrame) {
        this.texture._frame.x = (this.characterBlockX() + this.characterPatternX()) * 48;
        this.texture._frame.y = (this.characterBlockY() + this.characterPatternY()) * 48;
      }
      this.updates++;
    }
  }
  class Tilemap extends Container {
    _compareChildOrder(a, b) { return a.z - b.z || a.y - b.y || a.spriteId - b.spriteId; }
    _sortChildren() { this.children.sort(this._compareChildOrder.bind(this)); }
  }
  class Spriteset_Map {
    update() { for (const child of this._tilemap.children) child.update?.(); }
  }
  class Scene_Map { terminate() {} }
  const camera = {x: 0, y: 0}, base = {scaleMode: 1};
  const events = [new Game_Event(2, 0), new Game_Event(3, 1)];
  configure(events, Game_Event);
  const sprites = events.map((event, index) => new Sprite_Character(event, index + 1));
  sprites.forEach(sprite => { sprite.z = sprite._character._priorityType * 2 + 1; });
  const stage = new Scene_Map();
  stage._spriteset = new Spriteset_Map();
  const tilemap = stage._spriteset._tilemap = new Tilemap();
  stage._spriteset._characterSprites = sprites;
  sprites.forEach(sprite => tilemap.addChild(sprite));
  const pmjs = {
    optimizations: {register() {}, isEnabled: () => true},
    phases: {on(phase, id, fn) { fn(); }},
    omori: {sourceIdentity: () => ({reviewed: true})}, pixi4: {}
  };
  let handle = 0;
  vm.runInNewContext(source, {
    PMJS: pmjs,
    PIXI: {Container, tilemap: {RectTileLayer, TileRenderer: {SCALE_MODE: 1}}},
    Game_Event, Game_CharacterBase, Game_Character, Sprite_Character, Tilemap, Spriteset_Map, Scene_Map,
    ImageManager: {isReady: () => true}, $gameMap: {tiledData: {}, isLoopHorizontal: () => false, isLoopVertical: () => false},
    ensureNativeRectTileLayer: () => ++handle, pmjsReleaseNativeGeometry: rect => released.push(rect)
  });
  return {stage, tilemap, camera, events, sprites, released, diagnostics: pmjs.omoriStepPropBatches.diagnostics};
}

test('advances the prebuilt frames from ordinary event updates and releases all phases on a write', () => {
  const f = fixture();
  f.stage._spriteset.update();
  const [batch] = f.tilemap.children;
  assert.equal(f.tilemap.children.length, 1);
  assert.equal(f.diagnostics().sprites, 2);
  assert.deepEqual(batch.children[0].points.map(point => point[1]), [0, 48]);
  const updates = f.sprites.map(sprite => sprite.updates);
  f.camera.x = -7;
  for (let i = 0; i < 9; i++) {
    f.events.forEach(event => event.tick());
    f.stage._spriteset.update();
  }
  assert.equal(batch.x, -7);
  assert.deepEqual(batch.children[0].points.map(point => point[1]), [48, 96]);
  assert.deepEqual(f.sprites.map(sprite => sprite.updates), updates);
  f.events[0].start();
  assert.equal(f.events[0].started, true);
  assert.equal(f.tilemap.children[0], batch);
  assert.equal(f.diagnostics().fallbacks, 0);
  f.events[0].setOpacity(128);
  assert.deepEqual(f.sprites.map(sprite => sprite.updates), updates);
  f.stage._spriteset.update();
  assert.deepEqual(f.sprites.map(sprite => sprite.updates), updates.map(value => value + 1));
  assert.deepEqual(f.tilemap.children, f.sprites);
  assert.equal(f.events[0].opacity(), 128);
  assert.equal(f.released.length, 3);
  assert.equal(f.diagnostics().fallbacks, 1);
  f.stage.terminate();
  assert.equal(f.released.length, 3);
});

test('offscreen props enter the viewport on the current animation frame and facing', () => {
  const f = fixture(events => { events[1]._characterIndex = 5; });
  f.camera.x = 800;
  for (const sprite of f.sprites) sprite.skipFrame = true;
  f.events[1]._direction = 6;
  for (let i = 0; i < 18; i++) f.events.forEach(event => event.tick());
  f.stage._spriteset.update();
  assert.equal(f.diagnostics().sprites, 2);
  f.camera.x = 0;
  f.stage._spriteset.update();
  const [batch] = f.tilemap.children;
  assert.equal(batch.x, -800);
  assert.deepEqual(batch.children[0].points.map(point => point.slice(1, 3)), [[96, 0], [144, 288]]);
  for (let i = 0; i < 9; i++) f.events.forEach(event => event.tick());
  f.stage._spriteset.update();
  assert.deepEqual(batch.children[0].points.map(point => point.slice(1, 3)), [[0, 0], [192, 288]]);
});

test('restores the sprites when a same-priority node enters their traversal interval', () => {
  const f = fixture();
  f.stage._spriteset.update();
  const other = {z: 1, y: 120, spriteId: 8};
  f.tilemap.addChild(other);
  f.stage._spriteset.update();
  f.tilemap._sortChildren();
  assert.deepEqual(f.tilemap.children, [f.sprites[0], other, f.sprites[1]]);
  assert.equal(f.released.length, 3);
});

test('keeps a separate run active after a sort conflict or an event write', () => {
  for (const cause of ['sort', 'opacity']) {
    const f = fixture((events, Game_Event) => {
      const third = new Game_Event(5, 0), fourth = new Game_Event(6, 1);
      third._stepAnimationBehavior = fourth._stepAnimationBehavior = 'LOOP';
      events.push(third, fourth);
    });
    f.stage._spriteset.update();
    const [first, second] = f.tilemap.children;
    assert.equal(f.diagnostics().batches, 2);
    if (cause === 'sort') f.tilemap.addChild({z: 1, y: 120, spriteId: 8});
    else f.events[0].setOpacity(128);
    const updates = f.sprites.slice(2).map(sprite => sprite.updates);
    const oldFrame = second.children[0];
    for (let i = 0; i < 9; i++) {
      f.events.forEach(event => event.tick());
      f.stage._spriteset.update();
    }
    assert.ok(!f.tilemap.children.includes(first));
    assert.ok(f.tilemap.children.includes(second));
    assert.notEqual(second.children[0], oldFrame);
    assert.deepEqual(f.sprites.slice(2).map(sprite => sprite.updates), updates);
    assert.equal(f.released.length, 3);
    f.stage.terminate();
    assert.equal(f.released.length, 7);
  }
});

test('restores independent sprite offsets when either end of the batch changes', () => {
  for (const index of [0, 1]) {
    const f = fixture();
    f.stage._spriteset.update();
    f.events[index]._spriteOffsetX = 10;
    f.events[index]._spriteOffsetY = -6;
    f.stage._spriteset.update();
    assert.deepEqual(f.tilemap.children, f.sprites);
    assert.deepEqual(f.sprites.map(sprite => [sprite.x, sprite.y]),
      f.events.map(event => [event.screenX(), event.screenY()]));
    assert.equal(f.released.length, 3);
  }
});

test('restores the ordinary sprites before hide returns without updating them', () => {
  const f = fixture();
  f.stage._spriteset.update();
  const updates = f.sprites.map(sprite => sprite.updates);
  f.camera.x = -7;
  for (let i = 0; i < 9; i++) {
    f.events.forEach(event => event.tick());
    f.stage._spriteset.update();
  }
  f.sprites[1].hide();
  assert.deepEqual(f.tilemap.children, f.sprites);
  assert.equal(f.sprites[1].visible, false);
  assert.equal(f.sprites[0].x, f.events[0].screenX());
  assert.equal(f.sprites[0].texture._frame.x, 48);
  assert.deepEqual(f.sprites.map(sprite => sprite.updates), updates);
});

test('detects direct visibility and renderability writes at the next traversal', () => {
  for (const property of ['visible', 'renderable']) {
    const f = fixture();
    f.stage._spriteset.update();
    f.sprites[1][property] = false;
    f.stage._spriteset.update();
    assert.deepEqual(f.tilemap.children, f.sprites);
    assert.equal(f.sprites[1][property], false);
  }
});

test('does not compile an Extra Movement Frames animation as a stock phase cycle', () => {
  const f = fixture();
  f.events[0].isEmfCharacter = () => true;
  f.stage._spriteset.update();
  assert.deepEqual(f.tilemap.children, f.sprites);
  assert.equal(f.diagnostics().batches, 0);
});

test('retains one exact frame per static prop and restores an unexpected pattern change', () => {
  const f = fixture(events => {
    for (const event of events) {
      event._stepAnime = false;
      event.originalPattern = event._pattern;
    }
  });
  f.stage._spriteset.update();
  const [batch] = f.tilemap.children;
  const [geometry] = batch.children;
  assert.deepEqual(geometry.points.map(point => point[1]), [0, 48]);
  assert.equal(f.diagnostics().staticSprites, 2);
  f.camera.y = -12;
  f.events[0]._animationCount = 19;
  f.stage._spriteset.update();
  assert.equal(batch.children[0], geometry);
  assert.equal(batch.y, 84);
  assert.equal(f.diagnostics().fallbacks, 0);
  f.events[1]._pattern = 2;
  f.stage._spriteset.update();
  assert.deepEqual(f.tilemap.children, f.sprites);
  assert.equal(f.sprites[1].texture._frame.x, 96);
  assert.equal(f.released.length, 1);
});

test('preserves both priority bands and detects interleaving in the upper band', () => {
  const f = fixture((events, Event) => {
    events.push(new Event(2, 2), new Event(3, 1));
    for (const event of events.slice(2)) event._priorityType = 2;
  });
  const player = {z: 3, y: 120, spriteId: 8};
  f.tilemap.addChild(player);
  f.stage._spriteset.update();
  assert.deepEqual(f.tilemap.children.map(node => node.z), [1, 3, 5]);
  const [lower] = f.tilemap.children;
  assert.equal(f.diagnostics().aboveSprites, 2);
  for (let i = 0; i < 9; i++) {
    f.events.forEach(event => event.tick());
    f.stage._spriteset.update();
  }
  assert.deepEqual(f.tilemap.children[2].children[0].points.map(point => point[1]), [0, 96]);
  const upper = {z: 5, y: 120, spriteId: 9};
  f.tilemap.addChild(upper);
  f.stage._spriteset.update();
  f.tilemap._sortChildren();
  assert.deepEqual(f.tilemap.children, [lower, player, f.sprites[2], upper, f.sprites[3]]);
  assert.equal(f.released.length, 3);
});

test('batches static props above characters using one retained phase', () => {
  const f = fixture(events => {
    for (const event of events) {
      event._priorityType = 2;
      event._stepAnime = false;
      event.originalPattern = event._pattern;
    }
  });
  const player = {z: 3, y: 500, spriteId: 8};
  f.tilemap.addChild(player);
  f.stage._spriteset.update();
  const [first, batch] = f.tilemap.children;
  assert.equal(first, player);
  assert.equal(batch.z, 5);
  assert.equal(f.diagnostics().aboveSprites, 2);
  assert.equal(f.diagnostics().staticSprites, 2);
  f.stage.terminate();
  assert.equal(f.released.length, 1);
});

test('allows delayed mini-label setup to finish before admitting a static run', () => {
  const f = fixture(events => {
    for (const event of events) {
      event._stepAnime = false;
      event.originalPattern = event._pattern;
    }
  });
  f.sprites[0]._labelDelay = 3;
  f.stage._spriteset.update();
  f.stage._spriteset.update();
  assert.deepEqual(f.tilemap.children, f.sprites);
  f.stage._spriteset.update();
  assert.equal(f.diagnostics().staticSprites, 2);
});
