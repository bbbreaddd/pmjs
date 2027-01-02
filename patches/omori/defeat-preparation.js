'use strict';
(function() {
  var id = 'omori.defeat-preparation';
  PMJS.optimizations.register({ id:id, owner:'pmjs-omori', fallback:'prepare defeat resources on first use' });
  PMJS.phases.on('afterGuestPlugins', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var states = new WeakMap(), update = Scene_Battle.prototype.update;
    function eligible(definition) {
      var common = $dataCommonEvents[331];
      return common && PMJS.methods.fingerprint(JSON.stringify(common.list)) ===
        'ab8cf912ff7b3d1fa21b4c5a3d8129062dcafedbcf0dc02156e9c34be8d91ce6' &&
        definition.pages.some(function(page) {
          return page.conditions.enemyValid && page.conditions.enemyHp === 0 &&
            page.list.some(function(command) { return command.code === 117 && command.parameters[0] === 331; });
        });
    }
    function framesFor(sprite) {
      var enemy = sprite._enemy, body = sprite._mainSprite, bitmap = body && body.bitmap;
      if (!enemy || !body || !bitmap || !bitmap.isReady() || !bitmap.width || !bitmap.height) return null;
      if (!enemy.isSideviewBattler || !enemy.isSideviewBattler() || !sprite.frameSizes ||
          !enemy.getSideviewMotion || !enemy.getSideviewFrames || bitmap.baseTexture.mipmap) return [];
      var size = sprite.frameSizes(), motion = enemy.getSideviewMotion('dead');
      var count = enemy.getSideviewFrames('dead');
      if (!size || !motion || !Number.isInteger(count) || count < 1 || count > 63 ||
          !size.every(function(v) { return Number.isInteger(v) && v > 0; }) ||
          !Number.isInteger(motion.index) || motion.index < 0 ||
          count * size[0] > bitmap.width || (motion.index + 1) * size[1] > bitmap.height) return [];
      var frame = body._frame;
      if (!frame || frame.width <= 0 || frame.height <= 0) return null;
      var frames = [[frame.x, frame.y, frame.width, frame.height]];
      for (var i = 0; i < count; i++) {
        var rectangle = [i * size[0], motion.index * size[1], size[0], size[1]];
        if (!frames.some(function(existing) { return existing.every(function(value, index) { return value === rectangle[index]; }); }))
          frames.push(rectangle);
      }
      return frames;
    }
    Scene_Battle.prototype.update = function() {
      var result = update.apply(this, arguments);
      var state = states.get(this), started;
      try {
        var definition = $gameTroop.troop();
        if (!definition || !this._spriteset || !this._spriteset._enemySprites) return result;
        if (!state || state.definition !== definition || state.troop !== $gameTroop) {
          state = { definition:definition, troop:$gameTroop, eligible:false, pending:[], frames:[],
            expected:0, prepared:0, elapsedMs:0, soundPrepared:false, done:false };
          states.set(this, state);
          state.eligible = !!eligible(definition);
          if (state.eligible) state.pending = this._spriteset._enemySprites.slice();
          else state.done = true;
        }
        if (state.done) return result;
        started = NativeHost.runtime.monotonicNow();
        if (!state.soundPrepared) {
          AudioManager.loadSe($dataCommonEvents[331].list[0].parameters[0].name);
          state.soundPrepared = true;
        }
        for (var i = 0; !state.frames.length && i < state.pending.length; i++) {
          var sprite = state.pending[i], frames = framesFor(sprite);
          if (frames === null) continue;
          state.pending.splice(i, 1);
          state.expected += frames.length;
          state.body = sprite._mainSprite;
          state.texture = state.body.texture;
          state.frames = frames;
        }
        // One frame per update: a whole sheet at once stalls the battle for a tenth of a second.
        var frame = state.frames.shift();
        if (frame && state.body.texture === state.texture)
          state.prepared += PMJS.pixi4.prepareGrayFrames(state.texture, [frame], -17);
        state.done = !state.pending.length && !state.frames.length;
      } catch (error) {
        if (state) { state.pending.length = 0; state.frames.length = 0; state.done = true; }
        PMJS.optimizations.reportFallback(id, 'defeat resource preparation unavailable', String(error && error.message || error));
      } finally { if (started !== undefined) state.elapsedMs += NativeHost.runtime.monotonicNow() - started; }
      return result;
    };
    PMJS.omoriDefeatPreparation = { diagnostics:function(scene) {
      var state = states.get(scene);
      return state && { eligible:state.eligible, done:state.done, expected:state.expected,
        prepared:state.prepared, soundPrepared:state.soundPrepared, elapsedMs:state.elapsedMs };
    } };
  });
})();
