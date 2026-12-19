'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function screenEffects(globals = {}) {
  const loaded = new Map();
  const phases = new Map();
  const context = {
    ...globals,
    ConfigManager: { screenEffectsEnabled: false },
    Spriteset_Base: function Spriteset_Base() {},
    PMJS: {
      config: {},
      plugins: { onLoaded(name, owner, callback) { loaded.set(name, callback); } },
      phases: { on(name, owner, callback) { phases.set(name, callback); } },
      methods: { own() {} }
    }
  };
  context.globalThis = context;
  context.Spriteset_Base.prototype.createScreenEffectFilters = function() {
    this._ase_blur_filter = { enabled: true };
    this._ase_zblur_filter = { enabled: true };
    this._ase_glow_filter = { enabled: true };
    this._ase_wave_filter = { enabled: true };
    this._ase_dist_filter = context.distortion || { enabled: true };
    this.otherFilter = { enabled: true };
  };
  context.Spriteset_Base.prototype.update = function() {
    if (context.ConfigManager.screenEffectsEnabled) {
      this._ase_blur_filter.enabled = true;
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../../patches/omori/plugins.js'), 'utf8'),
    context);
  loaded.get('Aries001_AnimationScreenEffects')();
  phases.get('afterGuestPlugins')();
  return context;
}

test('disabled OMORI screen effects stay disabled across creation and option changes', () => {
  const context = screenEffects();
  const spriteset = new context.Spriteset_Base();
  spriteset.createScreenEffectFilters();
  const names = ['_ase_blur_filter', '_ase_zblur_filter', '_ase_glow_filter',
    '_ase_wave_filter', '_ase_dist_filter'];
  for (const name of names) assert.equal(spriteset[name].enabled, false, name);
  assert.equal(spriteset.otherFilter.enabled, true);

  context.ConfigManager.screenEffectsEnabled = true;
  spriteset.update();
  assert.equal(spriteset._ase_blur_filter.enabled, true);
  context.ConfigManager.screenEffectsEnabled = false;
  spriteset.update();
  for (const name of names) assert.equal(spriteset[name].enabled, false, name);
  assert.equal(spriteset.otherFilter.enabled, true);
});

test('a collected distortion filter retires only its own generated canvas cache entry', () => {
  const cache = Object.create(null);
  const registrations = [];
  let finalize;
  const context = screenEffects({
    FinalizationRegistry: class {
      constructor(callback) { finalize = callback; }
      register(owner, entry) { registrations.push({ owner, entry }); }
    },
    PIXI: {
      utils: { BaseTextureCache: cache },
      BaseTexture: { removeFromCache(id) { delete cache[id]; } }
    }
  });
  function create(id, ids = [id]) {
    const canvas = { _pixiId: id };
    const base = cache[id] = { source: canvas, textureCacheIds: ids };
    context.distortion = { _canvas: canvas, texture: { baseTexture: base } };
    new context.Spriteset_Base().createScreenEffectFilters();
    return base;
  }
  const first = create('canvas_1');
  assert.equal(registrations[0].owner, context.distortion);
  assert.equal(cache.canvas_1, first);
  context.ConfigManager.screenEffectsEnabled = true;
  create('canvas_2');
  const replacement = cache.canvas_2 = {};
  create('named');
  create('canvas_3', ['canvas_3', 'shared']);
  assert.equal(registrations.length, 2);
  for (const { entry } of registrations) finalize(entry);
  assert.equal(cache.canvas_1, undefined);
  assert.equal(first.source._pixiId, 'canvas_1');
  assert.equal(cache.canvas_2, replacement);
  assert.ok(cache.named && cache.canvas_3);
});

test('adapter can follow a plugin manifest without a trailing semicolon', () => {
  const registrations = [];
  const context = { PMJS: {
    config: {},
    plugins: { onLoaded(name) { registrations.push(name); } },
    methods: { own() {} },
  } };
  vm.runInNewContext('var $plugins = []\n' +
    fs.readFileSync(path.join(__dirname, '../../../patches/omori/plugins.js'), 'utf8'), context);
  assert.equal(context.$plugins.length, 0);
  assert.deepEqual(registrations, ['GTP_CoreUpdates', 'Aries001_AnimationScreenEffects']);
});


test('keyed encrypted plugins execute while the data decryptor stays original', () => {
  const crypto=require('node:crypto'), key='0123456789abcdef0123456789abcdef';
  const iv=Buffer.alloc(16,7),cipher=crypto.createCipheriv('aes-256-ctr',Buffer.from(key),iv);
  const bytes=Buffer.concat([iv,cipher.update('globalThis.decodedPlugin=41;'),cipher.final()]);
  const loaded=new Map(),phases=new Map(),methods=[];
  const context={Buffer,__pmjsBuiltinRequire:require,Encryption:{decrypt:contents=>contents},
    document:{createElement:()=>({})},PluginManager:{_path:'js/plugins/',loadScript(){this.ordinary=(this.ordinary||0)+1;}},
    NativeHost:{runtime:{},fs:{readText:()=>key,exists:name=>name==='js/plugins/Example.OMORI',readBytes:()=>bytes}},
    PMJS:{config:{omori:{encryptionKeyFile:'private-key'}},
      plugins:{onLoaded:(name,owner,fn)=>loaded.set(name,fn)},phases:{on:(name,owner,fn)=>phases.set(name,fn)},methods:{own:definition=>methods.push(definition)}}};
  context.pmjsExecuteScriptElement=script=>vm.runInContext(script.textContent,realm);
  const realm=vm.createContext(context),original=context.Encryption.decrypt;
  const source=fs.readFileSync(path.join(__dirname,'../../../patches/omori/plugins.js'),'utf8');
  vm.runInContext(source,realm);loaded.get('GTP_CoreUpdates')();
  assert.equal(context.Encryption._key,key);assert.equal(methods[0].replace(original),original);
  phases.get('beforePlugins')();context.PluginManager.loadScript('Example.js');
  assert.equal(context.decodedPlugin,41);
  context.PluginManager.loadScript('Plain.js');assert.equal(context.PluginManager.ordinary,1);
  context.NativeHost.fs.readText=()=> 'invalid';assert.throws(()=>vm.runInContext(source,realm),/32 hexadecimal/);
  context.NativeHost.fs.readText=()=>null;assert.throws(()=>vm.runInContext(source,realm),/32 hexadecimal/);
});

test('OMORI asset decryption accepts both encrypted bytes and already-decoded request bytes', () => {
  const { createGameFiles } = require('../../../patches/omori/game-files.cjs');
  const key = Buffer.alloc(16, 7), plain = Buffer.from('OggS synthetic audio payload');
  const body = Buffer.from(plain); for (let i = 0; i < 16; i++) body[i] ^= key[i];
  const encrypted = Buffer.concat([Buffer.from('5250474d560000000003010000000000', 'hex'), body]);
  const files = createGameFiles({ native: { fs: { exists: name => name === 'data/System.json' } },
    read: () => Buffer.from(JSON.stringify({ encryptionKey: key.toString('hex') })) });
  const methods = [], decryptors = new Map();
  const context = { NativeHost: { runtime: { omoriFiles: files } }, Decrypter: {},
    PMJS: { config: {}, images: { addRpgmvDecryptor: (decrypt, current) => decryptors.set(decrypt, current) },
      plugins: { onLoaded() {} }, phases: { on() {} }, methods: { own: method => methods.push(method) } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../../patches/omori/plugins.js'), 'utf8'), context);
  const definition = methods.find(method => method.method === 'decryptArrayBuffer');
  assert.equal(definition.getTarget(), context.Decrypter);
  const decrypt = definition.replace(() => { throw new Error('raw-only decoder'); });
  assert.deepEqual(Buffer.from(decrypt(encrypted)), plain);
  assert.deepEqual(Buffer.from(decrypt(plain)), plain);
  const current = decryptors.get(decrypt), decodeMedia = files.decodeMedia;
  assert.equal(current(), true);
  files.decodeMedia = value => value;
  assert.equal(current(), false);
  files.decodeMedia = decodeMedia;
  assert.equal(current(), true);
  context.NativeHost.runtime.omoriFiles = null;
  assert.equal(current(), false);
  const ordinary = () => {};
  assert.equal(definition.replace(ordinary), ordinary);
});

test('Photo Album Extended exports the decoded picture without decrypting it twice', () => {
  const bytes = Buffer.from('PNG fixture bytes'), reads = [], writes = [], methods = [];
  const legacy = function() { const decryptRPGMV = () => { throw new Error('duplicate decryption'); }; return decryptRPGMV('img/pictures/nowyouknow.rpgmvp'); };
  const context = { saveNowYouKnow: legacy,
    NativeHost: { runtime: { omoriFiles: { read(name) { reads.push(name); return bytes; } } } },
    require: name => { assert.equal(name, 'fs'); return { writeFileSync: (name, data) => writes.push([name, data]) }; },
    PMJS: { config: {}, plugins: { onLoaded() {} }, phases: { on() {} }, methods: { own: definition => methods.push(definition) } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../../patches/omori/plugins.js'), 'utf8'), context);
  context.window = context;
  const definition = methods.find(method => method.method === 'saveNowYouKnow');
  definition.replace(legacy)();
  assert.deepEqual(reads, ['img/pictures/nowyouknow.png']);
  assert.deepEqual(writes, [['nowyouknow.png', bytes]]);
  const unrelated = () => 7;
  assert.equal(definition.replace(unrelated), unrelated);
});

test('a guest turn-order option retains its fixed-order branch', () => {
  const context = { __pmjsBuiltinRequire: require,
    BattleManager: { fixedOrder: [0, 1] },
    PMJS: { config: {}, plugins: { onLoaded() {} }, phases: { on() {} } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../../js/pmjs-core/methods.js'), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../../patches/omori/plugins.js'), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../../patches/omori/legacy-array-sort.js'), 'utf8'), context);
  vm.runInNewContext(`
    const members = [20, 90, 50, 50, 100, 300].map((agi, id) => ({
      agi, isAlive: () => id !== 4, isBattleMember: () => id !== 5
    }));
    const $gameParty = { members: () => members };
    BattleManager.getActorInputOrder = function() {
      if (!this.useAgility) return this.fixedOrder;
      const list = $gameParty.members().map((actor, index) =>
        [index, actor.agi, actor.isAlive() && actor.isBattleMember()]);
      list.sort((a, b) => b[1] > a[1]);
      return list.filter(member => member[2]).map(member => member[0]);
    };
  `, context);
  const original = context.BattleManager.getActorInputOrder;
  context.PMJS.methods.install();
  assert.equal(context.BattleManager.getActorInputOrder, original);
  assert.deepEqual(context.BattleManager.getActorInputOrder(), [0, 1]);
  context.BattleManager.useAgility = true;
  assert.deepEqual(Array.from(context.BattleManager.getActorInputOrder()), [1, 2, 3, 0]);
});

test('legacy sort preserves NW.js short-array comparison order and delegates other inputs', () => {
  const context = vm.createContext({ __pmjsBuiltinRequire: require });
  vm.runInContext(`
    const nativeSort = Array.prototype.sort;
    const cases = [
      () => [2, , 1],
      () => [2, undefined, 1],
      () => Array.from({length: 11}, (_, index) => index),
      () => new Proxy([2, 1], {}),
      () => Object.freeze([2, 1]),
    ];
    function observe(array, sort) {
      const calls = [];
      let error;
      try { sort.call(array, (a, b) => { calls.push([a, b]); return a > b; }); }
      catch (caught) { error = caught.name; }
      return JSON.stringify({ array, calls, error });
    }
  `, context);
  vm.runInContext('void 0;\n' +
    fs.readFileSync(path.join(__dirname, '../../../patches/omori/legacy-array-sort.js'), 'utf8'), context);
  assert.equal(vm.runInContext('observe([20, 90, 50, 70], Array.prototype.sort)', context),
    '{"array":[20,50,70,90],"calls":[[20,90],[90,50],[20,50],[90,70],[50,70]]}');
  assert.equal(vm.runInContext('cases.every(make => observe(make(), [].sort) === observe(make(), nativeSort))',
    context), true);
  assert.throws(() => vm.runInContext('[].sort.call(null)', context), { name: 'TypeError' });
});

test('qualified action order matches the historical eleven-battler tie order', () => {
  const guest = () => 'guest order';
  let install;
  const context = vm.createContext({
    __pmjsBuiltinRequire: require,
    BattleManager: { makeActionOrders: guest },
    PMJS: { phases: { on(_phase, _id, callback) { install = callback; } },
      methods: { matchesSource: () => false } }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../../patches/omori/legacy-array-sort.js'), 'utf8'), context);
  install();
  assert.equal(context.BattleManager.makeActionOrders, guest);
  context.PMJS.methods.matchesSource = method => method === guest;
  install();
  const speeds = [11, 7, 15, 6, 15, 15, 15, 15, 15, 15, 15];
  const calls = [];
  const battlers = speeds.map((value, id) => ({ id, speed: () => value, makeSpeed() { calls.push(id); } }));
  context.$gameParty = { members: () => battlers.slice(0, 4) };
  context.$gameTroop = { members: () => battlers.slice(4) };
  context.BattleManager.makeActionOrders();
  assert.deepEqual(Array.from(context.BattleManager._actionBattlers, battler => battler.id),
    [5, 10, 2, 9, 4, 8, 6, 7, 0, 1, 3]);
  assert.deepEqual(calls, battlers.map(battler => battler.id));
  context.BattleManager._preemptive = true;
  context.BattleManager.makeActionOrders();
  assert.deepEqual(Array.from(context.BattleManager._actionBattlers, battler => battler.id), [2, 0, 1, 3]);
});
