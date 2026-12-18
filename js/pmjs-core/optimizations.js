// Per-optimization compatibility controls.
//
// Required runtime capabilities are never gated here. Optimizations are
// default-enabled accelerators with an ordinary/reference fallback.
//
// This module owns disable policy, effective state, validation, diagnostics,
// and registry lifetime. Implementations are registered by their owning
// module: pmjs-pixi4 and pmjs-mv register shared caches, and pmjs-plugins registers
// plugin accelerators. Core never catalogs game plugins.
//
// Requested disables (configuration, then PMJS_DISABLE_OPT) may precede
// registration. finalize() rejects unresolved IDs and freezes registration
// before game boot. Lifecycle: module evaluation -> plugin setup hooks ->
// afterPlugins -> beforeBoot (last registration seam) -> finalize().
//
// An owner must register an optimization only when disabling it genuinely
// bypasses the accelerator and reaches its verified ordinary fallback.
// Runtime guards report rejected uses through reportFallback(id, reason, detail).
// Reasons are stable owner-defined strings, logged once per ID/reason without
// changing policy. Normal cache misses and work outside the accelerator's scope
// stay quiet. dump() exposes fallbackReasons and fallbackCounts separately from
// a global refusalReason.

(function() {
function pmjsOptimizationEnv(name) {
  try {
    if (typeof NativeHost !== 'undefined' && NativeHost.runtime &&
        typeof NativeHost.runtime.env === 'function') {
      return NativeHost.runtime.env(name);
    }
  } catch (_) {}
  return undefined;
}

function pmjsOptimizationParseList(value) {
  if (value === undefined || value === null) return [];
  var text = String(value);
  var seen = Object.create(null);
  var result = [];
  text.split(',').forEach(function(raw) {
    var id = raw.trim();
    if (!id || seen[id]) return;
    seen[id] = true;
    result.push(id);
  });
  return result;
}

function pmjsOptimizationConfigDisables() {
  var config = PMJS.config;
  var disables = config.disableOptimizations;
  if (disables === undefined) return [];
  if (!Array.isArray(disables)) {
    throw new Error('PMJS disableOptimizations must be an array of optimization IDs');
  }
  var seen = Object.create(null);
  disables.forEach(function(id) {
    if (typeof id !== 'string' || !id) {
      throw new Error('PMJS disableOptimizations must be an array of unique nonempty strings');
    }
    if (seen[id]) {
      throw new Error('PMJS disableOptimizations must be an array of unique nonempty strings');
    }
    seen[id] = true;
  });
  return disables.slice();
}

// Requested disables, parsed at load and kept pending until owners register.
// disabledBy per id: null (enabled default) | 'configuration' | 'PMJS_DISABLE_OPT'.
var pmjsOptimizationConfigDisabled = Object.create(null);
var pmjsOptimizationEnvDisabled = Object.create(null);
var pmjsOptimizationStates = Object.create(null);
var pmjsOptimizationFinalized = false;

pmjsOptimizationConfigDisables().forEach(function(id) {
  pmjsOptimizationConfigDisabled[id] = true;
});
pmjsOptimizationParseList(pmjsOptimizationEnv('PMJS_DISABLE_OPT')).forEach(function(id) {
  pmjsOptimizationEnvDisabled[id] = true;
});

function pmjsOptimizationState(id) {
  var state = pmjsOptimizationStates[id];
  if (!state) {
    throw new Error('Unknown PMJS optimization: ' + id);
  }
  return state;
}

function pmjsRefusalDetail(detail) {
  if (!detail) return '';
  try {
    var value = detail.message || detail;
    var text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return text ? ' (' + text + ')' : '';
  } catch (_) {
    return '';
  }
}

function pmjsLogOptimizationPolicy() {
  var diagnostics = PMJS.optimizations.verbose;
  var bootDiagnostics = pmjsOptimizationEnv('PMJS_BOOT_DIAGNOSTICS') === '1';
  var ids = Object.keys(pmjsOptimizationStates);
  var summary = { registered: ids.length, enabled: 0, refused: 0, disabled: 0 };
  ids.forEach(function(id) {
    var state = pmjsOptimizationStates[id];
    if (state.enabled) summary.enabled++;
    else if (state.disabledBy === 'refusal') summary.refused++;
    else summary.disabled++;
    if (!diagnostics && (!bootDiagnostics || state.enabled)) return;
    try {
      console.log('[pmjs-opt] ' + id + ' ' + PMJS.optimizations.reason(id));
    } catch (_) {}
  });
  try { console.log('[pmjs-opt] summary ' + JSON.stringify(summary)); } catch (_) {}
}

globalThis.PMJS = globalThis.PMJS || {};
PMJS.optimizations = {
  verbose: pmjsOptimizationEnv('PMJS_OPT_DIAGNOSTICS') === '1',
  register: function(definition) {
    var id = definition && definition.id;
    if (pmjsOptimizationFinalized) {
      throw new Error('PMJS optimizations are finalized; cannot register: ' + id);
    }
    if (!definition || typeof id !== 'string' || !id) {
      throw new Error('PMJS optimization registration requires a nonempty string id');
    }
    if (typeof definition.owner !== 'string' || !definition.owner) {
      throw new Error('PMJS optimization registration requires a nonempty string owner: ' + id);
    }
    if (typeof definition.fallback !== 'string' || !definition.fallback) {
      throw new Error('PMJS optimization registration requires a nonempty string fallback: ' + id);
    }
    if (pmjsOptimizationStates[id]) {
      throw new Error('PMJS optimization already registered: ' + id);
    }
    var disabledBy = pmjsOptimizationEnvDisabled[id] ? 'PMJS_DISABLE_OPT' :
      (pmjsOptimizationConfigDisabled[id] ? 'configuration' : null);
    pmjsOptimizationStates[id] = { enabled: disabledBy === null,
      disabledBy: disabledBy, owner: definition.owner,
      fallback: definition.fallback, fallbackReasons: Object.create(null),
      installed: definition.requiresInstallation ? false : undefined };
  },
  install: function(definition) {
    PMJS.optimizations.register(definition);
    if (PMJS.phases && typeof PMJS.phases.on === 'function') {
      PMJS.phases.on(definition.phase || 'afterGuestPlugins', definition.phaseKey, definition.install);
    } else {
      definition.install();
    }
  },
  markInstalled: function(id) {
    pmjsOptimizationState(id).installed = true;
  },
  isEnabled: function(id) {
    return pmjsOptimizationState(id).enabled;
  },
  reason: function(id) {
    var state = pmjsOptimizationState(id);
    if (state.enabled) return 'enabled';
    if (state.disabledBy === 'refusal') {
      return 'refused: ' + state.refusalReason;
    }
    return 'disabled by ' + state.disabledBy;
  },
  refuse: function(id, reason, detail) {
    if (pmjsOptimizationFinalized) {
      throw new Error('PMJS optimizations are finalized; cannot refuse: ' + id);
    }
    var state = pmjsOptimizationState(id);
    if (typeof reason !== 'string' || !reason) {
      throw new Error('PMJS optimization refusal requires a nonempty string reason: ' + id);
    }
    if (!state.enabled) return state.disabledBy;
    state.enabled = false;
    state.disabledBy = 'refusal';
    state.refusalReason = reason;
    state.refusalDetail = detail || null;
    try {
      console.warn('[pmjs-opt] ' + id + ' refused: ' + reason + pmjsRefusalDetail(detail) +
        '; fallback: ' + state.fallback);
    } catch (_) {}
    return state.disabledBy;
  },
  // A rejected use does not disable other eligible objects or change boot policy.
  reportFallback: function(id, reason, detail) {
    var state = pmjsOptimizationState(id);
    if (typeof reason !== 'string' || !reason) {
      throw new Error('PMJS optimization fallback requires a nonempty string reason: ' + id);
    }
    if (!state.enabled) return;
    var count = state.fallbackReasons[reason] || 0;
    state.fallbackReasons[reason] = count + 1;
    if (count) return;
    try {
      var message = '[pmjs-opt] ' + id + ' refused for this use: ' + reason;
      message += pmjsRefusalDetail(detail);
      console.warn(message + '; fallback: ' + state.fallback);
    } catch (_) {}
  },
  ids: function() {
    return Object.keys(pmjsOptimizationStates);
  },
  dump: function() {
    return Object.keys(pmjsOptimizationStates).map(function(id) {
      var state = pmjsOptimizationStates[id];
      return { id: id, owner: state.owner, fallback: state.fallback,
        enabled: state.enabled, disabledBy: state.disabledBy,
        ...(state.installed === undefined ? {} : { installed: state.installed }),
        refusalReason: state.refusalReason || null,
        refusalDetail: state.refusalDetail || null,
        fallbackReasons: Object.keys(state.fallbackReasons),
        fallbackCounts: { ...state.fallbackReasons } };
    });
  },
  finalize: function() {
    if (pmjsOptimizationFinalized) return;
    var seen = Object.create(null);
    var unknown = [];
    Object.keys(pmjsOptimizationConfigDisabled)
      .concat(Object.keys(pmjsOptimizationEnvDisabled)).forEach(function(id) {
        if (seen[id] || pmjsOptimizationStates[id]) return;
        seen[id] = true;
        unknown.push(id);
      });
    if (unknown.length) {
      throw new Error('Unknown PMJS optimization: ' + unknown.join(', '));
    }
    pmjsOptimizationFinalized = true;
    pmjsLogOptimizationPolicy();
  }
};
})();
