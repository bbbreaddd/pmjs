'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createHash } = require('node:crypto');

const runtimeRoot = path.resolve(__dirname, '..');
const optimizationsSource = fs.readFileSync(
  path.join(runtimeRoot, 'js/pmjs-core/optimizations.js'), 'utf8');
const source = fs.readFileSync(
  path.join(runtimeRoot, 'js/pmjs-plugins/olivia/horror-effects.js'), 'utf8');

function createKnownOliviaSprite() {
  function Sprite() {
    this.children = [];
    this.filterReads = 0;
    this.filters = {};
    Object.defineProperty(this, '_horrorFilters', {
      get() { this.filterReads++; return this.filters; },
      set(value) { this.filters = value; }
    });
  }
  Sprite.prototype.synchronizeHorrorFiltersWithSource = function() {
    Object.assign(this.filters, this._horrorFiltersSource?._horrorFilters);
  };
  Sprite.prototype.updateHorrorEffects = function() {
    for (const name of ['Noise', 'Glitch', 'TV']) this['updateHorror' + name]();
  };
  Sprite.prototype.updateHorrorNoise = function() {
    const effect = this._horrorFilters.noiseFilter;
    if (effect?.animated) effect.seed = 0.5;
  };
  Sprite.prototype.updateHorrorGlitch = function() {
    const effect = this._horrorFilters.glitchFilter;
    if (effect) effect.refreshRequest = false;
  };
  Sprite.prototype.updateHorrorTV = function() {
    const effect = this._horrorFilters.tvFilter;
    if (effect?.animated) effect.time = effect.time + effect.aniSpeed;
  };
  Sprite.effects = {
    ___Sprite_update___() {
      for (const child of this.children) child.update();
    }
  };
  Sprite.prototype.update = function() {
    this.synchronizeHorrorFiltersWithSource();
    Sprite.effects.___Sprite_update___.call(this);
    this.updateHorrorEffects();
  };
  return Sprite;
}

const fixturePrototype = createKnownOliviaSprite().prototype;
const fixtureHashes = {
  'afc0c175fbd5adfb4ffc57345ca0aea27ec1338fe74789c2c3599dca1c001594': fixturePrototype.update,
  'e97a11a96fdaba2f99bfc3e769ab7dd15f7d9c152062c59a2654576da596b7ea': fixturePrototype.synchronizeHorrorFiltersWithSource,
  'ed434d771eafc138202664abed6f2c0f86e3142910c285bf9ca7efdbabf4d4ef': fixturePrototype.constructor.effects.___Sprite_update___,
  '5a2e127a3a66d10dbac9ea5a08ce2f600c8c51737d8e60141b8e3fab61f4b66f': fixturePrototype.updateHorrorEffects,
  '5886848c86d64f40d6342cd985179c8d0f328e8d4231011f044ebcd3b8c2d686': fixturePrototype.updateHorrorNoise,
  '1dfffbc540671e82481f9d99431290422c72a8c1b036a25c68e52708457b406c': fixturePrototype.updateHorrorGlitch,
  'f5469ca6d318fe389e00824aa5daf6f698f3e4a300b21a79372910c5434f2254': fixturePrototype.updateHorrorTV
};
const fixtureSource = Object.entries(fixtureHashes).reduce((text, [hash, fn]) =>
  text.replace(hash, createHash('sha256').update(Function.prototype.toString.call(fn).replace(/\r\n/g, '\n')).digest('hex')), source);

const registrySources = {
  lifecycle: 'js/pmjs-rpgmaker/lifecycle.js',
  methods: 'js/pmjs-core/methods.js',
  plugins: 'js/pmjs-rpgmaker/plugins.js',
};

function loadRegistrySupport(sandbox) {
  for (const [name, file] of Object.entries(registrySources)) {
    vm.runInContext(fs.readFileSync(path.join(runtimeRoot, file), 'utf8'),
      sandbox, { filename: file });
  }
}

function loadAdapter(extra = {}) {
  const sandbox = Object.assign({ console, __pmjsBuiltinRequire: require }, extra);
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-core/config.js'), 'utf8'), sandbox);
  vm.runInContext(optimizationsSource, sandbox, { filename: 'optimizations.js' });
  loadRegistrySupport(sandbox);
  vm.runInContext(fixtureSource, sandbox, { filename: 'olivia-horror-effects.js' });
  return { sandbox };
}

test('registers plugins.olivia.horror-effects optimization', () => {
  const { sandbox } = loadAdapter();
  assert.equal(sandbox.PMJS.optimizations.isEnabled('plugins.olivia.horror-effects'), true);
  assert.ok(sandbox.PMJS.optimizations.ids().includes('plugins.olivia.horror-effects'));
});

test('Olivia fast path skips inactive work and preserves active plugin updates for known Olivia implementation', () => {
  const Sprite = createKnownOliviaSprite();
  const { sandbox } = loadAdapter({
    Sprite,
    Olivia: { HorrorEffects: {} }
  });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');

  const inactive = new Sprite();
  inactive.updateHorrorEffects();
  assert.equal(inactive.filterReads, 1);

  const filtered = new Sprite();
  filtered._horrorFilters = { noiseFilter: { animated: true },
    glitchFilter: { refreshRequest: true },
    tvFilter: { animated: true, time: 0, aniSpeed: 2 } };
  filtered.updateHorrorEffects();
  assert.ok(filtered.filters.noiseFilter.seed >= 0);
  assert.equal(filtered.filters.glitchFilter.refreshRequest, false);
  assert.equal(filtered.filters.tvFilter.time, 2);
});

test('Olivia integration leaves unknown outer wrappers on reference behavior', () => {
  const Sprite = createKnownOliviaSprite();
  let customStateUpdates = 0;
  let noiseUpdates = 0;

  Sprite.prototype.updateHorrorEffects = function composedWrapper() {
    customStateUpdates++;
    this.updateHorrorNoise();
  };
  Sprite.prototype.updateHorrorNoise = function() {
    noiseUpdates++;
  };

  const { sandbox } = loadAdapter({
    Sprite,
    Olivia: { HorrorEffects: {} }
  });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');

  const sprite = new Sprite();
  sprite.updateHorrorEffects();
  assert.equal(customStateUpdates, 1);
  assert.equal(noiseUpdates, 1);

  sprite._horrorFilters = { noiseFilter: {} };
  sprite.updateHorrorEffects();
  assert.equal(customStateUpdates, 2);
  assert.equal(noiseUpdates, 2);
});

test('Olivia dispatcher guard does not skip an overridden delegated method', () => {
  const Sprite = createKnownOliviaSprite();
  const { sandbox } = loadAdapter({
    Sprite, Olivia: { HorrorEffects: {} }
  });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');
  const sprite = new Sprite();
  let extendedCalls = 0;
  sprite.updateHorrorNoise = function() { extendedCalls++; };
  sprite.updateHorrorEffects();
  assert.equal(extendedCalls, 1);
  assert.ok(sprite.filterReads >= 2);
});

test('Olivia leaves a recognized dispatcher untouched when a delegate is composed', () => {
  const Sprite = createKnownOliviaSprite();
  const dispatcher = Sprite.prototype.updateHorrorEffects;
  let composedCalls = 0;
  Sprite.prototype.updateHorrorNoise = function() { composedCalls++; };
  const { sandbox } = loadAdapter({
    Sprite, Olivia: { HorrorEffects: {} }
  });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');
  assert.equal(Sprite.prototype.updateHorrorEffects, dispatcher);
  const sprite = new Sprite();
  sprite.updateHorrorEffects();
  assert.equal(composedCalls, 1);
  assert.ok(sprite.filterReads >= 2);
});

test('Olivia fast path is inert when the plugin is absent', () => {
  function Sprite() {}
  const update = function() {
    this.updateHorrorNoise();
    this.updateHorrorGlitch();
    this.updateHorrorTV();
  };
  Sprite.prototype.updateHorrorEffects = update;
  const { sandbox } = loadAdapter({ Sprite });
  assert.equal(sandbox.Sprite.prototype.updateHorrorEffects, update);
});

test('Olivia adapter activates on its trigger plugin and ignores others', () => {
  const sandbox = { console, __pmjsBuiltinRequire: require };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/pmjs-core/config.js'), 'utf8'), sandbox);
  vm.runInContext(optimizationsSource, sandbox, { filename: 'optimizations.js' });
  loadRegistrySupport(sandbox);
  vm.runInContext(fixtureSource, sandbox, { filename: 'olivia-horror-effects.js' });

  sandbox.Sprite = createKnownOliviaSprite();
  sandbox.Olivia = { HorrorEffects: {} };
  const before = sandbox.Sprite.prototype.updateHorrorEffects;

  sandbox.PMJS.plugins.execute('SomeOtherPlugin', function() {});
  assert.equal(sandbox.Sprite.prototype.updateHorrorEffects, before);

  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  assert.equal(sandbox.Sprite.prototype.updateHorrorEffects, before);
  sandbox.PMJS.phases.emit('afterGuestPlugins');
  assert.notEqual(sandbox.Sprite.prototype.updateHorrorEffects, before);
  assert.equal(sandbox.Sprite.prototype._pmjsOliviaInstalled, true);
});

test('Olivia optimization disabled via disableOptimizations leaves stock behavior', () => {
  const Sprite = createKnownOliviaSprite();
  const { sandbox } = loadAdapter({
    Sprite,
    Olivia: { HorrorEffects: {} },
    PMJS_GAME_CONFIG: { disableOptimizations: ['plugins.olivia.horror-effects'] }
  });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');

  const inactive = new Sprite();
  inactive.updateHorrorEffects();
  assert.equal(inactive.filterReads, 3);
});

test('idle sprites resume on the first child, source, effect or replaced hook', () => {
  const Sprite = createKnownOliviaSprite();
  const original = Sprite.prototype.update;
  const { sandbox } = loadAdapter({ Sprite, Olivia: { HorrorEffects: Sprite.effects } });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');
  const sprite = new Sprite();
  const calls = [];
  assert.notEqual(Sprite.prototype.update, original);
  sprite.update();
  assert.equal(sprite.filterReads, 1);
  sprite.children.push({ update() { calls.push('child'); } });
  sprite.update();
  sprite.children.pop();
  const tvFilter = { animated: true, time: 0, aniSpeed: 2 };
  sprite._horrorFiltersSource = { _horrorFilters: { tvFilter } };
  sprite.update();
  assert.equal(tvFilter.time, 2);
  sprite._horrorFiltersSource = null;
  sprite.update();
  assert.equal(tvFilter.time, 4);
  delete sprite.filters.tvFilter;

  sprite.updateHorrorNoise = () => calls.push('noise');
  sprite.update();
  delete sprite.updateHorrorNoise;
  Sprite.effects.___Sprite_update___ = () => calls.push('replaced');
  sprite.update();
  assert.deepEqual(calls, ['child', 'noise', 'replaced']);
});

test('normal execution retains guest synchronization and later hooks', () => {
  const Sprite = createKnownOliviaSprite();
  const synchronize = Sprite.prototype.synchronizeHorrorFiltersWithSource;
  const { sandbox } = loadAdapter({
    Sprite, Olivia: { HorrorEffects: {} }
  });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');
  assert.equal(Sprite.prototype.synchronizeHorrorFiltersWithSource, synchronize);
  const sprite = new Sprite();
  let hookCalls = 0;
  sprite.synchronizeHorrorFiltersWithSource = function() {
    hookCalls++;
    return synchronize.apply(this, arguments);
  };
  sprite.synchronizeHorrorFiltersWithSource();
  sprite.updateHorrorEffects();
  assert.equal(sprite.filters.tvFilter, undefined);
  sprite._horrorFiltersSource = {
    _horrorFilters: { tvFilter: { animated: true, time: 0, aniSpeed: 2 } }
  };
  sprite.synchronizeHorrorFiltersWithSource();
  sprite.updateHorrorEffects();
  assert.equal(hookCalls, 2);
  assert.equal(sprite._horrorFilters.tvFilter.time, 2);
});

test('inactive effects skip work while active effects and late aliases remain authored', () => {
  const Sprite = createKnownOliviaSprite();
  const { sandbox } = loadAdapter({
    Sprite,
    Olivia: { HorrorEffects: {} },
  });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');
  const sprite = new Sprite();
  sprite.synchronizeHorrorFiltersWithSource();
  sprite.updateHorrorEffects();
  assert.equal(sprite.filterReads, 1);

  sprite._horrorFilters.tvFilter = { animated: true, time: 0, aniSpeed: 2 };
  sprite.updateHorrorEffects();
  assert.equal(sprite._horrorFilters.tvFilter.time, 2);

  delete sprite._horrorFilters.tvFilter;
  sprite.updateHorrorEffects();

  let hookCalls = 0;
  const original = Sprite.prototype.updateHorrorNoise;
  Sprite.prototype.updateHorrorNoise = function() {
    hookCalls++;
    return original.apply(this, arguments);
  };

  sprite.updateHorrorEffects();
  assert.equal(hookCalls, 1);

});

test('custom dispatchers retain their work and guard only inactive known leaves', () => {
  const Sprite = createKnownOliviaSprite();
  const dispatch = Sprite.prototype.updateHorrorEffects;
  Sprite.prototype.updateHorrorEffects = function() {
    this.hookCalls = (this.hookCalls || 0) + 1;
    return dispatch.apply(this, arguments);
  };
  const { sandbox } = loadAdapter({
    Sprite,
    Olivia: { HorrorEffects: {} },
  });
  sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
  sandbox.PMJS.phases.emit('afterGuestPlugins');
  const sprite = new Sprite();
  sprite.updateHorrorEffects();
  assert.equal(sprite.hookCalls, 1);

  assert.equal(sprite.filters.tvFilter, undefined);

  sprite._horrorFilters.tvFilter = { animated: true, time: 0, aniSpeed: 1 };
  sprite.updateHorrorEffects();
  assert.equal(sprite.hookCalls, 2);
  assert.equal(sprite._horrorFilters.tvFilter.time, 1);

});

for (const method of ['updateHorrorNoise', 'updateHorrorGlitch', 'updateHorrorTV']) {
  test('Olivia preserves added work retaining all stock tokens in ' + method, () => {
    for (const composedDispatcher of [false, true]) {
      const Sprite = createKnownOliviaSprite();
      const original = Sprite.prototype[method];
      Sprite.prototype[method] = Function('return ' + original.toString().replace('{',
        '{ this.extraCalls = (this.extraCalls || 0) + 1;'))();
      const modified = Sprite.prototype[method];
      if (composedDispatcher) {
        const dispatcher = Sprite.prototype.updateHorrorEffects;
        Sprite.prototype.updateHorrorEffects = function() {
          this.outerCalls = (this.outerCalls || 0) + 1;
          return dispatcher.apply(this, arguments);
        };
      }
      const { sandbox } = loadAdapter({ Sprite, Olivia: { HorrorEffects: {} } });
      sandbox.PMJS.plugins.execute('Olivia_HorrorEffects', function() {});
      sandbox.PMJS.phases.emit('afterGuestPlugins');
      const sprite = new Sprite();
      sprite.updateHorrorEffects(); sprite.updateHorrorEffects();
      assert.equal(sprite.extraCalls, 2);
      assert.equal(Sprite.prototype[method], modified);
      if (composedDispatcher) assert.equal(sprite.outerCalls, 2);
    }
  });
}
