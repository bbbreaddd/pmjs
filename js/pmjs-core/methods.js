'use strict';

(function() {
  var sourceOf = Function.prototype.call.bind(Function.prototype.toString);
  var methods = Object.create(null);
  var reviewedSources = new WeakMap();
  var order = [];
  var installed = false;
  var installationError = null;
  var installationFailed = false;

  function fail(message) {
    throw new Error('PMJS methods: ' + message);
  }

  function targetOf(record) {
    return record.getTarget() || null;
  }

  function propertySnapshot(target, key) {
    try {
      var owner = target;
      while (owner) {
        var descriptor = Object.getOwnPropertyDescriptor(owner, key);
        if (descriptor) return { target: target, owner: owner, descriptor: descriptor };
        owner = Object.getPrototypeOf(owner);
      }
      return { target: target, owner: null, descriptor: {} };
    } catch (_) {
      // Missing diagnostic evidence must not change guest plugin execution.
      return null;
    }
  }

  function methodSnapshot(record) {
    try { return propertySnapshot(targetOf(record), record.method); }
    catch (_) { return null; }
  }

  function sameSnapshot(before, after) {
    if (before.target !== after.target || before.owner !== after.owner) return false;
    return ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'].every(function(key) {
      return before.descriptor[key] === after.descriptor[key];
    });
  }

  function register(definition, mode) {
    var def = definition || {};
    if (typeof def.key !== 'string' || !def.key ||
        typeof def.id !== 'string' || !def.id ||
        typeof def.method !== 'string' || !def.method ||
        typeof def.getTarget !== 'function' ||
        typeof def[mode === 'wrap' ? 'wrap' : 'replace'] !== 'function') {
      fail('invalid ' + mode + ' registration');
    }
    if (methods[def.key]) fail('method already registered: ' + def.key);
    if (installed) fail('method registered after install: ' + def.key);
    methods[def.key] = {
      key: def.key, id: def.id, method: def.method,
      getTarget: def.getTarget, mode: mode,
      build: mode === 'wrap' ? def.wrap : def.replace,
      state: 'pending', reason: 'registered', mutations: []
    };
    order.push(def.key);
    return def.id;
  }

  function assign(target, method, replacement, required) {
    if (typeof replacement !== 'function') fail('replacement is not a function');
    if (required) target[method] = replacement;
    else if (!Reflect.set(target, method, replacement)) return false;
    if (target[method] === replacement) return true;
    if (required) fail('replacement did not become the effective method');
    return false;
  }

  function installRecord(record) {
    try {
      var target = targetOf(record);
      var original = target ? target[record.method] : undefined;
      if (!target || typeof original !== 'function') {
        record.state = 'skipped';
        record.reason = target ? 'method is not a function' : 'target unavailable';
        return record.state;
      }
      var replacement = record.build(original);
      if (typeof replacement !== 'function') {
        fail(record.id + ' did not return a function');
      }
      assign(target, record.method, replacement, true);
      record.state = 'installed';
      record.reason = 'installed';
    } catch (error) {
      record.state = 'failed';
      installationError = error;
      installationFailed = true;
      try { record.reason = String((error && error.message) || error); }
      catch (_) { record.reason = 'unprintable installation error'; }
      throw error;
    }
    return record.state;
  }

  function canonicalSource(source) {
    return source.replace(/\r\n/g, '\n');
  }

  function fingerprint(source) {
    if (typeof source !== 'string' || typeof globalThis.__pmjsBuiltinRequire !== 'function') return null;
    try {
      return __pmjsBuiltinRequire('crypto').createHash('sha256')
        .update(canonicalSource(source)).digest('hex');
    } catch (_) {
      return null;
    }
  }

  function matchesReviewedSource(source, expected, allowExact, record) {
    if (typeof source !== 'string') return false;
    var accepted = Array.isArray(expected) ? expected : [expected];
    if (allowExact && accepted.some(function(value) {
      return typeof value === 'string' && canonicalSource(value) === canonicalSource(source);
    })) return true;
    var digest = record && typeof globalThis.__pmjsBuiltinRequire === 'function' ? record.digest : undefined;
    if (digest === undefined || digest === null) {
      digest = fingerprint(source);
      if (record && digest !== null) record.digest = digest;
    }
    return digest !== null && accepted.includes(digest);
  }

  globalThis.PMJS = globalThis.PMJS || {};
  PMJS.methods = {
    sourceOf: sourceOf,
    assign: assign,
    canReplace: function(target, key) {
      var slot = propertySnapshot(target, key);
      return !!slot && typeof slot.descriptor.value === 'function' && slot.descriptor.writable &&
        (slot.owner === target || Object.isExtensible(target));
    },
    fingerprint: fingerprint,

    matchesSource: function(fn, expected, replacement) {
      if (typeof fn === 'function' && replacement && fn === replacement.method) fn = replacement.original;
      if (typeof fn !== 'function') return false;
      var record = reviewedSources.get(fn);
      if (!record) {
        record = { source: canonicalSource(sourceOf(fn)) };
        reviewedSources.set(fn, record);
      }
      return matchesReviewedSource(record.source, expected, true, record);
    },

    sourceMismatch: function(method, fn, expected, replacement) {
      if (typeof fn === 'function' && replacement && fn === replacement.method) fn = replacement.original;
      if (PMJS.methods.matchesSource(fn, expected)) return null;
      var detail = { method: method, issue: typeof fn === 'function' ? 'source mismatch' : 'missing function' };
      if (PMJS.optimizations && PMJS.optimizations.verbose) {
        var record = typeof fn === 'function' && reviewedSources.get(fn);
        if (record && record.digest) detail.actual = record.digest;
        detail.expected = (Array.isArray(expected) ? expected : [expected]).map(function(value) {
          return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : fingerprint(value);
        }).filter(Boolean);
      }
      return detail;
    },

    matchesText: function(source, expected) {
      return matchesReviewedSource(source, expected, false);
    },

    optimize: function(definition) {
      var def = definition;
      var original = def.getTarget()[def.method];
      if (typeof original !== 'function') return;
      function activate() {
        if (!PMJS.optimizations.isEnabled(def.id)) return;
        var target = def.getTarget();
        var mismatch = PMJS.methods.sourceMismatch(def.method, original, def.recognized);
        if (mismatch || target[def.method] !== original) {
          PMJS.optimizations.refuse(def.id, def.refusalReason, mismatch ||
            { method: def.method, issue: 'replaced after capture' });
          return;
        }
        // Optional installation preserves non-throwing rejection of a locked method.
        try {
          if (!assign(target, def.method, def.replace(original), false)) {
            PMJS.optimizations.refuse(def.id, 'method installation rejected', { method: def.method });
            return;
          }
          PMJS.optimizations.markInstalled(def.id);
        } catch (error) {
          PMJS.optimizations.refuse(def.id, 'method installation failed', { method: def.method });
          throw error;
        }
      }
      PMJS.optimizations.install({
        id: def.id, owner: def.owner, fallback: def.fallback,
        phaseKey: def.phaseKey, requiresInstallation: true, install: activate
      });
    },

    wrap: function(definition) { return register(definition, 'wrap'); },
    own: function(definition) { return register(definition, 'own'); },

    install: function() {
      if (installationFailed) throw installationError;
      if (installed) return [];
      installed = true;
      return order.map(function(key) {
        return { key: key, state: installRecord(methods[key]) };
      });
    },

    beginPlugin: function(pluginName) {
      var token = { name: String(pluginName), snapshots: Object.create(null) };
      order.forEach(function(key) { token.snapshots[key] = methodSnapshot(methods[key]); });
      return token;
    },

    endPlugin: function(token, options) {
      if (!token || typeof token.name !== 'string' || !token.snapshots) {
        fail('endPlugin requires a token from beginPlugin');
      }
      order.forEach(function(key) {
        var before = token.snapshots[key];
        var after = methodSnapshot(methods[key]);
        if (!before || !after || sameSnapshot(before, after)) return;
        methods[key].mutations.push({
          plugin: token.name, failed: !!(options && (options.failed || options.error))
        });
      });
      return token.name;
    },

    dump: function() {
      return order.map(function(key) {
        var record = methods[key];
        return {
          key: key, id: record.id, mode: record.mode,
          state: record.state, reason: record.reason,
          mutations: record.mutations.map(function(mutation) {
            return { plugin: mutation.plugin, failed: mutation.failed };
          })
        };
      });
    }
  };
})();
