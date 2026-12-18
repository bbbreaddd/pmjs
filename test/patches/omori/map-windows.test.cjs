'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');
function fixture(installed=true,qualified=true,qte=false,virtualKeyboard=false){
  const mods={valid:true}, yf={}, reservations=[];let reservationId=0;
  const calls={message:0,scroll:0,name:0,skip:0},message={busy:false,scroll:false,isBusy(){return this.busy;},scrollMode(){return this.scroll;}},temp={};
  class Container{
    constructor(name){this.name=name;this.children=[];}
    addChild(child){return this.addChildAt(child,this.children.length);}
    addChildAt(child,index){if(child.parent)child.parent.removeChild(child);this.children.splice(index,0,child);child.parent=this;return child;}
    removeChild(child){this.children.splice(this.children.indexOf(child),1);child.parent=null;}
    setChildIndex(child,index){this.children.splice(this.children.indexOf(child),1);this.children.splice(index,0,child);}
    destroy(){this.destroyed=true;}
    update(){for(const child of this.children)if(child.update)child.update();}
  }
  class Window extends Container{
    constructor(name,active=true){super(name);this.active=active;this._isWindow=true;this._animationCount=0;this.openness=0;}
    update(){if(this.active)this._animationCount++;super.update();}
    isClosing(){return false;}
  }
  const system={show:false,enable:false,initChoiceShow(){if(!this.show){this.show=true;this.choices=[];}},initChoiceEnable(){if(!this.enable){this.enable=true;this.disabled=[];}}};
  class Scene_Base extends Container{constructor(name){super(name);this._imageReservationId=++reservationId;}isBusy(){return false;}}
  class Scene_Map extends Scene_Base{
    constructor(){super('scene');this.addChild(new Container('sprites'));this._windowLayer=new Container('layer');this.addChild(this._windowLayer);}
    addWindow(window){this._windowLayer.addChild(window);}
    createMessageWindow(){calls.message++;system.initChoiceShow();system.initChoiceEnable();this._messageWindow=new Window('message');this._messageWindow._nameWindow=new Window('namebox');this._messageWindow._nameWindow.owner=this;yf.nameWindow=this._messageWindow._nameWindow;this.addChild(this._messageWindow._nameWindow);this.addWindow(this._messageWindow);this.addWindow(new Window('choice',false));this._messageWindow._faceBoxWindowContainer=new Container('face');this.addChildAt(this._messageWindow._faceBoxWindowContainer,this.children.indexOf(this._windowLayer)-1);}
    createScrollTextWindow(){calls.scroll++;this._scrollTextWindow=new Window('scroll');this.addWindow(this._scrollTextWindow);}
    createNameInputWindows(){calls.name++;this._nameInputNameWindow=new Window('name');this.addWindow(this._nameInputNameWindow);this._nameInputLetterWindow=new Window('letters',false);this.addChild(this._nameInputLetterWindow);}
    createAllWindows(){baseAll.call(this);this._skipCutsceneWindow=new Skip();this.addChild(this._skipCutsceneWindow);}
    isBusy(){return this._messageWindow.isClosing();}
    isInputWindowActive(){return this._nameInputNameWindow.openness>0 || this._nameInputLetterWindow.active;}
    updateMain(){if(this.enqueue)message.busy=true;}
    update(){this.updateMain();super.update();}
  }
  if(virtualKeyboard){
    Scene_Map.prototype.createNameInputWindows=function(){calls.name++;this._nameInputNameWindow=new Window('name');this.addWindow(this._nameInputNameWindow);this._virtualKeyboard=new Window('keyboard',false);this._virtualKeyboard._nameWindow=this._nameInputNameWindow;this.addWindow(this._virtualKeyboard);};
    Scene_Map.prototype.isInputWindowActive=function(){return this._nameInputNameWindow.openness>0 || this._virtualKeyboard.active;};
  }
  const qteCalls=[];
  class Qte extends Window{constructor(){super("qte",false);qteCalls.push(this);}setup(value){this.value=value;this.active=true;this.openness=255;}}
  Scene_Map.prototype.createQTEWindows=function(){for(const key of ["_QTEWindowSmash","_QTEWindowStopTheArrow","_QTEWindowHitTheMark"]){this[key]=new Qte();this.addChild(this[key]);}};
  function baseAll(){this.createMessageWindow();this.createScrollTextWindow();this.createNameInputWindows();}
  class Skip extends Window{constructor(){super('skip');calls.skip++;}}
  const c=loadPmjsRuntime({ImageManager:{reserveSystem(name,hue,id){reservations.push({name,hue,id});}},Scene_Map,Scene_Base,Window_SkipCutscene:Skip,Window_OmoriMapQTESmash:Qte,Window_OmoriStopTheArrow:Qte,Window_OmoriHitTheMark:Qte,PIXI:{Container},$gameSystem:system,$gameMessage:message,$gameTemp:temp,
    Yanfly:yf,Olivia:{SkipCutscene:{___Scene_Map_createAllWindows___:baseAll}},_TDS_:{OmoriBASE:{Scene_Map_createMessageWindow:Scene_Map.prototype.createMessageWindow}},
    $plugins:[],readGameBytes:()=>Buffer.from(''),__pmjsBuiltinRequire(name){return name==='node:crypto'?{createHash:()=>({copy(){return this;},update(){return this;},digest:()=> '48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a'})}:require(name);},
    PMJS:{omori:{modSourceIdentity:()=>mods},methods:{matchesSource:(_fn,hash)=>qualified && (hash!=='db9de84330ed31a88de3d013ed8a9109897e9cceb619defad5f7541403186ddd' || virtualKeyboard)},optimizations:{register(){},isEnabled:()=>true,refuse(){}},phases:{on(_phase,_id,fn){fn();}}}},[]);
  require('../../helpers/runtime-context.cjs').loadMethodsWithOverrides(c);
  if(installed){runModule(c,'patches/omori/source-contract.js');runModule(c,'patches/omori/map-windows.js');}
  if(installed && qualified){const initial=new Scene_Map();initial.createMessageWindow();if(qte)initial.createQTEWindows();calls.message=0;qteCalls.length=0;}
  const scene=new Scene_Map();scene.createAllWindows();if(qte)scene.createQTEWindows();c.SceneManager={_scene:scene,isCurrentSceneStarted:()=>true};return {scene,calls,message,temp,system,c,qteCalls,reservations,mods};
}
test('closed windows remain deferred through ordinary map ticks and materialize in eager child order on access',()=>{
  const f=fixture(),reference=fixture(false);
  for(let i=0;i<10;i++){f.scene.update();reference.scene.update();assert.equal(f.scene.isBusy(),false);assert.equal(f.scene.isInputWindowActive(),false);}
  assert.deepEqual(f.calls,{message:0,scroll:0,name:0,skip:0});
  for(const key of ['_nameInputLetterWindow','_scrollTextWindow','_messageWindow','_skipCutsceneWindow'])void f.scene[key];
  const layout=s=>[s.children.map(c=>c.name),s._windowLayer.children.map(c=>c.name)];
  assert.deepEqual(layout(f.scene),layout(reference.scene));
  for(const key of ['_messageWindow','_scrollTextWindow','_nameInputNameWindow','_nameInputLetterWindow','_skipCutsceneWindow'])assert.equal(f.scene[key]._animationCount,reference.scene[key]._animationCount,key);
  assert.deepEqual(f.calls,{message:1,scroll:1,name:1,skip:1});
});
test('interpreter text requests materialize before the same tick updates children and preserve configured choices',()=>{
  const f=fixture();f.system.choices.push('hidden');f.scene.enqueue=true;f.scene.update();
  assert.equal(f.calls.message,1);assert.equal(f.scene._messageWindow._animationCount,1);assert.deepEqual(f.system.choices,['hidden']);
  f.scene.update();assert.equal(f.calls.message,1);
});
test('scroll requests, cutscene eligibility and explicit assignments retain their owning windows',()=>{
  const f=fixture();f.message.busy=true;f.message.scroll=true;f.temp._canSkipCutscene=true;f.scene.update();
  assert.equal(f.calls.message,0);assert.equal(f.calls.scroll,1);assert.equal(f.calls.skip,1);
  const replacement={name:'replacement'};f.scene._messageWindow=replacement;
  assert.equal(f.scene._messageWindow,replacement);assert.equal(f.calls.message,1);
  assert.ok(f.scene._windowLayer.children.some(c=>c.name==='message'));
});
test('unrecognized window composition keeps eager constructors',()=>{
  const f=fixture(true,false);assert.deepEqual(f.calls,{message:1,scroll:1,name:1,skip:1});
});

test('message construction follows first presentation while name-box access resolves the current scene immediately',()=>{
  const f=fixture();f.scene.update();assert.equal(f.calls.message,0);
  f.c.__pmjsAfterPresent();f.scene.update();assert.equal(f.calls.message,1);
  const other=fixture();assert.equal(other.c.Yanfly.nameWindow.owner,other.scene);assert.equal(other.calls.message,1);
});

test('QTE windows construct individually on interpreter access with ordinary setup and child order',()=>{
  const f=fixture(true,true,true),reference=fixture(false,true,true);
  for(let i=0;i<8;i++)f.scene.update();
  assert.equal(f.qteCalls.length,0);
  assert.deepEqual(f.reservations.map(entry=>entry.name),['QTE Smash Background','QTE Arrow','QTE_OMORI_ATLAS','ACSArrows']);
  assert.ok(f.reservations.every(entry=>entry.id===f.scene._imageReservationId && entry.hue===0));
  f.scene._QTEWindowStopTheArrow.setup('left');
  assert.equal(f.qteCalls.length,1);assert.equal(f.scene._QTEWindowStopTheArrow.value,'left');
  assert.equal(f.scene._QTEWindowStopTheArrow._animationCount,0);
  f.scene._QTEWindowHitTheMark;f.scene._QTEWindowSmash;
  assert.equal(f.qteCalls.length,3);
  for(const key of ['_messageWindow','_scrollTextWindow','_nameInputLetterWindow','_skipCutsceneWindow'])void f.scene[key];
  assert.deepEqual(f.scene.children.map(c=>c.name),reference.scene.children.map(c=>c.name));
  f.scene.update();assert.equal(f.scene._QTEWindowStopTheArrow._animationCount,1);
});

test('QTE construction stays eager when scene-owned image reservations are unavailable',()=>{
  const f=fixture(true,true,true);
  delete f.c.ImageManager.reserveSystem;
  const scene=new f.c.Scene_Map();
  scene.createQTEWindows();
  assert.equal(f.qteCalls.length,3);
  assert.equal(Object.getOwnPropertyDescriptor(scene,'_QTEWindowSmash').get,undefined);
});

test('invalidated sources construct new UI eagerly before scene readiness and ordinary queries',()=>{
  const f=fixture(true,true,true);
  f.mods.valid=false;
  const scene=new f.c.Scene_Map();
  scene.createAllWindows();scene.createQTEWindows();
  assert.deepEqual(f.calls,{message:1,scroll:1,name:1,skip:1});
  assert.equal(f.qteCalls.length,3);
  assert.equal(Object.getOwnPropertyDescriptor(scene,'_messageWindow').get,undefined);
  assert.equal(f.c.Yanfly.nameWindow.owner,scene);
  assert.equal(scene.isInputWindowActive(),false);
  assert.equal(scene.isBusy(),false);
});
test('source invalidation materializes existing UI before its busy and input queries',()=>{
  const f=fixture();f.mods.valid=false;
  assert.equal(f.scene.isBusy(),false);assert.equal(f.calls.message,1);
  assert.equal(f.scene.isInputWindowActive(),false);assert.equal(f.calls.name,1);
});

test('virtual-keyboard name input remains eager while other reviewed windows defer',()=>{
  const f=fixture(true,true,false,true),reference=fixture(false,true,false,true);
  assert.equal(f.calls.name,1);assert.equal(f.calls.scroll,0);
  assert.equal(Object.getOwnPropertyDescriptor(f.scene,'_virtualKeyboard').get,undefined);
  assert.equal(f.scene._virtualKeyboard._nameWindow,f.scene._nameInputNameWindow);
  assert.equal(f.scene.isInputWindowActive(),false);
  f.scene._virtualKeyboard.active=true;assert.equal(f.scene.isInputWindowActive(),true);
  for(const field of ['_messageWindow','_scrollTextWindow','_skipCutsceneWindow'])void f.scene[field];
  assert.deepEqual(f.scene.children.map(c=>c.name),reference.scene.children.map(c=>c.name));
  assert.deepEqual(f.scene._windowLayer.children.map(c=>c.name),reference.scene._windowLayer.children.map(c=>c.name));
});
