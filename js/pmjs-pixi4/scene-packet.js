if (!nativeSceneFlags) {
  throw new Error('incompatible native scene add-on: missing node flags; install the matching native add-on');
}

var nativeSceneEmission = null;
var nativeSceneEncodingDepth = 0;
var nativeSceneScreen = false;
var nativeStockSpriteVertices = PIXI.Sprite.prototype.calculateVertices;

function writeNativeSceneRectTileLayer(node, parentIndex) {
  writeNativeSceneTilePart(node, parentIndex);
  var window = PMJS.pixi4.tileWindow && PMJS.pixi4.tileWindow(node);
  if (window && window.animatedLayer) writeNativeSceneTilePart(window.animatedLayer, parentIndex);
}

function writeNativeSceneTilePart(node, parentIndex, preparedLayer) {
  var layerHandle = ensureNativeRectTileLayer(node);
  if (!layerHandle) {
    var window = PMJS.pixi4.tileWindow && PMJS.pixi4.tileWindow(node);
    if (window && window.empty) return;
    if (node.pointsBuf && node.pointsBuf.length === 0) return;
    PMJS.compat.hit('render.tilemap',
      (node.constructor && node.constructor.name || 'node') + ':layer-unrealized');
    return;
  }
  var layerParent = node.parent || node;
  var layerIndex = nativeSceneRecord(parentIndex, 4, layerHandle,
    layerParent.tint === undefined ? 0xffffff : layerParent.tint,
    layerParent.blendMode || 0, nativeIdentityTransform, 1, null, 0, null);
  if (preparedLayer) nativePreparedWorldRecord(preparedLayer, layerIndex);
  var layerValues = layerIndex * nativeSceneValueStride;
  if (PIXI.tilemap.TileRenderer.SCALE_MODE === PIXI.SCALE_MODES.NEAREST)
    nativeSceneMetadata[layerIndex * nativeSceneMetadataStride + 5] |= nativeSceneFlags.nearestSampling;
  var animation = tileAnimationOffset(layerParent);
  nativeSceneValues[layerValues + 15] = animation[0];
  nativeSceneValues[layerValues + 16] = animation[1];
}

function writeNativePreparedTileWindow(node, parentIndex) {
  var composite = PIXI.tilemap?.CompositeRectTileLayer;
  if (!composite || Object.getPrototypeOf(node) !== composite.prototype ||
      !nativeSceneUsePixiWorldState || !nativeSceneTransformsPrepared ||
      !nativeSceneScreen || nativeSceneFilterDepth || nativeSceneRootTransform !== nativeIdentityTransform ||
      node.children.length !== 1 || node._cacheAsBitmap || node._mask || node.mask ||
      node._filters || node.shader || node.blendMode || node._pmjsType ||
      node.pluginName && node.pluginName !== 'tilemap' ||
      PMJS.pixi4.sceneEncoding.encode !== nativeStockSceneEncode ||
      PMJS.pixi4.scenePreparation.prepare !== nativePlainSpritePreparation ||
      PMJS.pixi4.scenePreparation.forNode(node)) return false;
  var rect = node.children[0], window = rect && PMJS.pixi4.tileWindow?.(rect);
  if (!window || window.layer !== node || rect.parent !== node) return false;

  // A rect inherits its composite's prepared transform and alpha. Emit those
  // values on the tile record while retaining the compositing parent's clip.
  pmjsPixiRenderPreflight.check(node);
  pmjsPixiRenderPreflight.check(rect);
  writeNativeSceneTilePart(rect, parentIndex, node);
  if (window.animatedLayer) writeNativeSceneTilePart(window.animatedLayer, parentIndex, node);
  return true;
}

function nativeSceneTraversesChild(kind, node, child) {
  return kind !== 3 || child !== node._graphics;
}

function nativeUsesPictureRenderer(node) {
  return node && (node.pluginName === 'picture' ||
    node.pluginName === 'sprite' && node._isPicture);
}

function nativeSceneBlendMode(node) {
  var mode = Number(node && node.blendMode) || 0;
  if (mode >= 0 && mode <= 3) return mode;

  if (nativeUsesPictureRenderer(node) && (mode === 4 || mode === 9)) return 0;
  if (mode >= 4 && mode <= 17) return 0;
  if (mode === 18) return 1;
  if (mode === 19) return 3;
  return -1;
}

function nativeScenePictureBlend(node) {
  var mode = Number(node && node.blendMode) || 0;
  if (!nativeUsesPictureRenderer(node)) return -1;
  if (mode === 4) return 0;
  if (mode === 9) return 1;
  return -1;
}

function nativeIntersectClip(left, right) {
  if (!left) return right;
  if (!right) return left;
  var clipLeft = Math.max(left.left, right.left);
  var clipTop = Math.max(left.top, right.top);
  var clipRight = Math.min(left.right, right.right);
  var clipBottom = Math.min(left.bottom, right.bottom);
  if (clipRight < clipLeft) clipRight = clipLeft;
  if (clipBottom < clipTop) clipBottom = clipTop;
  return { left: clipLeft, top: clipTop, right: clipRight, bottom: clipBottom };
}

function nativeMultiplyTint(left, right) {
  left = left === undefined ? 0xffffff : left;
  right = right === undefined ? 0xffffff : right;
  return Math.round(((left >> 16) & 255) * ((right >> 16) & 255) / 255) << 16 |
    Math.round(((left >> 8) & 255) * ((right >> 8) & 255) / 255) << 8 |
    Math.round((left & 255) * (right & 255) / 255);
}

function nativeSceneNodeRejected(node, particleContext, useWorldAlpha = nativeSceneUsePixiWorldState) {
  if (!node) return true;

  if (particleContext) return false;
  return (!node.visible || !node.renderable) ||
    (useWorldAlpha && node.worldAlpha !== undefined ? node.worldAlpha : node.alpha) <= 0 ||
    typeof node._openness === 'number' && node._openness <= 0;
}

// writeNativeSceneNode emits nothing for these children: rejected nodes (hidden, transparent or
// closed) other than rect tile layers, which bypass rejection. Containers can hold hundreds of hidden
// children (pooled sprites), so the child loops skip them without starting a node.
function nativeSceneSkipsChild(child) {
  return nativeSceneNodeRejected(child, null) && !nativeIsRectTileLayer(child);
}

function nativeParticleFrameContext(container) {
  var batchSize = Math.max(1, Number(container._batchSize) || 16384);
  var properties = container.__pmjsParticleProperties;
  if (!properties) {
    properties = container.__pmjsParticleProperties =
      (container._properties || [false, true, false, false, false]).slice(0, 5);
  }
  var revisions = container.__pmjsParticleBufferRevisions;
  if (!revisions) {
    revisions = [];
    container.__pmjsParticleBufferRevisions = revisions;
  }
  // Drop only removed tail snapshots whose static batches were invalidated.
  // Direct children-array edits without Pixi invalidation keep their old cache
  // semantics; ordinary removeChild/removeChildren invalidate the tail.
  var values = container.__pmjsParticleValues;
  if (values && values.length > container.children.length) {
    var tailBatch = Math.floor(container.children.length / batchSize);
    var tailDirty = !container._bufferUpdateIDs &&
      tailBatch >= container._bufferToUpdate;
    if (container._bufferUpdateIDs) {
      for (var tailIndex = 0; tailIndex <= tailBatch; tailIndex++) {
        if ((revisions[tailIndex] || 0) < (container._bufferUpdateIDs[tailIndex] || 0)) {
          tailDirty = true;
          break;
        }
      }
    }
    if (tailDirty) values.length = container.children.length;
  }
  var dirty = [];
  var dirtyFollowing = false;
  var batchCount = Math.ceil(Math.min(container.children.length,
    Math.max(0, Number(container._maxSize) || 0)) / batchSize);
  var legacy = !container._bufferUpdateIDs;
  for (var index = 0; index < batchCount; index++) {
    var requested = legacy ? 0 : container._bufferUpdateIDs[index] || 0;
    dirtyFollowing = legacy ? index >= container._bufferToUpdate :
      dirtyFollowing || (revisions[index] || 0) < requested;
    dirty[index] = dirtyFollowing;
    if (dirtyFollowing) revisions[index] = container._updateID || requested;
  }
  if (legacy && batchCount) container._bufferToUpdate = batchCount;
  var first = container.children[0];
  var firstTexture = first && (first.texture || first._texture);
  return { container: container, properties: properties, dirty: dirty,
    batchSize: batchSize, baseTexture: firstTexture && firstTexture.baseTexture };
}

function nativeParticleValues(context, node, childIndex) {
  var cache = context.container.__pmjsParticleValues;
  if (!cache) {
    cache = [];
    context.container.__pmjsParticleValues = cache;
  }
  var value = cache[childIndex];
  if (!value || value.node !== node) {
    value = { node: node };
    cache[childIndex] = value;
  }
  var refreshStatic = !value.initialized ||
    context.dirty[Math.floor(childIndex / context.batchSize)];
  var dynamic = context.properties;
  if (refreshStatic || dynamic[0]) {
    value.scaleX = node.scale ? node.scale.x : 1;
    value.scaleY = node.scale ? node.scale.y : 1;
    value.anchorX = node.anchor ? node.anchor.x : 0;
    value.anchorY = node.anchor ? node.anchor.y : 0;
  }
  if (refreshStatic || dynamic[1]) {
    value.x = node.position ? node.position.x : 0;
    value.y = node.position ? node.position.y : 0;
  }
  if (refreshStatic || dynamic[2]) value.rotation = Number(node.rotation) || 0;
  if (refreshStatic || dynamic[3]) value.texture = node.texture || node._texture;
  if (refreshStatic || dynamic[4]) {
    value.tint = node.tint === undefined ? 0xffffff : node.tint;
    value.alpha = Number(node.alpha);
    if (!Number.isFinite(value.alpha)) value.alpha = 1;
  }
  value.initialized = true;
  return value;
}

function nativeSpriteVertices(node, nodeIndex, presentation, spriteMode) {
  if (!nativeSceneUsePixiWorldState || typeof node.calculateVertices !== 'function') return;
  if (node.children && node.children.length && !spriteMode) return;
  var vertices;
  if (spriteMode === 'retained') {
    vertices = node.vertexData;
  } else if (presentation) {
    var world = node.worldTransform;
    var offset = nodeIndex * nativeSceneValueStride;
    var left = nativeSceneValues[offset + 7], top = nativeSceneValues[offset + 8];
    var right = left + nativeSceneEmission.destWidth, bottom = top + nativeSceneEmission.destHeight;
    vertices = new Float32Array([
      world.a * left + world.c * top + world.tx, world.b * left + world.d * top + world.ty,
      world.a * right + world.c * top + world.tx, world.b * right + world.d * top + world.ty,
      world.a * right + world.c * bottom + world.tx, world.b * right + world.d * bottom + world.ty,
      world.a * left + world.c * bottom + world.tx, world.b * left + world.d * bottom + world.ty]);
  } else {
    node.calculateVertices();
    // A hook that attached children needs the same transform as any other parent.
    if (node.children && node.children.length) return;
    vertices = node.vertexData;
  }
  if (!vertices || vertices.length !== 8) return;
  var offset = nodeIndex * nativeSceneValueStride;
  var drawable = true;
  for (var corner = 0; corner < 4; corner++) {
    var x = vertices[corner * 2], y = vertices[corner * 2 + 1];
    var destination = offset + (corner < 3 ? corner * 2 : 15);
    // Target projection is separate from observable guest world state.
    if (nativeSceneRootTransform !== nativeIdentityTransform) {
      var root = nativeSceneRootTransform;
      nativeSceneValues[destination] = root.a * x + root.c * y + root.tx;
      nativeSceneValues[destination + 1] = root.b * x + root.d * y + root.ty;
    } else {
      nativeSceneValues[destination] = x;
      nativeSceneValues[destination + 1] = y;
    }
    drawable = drawable && Number.isFinite(nativeSceneValues[destination]) &&
      Number.isFinite(nativeSceneValues[destination + 1]);
  }
  if (!drawable) {
    // Nonfinite leaf quads draw no pixels; keep packet values finite without
    // repairing observable guest transforms or disturbing effect scopes.
    for (var corner = 0; corner < 4; corner++) {
      var destination = offset + (corner < 3 ? corner * 2 : 15);
      nativeSceneValues[destination] = 0;
      nativeSceneValues[destination + 1] = 0;
    }
  }
  nativeSceneMetadata[nodeIndex * nativeSceneMetadataStride + 5] |= nativeSceneFlags.spriteWorldVertices;
}

function nativePackSpriteColor(node, nodeIndex, tint) {
  if (!nativeSceneUsePixiWorldState) return;
  var alpha = Math.min(1, node.worldAlpha);
  // Pixi packs NaN alpha as zero while preserving unpremultiplied tint RGB.
  var red = alpha < 1 ? Math.floor(((tint >>> 16) & 255) * alpha + 0.5) : ((tint >>> 16) & 255);
  var green = alpha < 1 ? Math.floor(((tint >>> 8) & 255) * alpha + 0.5) : ((tint >>> 8) & 255);
  var blue = alpha < 1 ? Math.floor((tint & 255) * alpha + 0.5) : (tint & 255);
  var offset = nodeIndex * nativeSceneMetadataStride;
  nativeSceneMetadata[offset + 3] = ((alpha * 255) << 24) | (red << 16) | (green << 8) | blue;
  nativeSceneMetadata[offset + 5] |= nativeSceneFlags.packedSpriteColor;
}

function nativePreparedWorldRecord(node, nodeIndex, forcedAlpha) {
  if (!nativeSceneUsePixiWorldState ||
      !node.worldTransform) return;
  var world = node.worldTransform;
  if (nativeSceneRootTransform !== nativeIdentityTransform) world = nativeComposeTransform(nativeSceneRootTransform, world);
  var offset = nodeIndex * nativeSceneValueStride;
  nativeSceneValues[offset] = world.a; nativeSceneValues[offset + 1] = world.b;
  nativeSceneValues[offset + 2] = world.c; nativeSceneValues[offset + 3] = world.d;
  nativeSceneValues[offset + 4] = world.tx; nativeSceneValues[offset + 5] = world.ty;
  for (var component = 0; component < 6; component++) {
    if (!Number.isFinite(nativeSceneValues[offset + component])) {
      // Keep the record and descendant scopes without submitting invalid geometry.
      for (var coordinate = 0; coordinate < 6; coordinate++) nativeSceneValues[offset + coordinate] = 0;
      break;
    }
  }
  var alpha = forcedAlpha === undefined ? node.worldAlpha : forcedAlpha;
  nativeSceneValues[offset + 6] = Number.isFinite(Math.fround(alpha)) ? alpha : 1;
  nativeSceneMetadata[nodeIndex * nativeSceneMetadataStride + 5] |= nativeSceneFlags.preparedWorldState;
}

var nativeSceneEmptySpriteBinding = {};
var nativeFreeSpriteBindings = [];

function nativePlainSpriteBinding(node, free) {
  // A custom vertex hook can change later siblings before their render turn.
  if ((nativeSceneUsePixiWorldState && node.calculateVertices !== nativeStockSpriteVertices) ||
      PMJS.pixi4.scenePreparation.prepare !== nativePlainSpritePreparation ||
      nativeSceneNodeRejected(node, null) || node.children && node.children.length ||
      node._cacheAsBitmap || PMJS.pixi4.bitmapPresentation && PMJS.pixi4.bitmapPresentation.has(node) ||
      node.shader || node.mask ||
      nativeNodeRenderType(node) !== 'sprite' || nativeScenePictureBlend(node) >= 0 ||
      PMJS.pixi4.scenePreparation.forNode(node)) {
    return null;
  }
  var producer = pmjsPixiRenderPreflight.producer(node);
  if (producer.filterAccess !== 'backing' || producer.spriteRenderer ||
      pmjsPixiRenderPreflight.unsupportedMethod(node, producer)) return null;
  var filters = node._filters;
  // Leave every advanced dispatch to its render turn, including empty arrays.
  if (filters) return null;
  var blendMode = nativeSceneBlendMode(node);
  if (blendMode < 0) return null;
  var texture = node.texture;
  var base = texture && texture.baseTexture;
  var source = base && base.source;
  var nativeImage = nativeTextureSource(source);
  var frame = texture && (texture._frame || texture.frame);
  var rotation = ((Number(texture && texture.rotate) || 0) % 16 + 16) % 16;
  var cpuTinted = node._tintTexture && texture &&
    texture.baseTexture === node._tintTexture;
  var tone = node._colorTone;
  var blend = node._blendColor;
  if (!nativeImage || !frame ||
      rotation % 2 || cpuTinted ||
      tone && (tone[0] || tone[1] || tone[2] || tone[3]) ||
      blend && blend[3] > 0 && blendMode !== 0) return null;
  if (frame.width <= 0 || frame.height <= 0) {
    return nativeSceneTransformsPrepared ? nativeSceneEmptySpriteBinding : null;
  }
  var anchor = node.anchor || { x: 0, y: 0 };
  var original = texture.orig || frame;
  var trim = texture.trim;
  var binding = free && free.length ? free.pop() : {};
  binding.node = node;
  binding.texture = texture;
  binding.base = base;
  binding.nativeImage = nativeImage;
  binding.frame = frame;
  binding.rotation = rotation;
  binding.blendMode = blendMode;
  binding.localX = trim ? trim.x - anchor.x * original.width : -anchor.x * original.width;
  binding.localY = trim ? trim.y - anchor.y * original.height : -anchor.y * original.height;
  binding.width = trim ? trim.width : original.width;
  binding.height = trim ? trim.height : original.height;
  return binding;
}

function writeNativeSpriteRun(segment, parentIndex) {
  // Uniform layers also use the segment writer, but always need their template record.
  var screen = nativeSceneScreen && !nativeSceneFilterDepth &&
    nativeSceneFilterResolution === 1 && nativeSceneRenderer?.screen;
  writeNativePlainSpriteSegment(segment, parentIndex, screen);
  // Nested renders can borrow only records whose entire segment has finished.
  for (var i = 0; i < segment.length && nativeFreeSpriteBindings.length < nativeSceneCapacity; i++) {
    var binding = segment[i];
    binding.node = binding.texture = binding.base = binding.nativeImage = binding.frame = null;
    binding.width = binding.height = 0;
    nativeFreeSpriteBindings.push(binding);
  }
}

// Test the actual Pixi quad, including trim, rotation and negative scales.
// Keep a pixel of margin for snapping at the edge of the viewport.
function nativeQuadOutsideBounds(v, right, bottom) {
  if (!v || v.length !== 8) return false;
  return v[0] < -1 && v[2] < -1 && v[4] < -1 && v[6] < -1 ||
    v[0] > right && v[2] > right && v[4] > right && v[6] > right ||
    v[1] < -1 && v[3] < -1 && v[5] < -1 && v[7] < -1 ||
    v[1] > bottom && v[3] > bottom && v[5] > bottom && v[7] > bottom;
}

function writeNativePlainSpriteSegment(bindings, parentIndex, screen) {
  var boundBases = new Set();
  for (var bindingIndex = 0; bindingIndex < bindings.length; bindingIndex++) {
    var binding = bindings[bindingIndex];
    if (nativeSceneRenderer && !boundBases.has(binding.base)) {
      nativeSceneRenderer.bindTexture(binding.base);
      boundBases.add(binding.base);
    }
    var node = binding.node;
    // Preserve texture binding and vertex state even when no pixels reach
    // the screen. Filters and render textures can sample beyond its bounds.
    var prepared = screen && screen.width > 0 && screen.height > 0 &&
      nativeStockSpriteVertices && node.calculateVertices === nativeStockSpriteVertices &&
      !node.children?.length;
    if (prepared) {
      node.calculateVertices();
      if (nativeQuadOutsideBounds(node.vertexData, screen.width + 1, screen.height + 1)) continue;
    }
    var frame = binding.frame;
    var tint = node.tint;
    if (tint === undefined) tint = 0xffffff;
    var vertices = prepared && node.vertexData;
    var nodeIndex;
    if (nativeSceneBulkClear && nativeSceneUsePixiWorldState &&
        nativeSceneRootTransform === nativeIdentityTransform && vertices instanceof Float32Array && vertices.length === 8) {
      nodeIndex = writeNativeScreenQuad(parentIndex, binding, node, tint, vertices);
    } else {
      var transform = node.transform;
      if (!nativeSceneTransformsPrepared && transform && typeof transform.updateLocalTransform === 'function') {
        transform.updateLocalTransform();
      }
      var local = transform && transform.localTransform || nativeIdentityTransform;
      nodeIndex = nativeSceneRecord(parentIndex, 1, binding.nativeImage.handle,
        tint, binding.blendMode, local, node.alpha, null, 0, null);
      nativePreparedWorldRecord(node, nodeIndex);
      nativePackSpriteColor(node, nodeIndex, tint);
      nativeSpriteVertices(node, nodeIndex, null, prepared ? 'retained' : null);
    }
    var flagsOffset = nodeIndex * nativeSceneMetadataStride + 5;
    var valueOffset = nodeIndex * nativeSceneValueStride;
    nativeSceneValues[valueOffset + 7] = binding.localX;
    nativeSceneValues[valueOffset + 8] = binding.localY;
    nativeSceneMetadata[flagsOffset] |= binding.rotation / 2 << nativeSceneFlags.textureRotationShift;
    if (nativeUsesPictureRenderer(node))
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.floatSpriteUv;
    if (PIXI.SCALE_MODES && binding.base.scaleMode === PIXI.SCALE_MODES.NEAREST) {
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.nearestSampling;
    }
    if (binding.base.mipmap &&
        !(PIXI.BaseRenderTexture && binding.base instanceof PIXI.BaseRenderTexture)) {
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.mipmapSampling;
    }
    if (nativeSceneRoundPixels)
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.roundPixels;
    if (binding.base.__pmjsPremultiplied)
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.premultipliedSpriteTexture;
    if (binding.texture.__pmjsStandaloneBitmapRegion)
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.standaloneBitmapRegion;
    var resolution = Math.max(0.000001, Number(binding.base.resolution) || 1);
    nativeSceneValues[valueOffset + 9] = frame.x * resolution;
    nativeSceneValues[valueOffset + 10] = frame.y * resolution;
    nativeSceneValues[valueOffset + 11] = frame.width * resolution;
    nativeSceneValues[valueOffset + 12] = frame.height * resolution;
    nativeSceneValues[valueOffset + 13] = binding.width;
    nativeSceneValues[valueOffset + 14] = binding.height;
    if (node._blendColor && node._blendColor[3] > 0) {
      writeNativeSpriteColor(flagsOffset, valueOffset, null, node._blendColor);
    }
  }
}

function writeNativeScreenQuad(parentIndex, binding, node, tint, vertices) {
  if (nativeSceneCount >= nativeSceneCapacity) growNativeScene();
  var index = nativeSceneCount++;
  var meta = index * nativeSceneMetadataStride, value = index * nativeSceneValueStride;
  nativeSceneMetadata[meta] = 1;
  nativeSceneMetadata[meta + 1] = parentIndex;
  nativeSceneMetadata[meta + 2] = binding.nativeImage.handle;
  nativeSceneMetadata[meta + 4] = binding.blendMode;
  nativeSceneMetadata[meta + 5] = nativeSceneFlags.preparedWorldState | nativeSceneFlags.spriteWorldVertices;
  nativeSceneMetadata[meta + 6] = 0;
  var alpha = node.worldAlpha;
  nativeSceneValues[value + 6] = Number.isFinite(Math.fround(alpha)) ? alpha : 1;
  if (alpha === 1) {
    nativeSceneMetadata[meta + 3] = 0xff000000 | tint;
    nativeSceneMetadata[meta + 5] |= nativeSceneFlags.packedSpriteColor;
  } else {
    nativePackSpriteColor(node, index, tint);
  }
  if (Number.isFinite(vertices[0]) && Number.isFinite(vertices[1]) &&
      Number.isFinite(vertices[2]) && Number.isFinite(vertices[3]) &&
      Number.isFinite(vertices[4]) && Number.isFinite(vertices[5]) &&
      Number.isFinite(vertices[6]) && Number.isFinite(vertices[7])) {
    nativeSceneValues[value] = vertices[0]; nativeSceneValues[value + 1] = vertices[1];
    nativeSceneValues[value + 2] = vertices[2]; nativeSceneValues[value + 3] = vertices[3];
    nativeSceneValues[value + 4] = vertices[4]; nativeSceneValues[value + 5] = vertices[5];
    nativeSceneValues[value + 15] = vertices[6]; nativeSceneValues[value + 16] = vertices[7];
  }
  return index;
}

// A producer can declare a layer of ordinary sprites with a shared image.
// Check the current frame before emitting anything. A single exceptional
// child sends the entire suffix back to normal ordered dispatch.
PMJS.pixi4.uniformSpriteLayers = new WeakMap();
function nativeUniformMember(sprite, prototype, first, base, width, height, presentation) {
  if (!sprite || Object.getPrototypeOf(sprite) !== prototype ||
      sprite.children.length || sprite._cacheAsBitmap || sprite.shader ||
      sprite.mask || sprite._filters || sprite.pluginName !== 'sprite' || sprite._isPicture ||
      sprite.renderWebGL !== first.renderWebGL || sprite._renderWebGL !== first._renderWebGL ||
      sprite.calculateVertices !== first.calculateVertices || sprite.blendMode !== 0 ||
      sprite.anchor.x !== 0 || sprite.anchor.y !== 0 || sprite._tintTexture ||
      presentation && presentation.has(sprite)) return false;
  var tone = sprite._colorTone, blend = sprite._blendColor;
  if (tone && (tone[0] || tone[1] || tone[2] || tone[3]) || blend && blend[3] > 0) return false;
  var texture = sprite.texture, frame = texture && texture._frame;
  if (!frame || texture.baseTexture !== base || texture.trim || texture.rotate ||
      texture.__pmjsStandaloneBitmapRegion || frame.x !== 0 || frame.y !== 0 ||
      frame.width !== width || frame.height !== height ||
      texture.orig && (texture.orig.width !== width || texture.orig.height !== height)) return false;
  return true;
}

// A producer with a known floor-after-transform hook can stage white leaf
// quads during the transform walk. It owns the sprites through submission.
// Keep guest matrices, bounds generations and vertex buffers current even
// when the batch fails partway through the layer.
var nativeUniformBatches = new WeakMap();
var nativeScreenPass = 0;
PMJS.pixi4.uniformSpriteScreen = function(node) {
  var screen = nativeSceneRenderer?.screen;
  if (!nativeSceneScreen || nativeSceneFilterDepth || nativeSceneFilterResolution !== 1 ||
      !nativeScenePlainSpriteSegments || !PMJS.optimizations.isEnabled('scene.plain-sprite-segment') ||
      !screen || screen.width <= 0 || screen.height <= 0) return null;
  for (var ancestor = node; ancestor && ancestor !== nativeTransformParent; ancestor = ancestor.parent) {
    if (nativeSceneNodeRejected(ancestor, null) || ancestor._mask || ancestor._cacheAsBitmap ||
        ancestor._filters?.some(function(filter) {
          return filter && filter !== globalThis.Sprite?.voidFilter && filter.enabled !== false;
        })) return null;
  }
  return screen;
};

// The producer owns the tail of this container and can supply its world quads
// before the ordinary child walk. A changed render scope restores that tail.
PMJS.pixi4.prepareOwnedUniformSprites = function(node, batch) {
  var children = batch.ownedChildren || node.children;
  var binding = batch.count ? nativePlainSpriteBinding(children[batch.start]) : null;
  if (batch.count && (!binding || binding === nativeSceneEmptySpriteBinding ||
      binding.blendMode || binding.rotation || binding.frame.x || binding.frame.y ||
      binding.localX || binding.localY || binding.texture.trim ||
      binding.width !== batch.width || binding.height !== batch.height ||
      binding.node.tint !== 0xffffff || binding.node._blendColor?.[3] > 0)) return false;
  batch.binding = binding;
  batch.pass = nativeScreenPass;
  batch.children = node.children;
  batch.length = node.children.length;
  node._pmjsOwnedUniformBatch = batch;
  return true;
};

PMJS.pixi4.prepareFlooredSprites = function(node, firstIndex, method, children = node.children) {
  var first = children[firstIndex];
  if (!nativeSceneScreen || !first || !first.texture || !first.texture.baseTexture ||
      nativeSceneNodeRejected(node, null) || !nativeScenePlainSpriteSegments ||
      !PMJS.optimizations.isEnabled('scene.plain-sprite-segment')) return false;
  var base = first.texture.baseTexture, width = base.width, height = base.height;
  for (var ancestor = node.parent; ancestor && ancestor !== nativeTransformParent; ancestor = ancestor.parent) {
    if (nativeSceneNodeRejected(ancestor, null)) return false;
  }
  var policy = PMJS.pixi4.uniformSpriteLayers.get(Object.getPrototypeOf(node));
  if (!policy) return false;
  var layer = nativeUniformBatches.get(children);
  if (!layer) {
    layer = {};
    nativeUniformBatches.set(children, layer);
  }
  layer.pass = 0;
  var parent = node.transform;
  var data = layer.data, colors = layer.colors;
  if (!colors || colors.length < children.length) {
    var capacity = children.length * 2;
    data = layer.data = new Float32Array(9 * capacity);
    colors = layer.colors = new Uint32Array(capacity);
  }
  var valid = true, index = 0, offset = 0;
  var presentation = PMJS.pixi4.bitmapPresentation, floor = Math.floor;
  var proto = policy.spritePrototype, calculate = nativeStockSpriteVertices;
  var screen = nativeSceneFilterResolution === 1 && nativeSceneRenderer?.screen;
  var cull = !!screen && screen.width > 0 && screen.height > 0;
  var right = cull ? screen.width + 1 : 0, bottom = cull ? screen.height + 1 : 0;
  for (var i = firstIndex, n = children.length; i < n; i++) {
    var sprite = children[i];
    if (!sprite.visible) continue;
    if (sprite.updateTransform !== method || sprite.parent !== node || sprite.children.length) {
      sprite.updateTransform();
      valid = false;
      continue;
    }
    sprite._boundsID++;
    var transform = sprite.transform;
    transform.updateTransform(parent);
    var world = transform.worldTransform;
    world.tx = floor(world.tx);
    world.ty = floor(world.ty);
    var a = sprite.worldAlpha = sprite.alpha * node.worldAlpha;
    if (!valid || !sprite.renderable || sprite.alpha <= 0) continue;
    if (typeof sprite._openness === 'number' && sprite._openness <= 0) continue;
    if (sprite.tint !== 0xffffff || sprite.calculateVertices !== calculate ||
        typeof calculate !== 'function' || !(a >= 0 && a <= 1) ||
        !nativeUniformMember(sprite, proto, first, base, width, height, presentation)) {
      valid = false;
      continue;
    }
    sprite.calculateVertices();
    var v = sprite.vertexData;
    if (!v || v.length !== 8) {
      valid = false;
      continue;
    }
    // Even offscreen sprites retain Pixi's current transform and vertices.
    if (index !== 0 && cull && nativeQuadOutsideBounds(v, right, bottom)) continue;
    if (index === 0) layer.start = i;
    colors[index++] = ((a * 255) << 24) | (floor(a * 255 + 0.5) * 65793);
    data[offset++] = v[0]; data[offset++] = v[1];
    data[offset++] = v[2]; data[offset++] = v[3];
    data[offset++] = v[4]; data[offset++] = v[5];
    data[offset++] = v[6]; data[offset++] = v[7];
    data[offset++] = a;
  }
  if (valid && index) {
    layer.pass = nativeScreenPass;
    layer.length = children.length;
    layer.base = base;
    layer.count = index;
    layer.clipRight = right;
    layer.clipBottom = bottom;
  }
  return true;
};

function writePreparedUniformSprites(layer, binding, parentIndex) {
  var width = binding.width, height = binding.height;
  var template = nativeSceneCount;
  writeNativePlainSpriteSegment([binding], parentIndex);
  while (template + layer.count > nativeSceneCapacity) growNativeScene();
  var meta = nativeSceneMetadata, values = nativeSceneValues;
  var ms = nativeSceneMetadataStride, vs = nativeSceneValueStride;
  var source = vs * template, head = ms * template;
  // Bulk clear supplies zero frame origins and degenerate nonfinite quads.
  var finite = Number.isFinite, data = layer.data, colors = layer.colors;
  var emitted = template + 1;
  for (var i = 1; i < layer.count; i++) {
    var p = i * 9;
    var index = emitted * ms, offset = emitted * vs;
    emitted++;
    meta[index] = meta[head];
    meta[index + 1] = parentIndex;
    meta[index + 2] = meta[head + 2];
    meta[index + 3] = colors[i];
    meta[index + 4] = 0;
    meta[index + 5] = meta[head + 5];
    meta[index + 6] = 0;
    if (finite(data[p]) && finite(data[p + 1]) && finite(data[p + 2]) && finite(data[p + 3]) &&
        finite(data[p + 4]) && finite(data[p + 5]) && finite(data[p + 6]) && finite(data[p + 7])) {
      values[offset] = data[p]; values[offset + 1] = data[p + 1];
      values[offset + 2] = data[p + 2]; values[offset + 3] = data[p + 3];
      values[offset + 4] = data[p + 4]; values[offset + 5] = data[p + 5];
      values[offset + 15] = data[p + 6]; values[offset + 16] = data[p + 7];
    }
    values[offset + 6] = data[p + 8];
    values[offset + 7] = values[source + 7];
    values[offset + 8] = values[source + 8];
    values[offset + 11] = values[source + 11];
    values[offset + 12] = values[source + 12];
    values[offset + 13] = width;
    values[offset + 14] = height;
  }
  nativeSceneCount = emitted;
  return emitted - template;
}

function writeNativeUniformSprites(layer, children, start, parentIndex) {
  var first = children[start];
  if (Object.getPrototypeOf(first) !== layer.spritePrototype) return false;
  var binding = nativePlainSpriteBinding(first);
  if (!binding || binding === nativeSceneEmptySpriteBinding ||
      typeof first.calculateVertices !== 'function' ||
      first.calculateVertices !== PIXI.Sprite.prototype.calculateVertices) return false;
  var base = binding.base, width = base.width, height = base.height;
  var presentation = PMJS.pixi4.bitmapPresentation;
  var batch = nativeUniformBatches.get(children);
  var screen = !nativeSceneFilterDepth && nativeSceneFilterResolution === 1 &&
    nativeSceneRootTransform === nativeIdentityTransform && nativeSceneRenderer?.screen;
  var compatibleClip = batch && (!batch.clipRight ||
    screen && screen.width + 1 === batch.clipRight && screen.height + 1 === batch.clipBottom);
  if (batch && batch.pass === nativeScreenPass && batch.start === start &&
      batch.length === children.length && base === batch.base && nativeSceneBulkClear && compatibleClip) {
    batch.pass = 0;
    layer.sprites += writePreparedUniformSprites(batch, binding, parentIndex);
    layer.frames++;
    layer.prepared++;
    return true;
  }
  for (var i = start; i < children.length; i++) {
    if (!nativeUniformMember(children[i], layer.spritePrototype, first, base, width, height, presentation)) return false;
  }

  // Copy the ordinary writer's texture, sampling flags and local rectangle.
  // Keep Pixi's vertex cache, rounding and per-sprite color packing intact.
  var template = nativeSceneCount;
  writeNativePlainSpriteSegment([binding], parentIndex);
  var meta = template * nativeSceneMetadataStride, values = template * nativeSceneValueStride;
  for (var i = start + 1; i < children.length; i++) {
    var sprite = children[i];
    if (nativeSceneNodeRejected(sprite, null)) continue;
    if (nativeSceneCount >= nativeSceneCapacity) growNativeScene();
    var index = nativeSceneCount++, offset = index * nativeSceneValueStride;
    nativeSceneMetadata.copyWithin(index * nativeSceneMetadataStride, meta, meta + nativeSceneMetadataStride);
    nativeSceneValues.copyWithin(offset + 7, values + 7, values + (nativeSceneBulkClear ? 15 : nativeSceneValueStride));
    nativeSceneValues[offset + 6] = Number.isFinite(Math.fround(sprite.worldAlpha)) ? sprite.worldAlpha : 1;
    nativePackSpriteColor(sprite, index, sprite.tint);
    nativeSpriteVertices(sprite, index);
  }
  layer.frames++;
  layer.sprites += nativeSceneCount - template;
  return true;
}

function writeNativeSnapshotRows(sprite, parentIndex, start, end) {
  if (start >= end) return;
  var image = sprite.texture.baseTexture.source._renderImage;
  var index = nativeSceneRecord(parentIndex, 1, image.handle, sprite.tint, 0,
    nativeIdentityTransform, 1, null, 0, null);
  nativeSceneMetadata[index * nativeSceneMetadataStride + 5] |= nativeSceneFlags.spriteWorldVertices |
    nativeSceneFlags.nearestSampling | nativeSceneFlags.premultipliedSpriteTexture;
  var top = sprite.vertexData[1] + start, bottom = sprite.vertexData[1] + end;
  var width = image.width, height = end - start;
  var offset = index * nativeSceneValueStride;
  nativeSceneValues[offset] = nativeSceneValues[offset + 15] = 0;
  nativeSceneValues[offset + 1] = nativeSceneValues[offset + 3] = top;
  nativeSceneValues[offset + 2] = nativeSceneValues[offset + 4] = width;
  nativeSceneValues[offset + 5] = nativeSceneValues[offset + 16] = bottom;
  nativeSceneValues[offset + 10] = start;
  nativeSceneValues[offset + 11] = nativeSceneValues[offset + 13] = width;
  nativeSceneValues[offset + 12] = nativeSceneValues[offset + 14] = height;
}

// A window may have a portrait or cursor above its frame. Only skip a
// prepared subtree when every drawable leaf is below the screen too.
function nativeWindowBelowScreen(node, bottom) {
  if (nativeIsRectTileLayer(node)) return false;
  if (nativeSceneNodeRejected(node, null)) return true;
  if (node._cacheAsBitmap || node.mask || node.shader || node._pmjsType ||
      PMJS.pixi4.scenePreparation.forNode(node) ||
      pmjsPixiRenderPreflight.unsupportedMethod(node)) return false;
  var filters = node._filters;
  if (filters) {
    for (var f = 0; f < filters.length; f++) {
      if (filters[f] && filters[f].enabled !== false) return false;
    }
  }
  if (node instanceof PIXI.Sprite) {
    if (node.pluginName !== 'sprite' || nativeScenePictureBlend(node) >= 0 ||
        PMJS.pixi4.bitmapPresentation?.has(node)) return false;
    var texture = node.texture, frame = texture && texture._frame;
    if (!frame || !texture.baseTexture) return false;
    if (frame.width > 0 && frame.height > 0 && texture.baseTexture.source) {
      if (node.children.length || node.calculateVertices !== PIXI.Sprite.prototype.calculateVertices ||
          typeof node.calculateVertices !== 'function') return false;
      node.calculateVertices();
      var v = node.vertexData;
      if (!v || v.length !== 8 ||
          !(v[1] >= bottom && v[3] >= bottom && v[5] >= bottom && v[7] >= bottom)) return false;
    }
  } else if (node.pluginName || !(node instanceof Window) && node.constructor !== PIXI.Container) return false;
  for (var i = 0; i < node.children.length; i++) {
    if (!nativeWindowBelowScreen(node.children[i], bottom)) return false;
  }
  return true;
}

function writeNativeSpriteFields(node, nodeIndex, tint, texture, frame,
    particleContext, sampledBaseTexture, forcedAlpha, spriteMode) {
  var flagsOffset = nodeIndex * nativeSceneMetadataStride + 5;
  var valueOffset = nodeIndex * nativeSceneValueStride;
  if (!particleContext && nativeUsesPictureRenderer(node)) {
    nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.floatSpriteUv;
  }
  if (!particleContext && forcedAlpha === undefined) nativePackSpriteColor(node, nodeIndex, tint);
  if (!particleContext) nativeSpriteVertices(node, nodeIndex, nativeSceneEmission.presentation, spriteMode);
  if (texture && texture.__pmjsStandaloneBitmapRegion)
    nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.standaloneBitmapRegion;
  var textureRotation = ((Number(texture && texture.rotate) || 0) % 16 + 16) % 16;
  nativeSceneMetadata[flagsOffset] |=
    textureRotation / 2 << nativeSceneFlags.textureRotationShift;
  if (texture && texture.baseTexture && PIXI.SCALE_MODES &&
      texture.baseTexture.scaleMode === PIXI.SCALE_MODES.NEAREST) {
    nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.nearestSampling;
  }

  if (nativeSceneRoundPixels && !particleContext &&
      nativeSceneEmission.roundPixelsEligible) {
    nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.roundPixels;
  }
  nativeSceneValues[valueOffset + 9] = frame.x;
  nativeSceneValues[valueOffset + 10] = frame.y;
  var textureBase = texture && texture.baseTexture;
  if (textureBase && textureBase.mipmap &&
      !(PIXI.BaseRenderTexture && textureBase instanceof PIXI.BaseRenderTexture)) {
    nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.mipmapSampling;
  }
  if (textureBase && textureBase.__pmjsPremultiplied) {
    nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.premultipliedSpriteTexture;
  }
  var spriteResolution = Math.max(0.000001,
    Number(textureBase && textureBase.resolution) || 1);
  var particleSampleX = 1;
  var particleSampleY = 1;
  if (particleContext && sampledBaseTexture && textureBase &&
      sampledBaseTexture !== textureBase) {
    particleSampleX = (Number(sampledBaseTexture.width) || 1) /
      (Number(textureBase.width) || 1);
    particleSampleY = (Number(sampledBaseTexture.height) || 1) /
      (Number(textureBase.height) || 1);
  }
  nativeSceneValues[valueOffset + 9] *= spriteResolution * particleSampleX;
  nativeSceneValues[valueOffset + 10] *= spriteResolution * particleSampleY;
  nativeSceneValues[valueOffset + 11] = frame.width * spriteResolution * particleSampleX;
  nativeSceneValues[valueOffset + 12] = frame.height * spriteResolution * particleSampleY;

  var cpuTinted = node._tintTexture && texture &&
    texture.baseTexture === node._tintTexture;
  if (cpuTinted && typeof nativeMaterializationStats !== 'undefined') {
    nativeMaterializationStats.cpuTintedSprites++;
  }
  var colorTone = cpuTinted ? null : node._colorTone;
  var blendColor = cpuTinted ? null : node._blendColor;
  if ((colorTone && (colorTone[0] || colorTone[1] || colorTone[2] ||
       colorTone[3])) || (blendColor && blendColor[3] > 0)) {
    writeNativeSpriteColor(flagsOffset, valueOffset, colorTone, blendColor);
  }
}

function writeNativeSpriteColor(flagsOffset, valueOffset, colorTone, blendColor) {
  if (typeof nativeMaterializationStats !== 'undefined') {
    nativeMaterializationStats.shaderToneSprites++;
  }
  nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.hasSpriteColor;
  for (var colorIndex = 0; colorIndex < 4; colorIndex++) {
    nativeSceneValues[valueOffset + 33 + colorIndex] =
      colorTone ? Math.max(-255, Math.min(255,
        Number(colorTone[colorIndex]) || 0)) / 255 : 0;
    nativeSceneValues[valueOffset + 37 + colorIndex] =
      blendColor ? Math.max(0, Math.min(255,
        Number(blendColor[colorIndex]) || 0)) / 255 : 0;
  }
  nativeSceneValues[valueOffset + 36] =
    Math.max(0, nativeSceneValues[valueOffset + 36]);
}

// Prepared leaves use the same live texture, vertex and color writers as
// the general traversal. Unusual render methods and effects stay there.
function writeNativeSpriteLeaf(node, parentIndex) {
  if (node.pluginName !== 'sprite' || !node.children || node.children.length ||
      !node.transform || node.tileTransform || node._cacheAsBitmap ||
      node.shader || node.mask || node._mask || node._filters ||
      node._isPicture || node.blendMode !== 0 || !(node instanceof PIXI.Sprite) ||
      nativeIsRectTileLayer(node) ||
      PMJS.pixi4.scenePreparation.prepare !== nativePlainSpritePreparation ||
      PMJS.pixi4.scenePreparation.forNode(node)) return false;
  var producer = pmjsPixiRenderPreflight.producer(node);
  if (producer.filterAccess !== 'backing' || producer.delegate || producer.spriteRenderer ||
      pmjsPixiRenderPreflight.unsupportedMethod(node, producer)) return false;

  var emission = nativeSceneEmission;
  var tint = node.tint === undefined ? 0xffffff : node.tint;
  PMJS.pixi4.sceneEncoding.encode(PMJS_SCENE_KIND.SPRITE, node, 'sprite',
    null, null, emission, tint);
  if (!emission.kind && !node.children.length) return true;
  var texture = emission.texture;
  if (emission.kind === 1) {
    var rotation = ((Number(texture && texture.rotate) || 0) % 16 + 16) % 16;
    if (rotation % 2) PMJS.compat.hit('render.texture-rotation', String(rotation));
  }
  var index = nativeSceneRecord(parentIndex, emission.kind, emission.resource, tint, 0,
    node.transform.localTransform, node.alpha, null, 0, null);
  nativePreparedWorldRecord(node, index);
  if (emission.kind === 1) {
    var offset = index * nativeSceneValueStride;
    nativeSceneValues[offset + 7] = emission.localX;
    nativeSceneValues[offset + 8] = emission.localY;
    writeNativeSpriteFields(node, index, tint, texture, emission.frame, null);
    nativeSceneValues[offset + 13] = emission.destWidth;
    nativeSceneValues[offset + 14] = emission.destHeight;
  }
  // Binding a texture or calculating vertices can attach new children.
  if (node.children.length) writeNativeSceneChildren(node, index, emission.kind);
  return true;
}

function writeNativeSceneNode(node, parentIndex, forcedClip, forcedMask,
    particleContext, forcedAlpha) {
  if (!node) return;
  if (nativeIsRectTileLayer(node)) {
    pmjsPixiRenderPreflight.check(node);
    writeNativeSceneRectTileLayer(node, parentIndex);
    return;
  }
  if (nativeSceneNodeRejected(node, particleContext)) return;
  if (node.layerId !== undefined && node.texPerChild !== undefined &&
      forcedClip == null && forcedMask == null && forcedAlpha === undefined &&
      !particleContext && parentIndex !== 0xffffffff && writeNativePreparedTileWindow(node, parentIndex)) return;
  var gap;
  if (!particleContext && node._cacheAsBitmap && !node.__pmjsBuildingBitmapCache) {
    // Pixi's _renderCachedWebGL shares the world matrix and copies its revision
    // before calculateVertices can reuse a previous screen position.
    var snapshot = node._cacheData && node._cacheData.sprite;
    if (snapshot && snapshot.transform.worldTransform === node.transform.worldTransform) {
      snapshot.transform._worldID = node.transform._worldID;
    }
    if (PMJS.mv && PMJS.mv.pictureLayerCache) {
      gap = PMJS.mv.pictureLayerCache.validate(node, nativeSceneRenderer,
        nativeSceneScreen && !nativeSceneFilterDepth);
    }
  }
  if (!particleContext && node._cacheAsBitmap &&
      !node.__pmjsBuildingBitmapCache) {
    var cacheProducer = node.constructor && node.constructor.name || 'node';
    var cachedSprite = node._cacheData && node._cacheData.sprite;
    if (cachedSprite) {
      pmjsPixiRenderPreflight.check(node);
      PMJS.compat.observed('render.cacheAsBitmap', cacheProducer);
      var cachedTransform = node.transform;
      if (cachedTransform && !nativeSceneRootUsesWorldTransform &&
          typeof cachedTransform.updateLocalTransform === 'function') {
        cachedTransform.updateLocalTransform();
      }
      var cachedLocal = cachedTransform &&
        (parentIndex === 0xffffffff && nativeSceneRootUsesWorldTransform ?
          cachedTransform.worldTransform : cachedTransform.localTransform) ||
          nativeIdentityTransform;
      if (parentIndex === 0xffffffff &&
          nativeSceneRootTransform !== nativeIdentityTransform) {
        cachedLocal = nativeComposeTransform(nativeSceneRootTransform,
          cachedLocal);
      }
      var cacheParent = nativeSceneRecord(parentIndex, 0, 0, 0xffffff, 0,
        cachedLocal, parentIndex === 0xffffffff &&
          nativeSceneRootUsesWorldTransform ? node.worldAlpha : node.alpha,
        null, 0, null);
      nativePreparedWorldRecord(node, cacheParent);
      if (gap) {
        nativeSceneRenderer.bindTexture(cachedSprite.texture.baseTexture);
        writeNativeSnapshotRows(cachedSprite, cacheParent, 0, gap.start);
        writeNativeSnapshotRows(cachedSprite, cacheParent, gap.end, cachedSprite.texture._frame.height);
      } else {
        writeNativeSceneNode(cachedSprite, cacheParent, null, null, null, 1);
      }
      if (PMJS.mv && PMJS.mv.pictureLayerCache) {
        var livePictures = PMJS.mv.pictureLayerCache.tail(node);
        for (var pictureIndex = 0; pictureIndex < livePictures.length; pictureIndex++) {
          writeNativeSceneNode(livePictures[pictureIndex], cacheParent);
        }
      }
      return;
    }
    PMJS.compat.hit('render.cacheAsBitmap',
      cacheProducer + ': uninitialized cache, drawing live children');
  }
  var particleValues = particleContext ?
    nativeParticleValues(particleContext, node, particleContext.childIndex) : null;
  if (parentIndex === 0xffffffff && nativeSceneRootUsesWorldTransform &&
      !particleContext && forcedAlpha === undefined) {
    forcedAlpha = node.worldAlpha;
  }
  var producer = !particleContext && pmjsPixiRenderPreflight.check(node, true);
  if (producer && producer.filterAccess === 'public' && !node.children.length) return;
  if (producer && producer.prepareBeforeFilters) {
    PMJS.pixi4.scenePreparation.prepare(node, nativeSceneFilterResolution, nativeSceneTransformsPrepared);
  }
  if (!particleContext && node.shader) {
    PMJS.compat.hit('render.shader',
      (node.constructor && node.constructor.name || 'node') + ':' +
      (node.shader.constructor && node.shader.constructor.name || 'shader') +
      ':base=' + nativeNodeRenderType(node));
  }
  var blendMode = nativeSceneBlendMode(particleContext ? particleContext.container : node);
  if (blendMode < 0) {
    PMJS.compat.hit('render.blend-mode',
      (node.constructor && node.constructor.name || 'node') + ':blend=' + node.blendMode);
    blendMode = 0;
  }
  var nodeFilters = null;
  if (!particleContext) {
    nodeFilters = pmjsPixiRenderPreflight.filters(node, producer);
  }
  var activeFilters = Array.isArray(nodeFilters) ? nodeFilters : nativeSceneNoFilters;
  var enabledFilterCount = 0;
  if (Array.isArray(nodeFilters) && nodeFilters.length) {
    for (var filterScanIndex = 0;
        filterScanIndex < nodeFilters.length; filterScanIndex++) {
      if (nodeFilters[filterScanIndex] &&
          nodeFilters[filterScanIndex].enabled !== false) enabledFilterCount++;
    }
  }
  if (producer) {
    var spriteMode = pmjsPixiRenderPreflight.checkLeaf(node, producer);
    if (!producer.prepareBeforeFilters) {
      PMJS.pixi4.scenePreparation.prepare(node, nativeSceneFilterResolution, nativeSceneTransformsPrepared);
    }
  }
  var pictureBlend = particleContext ? -1 : nativeScenePictureBlend(node);

  var nodeMask = node.mask || null;
  var filterPlan;
  var nativeClip;
  var nativeMask;
  if (nativeNodeNeedsAdvancedEffects(enabledFilterCount, nodeMask,
      forcedMask, pictureBlend)) {
    filterPlan = resolveNativeAdvancedEffects(node, particleContext,
      activeFilters, nodeMask, forcedMask, pictureBlend, forcedClip, parentIndex);
    if (!filterPlan) return;
    nativeClip = filterPlan.clip;
    nativeMask = null;
  } else {

    filterPlan = nativeSceneNoFilterPlan;
    nativeClip = forcedClip;
    nativeMask = null;
  }
  var nativeBlur = filterPlan.blur;
  var transform = node.transform;
  if (!particleContext && !nativeSceneTransformsPrepared && transform &&
      !(parentIndex === 0xffffffff && nativeSceneRootUsesWorldTransform) &&
      typeof transform.updateLocalTransform === 'function') {
    transform.updateLocalTransform();
  }
  var local;
  if (particleValues) {
    var particleCos = Math.cos(particleValues.rotation);
    var particleSin = Math.sin(particleValues.rotation);
    local = { a: particleCos * particleValues.scaleX,
      b: particleSin * particleValues.scaleX,
      c: -particleSin * particleValues.scaleY,
      d: particleCos * particleValues.scaleY,
      tx: particleValues.x, ty: particleValues.y };
  } else {
    local = transform && (parentIndex === 0xffffffff &&
      nativeSceneRootUsesWorldTransform ? transform.worldTransform :
      transform.localTransform) || nativeIdentityTransform;
  }
  if (parentIndex === 0xffffffff && nativeSceneRootTransform !== nativeIdentityTransform) {
    local = nativeComposeTransform(nativeSceneRootTransform, local);
  }
  var tint = particleValues ? particleValues.tint :
    (node.tint === undefined ? 0xffffff : node.tint);
  if (particleContext) {
    tint = nativeMultiplyTint(tint, particleContext.container.tint);
  }

  var pipeType = particleValues ? 'sprite' : spriteMode === 'skip' ? 'container' : nativeNodeRenderType(node);
  var pipeKind = particleValues ? PMJS_SCENE_KIND.SPRITE :
    nativeSceneKindForType(pipeType);
  if (pipeKind === PMJS_SCENE_KIND.CONTAINER &&
      pipeType !== 'container' && pipeType !== 'tilemap') {
    var pluginChildren = node.children && node.children.length || 0;
    PMJS.compat.hit('render.renderer-plugin',
      (node.constructor && node.constructor.name || 'node') + ':renderer=' + pipeType +
      (pluginChildren ? ':children=' + pluginChildren : ':visual-leaf'));
  }

  if (!nativeSceneEmission) nativeSceneEmission = PMJS.pixi4.sceneEncoding.createEmission();
  PMJS.pixi4.sceneEncoding.encode(pipeKind, node, pipeType, particleContext,
    particleValues, nativeSceneEmission, tint, spriteMode);
  var kind = nativeSceneEmission.kind;
  var resource = nativeSceneEmission.resource;
  tint = nativeSceneEmission.tint;
  var texture = nativeSceneEmission.texture;
  var frame = nativeSceneEmission.frame;
  var nativeImage = nativeSceneEmission.nativeImage;
  var source = nativeSceneEmission.source;
  var localX = nativeSceneEmission.localX;
  var localY = nativeSceneEmission.localY;
  var destinationWidth = nativeSceneEmission.destWidth;
  var destinationHeight = nativeSceneEmission.destHeight;
  var tilingResolution = nativeSceneEmission.tilingResolution;
  var sampledBaseTexture = nativeSceneEmission.sampledBaseTexture;

  var filterGroups = filterPlan.groups || [];
  if (kind === 0 && parentIndex !== 0xffffffff &&
      (pipeType === 'container' || pipeType === 'sprite') &&
      !nativeSceneEmission.aborted && !filterGroups.length &&
      !(node.children && node.children.length)) return;
  var windowLayer = typeof WindowLayer === 'function' && node instanceof WindowLayer &&
    typeof node._maskWindow === 'function';
  if (windowLayer && !filterGroups.length && nativeWindowLayerHasContent(node)) {
    filterGroups = [{ kind: 20, resource: 0, parameters: [1] }];
  }
  var windowTargetFrame = windowLayer && filterGroups.length && filterGroups[0].frame ||
    windowLayer && node.filterArea || null;
  if (nativeSceneFilterDepth + filterGroups.length > 4) {
    var detail = (node.constructor && node.constructor.name || 'node') + ':filter-depth=' +
      (nativeSceneFilterDepth + filterGroups.length) + ':maximum=4';
    PMJS.compat.hit('render.filter-depth', detail);
    throw new Error('unsupported native capability: render.filter-depth: ' + detail);
  }

  for (var filterIndex = filterGroups.length - 1; filterIndex >= 0; filterIndex--) {
    nativeSceneFilterMarker(6, filterGroups[filterIndex].kind,
      filterGroups[filterIndex].resource, filterGroups[filterIndex].parameters,
      parentIndex, nativeClip);
  }
  nativeSceneFilterDepth += filterGroups.length;

  if (nativeSceneEmission.aborted) {
    var abortedParent = nativeSceneRecord(parentIndex, 0, 0, tint,
      blendMode, local, particleValues ? particleValues.alpha :
        forcedAlpha === undefined ? node.alpha : forcedAlpha,
      nativeClip, nativeBlur, nativeMask);
    var abortedChildren = node.children || [];
    for (var abortedIndex = 0; abortedIndex < abortedChildren.length;
        abortedIndex++) {
      writeNativeSceneNode(abortedChildren[abortedIndex], abortedParent);
    }
    closeNativeSceneFilters(filterGroups.length, parentIndex, nativeClip);
    return;
  }

  if (kind === 1) {
    var textureRotation = ((Number(texture && texture.rotate) || 0) % 16 + 16) % 16;
    if (textureRotation % 2) {
      PMJS.compat.hit('render.texture-rotation', String(textureRotation));
    }
  }
  var nodeIndex = nativeSceneRecord(parentIndex, kind, resource, tint,
    blendMode, local, particleValues ? particleValues.alpha :
      forcedAlpha === undefined ? node.alpha : forcedAlpha,
    nativeClip, nativeBlur, nativeMask);
  if (!particleContext && kind !== 9 && !(forcedAlpha !== undefined && parentIndex !== 0xffffffff)) {
    nativePreparedWorldRecord(node, nodeIndex, forcedAlpha);
  }
  var flagsOffset = nodeIndex * nativeSceneMetadataStride + 5;
  var valueOffset = nodeIndex * nativeSceneValueStride;
  nativeSceneValues[valueOffset + 7] = localX;
  nativeSceneValues[valueOffset + 8] = localY;
  if (kind === 1) {
    writeNativeSpriteFields(node, nodeIndex, tint, texture, frame,
      particleContext, sampledBaseTexture, forcedAlpha, spriteMode);
  } else if (kind === 8) {
    if (texture && texture.baseTexture && PIXI.SCALE_MODES &&
        texture.baseTexture.scaleMode === PIXI.SCALE_MODES.NEAREST) {
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.nearestSampling;
    }
    var mvBitmapColor = PMJS.mv && PMJS.mv.bitmapMeshColor && PMJS.mv.bitmapMeshColor(node);
    var meshPostTintOverlayColor = mvBitmapColor || node._pmjsMeshPostTintOverlay;
    if (meshPostTintOverlayColor && meshPostTintOverlayColor[3] > 0) {
      nativeSceneMetadata[flagsOffset] |= mvBitmapColor ?
        nativeSceneFlags.hasMvBitmapBlend : nativeSceneFlags.hasMeshPostTintOverlay;
      for (var meshColorIndex = 0; meshColorIndex < 4; meshColorIndex++) {
        nativeSceneValues[valueOffset + 37 + meshColorIndex] =
          Math.max(0, Math.min(255,
            Number(meshPostTintOverlayColor[meshColorIndex]) || 0)) / 255;
      }
    }
  } else if (kind === 2) {
    if (texture && texture.baseTexture && PIXI.SCALE_MODES &&
        texture.baseTexture.scaleMode === PIXI.SCALE_MODES.NEAREST) {
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.nearestSampling;
    }
    if (!nativeSceneEmission.tilingSimple) {
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.clampedTilingSampling;
    }
    var scaleX = node.tileTransform.localTransform.a;
    var scaleY = node.tileTransform.localTransform.d;
    var tilingSource = nativeTilingSource(node, scaleX, scaleY);
    nativeSceneValues[valueOffset + 9] = tilingSource.x * tilingResolution;
    nativeSceneValues[valueOffset + 10] = tilingSource.y * tilingResolution;
    nativeSceneValues[valueOffset + 11] = tilingSource.width * tilingResolution;
    nativeSceneValues[valueOffset + 12] = tilingSource.height * tilingResolution;
    if (nativeSceneEmission.tilingAtlas) {
      // Keep the normalized quad and inverse tile matrix separate until vertex shading.
      nativeSceneMetadata[flagsOffset] |= nativeSceneFlags.atlasTilingSampling;
      var PictureType = PIXI.extras && PIXI.extras.PictureTilingSprite;
      var anchorUvs = node.uvRespectAnchor ||
        typeof PictureType === 'function' && node instanceof PictureType;
      nativeSceneValues[valueOffset + 9] = anchorUvs ? -node.anchor.x : 0;
      nativeSceneValues[valueOffset + 10] = anchorUvs ? -node.anchor.y : 0;
      nativeSceneValues[valueOffset + 11] = anchorUvs ? 1 - node.anchor.x : 1;
      nativeSceneValues[valueOffset + 12] = anchorUvs ? 1 - node.anchor.y : 1;
      var tileMatrix = node.tileTransform.localTransform;
      var tileWidth = texture.width, tileHeight = texture.height;
      var a = tileMatrix.a * tileWidth / node.width;
      var d = tileMatrix.d * tileHeight / node.height;
      var determinant = a * d;
      var tilingUvTransform = determinant === 0 ||
        !['a', 'b', 'c', 'd', 'tx', 'ty'].every(function(key) { return Number.isFinite(tileMatrix[key]); }) ? [0, 0, 0, 0] :
        [d / determinant, a / determinant,
          -d * (tileMatrix.tx / node.width) / determinant,
          -a * (tileMatrix.ty / node.height) / determinant];
      var atlasBase = texture.baseTexture;
      var atlasFrame = texture._frame || texture.frame;
      var mapping = [atlasFrame.width / atlasBase.width, atlasFrame.height / atlasBase.height,
        atlasFrame.x / atlasBase.width, atlasFrame.y / atlasBase.height];
      var margin = 0.5 / tilingResolution;
      var bounds = [(atlasFrame.x + margin) / atlasBase.width,
        (atlasFrame.y + margin) / atlasBase.height,
        (atlasFrame.x + atlasFrame.width - margin) / atlasBase.width,
        (atlasFrame.y + atlasFrame.height - margin) / atlasBase.height];
      for (var component = 0; component < 4; component++) {
        nativeSceneValues[valueOffset + 28 + component] = tilingUvTransform[component];
        nativeSceneValues[valueOffset + 32 + component] = mapping[component];
        nativeSceneValues[valueOffset + 36 + component] = bounds[component];
      }
    }
  }
  nativeSceneValues[valueOffset + 13] = destinationWidth;
  nativeSceneValues[valueOffset + 14] = destinationHeight;
  if (particleContext) {
    closeNativeSceneFilters(filterGroups.length, parentIndex, nativeClip);
    return;
  }

  if (spriteMode === 'retained' && node.children && node.children.length &&
      (nativeSceneMetadata[flagsOffset] & nativeSceneFlags.spriteWorldVertices)) {
    nodeIndex = nativeSceneRecord(parentIndex, 0, 0, 0xffffff, 0, local, node.alpha, nativeClip, 0, null);
    nativePreparedWorldRecord(node, nodeIndex, forcedAlpha);
  }
  if (!node.children) {
    closeNativeSceneFilters(filterGroups.length, parentIndex, nativeClip);
    return;
  }
  if (typeof WindowLayer === 'function' && node instanceof WindowLayer) {
    var policy = nativeSceneScreen && windowLayer && nativeSceneFilterResolution === 1 &&
      nativeSceneFilterDepth === 1 && filterGroups.length === 1 && filterGroups[0].kind === 20 &&
      PMJS.pixi4.scenePreparation.prepare === nativePlainSpritePreparation &&
      PMJS.pixi4.getStageRenderOptions(node.parent);
    var bottom = policy && policy.canCullWindow && nativeSceneRenderer?.screen?.height;
    for (var windowIndex = 0; windowIndex < node.children.length; windowIndex++) {
      var windowChild = node.children[windowIndex];
      if (windowChild && windowChild._isWindow && windowChild.visible &&
          windowChild.openness > 0) {

        if (windowLayer) {
          if (!filterGroups.length) {
            PMJS.compat.hit('render.window-layer', 'isolated rectangle clear is unavailable');
          } else {
            node._maskWindow(windowChild, {
              x: Math.round(-windowTargetFrame.x), y: Math.round(-windowTargetFrame.y) });
            var rectangle = node._windowRect;
            if (!rectangle) throw new Error('WindowLayer mask did not provide a rectangle');
            var clearIndex = nativeSceneRecord(0xffffffff, 10, 0, 0, 0,
              nativeIdentityTransform, 1, nativeClip, 0, null);
            var clearOffset = clearIndex * nativeSceneValueStride;
            var clearProjection = nativeSceneRootTransform;
            var clearScale = clearProjection.b === 0 && clearProjection.c === 0 &&
              clearProjection.a > 0 && clearProjection.a === clearProjection.d ? clearProjection.a : 1;
            nativeSceneValues[clearOffset + 7] = (rectangle.x + windowTargetFrame.x) * clearScale + clearProjection.tx;
            nativeSceneValues[clearOffset + 8] = (rectangle.y + windowTargetFrame.y) * clearScale + clearProjection.ty;
            nativeSceneValues[clearOffset + 13] = rectangle.width * clearScale;
            nativeSceneValues[clearOffset + 14] = rectangle.height * clearScale;
            var clearRenderer = globalThis.Graphics && Graphics._renderer;
            nativeSceneValues[clearOffset + 33] = (clearRenderer && clearRenderer.resolution || 1) / clearScale;
          }
        }
        if (bottom && windowChild.worldTransform.ty >= bottom && policy.canCullWindow(windowChild) &&
            nativeWindowBelowScreen(windowChild, bottom)) continue;
        writeNativeSceneNode(windowChild, nodeIndex);
      }
    }
    closeNativeSceneFilters(filterGroups.length, parentIndex, nativeClip);
    for (var otherIndex = 0; otherIndex < node.children.length; otherIndex++) {
      var otherChild = node.children[otherIndex];
      if (otherChild && !otherChild._isWindow) {
        writeNativeSceneNode(otherChild, nodeIndex);
      }
    }
    return;
  }
  writeNativeSceneChildren(node, nodeIndex, kind);
  if (filterPlan.colorMatrix) {
    var toneIndex = nativeSceneRecord(0xffffffff, 5, 0, 0xffffff, 0,
      nativeIdentityTransform, filterPlan.toneAlpha, null, 0, null);
    var toneValues = toneIndex * nativeSceneValueStride;
    nativeSceneValues.set(filterPlan.colorMatrix, toneValues + 7);
  }
  closeNativeSceneFilters(filterGroups.length, parentIndex, nativeClip);
}

function writeNativePriorityTileRows(children, start, end, state, parentIndex) {
  var first = children[start], world = first.worldTransform;
  if (!world || world.a !== 1 || world.b !== 0 || world.c !== 0 || world.d !== 1 ||
      !Number.isInteger(world.tx) || !Number.isInteger(world.ty)) return false;
  var textures = first.tile?.textures;
  if (!Array.isArray(textures)) return false;
  var key = first.spriteId + ':' + children[end - 1].spriteId;
  var group = state.groups.get(key);
  if (group && group.rows.length !== end - start) return false;
  for (var i = start; i < end; i++) {
    var row = children[i], matrix = row.worldTransform, tile = row.tile;
    var delta = row.y - first.y;
    if (!row.visible || !row.renderable || row._filters || row._mask || row.blendMode || row.shader ||
        row._cacheAsBitmap || row.worldAlpha !== 1 || row.tint !== undefined && row.tint !== 0xffffff ||
        !tile || row.children.length !== 1 || row.children[0] !== tile ||
        !nativeIsRectTileLayer(tile) || tile.parent !== row ||
        !matrix || matrix.a !== 1 || matrix.b !== 0 || matrix.c !== 0 || matrix.d !== 1 ||
        matrix.tx !== world.tx || matrix.ty - world.ty !== delta ||
        tile.textures !== textures || !Array.isArray(tile.pointsBuf) || tile.pointsBuf.length % 9) return false;
    if (!group) {
      if (pmjsPixiRenderPreflight.unsupportedMethod(row) || pmjsPixiRenderPreflight.unsupportedMethod(tile)) return false;
      for (var p = 0; p < tile.pointsBuf.length; p += 9) {
        if (tile.pointsBuf[p + 6] || tile.pointsBuf[p + 7]) return false;
      }
      continue;
    }
    var retained = group.rows[i - start], source = tile.pointsBuf;
    if (retained.row !== row || retained.tile !== tile || retained.delta !== delta ||
        retained.render !== row.renderWebGL || retained.leaf !== row._renderWebGL ||
        retained.tileRender !== tile.renderWebGL || retained.tileLeaf !== tile._renderWebGL) return false;
    if (retained.points.length !== source.length) {
      tile._pmjsNativeTrackedPoints = null;
      return false;
    }
    for (var p = 0; p < source.length; p++) {
      if (retained.points[p] !== source[p]) {
        tile._pmjsNativeTrackedPoints = null;
        return false;
      }
    }
  }
  if (!group) {
    var points = [], slots = new Map(), bindings = [], rows = [];
    for (var i = start; i < end; i++) {
      var row = children[i], tile = row.tile, source = tile.pointsBuf, delta = row.y - first.y;
      rows.push({ row: row, tile: tile, delta: delta, points: source.slice(),
        render: row.renderWebGL, leaf: row._renderWebGL, tileRender: tile.renderWebGL, tileLeaf: tile._renderWebGL });
      for (var p = 0; p < source.length; p += 9) {
        var slot = source[p + 8], binding = slots.get(slot);
        if (binding === undefined) {
          binding = bindings.length;
          slots.set(slot, binding);
          bindings.push({slot: slot, image: 0});
        }
        points.push(source[p], source[p + 1], source[p + 2], source[p + 3] + delta,
          source[p + 4], source[p + 5], 0, 0, binding);
      }
    }
    group = {points: new Float32Array(points), rows: rows, bindings: bindings, pending: new Array(bindings.length)};
    state.groups.set(key, group);
  }
  var changed = !group._pmjsNativeLayer;
  for (var i = 0; i < group.bindings.length; i++) {
    var binding = group.bindings[i], image = nativeTextureSource(textures[binding.slot]?.baseTexture?.source);
    if (!image?.handle) return false;
    group.pending[i] = image.handle;
    if (binding.image !== image.handle) changed = true;
  }
  if (changed) {
    var handle = NativeHost.render.createTileLayer(group.points, group.pending);
    if (!handle) return false;
    pmjsAdoptNativeGeometry(group, 'tile', handle);
    for (var i = 0; i < group.bindings.length; i++) group.bindings[i].image = group.pending[i];
  }
  var index = nativeSceneRecord(parentIndex, 4, group._pmjsNativeLayer, 0xffffff, 0,
    nativeIdentityTransform, 1, null, 0, null);
  nativePreparedWorldRecord(first, index);
  if (PIXI.tilemap.TileRenderer.SCALE_MODE === PIXI.SCALE_MODES.NEAREST)
    nativeSceneMetadata[index * nativeSceneMetadataStride + 5] |= nativeSceneFlags.nearestSampling;
  return true;
}

function writeNativeSceneChildren(node, nodeIndex, kind) {
  var owned = node._pmjsOwnedUniformBatch, children = node.children;
  var currentOwnedList = owned?.ownedChildren && children === owned.children;
  if (owned?.pass && owned.pass === nativeScreenPass) {
    owned.pass = 0;
    if (kind === 0 && nativeSceneScreen && !nativeSceneFilterDepth &&
        nativeSceneFilterResolution === 1 && nativeSceneBulkClear &&
        nativeSceneRootTransform === nativeIdentityTransform &&
        nativeSceneRenderer?.screen?.width === owned.screenWidth &&
        nativeSceneRenderer?.screen?.height === owned.screenHeight &&
        children === owned.children && children.length === owned.length) {
      for (var head = 0; head < owned.firstChild; head++) writeNativeSceneNode(children[head], nodeIndex);
      if (owned.binding) writePreparedUniformSprites(owned, owned.binding, nodeIndex);
      owned.afterDraw(owned.count);
      return;
    }
    owned.restore();
  }
  if (currentOwnedList) children = owned.ownedChildren;
  var particleContainer = PIXI.particles && PIXI.particles.ParticleContainer &&
    node instanceof PIXI.particles.ParticleContainer;
  var childLimit = particleContainer ?
    Math.min(children.length, Math.max(0, Number(node._maxSize) || 0)) :
    children.length;
  var particleFrame = particleContainer ? nativeParticleFrameContext(node) : null;
  var priorityRows = kind === 0 && !particleContainer && nativeSceneScreen &&
    !nativeSceneFilterDepth && nativeSceneTransformsPrepared && nativeSceneUsePixiWorldState &&
    node._priorityTiles && PMJS.pixi4.priorityTileRows?.get(node);
  for (var index = 0; index < childLimit; index++) {
    if (priorityRows && priorityRows.nodes.has(children[index]) && children[index].visible) {
      var end = index + 1;
      while (end < childLimit && priorityRows.nodes.has(children[end]) && children[end].visible) end++;
      if (writeNativePriorityTileRows(children, index, end, priorityRows, nodeIndex)) {
        index = end - 1;
        continue;
      }
    }
    if (nativeSceneTraversesChild(kind, node, children[index])) {
      if (!particleFrame && nativeSceneSkipsChild(children[index])) continue;
      if (nativeScenePlainSpriteSegments && !particleFrame && childLimit - index >= 4 &&
          PMJS.optimizations.isEnabled('scene.plain-sprite-segment')) {
        if (nativeSceneScreen && kind === 0) {
          var layer = PMJS.pixi4.uniformSpriteLayers.get(Object.getPrototypeOf(node));
          if (layer && writeNativeUniformSprites(layer, children, index, nodeIndex)) break;
        }
        var segment = null;
        var segmentIndex = index;
        var emptyBindings = 0;
        while (segmentIndex < childLimit &&
            nativeSceneTraversesChild(kind, node, children[segmentIndex])) {
          if (nativeSceneSkipsChild(children[segmentIndex])) { segmentIndex++; continue; }
          var binding = nativePlainSpriteBinding(children[segmentIndex], nativeFreeSpriteBindings);
          if (!binding) break;
          if (binding === nativeSceneEmptySpriteBinding) emptyBindings++;
          else if (segment) segment.push(binding);
          else segment = [binding];
          segmentIndex++;
        }
        if (segment || emptyBindings) {
          if (segment) writeNativeSpriteRun(segment, nodeIndex);
          index = segmentIndex - 1;
          continue;
        }
      }
      if (!particleFrame && nativeSceneScreen && !nativeScenePlainSpriteSegments &&
          writeNativeSpriteLeaf(children[index], nodeIndex)) continue;
      if (particleFrame) particleFrame.childIndex = index;
      writeNativeSceneNode(children[index], nodeIndex, null, null,
        particleFrame);
    }
  }
}

function prepareNativeBitmapCache(node, renderer, root) {
  // A picture layer can start its own capture before the offscreen traversal.
  if (!node._cacheAsBitmap || node.__pmjsBuildingBitmapCache) return;
  if (typeof node._initCachedDisplayObject !== 'function') {
    throw new Error('Pixi bitmap cache initializer is unavailable');
  }

  var alpha = 1;
  var ancestor = node;
  while (ancestor) {
    alpha *= ancestor.alpha === undefined ? 1 : ancestor.alpha;
    if (ancestor === root) break;
    ancestor = ancestor.parent;
  }
  node.worldAlpha = alpha;
  node.__pmjsBuildingBitmapCache = true;
  try {
    node._initCachedDisplayObject(renderer);
  } finally {
    node.__pmjsBuildingBitmapCache = false;
  }
}

function prepareNativeDeclaredBitmapCaches(stage, renderer, policy, state) {
  if (policy.valid(stage) !== true) {
    nativeStageBitmapCacheAdmissions.delete(stage);
    state.bitmapCacheAdmission = 'invalid';
    return false;
  }
  var admission = nativeStageBitmapCacheAdmissions.get(stage);
  if (!admission || admission.policy !== policy) {
    function declared(node) {
      if (!node) return true;
      if (node._cacheAsBitmap && policy.nodes.indexOf(node) < 0) return false;
      var owned = node._pmjsOwnedUniformBatch;
      var children = node.children || [];
      if (owned?.ownedChildren && children === owned.children) children = owned.ownedChildren;
      for (var i = 0; i < children.length; i++) if (!declared(children[i])) return false;
      return true;
    }
    admission = { policy: policy, accepted: declared(stage) };
    nativeStageBitmapCacheAdmissions.set(stage, admission);
  }
  state.bitmapCacheAdmission = admission.accepted ? 'accepted' : 'rejected';
  if (!admission.accepted || policy.nodes.length > 1) return false;
  state.bitmapCacheMode = 'declared';
  var node = policy.nodes[0];
  if (!node) return true;
  var ancestor = node;
  while (ancestor) {
    if (nativeSceneNodeRejected(ancestor, null) || ancestor !== node &&
        ancestor._cacheAsBitmap && ancestor._cacheData && ancestor._cacheData.sprite) return true;
    if (ancestor === stage) {
      if (!node._cacheData || !node._cacheData.sprite) prepareNativeBitmapCache(node, renderer, stage);
      return true;
    }
    var parent = ancestor.parent;
    if (!parent || !parent.children || parent.children.indexOf(ancestor) < 0) return true;
    ancestor = parent;
  }
  return true;
}

function prepareNativeBitmapCaches(node, renderer, root, policy, skipUpdateTransform = false) {
  if (!root && node) {
    var state = nativeStageRenderState(node);
    state.bitmapCacheMode = 'full';
    state.bitmapCacheAdmission = policy === false ? 'offscreen' : 'unconfigured';
    if (!skipUpdateTransform && policy && prepareNativeDeclaredBitmapCaches(node, renderer, policy, state)) return;
  }
  if (!node || nativeSceneNodeRejected(node, null, skipUpdateTransform)) return;
  root = root || node;
  if (node._cacheAsBitmap && node._cacheData && node._cacheData.sprite) return;
  var children = node.children;
  if (children) {
    for (var index = 0; index < children.length; index++) {
      prepareNativeBitmapCaches(children[index], renderer, root, null, skipUpdateTransform);
    }
  }
  prepareNativeBitmapCache(node, renderer, root);
}

function encodeNativeScene(stage, backgroundColor = null) {
  var previous = nativeSceneEncodingDepth ? {
    metadata: nativeSceneMetadata, values: nativeSceneValues, capacity: nativeSceneCapacity,
    count: nativeSceneCount, bulkClear: nativeSceneBulkClear, filterDepth: nativeSceneFilterDepth,
    emission: nativeSceneEmission, plans: nativeCustomFilterPlans
  } : null;
  if (previous) {
    nativeSceneMetadata = new Uint32Array(nativeSceneCapacity * nativeSceneMetadataStride);
    nativeSceneValues = new Float32Array(nativeSceneCapacity * nativeSceneValueStride);
    nativeSceneCount = 0;
    nativeSceneEmission = null;
  }
  nativeSceneEncodingDepth++;
  var encoded = false;
  try {
    nativeCustomFilterPlans = [];
    resetNativeSceneRecords();
    nativeSceneFilterDepth = 0;
    if (backgroundColor !== null) {
      nativeSceneRecord(0xffffffff, 3, 0, backgroundColor,
        0, nativeIdentityTransform, 1, null, 0, null);
    }
    writeNativeSceneNode(stage, 0xffffffff);
    var packet = { version: nativeScenePacketVersion,
      metadata: nativeSceneMetadata, values: nativeSceneValues,
      count: nativeSceneCount, customFilterPlans: nativeCustomFilterPlans };
    encoded = true;
    return packet;
  } finally {
    if (!encoded) disposeNativeCustomFilterPlans(nativeCustomFilterPlans);
    nativeSceneEncodingDepth--;
    if (previous) {
      nativeSceneMetadata = previous.metadata;
      nativeSceneValues = previous.values;
      nativeSceneCapacity = previous.capacity;
      nativeSceneCount = previous.count;
      nativeSceneBulkClear = previous.bulkClear;
      nativeSceneFilterDepth = previous.filterDepth;
      nativeSceneEmission = previous.emission;
      nativeCustomFilterPlans = previous.plans;
    }
  }
}

function submitNativeScene(stage, backgroundColor = null) {
  var packet = encodeNativeScene(stage, backgroundColor);
  if (!NativeHost.scene) {
    disposeNativeCustomFilterPlans(packet.customFilterPlans);
    throw new Error('native scene was not rendered: scene service unavailable');
  }
  try {
    if (typeof NativeHost.render.setDuplicateSpriteCulling === 'function') {
      NativeHost.render.setDuplicateSpriteCulling(PMJS.optimizations.isEnabled('scene.duplicate-sprites'));
    }
    NativeHost.scene.submit(packet.version, packet.metadata,
      packet.values, packet.count);
  } catch (error) {
    var resources = [];
    for (var recordIndex = 0; recordIndex < packet.count; recordIndex++) {
      var metadataOffset = recordIndex * nativeSceneMetadataStride;
      var kind = packet.metadata[metadataOffset];
      var resource = packet.metadata[metadataOffset + 2];
      var mask = packet.metadata[metadataOffset + 6];
      if (resource || mask) resources.push({ index: recordIndex, kind: kind,
        resource: resource, mask: mask,
        flags: packet.metadata[metadataOffset + 5] });
    }
    var videos = PMJS.web && PMJS.web.video
      ? PMJS.web.video.diagnostics() : [];
    console.error('[pmjs-scene] submit failed resources=' +
      JSON.stringify(resources) + ' videos=' + JSON.stringify(videos));
    throw error;
  } finally {
    disposeNativeCustomFilterPlans(packet.customFilterPlans);
  }
  return true;
}

function renderNativeStage(stage, rootTransform, filterResolution, roundPixels,
    skipUpdateTransform, backgroundColor = null, options = {}, bindTarget) {
  var previousContext = {
    screen: nativeSceneScreen, worldState: nativeSceneUsePixiWorldState, prepared: nativeSceneTransformsPrepared,
    root: nativeSceneRootTransform, usesWorld: nativeSceneRootUsesWorldTransform,
    resolution: nativeSceneFilterResolution, roundPixels: nativeSceneRoundPixels,
    renderer: nativeSceneRenderer, plainSpriteSegments: nativeScenePlainSpriteSegments
  };
  var parentWorld = nativeTransformParent.transform.worldTransform;
  var previousParentWorld = { a: parentWorld.a, b: parentWorld.b, c: parentWorld.c,
    d: parentWorld.d, tx: parentWorld.tx, ty: parentWorld.ty };
  var localTransforms = !skipUpdateTransform && options.worldState === 'local';
  var parent = stage.parent;
  var parentReplaced = !skipUpdateTransform;
  if (parentReplaced) stage.parent = nativeTransformParent;
  nativeSceneRootTransform = rootTransform &&
    (rootTransform.a !== 1 || rootTransform.b !== 0 || rootTransform.c !== 0 ||
      rootTransform.d !== 1 || rootTransform.tx !== 0 || rootTransform.ty !== 0) ?
    rootTransform : nativeIdentityTransform;
  nativeSceneRootUsesWorldTransform = !!skipUpdateTransform ||
    (!localTransforms && nativeSceneRootTransform !== nativeIdentityTransform);
  nativeSceneFilterResolution = Math.max(0.000001,
    Number(filterResolution) || 1);
  nativeSceneRoundPixels = !!roundPixels;
  nativeScenePlainSpriteSegments = options.plainSpriteSegments !== false;
  nativeSceneRenderer = options.renderer || null;
  if (parentWorld.a !== 1 || parentWorld.b !== 0 || parentWorld.c !== 0 ||
      parentWorld.d !== 1 || parentWorld.tx !== 0 || parentWorld.ty !== 0) {
    // Pixi caches descendants against the parent's world-transform generation.
    nativeTransformParent.transform._worldID++;
  }
  parentWorld.identity();
  var renderHitsBefore = nativeRenderHitCount();
  try {
    if (NativeHost.scene) {
      var guestMapTransforms = !skipUpdateTransform && !options.worldState &&
        pmjsPixiRenderPreflight.usesGuestMapTransforms(stage);
      var plan = !skipUpdateTransform && !localTransforms && !guestMapTransforms &&
        options.worldState !== 'pixi' && pmjsPixiRenderPreflight.transformPlan(stage);
      nativeSceneUsePixiWorldState = !!skipUpdateTransform || !localTransforms &&
        (!!plan || options.worldState === 'pixi' || typeof stage.updateTransform === 'function');
      nativeSceneTransformsPrepared = nativeSceneUsePixiWorldState;
      nativeSceneScreen = options.screen === true && nativeSceneUsePixiWorldState &&
        !skipUpdateTransform && nativeSceneRootTransform === nativeIdentityTransform;
      if (nativeSceneScreen) nativeScreenPass++;
      if (!skipUpdateTransform && !localTransforms) {
        if (plan) PMJS.pixi4.scenePreparation.transforms(plan, stage);
        else if (typeof stage.updateTransform === 'function') stage.updateTransform();
      }
      if (!nativeSceneTransformsPrepared && typeof prepareNativeMvWindowTransforms === 'function') {
        prepareNativeMvWindowTransforms(stage);
      }
      if (parentReplaced) {
        stage.parent = parent;
        parentReplaced = false;
      }
      if (PMJS.mv && PMJS.mv.pictureLayerCache) {
        PMJS.mv.pictureLayerCache.prepare(stage, nativeSceneRenderer);
      }
      if (bindTarget) bindTarget();
      submitNativeScene(stage, backgroundColor);
      var state = nativeStageRenderState(stage);
      state.renders++;
      state.worldState = localTransforms ? 'local' : nativeSceneUsePixiWorldState ? 'pixi' : 'native';
      state.skipUpdateTransform = !!skipUpdateTransform;
      state.transformTraversal = skipUpdateTransform ? 'prepared' : localTransforms ? 'local' :
        plan ? 'plan' : guestMapTransforms ? 'guest-map' : 'guest';
    }
  } catch (error) {
    renderNativeStage._ready = false;
    throw error;
  } finally {
    nativeSceneScreen = previousContext.screen;
    nativeSceneUsePixiWorldState = previousContext.worldState;
    nativeSceneTransformsPrepared = previousContext.prepared;
    nativeSceneRootTransform = previousContext.root;
    nativeSceneRootUsesWorldTransform = previousContext.usesWorld;
    nativeSceneFilterResolution = previousContext.resolution;
    nativeSceneRoundPixels = previousContext.roundPixels;
    nativeScenePlainSpriteSegments = previousContext.plainSpriteSegments;
    nativeSceneRenderer = previousContext.renderer;
    if (parentWorld.a !== previousParentWorld.a || parentWorld.b !== previousParentWorld.b ||
        parentWorld.c !== previousParentWorld.c || parentWorld.d !== previousParentWorld.d ||
        parentWorld.tx !== previousParentWorld.tx || parentWorld.ty !== previousParentWorld.ty) {
      nativeTransformParent.transform._worldID++;
    }
    Object.assign(parentWorld, previousParentWorld);
    if (parentReplaced) stage.parent = parent;
  }
  renderNativeStage._ready = true;
  renderNativeStage._framesTotal = (renderNativeStage._framesTotal || 0) + 1;
  if (nativeRenderHitCount() > renderHitsBefore) {
    renderNativeStage._framesDegraded = (renderNativeStage._framesDegraded || 0) + 1;
  }
}
