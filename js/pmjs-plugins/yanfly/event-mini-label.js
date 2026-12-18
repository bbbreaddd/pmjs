'use strict';

// Shared Yanfly Event Mini Label guard: YEP_EventMiniLabel
// Sprite_Character.setupMiniLabel constructs a Window_EventMiniLabel for
// every sprite without one, even when the current page carries no Mini
// Label directives.
// Classify the current page once via pageHasMiniLabel and skip construction
// while the page is untagged and no label exists. Every reader of
// sprite._miniLabel guards on falsy, so leaving it undefined for
// never-labeled pages is observationally identical. Labeled pages, page
// transitions, classifier errors, and unrecognized method shapes all take
// the original path.
(function() {

  // Reviewed YEP_EventMiniLabel 1.12 constructor path.
  var KNOWN_BODY = ['4886f405db38cab6ea5d26fe71570958ee508727837a9211637356519451fe43'];

  function defaultPageHasMiniLabel(character) {
    if (!character || !character._eventId || typeof character.list !== 'function') {
      return false;
    }
    if (typeof character.event === 'function') {
      var event = character.event();
      if (!event || !Array.isArray(event.pages) ||
          !event.pages[character._pageIndex]) return false;
    }
    return listHasMiniLabel(character.list() || []);
  }

  function listHasMiniLabel(list) {
    var expression = /<(?:MINI WINDOW|MINI LABEL):[ ](.+)>/i;
    for (var i = 0; i < list.length; i++) {
      var command = list[i];
      if ((command.code === 108 || command.code === 408) &&
          expression.test(String(command.parameters && command.parameters[0] || ''))) {
        return true;
      }
    }
    return false;
  }

  function classify(character, owner, detect) {
    try {
      return detect(character);
    } catch (error) {
      PMJS.optimizations.reportFallback(owner,
        'event page classification failed', error);
      return null;
    }
  }

  function pageKey(character, owner) {
    try {
      if (!character || typeof character.event !== 'function' ||
          typeof character.page !== 'function') return undefined;
      var event = character.event();
      if (!event || !Array.isArray(event.pages)) return undefined;
      return event.pages[character._pageIndex];
    } catch (error) {
      PMJS.optimizations.reportFallback(owner,
        'event page lookup failed', error);
      return undefined;
    }
  }

  function guardSetup(original, owner, detect, keyFor) {
    detect = detect || defaultPageHasMiniLabel;
    var states = new WeakMap();
    return function() {
      if (!this._miniLabel) {
        var key = keyFor ? keyFor.call(this, this._character) : pageKey(this._character, owner);
        if (key !== undefined) {
          var state = states.get(this);
          if (!state || state.key !== key) {
            var tagged = classify(this._character, owner, detect);
            if (tagged === null) return original.apply(this, arguments);
            state = { key: key, tagged: tagged };
            states.set(this, state);
          }
          if (state.tagged === false) return;
        }
      }
      return original.apply(this, arguments);
    };
  }

  PMJS.rpgmaker = PMJS.rpgmaker || {};
  PMJS.rpgmaker.eventMiniLabel = { guardSetup: guardSetup, listHasMiniLabel:listHasMiniLabel };

  function install() {
    if (!PMJS.optimizations.isEnabled('plugins.yanfly.event-mini-label')) return false;

    var spriteProto = typeof Sprite_Character !== 'undefined' &&
      Sprite_Character.prototype ? Sprite_Character.prototype : null;
    if (!spriteProto || typeof spriteProto.setupMiniLabel !== 'function') {
      PMJS.optimizations.refuse('plugins.yanfly.event-mini-label',
        'Yanfly setupMiniLabel method unavailable');
      return false;
    }
    if (spriteProto.__pmjsMiniLabelCache) return true;
    var mismatch = PMJS.methods.sourceMismatch('Sprite_Character.setupMiniLabel', spriteProto.setupMiniLabel, KNOWN_BODY);
    if (mismatch) {
      PMJS.optimizations.refuse('plugins.yanfly.event-mini-label',
        'unrecognized Yanfly setupMiniLabel method composition', mismatch);
      return false;
    }

    var original = spriteProto.setupMiniLabel;

    spriteProto.setupMiniLabel = guardSetup(original, 'plugins.yanfly.event-mini-label');

    spriteProto.setupMiniLabel._pmjsMiniLabelCacheGuard = true;
    spriteProto.__pmjsMiniLabelCache = true;

    return true;
  }

  PMJS.plugins.installOptimization('YEP_EventMiniLabel', {
    id: 'plugins.yanfly.event-mini-label',
    owner: 'plugins/yanfly/event-mini-label',
    fallback: 'construct Window_EventMiniLabel for every event without checking page tags',
    phaseKey: 'pmjs.adapter.yanfly-event-mini-label',
    install: install
  });
})();
