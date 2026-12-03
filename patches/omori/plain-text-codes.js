'use strict';
(function() {
  var id = 'omori.plain-text-codes';
  PMJS.optimizations.register({ id:id, owner:'pmjs-omori', fallback:'ordinary text code conversion' });
  PMJS.phases.on('afterGuestPlugins', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    var prototype = Window_Base.prototype, skipped = 0;
    var known = {
      "convertItemQuantitiesCodes": "c35d05e425bcee3662b1d85eb38cd91db36146b150eeadff409e8b19954afd88",
      "convertActorParameterCodes": "d1bb6df6b76202239c4474af93ff03b862ea87825ecf291878339c0a1b0b38f6",
      "convertEnemyParameterCodes": "ad4d250f53070b50e185640bd2c15973d9cd900c5977f0796878b5426da04480",
      "convertMacroText": "4609ed57d1d450db883f6cc2fc75f7249caeee3ed60f48e08794d6cd0f304606",
      "convertPlaytime": "148c47e94addef4f4546246b83afa25dfce7038eac986e6cacc123c41bdd05ff",
      "convertMapName": "e326183f2d275a7637d4379edc8ab0655150b82d060baec50aef9db05885c119",
      "convertEnemyName": "307fe1fd4a1df0a9c688b7320255bdbc1b1e6705e3e7f7425ebe78fd6bf9683f",
      "convertDigitGrouping": "3751bf3bf9be12bd19905370652c100168f5a0a7dc40f334b32d9ca5dcab5bd9",
      "convertColorCompare": "000f2e83f6f38d929b6dce47b2fc6c6da786c0d41bfc6148bab95c4be0a0e028",
      "convertCaseText": "70d83ca1b78dca1f8d070f11d0a07402cdb41d182608af4032efa9ea8d10e8fb"
    };
    var prefixes = {
      "convertPlaytime": "\x1bplaytime",
      "convertMapName": "\x1bmap",
      "convertEnemyName": "\x1be",
      "convertDigitGrouping": "\x1bdg",
      "convertColorCompare": "\x1bcompare",
      "convertCaseText": "\x1bcase",
      "convertItemQuantitiesCodes": "\x1bq",
      "convertActorParameterCodes": "\x1ba",
      "convertEnemyParameterCodes": "\x1be"
    };
    Object.keys(known).forEach(function(name) {
      var original = prototype[name];
      if (!PMJS.methods.matchesSource(original, known[name])) {
        PMJS.optimizations.refuse(id, 'unrecognized ' + name);
        return;
      }
      if (name === 'convertMacroText') {
        var patterns = new WeakMap();
        prototype[name] = function(text) {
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
        return;
      }
      var prefix = prefixes[name];
      prototype[name] = function(text) {
        if (typeof text === 'string' && text.toLowerCase().indexOf(prefix) < 0) {
          skipped++;
          return text;
        }
        return original.apply(this, arguments);
      };
    });
    PMJS.omoriPlainTextCodes = { diagnostics:function() { return { skipped:skipped }; } };
  });
})();
