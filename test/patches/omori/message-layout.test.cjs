'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {runModule}=require('../../helpers/runtime-context.cjs');
const fs=require('node:fs');
const source=fs.readFileSync(require.resolve('../../../patches/omori/message-layout.js'),'utf8');
function fixture(){
 const c=vm.createContext({});
 vm.runInContext(`
 var Yanfly={Core:{Window_refreshAllParts(){}}};
 var refreshes=0,contents=0;
 var Graphics={boxWidth:640,boxHeight:480};
 function Window(){};
 ['width','height'].forEach(function(k){Object.defineProperty(Window.prototype,k,{configurable:true,get:function(){return this['_'+k];},set:function(v){this['_'+k]=v;this._refreshAllParts();}});});
 function Window_Message(){this._width=608;this._height=180;}
 Window_Message.prototype=Object.create(Window.prototype);
 Object.assign(Window_Message.prototype,{
 windowWidth(){return 608;},windowHeight(){return this.fittingHeight(this.numVisibleRows());},numVisibleRows(){return 4;},
 fittingHeight(n){return n*this.lineHeight()+2*this.standardPadding();},lineHeight(){return 36;},standardPadding(){return 18;},
 _refreshAllParts(){refreshes++;},createContents(){contents++;},
 adjustWindowSettings(){this.width=this.windowWidth();this.height=Math.min(this.windowHeight(),Graphics.boxHeight);if(Math.abs(Graphics.boxHeight-this.height)<this.lineHeight())this.height=Graphics.boxHeight;this.createContents();this.x=(Graphics.boxWidth-this.width)/2;}
 });
 var reference=Window_Message.prototype.adjustWindowSettings;
 var PMJS={omori:{sourceIdentity(){throw Error('unrelated plugin');}},optimizations:{register(){},isEnabled(){return true;},refuse(){}},phases:{on(p,id,f){f();}}};
 var w=new Window_Message();
 `,c);
 runModule(c,'js/pmjs-core/methods.js');
 c.PMJS.methods.matchesSource=()=>true;
 vm.runInContext(source,c);return s=>vm.runInContext(s,c);
}
test('unchanged dimensions avoid rebuilds while replacing contents each time',()=>{
 const run=fixture();run('w.adjustWindowSettings();w.adjustWindowSettings()');
 assert.equal(run('refreshes'),0);assert.equal(run('contents'),2);assert.equal(run('w.x'),16);
});
test('changed dimensions coalesce refresh and retain final geometry including clamp',()=>{
 const run=fixture();run('w._width=1;w._height=1;Graphics.boxHeight=190;w.adjustWindowSettings()');
 assert.equal(run('refreshes'),1);assert.equal(run('w.height'),190);assert.equal(run('contents'),1);
});
test('changed helpers and per-instance accessors retain ordinary traversal',()=>{
 const run=fixture();run('w.windowHeight=function(){return 200;};w.adjustWindowSettings()');
 assert.equal(run('refreshes'),2);assert.equal(run('w.height'),200);
 const r=fixture();r('Object.defineProperty(w,"width",{get(){return this._width;},set(v){this._width=v;refreshes+=10;}});w.adjustWindowSettings()');
 assert.equal(r('refreshes'),11);
});
test('contents exceptions propagate after final geometry is applied',()=>{
 const run=fixture();assert.throws(()=>run('w._width=1;w.createContents=function(){throw Error("contents");};w.adjustWindowSettings()'),/contents/);
 assert.equal(run('w.width'),608);assert.equal(run('refreshes'),1);
});

test('changed nested refresh helpers preserve both authored size writes',()=>{
 const run=fixture();run('w._refreshFrame=function(){};w.adjustWindowSettings()');
 assert.equal(run('refreshes'),2);
 const other=fixture();other('Yanfly.Core.Window_refreshAllParts=function(){};w.adjustWindowSettings()');
 assert.equal(other('refreshes'),2);
});
