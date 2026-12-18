'use strict';

const hostCollectGarbage = globalThis.gc;
const { createSubprocesses } = require('./process/subprocess.cjs');
const { installPromiseRejectionBridge } = require('./process/promise-rejections.cjs');
const { prepareGameFiles } = require('./preparation/game-files.cjs');

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const { measureStartup } = require('./diagnostics/startup-metrics.cjs');
const { createStorage, createGameFilesystem, createSaveRecovery } = require('./filesystem/storage.cjs');
const { validate, parseTimingConfig, resolveSwapDefault } = require('./config.cjs');
const hostTimers = require('node:timers');
const { reclamationMemoryState } = require('./diagnostics/diagnostics.cjs');
const { createMemoryReclaimer } = require('./diagnostics/memory-reclamation.cjs');
const { createSettings } = require('./settings.cjs');
const { createGameLoop } = require('./game-loop.cjs');
const { createPreparationLifecycle, createInvalidations } = require('./preparation/startup.cjs');

async function runSession(input, diagnostics, setNative) {
  const startupStarted = performance.now();
  const options = validate(input);
  diagnostics.stage('startup');
  console.log(`[pmjs] startup event=start started_at=${new Date().toISOString()} ` +
    `title=${JSON.stringify(options.title)} preparation=${options.assetPreparation.enabled ? 'on' : 'off'} maps=${options.assetPreparation.maps ? 'on' : 'off'}`);
  const hostProcess = process;
  // Load host addons before the bootstrap installs the guest process and require.
  const greenworks = options.greenworksModule ? require(options.greenworksModule) : null;
  if (options.greenworksModule && (!greenworks || typeof greenworks.initAPI !== 'function' ||
      typeof greenworks.isSteamRunning !== 'function')) {
    throw new Error('Greenworks backend must export initAPI and isSteamRunning');
  }

  const timing = parseTimingConfig(hostProcess.env);
  const defaultRenderHz = timing.renderHz;
  function setRenderLimit(limit) {
    const hz = limit === null ? defaultRenderHz : limit;
    if (hz === timing.renderHz) return false;
    timing.renderHz = hz;
    timing.uncapped = hz === 0;
    timing.renderPeriod = hz === 0 ? Infinity : 1000 / hz;
    if (globalThis.__pmjsTimingConfig) globalThis.__pmjsTimingConfig.renderHz = hz;
    return true;
  }
  const swapDefault = resolveSwapDefault(hostProcess.env, timing);
  if (swapDefault !== null) {
    hostProcess.env.PMJS_SWAP_INTERVAL = swapDefault;
    console.log('[pmjs] uncapped render: defaulting PMJS_SWAP_INTERVAL=0 (was unset)');
  }
  diagnostics.stage('native-initialize');
  const native = require(options.addon);
  setNative(native);
  measureStartup('native-initialize', () => native.initialize({ gameRoot: options.gameRoot, assetRoot: options.assetRoot,
    width: options.width, height: options.height, windowTitle: options.title,
    programCacheRoot: path.join(options.assetPreparation.cacheRoot, 'programs'),
    ...(options.imageWarmCacheBytes === undefined ? {} :
      { imageWarmCacheBytes: options.imageWarmCacheBytes }),
    preparedPageSplitThresholdBytes: options.preparedPageSplitThresholdBytes,
    imagePalettization: options.imagePalettization,
    preparedCompactSampling: options.preparedCompactSampling,
    preparedCropUploads: options.preparedCropUploads }));
  diagnostics.stage('native-ready');
  const memoryReclaimer = createMemoryReclaimer({ native,
    readMemory: () => reclamationMemoryState({ processObject: hostProcess }),
    now: () => performance.now(),
    collectGarbage: hostCollectGarbage });
  const scan = native.runtime.vfsIndexStats?.();
  if (scan) console.log(`[pmjs] startup stage=vfs-index statistics=${JSON.stringify(scan)}`);
  console.log(`[pmjs] startup stage=host-initialized elapsed_ms=${(performance.now() - startupStarted).toFixed(1)}`);
  const invalidations = createInvalidations(native);
  let dispatcher, settings, gameLoop;
  let removePromiseRejectionBridge;
  let subprocesses, reloadRequested = false;
  try {
    native.storage = createStorage(options.saveRoot);
    native.storage.captureSaveSnapshot = createSaveRecovery(options.saveRoot, native.storage).capture;
    settings = createSettings({ native,
      fonts: options.preparationFonts, storage: native.storage, width: options.width, height: options.height });
    native.fs = createGameFilesystem(native.fs, path.join(options.saveRoot, 'game-files'));
    options.preparedGameRoots = prepareGameFiles(options, native);
    const preparationLifecycle = createPreparationLifecycle(options, native, settings, invalidations);
    if (preparationLifecycle.deferred) {
      let activation;
      native.runtime.prepareInitialAssets = () => activation ??= (async () => {
        preparationLifecycle.refreshing = true;
        diagnostics.stage('asset-preparation');
        try {
          await preparationLifecycle.activateInitial();
          await memoryReclaimer.atBoundary('startup');
        } finally {
          preparationLifecycle.refreshing = false;
          diagnostics.startPlaying(timing.renderHz);
        }
      })();
    } else {
      diagnostics.stage('asset-preparation');
      const startup = await preparationLifecycle.activateInitial();
      if (startup?.cancelled || startup?.preparation.cancelled) { native.runtime.quit(); return; }
      if (startup) await memoryReclaimer.atBoundary('startup');
    }
    native.runtime.refreshAssets = preparationLifecycle.refresh;
    native.assets.mapPreparationEnabled = options.assetPreparation.maps;
    console.log(`[pmjs] map preparation=${options.assetPreparation.maps ? "on" : "off"}`);
    native.runtime.now = () => performance.now();
    native.runtime.platform = () => ({ platform: process.platform, arch: process.arch });
    function executeScript(source, filename) {
      const evaluate = () => vm.runInThisContext(source, { filename });
      const tasks = globalThis.PMJS && globalThis.PMJS.tasks;
      return tasks ? tasks.runGuest('browser', evaluate) : evaluate();
    }
    native.runtime.loadScript = (relative, transformSource) => {
      let source = native.runtime.readGameScript ? native.runtime.readGameScript(relative) : native.fs.readText(relative);
      if (source === null) throw new Error(`cannot load script: ${relative}`);
      if (transformSource) source = transformSource(source);
      return executeScript(source, path.join(options.gameRoot, relative));
    };
    native.runtime.runScript = source => executeScript(String(source), 'inline-script.js');
    const packageFile = [path.join(options.gameRoot, 'package.json'),
      ...(path.basename(options.gameRoot).toLowerCase() === 'www' ? [path.join(path.dirname(options.gameRoot), 'package.json')] : [])]
      .find(filename => fs.existsSync(filename));
    native.runtime.manifest = packageFile ? JSON.parse(fs.readFileSync(packageFile, 'utf8')) : {};
    native.runtime.arguments = options.guestArguments || [];
    native.runtime.reload = () => {
      if (reloadRequested) return true;
      if (!options.supervised) throw new Error('Session reload requires the runtime supervisor');
      try {
        if (globalThis.pmjsSteam) globalThis.pmjsSteam.flush();
        else if (globalThis.pmjsAchievements && globalThis.pmjsAchievements.initialized) globalThis.pmjsAchievements.flush();
      } catch (error) { console.error('[pmjs] reload blocked by save failure:', error); return false; }
      reloadRequested = true;
      if (dispatcher) dispatcher.stop();
      native.runtime.quit();
      gameLoop?.finish();
      return true;
    };
    subprocesses = createSubprocesses({ tasks: () => globalThis.PMJS.tasks,
      resolveDirectory: directory => {
        const virtual = path.posix.resolve('/game', String(directory).replace(/\\/g, '/'));
        const storage = virtual === '/save' || virtual.startsWith('/save/');
        const host = storage ? native.storage : native.fs;
        const relative = virtual === '/save' || virtual === '/game' ? '.' :
          storage ? virtual.slice(6) : virtual.startsWith('/game/') ? virtual.slice(6) : null;
        if (relative === null) throw new Error('working directory is outside the virtual filesystem');
        const physical = host.resolvePath(relative);
        if (physical === null) throw Object.assign(new Error('working directory does not exist'), { code: 'ENOENT' });
        return physical;
      }, openExternal: url => native.runtime.openExternal(url) });
    native.runtime.childProcess = subprocesses.api;
    const hostSetImmediate = hostTimers.setImmediate;
    native.runtime.scheduling = { ...hostTimers, nextTick: hostProcess.nextTick.bind(hostProcess) };
    const physicalDisplay = (native.runtime && typeof native.runtime.displaySize === 'function')
      ? native.runtime.displaySize()
      : {
          width: Number(process.env.PMJS_SCREEN_WIDTH || 640),
          height: Number(process.env.PMJS_SCREEN_HEIGHT || 480)
        };
    function hostFilesystem(service) {
      const methods = new Map();
      for (const name of Reflect.ownKeys(service)) {
        const value = Reflect.get(service, name);
        if (typeof value !== 'function' || methods.has(value)) continue;
        methods.set(value, function(...args) {
          const tasks = globalThis.PMJS && globalThis.PMJS.tasks;
          return tasks ? tasks.runHost(value, service, args) : value.apply(service, args);
        });
      }
      return new Proxy(service, {
        get(target, name) {
          const value = Reflect.get(target, name);
          // Guest replacements must keep their identity for guarded restoration.
          return methods.get(value) || value;
        }
      });
    }
    globalThis.NativeHost = { runtime: native.runtime, render: native.render,
      plugins: native.plugins, mv: native.mv, compression: native.compression,
      scene: native.scene, images: native.images, assets: native.assets, fs: hostFilesystem(native.fs),
      storage: hostFilesystem(native.storage), input: native.input, canvas: native.canvas,
      media: native.media, dialog: native.dialog, effects: native.effects,
      greenworks };
    globalThis.__pmjsBuiltinRequire = require;
    globalThis.__pmjsNativeRuntime = true;
    setRenderLimit(settings.frameRate());
    globalThis.__pmjsTimingConfig = {
      renderHz: timing.renderHz,
      catchupMode: timing.catchupMode
    };
    globalThis.__pmjsGameInfo = {
      title: options.title,
      width: options.width,
      height: options.height,
      displayWidth: physicalDisplay.width,
      displayHeight: physicalDisplay.height
    };
    if (!native.pollEvents()) { native.runtime.quit(); return; }
    // Preparation input belongs to the host screen, not the guest's first step.
    native.input.snapshot();
    native.input.consumePressed();
    removePromiseRejectionBridge = installPromiseRejectionBridge(hostProcess, {
      getTasks: () => dispatcher,
      reportUnhandled: (reason, promise, origin) => {
        if (typeof globalThis.pmjsReportUnhandledPromiseRejection !== 'function') throw reason;
        globalThis.pmjsReportUnhandledPromiseRejection(reason, promise, origin);
      },
      reportHandled: (promise, origin) => {
        if (typeof globalThis.pmjsReportHandledPromiseRejection !== 'function') return;
        globalThis.pmjsReportHandledPromiseRejection(promise, origin);
      }
    });

    diagnostics.stage('bootstrap');
    await new Promise((resolve, reject) => {
      hostSetImmediate(() => {
        try {
          vm.runInThisContext(fs.readFileSync(options.bootstrap, 'utf8'), {
            filename: options.bootstrap, displayErrors: true,
          });
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          dispatcher = globalThis.PMJS && globalThis.PMJS.tasks;
        }
      });
    });
    if (typeof globalThis.__pmjsTick !== 'function' ||
        typeof globalThis.__pmjsRender !== 'function') {
      throw new Error('bootstrap did not install __pmjsTick and __pmjsRender');
    }

    gameLoop = createGameLoop({ native, timing, settings, dispatcher, preparationLifecycle,
      diagnostics, memoryReclaimer, setRenderLimit, invalidations });
    if (reloadRequested) return { reload: true };
    await gameLoop.start(options, startupStarted);
    invalidations.flush(true);
    await invalidations.drain();
    if (globalThis.pmjsSteam) globalThis.pmjsSteam.flush();
    else if (globalThis.pmjsAchievements && globalThis.pmjsAchievements.initialized) globalThis.pmjsAchievements.flush();
    return { reload: reloadRequested };
  } catch (error) {
    try { invalidations.flush(true); } catch (_) {}
    try { native.runtime.quit(); } catch (_) {}
    throw error;
  } finally {
    gameLoop?.disposeCounter();
    if (settings) await settings.waitForSave();
    if (removePromiseRejectionBridge) removePromiseRejectionBridge();
    gameLoop?.cancel();
    if (dispatcher) dispatcher.stop();
    if (subprocesses) await subprocesses.stop();
    try { invalidations.flush(true); } catch (_) {}
    await invalidations.drain();
  }
}

module.exports = { runSession };
