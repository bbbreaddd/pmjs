'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../../patches/omori/settled-character-sprites.js'), 'utf8');

// A reduced engine: the ordinary update recomputes everything the patch may leave alone.
const engine = `
function Game_Event(state) { Object.assign(this, state); }
Game_Event.prototype.pattern = function() { return $gameMap.slippery && !this._stepAnime ? 2 : this._pattern < 3 ? this._pattern : 1; };
Game_Event.prototype.screenX = function() { return Math.round(Math.ceil($gameMap.adjustX(this._realX) * 32 + 16) + this._spriteOffsetX); };
Game_Event.prototype.screenY = function() { return Math.round(Math.ceil((this._realY - $gameMap._displayY) * 32 + 32 - (this._isObjectCharacter ? 0 : 6) - this._jumpCount) + this._spriteOffsetY); };
Game_Event.prototype.setupPage = function() {};
function Sprite() {} Sprite.prototype.update = function() { this.children.forEach(function(child) { child.updates++; }); };
function Sprite_Base() {} Sprite_Base.prototype = Object.create(Sprite.prototype);
Sprite_Base.prototype.update = function() { Sprite.prototype.update.call(this); };
function Sprite_Character(character) {
  Object.assign(this, { _character: character, x: 0, y: 0, z: 0, visible: true, alpha: 1, blendMode: 0, children: [], anchor: { y: 1 }, parent: {},
    _frame: { x: 0, y: 0, width: 0, height: 0 }, _animationSprites: [], _hiding: false, _bushDepth: 0, _bitmap: null });
}
Sprite_Character.prototype = Object.create(Sprite_Base.prototype);
Sprite_Character.prototype.setCharacter = function(character) { this._character = character; };
Sprite_Character.prototype.refreshMiniLabel = function() { if (this._miniLabel) this._miniLabel._text = this._miniLabel.next || ''; };
Sprite_Character.prototype.update = function() {
  var c = this._character; full++;
  Sprite_Base.prototype.update.call(this);
  this.visible = !this._hiding && !c._transparent;
  this._bitmap = bitmaps[c._characterName + (c._tileId || '')];
  var w = this._bitmap.width / 12, h = this._bitmap.height / 8;
  this._frame = { x: ((c._customFrameX === null ? c._characterIndex % 4 * 3 : c._customFrameX) + c.pattern()) * w, y: (c._direction - 2) / 2 * h,
    width: c._singleFrame ? this._bitmap.width : w, height: h };
  this.x = c.screenX(); this.y = c.screenY(); this.z = c._priorityType * 2;
  if (c._balloonId > 0) { c._balloonId = 0; c._balloonPlaying = true; this._balloonSprite = {}; }
  else { this._balloonSprite = null; c._balloonPlaying = false; }
  this.alpha = c._opacity / 255; this.blendMode = c._blendMode; this._bushDepth = c._bushDepth; this.anchor.y = c._bobble ? 2 : 1;
  if (c.label) { if (this._labelDelay === undefined) this._labelDelay = 2; if (this._labelDelay > 0) this._labelDelay--; else if (!this._miniLabel) this._miniLabel = { _text: c.label, parent: {} }; }
};
function Game_Map() { this._displayX = 0; this._displayY = 0; this._tileset = 1; this.slippery = false; this.loop = false; }
Game_Map.prototype = { constructor: Game_Map, tilesetId() { return this._tileset; }, tileWidth() { return 32; }, tileHeight() { return 32; },
  displayX() { return this._displayX; }, displayY() { return this._displayY; }, isLoopHorizontal() { return this.loop; }, isLoopVertical() { return false; },
  adjustX(x) { return this.loop && x < this._displayX ? x - this._displayX + 20 : x - this._displayX; } };
function Spriteset_Map() {} Spriteset_Map.prototype.update = function() { sprites.forEach(function(sprite) { sprite.update(); }); };
function image(size, ready) { return { width: size, height: size, ready: ready, isReady() { return this.ready; } }; }
var bitmaps = { a: image(96, true), b: image(192, true), slow: image(0, false), a7: image(48, true) };
var Graphics = { width: 640, height: 480 };
var $gameMap = new Game_Map(), spriteset = new Spriteset_Map(), sprites = [], full = 0;
`;

function world({ patched = true, mismatch = null, reviewed = true, mods = null, before = '' } = {}) {
  const refused = [];
  let install;
  const context = vm.createContext({ PMJS: {
    omori: { sourceIdentity: () => ({ reviewed, mods }) }, methods: { sourceMismatch: () => mismatch },
    omoriSettledEvents: { mayBeSlippery: map => map.slippery },
    optimizations: { register() {}, isEnabled: () => true, refuse(_id, reason) { refused.push(reason); } },
    phases: { on(_phase, _id, callback) { install = callback; } } } });
  vm.runInContext(engine + before, context);
  if (patched) { vm.runInContext(source, context); install(); }
  const run = code => vm.runInContext(code, context);
  run(`var e = new Game_Event({ _x: 3, _y: 4, _realX: 3, _realY: 4, _jumpCount: 0, _tileId: 0, _characterName: 'a', _characterIndex: 1, _isObjectCharacter: false,
    _pattern: 1, _stepAnime: false, _direction: 2, _singleFrame: false, _opacity: 255, _blendMode: 0, _bushDepth: 0, _transparent: false, _priorityType: 1,
    _customFrameX: null, _customFrameY: null, _customFrameWidth: null, _customFrameHeight: null, _spriteOffsetX: 2, _spriteOffsetY: -3, _balloonId: 0 });
    var s = new Sprite_Character(e); sprites = [s]; spriteset.update(); full = 0;`);
  return { refused, run, view: () => run(`JSON.stringify([s.x, s.y, s.z, s.visible, s.alpha, s.blendMode, s._frame, s.anchor.y, !!s._balloonSprite, s._miniLabel, e._balloonPlaying,
    s._bushDepth, s.children])`) };
}

test('an unchanged character only moves its sprite', () => {
  const plain = world({ patched: false }), settled = world();
  for (const change of ['', '$gameMap._displayX = 1.40625', '$gameMap._displayY = 2.03125', 'e._realX = 3.4', 'e._realY = 1.7', 'e._isObjectCharacter = true', 'e._spriteOffsetX = 5',
    'e._jumpCount = 4', '$gameMap.loop = true; $gameMap._displayX = 9']) {
    for (const w of [plain, settled]) w.run(change + '; spriteset.update()');
    assert.equal(settled.view(), plain.view(), change);
  }
  assert.equal(settled.run('full'), 0);
  assert.equal(plain.run('full'), 9);
});

test('every change of the character or its sprite runs the ordinary update', () => {
  for (const change of ["e._characterName = 'b'", "e._characterName = 'slow'", 'e._characterIndex = 2', 'e._tileId = 7', 'e._pattern = 2', 'e._direction = 8', 'e._singleFrame = true',
    'e._customFrameX = 4', 'e._opacity = 90', 'e._blendMode = 1', 'e._bushDepth = 12', 'e._transparent = true', 'e._priorityType = 2', 'e._balloonId = 3', 'e._bobble = {}',
    '$gameMap._tileset = 2', '$gameMap.slippery = true', 's.children.push({ updates: 0 })', 's.visible = false', 's.alpha = 0.5', 's.blendMode = 3', 's.anchor.y = 0', 's._hiding = true',
    's._frame.x = 77', 'bitmaps.a.width = 192', "e.label = 'hello'; e.setupPage()"]) {
    const plain = world({ patched: false }), settled = world();
    for (let frame = 0; frame < 5; frame++) {
      for (const w of [plain, settled]) w.run((frame ? '' : change) + '; spriteset.update()');
      assert.equal(settled.view(), plain.view(), change + ' frame ' + frame);
    }
    assert.ok(settled.run('full') > 0, change);
  }
});

test('labels, late overrides and updates outside the map sprites stay ordinary', () => {
  const w = world();
  w.run('spriteset.update()');
  assert.equal(w.run('full'), 0);
  w.run('s.update()');
  assert.equal(w.run('full'), 1);
  w.run("s._miniLabel = { _text: '', next: 'text' }; spriteset.update(); full = 0; spriteset.update()");
  assert.equal(w.run('full'), 0);
  w.run('s.refreshMiniLabel(); spriteset.update(); spriteset.update()');
  assert.equal(w.run('full'), 2);
  w.run('s._miniLabel = undefined; spriteset.update(); full = 0; Game_Event.prototype.pattern = function() { return 0; }; spriteset.update(); spriteset.update()');
  assert.equal(w.run('full'), 2);
});

test('unknown sources keep the ordinary update', () => {
  for (const options of [{ mismatch: { method: 'x' } }, { reviewed: false }]) {
    const w = world(options);
    assert.equal(w.refused.length, 1);
    w.run('spriteset.update()');
    assert.equal(w.run('full'), 1);
  }
  const w = world({ mods: { valid: false } });
  w.run('spriteset.update()');
  assert.equal(w.run('full'), 1);
});

test('a sprite that kept an old appearance while off the screen is not taken for settled', () => {
  // omori.offscreen-characters only places far sprites and leaves their frame for the update that brings them back.
  const plain = world({ patched: false });
  const wrap = `(function() {
    var full = Sprite_Character.prototype.update;
    Sprite_Character.prototype.update = function() {
      var c = this._character;
      if ((this.x < -96 || this.x > 736) && (c.screenX() < -96 || c.screenX() > 736)) { this.x = c.screenX(); this.y = c.screenY(); return; }
      return full.apply(this, arguments);
    };
  })();`;
  const early = world({ patched: true, before: wrap });
  for (const target of [plain, early]) {
    for (const step of ['e._realX = 60', 'e._direction = 8; e._pattern = 2', '', '$gameMap._displayX = 57', '']) target.run(step + '; spriteset.update()');
  }
  assert.equal(early.view(), plain.view());
});
