'use strict';
(function() {
  var id = 'omori.plain-text-codes';
  PMJS.optimizations.register({ id:id, owner:'pmjs-omori', fallback:'ordinary text code conversion' });
  PMJS.phases.on('afterGuestPlugins', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var prototype = Window_Base.prototype, skipped = 0;
    var original = prototype.convertMacroText;
    if (!PMJS.methods.matchesSource(original,
        '4609ed57d1d450db883f6cc2fc75f7249caeee3ed60f48e08794d6cd0f304606')) {
      PMJS.optimizations.refuse(id, 'unrecognized convertMacroText');
      return;
    }
    var patterns = new WeakMap();
    prototype.convertMacroText = function(text) {
      text = Yanfly.MsgMacro.Window_Base_convertMacroText.call(this, text);
      text = text.replace(/\\/g, '\x1b');
      text = text.replace(/\x1b\x1b/g, 'YANFLYMACROTESTREVERSEDOUBLESLASH');
      var lower = text.toLowerCase();
      var length = Yanfly.MsgMacroArr.length;
      for (var i = 0; i < length; i++) {
        var code = Yanfly.MsgMacroArr[i];
        if (!code) continue;
        var cached = code instanceof RegExp ? patterns.get(code) : null;
        var literal = cached && cached.source === code.source && cached.flags === code.flags ? cached.literal : null;
        if (code instanceof RegExp && (!cached || cached.source !== code.source || cached.flags !== code.flags)) {
          literal = code.flags === 'gi' && code.source.charAt(0) === '\x1b' &&
            /^[a-z0-9 _-]*$/i.test(code.source.slice(1)) ? code.source.toLowerCase() : null;
          patterns.set(code, { source:code.source, flags:code.flags, literal:literal });
        }
        if (literal !== null && code.exec === RegExp.prototype.exec &&
            code[Symbol.replace] === RegExp.prototype[Symbol.replace] && lower.indexOf(literal) < 0) {
          code.lastIndex = 0;
          skipped++;
          continue;
        }
        text = text.replace(code, function() { return Yanfly.MsgMacro[i]; }.bind(this));
        lower = text.toLowerCase();
      }
      return text.replace(/YANFLYMACROTESTREVERSEDOUBLESLASH/g, '\\\\');
    };
    PMJS.omoriPlainTextCodes = { diagnostics:function() { return { skipped:skipped }; } };
  });
})();
