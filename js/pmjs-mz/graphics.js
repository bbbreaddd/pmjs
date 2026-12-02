'use strict';

(function() {
  var errorView = null;
  var lastInput = null;

  function retryButton() {
    var children = Graphics._errorPrinter && Graphics._errorPrinter.children || [];
    return children.find(function(child) { return child.id === 'retryButton'; });
  }

  function retry() {
    var button = errorView && retryButton();
    if (button) button.dispatchEvent({ type: 'click' });
  }

  function releaseError() {
    if (errorView && errorView.canvas) errorView.canvas._releaseNativeCanvas();
    errorView = null;
  }

  function paintError() {
    if (!errorView) return;
    var width = Graphics.width, height = Graphics.height;
    var canvas = errorView.canvas;
    if (!canvas) canvas = errorView.canvas = document.createElement('canvas');
    errorView.button = PMJS.rpgmaker.paintErrorCanvas(
      canvas, width, height, errorView.name + '\n' + errorView.message,
      {
        font: '20px rmmz-mainfont, GameFont, sans-serif',
        bottomReserve: 80,
        retryButton: !!retryButton()
      });
    errorView.width = width;
    errorView.height = height;
  }

  function updateLayers() {
    var canvas = Graphics._canvas;
    if (!canvas) return;
    if (errorView && (errorView.width !== Graphics.width || errorView.height !== Graphics.height)) paintError();
    PMJS.web.presentation.setLayers(canvas, typeof Video !== 'undefined' && Video._element,
      errorView && errorView.canvas);
    PMJS.web.presentation.setHitRegion(errorView && retryButton(), canvas,
      errorView && errorView.button);
  }

  function updatePresentation() {
    updateLayers();
    PMJS.web.presentation.sync();
  }

  PMJS.mz = PMJS.mz || {};
  PMJS.mz.graphics = PMJS.mz.graphics || {};
  PMJS.mz.graphics.updatePresentation = updatePresentation;

  PMJS.web.input.addEventListener('snapshot', function(event) {
    updateLayers();
    var input = event.snapshot;
    if (input === lastInput) return;
    lastInput = input;
    if (input.windowFocused !== false && errorView && (input.gamepads || []).some(function(pad) {
      return (pad.buttonsPressed || []).some(function(button) {
        return typeof Input !== 'undefined' && Input.gamepadMapper[button] === 'ok';
      });
    })) retry();
  });

  document.addEventListener('keydown', function(event) {
    if (errorView && !event.repeat && (event.keyCode === 13 || event.keyCode === 32)) {
      event.preventDefault();
      retry();
    }
  });

  ['printError', 'showRetryButton', 'eraseError'].forEach(function(method) {
    PMJS.methods.wrap({ key: 'mz.graphics.' + method, id: 'pmjs-mz.graphics.' + method, getTarget: function() { return Graphics; },
      method: method, wrap: function(original) { return function(name, message) {
        if (method === 'printError') {
          console.error('[pmjs] Graphics.printError ' + String(name || '') + ': ' + String(message || ''));
        }
        try {
          return original.apply(this, arguments);
        } finally {
          try {
            if (method === 'printError') {
              releaseError();
              errorView = { name: String(name || ''), message: String(message || '') };
            } else if (method === 'eraseError') releaseError();
            paintError();
            updatePresentation();
          } catch (error) {
            console.error('[pmjs] mz error overlay failed:', error);
          }
        }
      }; } });
  });
})();
