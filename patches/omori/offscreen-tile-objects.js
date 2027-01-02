'use strict';

(function() {
  const id = 'omori.offscreen-tile-objects';
  PMJS.optimizations.register({ id, owner: 'pmjs-omori', fallback: 'render ordinary Tiled object sprites' });
  const characterId = 'omori.offscreen-character-render';
  PMJS.optimizations.register({ id: characterId, owner: 'pmjs-omori', fallback: 'render ordinary distant character sprites' });
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id) || !PMJS.yedRetainedTiles) return;
    let source;
    try { source = PMJS.omori.sourceIdentity(); } catch (_) { return; }
    if (!source.reviewed || source.mods && !source.mods.valid) return;

    const draw = Graphics.render, sprite = Sprite_Base.prototype;
    const renderWebGL = sprite.renderWebGL, renderLeaf = sprite._renderWebGL;
    const transform = sprite.updateTransform, getPrototypeOf = Object.getPrototypeOf;
    const distantCharacters = PMJS.optimizations.isEnabled(characterId) &&
      PMJS.omoriOffscreenCharacters?.watchTilemap();
    let scope = null, skipped = 0, characterSkips = 0;
    PMJS.omoriOffscreenTileObjects = { diagnostics() { return { skipped, characterSkips }; } };

    Graphics.render = function(stage) {
      const previous = scope;
      if (!stage?._spriteset?._tilemap && distantCharacters) distantCharacters(null);
      scope = stage && stage === SceneManager._scene && stage.constructor === Scene_Map &&
        stage._spriteset?._tilemap && $gameScreen._zoomScale === 1 && !$gameScreen._shake &&
        (!source.mods || source.mods.valid) ? { map: stage._spriteset._tilemap, hidden: [] } : null;
      try {
        return draw.apply(this, arguments);
      } finally {
        if (scope) for (const node of scope.hidden) node.visible = true;
        scope = previous;
      }
    };

    PMJS.yedRetainedTiles.prepareObjectView = function(map, objects) {
      if (scope?.map !== map || !nativeSceneScreen || nativeSceneFilterDepth ||
          nativeSceneFilterResolution !== 1 || map.horizontalWrap || map.verticalWrap ||
          nativeSceneRenderer?.screen?.width !== Graphics.width ||
          nativeSceneRenderer.screen.height !== Graphics.height) return;
      for (let ancestor = map; ancestor && ancestor !== nativeTransformParent; ancestor = ancestor.parent) {
        if (ancestor._mask || ancestor._cacheAsBitmap ||
            ancestor._filters?.some(filter => filter && filter !== Sprite.voidFilter && filter.enabled !== false)) return;
      }
      const parent = map.parent.worldTransform;
      if (parent.a !== 1 || parent.d !== 1 || parent.b !== 0 || parent.c !== 0 ||
          map.scale.x !== 1 || map.scale.y !== 1 || map.rotation ||
          map.skew.x || map.skew.y || map.pivot.x || map.pivot.y) return;
      const layers = map.tiledData.layers, originX = parent.tx + map.x, originY = parent.ty + map.y;
      const characters = distantCharacters && distantCharacters(map);
      if (characters) for (const node of characters) {
        if (node.parent !== map || !node.visible || !node.renderable || node.children.length ||
            node._filters || node._mask || node._cacheAsBitmap || node.shader || node.rotation) continue;
        const x = originX + node.x, y = originY + node.y;
        const w = Math.max(96, Math.abs(node._frame.width * node.scale.x));
        const h = Math.max(96, Math.abs(node._frame.height * node.scale.y));
        if (x < -w || x > Graphics.width + w || y < -h || y > Graphics.height + h) {
          scope.hidden.push(node);
          node.visible = false;
          characterSkips++;
        }
      }
      const width = Graphics.width + 32, height = Graphics.height + 32;
      if (!objects) return;
      for (const node of objects) {
        const layer = layers[node.layerId];
        if (layer?.type !== 'objectgroup' || layer.properties?.hideOnLevel !== undefined ||
            node.parent !== map || !node.visible || !node.renderable) continue;
        const x = originX + node.x, y = originY + node.y;
        const halfWidth = node.width * 0.5, spriteHeight = node.height;
        if (!(x + halfWidth < -32 || x - halfWidth > width ||
              y < -32 || y - spriteHeight > height)) continue;
        if (getPrototypeOf(node) !== sprite || node.renderWebGL !== renderWebGL ||
            node._renderWebGL !== renderLeaf || node.updateTransform !== transform ||
            node.children.length || node._filters || node._mask || node._cacheAsBitmap ||
            node.shader || node.blendMode || node.alpha !== 1 || node.rotation ||
            node.skew.x || node.skew.y || node.pivot.x || node.pivot.y ||
            node.anchor.x !== 0.5 || node.anchor.y !== 1 || node.scale.x !== 1 ||
            node.scale.y !== 1 || node.texture?.trim || node._animationSprites?.length || node._balloonSprite) continue;
        // The prepared tile sprite keeps its position and frame. Its render visibility is scoped to this screen pass.
        scope.hidden.push(node);
        node.visible = false;
        skipped++;
      }
    };
  });
})();
