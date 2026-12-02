'use strict';

(function() {
  globalThis.PMJS = globalThis.PMJS || {};
  PMJS.rpgmaker = PMJS.rpgmaker || {};
  var MAX_ERROR_TEXT_LENGTH = 4096;

  function boundErrorText(textValue) {
    var text = String(textValue || '');
    if (text.length > MAX_ERROR_TEXT_LENGTH) {
      return text.slice(0, MAX_ERROR_TEXT_LENGTH - 3) + '...';
    }
    return text;
  }

  PMJS.rpgmaker.paintErrorCanvas = function(canvas, width, height, textValue, options) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    options = options || {};
    width = Math.max(1, Number(width) || canvas.width || 1);
    height = Math.max(1, Number(height) || canvas.height || 1);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    var context = null;
    try {
      context = canvas.getContext('2d');
    } catch (_) {
      return null;
    }
    if (!context) return null;
    var canFallback = !!(PMJS.web && typeof PMJS.web.fallbackText === 'function');
    var fallback = false;
    try {
      context.clearRect(0, 0, width, height);
      context.fillStyle = 'rgba(0,0,0,0.9)';
      context.fillRect(0, 0, width, height);
      context.fillStyle = '#ffffff';
      context.font = options.font || '20px GameFont, sans-serif';
      context.textBaseline = 'top';
      try {
        context.measureText('Retry');
      } catch (_) {
        if (canFallback) fallback = true;
      }
    } catch (_) {
      return null;
    }
    function measure(value) {
      if (fallback) return value.length * 12;
      try {
        return context.measureText(value).width;
      } catch (_) {
        if (canFallback) fallback = true;
        return value.length * 12;
      }
    }
    function drawText(value, x, y) {
      if (!fallback) {
        try {
          context.fillText(value, x, y);
          return;
        } catch (_) {
          if (!canFallback) return;
          fallback = true;
        }
      }
      if (canFallback) {
        try {
          PMJS.web.fallbackText(context, value, x, y);
        } catch (_) {}
      }
    }
    function fitCount(rest, maxWidth) {
      if (rest.length <= 1 || measure(rest) <= maxWidth) return rest.length;
      var low = 1;
      var high = rest.length - 1;
      while (low < high) {
        var mid = Math.ceil((low + high) / 2);
        if (measure(rest.slice(0, mid)) <= maxWidth) low = mid;
        else high = mid - 1;
      }
      return low;
    }
    var margin = Math.min(24, width / 8);
    var maxLineWidth = Math.max(1, width - margin * 2);
    var y = margin;
    var bottomReserve = Number.isFinite(options.bottomReserve) ? options.bottomReserve : margin;
    var lines = boundErrorText(textValue).split('\n');
    for (var i = 0; i < lines.length && y < height - bottomReserve; i++) {
      var rest = lines[i];
      do {
        var count = fitCount(rest, maxLineWidth);
        drawText(rest.slice(0, count), margin, y);
        rest = rest.slice(count);
        y += 25;
      } while (rest && y < height - bottomReserve);
    }
    if (!options.retryButton) return null;
    var buttonWidth = Math.min(180, maxLineWidth);
    var buttonY = Math.max(margin, height - 64);
    var button = {
      x: (width - buttonWidth) / 2,
      y: buttonY,
      width: buttonWidth,
      height: 40
    };
    try {
      context.fillStyle = '#404040';
      context.fillRect(button.x, buttonY, buttonWidth, 40);
      context.fillStyle = '#ffffff';
      context.textAlign = 'center';
      if (fallback) drawText('Retry', width / 2 - measure('Retry') / 2, buttonY + 8);
      else drawText('Retry', width / 2, buttonY + 8);
      context.textAlign = 'start';
    } catch (_) {}
    return button;
  };
})();
