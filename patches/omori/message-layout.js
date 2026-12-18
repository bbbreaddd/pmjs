'use strict';
(function() {
  var id='omori.message-layout';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'ordinary message window layout'});
  PMJS.phases.on('beforeBoot',id,function() {
    if(!PMJS.optimizations.isEnabled(id))return;
    var p=Window_Message.prototype;
    if(!PMJS.methods.canReplace(p,'adjustWindowSettings')){PMJS.optimizations.refuse(id,'adjustWindowSettings is not a writable method');return;}
    var known={
      _roundWhUp:'18422633e23c38b7ca90cc9e68bb98d1be8f94be5fe66ce1a3fc7588931e828b',
      _refreshBack:'1a46b8a6ab885233e87ad01cc7047d2eb9187812cd77c4146158c47461e42a5d',
      _refreshFrame:'dc643a7b21260323c4429f0d0c02dba02b912c23bbb8121a6f2e3127c3b054b5',
      _refreshCursor:'a494f055aa4b4e2768a9f02e15d1fb12e6f4cef48ab1407d93c6dec88d7a20b0',
      _refreshContents:'3a84e15b8989141c42dae2443f2f99ed1d9bf31b6f51fcbfa566b124c571d7ae',
      _refreshArrows:'3333e30f0f38b4b562f7fbaa2229701af5eef72ed7e599e996a3855026069642',
      _refreshPauseSign:'d3ee6e18df4d3813e779aaa6e8e67e786b813cb738cd389e332cd9266f7cc959',
      adjustWindowSettings:'cd29da521e6905dafe38cbbb7dd6eb42d12bacfe6bda0f7e9151874d651261f1',
      windowWidth:'97979053e699939e0c8667cf13f37ec5ccd4e6a6cdfc92c2ccf6333621e8c3e0',
      windowHeight:'60dc12e9a1e2bbfd150180d1e8238c14c50fbb72048a9ee8127099b419cd2438',
      numVisibleRows:'3fb430d90953336969deb4a8198f0c7db28c53b04b05bbb938e0ea1e8bf93da3',
      fittingHeight:'a4efd40e3c4c564603ab0beabe67f229ba78857859698362d25b30ea3e454bfd',
      lineHeight:'e2b95357912ab7c17e5cd1624ab651deace99397b71fdd23ed8f7f75b3877e2e',
      standardPadding:'860b7392bd4086d212eb3eb7012920bd6ceb6c65d16481f9896ef98285eb0e17',
      _refreshAllParts:'4ea5a69e3143494c8fd0e1c3ccf0aec43df5eb75caadd464fe46a88f88b93107'
    };
    var mods;
    try { mods=PMJS.omori.modSourceIdentity && PMJS.omori.modSourceIdentity(); }
    catch (_) { PMJS.optimizations.refuse(id,'message hooks unavailable');return; }
    var core=globalThis.Yanfly && Yanfly.Core, refresh=core && core.Window_refreshAllParts;
    var unmatched=Object.keys(known).filter(function(k){return !PMJS.methods.matchesSource(p[k],known[k]);});
    if(!PMJS.methods.matchesSource(refresh,'e1b1263b0100622379817b71ebf1c039be6ea44f437fc864a8a25a542d70e8f0')) unmatched.push('Window_refreshAllParts');
    if(unmatched.length) {
      PMJS.optimizations.refuse(id,'unrecognized message layout',{methods:unmatched});return;
    }
    var methods={};Object.keys(known).forEach(function(k){methods[k]=p[k];});
    var original=p.adjustWindowSettings, stats={calls:0,refreshes:0,fallbacks:0};
    var width=Object.getOwnPropertyDescriptor(Window.prototype,'width');
    var height=Object.getOwnPropertyDescriptor(Window.prototype,'height');
    var accessors=[
      [width,'a9ca2429304c36190673d1c1e663714c4d292745ca0232bc19443176c4b61e0f','4ef7ac72fabb0caa405f72accf2fec428897732aff950816d7db9f1a3f187ba8'],
      [height,'6969c473f46a064c420e59fb6e58077b218e07caae4e588aedbf1e7dc1d3075e','1f08648f2e5a2315e2aa92cb94c766c4588c3447bc1ba4a0afe95741b05ca0fe']
    ];
    for (var i = 0; i < accessors.length; i++) {
      var slot = accessors[i], name = i === 0 ? 'Window.width' : 'Window.height';
      var mismatch = !slot && { missing: name } ||
        PMJS.methods.sourceMismatch('get ' + name, slot[0].get, slot[1]) ||
        PMJS.methods.sourceMismatch('set ' + name, slot[0].set, slot[2]);
      if (mismatch) {
        PMJS.optimizations.refuse(id, 'unrecognized window dimensions', mismatch);
        return;
      }
    }
    function descriptor(object,key) {
      while(object){var d=Object.getOwnPropertyDescriptor(object,key);if(d)return d;object=Object.getPrototypeOf(object);}
    }
    function same(a,b){return a && b && a.get===b.get && a.set===b.set;}
    p.adjustWindowSettings=function() {
      var self=this;
      if((mods && !mods.valid) || !globalThis.Yanfly || Yanfly.Core!==core || core.Window_refreshAllParts!==refresh ||
          !Object.keys(methods).every(function(k){return k==='adjustWindowSettings' || self[k]===methods[k];}) ||
          !same(descriptor(this,'width'),width) || !same(descriptor(this,'height'),height)) {
        stats.fallbacks++;return original.apply(this,arguments);
      }
      var w=this.windowWidth(), h=Math.min(this.windowHeight(),Graphics.boxHeight);
      if(!Number.isSafeInteger(w) || !Number.isSafeInteger(h)) {
        stats.fallbacks++;return original.apply(this,arguments);
      }
      if(Math.abs(Graphics.boxHeight-h)<this.lineHeight())h=Graphics.boxHeight;
      // The reviewed height computation is independent of width. Refresh once at the final size.
      if(this._width!==w || this._height!==h) {
        this._width=w;this._height=h;this._refreshAllParts();stats.refreshes++;
      }
      this.createContents();
      this.x=(Graphics.boxWidth-this.width)/2;
      stats.calls++;
    };
    PMJS.omoriMessageLayout={diagnostics:function(){return Object.assign({},stats);}};
  });
})();
