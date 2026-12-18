'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const {loadPmjsRuntime}=require('../../helpers/runtime-context.cjs');
function fixture(qualified=true, beforeInstall=""){
  const mods={valid:true};
  const c=loadPmjsRuntime({PMJS:{omori:{modSourceIdentity:()=>mods,sourceIdentity(){throw Error('unrelated plugin');}},
    optimizations:{register(){},isEnabled:()=>true,refuse(){}},phases:{on(_p,_id,fn){fn();}}}},['js/pmjs-core/methods.js']);
  c.PMJS.methods.matchesSource=()=>qualified;
  vm.runInContext(`
    Number.prototype.clamp=function(min,max){return Math.min(Math.max(this,min),max);};
    Number.prototype.mod=function(n){return ((this%n)+n)%n;};
    var originalClamp=Number.prototype.clamp,originalMod=Number.prototype.mod;
  `,c);vm.runInContext(beforeInstall,c);vm.runInContext('void 0;\n'+fs.readFileSync(require.resolve('../../../patches/omori/numeric-helpers.js'),'utf8'),c);return {c,mods};
}
test('strict clamp matches authored primitives including signed zero, nonfinite values and coercing operands',()=>{
  const {c}=fixture();
  vm.runInContext(`
    var results=[];
    var values=[-Infinity,-256,-1,-0,0,0.5,1,255,Infinity,NaN];
    for(var value of values)for(var min of [-5,0,NaN,undefined,Infinity])for(var max of [-2,255,NaN,undefined,Infinity])
      results.push(Object.is(originalClamp.call(value,min,max),Number.prototype.clamp.call(value,min,max)));
    var conversions=[];var operand={valueOf(){conversions.push('operand');return 5;}};
    var expected=originalClamp.call(-7,operand,10),calls=conversions.length;conversions=[];
    results.push(Object.is(expected,Number.prototype.clamp.call(-7,operand,10)),calls===conversions.length);
  `,c);assert.ok(c.results.every(Boolean));assert.ok(c.PMJS.omoriNumericHelpers.diagnostics().clamp>0);
});
test('non-number receivers and changed numeric coercion or Math functions retain authored behavior',()=>{
  const {c,mods}=fixture();
  vm.runInContext(`
    var results=[];
    for(var value of [null,undefined,true,'12',new Number(12),{valueOf(){return 12;}}]){
      results.push(Object.is(originalClamp.call(value,0,255),Number.prototype.clamp.call(value,0,255)));
    }
    var oldValueOf=Number.prototype.valueOf;Number.prototype.valueOf=function(){return 17;};
    results.push(Number.prototype.clamp.call(2,0,255)===17);
    Number.prototype.valueOf=oldValueOf;
    Number.prototype[Symbol.toPrimitive]=function(){return 18;};
    results.push(Number.prototype.clamp.call(2,0,255)===18);
    delete Number.prototype[Symbol.toPrimitive];
    var oldMax=Math.max;Math.max=function(value){return typeof value==='object'?23:24;};
    results.push(Number.prototype.clamp.call(2,0,255)===23);Math.max=oldMax;
  `,c);assert.ok(c.results.every(Boolean));assert.deepEqual({...c.PMJS.omoriNumericHelpers.diagnostics()},{clamp:0});
  mods.valid=false;vm.runInContext('Number.prototype.clamp.call(2,0,255);',c);assert.equal(c.PMJS.omoriNumericHelpers.diagnostics().clamp,0);
  const unknown=fixture(false).c;assert.equal(vm.runInContext('Number.prototype.clamp===originalClamp',unknown),true);
});

test('clamp specialization preserves modulo identity used by pathfinding eligibility',()=>{
  const {c}=fixture();
  assert.equal(vm.runInContext('Number.prototype.mod===originalMod',c),true);
});

test('a locked clamp or guest accessor cannot be overwritten during boot',()=>{
  for (const setup of [
    "Object.defineProperty(Number.prototype,'clamp',{writable:false})",
    "Object.defineProperty(Number.prototype,'clamp',{get(){throw Error('unexpected read')}})"
  ]) {
    const {c}=fixture(true,setup);
    assert.equal(c.PMJS.omoriNumericHelpers,undefined);
  }
});
