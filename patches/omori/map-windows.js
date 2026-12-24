'use strict';
(function() {
  var id='omori.map-windows';
  PMJS.optimizations.register({id:id,owner:'pmjs-omori',fallback:'eager map window construction'});
  PMJS.phases.on('beforeBoot',id,function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var p=Scene_Map.prototype, base=Scene_Base.prototype;
    var hashes={
      createMessageWindow:'6d816919820cd29c1c544fb3cdfdc7beb60b30a0ec10bb2a710ee9e7f37937d4',
      createScrollTextWindow:'174823c800d999ca3a5dd85f94fbae56c443588c7d6b15369ec701172b58c376',
      createNameInputWindows:['e7d4323634d7f8d71db18ffc65e19abce9257c0f030dc018fd4a505fa65ae4b4',
        'db9de84330ed31a88de3d013ed8a9109897e9cceb619defad5f7541403186ddd'],
      createAllWindows:'2250dd25629ba4c8fcc53bda594537965deaa8b2826aed0b3121c73802260f46',
      isBusy:'e1582e1bea810e0f8465114c6d2ba67a23acdd727625ef86d6eadef88dc96cb9',
      isInputWindowActive:['560a0ae0dba07c5c2fad44db45c0debe35b7ebf0a68ebe8e7f5e0e8c82fec931',
        '3db72aded115009050e6c21f927178f651475057b9b37925d9bf331e45815d74']
    };
    for (var key of Object.keys(hashes)) {
      var mismatch = PMJS.methods.sourceMismatch('Scene_Map.' + key, p[key], hashes[key]);
      if (mismatch) break;
    }
    mismatch = mismatch || (!globalThis.Olivia || !Olivia.SkipCutscene) && { missing: 'Olivia.SkipCutscene' } ||
      (!globalThis._TDS_ || !_TDS_.OmoriBASE) && { missing: '_TDS_.OmoriBASE' } ||
      PMJS.methods.sourceMismatch('_TDS_.OmoriBASE.Scene_Map_createMessageWindow',
        _TDS_.OmoriBASE.Scene_Map_createMessageWindow, 'fe10ecdd9e45cbb3af38f8f90ec8d4599f4ced5e68543be0afed411f7ee5c7ec');
    if (mismatch) {
      PMJS.optimizations.refuse(id, 'unrecognized map window composition', mismatch);
      return;
    }
    var sources;
    try {
      var identity=PMJS.omori.sourceIdentity();
      sources=identity.mods;
      if(!identity.reviewed && !identity.dependencies?.windows) {
        PMJS.optimizations.refuse(id,'unverified map window writers', { pluginGraph: identity.digest });return;
      }
    } catch(error){PMJS.optimizations.refuse(id,'map window writer sources unavailable');return;}
    var original={};Object.keys(hashes).forEach(function(key){original[key]=p[key];});
    var updateMain=p.updateMain, update=p.update, allWindows=Olivia.SkipCutscene.___Scene_Map_createAllWindows___;
    var virtualKeyboard=PMJS.methods.matchesSource(original.createNameInputWindows,
      'db9de84330ed31a88de3d013ed8a9109897e9cceb619defad5f7541403186ddd');
    var firstMessage=true;
    var pending=new WeakMap(), presented=new WeakSet(), stats={deferred:0,constructed:0};
    PMJS.omoriMapWindows={diagnostics:function(){return Object.assign({},stats);}};
    function entries(scene) {
      var value=pending.get(scene);
      if(!value){value=new Map();pending.set(scene,value);}
      return value;
    }
    function defer(scene,key,fields,factory,slots) {
      var records=entries(scene);
      if(records.has(key))records.get(key)();
      var anchors=slots.map(function(slot){
        var marker=new PIXI.Container();marker.visible=false;
        slot.parent.addChildAt(marker,slot.index);
        return {parent:slot.parent,marker:marker,select:slot.select};
      });
      var idleUpdates=0;
      function construct() {
        if(!records.has(key))return;
        records.delete(key);
        fields.forEach(function(field){delete scene[field];});
        var before=anchors.map(function(anchor){return new Set(anchor.parent.children);});
        try {
          factory.call(scene);stats.constructed++;
          var visited=new Set();
          function advance(node){
            if(visited.has(node))return;visited.add(node);
            if(node._isWindow && node.active && typeof node._animationCount==='number')node._animationCount+=idleUpdates;
            (node.children || []).forEach(advance);
          }
          anchors.forEach(function(anchor,index){anchor.parent.children.forEach(function(child){if(!before[index].has(child))advance(child);});});
        }
        finally {
          anchors.forEach(function(anchor,index){
            var parent=anchor.parent,at=parent.children.indexOf(anchor.marker);
            var added=anchor.select ? anchor.select(scene).filter(function(child){return child && child.parent===parent;}) :
              parent.children.filter(function(child){return !before[index].has(child);});
            if(at>=0){
              parent.removeChild(anchor.marker);
              added.forEach(function(child,offset){parent.setChildIndex(child,at+offset);});
            }
            anchor.marker.destroy();
          });
        }
      }
      construct.advance=function(){idleUpdates++;};
      records.set(key,construct);stats.deferred++;
      fields.forEach(function(field){
        Object.defineProperty(scene,field,{configurable:true,enumerable:true,
          get:function(){construct();return this[field];},
          set:function(value){construct();this[field]=value;}});
      });
    }
    function qualified(){return !sources || sources.valid;}
    function ensure(scene,key){var construct=pending.get(scene)?.get(key);if(construct)construct();}
    function has(scene,key){return pending.get(scene)?.has(key);}
    function endSlot(parent,select){return {parent:parent,get index(){return parent.children.length;},select:select};}
    p.createMessageWindow=function() {
      if(firstMessage || !qualified()){firstMessage=false;return original.createMessageWindow.apply(this,arguments);}
      $gameSystem.initChoiceShow();$gameSystem.initChoiceEnable();
      defer(this,'message',['_messageWindow'],original.createMessageWindow,
        [endSlot(this._windowLayer),{parent:this,index:Math.max(0,this.children.indexOf(this._windowLayer)-1),
          select:function(scene){return [scene._messageWindow._faceBoxWindowContainer];}},
          endSlot(this,function(scene){return [scene._messageWindow._nameWindow];})]);
      if(globalThis.Yanfly){
        var scene=this;
        Object.defineProperty(Yanfly,'nameWindow',{configurable:true,enumerable:true,
          get:function(){ensure(scene,'message');return this.nameWindow;},
          set:function(value){Object.defineProperty(this,'nameWindow',{configurable:true,enumerable:true,writable:true,value:value});}});
      }
    };
    p.createScrollTextWindow=function() {
      if(!qualified())return original.createScrollTextWindow.apply(this,arguments);
      defer(this,'scroll',['_scrollTextWindow'],original.createScrollTextWindow,[endSlot(this._windowLayer)]);
    };
    p.createNameInputWindows=function() {
      // The virtual keyboard starts language-specific asynchronous initialization.
      if(virtualKeyboard || !qualified())return original.createNameInputWindows.apply(this,arguments);
      defer(this,'name',['_nameInputNameWindow','_nameInputLetterWindow'],original.createNameInputWindows,
        [endSlot(this._windowLayer),endSlot(this)]);
    };
    p.createAllWindows=function() {
      if(!qualified() || Olivia.SkipCutscene.___Scene_Map_createAllWindows___!==allWindows)return original.createAllWindows.apply(this,arguments);
      allWindows.apply(this,arguments);
      defer(this,'skip',['_skipCutsceneWindow'],function(){
        this._skipCutsceneWindow=new Window_SkipCutscene();this.addChild(this._skipCutsceneWindow);
      },[endSlot(this)]);
    };
    var qte=p.createQTEWindows;
    if(identity.reviewed &&
        PMJS.methods.matchesSource(qte,'ad6fe683520208fb4f59d19b53081adf051791d3eb398502082bf64f18b8ec4b')) {
      var firstQte=true;
      p.createQTEWindows=function() {
        // Preserve ordinary first-entry construction.
        if(firstQte || !qualified()){firstQte=false;return qte.apply(this,arguments);}
        if(!globalThis.ImageManager || typeof ImageManager.reserveSystem!=='function' ||
            this._imageReservationId===undefined) {
          return qte.apply(this,arguments);
        }
        // Scene readiness must include these assets even while their windows are deferred.
        ['QTE Smash Background','QTE Arrow','QTE_OMORI_ATLAS','ACSArrows'].forEach(function(name){
          ImageManager.reserveSystem(name,0,this._imageReservationId);
        },this);
        var scene=this;
        [['_QTEWindowSmash',Window_OmoriMapQTESmash],
          ['_QTEWindowStopTheArrow',Window_OmoriStopTheArrow],
          ['_QTEWindowHitTheMark',Window_OmoriHitTheMark]].forEach(function(entry){
          defer(scene,entry[0],[entry[0]],function(){this[entry[0]]=new entry[1]();this.addChild(this[entry[0]]);},[endSlot(scene)]);
        });
      };
    }
    p.isBusy=function() {
      if(!qualified())ensure(this,'message');
      if(!has(this,'message'))return original.isBusy.apply(this,arguments);
      return this._waitCount>0 || this._encounterEffectDuration>0 || base.isBusy.call(this);
    };
    p.isInputWindowActive=function() {
      if(!qualified())ensure(this,'name');
      return has(this,'name') ? false : original.isInputWindowActive.apply(this,arguments);
    };
    var afterPresent=globalThis.__pmjsAfterPresent;
    globalThis.__pmjsAfterPresent=function(){
      if(afterPresent)afterPresent();
      var scene=SceneManager._scene;
      if(scene instanceof Scene_Map && SceneManager.isCurrentSceneStarted())presented.add(scene);
    };
    p.update=function() {
      var value=update.apply(this,arguments);
      pending.get(this)?.forEach(function(construct){construct.advance();});
      return value;
    };
    p.updateMain=function() {
      if(sources && !sources.valid)pending.get(this)?.forEach(function(construct){construct();});
      var value=updateMain.apply(this,arguments);
      // Interpreter requests must construct their window before this tick's child updates.
      if($gameMessage.isBusy())ensure(this,$gameMessage.scrollMode()?'scroll':'message');
      else if(presented.has(this))ensure(this,'message');
      if($gameTemp._canSkipCutscene)ensure(this,'skip');
      return value;
    };
  });
})();
