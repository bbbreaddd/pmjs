'use strict';
// The dark surroundings of three stages are walls made of one opaque black tile, up to 336 separate
// sprites on the screen. Name these tiles to the tile painter, which draws a row of them as one
// sprite. An image counts only while its file is the one whose tile was checked.
(function() {
  var id = 'omori.solid-wall-tiles';
  var tiles = {
    'DW_SweetheartStage.png': { local: 1, hash: '5553ef806bacaf426b090c11ac9557ab09a3f4e246ab9a0483ac998b0188b9ae' },
    'BS_Stage.png': { local: 1, hash: 'ce969911a5cc7821ca1b8b745c06d2e4607ac68c121fe838664d4e4aea6c1ca8' },
    'DW_SlimegirlLairTiles.png': { local: 0, hash: '53ff6e22a484e4926f0e76163d78d69ce141b04002a8ff4f57fef9ed0f3217d8' }
  };
  PMJS.optimizations.register({ id: id, owner: 'pmjs-omori', fallback: 'one sprite for every wall tile' });
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var identity;
    try { identity = PMJS.omori.sourceIdentity(); } catch (_) {}
    if (!identity || !identity.reviewed || identity.mods) {
      PMJS.optimizations.refuse(id, 'unreviewed or modified game files');
      return;
    }
    if (!PMJS.yedRetainedTiles) { PMJS.optimizations.refuse(id, 'retained tile painter unavailable'); return; }
    function checked(name) {
      var entry = tiles[name];
      if (entry.solid === undefined) {
        try {
          entry.solid = __pmjsBuiltinRequire('node:crypto').createHash('sha256')
            .update(Buffer.from(readGameBytes('img/tilesets/' + name))).digest('hex') === entry.hash;
        } catch (_) { entry.solid = false; }
      }
      return entry.solid;
    }
    PMJS.yedRetainedTiles.solidTile = function(set, local) {
      var name = String(set.image || '').split(/[\\/]/).pop();
      return Object.hasOwn(tiles, name) && tiles[name].local === local && checked(name);
    };
  });
})();
