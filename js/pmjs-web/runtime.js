'use strict';

globalThis.window = globalThis;
globalThis.self = globalThis;
globalThis.top = globalThis;
globalThis.parent = globalThis;
globalThis.focus = function() {};
globalThis.PMJS = globalThis.PMJS || {};
PMJS.web = PMJS.web || {};
var nativeWindowState = { focused: true, visible: true };
globalThis.__pmjsUpdateWindowState = function(state, events) {
  if (!state || typeof state !== 'object') return;
  var resized = Number(state.width) > 0 && Number(state.height) > 0 &&
    (nativeWindowWidth !== Number(state.width) || nativeWindowHeight !== Number(state.height));
  if (Number(state.width) > 0) nativeWindowWidth = Number(state.width);
  if (Number(state.height) > 0) nativeWindowHeight = Number(state.height);
  if (resized && typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent({ type: 'resize', target: globalThis });
  }
  var wasVisible = nativeWindowState.visible;
  nativeWindowState.visible = state.visible !== false;
  // SDL can clear the held keys and regain focus in the same poll.
  if (events) for (var event of events) {
    if (event.type === 'blur' || event.type === 'focus') updateNativeFocus(event.type === 'focus');
  }
  updateNativeFocus(state.focused !== false);
  if (wasVisible !== nativeWindowState.visible && globalThis.document &&
      typeof globalThis.document.dispatchEvent === 'function') {
    globalThis.document.dispatchEvent({ type: 'visibilitychange', target: document });
  }
};
function updateNativeFocus(focused) {
  if (nativeWindowState.focused === focused) return;
  nativeWindowState.focused = focused;
  if (!focused) {
    pendingKeyReleases.length = 0;
    pendingPadReleases.length = 0;
    for (var padIndex = 0; padIndex < nativeGamepads.length; padIndex++) {
      var pad = nativeGamepads[padIndex];
      if (!pad) continue;
      for (var buttonIndex = 0; buttonIndex < pad.buttons.length; buttonIndex++) pad.buttons[buttonIndex]._value = 0;
      pad.axes = [0, 0, 0, 0];
    }
  }
  if (typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent({
      type: focused ? 'focus' : 'blur', target: globalThis
    });
  }
}
var nativeLogicalWidth = (globalThis.__pmjsGameInfo && Number(globalThis.__pmjsGameInfo.width)) ||
  Number(NativeHost.runtime.env('PMJS_GAME_WIDTH') || 640);
var nativeLogicalHeight = (globalThis.__pmjsGameInfo && Number(globalThis.__pmjsGameInfo.height)) ||
  Number(NativeHost.runtime.env('PMJS_GAME_HEIGHT') || 480);
function normalizeLogicalDimension(value) {
  var number = Number(value);
  if (!Number.isFinite(number) || number < 1 || number > 16384) {
    throw new RangeError('logical viewport dimensions must be between 1 and 16384');
  }
  return Math.floor(number);
}
globalThis.__pmjsCommitLogicalSize = function(width, height) {
  nativeLogicalWidth = normalizeLogicalDimension(width);
  nativeLogicalHeight = normalizeLogicalDimension(height);
  if (globalThis.__pmjsGameInfo) {
    globalThis.__pmjsGameInfo.width = nativeLogicalWidth;
    globalThis.__pmjsGameInfo.height = nativeLogicalHeight;
  }
};
globalThis.__pmjsSetWindowTitle = function(value) {
  var title = String(value);
  if (globalThis.__pmjsGameInfo) globalThis.__pmjsGameInfo.title = title;
  if (typeof NativeHost.runtime.setWindowTitle === 'function') {
    NativeHost.runtime.setWindowTitle(title);
  }
};
var nativeDisplayWidth = (globalThis.__pmjsGameInfo && Number(globalThis.__pmjsGameInfo.displayWidth)) ||
  (typeof NativeHost !== 'undefined' && NativeHost.runtime &&
   typeof NativeHost.runtime.displaySize === 'function' &&
   Number(NativeHost.runtime.displaySize().width)) ||
  Number(NativeHost.runtime.env('PMJS_SCREEN_WIDTH') || 640);
var nativeDisplayHeight = (globalThis.__pmjsGameInfo && Number(globalThis.__pmjsGameInfo.displayHeight)) ||
  (typeof NativeHost !== 'undefined' && NativeHost.runtime &&
   typeof NativeHost.runtime.displaySize === 'function' &&
   Number(NativeHost.runtime.displaySize().height)) ||
  Number(NativeHost.runtime.env('PMJS_SCREEN_HEIGHT') || 480);
var nativeWindowSize = typeof NativeHost.runtime.windowSize === 'function'
  ? NativeHost.runtime.windowSize()
  : { width: nativeDisplayWidth, height: nativeDisplayHeight };
var nativeWindowWidth = Number(nativeWindowSize.width) || nativeDisplayWidth;
var nativeWindowHeight = Number(nativeWindowSize.height) || nativeDisplayHeight;
var nativePlatform = typeof NativeHost.runtime.platform === 'function'
  ? NativeHost.runtime.platform() : { platform: 'linux', arch: 'unknown' };
globalThis.screen = {
  get width() {
    return nativeDisplayWidth;
  },
  get height() {
    return nativeDisplayHeight;
  },
  get availWidth() {
    return nativeDisplayWidth;
  },
  get availHeight() {
    return nativeDisplayHeight;
  }
};
Object.defineProperty(globalThis, 'innerWidth', {
  configurable: true,
  enumerable: true,
  get: function() {
    return nativeWindowWidth;
  }
});
Object.defineProperty(globalThis, 'innerHeight', {
  configurable: true,
  enumerable: true,
  get: function() {
    return nativeWindowHeight;
  }
});
globalThis.moveBy = function() {};
globalThis.moveTo = function() {};
globalThis.resizeBy = function() {};
globalThis.scrollBy = function() {};
globalThis.scrollTo = function() {};

function GamepadButton() { this._value = 0; }
Object.defineProperties(GamepadButton.prototype, {
  pressed: { get: function() { return this._value > 0.5; } },
  touched: { get: function() { return this._value > 0; } },
  value: { get: function() { return this._value; } }
});
globalThis.GamepadButton = GamepadButton;
var nativeGamepads = [];
var nativeGamepadExposed = false;
var nativeGamepadObserving = false;
var nativeGamepadExposurePending = false;
var pendingKeyReleases = [];
var pendingPadReleases = [];
var pendingGamepadRemovals = [];
PMJS.web.consumeGamepadRemovals = function() {
  var removals = pendingGamepadRemovals;
  pendingGamepadRemovals = [];
  return removals;
};
PMJS.web.observeGamepads = function() {
  nativeGamepadObserving = true;
};
function queueGamepadConnection(pad) {
  PMJS.tasks.enqueue(function() {
    if (pad.connected && nativeGamepads[pad.index] === pad) {
      globalThis.dispatchEvent({ type: 'gamepadconnected', gamepad: pad });
    }
  }, { errorMode: 'event' });
}
function exposeNativeGamepads() {
  if (nativeGamepadExposed || nativeGamepadExposurePending) return;
  nativeGamepadExposurePending = true;
  PMJS.tasks.enqueue(function() {
    nativeGamepadExposurePending = false;
    if (!nativeWindowState.focused || !nativeWindowState.visible) return;
    nativeGamepadExposed = true;
    nativeGamepads.forEach(function(pad) {
      if (pad && pad.connected) {
        globalThis.dispatchEvent({ type: 'gamepadconnected', gamepad: pad });
      }
    });
  }, { errorMode: 'event' });
}
function dispatchNativeKey(source) {
  if (!globalThis.document || typeof document.dispatchEvent !== 'function') return;
  var target = document.activeElement || document;
  if (source.text !== undefined) {
    if (typeof target._insertText === 'function') target._insertText(source.text);
    return;
  }
  var event = dispatchKeyEvent(target, source, source.down ? 'keydown' : 'keyup', 0);
  if (!source.down || event.defaultPrevented) return;
  if (!source.ctrl && !source.meta && !source.alt) {
    var character = source.key === 'Enter' ? 13 :
      source.key && source.key.length === 1 ? source.key.charCodeAt(0) : 0;
    if (character && dispatchKeyEvent(target, source, 'keypress', character).defaultPrevented) return;
  }
  if (typeof target._editKey === 'function') target._editKey(event);
}

function dispatchKeyEvent(target, source, type, charCode) {
  var event = { type: type, charCode: charCode,
    keyCode: charCode || source.keyCode, which: charCode || source.keyCode,
    code: source.code || '', key: source.key || '', repeat: !!source.repeat,
    altKey: !!source.alt, ctrlKey: !!source.ctrl, shiftKey: !!source.shift,
    metaKey: !!source.meta,
    getModifierState: function(name) { return name === 'CapsLock' && !!source.capsLock; },
    preventDefault: function() { this.defaultPrevented = true; },
    stopPropagation: function() { this._pmjsPropagationStopped = true; } };
  var current = target;
  while (current && current !== document && !event._pmjsPropagationStopped) {
    current.dispatchEvent(event); current = current.parentNode;
  }
  if (!event._pmjsPropagationStopped) document.dispatchEvent(event);
  return event;
}
var nativePointerDownTarget = null;
function dispatchNativePointer(source) {
  if (!globalThis.document) return;
  var target = PMJS.web.presentation ?
    PMJS.web.presentation.pointerTarget(source.x, source.y) : document;
  target = target || document;
  function dispatch(type) {
    var event = { type: type, target: target, bubbles: true,
      pageX: source.x, pageY: source.y, clientX: source.x, clientY: source.y,
      button: source.button || 0, buttons: source.buttons || 0,
      deltaX: source.deltaX || 0, deltaY: source.deltaY || 0, deltaMode: 0,
      preventDefault: function() { this.defaultPrevented = true; },
      stopPropagation: function() { this._pmjsPropagationStopped = true; } };
    var current = target;
    while (current && current !== document && !event._pmjsPropagationStopped) {
      current.dispatchEvent(event); current = current.parentNode;
    }
    if (!event._pmjsPropagationStopped) document.dispatchEvent(event);
  }
  if (source.type === 'mousedown' && source.button === 0) nativePointerDownTarget = target;
  dispatch(source.type);
  if (source.type === 'mouseup' && source.button === 0) {
    if (!source.cancelled && nativePointerDownTarget === target) dispatch('click');
    nativePointerDownTarget = null;
  }
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: {
  userAgent: 'pmjs native runtime',
  platform: nativePlatform.platform === 'linux'
    ? 'Linux ' + (nativePlatform.arch === 'x64' ? 'x86_64' : nativePlatform.arch)
    : nativePlatform.platform + ' ' + nativePlatform.arch,
  language: 'en-US',
  isCocoonJS: false,
  plugins: { namedItem: function() { return null; } },
  getGamepads: function() {
    PMJS.web.observeGamepads();
    return nativeGamepadExposed ? nativeGamepads.slice() : [];
  }
} });
globalThis.__pmjsReceiveInput = function(state) {
  if (!state) return;
  globalThis.__pmjsInputSnapshot = state;
  if (PMJS.web.presentation) PMJS.web.presentation.sync();
  (state.pointerEvents || []).forEach(dispatchNativePointer);
  var pads = state.gamepads || [];
  if (!nativeGamepadObserving) pads = [];
  var gamepadActive = nativeWindowState.focused && nativeWindowState.visible;
  var gamepadInteraction = false;
  for (var index = 0; index < nativeGamepads.length; index++) {
    var oldPad = nativeGamepads[index];
    if (oldPad && (!pads[index] || pads[index].connected === false ||
        pads[index].instance !== oldPad._instance)) {
      pendingPadReleases = pendingPadReleases.filter(function(release) { return release.pad !== oldPad; });
      oldPad.connected = false;
      for (var cleared = 0; cleared < oldPad.buttons.length; cleared++) oldPad.buttons[cleared]._value = 0;
      oldPad.axes = [0, 0, 0, 0];
      if (nativeGamepadExposed) {
        pendingGamepadRemovals.push(oldPad.index);
        PMJS.tasks.enqueue((function(removed) {
          return function() {
            globalThis.dispatchEvent({ type: 'gamepaddisconnected', gamepad: removed });
          };
        })(oldPad), { errorMode: 'event' });
      }
      nativeGamepads[index] = null;
    }
  }
  for (var i = 0; i < pads.length; i++) {
    var sourcePad = pads[i];
    if (!sourcePad || sourcePad.connected === false) {
      nativeGamepads[i] = null;
      continue;
    }
    var pad = nativeGamepads[i];
    if (!pad || pad._instance !== sourcePad.instance) {
      pad = { id: sourcePad.id, index: i, connected: true, mapping: 'standard',
        timestamp: 0, buttons: [], axes: [0, 0, 0, 0], _instance: sourcePad.instance,
        _neutralButtons: [], _neutralAxes: [] };
      for (var button = 0; button < 17; button++) pad.buttons.push(new GamepadButton());
      nativeGamepads[i] = pad;
      if (nativeGamepadExposed) queueGamepadConnection(pad);
    }
    pad.timestamp = Date.now();
    pad.axes = (sourcePad.axes || [0, 0, 0, 0]).slice();
    for (var axis = 0; axis < pad.axes.length; axis++) {
      if (!gamepadActive) pad.axes[axis] = 0;
      // A newly observed control must first report rest before it can interact.
      if (!pad._neutralAxes[axis]) {
        if (gamepadActive && Math.abs(pad.axes[axis]) < 0.1) pad._neutralAxes[axis] = true;
        else pad.axes[axis] = 0;
      }
      if (Math.abs(pad.axes[axis]) > 0.5) gamepadInteraction = true;
    }
    for (var j = 0; j < 17; j++) {
      var held = gamepadActive && sourcePad.buttonsDown.indexOf(j) >= 0;
      var edge = gamepadActive && sourcePad.buttonsPressed.indexOf(j) >= 0;
      if (!pad._neutralButtons[j]) {
        if (gamepadActive && !held && !edge) pad._neutralButtons[j] = true;
        else { held = false; edge = false; }
      }
      if (held || edge) gamepadInteraction = true;
      var pending = pendingPadReleases.some(function(release) {
        return release.pad === pad && release.button === j;
      });
      if (!nativeGamepadExposed && !held && !edge && !pending && pad.buttons[j].pressed) {
        pendingPadReleases.push({ pad: pad, button: j });
        pending = true;
      }
      if (held && pending) {
        pendingPadReleases = pendingPadReleases.filter(function(release) {
          return release.pad !== pad || release.button !== j;
        });
        pending = false;
      }
      pad.buttons[j]._value = held || edge || pending ? 1 : 0;
      if (edge && !held && !pending) pendingPadReleases.push({ pad: pad, button: j });
    }
  }
  nativeGamepads.length = pads.length;
  if (gamepadInteraction && gamepadActive) {
    exposeNativeGamepads();
  }
  var events = state.keyEvents || [];
  var pressed = state.keysPressed || [];
  var heldKeys = state.keysDown || [];
  pendingKeyReleases = pendingKeyReleases.filter(function(release) {
    return heldKeys.indexOf(release.keyCode) < 0;
  });
  for (var k = 0; k < events.length; k++) {
    var source = events[k];
    if (source.down) {
      pendingKeyReleases = pendingKeyReleases.filter(function(release) {
        return release.keyCode !== source.keyCode;
      });
    }
    if (!source.down && pressed.indexOf(source.keyCode) >= 0 &&
        heldKeys.indexOf(source.keyCode) < 0) pendingKeyReleases.push(source);
    else dispatchNativeKey(source);
  }
  var input = PMJS.web.input;
  if (input && (input.dispatchEvent !== pmjsDispatchEvent ||
      input._listeners.snapshot && input._listeners.snapshot.length ||
      typeof input.onsnapshot === 'function')) {
    input.dispatchEvent({ type: 'snapshot', snapshot: state });
  }
};
globalThis.__pmjsFinishInputStep = function() {
  for (var i = 0; i < pendingKeyReleases.length; i++) dispatchNativeKey(pendingKeyReleases[i]);
  pendingKeyReleases.length = 0;
  // A hidden controller's first tap is not consumed by an empty guest poll.
  if (!nativeGamepadExposed) return;
  for (var j = 0; j < pendingPadReleases.length; j++) {
    var release = pendingPadReleases[j];
    release.pad.buttons[release.button]._value = 0;
  }
  pendingPadReleases.length = 0;
};
globalThis.nw = { App: { argv: [] } };
globalThis.location = {
  href: 'file:///game/index.html',
  origin: 'file://',
  protocol: 'file:',
  pathname: '/game/index.html',
  search: ''
};
globalThis.performance = {
  now: function() { return NativeHost.runtime.now(); }
};
var nativeBootStarted = performance.now();
function nativeBootPhase(name) {
  if (NativeHost.runtime.env('PMJS_BOOT_DIAGNOSTICS') === '1') {
    console.log('[pmjs-boot] phase=' + name + ' elapsed_ms=' +
      Math.round(performance.now() - nativeBootStarted));
  }
}
function encodeUtf8(text) {
  var value = String(text);
  var bytes = [];
  for (var index = 0; index < value.length; index++) {
    var codePoint = value.charCodeAt(index);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      var low = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + low - 0xdc00;
        index++;
      } else {
        codePoint = 0xfffd;
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }
    if (codePoint <= 0x7f) bytes.push(codePoint);
    else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f));
    } else {
      bytes.push(0xf0 | (codePoint >> 18), 0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f), 0x80 | (codePoint & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}
if (typeof globalThis.TextEncoder !== 'function') {
  globalThis.TextEncoder = function TextEncoder() {};
  globalThis.TextEncoder.prototype.encode = function(input) {
    return encodeUtf8(input === undefined ? '' : input);
  };
}
