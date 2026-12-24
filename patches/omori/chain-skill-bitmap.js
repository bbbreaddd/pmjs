'use strict';

(function() {
  var id = 'omori.chain-skill-bitmap';
  PMJS.optimizations.install({
    id: id, owner: 'pmjs-omori', fallback: 'ordinary chain skill bitmap refresh',
    phaseKey: id,
    install: function() {
      if (!PMJS.optimizations.isEnabled(id)) return;
      var identity = PMJS.omori.sourceIdentity();
      var unavailable = !identity.reviewed && !identity.dependencies?.chain ? 'unreviewed plugin graph' :
        identity.mods && !identity.mods.valid ? 'invalidated mod sources' :
        typeof Window_ChainSkillList !== 'function' ? 'missing Window_ChainSkillList' : null;
      if (unavailable) {
        PMJS.optimizations.refuse(id, 'unreviewed chain skill composition', unavailable); return;
      }
      var window = Window_ChainSkillList.prototype, log = Window_BattleLog.prototype;
      var refresh = window.refresh, updateTransform = window.updateTransform;
      var show = log.showChainSkillList, input = log.updateChainkSkillInput;
      var mismatch = PMJS.methods.sourceMismatch('Window_ChainSkillList.refresh', refresh, '1cf81058910beb4ed2166ea02080920451be738fcc34cff34669a8f6ee96d23f') ||
        PMJS.methods.sourceMismatch('Window_BattleLog.showChainSkillList', show, '6696eb23190bdf660944024f17f1f3a6a949e167ccce2f53c71ffdf5e4af6131') ||
        PMJS.methods.sourceMismatch('Window_BattleLog.updateChainkSkillInput', input, 'a4779c86b3915efd9efd4e39178a7ad02e1efd587001b4479ab67a96b27353d6');
      if (mismatch) {
        PMJS.optimizations.refuse(id, 'unrecognized chain skill refresh', mismatch); return;
      }

      var pending = new WeakSet(), deferring;
      var deferred = 0, drawn = 0;
      function drawIfPending(target) {
        if (!pending.delete(target)) return;
        drawn++;
        target.contents.clear();
        target.drawBackgroundColor();
        target.drawChainSkillTitle();
        if (target._skill) target.drawChainSkills();
      }
      function battleWindow(target) {
        if (identity.mods && !identity.mods.valid) return false;
        var scene = SceneManager._scene;
        if (!(scene instanceof Scene_Battle) || !target || target !== scene._activeChainSkillWindow ||
            target.parent !== scene || Object.getPrototypeOf(target) !== window) return false;
        var options = PMJS.pixi4.getStageRenderOptions(scene);
        return options && options.worldState === 'pixi';
      }
      function wrap(original) {
        return function() {
          var target = BattleManager._activeChainSkillWindow;
          if (!battleWindow(target) || !PMJS.optimizations.isEnabled(id)) return original.apply(this, arguments);
          var previous = deferring;
          deferring = target;
          try {
            return original.apply(this, arguments);
          } finally {
            deferring = previous;
            // The first refresh happens before OMORI positions the list below the screen.
            if (previous !== target && target.y < Graphics.height) drawIfPending(target);
          }
        };
      }
      log.showChainSkillList = wrap(show);
      log.updateChainkSkillInput = wrap(input);
      window.refresh = function() {
        if (deferring !== this) {
          pending.delete(this);
          return refresh.apply(this, arguments);
        }
        if (this._enabled) this._chainInput = null;
        pending.add(this);
        deferred++;
      };
      window.updateTransform = function() {
        if (pending.has(this) && this.visible && this.openness > 0) {
          var transform = this.parent && this.parent.worldTransform;
          if (!battleWindow(this) || this.y < Graphics.height || !transform ||
              transform.b !== 0 || !(transform.d > 0) || transform.d * this.y + transform.ty < Graphics.height ||
              this.rotation || this.skew.y || this.pivot.y || !(this.scale.y > 0) ||
              this.mask || this._filters && this._filters.length)
            drawIfPending(this);
        }
        return updateTransform.apply(this, arguments);
      };
      PMJS.omoriChainSkillBitmap = {
        diagnostics: function() { return { deferred: deferred, drawn: drawn }; }
      };
    }
  });
})();
