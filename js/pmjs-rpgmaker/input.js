'use strict';

(function() {
  PMJS.phases.on('beforePlugins', 'pmjs-rpgmaker.pointer', function() {
    if (!globalThis.Graphics) return;
    Graphics.pageToCanvasX = function(x) {
      if (!this._canvas) return 0;
      var rect = this._canvas.getBoundingClientRect();
      return rect.width ? Math.round((x - rect.left) * this._canvas.width / rect.width) : 0;
    };
    Graphics.pageToCanvasY = function(y) {
      if (!this._canvas) return 0;
      var rect = this._canvas.getBoundingClientRect();
      return rect.height ? Math.round((y - rect.top) * this._canvas.height / rect.height) : 0;
    };
  });

  function installInputBridge() {
    if (typeof Input === 'undefined' || typeof Input.update !== 'function') return false;
    if (Input.update._pmjsNativeBridge) return true;
    var originalUpdate = Input.update;
    var previousKeys = null;
    var previousButtons = null;
    var previousState = null;
    function copyMapper(mapper) {
      var values = Object.create(null), count = 0;
      for (var code in mapper) {
        var value = mapper[code];
        if (value !== undefined) {
          values[code] = value;
          count++;
        }
      }
      return { values: values, count: count };
    }
    function mapperChanged(previous, current) {
      // A missing mapping and an explicit undefined both release the action.
      var remaining = previous.count;
      for (var code in current) {
        var value = current[code];
        if (previous.values[code] !== value) return true;
        if (value !== undefined) remaining--;
      }
      return remaining !== 0;
    }
    var consumedSnapshot;
    function activeKeys() {
      var snapshot = globalThis.__pmjsInputSnapshot || {};
      var down = snapshot.keysDown || [];
      return snapshot === consumedSnapshot ? down : down.concat(snapshot.keysPressed || []);
    }
    function actionHeld(input, action, keys) {
      if (keys.some(function(key) { return input.keyMapper[key] === action; })) return true;
      return (input._gamepadStates || []).some(function(buttons) {
        return buttons && buttons.some(function(pressed, button) {
          return pressed && input.gamepadMapper[button] === action;
        });
      });
    }
    function collectRemaps(previous, current, affected) {
      var codes = Object.assign({}, previous, current);
      for (var code in codes) {
        if (previous[code] === current[code]) continue;
        if (previous[code]) affected[previous[code]] = true;
        if (current[code]) affected[current[code]] = true;
      }
    }
    var remapped = null;
    var originalPoll = Input._pollGamepads;
    if (typeof originalPoll === 'function') {
      Input._pollGamepads = function() {
        var removals = PMJS.web && PMJS.web.consumeGamepadRemovals
          ? PMJS.web.consumeGamepadRemovals() : [];
        var affected = remapped || Object.create(null);
        for (var index = 0; index < removals.length; index++) {
          var padIndex = removals[index];
          var buttons = this._gamepadStates[padIndex] || [];
          for (var button = 0; button < buttons.length; button++) {
            if (buttons[button] && this.gamepadMapper[button]) {
              affected[this.gamepadMapper[button]] = true;
            }
          }
          delete this._gamepadStates[padIndex];
        }
        var result = originalPoll.apply(this, arguments);
        var keys = activeKeys();
        for (var action in affected) this._currentState[action] = actionHeld(this, action, keys);
        return result;
      };
    }
    function nativeInputUpdate() {
      // Reconcile changes in the existing order; stable maps reuse their snapshots.
      if (globalThis.__pmjsInputSnapshot && this.keyMapper && this.gamepadMapper &&
          (!previousKeys || !previousButtons ||
           mapperChanged(previousKeys, this.keyMapper) ||
           mapperChanged(previousButtons, this.gamepadMapper))) {
        // Input.clear() replaces the state to discard held keys, including a newly bound key.
        if (previousKeys && previousButtons && previousState === this._currentState) {
          var keys = activeKeys();
          // Keep pad history so unchanged buttons don't synthesize releases.
          // Recheck affected actions after polling in case a pad disconnected.
          remapped = Object.create(null);
          collectRemaps(previousKeys.values, this.keyMapper, remapped);
          collectRemaps(previousButtons.values, this.gamepadMapper, remapped);
          for (var action in remapped) this._currentState[action] = actionHeld(this, action, keys);
        }
        previousKeys = copyMapper(this.keyMapper);
        previousButtons = copyMapper(this.gamepadMapper);
      }
      previousState = this._currentState;
      try { return originalUpdate.apply(this, arguments); }
      finally {
        remapped = null;
        consumedSnapshot = globalThis.__pmjsInputSnapshot;
        if (typeof globalThis.__pmjsFinishInputStep === 'function') {
          globalThis.__pmjsFinishInputStep();
        }
        if (NativeHost.input.consumePressed) NativeHost.input.consumePressed();
      }
    }
    nativeInputUpdate._pmjsNativeBridge = true;
    Input.update = nativeInputUpdate;
    Input._pmjsNativeBridgeInstalled = true;
    return true;
  }

  PMJS.phases.on('afterGuestPlugins', 'pmjs-rpgmaker.input', function() {
    if (!installInputBridge()) throw new Error('RPG Maker Input did not initialize');
  });
})();
