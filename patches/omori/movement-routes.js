'use strict';
(function() {
  var id='omori.empty-movement-routes';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'ordinary movement-route copies'});
  PMJS.phases.on('beforeBoot',id,function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var original=Game_Character.prototype.setMoveRoute;
    var assign=globalThis.Yanfly && Yanfly.MoveRoute && Yanfly.MoveRoute.Game_Character_setMoveRoute;
    if (!JsonEx._pmjsFastObjects || typeof assign!=='function' || !PMJS.methods.matchesSource(original,
        'b0db516d3426d1e495996190a650d04dd8d14ba104bb7bb58975172e486d9c7f')) {
      PMJS.optimizations.refuse(id,'unrecognized movement-route copy');return;
    }
    var isProxy=__pmjsBuiltinRequire('node:util').types.isProxy;
    var copied=0;
    PMJS.omoriEmptyMovementRoutes={diagnostics:function(){return {copied:copied};}};
    var methods=Object.keys(JsonEx).filter(function(key){return typeof JsonEx[key]==='function';}).map(function(key){return [key,JsonEx[key]];});
    var materialize=null, startMap=Scene_Map.prototype.start;
    var start=Scene_Map.prototype.start=function() {
      var value=startMap.apply(this,arguments);
      if (Scene_Map.prototype.start===start) Scene_Map.prototype.start=startMap;
      var schedule=PMJS.mv && PMJS.mv.eventUpdateSchedule;
      if (schedule && PMJS.methods.matchesSource(JsonEx.stringify,
          '0a90f39fff668da635b525db91165deb0d52f64775ea61f50c477fa37d3ad68a')) {
        methods=methods.map(function(entry){return entry[0]==='stringify' ? ['stringify',JsonEx.stringify] : entry;});
        materialize=schedule.materialize;
      }
      return value;
    };
    function plain(value,keys) {
      if (!value || isProxy(value) || Object.getPrototypeOf(value)!==Object.prototype) return false;
      var names=Reflect.ownKeys(value);
      return names.length===keys.length && names.every(function(key) {
        var d=Object.getOwnPropertyDescriptor(value,key);
        return keys.includes(key) && d.enumerable && d.configurable && d.writable && 'value' in d;
      });
    }
    function prototypes() {
      return Object.prototype.constructor===Object && Array.prototype.constructor===Array &&
        Object.getPrototypeOf(Array.prototype)===Object.prototype &&
        [Object.prototype,Array.prototype].every(function(proto) {
          return ['toJSON','@','@c',Symbol.toStringTag].every(function(key){return !Object.getOwnPropertyDescriptor(proto,key);});
        });
    }
    Game_Character.prototype.setMoveRoute=function(route) {
      if (Yanfly.MoveRoute.Game_Character_setMoveRoute!==assign || !(this instanceof Game_Event) || !this.page() || this.page().moveRoute!==route ||
          !prototypes() || JsonEx.maxDepth!==100 || !methods.every(function(entry){return JsonEx[entry[0]]===entry[1];}) ||
          !plain(route,['list','repeat','skippable','wait']) ||
          typeof route.repeat!=='boolean' || typeof route.skippable!=='boolean' || typeof route.wait!=='boolean' ||
          !Array.isArray(route.list) || isProxy(route.list) || Object.getPrototypeOf(route.list)!==Array.prototype ||
          Reflect.ownKeys(route.list).length!==2 || route.list.length!==1) return original.apply(this,arguments);
      var element=Object.getOwnPropertyDescriptor(route.list,'0');
      if(!element || !element.writable || !element.enumerable || !element.configurable || !('value' in element))return original.apply(this,arguments);
      var command=element.value;
      if (!plain(command,['code','parameters']) || command.code!==0 ||
          !Array.isArray(command.parameters) || isProxy(command.parameters) || Object.getPrototypeOf(command.parameters)!==Array.prototype ||
          command.parameters.length || Reflect.ownKeys(command.parameters).length!==1) return original.apply(this,arguments);
      // Preserve the serializer's observable ID counter without building its graph.
      var counter=Object.getOwnPropertyDescriptor(JsonEx,'_id');
      if (!counter || !counter.writable || typeof counter.value!=='number') return original.apply(this,arguments);
      if (materialize) materialize();
      JsonEx._id=5;
      copied++;
      assign.call(this,{list:[{code:0,parameters:[]}],repeat:route.repeat,skippable:route.skippable,wait:route.wait});
    };
  });
})();
