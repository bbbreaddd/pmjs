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
