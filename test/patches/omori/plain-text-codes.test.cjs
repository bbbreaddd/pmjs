'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../../../patches/omori/plain-text-codes.js'), 'utf8');
function fixture(reject = false) {
  const c = vm.createContext({ reject });
  vm.runInContext(`
    var Window_Base = function() {};
    var Yanfly = { MsgMacro: ['unused','world','\\x1bHELLO'],
      MsgMacroArr: [undefined, new RegExp('\\x1bHELLO', 'gi'), new RegExp('\\x1bNEXT', 'gi')] };
    Yanfly.MsgMacro.Window_Base_convertMacroText = function(text) { return text.replace(/\\\\M\\[1\\]/gi, 'world'); };
    var reference = Window_Base.prototype.convertMacroText = function(text) {
      text = Yanfly.MsgMacro.Window_Base_convertMacroText.call(this, text);
      text = text.replace(/\\\\/g, '\\x1b');
      text = text.replace(/\\x1b\\x1b/g, 'YANFLYMACROTESTREVERSEDOUBLESLASH');
      for (var i = 0; i < Yanfly.MsgMacroArr.length; i++) {
        var code = Yanfly.MsgMacroArr[i];
        if (code) text = text.replace(code, function() { return Yanfly.MsgMacro[i]; }.bind(this));
      }
      return text.replace(/YANFLYMACROTESTREVERSEDOUBLESLASH/g, '\\\\\\\\');
    };
    var PMJS = { optimizations:{ register(){}, isEnabled(){return true;}, refuse(){} },
      phases:{ on(phase,id,fn){fn();} }, methods:{ matchesSource(fn){return !reject && typeof fn === "function";} } };
    var window = new Window_Base();
  `, c);
  vm.runInContext(source, c);
  return code => vm.runInContext(code, c);
}
test('macro fast path matches sequential replacements, escaping and lastIndex behavior', () => {
  const run = fixture();
  for (const text of ['King Crawler', '\x1bC[0]hello', '\\M[1]', '\\HELLO', '\x1bNEXT', '\\next', '\\\\HELLO',
    'YANFLYMACROTESTREVERSEDOUBLESLASH', '\x1bhello\x1bNEXT', 'hello\n\x1bHeLLo']) {
    assert.equal(run(`window.convertMacroText(${JSON.stringify(text)})`), run(`reference.call(window,${JSON.stringify(text)})`));
  }
  run('Yanfly.MsgMacroArr[1].lastIndex = 4; window.convertMacroText("hello")');
  assert.equal(run('Yanfly.MsgMacroArr[1].lastIndex'), 0);
});
test('mutated patterns and custom replacement hooks keep their behavior', () => {
  const run = fixture();
  for (const code of ['new RegExp("\\x1bX|hello", "gi")', '/hello/gi', '/s/giu',
    '({[Symbol.replace](text) { return text + "!"; }})']) {
    run(`Yanfly.MsgMacroArr[1] = ${code}`);
    assert.equal(run('window.convertMacroText("helloſ")'), run('reference.call(window,"helloſ")'));
  }
  run('Yanfly.MsgMacroArr[1] = /hello/gi; Yanfly.MsgMacroArr[1].exec = function() { return null; }');
  assert.equal(run('window.convertMacroText("hello")'), run('reference.call(window,"hello")'));
});
test('unrecognized macro method retains ordinary conversion', () => {
  assert.equal(fixture(true)('window.convertMacroText === reference'), true);
});

test('in-place RegExp compilation invalidates cached macro literals and flags', () => {
  const run = fixture();
  run('window.convertMacroText("plain")');
  for (const [pattern, flags, text] of [['\x1bCHANGED', 'gi', '\x1bCHANGED'],
    ['\x1bHELLO', 'g', '\x1bhello'], ['\x1bHELLO', 'gi', '\x1bHELLO']]) {
    run(`Yanfly.MsgMacroArr[1].compile(${JSON.stringify(pattern)}, ${JSON.stringify(flags)})`);
    assert.equal(run(`window.convertMacroText(${JSON.stringify(text)})`),
      run(`reference.call(window, ${JSON.stringify(text)})`));
  }
});
