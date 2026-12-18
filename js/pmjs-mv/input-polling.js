'use strict';
(function() {
  var id = 'mv.input-polling';
  var sources = {
    update: 'c2456b886ee54899bc4068c16f9c26723487393cd1405ef05533641db282c626',
    isRunning: '986846fde01eccca6182f6555f55f4678548c39ff45bfcf5da3885db8260cc6e',
    updateChild: 'de39877da42af1541870a7250ae8331ce27783664531e165f9a312e2db6d5bec',
    updateWait: '15aa3636dc40d434315d5caef562bab9d0062d7bd1056db3a7792d91ad735682',
    updateWaitCount: 'cee299c127cb0e8051e313e0cd2c7357af7b2153ac3a0c7938c8a84fc0cdf2e4',
    updateWaitMode: 'cf5235d7e3495b7302e4ed7185db2cf7357d3344d54f140487d27a19ee852a21',
    executeCommand: 'c6a9443115bd0cea0121f5486b7c9bf0778861dee46e14f7f572f90793c3e247',
    checkFreeze: 'e7006d5a2f9c7ce83a02640743b7ad361d791a15f38569e70ad1dff78206a2e1',
    currentCommand: '900f935c4e9b987e2f42cd4ffc67bdc1a2bf3d79fffde90542102d8560623049',
    skipBranch: 'd46200b0393442b183a909a658ad22589e712dffd36af5a4846d5778b07a96a6',
    command413: 'cb52497e3763b41b5fccfb4c105d73452458bc3c28d02ff2d3892e1afd7b7aa7',
    isPressed: '54c1e07c461ee3a1690ac131c6be33fa240b7277283f84cc880e3adf8c7e48ef',
    escapeCompatible: '6714e2864753823b34951740b824557dff04bf27a2fe288a7932c8896c89e459',
    sceneChanging: '301d2d24084c31c0dd80498eb632c3cf420fd322f44ebfcfb209350b60632a73',
    stockCondition: '18024b2b9ef851656957dfcfded2091293e912b1e6586f9fe59695eae6990e37',
    yepCondition: '34ed9fdd7e33f8bc839cefd56f609e895d77aa3fd482c037b1aa45551c455a32'
  };
  var codes = [112, 111, 113, 0, 412, 0, 413];
  var indents = [0, 1, 2, 2, 1, 1, 0];

  PMJS.optimizations.register({ id: id, owner: 'pmjs-mv', fallback: 'ordinary event interpreter' });
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var proto = Game_Interpreter.prototype;
    var input = Input, scene = SceneManager;
    var pressed = input.isPressed, escapeCompatible = input._isEscapeCompatible;
    var sceneChanging = scene.isSceneChanging;
    var matches = PMJS.methods.matchesSource;
    var condition = proto.command111;
    var core = globalThis.Yanfly && Yanfly.Core;
    var wrappedCondition = matches(condition, sources.yepCondition);
    var delegate = wrappedCondition && core && core.Game_Interpreter_command111;
    var repeat = proto.command413;
    var names = ['update', 'isRunning', 'updateChild', 'updateWait', 'updateWaitCount',
      'updateWaitMode', 'executeCommand', 'checkFreeze', 'currentCommand', 'skipBranch'];
    var methods = names.map(function(name) { return proto[name]; });
    var check = PMJS.methods.sourceMismatch;
    var mismatch;
    for (var i = 0; i < names.length && !mismatch; i++) {
      mismatch = check('Game_Interpreter.' + names[i], methods[i], sources[names[i]]);
    }
    mismatch = mismatch || check('Game_Interpreter.command413', repeat, sources.command413) ||
      check('Input.isPressed', pressed, sources.isPressed) ||
      check('Input._isEscapeCompatible', escapeCompatible, sources.escapeCompatible) ||
      check('SceneManager.isSceneChanging', sceneChanging, sources.sceneChanging);
    if (!mismatch) {
      mismatch = check('Game_Interpreter.command111', condition, sources.stockCondition);
      if (mismatch && wrappedCondition) {
        mismatch = check('Yanfly.Core.Game_Interpreter_command111', delegate, sources.stockCondition);
      }
    }
    if (mismatch) {
      PMJS.optimizations.refuse(id, 'unrecognized input polling methods', mismatch);
      return;
    }

    var isProxy = __pmjsBuiltinRequire('node:util').types.isProxy;
    function ownValue(object, key) {
      if (!object || typeof object !== 'object' || isProxy(object)) return undefined;
      var property = Object.getOwnPropertyDescriptor(object, key);
      return property && property.value;
    }

    var hits = 0;
    PMJS.mv = PMJS.mv || {};
    PMJS.mv.inputPolling = { diagnostics: function() { return { hits: hits }; } };
    proto.command413 = function() {
      var count = this._freezeChecker;
      var indent = this._indent;
      if (this._frameCount === Graphics.frameCount && Number.isSafeInteger(count) &&
          count >= 0 && count <= 99996 && Number.isSafeInteger(indent) && indent >= 0 &&
          !this._childInterpreter && this._waitCount === 0 && this._waitMode === '' &&
          Input === input && input.isPressed === pressed && input._isEscapeCompatible === escapeCompatible &&
          SceneManager === scene && scene.isSceneChanging === sceneChanging && !sceneChanging.call(scene) &&
          this.command111 === condition && this.command0 === undefined && this.command412 === undefined &&
          (!delegate || (globalThis.Yanfly && Yanfly.Core === core &&
            core.Game_Interpreter_command111 === delegate)) &&
          ownValue(this._branch, indent + 1) === false &&
          methods.every(function(method, index) { return this[names[index]] === method; }, this)) {
        var state = ownValue(input, '_currentState');
        var key = ownValue(state, 'ok');
        var idle = key === false || (state && !isProxy(state) &&
          Object.getPrototypeOf(state) === Object.prototype && !('ok' in state));
        if (idle) {
          var list = this._list;
          var start = this._index - codes.length + 1;
          var exact = codes.every(function(code, offset) {
            var command = ownValue(list, start + offset);
            var parameters = ownValue(command, 'parameters');
            return ownValue(command, 'code') === code &&
              ownValue(command, 'indent') === indent + indents[offset] &&
              Array.isArray(parameters) && ownValue(parameters, 'length') === (code === 111 ? 2 : 0) &&
              (code !== 111 || (ownValue(parameters, 0) === 11 && ownValue(parameters, 1) === 'ok'));
          });
          if (exact) {
            // Each idle cycle executes the conditional, its two terminators, and Repeat Above.
            this._freezeChecker += Math.floor((100000 - count) / 4) * 4;
            hits++;
          }
        }
      }
      return repeat.call(this);
    };
  });
})();
