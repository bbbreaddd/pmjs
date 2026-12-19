'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {loadPmjsRuntime, runModule} = require('../../helpers/runtime-context.cjs');

function fixture(reviewed = true) {
  let draws = 0;
  const order = [];
  class Glitch {
    constructor() {
      this.animated = true;
      this.slices = 5;
      this.refresh();
    }
    refresh() {
      draws += this.slices ? 4 * this.slices - 2 : 0;
      this.pattern = draws;
    }
  }
  class Character {
    constructor() {
      this._horrorFiltersGlitchSpecial = true;
      this._filters = [new Glitch()];
      this._horrorFilters = {glitchFilter: this._filters[0]};
    }
    updateHorrorEffects() {
      this.updateHorrorNoise();
      this.updateHorrorGlitch();
      this.updateHorrorTV();
    }
    updateHorrorNoise() { order.push('noise'); }
    updateHorrorTV() { order.push('tv'); }
    updateHorrorGlitchEffect() { order.push('animate'); }
    updateHorrorGlitch() {
      const current = this._horrorFilters.glitchFilter;
      const next = new Glitch();
      if (current.slices !== next.slices) {
        next.slices = current.slices;
        next.refresh();
      }
      this._filters[0] = this._horrorFilters.glitchFilter = next;
      this.updateHorrorGlitchEffect(next);
      this.updateHorrorGlitchEffect(next);
    }
  }
  const graph = {reviewed, mods: {valid:true}};
  const c = loadPmjsRuntime({Sprite_Character: Character, PIXI:{filters:{GlitchFilter:Glitch}},
    Math:{random() { return ++draws; }},
    PMJS:{omori:{sourceIdentity:()=>graph}, optimizations:{register(){},isEnabled:()=>true},
      phases:{on(_phase,_name,install){install();}}}}, ['js/pmjs-core/methods.js']);
  c.PMJS.methods.matchesSource = () => true;
  const original = Character.prototype.updateHorrorEffects;
  runModule(c, 'patches/omori/character-glitch.js');
  return {sprite:new Character(), original, graph, order, draws:()=>draws};
}

test('character glitch keeps both animation calls and random stream through slice changes', () => {
  const a = fixture(), b = fixture();
  const prior = a.sprite._filters[0];
  a.sprite.updateHorrorEffects();
  b.original.call(b.sprite);
  const owned = a.sprite._filters[0];
  assert.notEqual(owned, prior);
  for (const slices of [0, 0, 5, 12, 11, 0]) {
    a.order.length = 0;
    for (const f of [a,b]) f.sprite._filters[0].slices = slices;
    a.sprite.updateHorrorEffects();
    b.original.call(b.sprite);
    assert.equal(a.draws(), b.draws());
    assert.deepEqual(a.order, ['noise','animate','animate','tv']);
    assert.equal(a.sprite._filters[0], owned);
    if (slices) assert.equal(owned.pattern, b.sprite._filters[0].pattern);
  }
});

test('foreign filters and changed character hooks go through the plugin', () => {
  for (const edit of [
    f => { f.graph.mods.valid = false; },
    f => { f.sprite.updateHorrorGlitchEffect = () => {}; },
    f => { f.sprite._horrorFilters.glitchFilter = f.sprite._filters[0] = new f.sprite._filters[0].constructor(); }
  ]) {
    const f = fixture();
    f.sprite.updateHorrorEffects();
    edit(f);
    const before = f.sprite._filters[0];
    f.sprite.updateHorrorEffects();
    assert.notEqual(f.sprite._filters[0], before);
  }
  const unknown = fixture(false);
  assert.equal(unknown.sprite.updateHorrorEffects, unknown.original);
});
