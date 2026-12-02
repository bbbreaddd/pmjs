'use strict';

(function() {
  var errorView = null;
  var lastInput = null;

  function targetGraphics() {
    return typeof Graphics !== 'undefined' ? Graphics : null;
  }

  function syncPresentation(graphics) {
    if (graphics && graphics._renderer &&
        typeof graphics._renderer._pmjsSyncPresentation === 'function') {
      graphics._renderer._pmjsSyncPresentation();
    }
  }

  function paintErrorOverlay(graphics, force) {
    if (!graphics || !errorView) return;
    var canvas = graphics._upperCanvas;
    if (!canvas || typeof canvas.getContext !== 'function') return;
    var width = Math.max(1, Number(graphics.width) || canvas.width || 1);
    var height = Math.max(1, Number(graphics.height) || canvas.height || 1);
    var retryButton = errorView.kind === 'loading';
    var key = [errorView.kind, errorView.text, width, height, retryButton ? '1' : '0'].join('\0');
    if (!force && errorView.canvas === canvas && errorView.paintedKey === key) {
      if (canvas.style && canvas.style.opacity !== 1) {
        canvas.style.opacity = 1;
        syncPresentation(graphics);
      }
      return;
    }
    errorView.button = PMJS.rpgmaker.paintErrorCanvas(canvas, width, height, errorView.text, {
      font: '20px GameFont, sans-serif',
      bottomReserve: retryButton ? 80 : undefined,
      retryButton: retryButton
    });
    errorView.canvas = canvas;
    errorView.paintedKey = key;
    if (canvas.style) canvas.style.opacity = 1;
    syncPresentation(graphics);
  }

  function safePaintErrorOverlay(graphics, force) {
    try {
      paintErrorOverlay(graphics, force);
    } catch (error) {
      console.error('[pmjs] mv error overlay paint failed:', error);
    }
  }

  function findRetryButton(graphics) {
    var children = graphics && graphics._errorPrinter && graphics._errorPrinter.children;
    if (!Array.isArray(children)) return null;
    for (var i = children.length - 1; i >= 0; i--) {
      var child = children[i];
      if (!child) continue;
      if (child.tagName === 'BUTTON' || typeof child.onmousedown === 'function' ||
          typeof child.ontouchstart === 'function' || typeof child.onclick === 'function') {
        return child;
      }
    }
    return null;
  }

  function retryLoadingError() {
    if (!errorView || errorView.kind !== 'loading') return false;
    var button = findRetryButton(targetGraphics());
    if (button) {
      var handler = button.onmousedown || button.ontouchstart || button.onclick;
      if (typeof handler === 'function') {
        handler.call(button, { stopPropagation: function() {} });
        return true;
      }
    }
    if (typeof ResourceHandler !== 'undefined' && typeof ResourceHandler.retry === 'function') {
      ResourceHandler.retry();
      return true;
    }
    return false;
  }

  function pointerToCanvas(graphics, event) {
    if (!event) return null;
    var px = Number.isFinite(event.pageX) ? event.pageX : event.clientX;
    var py = Number.isFinite(event.pageY) ? event.pageY : event.clientY;
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    if (graphics && typeof graphics.pageToCanvasX === 'function' &&
        typeof graphics.pageToCanvasY === 'function') {
      return { x: graphics.pageToCanvasX(px), y: graphics.pageToCanvasY(py) };
    }
    var ref = graphics && (graphics._upperCanvas || graphics._canvas);
    if (ref && typeof ref.getBoundingClientRect === 'function') {
      var rect = ref.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        var gw = Number(graphics.width) || ref.width || rect.width;
        var gh = Number(graphics.height) || ref.height || rect.height;
        return {
          x: (px - rect.left) * gw / rect.width,
          y: (py - rect.top) * gh / rect.height
        };
      }
    }
    return { x: px, y: py };
  }

  function installRetryInputs() {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      function onPointer(event) {
        if (!errorView || errorView.kind !== 'loading' || !errorView.button) return;
        if (event && event.button !== undefined && event.button !== 0) return;
        var point = pointerToCanvas(targetGraphics(), event.changedTouches ? event.changedTouches[0] : event);
        var button = errorView.button;
        if (point && point.x >= button.x && point.y >= button.y &&
            point.x < button.x + button.width && point.y < button.y + button.height) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          if (typeof event.stopPropagation === 'function') event.stopPropagation();
          retryLoadingError();
        }
      }
      document.addEventListener('mousedown', onPointer);
      document.addEventListener('touchstart', onPointer);
      document.addEventListener('keydown', function(event) {
        if (!errorView || errorView.kind !== 'loading') return;
        if (event && !event.repeat && (event.keyCode === 13 || event.keyCode === 32)) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          retryLoadingError();
        }
      });
    }
    if (typeof PMJS !== 'undefined' && PMJS.web && PMJS.web.input &&
        typeof PMJS.web.input.addEventListener === 'function') {
      PMJS.web.input.addEventListener('snapshot', function(event) {
        var input = event && event.snapshot;
        if (!input || input === lastInput) return;
        lastInput = input;
        if (input.windowFocused !== false && errorView && errorView.kind === 'loading' &&
            (input.gamepads || []).some(function(pad) {
              return (pad.buttonsPressed || []).some(function(button) {
                return typeof Input !== 'undefined' && Input.gamepadMapper &&
                  Input.gamepadMapper[button] === 'ok';
              });
            })) {
          retryLoadingError();
        }
      });
    }
  }

  installRetryInputs();

  function wrapErrorMethod(method, buildError) {
    PMJS.methods.wrap({
      key: 'mv.graphics.' + method,
      id: 'pmjs-mv.graphics.' + method,
      getTarget: targetGraphics,
      method: method,
      wrap: function(original) {
        return function() {
          var info = null;
          try {
            info = buildError.apply(this, arguments);
          } catch (_) {}
          if (info) console.error('[pmjs] Graphics.' + method + ' ' + info.log);
          try {
            return original.apply(this, arguments);
          } finally {
            if (info) {
              errorView = { kind: info.kind, text: info.display, button: null, paintedKey: null };
              safePaintErrorOverlay(this, true);
            }
          }
        };
      }
    });
  }

  wrapErrorMethod('printError', function(name, message) {
    var headline = String(name || 'Error') + ': ' + String(message || '');
    return { kind: 'fatal', log: headline, display: headline };
  });

  wrapErrorMethod('printFullError', function(name, message, stack) {
    var headline = String(name || 'Error') + ': ' + String(message || '');
    return { kind: 'fatal', log: headline, display: stack ? headline + '\n' + String(stack) : headline };
  });

  wrapErrorMethod('printLoadingError', function(url) {
    if (this._errorShowed || (errorView && errorView.kind === 'fatal')) return null;
    var detail = 'Failed to load: ' + String(url || '');
    return { kind: 'loading', log: detail, display: 'Loading Error\n' + detail };
  });

  PMJS.methods.wrap({
    key: 'mv.graphics.eraseLoadingError',
    id: 'pmjs-mv.graphics.eraseLoadingError',
    getTarget: targetGraphics,
    method: 'eraseLoadingError',
    wrap: function(original) {
      return function() {
        var wasLoadingError = !!(errorView && errorView.kind === 'loading');
        var result = original.apply(this, arguments);
        if (wasLoadingError && !this._errorShowed) {
          errorView = null;
          try {
            if (this._upperCanvas && this._upperCanvas.style) this._upperCanvas.style.opacity = 0;
            syncPresentation(this);
            if (typeof this._clearUpperCanvas === 'function') this._clearUpperCanvas();
          } catch (error) {
            console.error('[pmjs] mv error overlay cleanup failed:', error);
          }
        }
        return result;
      };
    }
  });

  PMJS.methods.wrap({
    key: 'mv.graphics._updateUpperCanvas',
    id: 'pmjs-mv.graphics._updateUpperCanvas',
    getTarget: targetGraphics,
    method: '_updateUpperCanvas',
    wrap: function(original) {
      return function() {
        var result = original.apply(this, arguments);
        if (errorView !== null) safePaintErrorOverlay(this, true);
        return result;
      };
    }
  });

  PMJS.methods.wrap({
    key: 'mv.graphics._paintUpperCanvas',
    id: 'pmjs-mv.graphics._paintUpperCanvas',
    getTarget: targetGraphics,
    method: '_paintUpperCanvas',
    wrap: function(original) {
      return function() {
        if (errorView !== null) {
          safePaintErrorOverlay(this, false);
          return undefined;
        }
        return original.apply(this, arguments);
      };
    }
  });
})();
