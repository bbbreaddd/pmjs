;(function() {
  PMJS.plugins.onLoaded('YSP_VideoPlayer', 'port.omori.video-preload', function() {
    var player = globalThis.ysp && ysp.VideoPlayer;
    if (!player) return;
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
})();
