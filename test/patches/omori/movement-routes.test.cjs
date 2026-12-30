'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const {context}=require('../../helpers/jsonex-context.cjs');
const {runModule}=require('../../helpers/runtime-context.cjs');
function fixture() {
  const ctx=context();
  vm.runInContext(`
    function Scene_Map() {}
    Scene_Map.prototype.start=function(){};
    function Game_Character() {}
    function Game_Event() {}
    Game_Event.prototype=Object.create(Game_Character.prototype);
    Game_Event.prototype.page=function(){return this._page;};
    var Yanfly={MoveRoute:{Game_Character_setMoveRoute:function(route){this._moveRoute=route;return 'assigned';}}};
    var copies=0;
    var copy=JsonEx.makeDeepCopy;
    JsonEx.makeDeepCopy=function(value){copies++;return copy.call(JsonEx,value);};
    Game_Character.prototype.setMoveRoute=function(moveRoute) {
  var route = JsonEx.makeDeepCopy(moveRoute);
  Yanfly.MoveRoute.Game_Character_setMoveRoute.call(this, route);
};
    var original=Game_Character.prototype.setMoveRoute;
    var event=new Game_Event();
    var route={list:[{code:0,parameters:[]}],repeat:true,skippable:false,wait:false};
    event._page={moveRoute:route};
    var expected=copy.call(JsonEx,route),expectedId=JsonEx._id;
    PMJS.phases.on=function(_phase,_id,callback){callback();};
  `,ctx);
  runModule(ctx,'patches/omori/movement-routes.js');
  return ctx;
}
test('empty authored routes copy independently with stock serializer data and counter semantics',()=>{
  const c=fixture();
  assert.equal(vm.runInContext('event.setMoveRoute(route)',c),undefined);
  assert.equal(c.copies,0);
  assert.deepEqual(JSON.parse(JSON.stringify(c.event._moveRoute)),JSON.parse(JSON.stringify(c.expected)));
  assert.equal(c.JsonEx._id,c.expectedId);
  assert.notEqual(c.event._moveRoute,c.route);
  assert.notEqual(c.event._moveRoute.list,c.route.list);
  assert.notEqual(c.event._moveRoute.list[0].parameters,c.route.list[0].parameters);
  vm.runInContext('event._moveRoute.list[0].parameters.push(1);event.setMoveRoute(route)',c);
  assert.equal(c.event._moveRoute.list[0].parameters.length,0);
});
test('foreign routes, unusual fields and replaced serializers retain guest copies',()=>{
  for(const edit of [
    'Object.defineProperty(route.list,"0",{enumerable:false})',
    'route=new Proxy(route,{});event._page.moveRoute=route',
    'route.list=new Proxy(route.list,{})',
    'route.list[0].parameters=new Proxy(route.list[0].parameters,{})',
    'event._page.moveRoute=null',
    'route.plugin={get shared(){return 1;}}','route.plugin=undefined','route.plugin=-0','route.plugin=NaN','route.plugin=new Date(0)',
    'route.plugin=route.list','route.plugin=[,1]','route.plugin={"@":"Game_Event"}','route.list.extra=1','route.plugin=function(){}',
    'JsonEx.stringify=function(value){return JSON.stringify(value);}',
    'Object.defineProperty(route.list,"0",{get:function(){return {code:0,parameters:[]};}})'
  ]) {
    const c=fixture();vm.runInContext(edit+';event.setMoveRoute(route)',c);assert.equal(c.copies,1,edit);
  }
});

test('non-enumerable route entries preserve serializer counter fallback',()=>{
  const c=fixture();vm.runInContext('Object.defineProperty(route.list,"0",{enumerable:false});copy.call(JsonEx,route);var wantedId=JsonEx._id;event.setMoveRoute(route);',c);
  assert.equal(c.copies,1);assert.equal(c.JsonEx._id,c.wantedId);
});

test('routes with commands copy like the serializer, also after the map data changes', () => {
  const c = fixture();
  const commands = `[{code:45,parameters:['this.setCustomFrameXY(3, 5)']},{code:15,parameters:[12]},{code:44,parameters:[{name:'SE',volume:90,pitch:100,pan:0}]},{code:0,parameters:[]}]`;
  for (const edit of ['route.list=' + commands, 'route.plugin={nested:[[1,"two",null,true,2.5]]}', 'route.list[1].parameters[0]=99', 'route.list.pop()']) {
    vm.runInContext(edit + ';var wanted=JSON.stringify(copy.call(JsonEx,route)),wantedId=JsonEx._id,source=JSON.stringify(route);JsonEx._id=0;event.setMoveRoute(route)', c);
    assert.equal(c.copies, 0, edit);
    assert.equal(JSON.stringify(c.event._moveRoute), c.wanted);
    assert.equal(c.JsonEx._id, c.wantedId);
    vm.runInContext('event._moveRoute.list[0].parameters.push(1);event._moveRoute.list.push(1)', c);
    assert.equal(vm.runInContext('JSON.stringify(route)', c), c.source);
  }
  vm.runInContext('route.list[1].parameters[0]=NaN;event.setMoveRoute(route)', c);
  assert.equal(c.copies, 1);
});
