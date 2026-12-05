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
test('active commands, foreign routes, plugin fields and replaced serializers retain guest copies',()=>{
  for(const edit of [
    'route.list[0].code=45',
    'Object.defineProperty(route.list,"0",{enumerable:false})',
    'route=new Proxy(route,{});event._page.moveRoute=route',
    'route.list=new Proxy(route.list,{})',
    'route.list[0].parameters=new Proxy(route.list[0].parameters,{})',
    'event._page.moveRoute=null',
    'route.plugin={shared:1}',
    'JsonEx.stringify=function(value){return JSON.stringify(value);}',
    'Object.defineProperty(route.list,"0",{get:function(){return {code:0,parameters:[]};}})'
  ]) {
    const c=fixture();vm.runInContext(edit+';event.setMoveRoute(route)',c);assert.equal(c.copies,1,edit);
  }
});

test('scheduler installation retains its materialization boundary and later serializer replacements fall back',()=>{
  const c=fixture();
  vm.runInContext(`
    var materializations=0;
    function materialize(){materializations++;}
    PMJS.mv={eventUpdateSchedule:{materialize:materialize}};
    (function(original){JsonEx.stringify=function () {
              materialize();
              return original.apply(this, arguments);
            };})(JsonEx.stringify);
    new Scene_Map().start();event.setMoveRoute(route);
  `,c);
  assert.equal(c.copies,0);assert.equal(c.materializations,1);
  vm.runInContext('JsonEx.stringify=function(value){return JSON.stringify(value);};event.setMoveRoute(route)',c);
  assert.equal(c.copies,1);
});

test('non-enumerable route entries preserve serializer counter fallback',()=>{
  const c=fixture();vm.runInContext('Object.defineProperty(route.list,"0",{enumerable:false});copy.call(JsonEx,route);var wantedId=JsonEx._id;event.setMoveRoute(route);',c);
  assert.equal(c.copies,1);assert.equal(c.JsonEx._id,c.wantedId);
});
