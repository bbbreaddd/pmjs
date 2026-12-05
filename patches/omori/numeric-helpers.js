'use strict';
(function(){
  'use strict';
  var id='omori.numeric-helpers';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'authored numeric helper calls'});
  PMJS.phases.on('beforeBoot',id,function(){
    if(!PMJS.optimizations.isEnabled(id))return;
    var identity;
    try{identity=PMJS.omori.sourceIdentity();}catch(error){PMJS.optimizations.refuse(id,'numeric sources unavailable');return;}
    var p=Number.prototype,clamp=p.clamp,valueOf=p.valueOf,min=Math.min,max=Math.max;
    if(identity.digest!=='48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a' ||
        !PMJS.methods.matchesSource(clamp,'37932524a716aec174be51aa49f975325a2c9f45db78caf233d8e0eb695c1b43') ||
        !PMJS.methods.matchesSource(valueOf,'function valueOf() { [native code] }')){
      PMJS.optimizations.refuse(id,'unrecognized numeric helpers');return;
    }
    var stats={clamp:0};
    PMJS.omoriNumericHelpers={diagnostics:function(){return Object.assign({},stats);}};
    p.clamp=function(minimum,maximum){
      if(typeof this!=='number' || identity.mods && !identity.mods.valid || p.valueOf!==valueOf ||
          p[Symbol.toPrimitive]!==undefined || Math.min!==min || Math.max!==max)return clamp.apply(this,arguments);
      stats.clamp++;
      return Math.min(Math.max(this,minimum),maximum);
    };

  });
})();
