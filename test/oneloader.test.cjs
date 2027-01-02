'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { prepareGameFiles } = require('../runner/preparation/game-files.cjs');

function fixture() {
  const root = temporaryDirectory('oneloader-installed-'), gameRoot = path.join(root, 'game');
  function write(name, bytes) {
    const file = path.join(gameRoot, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
  }
  const mounts = [], native = { runtime: {}, fs: {
    exists: name => fs.existsSync(path.join(gameRoot, name)),
    resolvePath: name => path.join(gameRoot, name),
    readDirectory: name => fs.readdirSync(path.join(gameRoot, name)),
    isDirectory: name => fs.statSync(path.join(gameRoot, name)).isDirectory(),
    readBytes(name) {
      const mounted = mounts.length && path.join(mounts.at(-1), name);
      return fs.readFileSync(mounted && fs.existsSync(mounted) ? mounted : path.join(gameRoot, name));
    },
    readText(name) { try { return this.readBytes(name).toString('utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } },
    mountReadOnlyOverlay: name => mounts.push(name)
  } };
  const options = { gameRoot, saveRoot: path.join(root, 'save'), assetPreparation: { cacheRoot: path.join(root, 'cache') },
    gamePreparation: 'patches/omori/oneloader.cjs' };
  const install = html => { write('index.html', html || '<script src="modloader/early_loader.js"></script>'); write('modloader/early_loader.js', '// installed loader'); };
  return { root, gameRoot, write, native, options, mounts, install, prepare: () => prepareGameFiles(options, native) };
}

test('OneLoader integration is inactive without an installed loader', () => {
  const f = fixture(); f.write('mods/example/mod.json', 'invalid manifest is owned by OneLoader');
  assert.deepEqual(f.prepare(), []); assert.equal(f.native.runtime.oneLoader, undefined);
});

test('encrypted startup prepares settings without eagerly decoding maps or plugins', () => {
  const f = fixture(), crypto = require('node:crypto'), key = 'a'.repeat(32);
  const encrypt = text => {
    const iv = Buffer.alloc(16, 7), cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
    return Buffer.concat([iv, cipher.update(text), cipher.final()]);
  };
  f.write('js/main.js', 'const key = "' + key + '";');
  f.write('data/System.KEL', encrypt('{"encryptionKey":"media-key"}'));
  f.write('data/Map001.KEL', encrypt('{"events":[]}'));
  f.write('data/Map999.KEL', 'unreadable unused map');
  f.write('js/plugins/Example.OMORI', encrypt('globalThis.example = true;'));
  const roots = f.prepare();
  assert.deepEqual(fs.readdirSync(path.join(roots[0], 'data')), ['System.json']);
  assert.equal(fs.existsSync(path.join(roots[0], 'js')), false);
  assert.equal(f.native.runtime.readGameScript('js/plugins/Example.js'), 'globalThis.example = true;');
  assert.equal(f.native.runtime.gameFiles.canonical('data/Map001.KEL'), 'data/Map001.json');
  assert.equal(Buffer.from(f.native.runtime.gameFiles.readBytes('data/Map001.json')).toString(), '{"events":[]}');
  assert.throws(() => JSON.parse(Buffer.from(f.native.runtime.gameFiles.readBytes('data/Map999.json')).toString()));
});

test('installed index supplies script order and user-provided modules', async () => {
  const f = fixture(); f.install('<script>globalThis.installed = true;</script><script src="./custom.js"></script><script src="modloader/early_loader.js"></script>');
  f.write('custom.js', 'export const source = "user installation";');
  assert.deepEqual(f.prepare(), []);
  assert.deepEqual(f.native.runtime.oneLoader.scripts, [{ source: 'globalThis.installed = true;' }, { path: 'custom.js' }, { path: 'modloader/early_loader.js' }]);
  assert.equal((await f.native.runtime.oneLoader.importModule('custom.js')).source, 'user installation');
  f.write('index.html', '<script src="js/main.js"></script>');
  f.prepare();
  assert.equal(f.native.runtime.oneLoader, undefined);
  f.write('index.html', '<script src="modloader/early_loader.js"></script>');
  fs.unlinkSync(path.join(f.gameRoot, 'modloader/early_loader.js'));
  assert.throws(f.prepare, /installation is incomplete/);
});

test('published loader output is isolated, repairs cache corruption and refreshes native assets', async () => {
  const f = fixture(); f.install(); f.prepare();
  const refreshed = []; f.native.runtime.refreshAssets = async roots => refreshed.push(roots);
  const entries = () => [{ path: 'data/Actors.json', bytes: Buffer.from('[null,{"name":"modded"}]') },
    { path: 'js/plugins/added.js', bytes: Buffer.from('globalThis.added = true;') }];
  const publish = () => f.native.runtime.oneLoader.publish(entries());
  const root = await publish();
  assert.equal(await publish(), root);
  assert.deepEqual(refreshed, [[root]]);
  assert.equal(f.mounts.at(-1), root);
  assert.equal(fs.existsSync(path.join(f.gameRoot, 'data/Actors.json')), false);
  fs.writeFileSync(path.join(root, 'unexpected.txt'), 'extra');
  const target = path.join(root, 'data/Actors.json'), outside = path.join(f.root, 'outside.json');
  fs.writeFileSync(outside, entries()[0].bytes); fs.unlinkSync(target); fs.symlinkSync(outside, target);
  assert.equal(await publish(), root);
  assert.equal(fs.existsSync(path.join(root, 'unexpected.txt')), false);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
  assert.deepEqual(fs.readFileSync(outside), entries()[0].bytes);
  assert.deepEqual(fs.readFileSync(target), entries()[0].bytes);
});

test('invalid native output cannot publish a partial layer', async () => {
  const f = fixture(); f.install(); f.prepare();
  await assert.rejects(f.native.runtime.oneLoader.publish([{ path: '../escape', bytes: Buffer.from('bad') }]), /invalid prepared game file path/);
  assert.deepEqual(f.mounts, []);
  assert.deepEqual(fs.readdirSync(path.join(f.options.assetPreparation.cacheRoot, 'oneloader')), []);
});

test('native startup executes installed scripts and installed plugin patching', async () => {
  const events = [], scripts = {
    'modloader/start_game.js': 'function _start_game() { throw new Error("browser startup used"); }',
    'modloader/vfs_web.js': 'function _modLoader_install_debugger_vfs() { throw new Error("Chromium required"); }',
    'modloader/vfs_node.js': 'async function _modLoader_install_node_vfs() { throw new Error("duplicate filesystem"); }',
    'modloader/early_loader.js': 'globalThis.$modLoader = { overlayFS: {}, $runScripts: async name => events.push(name) }; _modLoader_install_node_vfs().then(_modLoader_install_debugger_vfs).then(_start_game);',
    'modloader/patchplugins.js': 'events.push("installed parameter patcher");'
  };
  const scope = { events, PMJS: { config: { omori: { decrypted: true } } }, nw: { App: { argv: [] } },
    pmjsMvLoadPluginManifest() { events.push('manifest'); }, pmjsMvInitializePlugins() { events.push('plugins'); },
    pmjsMvLoadEntrypoint() { events.push('main'); }, pmjsMvStart() { events.push('start'); } };
  scope.window = scope;
  scope.NativeHost = { runtime: { oneLoader: { scripts: Object.keys(scripts).filter(name => name !== 'modloader/patchplugins.js').map(name => ({ path: name })),
    async publish(entries) { for await (const _entry of entries) assert.fail('unexpected overlay'); if (!events.includes('native VFS')) events.push('native VFS'); } },
    async prepareInitialAssets() { events.push('prepare assets'); },
    loadScript(name) { vm.runInContext(scripts[name], context); }, runScript(source) { vm.runInContext(source, context); } } };
  const context = vm.createContext(scope);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../patches/omori/oneloader.js'), 'utf8'), context);
  await scope.PMJS.rpgmaker.start();
  assert.deepEqual(events, ['native VFS', 'manifest', 'installed parameter patcher', 'prepare assets', 'plugins', 'main', 'pre_window_onload', 'start']);
  assert.deepEqual(Array.from(scope.nw.App.argv), ['test']);
});

function guestFixture(early, patch = '', argv = []) {
  const f = fixture();
  const scripts = {
    'modloader/start_game.js': 'function _start_game() {}',
    'modloader/vfs_web.js': 'function _modLoader_install_debugger_vfs() {}',
    'modloader/early_loader.js': early
  };
  f.install(Object.keys(scripts).map(name => '<script src="' + name + '"></script>').join(''));
  for (const [name, source] of Object.entries(scripts)) f.write(name, source);
  f.write('modloader/patchplugins.js', patch);
  f.write('fonts/gamefont.css', '@font-face { font-family: GameFont; src: url(original.ttf); }');
  f.prepare();
  const scope = { Buffer, NativeHost: f.native, PMJS: { config: { omori: { decrypted: true } } }, nw: { App: { argv } },
    pmjsMvLoadPluginManifest() {}, pmjsMvInitializePlugins() {}, pmjsMvLoadEntrypoint() {}, pmjsMvStart() {} };
  scope.window = scope;
  const context = vm.createContext(scope);
  f.native.runtime.loadScript = name => vm.runInContext(f.native.fs.readText(name), context);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../js/pmjs-web/fonts.js'), 'utf8'), context);
  scope.PMJS.fonts.registerStylesheet(f.native.fs.readText('fonts/gamefont.css'), 'fonts/gamefont.css');
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../patches/omori/oneloader.js'), 'utf8'), context);
  return { ...f, scope, start: () => scope.PMJS.rpgmaker.start() };
}

test('published native movie loaders supersede only complete reviewed legacy pairs', async () => {
  const f = guestFixture(`globalThis.$modLoader = {
    overlayFS: { movies: { type: 'dir', children: { 'override.webm': { type: 'file' } } } },
    $runScripts: async name => {
    if (name === 'pre_window_onload') {
      Object.assign(PIXI.VideoBaseTexture, legacyPixi);
      Object.assign(Graphics, legacyGraphics);
    }
  } };
  globalThis._vfs_resolve_file = async () => Buffer.from('published movie');
  _modLoader_install_debugger_vfs().then(_start_game);`);
  f.write('movies/override.webm', 'original movie');
  const originalFromUrl = function(source) { return f.native.fs.readBytes(source).toString('utf8'); };
  const originalPlayVideo = function() {};
  const legacyPixi = { fromUrl() {}, destroy() {} };
  const legacyGraphics = { _playVideo() {}, _onVideoEnd() {} };
  const recognized = new Map([
    [legacyPixi.fromUrl, '1229ca1d2f3b5d2ba51b5a3ee75696610f872245786c5a88f1a4145cab5f086a'],
    [legacyPixi.destroy, '2dd3596dcb63bb2a4e061027924673ddcd6b8bc3f2b1adbcdc00169660885cc2'],
    [legacyGraphics._playVideo, '6f48a345ddc009e90e6be7ac382cc210483a92d10bc06f91ce33c6a78a4d5b47']
  ]);
  f.scope.PMJS.methods = { matchesSource: (method, source) => recognized.get(method) === source };
  f.native.media = { loadVideoAsync() {} };
  f.scope.PIXI = { VideoBaseTexture: { fromUrl: originalFromUrl } };
  f.scope.Graphics = { _playVideo: originalPlayVideo, _onVideoEnd() {} };
  f.scope.legacyPixi = legacyPixi;
  f.scope.legacyGraphics = legacyGraphics;
  const video = f.scope.PIXI.VideoBaseTexture;
  await f.start();
  assert.strictEqual(video.fromUrl, originalFromUrl);
  assert.equal(video.fromUrl('movies/override.webm'), 'published movie');
  assert.equal(Object.hasOwn(video, 'destroy'), false);
  assert.strictEqual(f.scope.Graphics._playVideo, legacyGraphics._playVideo);
  assert.strictEqual(f.scope.Graphics._onVideoEnd, legacyGraphics._onVideoEnd);
});

test('mod qualification pins hooks and loader code while normalizing randomized plugin identities', async () => {
  const source = `globalThis.$modLoader = { knownMods: new Map([['helper', {json: {id:'helper',version:'1',_flags:['randomize_plugin_name']},plugins:['js/plugins/'+randomPlugin+'.js']}]]),
    $execScripts: {pre_window_onload:[{req:false,data:hookBody}]}, overlayFS:{}, $runScripts:async()=>{} };
    _modLoader_install_debugger_vfs().then(_start_game);`;
  async function qualify(randomPlugin, hookBody = 'known hook', dependency = '', metadata = {}, data = '', target = 'data/CommonEvents.json') {
    const f = guestFixture(source);
    f.scope.__pmjsBuiltinRequire = require;
    f.scope.readGameBytes = name => f.native.fs.readBytes(name);
    f.scope.resolveGameFile = name => f.native.runtime.gameFiles.resolve(name) || name;
    f.scope.$plugins = [];
    const logs = [];
    Object.assign(f.scope, { randomPlugin, hookBody, console: { log: line => logs.push(line) } });
    if (dependency) f.write('modloader/dependency.js', dependency);
    await f.start();
    assert.ok(logs.includes('[pmjs] OneLoader knownMods=1 ids=["helper"]'));
    if (data) {
      f.write('data/CommonEvents.json', data);
      f.scope.$modLoader.knownMods.get('helper').files = [{injectionPoint:target}];
    }
    Object.assign(f.scope.$modLoader.knownMods.get('helper').json, metadata);
    return { ...f, identity: f.scope.PMJS.omori.modSourceIdentity() };
  }
  const first = await qualify('random-first'), second = await qualify('random-second');
  assert.equal(first.identity.digest, second.identity.digest);
  assert.equal(first.identity.pluginNames['random-first'], '@helper/0');
  assert.equal(second.identity.pluginNames['random-second'], '@helper/0');
  assert.notEqual((await qualify('random-first', 'changed hook')).identity.digest, first.identity.digest);
  assert.notEqual((await qualify('random-first', 'known hook', 'changed loader')).identity.digest, first.identity.digest);
  assert.notEqual((await qualify('random-first', 'known hook', '', {version:'2'})).identity.digest, first.identity.digest);
  await assert.rejects(qualify('random-first', 'known hook', '', {asyncExec:[{file:'early.js',runat:'when_discovered'}]}), /discovery hooks/);
  assert.notEqual((await qualify('random-first', 'known hook', '', {}, '[null]')).identity.digest,
    (await qualify('random-first', 'known hook', '', {}, '[null,{"trigger":1}]')).identity.digest);
  assert.equal((await qualify('random-first', 'known hook', '', {}, '[null]')).identity.digest,
    (await qualify('random-first', 'known hook', '', {}, '[null]', 'data/CommonEvents.KEL')).identity.digest);
  first.scope.$modLoader.$execScripts.pre_window_onload.push({req:false,data:'late hook'});
  await first.scope.$modLoader.$runScripts('pre_window_onload', {});
  assert.equal(first.identity.valid, false);
});

test('test-mode startup preserves loader flags and avoids duplicate test arguments', async () => {
  for (const args of [['--no-mods', '--trace-vfs'], ['test', '--dump-overlay']]) {
    const f = guestFixture('globalThis.receivedArguments = nw.App.argv.slice(); _start_game();', '', args);
    await f.start();
    assert.deepEqual(Array.from(f.scope.receivedArguments), ['test', ...args.filter(argument => argument !== 'test')]);
  }
});

for (const [mode, args] of [['no overlay', []], ['no mods', ['--no-mods']], ['safe mode', []]]) {
  test('OneLoader activates preparation during ' + mode + ' startup without publishing', async () => {
    const script = mode === 'safe mode'
      ? 'Promise.reject(new Error("mod conflict")).catch(() => _start_game());'
      : '_start_game();';
    const f = guestFixture(script, '', args);
    const events = [];
    f.native.runtime.oneLoader.publish = () => assert.fail('unexpected overlay publication');
    f.native.runtime.prepareInitialAssets = async () => { await Promise.resolve(); events.push('prepared'); };
    f.scope.pmjsMvInitializePlugins = () => events.push('plugins');
    await f.start();
    assert.deepEqual(events, ['prepared', 'plugins']);
  });
}

test('OneLoader startup rejects when preparation is cancelled or fails', async () => {
  for (const reason of ['asset preparation cancelled', 'preparation screen failed']) {
    const f = guestFixture('_start_game();');
    f.native.runtime.prepareInitialAssets = async () => { throw new Error(reason); };
    f.scope.pmjsMvInitializePlugins = () => assert.fail('plugins initialized after preparation failed');
    await assert.rejects(f.start(), { message: reason });
  }
});

test('encrypted startup obtains the shared game key and preserves loader flags', async () => {
  const key = 'a'.repeat(32), explicit = '--' + 'b'.repeat(32);
  for (const args of [[], ['--no-mods'], ['--trace-vfs', explicit]]) {
    const f = guestFixture('globalThis.receivedArguments = nw.App.argv.slice(); _start_game();', '', args);
    f.scope.PMJS.config.omori.decrypted = false;
    f.write('js/main.js', 'const key = "' + key + '";');
    await f.start();
    assert.deepEqual(Array.from(f.scope.receivedArguments), args.includes(explicit)
      ? [explicit, '--trace-vfs'] : ['--' + key, ...args]);
  }
  const f = guestFixture('globalThis.receivedArguments = nw.App.argv.slice(); _start_game();');
  f.scope.PMJS.config.omori.decrypted = false;
  f.write('runtime-config.json', JSON.stringify({ omori: { encryptionKeyFile: 'key.txt' } }));
  f.options.config = path.join(f.gameRoot, 'runtime-config.json');
  f.write('key.txt', key + '\n');
  f.prepare();
  await f.start();
  assert.equal(f.scope.receivedArguments[0], '--' + key);
  const testMode = guestFixture('globalThis.receivedArguments = nw.App.argv.slice(); _start_game();', '', ['--no-mods', 'test']);
  testMode.scope.PMJS.config.omori.decrypted = false;
  await testMode.start();
  assert.deepEqual(Array.from(testMode.scope.receivedArguments), ['test', '--no-mods']);
});

test('async injection hooks finish before plugin setup and failures reject startup', async () => {
  for (const fail of [false, true]) {
    const f = guestFixture(`
      globalThis.$modLoader = { overlayFS: {}, async $runScripts(place) {
        if (place === 'pre_plugin_injection') {
          await Promise.resolve(); await Promise.resolve();
          ${fail ? 'throw new Error("hook failed");' : 'globalThis.parameter = "from async hook";'}
        }
      } };
      _modLoader_install_debugger_vfs().then(_start_game).catch(error => { globalThis.loaderError = error; });
    `, '$modLoader.$runScripts("pre_plugin_injection", {});');
    let setup = false;
    f.scope.pmjsMvInitializePlugins = () => { setup = true; assert.equal(f.scope.parameter, 'from async hook'); };
    if (fail) { await assert.rejects(f.start(), /hook failed/); assert.equal(setup, false); }
    else { await f.start(); assert.equal(setup, true); }
  }
});

test('late hook files and font stylesheets reach native reads before the next startup stage', async () => {
  const f = guestFixture(`
    globalThis.$modLoader = { overlayFS: {}, async $runScripts(place) {
      await Promise.resolve();
      const entries = $modLoader.overlayFS;
      if (place === 'pre_game_start') {
        entries['late.txt'] = { type: 'file', data: Buffer.from('before plugins') };
        entries.fonts = { type: 'dir', children: { 'gamefont.css': { type: 'file', data:
          Buffer.from('@font-face { font-family: GameFont; src: url(translated.ttf); }') } } };
      } else if (place === 'pre_plugin_injection') {
        entries['late.txt'].data = Buffer.from('after injection hook');
      } else if (place === 'pre_window_onload') {
        entries['late.txt'].data = Buffer.from('before window load');
      } else if (place === 'after_startup') {
        delete entries['late.txt'];
      }
    } };
    globalThis._vfs_resolve_file = async name => {
      let entry; let directory = $modLoader.overlayFS;
      for (const part of name.split('/')) { entry = directory[part]; directory = entry.children; }
      return entry.data;
    };
    _modLoader_install_debugger_vfs().then(async () => {
      await $modLoader.$runScripts('pre_game_start', {}); await _start_game();
    });
  `, '$modLoader.$runScripts("pre_plugin_injection", {});');
  f.scope.pmjsMvLoadPluginManifest = () => {
    assert.equal(f.native.fs.readText('late.txt'), 'before plugins');
    assert.equal(f.scope.PMJS.fonts.getRegisteredFaces().gamefont.path, 'fonts/translated.ttf');
  };
  let prepared = false;
  f.scope.NativeHost.runtime.prepareInitialAssets = async () => {
    assert.equal(f.native.fs.readText('late.txt'), 'after injection hook');
    prepared = true;
  };
  f.scope.pmjsMvInitializePlugins = () => {
    assert.ok(prepared);
    assert.equal(f.native.fs.readText('late.txt'), 'after injection hook');
  };
  f.scope.pmjsMvStart = () => assert.equal(f.native.fs.readText('late.txt'), 'before window load');
  await f.start();
  await f.scope.$modLoader.$runScripts('after_startup', {});
  assert.equal(f.native.fs.readText('late.txt'), null);
});

test('overlay publication replaces ASCII case variants and preserves Unicode names', async () => {
  const f = fixture(); f.install(); f.prepare();
  const root = await f.native.runtime.oneLoader.publish([
    { path: 'img/Characters/$DW_SleepingChars.png', bytes: Buffer.from('backport') },
    { path: 'IMG/characters/$dw_sleepingchars.png', bytes: Buffer.from('mod') },
    { path: 'img/characters/É.png', bytes: Buffer.from('upper accent') },
    { path: 'img/characters/é.png', bytes: Buffer.from('lower accent') }
  ]);
  assert.deepEqual(fs.readdirSync(root), ['img']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'img')), ['Characters']);
  const directory = path.join(root, 'img/Characters');
  assert.deepEqual(fs.readdirSync(directory).sort(), ['$DW_SleepingChars.png', 'É.png', 'é.png']);
  assert.equal(fs.readFileSync(path.join(directory, '$DW_SleepingChars.png'), 'utf8'), 'mod');
  assert.equal(fs.readFileSync(path.join(directory, 'É.png'), 'utf8'), 'upper accent');
  assert.equal(fs.readFileSync(path.join(directory, 'é.png'), 'utf8'), 'lower accent');
});

test('plaintext loader mode exposes canonical YAML names for encrypted and mixed language files', async () => {
  const f = guestFixture('globalThis.$modLoader = { overlayFS: {}, $runScripts: async () => {} }; _modLoader_install_debugger_vfs().then(_start_game);');
  f.scope.PMJS.config.virtualFiles = { directoryEntryAliases: { languages: { '.yaml': '.HERO', '.custom': '.yaml' } } };
  await f.scope.PMJS.rpgmaker.start();
  assert.deepEqual(JSON.parse(JSON.stringify(f.scope.PMJS.config.virtualFiles.directoryEntryAliases.languages)), { '.custom': '.yaml', '.hero': '.yaml' });
});

test('installed encryption constructors receive the same content-aware decoder as later reads', () => {
  const f = fixture(); f.install();
  f.write('modloader/encryption.js', 'window._modloader_encryption = new (class Encryption { constructor() { this.system = JSON.parse(this.decrypt(require("fs").readFileSync("data/System.KEL")).toString()); } decrypt() { throw new Error("raw-only decoder"); } })();');
  f.prepare();
  const scope = { NativeHost: f.native, require: () => ({ readFileSync: () => Buffer.from('{"encryptionKey":"fixture"}') }) };
  scope.window = scope;
  vm.runInNewContext(f.native.runtime.readGameScript('modloader/encryption.js'), scope);
  assert.equal(scope._modloader_encryption.system.encryptionKey, 'fixture');
});

test('publication preserves authored language filenames rather than folded lookup keys', async () => {
  const f = guestFixture('globalThis.$modLoader = { overlayFS: { languages: { type: "dir", ogName: "Languages", children: { en: { type: "dir", children: { "system.hero": { ogName: "System.HERO" } } } } } }, $runScripts: async () => {} }; function _vfs_resolve_file() { return Buffer.from("confirm: OK"); } _modLoader_install_debugger_vfs().then(_start_game);');
  await f.start();
  assert.equal(fs.readFileSync(path.join(f.mounts.at(-1), 'Languages/en/System.yaml'), 'utf8'), 'confirm: OK');
});

test('test-mode assistant menus receive updater defaults without overwriting saved preferences', async () => {
  const source = 'globalThis.$modLoader = { isInTestMode: true, knownMods: new Map([["oneloader", {json:{version:"1.5"}}]]), config: {}, overlayFS: {}, $runScripts: async () => {} }; _modLoader_install_debugger_vfs().then(_start_game);';
  const f = guestFixture(source); await f.start();
  assert.equal(f.scope.$modLoader.config._autoUpdater.check, 'deny');
  assert.equal(f.scope.$modLoader.config._autoUpdater.lastCheckVersion, '1.5');
  const g = guestFixture(source.replace('config: {}', 'config: {_autoUpdater:{check:"allow"}}')); await g.start();
  assert.equal(g.scope.$modLoader.config._autoUpdater.check, 'allow');
});

test('plaintext non-JSON .json files pass through without failing AES decryption', () => {
  const f = fixture();
  f.write('js/main.js', 'const key = "' + 'a'.repeat(32) + '";');
  f.write('mods/example/data/Quests.json', 'quests:\n  Aubergine:\n    world: 1\n');
  f.write('mods/example/data/Short.json', 'short: 1\n');
  f.prepare();
  assert.equal(Buffer.from(f.native.runtime.gameFiles.readBytes('mods/example/data/Quests.json')).toString(), 'quests:\n  Aubergine:\n    world: 1\n');
  assert.equal(Buffer.from(f.native.runtime.gameFiles.readBytes('mods/example/data/Short.json')).toString(), 'short: 1\n');
  assert.throws(() => f.native.runtime.gameFiles.decode('data/Broken.KEL', Buffer.alloc(32, 0xff)), /cannot decode OMORI game file/);
  assert.throws(() => f.native.runtime.gameFiles.decode('data/Tiny.KEL', Buffer.from([0xff, 0xfe, 0xfd])), /truncated OMORI game file/);
});

test('encrypted loader mode exposes .HERO aliases for .yaml, .yml, and .hero language files in directory enumeration', async () => {
  const f = guestFixture('globalThis.$modLoader = { overlayFS: {}, $runScripts: async () => {} }; _modLoader_install_debugger_vfs().then(_start_game);');
  f.scope.PMJS.config.omori = { decrypted: false };
  f.scope.PMJS.config.virtualFiles = { directoryEntryAliases: { languages: { '.hero': '.yaml', '.custom': '.HERO' } } };
  f.scope.NativeHost.runtime.omoriFiles = { getEncryptionKey: () => '0123456789abcdef0123456789abcdef' };
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../js/pmjs-web/filesystem.js'), 'utf8'),
    vm.createContext(Object.assign(f.scope, { pathModule: path.posix, __pmjsBuiltinRequire: require })));
  await f.scope.PMJS.rpgmaker.start();
  assert.deepEqual(JSON.parse(JSON.stringify(f.scope.PMJS.config.virtualFiles.directoryEntryAliases.languages)),
    { '.custom': '.HERO', '.hero': '.HERO', '.yaml': '.HERO', '.yml': '.HERO' });
  const enumerated = Array.from(f.scope.gameDirectoryEntries('/game/languages/en',
    ['System.HERO', 'System.yaml', 'snaley_tragedy.yaml', 'other.hero', 'example.yml']));
  assert.deepEqual(enumerated, ['System.HERO', 'snaley_tragedy.HERO', 'other.HERO', 'example.HERO']);
});

test('gameFiles canonicalizes .yml language files and resolves .HERO reads to them', () => {
  const f = fixture();
  f.write('languages/en/snaley_tragedy.yml', 'message_1:\n  text: Hola\n');
  f.prepare();
  assert.equal(f.native.runtime.gameFiles.canonical('languages/en/snaley_tragedy.yml'), 'languages/en/snaley_tragedy.yaml');
  assert.equal(f.native.runtime.gameFiles.resolve('languages/en/snaley_tragedy.HERO'), 'languages/en/snaley_tragedy.yml');
  assert.equal(Buffer.from(f.native.runtime.gameFiles.readBytes('languages/en/snaley_tragedy.HERO')).toString(),
    'message_1:\n  text: Hola\n');
});

test('oneLoader.publish preserves unrelated backports, handles lowercase paths, avoids stale overlays, and syncs JS state', async () => {
  const f = fixture(); f.install();
  const list = Array.from({ length: 61 }, () => ({ code: 0, indent: 0, parameters: [] }));
  list[0] = { code: 356, indent: 0, parameters: ['AddChoice XX_GENERAL.message_4 Label1'] };
  list[57] = { code: 118, indent: 0, parameters: ['Label2'] };
  list[59] = { code: 356, indent: 0, parameters: ['ShowMessage dreamworld_extras_doomtomb.message_512'] };
  const baseMap343 = {
    width: 32,
    height: 53,
    events: Array.from({ length: 11 }, (_, id) => id === 10 ? {
      id: 10,
      pages: Array.from({ length: 7 }, (_, page) => page === 6 ? { list } : { list: [] })
    } : null)
  };
  const baseMap466 = {
    width: 33,
    height: 55,
    events: Array.from({ length: 83 }, () => null)
  };
  const tiled466 = {
    width: 33,
    height: 55,
    tilesets: [{ source: 'DW_Neighbors_Room.json', firstgid: 1 }],
    layers: [{
      name: 'GROUND - IV',
      type: 'tilelayer',
      data: (() => {
        const data = new Array(33 * 55).fill(0);
        for (const [x, y, idx] of [[14, 16, 158], [14, 17, 174], [14, 19, 121], [14, 20, 137],
          [16, 19, 155], [16, 20, 171], [18, 19, 122], [18, 20, 138]]) data[y * 33 + x] = 1 + idx;
        return data;
      })()
    }]
  };
  f.write('data/Map343.json', JSON.stringify(baseMap343));
  f.write('data/Map466.json', JSON.stringify(baseMap466));
  f.write('maps/map466.json', JSON.stringify(tiled466));
  f.write('img/characters/$DW_SleepingChars.png', Buffer.from('original-sheet'));
  f.prepare();
  // Simulate JS-side backport flag set during plugin loading.
  f.native.runtime.omoriBackports.textSkip = true;

  // 1. Lowercase override of Map343 preserves unrelated bedroom backport and JS flags.
  const root1 = await f.native.runtime.oneLoader.publish([
    { path: 'data/map343.KEL', bytes: Buffer.from(JSON.stringify(baseMap343)) }
  ]);
  assert.equal(f.native.runtime.omoriBackports.summoningCircleGuard, true);
  assert.equal(f.native.runtime.omoriBackports.sleepingCharacters, true);
  assert.equal(f.native.runtime.omoriBackports.textSkip, true);
  const repaired = JSON.parse(fs.readFileSync(path.join(root1, 'data/map343.json'), 'utf8'));
  assert.equal(repaired.events[10].pages[6].list[0].code, 111);

  // 2. Replacing only Map466 with an incompatible map clears sleepingCharacters and leaves original Tiled map untouched.
  const root2 = await f.native.runtime.oneLoader.publish([
    { path: 'data/Map466.json', bytes: Buffer.from(JSON.stringify({ width: 10, height: 10, events: [] })) }
  ]);
  assert.equal(f.native.runtime.omoriBackports.sleepingCharacters, undefined);
  assert.equal(f.native.runtime.omoriBackports.summoningCircleGuard, true);
  assert.equal(fs.existsSync(path.join(root2, 'maps/map466.json')), false);

  // 3. Removing the Map466 override on a later publish restores sleepingCharacters from original unbackported inputs.
  const root3 = await f.native.runtime.oneLoader.publish([
    { path: 'data/map343.KEL', bytes: Buffer.from(JSON.stringify(baseMap343)) }
  ]);
  assert.equal(f.native.runtime.omoriBackports.sleepingCharacters, true);
  assert.equal(f.native.runtime.omoriBackports.summoningCircleGuard, true);

  // 4. Publishing identical input twice produces identical root and status.
  const root4 = await f.native.runtime.oneLoader.publish([
    { path: 'data/map343.KEL', bytes: Buffer.from(JSON.stringify(baseMap343)) }
  ]);
  assert.equal(root4, root3);

  // 5. Custom incompatible Map343 is preserved and clears summoningCircleGuard.
  const customMap = { events: [null] };
  const customRoot = await f.native.runtime.oneLoader.publish([
    { path: 'data/Map343.json', bytes: Buffer.from(JSON.stringify(customMap)) }
  ]);
  assert.equal(f.native.runtime.omoriBackports.summoningCircleGuard, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(customRoot, 'data/Map343.json'), 'utf8')), customMap);
});

test('ESP six-option System.yaml preserves translations, qualifies Omori BASE, and syncs automatically before plugins', async () => {
  const f = fixture();
  f.install('<script src="modloader/start_game.js"></script><script src="modloader/vfs_web.js"></script><script src="modloader/early_loader.js"></script>');
  f.write('js/libs/js-yaml-master/index.js',
    'module.exports = { safeLoad: s => JSON.parse(s), dump: v => JSON.stringify(v) };');
  const v1System = {
    plugins: { optionsMenu: { general: {
      screenResolution: { name: 'RES' }, fullScreen: { name: 'FS' },
      gamepadTips: { name: 'GP' }, battleLogSpeed: { name: 'BLS' }, alwaysDash: { name: 'AD' }
    } } }
  };
  const espSystem = {
    plugins: { optionsMenu: { general: {
      screenResolution: { name: 'RESOLUCIÓN' }, fullScreen: { name: 'PANTALLA COMPLETA' },
      gamepadTips: { name: 'CONSEJOS' }, textSkip: { name: 'SALTAR TEXTO' },
      battleLogSpeed: { name: 'VELOCIDAD' }, alwaysDash: { name: 'CORRER' }
    } } }
  };
  f.write('languages/en/System.yaml', JSON.stringify(v1System));
  f.write('modloader/start_game.js', 'function _start_game() {}');
  f.write('modloader/vfs_web.js', 'function _modLoader_install_debugger_vfs() {}');
  f.write('modloader/patchplugins.js', '');
  f.write('modloader/early_loader.js',
    'globalThis.$modLoader = { overlayFS: { languages: { type: "dir", children: { en: { type: "dir", children: { "System.yaml": {} } } } } }, $runScripts: async () => {} };' +
    'function _vfs_resolve_file() { return Buffer.from(' + JSON.stringify(JSON.stringify(espSystem)) + '); }' +
    '_modLoader_install_debugger_vfs().then(_start_game);');
  f.prepare();
  const pluginHooks = { loaded: {} };
  let guestBackportsAtPluginInit = null;
  const scope = {
    Buffer, NativeHost: f.native, PMJS: {
      config: { omori: { decrypted: true } },
      plugins: {
        interceptLoad() {},
        onLoading() {},
        onLoaded(name, _id, fn) { pluginHooks.loaded[name] = fn; }
      }
    },
    nw: { App: { argv: [] } },
    ConfigManager: { makeData: () => ({ a: 1 }), applyData: () => {}, restoreDefaultConfig: () => {} },
    pmjsMvLoadPluginManifest() {},
    pmjsMvInitializePlugins() {
      guestBackportsAtPluginInit = scope.PMJS.omori.backports;
      pluginHooks.loaded['Omori BASE']();
    },
    pmjsMvLoadEntrypoint() {},
    pmjsMvStart() {}
  };
  scope.window = scope;
  const context = vm.createContext(scope);
  f.native.runtime.loadScript = name => vm.runInContext(f.native.fs.readText(name), context);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../patches/omori/v1-compatibility.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../patches/omori/oneloader.js'), 'utf8'), context);
  await scope.PMJS.rpgmaker.start();
  assert.equal(guestBackportsAtPluginInit.generalOptionsSchema, true);
  assert.equal(JSON.parse(f.native.fs.readText('languages/en/System.yaml')).plugins.optionsMenu.general.textSkip.name,
    'SALTAR TEXTO');
  assert.equal(scope.ConfigManager.makeData().textSkip, false);
  scope.ConfigManager.applyData({ textSkip: true });
  assert.equal(scope.ConfigManager.textSkip, true);
});

test('publication failure preserves prior omoriBackports and loadEncrypted yields to plaintext overrides', async () => {
  const f = fixture(); f.install();
  f.write('js/libs/js-yaml-master/index.js',
    'module.exports = { safeLoad: s => JSON.parse(s), dump: v => JSON.stringify(v) };');
  f.write('languages/en/System.yaml', JSON.stringify({
    plugins: { optionsMenu: { general: {
      screenResolution: {}, fullScreen: {}, gamepadTips: {}, battleLogSpeed: {}, alwaysDash: {}
    } } }
  }));
  f.prepare();
  assert.equal(f.native.runtime.omoriBackports.generalOptionsSchema, true);
  f.native.fs.mountReadOnlyOverlay = () => { throw new Error('mount failed'); };
  await assert.rejects(f.native.runtime.oneLoader.publish([
    { path: 'languages/en/System.yaml', bytes: Buffer.from('{}') }
  ]), /mount failed/);
  assert.equal(f.native.runtime.omoriBackports.generalOptionsSchema, true);

  const imgScope = {
    GenericElement: function() {},
    PMJS: { images: { shouldRetainPixels: () => false, loadCompleted() {} }, tasks: { enqueue(fn) { fn(); } } },
    NativeHost: {
      fs: { exists: p => p === 'img/system/items/itemCharms.png' },
      images: { loadEncryptedAsync() { throw new Error('must not load encrypted'); } }
    },
    decodeResourceUrlPath: u => u
  };
  imgScope.window = imgScope;
  vm.runInContext(
    fs.readFileSync(path.resolve(__dirname, '../js/pmjs-web/image-element.js'), 'utf8'),
    vm.createContext(imgScope));
  assert.equal(imgScope.PMJS.images.loadEncrypted(
    new imgScope.NativeImage(), 'img/system/items/itemCharms.rpgmvp', 'k', 'img/system/items/itemCharms.png'), false);
});

test('runner defers preparation until OneLoader publishes the startup overlay and reuses its catalog', async t => {
  const { createPreparationLifecycle } = require('../runner/preparation/startup.cjs');
  const { preparationLocks } = require('./helpers/preparation-lock.cjs');
  const { png } = require('./helpers/png.cjs');
  const crypto = require('node:crypto');
  const f = fixture(); f.install();
  const original = png(1, 1, Buffer.from([1, 2, 3, 255]));
  const replacement = png(1, 1, Buffer.from([4, 5, 6, 255]));
  f.write('img/pictures/a.png', original);
  f.write('data/System.json', '{}');
  const resolve = source => {
    const mounted = f.mounts.length && path.join(f.mounts.at(-1), source);
    const file = mounted && fs.existsSync(mounted) ? mounted : path.join(f.gameRoot, source);
    return fs.existsSync(file) ? file : null;
  };
  const enumerate = root => fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(root, entry.name);
    return entry.isDirectory() ? enumerate(file).map(name => entry.name + '/' + name) : [entry.name];
  });
  f.native.fs.exists = source => !!resolve(source);
  f.native.fs.inventory = () => [...new Set([...enumerate(f.gameRoot), ...(f.mounts.length ? enumerate(f.mounts.at(-1)) : [])])];
  f.native.pollEvents = () => true;
  f.native.runtime.memory = { snapshot: () => null };
  f.native.storage = { readText: () => null };
  let generated = 0;
  f.native.assets = { ...preparationLocks(), sourcePath: resolve,
    sourceIdentity: source => crypto.createHash('sha256').update(resolve(source)).update(fs.readFileSync(resolve(source))).digest('hex'),
    processImage(source, directory, recipe, input) {
      generated++;
      fs.writeFileSync(path.join(directory, 'page-0.png'), fs.readFileSync(input || resolve(source)));
      return { version: 1, width: 1, height: 1, pages: [{ path: 'page-0.png', width: 1, height: 1 }],
        cells: [{ rect: [0,0,1,1], crop: [0,0,1,1], page: 0, atlas: [0,0,1,1], fill: [0,0,0,0] }] };
    },
    installPrepared(entries, capture) {
      for (const entry of entries) if (capture) entry.pageIdentities = ['page-id'];
      return { accepted: entries.map(entry => entry.source), rejected: [] };
    },
    installPreparedCatalog(entries) {
      for (const entry of entries) assert.equal(entry.sourceIdentity, this.sourceIdentity(entry.source), 'catalog must rebind physical sources');
      return { accepted: entries.map(entry => entry.source), rejected: [] };
    },
    installDerivedCatalog: () => ({ accepted: [], rejected: [] })
  };
  Object.assign(f.options, { width: 64, height: 64 });
  Object.assign(f.options.assetPreparation, { enabled: true, maps: false, pageCodec: 'png', workspaceBytes: 1024 * 1024 });
  t.mock.method(console, 'log', () => {});
  for (let launch = 0; launch < 3; launch++) {
    let preparations = 0;
    f.options.preparedGameRoots = f.prepare();
    const lifecycle = createPreparationLifecycle(f.options, f.native, null, {
      onPrepared: () => { ++preparations; }
    });
    assert.equal(lifecycle.deferred, true);
    f.native.runtime.refreshAssets = lifecycle.refresh;
    const randomName = crypto.randomBytes(32).toString('hex');
    const entries = [
      { path: 'js/plugins/' + randomName + '.js', bytes: Buffer.from('plugin') },
      { path: 'img/pictures/a.png', bytes: replacement },
      { path: 'languages/help.yaml', bytes: Buffer.from('revision: ' + launch) }
    ];
    const aliases = { ['js/plugins/' + randomName + '.js']: '@assistant/0' };
    const early = await f.native.runtime.oneLoader.publish(entries.slice(0, 1), aliases);
    assert.deepEqual(f.options.preparedGameRoots, [early]);
    const effective = await f.native.runtime.oneLoader.publish(entries, aliases);
    assert.deepEqual(f.options.preparedGameRoots, [effective]);
    assert.equal(preparations, 0, 'early publications leave preparation deferred');
    const activation = lifecycle.activateInitial();
    assert.equal(lifecycle.activateInitial(), activation);
    await activation;
    assert.equal(lifecycle.activateInitial(), activation);
    assert.equal(preparations, 1);
    if (launch > 0) assert.equal(f.native.assets.preparationStats.catalogHit, true);
    await f.native.runtime.oneLoader.publish(entries, aliases);
    assert.equal(preparations, 1, 'repeating the same publication leaves prepared assets installed');
    await f.native.runtime.oneLoader.publish([
      ...entries.slice(0, 1).map(entry => ({ ...entry, bytes: Buffer.from('unrelated plugin edit') })), entries[1]
    ]);
    assert.equal(f.native.assets.preparationStats.catalogHit, true);
    assert.equal(preparations, 2, 'a changed late publication refreshes preparation');
  }
  assert.equal(generated, 1, 'only the replacement texture requires startup preparation');
  for (let index = 0; index < 5; index++)
    await f.native.runtime.oneLoader.publish([{ path: 'img/pictures/a.png', bytes: png(1, 1, Buffer.from([20 + index, 5, 6, 255])) }]);
  const beforeDisable = generated;
  await f.native.runtime.oneLoader.publish([{ path: 'js/plugins/disabled.js', bytes: Buffer.from('plugin') }]);
  assert.equal(generated, beforeDisable + 1, 'disabling the replacement prepares the original texture for the first time');

  for (const failure of [false, true]) {
    const options = { ...f.options, assetPreparation: { ...f.options.assetPreparation,
      cacheRoot: path.join(f.options.assetPreparation.cacheRoot, failure ? 'failure' : 'cancelled') } };
    if (failure) {
      f.native.runtime.preparationProgress = () => { throw new Error('preparation screen failed'); };
    } else {
      f.native.assets.tryAcquirePreparationLock = () => null;
      f.native.pollEvents = () => false;
    }
    const lifecycle = createPreparationLifecycle(options, f.native, null);
    const activation = lifecycle.activateInitial();
    await assert.rejects(activation, failure ? /preparation screen failed/ : /asset preparation cancelled/);
    assert.equal(lifecycle.activateInitial(), activation);
  }
});


test('late script hooks revoke search qualification before executing or publishing changes', async () => {
  const f = guestFixture('globalThis.$modLoader = { overlayFS: {}, $runScripts: async () => { if (globalThis.observeHook) observeHook(); } }; _modLoader_install_debugger_vfs().then(_start_game);');
  await f.start();
  let revoked = false;
  f.scope.observeHook = () => assert.equal(revoked, true);
  f.scope.PMJS.omoriSearchQualification = { revoke() { revoked = true; } };
  const original = f.scope.$modLoader.$runScripts;
  await original.call(f.scope.$modLoader, 'after_startup', {});
  assert.equal(revoked, true);
});
