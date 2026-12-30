'use strict';
(function() {
  var id='omori.empty-movement-routes';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'ordinary movement-route copies'});
  PMJS.phases.on('beforeBoot',id,function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var original=Game_Character.prototype.setMoveRoute;
    var assign=globalThis.Yanfly && Yanfly.MoveRoute && Yanfly.MoveRoute.Game_Character_setMoveRoute;
    var mismatch = !JsonEx._pmjsFastObjects && { missing: 'JsonEx._pmjsFastObjects' } ||
      typeof assign !== 'function' && { missing: 'Yanfly.MoveRoute.Game_Character_setMoveRoute' } ||
      PMJS.methods.sourceMismatch('Game_Character.setMoveRoute', original,
        'b0db516d3426d1e495996190a650d04dd8d14ba104bb7bb58975172e486d9c7f');
    if (mismatch) {
      PMJS.optimizations.refuse(id,'unrecognized movement-route copy', mismatch);return;
    }
    var isProxy=__pmjsBuiltinRequire('node:util').types.isProxy;
    var copied=0;
    PMJS.omoriEmptyMovementRoutes={diagnostics:function(){return {copied:copied};}};
    var methods=Object.keys(JsonEx).filter(function(key){return typeof JsonEx[key]==='function';}).map(function(key){return [key,JsonEx[key]];});
    // Counts the objects and arrays of a tree that JSON keeps exactly, or returns 0 for any other value.
    function countPlain(value,seen) {
      var array=Array.isArray(value);
      if (isProxy(value) || seen.has(value) || seen.size>=4096 ||
          Object.getPrototypeOf(value)!==(array?Array.prototype:Object.prototype)) return 0;
      seen.add(value);
      var keys=Reflect.ownKeys(value);
      if (array && (keys.length!==value.length+1 || keys[value.length]!=='length')) return 0;
      for (var i=0,count=array?value.length:keys.length;i<count;i++) {
        var key=keys[i], d=Object.getOwnPropertyDescriptor(value,key);
        if (typeof key!=='string' || key[0]==='@' || key==='__proto__' || key==='hasOwnProperty' || key==='constructor' || key==='toJSON' ||
            !d.enumerable || !d.configurable || !d.writable || !('value' in d)) return 0;
        var child=d.value;
        if (child!==null && typeof child==='object') { if (!countPlain(child,seen)) return 0; }
        else if (!scalar(child)) return 0;
      }
      return seen.size;
    }
    function scalar(value) {
      return value===null || typeof value==='string' || typeof value==='boolean' ||
        typeof value==='number' && Number.isFinite(value) && !Object.is(value,-0);
    }
    var containers=0;
    // The map data owns the route, and a character only ever changes its copy. The complete check above
    // therefore runs once for each route; a value that JSON would change still ends the copy here.
    function copy(value,depth) {
      if (value===null || typeof value!=='object') return scalar(value) ? value : undefined;
      var array=Array.isArray(value);
      if (depth>16 || Object.getPrototypeOf(value)!==(array?Array.prototype:Object.prototype)) return undefined;
      containers++;
      var result, child;
      if (array) {
        result=[];
        for (var i=0;i<value.length;i++) {
          if ((child=copy(value[i],depth+1))===undefined) return undefined;
          result.push(child);
        }
        return result;
      }
      result={};
      for (var key of Object.keys(value)) {
        if (key[0]==='@' || (child=copy(value[key],depth+1))===undefined) return undefined;
        result[key]=child;
      }
      return result;
    }
    var checked=new WeakSet();
    function prototypes() {
      return Object.prototype.constructor===Object && Array.prototype.constructor===Array &&
        Object.getPrototypeOf(Array.prototype)===Object.prototype &&
        [Object.prototype,Array.prototype].every(function(proto) {
          return ['toJSON','@','@c',Symbol.toStringTag].every(function(key){return !Object.getOwnPropertyDescriptor(proto,key);});
        });
    }
    Game_Character.prototype.setMoveRoute=function(route) {
      if (Yanfly.MoveRoute.Game_Character_setMoveRoute!==assign || !(this instanceof Game_Event) || !this.page() || this.page().moveRoute!==route ||
          !route || typeof route!=='object' || !prototypes() || JsonEx.maxDepth!==100 ||
          !methods.every(function(entry){return JsonEx[entry[0]]===entry[1];})) return original.apply(this,arguments);
      // Preserve the serializer's observable ID counter without building its graph.
      var counter=Object.getOwnPropertyDescriptor(JsonEx,'_id');
      if (!counter || !counter.writable || typeof counter.value!=='number') return original.apply(this,arguments);
      if (!checked.has(route)) {
        if (Array.isArray(route) || !countPlain(route,new Set())) return original.apply(this,arguments);
        checked.add(route);
      }
      containers=0;
      var result=copy(route,0);
      if (result===undefined) return original.apply(this,arguments);
      JsonEx._id=containers+1;
      copied++;
      assign.call(this,result);
    };
  });
})();
