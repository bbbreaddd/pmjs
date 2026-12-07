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
