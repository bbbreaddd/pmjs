'use strict';
(function() {
  var tilesetLoading = 'omori.tileset-loading';
  PMJS.optimizations.register({ id: tilesetLoading, owner: 'pmjs-omori', fallback: 'ordinary tileset loading' });
  if (PMJS.plugins && PMJS.plugins.enableYedTilesetBatch) {
    PMJS.plugins.enableYedTilesetBatch(tilesetLoading,
      'c781bcae7395f63ce89a5a5014c90fad8349449230db93bfbb092224fdafee33');
  }
  var policies = [
    { id: 'omori.priority-pool', scope: 'priority', fallback: 'eager priority sprite pool',
      owner: function() { return PMJS.yedPriorityUpdates; }, diagnostics: 'omoriPriorityPool' },
    { id: 'omori.reflection-sprites', scope: 'reflection', fallback: 'ordinary reflection sprite construction',
      owner: function() { return PMJS.plugins.yedReflectionSprites; }, diagnostics: 'omoriReflectionSprites' }
  ];
  policies.forEach(function(policy) {
    PMJS.optimizations.register({ id: policy.id, owner: 'pmjs-omori', fallback: policy.fallback });
  });
  var guestTransforms = 'omori.guest-map-transforms';
  PMJS.optimizations.register({ id: guestTransforms, owner: 'pmjs-omori', fallback: 'ordinary transform planning' });
  PMJS.phases.on('beforeBoot', 'omori.tiled-sprites', function() {
    var identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) {}
    if (PMJS.optimizations.isEnabled(guestTransforms) && identity && identity.reviewed &&
        typeof Scene_Map === 'function' && typeof Spriteset_Map === 'function') {
      var sceneTransform = Scene_Map.prototype.updateTransform;
      var spritesetTransform = Spriteset_Map.prototype.updateTransform;
      pmjsPixiRenderPreflight.registerGuestMapTransforms(function(stage) {
        var spriteset = stage._spriteset;
        return stage.constructor === Scene_Map && stage.updateTransform === sceneTransform &&
          spriteset && spriteset.constructor === Spriteset_Map && spriteset.updateTransform === spritesetTransform &&
          PMJS.optimizations.isEnabled(guestTransforms) && !(identity.mods && !identity.mods.valid);
      });
    }
    policies.forEach(function(policy) {
      if (!PMJS.optimizations.isEnabled(policy.id)) return;
      if (!identity || !identity.reviewed && !identity.dependencies?.[policy.scope]) {
        PMJS.optimizations.refuse(policy.id, 'unrecognized sprite writer sources', identity ? { pluginGraph: identity.digest } : 'plugin graph unavailable');
        return;
      }
      var owner = policy.owner();
      var diagnostics = owner && typeof owner.deferCreation === 'function' && owner.deferCreation(function() {
        return PMJS.optimizations.isEnabled(policy.id) && !(identity.mods && !identity.mods.valid);
      });
      if (diagnostics) PMJS[policy.diagnostics] = diagnostics;
      else PMJS.optimizations.refuse(policy.id, 'sprite lifecycle unavailable',
        !owner ? 'missing sprite provider' : 'deferCreation unavailable or declined');
    });
  });
})();
