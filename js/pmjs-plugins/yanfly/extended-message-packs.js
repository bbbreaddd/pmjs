'use strict';

(function() {
  function install(plugin, fingerprints, prefixes, messageMethods = []) {
    var id = 'plugins.yanfly.' + plugin.toLowerCase() + '-plain-text';
    PMJS.plugins.registerOptimization(plugin, {
      id: id, owner: 'plugins/yanfly/extended-message-packs',
      fallback: 'authored escape-code conversion'
    });
    PMJS.phases.on('beforePlugins', id, function() {
      PMJS.plugins.interceptLoad(plugin, id, function(next) {
        if (!PMJS.optimizations.isEnabled(id)) return next();
        return next(function(source) {
          if (!PMJS.methods.matchesText(source, fingerprints)) {
            PMJS.optimizations.refuse(id, 'unrecognized extended message pack', { plugin: plugin });
            return source;
          }
          var newline = source.includes('\r\n') ? '\r\n' : '\n';
          var rewritten = source;
          for (var name of Object.keys(prefixes).concat(messageMethods)) {
            var message = messageMethods.includes(name);
            var anchor = (message ? 'Window_Message' : 'Window_Base') + '.prototype.' + name + ' = function(text) {';
            if (name === 'convertEnemyParameterCodes') {
              anchor += newline + '  if (!$gameParty.inBattle()) return text;';
            }
            if (rewritten.split(anchor).length !== 2) {
              PMJS.optimizations.refuse(id, 'unrecognized converter declaration: ' + name);
              return source;
            }
            var absent = 'text.indexOf("\\x1b") < 0';
            if (prefixes[name]) absent += ' || text.toLowerCase().indexOf("\\x1b' + prefixes[name] + '") < 0';
            rewritten = rewritten.replace(anchor, anchor + newline +
              '  if (typeof text === "string" && (' + absent + ')) return text;');
          }
          return rewritten;
        });
      });
    });
  }

  install('YEP_MessageCore', [
    '04527ffae165eba161036e1ed33b6f3f24b10d40c3f974c656c8688b8273730f',
    '4003fc9300924845ef968c4e39a48c228879fc730b50821094f81d1ce620db36'
  ], { convertExtraEscapeCharacters: '' }, ['convertNameBox']);

  install('YEP_X_ExtMesPack1', [
    '73e34c9e4717589d61ef19a6023ca7d688dd2783647932124abad337de367948',
    'b8755315c8249bee8702bd874d088f14860804c3252b2f8d98b63322cedba287'
  ], {
    convertPlaytime: 'playtime',
    convertMapName: 'map',
    convertEnemyName: 'e',
    convertDigitGrouping: 'dg'
  }, ['convertMessagePositions', 'convertLetterSounds', 'convertExtraNameBoxEffects']);

  install('YEP_X_ExtMesPack2', [
    '20bb275cd21d77eb5cdfe9fb5430338c4197d215528c9daf6ebf3ce66cd1c70b'
  ], {
    convertItemQuantitiesCodes: 'q',
    convertActorParameterCodes: 'a',
    convertEnemyParameterCodes: 'e',
    convertColorCompare: 'compare',
    convertCaseText: 'case'
  });
})();
