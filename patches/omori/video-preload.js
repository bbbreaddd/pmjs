;(function() {
  var readyPlayer, readyPredicate;
  PMJS.plugins.onLoaded('YSP_VideoPlayer', 'port.omori.video-preload', function() {
    var player = globalThis.ysp && ysp.VideoPlayer;
    if (!player) return;
    readyPlayer = player; readyPredicate = player.isReady;
    var loadVideo = player.loadVideo;
    var newVideo = player.newVideo;
    var releaseVideo = player.releaseVideo;
    var pending = new Map();

    function watch(name, texture) {
      var base = texture && texture.baseTexture;
      var source = base && base.source;
      if (!source || base.hasLoaded || pending.get(name)?.source === source) return;
      function cleanup() {
        source.removeEventListener('error', failed);
        source.removeEventListener('canplay', cleanup);
        if (pending.get(name) === entry) pending.delete(name);
      }
      function failed(event) {
        var current = pending.get(name) === entry;
        cleanup();
        if (!current) return;
        releaseVideo.call(player, name);
        console.warn('[pmjs] OMORI video preload failed:', name, event.error?.message || 'media error');
      }
      var entry = { source: source, cleanup: cleanup };
      pending.get(name)?.cleanup();
      pending.set(name, entry);
      source.addEventListener('error', failed);
      source.addEventListener('canplay', cleanup);
    }

    player.loadVideo = function(name) {
      var texture = loadVideo.apply(this, arguments);
      watch(name, texture);
      return texture;
    };
    player.newVideo = function(name) {
      var sprite = newVideo.apply(this, arguments);
      watch(name, sprite.texture);
      return sprite;
    };
    player.releaseVideo = function(name) {
      pending.get(name)?.cleanup();
      return releaseVideo.apply(this, arguments);
    };
  });
  PMJS.plugins.optimizeMethod({
    plugin: 'YEP_CoreEngine', id: 'omori.video-ready-wait', owner: 'pmjs-omori',
    fallback: 'ordinary conditional loop', phaseKey: 'omori.video-ready-wait',
    getTarget: function() { return Game_Interpreter.prototype; }, method: 'command111',
    recognized: ['34ed9fdd7e33f8bc839cefd56f609e895d77aa3fd482c037b1aa45551c455a32'],
    refusalReason: 'unrecognized conditional branch handler',
    replace: function(original) {
      function isReadyLoop(interpreter) {
        if (!readyPlayer || ysp.VideoPlayer !== readyPlayer || readyPlayer.isReady !== readyPredicate ||
            interpreter._params[0] !== 12 || interpreter._params[1] !== 'ysp.VideoPlayer.isReady()') return false;
        var list = interpreter._list, index = interpreter._index, indent = interpreter._indent;
        if (!Array.isArray(list) || index < 1 || index + 5 >= list.length) return false;
        return list[index - 1].code === 112 && list[index - 1].indent === indent - 1 &&
          list[index + 1].code === 113 && list[index + 1].indent === indent + 1 &&
          list[index + 2].code === 0 && list[index + 3].code === 412 && list[index + 3].indent === indent &&
          list[index + 4].code === 0 && list[index + 5].code === 413 && list[index + 5].indent === indent - 1;
      }
      return function() {
        var pendingLoop = isReadyLoop(this);
        var result = original.apply(this, arguments);
        if (pendingLoop && result && this._branch[this._indent] === false) this.wait(1);
        return result;
      };
    }
  });
})();
