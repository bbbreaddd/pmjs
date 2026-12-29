'use strict';

(function() {
  if (globalThis.PMJS && PMJS.optimizations && typeof PMJS.optimizations.register === 'function') {
    PMJS.optimizations.register({ id: 'scene.duplicate-sprites', owner: 'pmjs-render',
      fallback: 'draw every repeated sprite command' });
    if (typeof NativeHost.render.setDuplicateSpriteCulling !== 'function') {
      PMJS.optimizations.refuse('scene.duplicate-sprites', 'native sprite culling unavailable');
    }
  }
  function createRenderer(options) {
    options = Object.assign({
      width: 800,
      height: 600,
      resolution: 1,
      backgroundColor: 0,
      transparent: false,
      clearBeforeRender: true,
      autoDensity: false
    }, options || {});
    if (PIXI.settings && NativeHost.render.configurePixiFragmentPrecision) {
      NativeHost.render.configurePixiFragmentPrecision(PIXI.settings.PRECISION_FRAGMENT);
    }
    var resolution = Math.max(0.000001, Number(options.resolution) || 1);
    function releaseTargetImage(target) {
      if (!target.__pmjsPixi5Image) return;
      releaseNativeResource(target.__pmjsPixi5Image, 'image');
      delete target.__pmjsPixi5Image;
    }
    function renderTextureCanvas(renderTexture) {
      var base = renderTexture && renderTexture.baseTexture;
      if (!base) throw new Error('native RenderTexture has no base texture');
      var targetResolution = Math.max(0.000001,
        Number(base.resolution) || 1);
      var targetWidth = Math.max(1, Math.ceil(base.width * targetResolution));
      var targetHeight = Math.max(1, Math.ceil(base.height * targetResolution));
      var target = base.__pmjsPixi5RenderCanvas;
      if (!target) {
        target = base.__pmjsPixi5RenderCanvas = new CanvasElement();
        target._pmjsNativeTextureSource = function() {
          return target.__pmjsPixi5Image || target._ensureNativeCanvas();
        };
        if (typeof base.once === 'function') {
          base.once('dispose', function() {
            releaseTargetImage(target);
            if (typeof target._releaseNativeCanvas === 'function') target._releaseNativeCanvas();
            delete base.__pmjsPixi5RenderCanvas;
          });
        }
      }
      if (target.width !== targetWidth || target.height !== targetHeight) releaseTargetImage(target);
      if (target.width !== targetWidth) target.width = targetWidth;
      if (target.height !== targetHeight) target.height = targetHeight;
      return target;
    }

    var renderer = {
      type: PIXI.RENDERER_TYPE.WEBGL,
      options: options,
      view: options.view || document.createElement('canvas'),
      resolution: resolution,
      screen: new PIXI.Rectangle(0, 0, 0, 0),
      width: 0,
      height: 0,
      backgroundColor: Number(options.backgroundColor) >>> 0 & 0xffffff,
      transparent: !!options.transparent,
      clearBeforeRender: options.clearBeforeRender !== false,
      roundPixels: !!options.roundPixels,
      gl: {
        isContextLost: function() { return false; },
        flush: function() {}
      },
      render: function(stage, renderTexture, clear, transform, skipUpdateTransform) {
        if (!stage) return;
        this.renderingToScreen = !renderTexture;
        if (typeof this.emit === 'function') this.emit('prerender');
        var prepared = PMJS.pixi5.prepareRender(this, stage,
          !!(renderTexture || transform || skipUpdateTransform));
        var shouldClear = clear === undefined ? this.clearBeforeRender : !!clear;
        var targetResolution = renderTexture ? Math.max(0.000001,
          Number(renderTexture.baseTexture.resolution) || 1) : this.resolution;
        var projection = transform ? [transform.a, transform.b, transform.c, transform.d,
          transform.tx * targetResolution, transform.ty * targetResolution] : [1, 0, 0, 1, 0, 0];
        if (!projection.every(Number.isFinite)) throw new Error('Pixi scene projection must be finite');
        if (renderTexture) {
          var target = renderTextureCanvas(renderTexture);
          try {
            NativeHost.render.setRenderTargetSize(target.width, target.height);
            globalThis.pmjsPixi5RenderScene(stage, null, targetResolution,
              { width: renderTexture.baseTexture.width, height: renderTexture.baseTexture.height }, this,
              skipUpdateTransform, projection);
            var image = NativeHost.render.renderToCanvas(target._ensureNativeCanvas().handle,
              shouldClear, true, target.__pmjsPixi5Image ? target.__pmjsPixi5Image.handle : 0);
            releaseTargetImage(target);
            // Keep premultiplied texels: packed sprite RGB can exceed its alpha.
            target.__pmjsPixi5Image = trackNativeResource(image, 'image');
            if (typeof target._pmjsContentChanged === 'function') {
              target._pmjsContentChanged();
            }
          } finally {
            NativeHost.render.setScreenRenderSize(this.width, this.height);
          }
          if (typeof this.emit === 'function') this.emit('postrender');
          return;
        }
        NativeHost.render.setScreenRenderSize(this.width, this.height);
        if (shouldClear) {
          NativeHost.render.setClearColor(0, 0, 0, this.transparent ? 0 : 1);
        }
        var background = shouldClear && !this.transparent ?
          this.backgroundColor : null;
        globalThis.pmjsPixi5RenderScene(stage, background, this.resolution, this.screen, this,
          skipUpdateTransform, projection, prepared);
        NativeHost.render.setClearBeforeRender(shouldClear);
        if (typeof this.emit === 'function') this.emit('postrender');
      },
      resize: function(width, height) {
        this.screen.width = Math.max(0, Number(width) || 0);
        this.screen.height = Math.max(0, Number(height) || 0);
        this.width = Math.max(1, Math.floor(this.screen.width * this.resolution));
        this.height = Math.max(1, Math.floor(this.screen.height * this.resolution));
        this.view.width = this.width;
        this.view.height = this.height;
        if (options.autoDensity && this.view.style) {
          this.view.style.width = this.screen.width + 'px';
          this.view.style.height = this.screen.height + 'px';
        }
        NativeHost.render.setScreenRenderSize(this.width, this.height);
      },
      destroy: function(removeView) {
        PMJS.pixi5.releaseRenderer(this);
        if (removeView && this.view && this.view.parentNode) {
          this.view.parentNode.removeChild(this.view);
        }
        this.view = null;
      }
    };
    renderer.extract = {
      renderer: renderer,
      canvas: function(target) {
        if (target && !target.baseTexture) {
          var temporary = renderer.generateTexture(target);
          try { return this.canvas(temporary); }
          finally { temporary.destroy(true); }
        }
        var capture = new CanvasElement();
        if (target) {
          var backing = renderTextureCanvas(target);
          var frame = target.frame || target.baseTexture;
          var scale = Number(target.baseTexture.resolution) || 1;
          capture.width = Math.floor(frame.width * scale + 1e-4);
          capture.height = Math.floor(frame.height * scale + 1e-4);
          capture.getContext('2d').drawImage(backing,
            Math.trunc((frame.x || 0) * scale), Math.trunc((frame.y || 0) * scale),
            capture.width, capture.height, 0, 0, capture.width, capture.height);
          return capture;
        }
        capture.width = renderer.width;
        capture.height = renderer.height;
        capture._nativeCanvas = trackNativeResource(NativeHost.canvas.captureScene(), 'canvas');
        if (typeof capture._pmjsContentChanged === 'function') {
          capture._pmjsContentChanged();
        }
        return capture;
      }
    };
    if (PIXI.utils && typeof PIXI.utils.EventEmitter === 'function') {
      PIXI.utils.EventEmitter.call(renderer);
      Object.setPrototypeOf(renderer, NativeRenderer.prototype);
    }
    renderer.resize(options.width, options.height);
    return renderer;
  }

  var OriginalRenderer = PIXI.Renderer;
  function NativeRenderer(options) {
    var renderer = createRenderer(options);
    if (Object.setPrototypeOf && OriginalRenderer && OriginalRenderer.prototype) {
      Object.setPrototypeOf(renderer, NativeRenderer.prototype);
    }
    return renderer;
  }
  if (OriginalRenderer && OriginalRenderer.prototype) {
    NativeRenderer.prototype = Object.create(OriginalRenderer.prototype);
    NativeRenderer.prototype.constructor = NativeRenderer;
    Object.setPrototypeOf(NativeRenderer, OriginalRenderer);
  }
  NativeRenderer.create = createRenderer;

  var OriginalApplication = PIXI.Application;
  function NativeApplication(options) {
    options = Object.assign({ forceCanvas: false }, options || {});
    this.renderer = createRenderer(options);
    this.stage = new PIXI.Container();
    OriginalApplication._plugins.forEach(function(plugin) {
      plugin.init.call(this, options);
    }, this);
  }
  NativeApplication.prototype = Object.create(OriginalApplication.prototype);
  NativeApplication.prototype.constructor = NativeApplication;
  Object.setPrototypeOf(NativeApplication, OriginalApplication);
  NativeApplication._plugins = OriginalApplication._plugins;

  PIXI.Renderer = NativeRenderer;
  PIXI.autoDetectRenderer = createRenderer;
  PIXI.Application = NativeApplication;
})();
