'use strict';
(function() {
  var policies = [
    { id: 'omori.priority-pool', fallback: 'eager priority sprite pool',
      owner: function() { return PMJS.yedPriorityUpdates; }, diagnostics: 'omoriPriorityPool' },
    { id: 'omori.reflection-sprites', fallback: 'ordinary reflection sprite construction',
      owner: function() { return PMJS.plugins.yedReflectionSprites; }, diagnostics: 'omoriReflectionSprites' }
  ];
  policies.forEach(function(policy) {
    PMJS.optimizations.register({ id: policy.id, owner: 'pmjs-omori', fallback: policy.fallback });
  });
  PMJS.phases.on('beforeBoot', 'omori.tiled-sprites', function() {
    var identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) {}
    policies.forEach(function(policy) {
      if (!PMJS.optimizations.isEnabled(policy.id)) return;
      if (!identity || identity.digest !== '48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a') {
        PMJS.optimizations.refuse(policy.id, 'unrecognized sprite writer sources');
        return;
      }
      var owner = policy.owner();
      var diagnostics = owner && typeof owner.deferCreation === 'function' && owner.deferCreation(function() {
        return PMJS.optimizations.isEnabled(policy.id) && !(identity.mods && !identity.mods.valid);
      });
      if (diagnostics) PMJS[policy.diagnostics] = diagnostics;
      else PMJS.optimizations.refuse(policy.id, 'sprite lifecycle unavailable');
    });
  });
})();
