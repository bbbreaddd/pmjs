'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../js/pmjs-mv/input-polling.js'), 'utf8');

function fixture(withOptimization) {
  let install;
  const context = vm.createContext({
    __pmjsBuiltinRequire: require,
    PMJS: {
      methods: { matchesSource: method => typeof method === 'function' },
      optimizations: { register() {}, isEnabled: () => withOptimization },
      phases: { on(_phase, _id, callback) { install = callback; } }
    }
  });
  const run = code => vm.runInContext(code, context);
  run(`
    var Graphics = { frameCount: 1 };
    var SceneManager = { isSceneChanging() { return false; } };
    var Input = {
      _currentState: {},
      _isEscapeCompatible() { return false; },
      isPressed(key) { return !!this._currentState[key]; }
    };
    var executed = 0;
    function Game_Interpreter() {}
    var p = Game_Interpreter.prototype;
    p.isRunning = function() { return !!this._list; };
    p.updateChild = function() { return false; };
    p.updateWaitCount = p.updateWaitMode = function() { return false; };
    p.updateWait = function() { return this.updateWaitCount() || this.updateWaitMode(); };
    p.update = function() {
      while (this.isRunning()) {
        if (this.updateChild() || this.updateWait() || SceneManager.isSceneChanging()) break;
        if (!this.executeCommand() || this.checkFreeze()) break;
      }
    };
    p.checkFreeze = function() {
      if (this._frameCount !== Graphics.frameCount) {
        this._frameCount = Graphics.frameCount;
        this._freezeChecker = 0;
      }
      return this._freezeChecker++ >= 100000;
    };
    p.currentCommand = function() { return this._list[this._index]; };
    p.executeCommand = function() {
      executed++;
      var cmd = this.currentCommand();
      if (!cmd) { this._list = null; return true; }
      this._params = cmd.parameters;
      this._indent = cmd.indent;
      var fn = this['command' + cmd.code];
      if (fn && !fn.call(this)) return false;
      this._index++;
      return true;
    };
    p.skipBranch = function() {
      while (this._list[this._index + 1].indent > this._indent) this._index++;
    };
    p.command111 = function() {
      this._branch[this._indent] = Input.isPressed(this._params[1]);
      if (!this._branch[this._indent]) this.skipBranch();
      return true;
    };
    p.command113 = function() { this._index = 6; return true; };
    p.command413 = function() {
      do { this._index--; } while (this.currentCommand().indent !== this._indent);
      return true;
    };
    var event = Object.assign(new Game_Interpreter(), {
      _list: [[112,0], [111,1,[11,'ok']], [113,2], [0,2], [412,1], [0,1], [413,0]]
        .map(([code, indent, parameters = []]) => ({code, indent, parameters})),
      _index: 0, _branch: {}, _waitCount: 0, _waitMode: '', _freezeChecker: 0
    });
    function snapshot() {
      return JSON.stringify([event._index, event._indent, event._params,
        event._branch, event._frameCount, event._freezeChecker, !!event._list]);
    }
  `);
  require('./helpers/runtime-context.cjs').loadMethodsWithOverrides(context);
  run(source);
  install();
  return run;
}

test('idle polling preserves each frame boundary and confirm exits on the same update', () => {
  const stock = fixture(false);
  const optimized = fixture(true);
  for (let frame = 1; frame <= 3; frame++) {
    const update = 'executed = 0; event.update(); Graphics.frameCount++; snapshot()';
    assert.equal(optimized(update), stock(update));
    assert.equal(stock('executed'), 100001);
    assert.ok(optimized('executed') < 12);
  }
  const confirm = 'Input._currentState.ok = true; event.update(); snapshot()';
  assert.equal(optimized(confirm), stock(confirm));
  assert.equal(optimized('event._list'), null);
});

test('changed commands and replaced input methods use ordinary execution', () => {
  const run = fixture(true);
  run('event._list[1].parameters[1] = "shift"; event.update()');
  assert.equal(run('executed'), 100001);
  run(`event._list[1].parameters[1] = 'ok'; Graphics.frameCount++;
    Input.isPressed = function() { return false; }; executed = 0; event.update()`);
  assert.equal(run('executed'), 100001);
  assert.equal(run('PMJS.mv.inputPolling.diagnostics().hits'), 0);
});
