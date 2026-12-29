PMJS.mv = PMJS.mv || {};
PMJS.mv.pictureLayerCache = (function() {
  var current = null;
  var capturing = false;
  var counters = { captures: 0, hits: 0, invalidations: 0, fallbacks: 0, failures: 0,
    rowScans: 0, splitFrames: 0 };
  function release(state) {
    if (state && state.owned) {
      var transform = Object.getOwnPropertyDescriptor(state.node, 'updateTransform');
      var render = Object.getOwnPropertyDescriptor(state.node, 'renderWebGL');
      var bounds = state.boundsMethods.map(function(method) {
        return Object.getOwnPropertyDescriptor(state.node, method.name);
      });
      state.node.cacheAsBitmap = false;
      if (transform && transform.value !== state.transform) {
        Object.defineProperty(state.node, 'updateTransform', transform);
      } else if (!state.transformOwn || !transform) delete state.node.updateTransform;
      if (render && render.value !== state.node._renderCachedWebGL) {
        Object.defineProperty(state.node, 'renderWebGL', render);
      } else if (!state.renderOwn || !render) delete state.node.renderWebGL;
      state.boundsMethods.forEach(function(method, index) {
        var descriptor = bounds[index];
        if (descriptor && descriptor.value !== method.original) {
          Object.defineProperty(state.node, method.name, descriptor);
        } else if (!method.own || !descriptor) delete state.node[method.name];
      });
      state.owned = false;
      state.rows = null;
      counters.invalidations++;
    }
  }
  function equal(left, right) {
    return left && right && left.length === right.length &&
      left.every(function(value, index) { return value === right[index]; });
  }
  function equalPrefix(left, right, count) {
    var length = left && left.ends[count - 1];
    if (length === undefined || !right || length !== right.ends[count - 1]) return false;
    for (var index = 0; index < length; index++) if (left[index] !== right[index]) return false;
    return true;
  }
  function rectangle(values, offset, rect) {
    values[offset++] = rect && rect.x;
    values[offset++] = rect && rect.y;
    values[offset++] = rect && rect.width;
    values[offset++] = rect && rect.height;
    return offset;
  }
  function ordinaryWorldState(node) {
    var local = node.transform.localTransform, world = node.worldTransform;
    var parent = node.parent && node.parent.worldTransform;
    if (!world || !local) return false;
    if (node.worldAlpha !== node.alpha * (node.parent ? node.parent.worldAlpha : 1)) return false;
    if (!parent) return world.a === local.a && world.b === local.b &&
      world.c === local.c && world.d === local.d && world.tx === local.tx && world.ty === local.ty;
    return world.a === local.a * parent.a + local.b * parent.c &&
      world.b === local.a * parent.b + local.b * parent.d &&
      world.c === local.c * parent.a + local.d * parent.c &&
      world.d === local.c * parent.b + local.d * parent.d &&
      world.tx === local.tx * parent.a + local.ty * parent.c + parent.tx &&
      world.ty === local.tx * parent.b + local.ty * parent.d + parent.ty;
  }
  function signature(node, renderer, state) {
    if (node.constructor !== Sprite || node.bitmap || node.alpha !== 1 ||
        node.worldAlpha !== 1 || !ordinaryWorldState(node) ||
        node.texture && node.texture.baseTexture && node.texture.baseTexture.source ||
        node.mask || node._filters || node.shader || node.blendMode ||
        node._cacheAsBitmap && !state.owned) return null;
    for (var ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor.alpha !== 1) return null;
    }
    var layerProducer = pmjsPixiRenderPreflight.producer(node);
    if (state.owned && node.renderWebGL !== node._renderCachedWebGL ||
        (state.owned ? node._cacheData.originalRenderWebGL : node.renderWebGL) !==
        layerProducer.renderWebGL || Sprite.prototype.renderWebGL !== layerProducer.renderWebGL ||
        node._renderWebGL !== layerProducer._renderWebGL) return null;
    // Keep the write buffer separate from the previous frame and captured prefix.
    var values = state.spare || [];
    state.spare = null;
    values[0] = renderer.resolution;
    values[1] = renderer.roundPixels;
    values[2] = node._openness;
    var offset = 3;
    if (!values.ends) values.ends = new Array(node.children.length);
    values.firstEligible = Infinity;
    var area = 0, images = 0;
    for (var index = 0; index < node.children.length; index++) {
      var child = node.children[index];
      values[offset++] = child;
      values[offset++] = child.visible;
      values[offset++] = child.renderable;
      values[offset++] = child.alpha;
      if (!child.visible || !child.renderable || child.alpha <= 0) {
        values.ends[index] = offset;
        continue;
      }
      if (!ordinaryWorldState(child) || child.children.length || child.mask || child._filters || child.shader ||
          child.blendMode || child._cacheAsBitmap ||
          child.pluginName !== 'sprite' && child.pluginName !== 'picture') break;
      var producer = pmjsPixiRenderPreflight.producer(child);
      if (producer.filterAccess !== 'backing' ||
          pmjsPixiRenderPreflight.unsupportedMethod(child, producer)) break;
      var tone = child._colorTone, blend = child._blendColor;
      if (tone && tone.some(function(value) { return value !== 0; }) ||
          blend && blend[3]) break;
      var texture = child.texture, base = texture && texture.baseTexture;
      var frame = texture && texture._frame, source = base && base.source;
      if (!source && frame && !frame.width && !frame.height) {
        values.ends[index] = offset;
        continue;
      }
      // Canvas and video contents need a different invalidation contract.
      if (!(source instanceof NativeImage) || !source._nativeImage || source._nativeCanvas ||
          typeof source.getContext === 'function' || !frame ||
          frame.width <= 0 || frame.height <= 0 || texture.rotate) break;
      var image = nativeTextureSource(source);
      if (!image) break;
      if (child.bitmap) child.bitmap.touch();
      renderer.bindTexture(base);
      var transform = child.transform.localTransform;
      values[offset++] = child;
      values[offset++] = child.alpha;
      values[offset++] = child.tint;
      values[offset++] = child._openness;
      values[offset++] = texture;
      values[offset++] = texture._updateID;
      values[offset++] = base;
      values[offset++] = base._updateID;
      values[offset++] = base.scaleMode;
      values[offset++] = base.resolution;
      values[offset++] = source;
      values[offset++] = image.handle;
      values[offset++] = transform.a;
      values[offset++] = transform.b;
      values[offset++] = transform.c;
      values[offset++] = transform.d;
      values[offset++] = transform.tx;
      values[offset++] = transform.ty;
      values[offset++] = child.anchor.x;
      values[offset++] = child.anchor.y;
      offset = rectangle(values, offset, frame);
      offset = rectangle(values, offset, texture.orig);
      offset = rectangle(values, offset, texture.trim);
      area += frame.width * frame.height; images++;
      if (values.firstEligible === Infinity && images >= 2 &&
          area >= renderer.screen.width * renderer.screen.height) values.firstEligible = index;
      values.ends[index] = offset;
    }
    values.length = offset;
    values.ends.length = index;
    return values;
  }
  function prepare(stage, renderer) {
    if (capturing || !renderer || !renderer.renderingToScreen) return;
    var node = stage && stage._spriteset && stage._spriteset._pictureContainer;
    if (current && current.node !== node) { release(current); current = null; }
    if (!node || !node.visible || !node.renderable || renderer.resolution !== 1) return;
    var state = current || (current = { node: node, owned: false, signature: null, stable: [] });
    if (state.owned && !node._cacheAsBitmap) state.owned = false;
    var next = signature(node, renderer, state);
    var previous = state.signature;
    state.signature = next;
    state.spare = next && previous !== state.captured ? previous : null;
    if (state.owned && equalPrefix(state.captured, next, state.count)) {
      counters.hits++; return;
    }
    release(state);
    if (!next) { state.stable = []; state.failed = false; counters.fallbacks++; return; }
    if (state.failed && !equal(previous, next)) state.failed = false;
    var matched = 0, count = 0;
    var stable = state.stable;
    stable.length = next.ends.length;
    for (var index = 0; index < next.ends.length; index++) {
      var end = next.ends[index];
      if (!previous || previous.ends[index] !== end) {
        stable[index] = 0;
        continue;
      }
      while (matched < end && previous[matched] === next[matched]) matched++;
      stable[index] = matched === end ? (stable[index] || 0) + 1 : 0;
      if (index >= next.firstEligible && stable[index] >= 8) count = index + 1;
    }
    if (state.failed || !count) return;
    var children = node.children;
    node.children = children.slice(0, count);
    var bounds;
    try { bounds = node.getLocalBounds(); }
    finally { node.children = children; }
    if (bounds.width <= 0 || bounds.height <= 0 || bounds.width > 2048 ||
        bounds.height > 2048 || bounds.width * bounds.height * 4 > 8 * 1024 * 1024) return;
    state.transformOwn = Object.prototype.hasOwnProperty.call(node, 'updateTransform');
    state.renderOwn = Object.prototype.hasOwnProperty.call(node, 'renderWebGL');
    state.transform = node.updateTransform;
    state.boundsMethods = ['_calculateBounds', 'getLocalBounds'].map(function(name) {
      return { name: name, original: node[name], own: Object.prototype.hasOwnProperty.call(node, name) };
    });
    state.count = count; state.captured = next;
    node.cacheAsBitmap = true;
    state.owned = true;
    capturing = true;
    node.__pmjsBuildingBitmapCache = true;
    try {
      node.children = children.slice(0, count);
      node._initCachedDisplayObject(renderer);
      state.rows = null;
      // Keep guest transform callbacks running even while the pixels are reused.
      node.updateTransform = node._cacheData.originalUpdateTransform;
      if (!state.transformOwn) delete node.updateTransform;
      state.boundsMethods.forEach(function(method) {
        node[method.name] = method.original;
        if (!method.own) delete node[method.name];
      });
      counters.captures++;
    } catch (error) {
      var id = node._cacheData && node._cacheData.textureCacheId;
      var texture = id && PIXI.utils.TextureCache[id];
      var partial = !node._cacheData.sprite;
      release(state);
      if (partial && texture) texture.destroy(true);
      state.failed = true; counters.failures++;
    } finally {
      node.children = children;
      // Snapshot bounds preparation temporarily normalizes descendant world state.
      if (node.parent) node.updateTransform();
      capturing = false;
      node.__pmjsBuildingBitmapCache = false;
    }
  }
  function snapshotGap(state, renderer) {
    var sprite = state.node._cacheData.sprite;
    if (!sprite || sprite.constructor !== PIXI.Sprite || sprite.blendMode || sprite.pluginName !== 'sprite' ||
        !nativePlainSpriteBinding(sprite)) return;
    var texture = sprite.texture, base = texture.baseTexture, frame = texture._frame;
    var image = base.source && base.source._renderImage;
    if (!image || !frame || image.width !== renderer.width || image.height <= renderer.height ||
        base.resolution !== 1 || base.scaleMode !== PIXI.SCALE_MODES.NEAREST ||
        !base.__pmjsPremultiplied || texture.rotate || texture.trim || texture.__pmjsStandaloneBitmapRegion ||
        frame.x || frame.y || frame.width !== image.width || frame.height !== image.height ||
        nativeTextureSource(base.source) !== image) return;

    sprite.calculateVertices();
    var v = sprite.vertexData, top = v[1], bottom = top + image.height;
    if (!Number.isInteger(top) || v[0] !== 0 || v[2] !== image.width || v[3] !== top ||
        v[4] !== image.width || v[5] !== bottom || v[6] !== 0 || v[7] !== bottom) return;
    // A new render replaces the native image. Cache negative scans as well.
    if (!state.rows || state.rows.image !== image) {
      counters.rowScans++;
      state.rows = { image: image, gap: NativeHost.images.longestEmptyRows(image.handle) };
    }
    var gap = state.rows.gap;
    if (!gap || gap.end - gap.start < renderer.height / 2) return;
    counters.splitFrames++;
    return gap;
  }
  function validate(node, renderer, screen) {
    // Earlier render producers can change a later layer after transform preparation.
    if (capturing || !current || current.node !== node || !current.owned) return false;
    var verified = signature(node, renderer, current);
    current.spare = verified;
    if (!equalPrefix(current.captured, verified, current.count)) {
      release(current); current.signature = null; current.stable = [];
      return false;
    }
    if (screen && renderer.renderingToScreen && renderer.resolution === 1) return snapshotGap(current, renderer);
  }
  return { prepare: prepare, validate: validate, release: function() { release(current); current = null; },
    tail: function(node) {
      return current && current.node === node && current.owned ? node.children.slice(current.count) : [];
    },
    diagnostics: function() { return Object.assign({ active: !!(current && current.owned),
      cachedChildren: current && current.owned ? current.count : 0 }, counters); } };
})();
