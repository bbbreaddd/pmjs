if (typeof PMJS !== 'undefined' && PMJS.optimizations &&
    typeof PMJS.optimizations.register === 'function') {
  PMJS.optimizations.register({ id: 'tilemap.persistent-layer-cache',
    owner: 'pmjs-pixi4',
    fallback: 'recompile the native tile layer every frame from live pointsBuf' });
  PMJS.optimizations.register({ id: 'tilemap.bulk-layer-transfer',
    owner: 'pmjs-pixi4',
    fallback: 'transfer tile records through ordinary JavaScript arrays' });
  PMJS.optimizations.register({ id: 'scene.record-bulk-clear',
    owner: 'pmjs-pixi4',
    fallback: 'explicit zero loop over record tail slots' });
  PMJS.optimizations.register({ id: 'scene.duplicate-sprites', owner: 'pmjs-render',
    fallback: 'draw every repeated sprite command' });
  if (typeof NativeHost.render.setDuplicateSpriteCulling !== 'function') {
    PMJS.optimizations.refuse('scene.duplicate-sprites', 'native sprite culling unavailable');
  }
  PMJS.optimizations.register({ id: 'scene.tiling-texture-cache',
    owner: 'pmjs-pixi4',
    fallback: 're-rasterize the tiling source canvas on every use' });
  PMJS.optimizations.register({ id: 'scene.filter-intermediate-cache', owner: 'pmjs-pixi4',
    fallback: 'execute every authored filter pass each frame' });
  PMJS.optimizations.register({ id: 'scene.constant-black-group', owner: 'pmjs-pixi4',
    fallback: 'draw every source primitive of the black color-matrix group' });
  PMJS.optimizations.register({ id: 'scene.graphics-cache', owner: 'pmjs-pixi4',
    fallback: 're-rasterize vector graphics on every use' });
  PMJS.optimizations.register({ id: 'scene.retained-mesh-geometry', owner: 'pmjs-pixi4',
    fallback: 'upload mesh geometry on every draw' });
  PMJS.optimizations.register({ id: 'scene.plain-sprite-segment',
    owner: 'pmjs-pixi4',
    fallback: 'encode each sprite through the generic recursive scene writer' });
  PMJS.optimizations.register({ id: 'scene.solid-sprite-mask-clip',
    owner: 'pmjs-pixi4',
    fallback: 'encode Sprite masks through the alpha-mask filter group' });
}

var nativeTransformParent = new PIXI.Container();
nativeTransformParent.worldAlpha = 1;
nativeTransformParent.transform.worldTransform.identity();
var nativeTileRebuilds = 0;
var nativeBlankTileCanvas = null;
var nativeRetainedMeshes = new WeakMap();
var nativeMeshMaterials = new WeakMap();
var nativeStageRenderOptions = new WeakMap();
var nativeStageRenderStates = new WeakMap();
var nativeStageBitmapCacheAdmissions = new WeakMap();
function nativeStageRenderState(stage) {
  var state = nativeStageRenderStates.get(stage);
  if (!state) {
    state = { renders: 0, worldState: null, skipUpdateTransform: false,
      bitmapCacheMode: 'full', bitmapCacheAdmission: 'unconfigured' };
    nativeStageRenderStates.set(stage, state);
  }
  return state;
}
PMJS.pixi4 = PMJS.pixi4 || {};
Object.assign(PMJS.pixi4, {
  setStageRenderOptions: function(stage, options) {
    var previous = nativeStageRenderOptions.get(stage);
    // Local mode composes local transforms in the native hierarchy without
    // calling authored world-transform hooks. Node preparation still runs;
    // skipUpdateTransform overrides this mode and consumes supplied world state.
    if (options && options.worldState !== 'pixi' && options.worldState !== 'native' &&
        options.worldState !== 'local') throw new TypeError('worldState must be pixi, native or local');
    if (options && options.plainSpriteSegments !== undefined && typeof options.plainSpriteSegments !== 'boolean') throw new TypeError('plainSpriteSegments must be a boolean');
    var producers = options ? options.bitmapCacheProducers : undefined;
    if (producers !== undefined && (!producers || !Array.isArray(producers.nodes) ||
        typeof producers.valid !== 'function' || producers.nodes.some(function(node) {
          return !node || typeof node !== 'object';
        }) || new Set(producers.nodes).size !== producers.nodes.length)) {
      throw new TypeError('bitmapCacheProducers requires distinct nodes and a valid callback');
    }
    if (options) {
      var selected = Object.assign({}, options);
      if (producers && (!previous || producers !== previous.bitmapCacheProducers)) {
        selected.bitmapCacheProducers = Object.freeze({
          nodes: Object.freeze(producers.nodes.slice()), valid: producers.valid });
      }
      nativeStageRenderOptions.set(stage, selected);
    }
    else nativeStageRenderOptions.delete(stage);
    if (!options || !previous || previous.bitmapCacheProducers !== selected.bitmapCacheProducers) {
      nativeStageBitmapCacheAdmissions.delete(stage);
    }
    return previous;
  },
  getStageRenderOptions: function(stage) { return nativeStageRenderOptions.get(stage); },
  getStageRenderState: function(stage) {
    var state = nativeStageRenderStates.get(stage);
    return state && Object.assign({}, state);
  },
  supportsGpuSpriteTextures: !!(NativeHost.scene && NativeHost.scene.schema && NativeHost.scene.schema.gpuSpriteTextures),
  clearBackgroundTriangles: function(texture, points, rectangles, normals, sizes) {
    var base = texture && texture.baseTexture;
    if (!base || !base.__pmjsGpuGenerated || !base.__pmjsPremultiplied) {
      throw new TypeError('Triangle clear requires a premultiplied GPU-generated texture');
    }
    var image = nativeTextureSource(base.source);
    if (!image) throw new TypeError('Triangle clear requires a live native texture source');
    NativeHost.plugins.mpp.clearBackgroundTriangles(image.handle, points, rectangles, normals, sizes || []);
  },
  releaseSceneResources: function(root) { return pmjsReleaseSceneResources(root); },
  // Producers must call invalidateMeshGeometry after changing retained vertices or UVs.
  retainMeshGeometry: function(mesh) {
    if (!nativeRetainedMeshes.has(mesh)) {
      nativeRetainedMeshes.set(mesh, { handle: 0, signature: null });
    }
  },
  invalidateMeshGeometry: function(mesh) {
    var retained = nativeRetainedMeshes.get(mesh);
    if (retained) retained.handle = 0;
  },
  createGpuStandaloneBitmapRegion: function(texture, rectangle) {
    if (!texture.baseTexture.__pmjsGpuGenerated || !texture.baseTexture.__pmjsPremultiplied) {
      throw new TypeError('GPU bitmap regions require a premultiplied GPU texture');
    }
    // A logical Bitmap view keeps its sampling precision independent of atlas size.
    var region = new PIXI.Texture(texture.baseTexture, rectangle);
    region.__pmjsStandaloneBitmapRegion = true;
    return region;
  },
  setMeshNativeMaterial: function(mesh, owner, descriptor) {
    if (owner !== 'mpp-triangle-bitmap' && owner !== 'mv-bitmap') {
      throw new TypeError('Unknown mesh material owner');
    }
    var current = nativeMeshMaterials.get(mesh);
    if (descriptor === null) {
      if (current && current.owner !== owner) throw new TypeError('Mesh material is owned by ' + current.owner);
      if (current) {
        nativeMeshMaterials.delete(mesh);
        PMJS.pixi4.invalidateMeshGeometry(mesh);
      }
      return;
    }
    if (!descriptor || typeof descriptor !== 'object') throw new TypeError('Mesh material descriptor required');
    if (current && current.owner !== owner) throw new TypeError('Mesh material is owned by ' + current.owner);
    if (mesh._pmjsMeshPostTintOverlay && owner === 'mv-bitmap') {
      throw new TypeError('MV bitmap material conflicts with generic post-tint overlay');
    }
    nativeMeshMaterials.set(mesh, { owner: owner, descriptor: descriptor });
    PMJS.pixi4.invalidateMeshGeometry(mesh);
  },
  meshNativeMaterialOwner: function(mesh) {
    var material = nativeMeshMaterials.get(mesh);
    return material ? material.owner : null;
  },
  setMeshPostTintOverlay: function(mesh, color) {
    if (color && PMJS.pixi4.meshNativeMaterialOwner(mesh) === 'mv-bitmap') {
      throw new TypeError('MV bitmap material requires the MV blend operation');
    }
    mesh._pmjsMeshPostTintOverlay = color;
  }
});

var nativeGeometryFinalizer = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry(function(resource) {
      try {
        if (resource.kind === 'mesh') NativeHost.render.releaseMesh(resource.handle);
        else NativeHost.render.releaseTileLayer(resource.handle);
      } catch (_) {}
    }) : null;

function pmjsReleaseNativeGeometry(owner, kind) {
  var mesh = kind === 'mesh';
  var ownerKey = mesh ? '__pmjsNativeMeshOwner' : '_pmjsNativeLayerOwner';
  var handleKey = mesh ? '__pmjsNativeMesh' : '_pmjsNativeLayer';
  var resource = owner[ownerKey];
  var handle = resource ? resource.handle : owner[handleKey];
  if (resource && nativeGeometryFinalizer) nativeGeometryFinalizer.unregister(resource);
  owner[ownerKey] = null;
  owner[handleKey] = 0;
  if (!mesh) {
    owner._pmjsNativeTextureSignature = '';
    owner._pmjsNativePointSnapshot = null;
    owner._pmjsNativeCompiledGeneration = null;
  }
  if (handle) {
    if (mesh) NativeHost.render.releaseMesh(handle);
    else NativeHost.render.releaseTileLayer(handle);
  }
}

// MV removes an outgoing map spriteset without destroying its Pixi tree.
// Release host-owned retained geometry deterministically; JavaScript display
// objects and shared textures remain intact for the engine's normal teardown.
function pmjsReleaseSceneResources(root, seen) {
  if (!root) return 0;
  seen = seen || new WeakSet();
  if (seen.has(root)) return 0;
  seen.add(root);
  var released = 0;
  var tileRows = PMJS.pixi4.priorityTileRows?.get(root);
  if (tileRows) {
    for (var group of tileRows.groups.values()) {
      if (!group._pmjsNativeLayer) continue;
      pmjsReleaseNativeGeometry(group, 'tile');
      released++;
    }
    tileRows.groups.clear();
  }
  var window = PMJS.pixi4.tileWindow && PMJS.pixi4.tileWindow(root);
  if (window && window.animatedLayer) released += pmjsReleaseSceneResources(window.animatedLayer, seen);
  if (root._pmjsNativeLayer) {
    pmjsReleaseNativeGeometry(root, 'tile');
    released++;
  }
  if (root.__pmjsNativeMesh) {
    pmjsReleaseNativeGeometry(root, 'mesh');
    released++;
  }
  var children = root.children;
  if (children && typeof children.length === 'number') {
    for (var index = 0; index < children.length; index++) {
      released += pmjsReleaseSceneResources(children[index], seen);
    }
  }
  return released;
}

function pmjsAdoptNativeGeometry(owner, kind, handle) {
  var resource = { kind: kind, handle: handle };
  if (nativeGeometryFinalizer) nativeGeometryFinalizer.register(owner, resource, resource);
  pmjsReleaseNativeGeometry(owner, kind);
  if (kind === 'mesh') {
    owner.__pmjsNativeMeshOwner = resource;
    owner.__pmjsNativeMesh = handle;
  } else {
    owner._pmjsNativeLayerOwner = resource;
    owner._pmjsNativeLayer = handle;
  }
}
var nativeMaterializationStats = {
  tilingDirect: 0, tilingHits: 0, tilingMisses: 0,
  meshHits: 0, meshMisses: 0,
  cpuTintedSprites: 0, shaderToneSprites: 0
};

function nativeTextureSource(source) {
  if (!source) return null;
  if (typeof source._pmjsNativeTextureSource === 'function') {
    var current = source._pmjsNativeTextureSource();
    if (current) return current;
  }
  if (source._nativeImage) return source._nativeImage;
  if (source._nativeCanvas) return source._nativeCanvas;
  if (typeof source._ensureNativeCanvas === 'function') {
    return source._ensureNativeCanvas();
  }
  return null;
}

PMJS.pixi4.floatMatrixCopies = function() { return nativeFloatMatrixCopies; };

PMJS.pixi4.prepareGrayFrames = function(texture, frames, offset) {
  var base = texture && texture.baseTexture;
  var source = base && nativeTextureSource(base.source);
  if (!source || !NativeHost.images || typeof NativeHost.images.prepareGrayFrames !== 'function') return 0;
  return NativeHost.images.prepareGrayFrames(source.handle, frames, offset);
};

function nativeBlankTile() {
  if (nativeBlankTileCanvas) {
    return nativeBlankTileCanvas._ensureNativeCanvas().handle;
  }
  var canvas = new CanvasElement();
  canvas.width = 1;
  canvas.height = 1;
  canvas.getContext('2d').clearRect(0, 0, 1, 1);
  var native = canvas._ensureNativeCanvas();
  if (!native) return 0;
  nativeBlankTileCanvas = canvas;
  return native.handle;
}

function nativeRotatedTexturePoint(rotation, x, y) {
  if (rotation === 1) return [1 - y, x];
  if (rotation === 2) return [1 - x, 1 - y];
  if (rotation === 3) return [y, 1 - x];
  if (rotation === 4) return [x, 1 - y];
  if (rotation === 5) return [y, x];
  if (rotation === 6) return [1 - x, y];
  if (rotation === 7) return [1 - y, 1 - x];
  return [x, y];
}

function nativeDirectTilingAtlas(texture) {
  var base = texture && texture.baseTexture;
  var frame = texture && (texture._frame || texture.frame);
  var original = texture && texture.orig;
  return base && frame && original && !texture.rotate && !texture.trim &&
    frame.width === original.width && frame.height === original.height &&
    (frame.x !== 0 || frame.y !== 0 || frame.width !== base.width || frame.height !== base.height);
}

function ensureNativeTilingTexture(texture, directAtlas) {
  var base = texture && texture.baseTexture;
  var source = base && base.source;
  var nativeImage = nativeTextureSource(source);
  var frame = texture && (texture._frame || texture.frame);
  if (!nativeImage || !frame || frame.width <= 0 || frame.height <= 0) return null;
  var rotation = ((Number(texture.rotate) || 0) % 16 + 16) % 16;
  if (rotation % 2) return null;
  var original = texture.orig || frame;
  var trim = texture.trim;
  var resolution = Math.max(0.000001, Number(base.resolution) || 1);
  var fullTexture = !rotation && !trim && frame.x === 0 && frame.y === 0 &&
    frame.width === base.width && frame.height === base.height;
  if (fullTexture || directAtlas) {
    if (typeof nativeMaterializationStats !== 'undefined') {
      nativeMaterializationStats.tilingDirect++;
    }
    return { handle: nativeImage.handle, resolution: resolution };
  }
  var sourceRevision = source && source.__pmjsContentRevision;
  var cacheable = !(source && typeof source._ensureNativeCanvas === 'function') ||
    typeof sourceRevision === 'number';
  var signature = [nativeImage.handle, sourceRevision, Number(texture._updateID) || 0,
    frame.x, frame.y, frame.width, frame.height, original.width, original.height,
    trim && trim.x, trim && trim.y, trim && trim.width, trim && trim.height,
    rotation, resolution].join(':');
  if (texture.__pmjsTilingCanvas &&
      texture.__pmjsTilingCanvasSignature === signature &&
      cacheable && PMJS.optimizations.isEnabled('scene.tiling-texture-cache')) {
    if (typeof nativeMaterializationStats !== 'undefined') {
      nativeMaterializationStats.tilingHits++;
    }
    return { handle: texture.__pmjsTilingCanvas._ensureNativeCanvas().handle,
      resolution: resolution };
  }
  if (typeof nativeMaterializationStats !== 'undefined') {
    nativeMaterializationStats.tilingMisses++;
  }
  var width = Math.max(1, Math.ceil(original.width * resolution));
  var height = Math.max(1, Math.ceil(original.height * resolution));
  var canvas = texture.__pmjsTilingCanvas || new CanvasElement();
  canvas.width = width;
  canvas.height = height;
  var crop = new CanvasElement();
  crop.width = Math.ceil(frame.width * resolution);
  crop.height = Math.ceil(frame.height * resolution);
  try {
    var cropContext = crop.getContext('2d');
    cropContext.drawImage(source, frame.x * resolution, frame.y * resolution,
      frame.width * resolution, frame.height * resolution,
      0, 0, crop.width, crop.height);
    var target = trim ||
      { x: 0, y: 0, width: original.width, height: original.height };
    var targetWidth = Math.max(0, Math.ceil(target.width * resolution));
    var targetHeight = Math.max(0, Math.ceil(target.height * resolution));
    var targetLeft = Math.floor((Number(target.x) || 0) * resolution);
    var targetTop = Math.floor((Number(target.y) || 0) * resolution);
    var nativeBounds = [targetLeft, targetTop, targetWidth, targetHeight].every(function(value) {
      return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
    });
    if (nativeBounds && NativeHost.canvas && typeof NativeHost.canvas.copyTransformedPixels === 'function') {
      NativeHost.canvas.copyTransformedPixels(canvas._ensureNativeCanvas().handle,
        crop._ensureNativeCanvas().handle, targetLeft, targetTop, targetWidth, targetHeight, rotation / 2);
      canvas._pmjsContentChanged();
    } else {
      var packed = cropContext.getImageData(0, 0, crop.width, crop.height).data;
      var output = new Uint8ClampedArray(width * height * 4);
      for (var y = 0; y < targetHeight; y++) for (var x = 0; x < targetWidth; x++) {
        var point = nativeRotatedTexturePoint(rotation / 2,
          (x + 0.5) / targetWidth, (y + 0.5) / targetHeight);
        var sourceX = Math.max(0, Math.min(crop.width - 1,
          Math.floor(point[0] * crop.width)));
        var sourceY = Math.max(0, Math.min(crop.height - 1,
          Math.floor(point[1] * crop.height)));
        var targetX = Math.floor((Number(target.x) || 0) * resolution) + x;
        var targetY = Math.floor((Number(target.y) || 0) * resolution) + y;
        if (targetX < 0 || targetY < 0 || targetX >= width || targetY >= height) continue;
        var sourceOffset = (sourceY * crop.width + sourceX) * 4;
        var targetOffset = (targetY * width + targetX) * 4;
        output[targetOffset] = packed[sourceOffset];
        output[targetOffset + 1] = packed[sourceOffset + 1];
        output[targetOffset + 2] = packed[sourceOffset + 2];
        output[targetOffset + 3] = packed[sourceOffset + 3];
      }
      canvas.getContext('2d').putImageData(new ImageData(output, width, height), 0, 0);
    }
  } finally {
    crop._releaseNativeCanvas();
  }
  texture.__pmjsTilingCanvas = canvas;
  texture.__pmjsTilingCanvasSignature = signature;
  return { handle: canvas._ensureNativeCanvas().handle, resolution: resolution };
}

function nativeTilingSource(sprite, scaleX, scaleY) {
  if (scaleX === 0 || scaleY === 0 ||
      !['a', 'b', 'c', 'd', 'tx', 'ty'].every(function(key) { return Number.isFinite(sprite.tileTransform.localTransform[key]); })) {
    // Singular or nonfinite tile transforms collapse both texture coordinates to zero.
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  var matrix = sprite.tileTransform.localTransform;
  var PictureTilingSprite = PIXI.extras && PIXI.extras.PictureTilingSprite;
  // Picture tiling always includes anchor UVs; ordinary tiling opts in.
  var respectAnchor = sprite.uvRespectAnchor ||
    typeof PictureTilingSprite === 'function' && sprite instanceof PictureTilingSprite;
  var anchorX = respectAnchor ? -sprite.anchor.x * sprite.width : 0;
  var anchorY = respectAnchor ? -sprite.anchor.y * sprite.height : 0;
  return { x: (-matrix.tx + anchorX) / scaleX,
    y: (-matrix.ty + anchorY) / scaleY,
    width: sprite.width / scaleX, height: sprite.height / scaleY };
}

function nativeSimpleTilingTexture(texture, renderer) {
  var base = texture.baseTexture, frame = texture._frame || texture.frame;
  if (!base || !frame) return false;
  var resolution = Number(base.resolution) || 1;
  function powerOfTwo(value) {
    return value > 0 && Number.isInteger(value) && (value & (value - 1)) === 0;
  }
  var simple = frame.width === base.width && frame.height === base.height &&
    powerOfTwo(base.width * resolution) && powerOfTwo(base.height * resolution);
  if (simple && renderer && PIXI.WRAP_MODES) {
    if (!base._glTextures || !base._glTextures[renderer.CONTEXT_UID]) {
      if (base.wrapMode === PIXI.WRAP_MODES.CLAMP) base.wrapMode = PIXI.WRAP_MODES.REPEAT;
    } else {
      simple = base.wrapMode !== PIXI.WRAP_MODES.CLAMP;
    }
  }
  return simple;
}

function tileAnimationOffset(layer) {
  var node = layer;
  while (node && typeof node.animationFrame !== 'number') node = node.parent;
  var frame = node ? node.animationFrame : 0;
  var tileWidth = node && node._tileWidth ? node._tileWidth : 48;
  var tileHeight = node && node._tileHeight ? node._tileHeight : 48;
  var horizontalFrame = frame % 4;
  if (horizontalFrame === 3) horizontalFrame = 1;
  return [horizontalFrame * tileWidth, (frame % 3) * tileHeight];
}

function nativeTilePointsUnchanged(layer, points) {
  var revision = PMJS.pixi4.tilePointRevision ? PMJS.pixi4.tilePointRevision(layer, points) : -1;
  if (revision >= 0 && layer._pmjsNativeTrackedPoints === points &&
      layer._pmjsNativePointRevision === revision) return true;
  var snapshot = layer._pmjsNativePointSnapshot;
  if (!snapshot || snapshot.length !== points.length) return false;
  for (var index = 0; index < points.length; index++) {
    if (snapshot[index] !== points[index]) return false;
  }
  layer._pmjsNativeTrackedPoints = revision >= 0 ? points : null;
  layer._pmjsNativePointRevision = revision;
  return true;
}

function ensureNativeRectTileLayer(layer) {
  var window = PMJS.pixi4.tileWindow && PMJS.pixi4.tileWindow(layer);
  if (window) return window.handle;
  var points = layer.pointsBuf;
  var textures = layer.textures;
  if (!points || !points.length || !textures || !textures.length) {
    if (layer._pmjsNativeLayer) pmjsReleaseNativeGeometry(layer, 'tile');
    layer._pmjsNativeTextureSignature = '';
    layer._pmjsNativePointSnapshot = null;
    return 0;
  }
  var generation = layer._pmjsNativeGeneration || 0;
  var handles = [];
  for (var textureIndex = 0; textureIndex < textures.length; textureIndex++) {
    var texture = textures[textureIndex];
    var textureSource = texture && texture.baseTexture && texture.baseTexture.source;
    var textureImage = nativeTextureSource(textureSource);
    var textureHandle = textureImage && textureImage.handle;
    if (!textureHandle) {
      if (texture && texture.width > 1 && texture.height > 1) return 0;
      textureHandle = nativeBlankTile();
      if (!textureHandle) return 0;
    }
    handles.push(textureHandle);
  }
  var composite = layer.parent;
  var overflowAtlas = !!(handles.length === 16 && composite && composite.texPerChild === 16 &&
    composite.children.length > 1 && composite.children[0] === layer);
  var textureSignature = handles.join(':') + '/' + overflowAtlas;

  var usePersistentCache = PMJS.optimizations.isEnabled('tilemap.persistent-layer-cache');
  var pointsUnchanged = usePersistentCache && layer._pmjsNativeLayer &&
    nativeTilePointsUnchanged(layer, points);
  if (!usePersistentCache || !layer._pmjsNativeLayer ||
      layer._pmjsNativeCompiledGeneration !== generation ||
      layer._pmjsNativeTextureSignature !== textureSignature ||
      !pointsUnchanged) {
    if (usePersistentCache && layer._pmjsNativeLayer &&
        layer._pmjsNativeTextureSignature === textureSignature &&
        pointsUnchanged) {

      layer._pmjsNativeCompiledGeneration = generation;
    } else {
      var transferredPoints = points;
      if (PMJS.optimizations.isEnabled('tilemap.bulk-layer-transfer')) {
        var staging = layer._pmjsNativePointStaging;
        if (!staging || staging.length !== points.length) {
          staging = layer._pmjsNativePointStaging = new Float32Array(points.length);
        }
        for (var pointIndex = 0; pointIndex < points.length; pointIndex++) {
          staging[pointIndex] = points[pointIndex];
        }
        transferredPoints = staging;
      }
      if (overflowAtlas) {
        // The legacy shader sends sampler indices above three to its last atlas.
        for (var index = 8; index < points.length; index += 9) {
          var packedIndex = points[index];
          if (!Number.isInteger(packedIndex) || packedIndex < 16 || packedIndex > 0x7fffffff) continue;
          if (transferredPoints === points) transferredPoints = points.slice();
          transferredPoints[index] = 12 + (packedIndex & 3);
        }
      }
      var nativeLayer = NativeHost.render.createTileLayer(transferredPoints, handles);
      pmjsAdoptNativeGeometry(layer, 'tile', nativeLayer);
      layer._pmjsNativePointSnapshot = usePersistentCache ? points.slice() : null;
      layer._pmjsNativeTrackedPoints = points;
      layer._pmjsNativePointRevision = PMJS.pixi4.tilePointRevision ? PMJS.pixi4.tilePointRevision(layer, points) : -1;
      layer._pmjsNativeCompiledGeneration = generation;
      layer._pmjsNativeTextureSignature = textureSignature;
    }
  }
  return layer._pmjsNativeLayer;
}

function nativeIsRectTileLayer(node) {
  if (!node) return false;
  if (PIXI.tilemap && PIXI.tilemap.RectTileLayer &&
      node instanceof PIXI.tilemap.RectTileLayer) return true;

  return Array.isArray(node.pointsBuf) && Array.isArray(node.textures);
}

var nativeSceneSchema = NativeHost.scene && NativeHost.scene.schema;
var nativeScenePacketVersion = NativeHost.scene && NativeHost.scene.packetVersion;
if (!nativeSceneSchema || nativeScenePacketVersion !== 30 || nativeSceneSchema.version !== 30 ||
    nativeSceneSchema.metadataStride !== 7 || nativeSceneSchema.valueStride !== 41 ||
    !nativeSceneSchema.transactionalSubmit || !nativeSceneSchema.preparedWorldState) {
  throw new Error('incompatible native scene add-on: expected protocol 30 with strides 7/41, ' +
    'transactional submission and prepared world state; install the matching native add-on');
}
['clampedTilingSampling', 'atlasTilingSampling', 'floatSpriteUv',
  'repeatSpriteSampling', 'filterCompositeBlend', 'isolatedClearRect'].forEach(function(capability) {
  if (nativeSceneSchema[capability] !== true) {
    throw new Error('incompatible native scene add-on: missing ' + capability +
      '; install the matching native add-on');
  }
});
var nativeSceneFlags = nativeSceneSchema.nodeFlags;
var nativeSceneMetadataStride = nativeSceneSchema.metadataStride;
var nativeSceneValueStride = nativeSceneSchema.valueStride;
var nativeSceneCapacity = 512;
var nativeSceneMetadata = new Uint32Array(
  nativeSceneCapacity * nativeSceneMetadataStride);
var nativeSceneValues = new Float32Array(
  nativeSceneCapacity * nativeSceneValueStride);
var nativeSceneCount = 0;
var nativeSceneBulkClear = false;
var nativeSceneFilterDepth = 0;
function nativeRenderHitCount() {
  return PMJS.compat.count('render.');
}
var nativeSceneNoFilters = Object.freeze([]);
var nativeSceneNoFilterPlan = Object.freeze({ blur: 0,
  groups: nativeSceneNoFilters, unsupported: false });
var nativeSceneColorIdentity = Object.freeze([
  1, 0, 0, 0, 0,
  0, 1, 0, 0, 0,
  0, 0, 1, 0, 0,
  0, 0, 0, 1, 0
]);

function growNativeScene() {
  nativeSceneCapacity *= 2;
  var metadata = new Uint32Array(nativeSceneCapacity * nativeSceneMetadataStride);
  metadata.set(nativeSceneMetadata);
  nativeSceneMetadata = metadata;
  var values = new Float32Array(nativeSceneCapacity * nativeSceneValueStride);
  values.set(nativeSceneValues);
  nativeSceneValues = values;
}

function resetNativeSceneRecords() {
  nativeSceneBulkClear = PMJS.optimizations.isEnabled('scene.record-bulk-clear');

  if (nativeSceneBulkClear && nativeSceneCount !== 0) {
    nativeSceneValues.fill(0, 0,
      nativeSceneCount * nativeSceneValueStride);
  }
  nativeSceneCount = 0;
}

function nativeSceneRecord(parentIndex, kind, resource, tint, blendMode,
    local, alpha, clip, blur, mask) {
  if (nativeSceneCount >= nativeSceneCapacity) growNativeScene();
  var index = nativeSceneCount++;
  var metadataOffset = index * nativeSceneMetadataStride;
  var valueOffset = index * nativeSceneValueStride;
  nativeSceneMetadata[metadataOffset] = kind;
  nativeSceneMetadata[metadataOffset + 1] = parentIndex;
  nativeSceneMetadata[metadataOffset + 2] = resource;
  nativeSceneMetadata[metadataOffset + 3] = tint;
  nativeSceneMetadata[metadataOffset + 4] = blendMode;
  nativeSceneMetadata[metadataOffset + 5] = (clip ? nativeSceneFlags.hasClipRectangle : 0) |
    (blur ? nativeSceneFlags.hasBlurFilter : 0) | (mask ? nativeSceneFlags.hasAlphaMask : 0);
  nativeSceneMetadata[metadataOffset + 6] = mask ? mask.handle : 0;
  nativeSceneValues[valueOffset] = local.a;
  nativeSceneValues[valueOffset + 1] = local.b;
  nativeSceneValues[valueOffset + 2] = local.c;
  nativeSceneValues[valueOffset + 3] = local.d;
  nativeSceneValues[valueOffset + 4] = local.tx;
  nativeSceneValues[valueOffset + 5] = local.ty;
  nativeSceneValues[valueOffset + 6] = alpha;
  if (!nativeSceneBulkClear) for (var offset = 7;
      offset < nativeSceneValueStride; offset++) {
    nativeSceneValues[valueOffset + offset] = 0;
  }
  if (clip) {
    nativeSceneValues[valueOffset + 17] = clip.left;
    nativeSceneValues[valueOffset + 18] = clip.top;
    nativeSceneValues[valueOffset + 19] = clip.right;
    nativeSceneValues[valueOffset + 20] = clip.bottom;
  }
  nativeSceneValues[valueOffset + 21] = blur || 0;
  if (mask) {
    nativeSceneValues.set(mask.transform, valueOffset + 22);
  }
  return index;
}

function nativeSceneFilterMarker(kind, filterKind, resource, parameters,
    parentIndex, clip) {
  var index = nativeSceneRecord(parentIndex, kind, resource || 0, 0xffffff,
    filterKind || 0, nativeIdentityTransform, 1, clip, 0, null);
  if (kind === 6 && parameters) {
    nativeSceneValues.set(parameters.slice(0, 10),
      index * nativeSceneValueStride + 7);
    nativeSceneValues.set(parameters.slice(10, 21),
      index * nativeSceneValueStride + 22);

    nativeSceneValues[index * nativeSceneValueStride + 33] =
      nativeSceneFilterResolution;
  }
}

function closeNativeSceneFilters(count, parentIndex, clip) {
  for (var index = count - 1; index >= 0; index--) {
    nativeSceneFilterMarker(7, 0, 0, null, parentIndex, clip);
  }
  nativeSceneFilterDepth -= count;
}

var nativeIdentityTransform = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
var nativeSceneRootTransform = nativeIdentityTransform;
var nativeSceneRootUsesWorldTransform = false;
var nativeSceneUsePixiWorldState = false;
var nativeSceneTransformsPrepared = false;
var nativeSceneFilterResolution = 1;
var nativeSceneRoundPixels = false;
var nativeScenePlainSpriteSegments = true;
var nativeSceneRenderer = null;

function nativeComposeTransform(parent, local) {
  return {
    a: parent.a * local.a + parent.c * local.b,
    b: parent.b * local.a + parent.d * local.b,
    c: parent.a * local.c + parent.c * local.d,
    d: parent.b * local.c + parent.d * local.d,
    tx: parent.a * local.tx + parent.c * local.ty + parent.tx,
    ty: parent.b * local.tx + parent.d * local.ty + parent.ty
  };
}

function nativeMaskWorldTransform(mask) {
  if (nativeSceneUsePixiWorldState && mask.worldTransform) {
    return nativeComposeTransform(nativeSceneRootTransform, mask.worldTransform);
  }
  var chain = [];
  var current = mask;
  while (current && current !== nativeTransformParent) {
    chain.push(current);
    current = current.parent;
  }
  var hasSceneRoot = current === nativeTransformParent;
  var world = nativeSceneRootTransform;
  for (var index = chain.length - 1; index >= 0; index--) {
    var transform = chain[index].transform;
    if (!transform) continue;
    if (hasSceneRoot && nativeSceneRootUsesWorldTransform &&
        index === chain.length - 1) {
      world = nativeComposeTransform(world,
        transform.worldTransform || nativeIdentityTransform);
      continue;
    }
    if (typeof transform.updateLocalTransform === 'function') {
      transform.updateLocalTransform();
    }
    world = nativeComposeTransform(world,
      transform.localTransform || nativeIdentityTransform);
  }
  return world;
}

function nativeMaskWorldAlpha(mask) {
  if (nativeSceneUsePixiWorldState && Number.isFinite(mask.worldAlpha)) return mask.worldAlpha;
  var alpha = 1;
  var current = mask;
  while (current && current !== nativeTransformParent) {
    alpha *= current.alpha === undefined ? 1 : current.alpha;
    current = current.parent;
  }
  return alpha;
}

function nativeSpriteMaskGeometry(mask) {
  if (!mask || !(mask instanceof PIXI.Sprite)) return null;
  var texture = mask.texture;
  var baseTexture = texture && texture.baseTexture;
  var baseSource = baseTexture && baseTexture.source;
  var source = nativeTextureSource(baseSource);
  var rawFrame = texture && (texture._frame || texture.frame);
  var sourceWidth = baseSource && (baseSource.width || baseTexture.width);
  var sourceHeight = baseSource && (baseSource.height || baseTexture.height);
  var anchor = mask.anchor || { x: 0, y: 0 };
  var original = texture && (texture.orig || rawFrame);
  var trim = texture && texture.trim;
  if (!source || !rawFrame || !sourceWidth || !sourceHeight || !original ||
      !Number.isFinite(Number(anchor.x)) || !Number.isFinite(Number(anchor.y))) {
    return null;
  }
  var localX = trim ? trim.x - anchor.x * original.width :
    -anchor.x * original.width;
  var localY = trim ? trim.y - anchor.y * original.height :
    -anchor.y * original.height;
  var localWidth = trim ? trim.width : original.width;
  var localHeight = trim ? trim.height : original.height;
  var resolution = Math.max(0.000001, Number(baseTexture.resolution) || 1);
  if (![localX, localY, localWidth, localHeight, resolution].every(Number.isFinite) ||
      localWidth <= 0 || localHeight <= 0) return null;
  return { texture: texture, baseTexture: baseTexture, baseSource: baseSource,
    source: source, rawFrame: rawFrame, original: original, trim: trim,
    resolution: resolution, sourceWidth: sourceWidth, sourceHeight: sourceHeight,
    localX: localX, localY: localY, localWidth: localWidth,
    localHeight: localHeight, frame: { x: rawFrame.x * resolution,
      y: rawFrame.y * resolution, width: rawFrame.width * resolution,
      height: rawFrame.height * resolution } };
}

function nativeSpriteRectangleMask(mask) {
  if (!PMJS.optimizations.isEnabled('scene.solid-sprite-mask-clip')) return null;
  var geometry = nativeSpriteMaskGeometry(mask);
  if (!geometry || geometry.trim || Number(geometry.texture.rotate) !== 0) return null;
  var frame = geometry.rawFrame;
  var original = geometry.original;
  var baseTexture = geometry.baseTexture;
  if (Number(frame.x) !== 0 || Number(frame.y) !== 0 ||
      Number(frame.width) !== Number(baseTexture.width) ||
      Number(frame.height) !== Number(baseTexture.height) ||
      Number(original.width) !== Number(frame.width) ||
      Number(original.height) !== Number(frame.height)) return null;
  var canvasOwner = PMJS.web && PMJS.web.canvas;
  var proof = canvasOwner && canvasOwner.unitMaskRect(geometry.baseSource);
  if (!proof ||
      Number(proof.x) !== 0 || Number(proof.y) !== 0 ||
      Number(proof.width) !== geometry.frame.width ||
      Number(proof.height) !== geometry.frame.height) return null;
  if (Math.abs(nativeMaskWorldAlpha(mask) - 1) > 0.000001) return null;
  var world = nativeMaskWorldTransform(mask);
  if (!world || ![world.a, world.b, world.c, world.d, world.tx, world.ty]
      .every(Number.isFinite) || Math.abs(world.a) < 0.000001 ||
      Math.abs(world.d) < 0.000001 || Math.abs(world.b) > 0.000001 ||
      Math.abs(world.c) > 0.000001) return null;
  var left = world.a * geometry.localX + world.tx;
  var right = world.a * (geometry.localX + geometry.localWidth) + world.tx;
  var top = world.d * geometry.localY + world.ty;
  var bottom = world.d * (geometry.localY + geometry.localHeight) + world.ty;
  if (![left, right, top, bottom].every(Number.isFinite) ||
      [left, right, top, bottom].some(function(value) {
        return Math.abs(value - Math.round(value)) > 0.000001;
      })) return null;
  return { left: Math.min(left, right), top: Math.min(top, bottom),
    right: Math.max(left, right), bottom: Math.max(top, bottom) };
}

function nativeRectangleMask(mask) {
  if (!mask) return null;
  if (!PIXI.Graphics || !(mask instanceof PIXI.Graphics) ||
      typeof mask.getBounds !== 'function') {
    return typeof nativeSpriteRectangleMask === 'function' ?
      nativeSpriteRectangleMask(mask) : null;
  }
  var graphics = mask.graphicsData;
  var item = graphics && graphics.length === 1 ? graphics[0] : null;
  if (!item || !item.fill || item.lineWidth > 0 || item.holes && item.holes.length ||
      !item.shape || !(item.shape instanceof PIXI.Rectangle)) return null;
  var world = nativeMaskWorldTransform(mask);
  if (world && (Math.abs(world.b) > 0.000001 || Math.abs(world.c) > 0.000001)) {
    return null;
  }
  var shape = item.shape;
  var left = world.a * shape.x + world.tx;
  var right = world.a * (shape.x + shape.width) + world.tx;
  var top = world.d * shape.y + world.ty;
  var bottom = world.d * (shape.y + shape.height) + world.ty;
  if (![left, right, top, bottom].every(Number.isFinite)) return null;
  return { left: Math.min(left, right), top: Math.min(top, bottom),
    right: Math.max(left, right), bottom: Math.max(top, bottom) };
}

function appendNativeGraphicsShape(context, shape) {
  if (!shape) return false;
  if (shape.type === 0 && shape.points) {
    if (shape.points.length >= 2) context.moveTo(shape.points[0], shape.points[1]);
    for (var point = 2; point < shape.points.length; point += 2) {
      context.lineTo(shape.points[point], shape.points[point + 1]);
    }
    if (shape.closed !== false) context.closePath();
    return true;
  }
  if (shape.type === 1) {
    context.rect(shape.x, shape.y, shape.width, shape.height);
    return true;
  }
  if (shape.type === 2) {
    context.arc(shape.x, shape.y, shape.radius, 0, Math.PI * 2);
    context.closePath();
    return true;
  }
  if (shape.type === 3) {
    var segments = 32;
    for (var step = 0; step <= segments; step++) {
      var angle = step / segments * Math.PI * 2;
      var px = shape.x + Math.cos(angle) * shape.width;
      var py = shape.y + Math.sin(angle) * shape.height;
      if (!step) context.moveTo(px, py); else context.lineTo(px, py);
    }
    context.closePath();
    return true;
  }
  if (shape.type === 4) {
    var radius = Math.max(0, Math.min(shape.radius,
      Math.min(shape.width, shape.height) / 2));
    context.moveTo(shape.x + radius, shape.y);
    context.lineTo(shape.x + shape.width - radius, shape.y);
    context.arc(shape.x + shape.width - radius, shape.y + radius,
      radius, -Math.PI / 2, 0);
    context.lineTo(shape.x + shape.width, shape.y + shape.height - radius);
    context.arc(shape.x + shape.width - radius, shape.y + shape.height - radius,
      radius, 0, Math.PI / 2);
    context.lineTo(shape.x + radius, shape.y + shape.height);
    context.arc(shape.x + radius, shape.y + shape.height - radius,
      radius, Math.PI / 2, Math.PI);
    context.lineTo(shape.x, shape.y + radius);
    context.arc(shape.x + radius, shape.y + radius, radius, Math.PI, Math.PI * 1.5);
    context.closePath();
    return true;
  }
  return false;
}

function ensureNativeGraphics(graphics, maskOnly) {
  graphics.__pmjsGraphicsUnsupported = false;
  var revision = Number(graphics.dirty) || 0;
  var canvasProperty = maskOnly ? '__pmjsGraphicsMaskCanvas' : '__pmjsGraphicsCanvas';
  var revisionProperty = maskOnly ? '__pmjsGraphicsMaskRevision' :
    '__pmjsGraphicsRevision';
  if (graphics[canvasProperty] && graphics[revisionProperty] === revision &&
      PMJS.optimizations.isEnabled('scene.graphics-cache')) {
    return graphics[canvasProperty];
  }
  var bounds = graphics.getLocalBounds();
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
  var padding = Math.max(2, Math.ceil(graphics.boundsPadding || 0));
  var canvas = graphics[canvasProperty] || new CanvasElement();
  canvas.width = Math.max(1, Math.ceil(bounds.width) + padding * 2);
  canvas.height = Math.max(1, Math.ceil(bounds.height) + padding * 2);
  var context = canvas.getContext('2d');
  context.resetTransform();
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.globalAlpha = 1;
  context.translate(-bounds.x + padding, -bounds.y + padding);
  var data = graphics.graphicsData || [];
  for (var index = 0; index < data.length; index++) {
    var item = data[index], shape = item.shape;
    if (!shape) continue;
    context.beginPath();
    if (!appendNativeGraphicsShape(context, shape)) {
      PMJS.compat.hit('render.graphics', 'shape=' + shape.type);
      graphics.__pmjsGraphicsUnsupported = true;
      return null;
    }
    var holes = item.holes || [];
    for (var holeIndex = 0; holeIndex < holes.length; holeIndex++) {
      var holeShape = holes[holeIndex] && (holes[holeIndex].shape || holes[holeIndex]);
      if (!appendNativeGraphicsShape(context, holeShape)) {
        PMJS.compat.hit('render.graphics-hole',
          'shape=' + (holeShape && holeShape.type));
        graphics.__pmjsGraphicsUnsupported = true;
        return null;
      }
    }
    if (item.fill) {
      context.fillStyle = maskOnly ? '#ffffff' :
        '#' + ('000000' + (item.fillColor >>> 0).toString(16)).slice(-6);
      context.globalAlpha = maskOnly ? 1 :
        (item.fillAlpha === undefined ? 1 : item.fillAlpha);
      context.fill(holes.length ? 'evenodd' : 'nonzero');
    }
    if (item.lineWidth > 0) {
      context.strokeStyle = maskOnly ? '#ffffff' :
        '#' + ('000000' + (item.lineColor >>> 0).toString(16)).slice(-6);
      context.globalAlpha = maskOnly ? 1 :
        (item.lineAlpha === undefined ? 1 : item.lineAlpha);
      context.lineWidth = item.lineWidth;
      context.stroke();
    }
  }
  graphics[canvasProperty] = canvas;
  graphics[revisionProperty] = revision;
  canvas.__pmjsGraphicsOffsetX = bounds.x - padding;
  canvas.__pmjsGraphicsOffsetY = bounds.y - padding;
  return canvas;
}

function nativeAlphaMask(mask) {
  if (!mask || !mask.transform) return null;
  var world = nativeMaskWorldTransform(mask);
  var determinant = world.a * world.d - world.b * world.c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 0.000001) return null;
  var inverse = [world.d / determinant, -world.b / determinant,
    -world.c / determinant, world.a / determinant, 0, 0];
  inverse[4] = -(inverse[0] * world.tx + inverse[2] * world.ty);
  inverse[5] = -(inverse[1] * world.tx + inverse[3] * world.ty);
  var source = null, frame = null;
  var localX = 0, localY = 0, localWidth = 0, localHeight = 0;
  if (PIXI.Graphics && mask instanceof PIXI.Graphics) {
    var canvas = ensureNativeGraphics(mask, true);
    if (canvas) {
      source = canvas._ensureNativeCanvas();
      localX = canvas.__pmjsGraphicsOffsetX;
      localY = canvas.__pmjsGraphicsOffsetY;
      localWidth = canvas.width;
      localHeight = canvas.height;
      frame = { x: 0, y: 0, width: canvas.width, height: canvas.height };
    }
  } else if (mask instanceof PIXI.Sprite) {
    var geometry = nativeSpriteMaskGeometry(mask);
    if (!geometry) return null;
    source = geometry.source;
    frame = geometry.frame;
    localX = geometry.localX;
    localY = geometry.localY;
    localWidth = geometry.localWidth;
    localHeight = geometry.localHeight;
  }
  if (!source || localWidth <= 0 || localHeight <= 0) return null;
  return { handle: source.handle, transform: [
    inverse[0], inverse[1], inverse[2], inverse[3],
    inverse[4] - localX, inverse[5] - localY
  ], frame: [frame.x, frame.y, frame.width, frame.height],
    alpha: mask instanceof PIXI.Sprite ? Math.max(0, Math.min(1,
      Number(nativeMaskWorldAlpha(mask)) || 0)) : 1,
    usesRed: mask instanceof PIXI.Sprite,
    rotation: mask instanceof PIXI.Sprite ? (Number(mask.texture.rotate) || 0) : 0,
    size: [localWidth, localHeight] };
}

function ensureNativeGpuMesh(mesh) {
  var texture = mesh.texture;
  var baseTexture = texture && texture.baseTexture;
  var source = baseTexture && baseTexture.source;
  var nativeSource = nativeTextureSource(source);
  var vertices = mesh.vertices, uvs = mesh.uvs, indices = mesh.indices;
  if (!nativeSource || !vertices || !uvs || !indices) return 0;
  var drawMode = mesh.drawMode === PIXI.mesh.Mesh.DRAW_MODES.TRIANGLES ? 1 : 0;
  var uvTransform = mesh.uploadUvTransform && mesh._uvTransform &&
    mesh._uvTransform.mapCoord;
  var retained = PMJS.optimizations.isEnabled('scene.retained-mesh-geometry') &&
    nativeRetainedMeshes.get(mesh);
  var signature = retained && [nativeSource.handle, drawMode, texture._updateID,
    uvTransform && [uvTransform.a, uvTransform.b, uvTransform.c,
      uvTransform.d, uvTransform.tx, uvTransform.ty].join(',')].join(':');
  if (retained && retained.handle && retained.handle === mesh.__pmjsNativeMesh &&
      retained.signature === signature) {
    nativeMaterializationStats.meshHits++;
    return retained.handle;
  }
  if (typeof nativeMaterializationStats !== 'undefined') {
    nativeMaterializationStats.meshMisses++;
  }
  var nativeUvs = Array.prototype.slice.call(uvs);
  if (uvTransform) {
    for (var uvIndex = 0; uvIndex < nativeUvs.length; uvIndex += 2) {
      var uvX = nativeUvs[uvIndex], uvY = nativeUvs[uvIndex + 1];
      nativeUvs[uvIndex] = uvTransform.a * uvX + uvTransform.c * uvY + uvTransform.tx;
      nativeUvs[uvIndex + 1] =
        uvTransform.b * uvX + uvTransform.d * uvY + uvTransform.ty;
    }
  }
  var geometry = { image: nativeSource.handle, positions: Array.prototype.slice.call(vertices),
    uvs: nativeUvs, indices: Array.prototype.slice.call(indices), drawMode: drawMode };
  var material = nativeMeshMaterials.get(mesh);
  var nativeMesh;
  if (!material) {
    nativeMesh = NativeHost.render.createMesh(geometry.image, geometry.positions,
      geometry.uvs, geometry.indices, geometry.drawMode);
  } else if (material.owner === 'mpp-triangle-bitmap') {
    nativeMesh = NativeHost.plugins.mpp.createBitmapMesh(geometry.image, geometry.positions,
      geometry.uvs, geometry.indices, geometry.drawMode, material.descriptor);
  } else if (material.owner === 'mv-bitmap') {
    nativeMesh = NativeHost.mv.createBitmapMesh(geometry.image, geometry.positions,
      geometry.uvs, geometry.indices, geometry.drawMode, {
        texelBounds: material.descriptor.texelBounds,
        alphaMode: mesh.texture.baseTexture.__pmjsPremultiplied ? 'premultiplied' : 'straight'
      });
  } else {
    throw new TypeError('Unknown retained mesh material');
  }
  pmjsAdoptNativeGeometry(mesh, 'mesh', nativeMesh);
  if (retained) {
    retained.handle = mesh.__pmjsNativeMesh;
    retained.signature = signature;
  }
  return mesh.__pmjsNativeMesh;
}

function nativeFilterMatches(filter, ctor, name) {
  return !!filter && typeof ctor === 'function' && filter.constructor === ctor;
}

function nativeColorMatrixIsIdentity(values) {
  if (!values || values.length !== nativeSceneColorIdentity.length) return false;
  for (var index = 0; index < nativeSceneColorIdentity.length; index++) {
    if (!Number.isFinite(values[index]) ||
        values[index] !== nativeSceneColorIdentity[index]) {
      return false;
    }
  }
  return true;
}
