'use strict';
(function(){
  'use strict';
  var id='omori.numeric-helpers';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'authored numeric helper calls'});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var mods;
    try{mods=PMJS.omori.modSourceIdentity && PMJS.omori.modSourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'numeric sources unavailable');return;}
    var p=Number.prototype;
    if(!PMJS.methods.canReplace(p,'clamp')){PMJS.optimizations.refuse(id,'clamp is not a writable method');return;}
    var clamp=p.clamp,valueOf=p.valueOf,min=Math.min,max=Math.max;
    var mismatch = PMJS.methods.sourceMismatch('Math.min', min, 'function min() { [native code] }') ||
      PMJS.methods.sourceMismatch('Math.max', max, 'function max() { [native code] }') ||
      PMJS.methods.sourceMismatch('Number.clamp', clamp, '37932524a716aec174be51aa49f975325a2c9f45db78caf233d8e0eb695c1b43') ||
      PMJS.methods.sourceMismatch('Number.valueOf', valueOf, 'function valueOf() { [native code] }');
    if (mismatch) {
      PMJS.optimizations.refuse(id,'unrecognized numeric helpers', mismatch);return;
    }
    var stats={clamp:0};
    PMJS.omoriNumericHelpers={diagnostics:function(){return Object.assign({},stats);}};
    p.clamp=function(minimum,maximum){
      if(typeof this!=='number' || mods && !mods.valid || p.valueOf!==valueOf ||
          p[Symbol.toPrimitive]!==undefined || Math.min!==min || Math.max!==max)return clamp.apply(this,arguments);
      stats.clamp++;
      return Math.min(Math.max(this,minimum),maximum);
    };

  });
})();
