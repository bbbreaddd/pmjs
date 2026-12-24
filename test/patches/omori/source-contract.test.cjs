'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');
test('source identity canonicalizes plugin aliases and line endings and retains live mod invalidation',()=>{
  let reads=0;
  const mods={digest:'mod-a',valid:true,pluginNames:{obfuscated:'@mod/0'}};
  const inputs={'js/plugins.js':'manifest\r\n','js/plugins/obfuscated.js':'plugin\r\n'};
  const c=loadPmjsRuntime({__pmjsBuiltinRequire:require,$plugins:[{name:'obfuscated',status:true},{name:'disabled',status:false}],
    PMJS:{omori:{modSourceIdentity:()=>mods}},readGameBytes(file){reads++;return Buffer.from(inputs[file]);}},[]);
  runModule(c,'patches/omori/source-contract.js');
  const identity=c.PMJS.omori.sourceIdentity();
  const expected=crypto.createHash('sha256').update('manifest\n').update('@mod/0\0').update('plugin\n').update('\0modloader\0mod-a').digest('hex');
  assert.equal(identity.digest,expected);assert.equal(identity.reviewed,false);assert.equal(reads,2);
  mods.valid=false;assert.equal(c.PMJS.omori.sourceIdentity().mods.valid,false);assert.equal(reads,2);
});

test('tile digest extends the plugin graph before the mod suffix without reading plugins twice', () => {
  const warnings = [], reads = [];
  const inputs = {
    'js/plugins.js': 'manifest',
    'js/plugins/example.js': 'body',
    'js/libs/pixi-tilemap.js': 'tiles\r\n'
  };
  const c = loadPmjsRuntime({
    __pmjsBuiltinRequire: require, $plugins: [{ name: 'example', status: true }],
    console: { warn: message => warnings.push(message) },
    PMJS: { omori: { modSourceIdentity: () => ({ digest: 'hooks', pluginNames: {} }) } },
    readGameBytes(file) { reads.push(file); return Buffer.from(inputs[file]); }
  }, []);
  runModule(c, 'patches/omori/source-contract.js');
  const digest = crypto.createHash('sha256').update('manifestexample\0bodytiles\n\0modloader\0hooks').digest('hex');
  assert.equal(c.PMJS.omori.tileSourceDigest(), digest);
  const identity = c.PMJS.omori.sourceIdentity();
  assert.deepEqual(reads, Object.keys(inputs));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(identity.digest));
  assert.match(warnings[0], /"name":"example"/);
  assert.match(warnings[0], /"modDigest":"hooks"/);
  assert.doesNotMatch(warnings[0], /body/);
});

function editedPlugin({ extra = '', replaceWriter = false, parameter = 'one' } = {}) {
  const row = { name: 'YED_Tiled', status: true, parameters: { mode: 'one' } };
  const manifest = JSON.stringify([row]);
  const sha = text => crypto.createHash('sha256').update(text).digest('hex');
  function create() { this._priorityTiles = []; }
  const owner = Object.assign(Object.create(null), { create });
  const empty = sha('[null]');
  const writer = sha(JSON.stringify([['create','value',String(create)],null]));
  // Substitute fixture identities only for the literal configuration and
  // the three reviewed priority owners. Hash all other inputs normally.
  const signatures = new Map([
    [manifest, '1ed1c9db88e07fef8600d06bf74b90907517c6eedf111d116ecf36fad1e267b1'],
    [JSON.stringify([writer,empty,empty]), '8af1f261ae6b01b9aaebca661a0ca8cb97b2c5f2ef0fe2df44ea7e6409e378fb']
  ]);
  const hashes = { createHash() {
    let text = '';
    return { update(part) { text += part; return this; }, digest() { return signatures.get(text) || sha(text); } };
  } };
  const body = 'Tilemap.create = ' + create + ';\n' + extra;
  let before, observe;
  const c = loadPmjsRuntime({
    Tilemap: owner, Spriteset_Map: Object.create(null), ShaderTilemap: Object.create(null),
    $plugins: [{ ...row, parameters: { mode: parameter } }],
    __pmjsBuiltinRequire: name => name === 'node:crypto' ? hashes : require(name),
    readGameBytes: file => Buffer.from(file === 'js/plugins.js' ? 'var $plugins = ' + manifest : body),
    console: { warn() {} },
    PMJS: {
      phases: { on(phase, id, callback) { if (phase === 'beforePlugins') before = callback; } },
      plugins: { onLoading(name, id, callback) { observe = callback; },
        interceptLoad(name, id, transform) { transform(fn => assert.equal(fn(body), body)); } },
      methods: { fingerprint: sha, sourceOf: String },
      omori: {}
    }
  }, []);
  runModule(c, 'patches/omori/source-contract.js');
  before();
  observe();
  if (replaceWriter) owner.create = function() {};
  return c.PMJS.omori.sourceIdentity();
}

test('unrelated edits qualify only verified owners and retain the exact graph diagnostic', () => {
  const identity = editedPlugin({ extra: 'function drawStatus() {}' });
  assert.equal(identity.reviewed, false);
  assert.equal(identity.retail, null);
  assert.deepEqual({ ...identity.dependencies }, { priority: 'v1' });
  assert.equal(identity.diagnostics.unmatchedCount, 1);
  assert.notEqual(editedPlugin().digest, identity.digest);
});

test('a replacement writer, external pool access or changed parameters prevent qualification', () => {
  for (const options of [{ replaceWriter: true }, { extra: 'layer._priorityTiles.length = 0;' }, { parameter: 'two' }]) {
    assert.equal(editedPlugin(options).dependencies?.priority, undefined);
  }
});
