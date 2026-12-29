'use strict';

(function() {
  var id = 'plugins.yanfly.passive-auras';
  PMJS.plugins.installOptimization('YEP_X_PassiveAuras', {
    id: id, owner: 'pmjs-plugins/yanfly', fallback: 'collect and sort battler states for each aura query',
    phaseKey: 'pmjs.adapter.yanfly.passive-auras', requiresInstallation: true,
    install: function() {
      if (!PMJS.optimizations.isEnabled(id)) return;
      var base = globalThis.Game_BattlerBase?.prototype;
      var lookup = base?.getAuraStateTypeId;
      var states = base?.states, active = globalThis.Yanfly?.APS?.Game_BattlerBase_states;
      var passives = base?.passiveStates, sort = base?.sortPassiveStates;
      var actor = globalThis.Game_Actor?.prototype.passiveStatesRaw;
      var enemy = globalThis.Game_Enemy?.prototype.passiveStatesRaw;
      var isAura = globalThis.DataManager?.isAuraState;
      // MV states, Auto Passive States 1.15 and Passive Auras 1.05.
      var mismatch =
        PMJS.methods.sourceMismatch('getAuraStateTypeId', lookup, '86283817431ce00fbb23afa6f594d93a5ce28f27bafd5b59392e06daee0594ef') ||
        PMJS.methods.sourceMismatch('states', states, '995f68bc9f7aa5875a2574728dca56a9ecf8203c09fd7b38b3c5b0cc25b593fb') ||
        PMJS.methods.sourceMismatch('Game_BattlerBase_states', active, '9e9a3b6b8e793d8506ab42aa294b20b7feb8814b6170ba6557307d8920eecd2f') ||
        PMJS.methods.sourceMismatch('passiveStates', passives, '8aaeb0b2bf2a64882b744472dcc19eee2c5c6cc253c61451fd3cb30e992b129f') ||
        PMJS.methods.sourceMismatch('sortPassiveStates', sort, 'd7a349b175b52f1eaf17b4d76fc1683ea572b5ea248a472ff62caac15fab6c6e') ||
        PMJS.methods.sourceMismatch('Game_Actor.passiveStatesRaw', actor, 'b73271707df22f1c71fcc0c3398b3769d448a4097995e5e67903699176df7595') ||
        PMJS.methods.sourceMismatch('Game_Enemy.passiveStatesRaw', enemy, 'ab743a204baf26e1e6822fb9aceaa159428b48d4943824219ed6d84d0b1689fc') ||
        PMJS.methods.sourceMismatch('isAuraState', isAura, 'a21234fb9128d4c5a0b4bbce8fdf26c0b74b44c2e79d42b2ffee694092c29a46');
      if (mismatch || !PMJS.methods.canReplace(base, 'getAuraStateTypeId')) {
        PMJS.optimizations.refuse(id, 'unrecognized aura lookup', mismatch);
        return;
      }

      function empty(ids, type) {
        for (var i = 0; i < ids.length; i++) {
          var state = $dataStates[ids[i]];
          var effects = state && state.aura && state.aura[type];
          if (!Array.isArray(effects) || effects.length) return false;
        }
        return true;
      }

      // Refresh clears the passive list. Let the plugin rebuild it, including
      // any scripted conditions. Only an empty result is independent of order.
      function getAuraStateTypeId(type) {
        var raw = this._passiveStatesRaw;
        if (Array.isArray(raw) && Array.isArray(this._states) && typeof type === 'string' &&
            this.states === states && this.passiveStates === passives && this.sortPassiveStates === sort &&
            (this.passiveStatesRaw === actor || this.passiveStatesRaw === enemy) &&
            Yanfly.APS.Game_BattlerBase_states === active && DataManager.isAuraState === isAura &&
            empty(this._states, type) && empty(raw, type)) return [];
        return lookup.apply(this, arguments);
      }
      PMJS.methods.assign(base, 'getAuraStateTypeId', getAuraStateTypeId, true);
      PMJS.optimizations.markInstalled(id);
    }
  });
})();
