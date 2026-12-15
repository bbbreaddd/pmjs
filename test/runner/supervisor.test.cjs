'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { sendSupervisorHeartbeat } = require('../../runner/index.cjs');
const { resolveDefaults } = require('../../runner/config.cjs');
const { fixture, native } = require('./fixtures.cjs');

test('supervisor heartbeat uses its captured Node process, not the guest process replacement', () => {
  const sent = [];
  const nodeProcess = { connected: true, send(message, callback) { sent.push(message); callback(); } };
  const previousProcess = globalThis.process;
  globalThis.process = { connected: false, send() { assert.fail('guest process must not receive supervisor IPC'); } };
  try {
    assert.equal(sendSupervisorHeartbeat(nodeProcess, { mapId: 3 }), true);
  } finally {
    globalThis.process = previousProcess;
  }
  assert.deepEqual(sent, [{ type: 'pmjs-heartbeat', heartbeat: { mapId: 3 } }]);
});

test('worker young-generation size is opt-in and validates game configuration', () => {
  assert.equal(resolveDefaults({}).v8SemiSpaceMiB, undefined);
  const options = fixture('globalThis.__pmjsTick=()=>{};');
  const config = path.join(path.dirname(options.bootstrap), 'young-generation.json');
  fs.writeFileSync(config, JSON.stringify({ v8SemiSpaceMiB: 8 }));
  assert.equal(resolveDefaults({ ...options, config }).v8SemiSpaceMiB, 8);
  assert.equal(resolveDefaults({ ...options, config, v8SemiSpaceMiB: 12 }).v8SemiSpaceMiB, 12);
  fs.writeFileSync(config, JSON.stringify({ v8TurboInlining: false }));
  assert.equal(resolveDefaults({ ...options, config }).v8TurboInlining, false);
  assert.equal(resolveDefaults({ ...options, config, v8TurboInlining: true }).v8TurboInlining, true);
  assert.equal(resolveDefaults({}).v8TurboInlining, undefined);
  assert.throws(() => resolveDefaults({ v8TurboInlining: 'false' }), /must be a boolean/);
  for (const value of [0, -1, 0.5, '8', Infinity])
    assert.throws(() => resolveDefaults({ v8SemiSpaceMiB: value }), /positive safe integer/);
});

test('worker V8 arguments honor configuration and explicit overrides', () => {
  const options = fixture('globalThis.__pmjsTick=()=>{};');
  const config = path.join(path.dirname(options.bootstrap), 'v8-arguments.json');
  assert.equal(resolveDefaults({}).v8Arguments, undefined);
  const flags = ['--invocation-count-for-turbofan=100'];
  fs.writeFileSync(config, JSON.stringify({ v8Arguments: flags }));
  assert.deepEqual(resolveDefaults({ ...options, config }).v8Arguments, flags);
  assert.deepEqual(resolveDefaults({ ...options, config, v8Arguments: [] }).v8Arguments, []);
  for (const value of [false, '--flag', [1], [''], ['script.js']])
    assert.throws(() => resolveDefaults({ v8Arguments: value }), /array of flags/);
});

test('supervisor reloads into fresh processes, rechecks scripts and preserves saved state', async () => {
  const { runSupervised } = require('../../runner/process/supervisor.cjs');
  const options = fixture('');
  const addon = require(options.addon);
  // Keep the fixture alive until the guest explicitly quits.
  fs.writeFileSync(options.addon, `let alive=true; const value=(${native.toString()})([]); value.pollEvents=()=>alive; value.runtime.quit=()=>{alive=false;}; module.exports=value;`);
  options.assetPreparation = 'off';
  let launches = 0;
  const result = await runSupervised(() => {
    launches++;
    const version = launches;
    fs.writeFileSync(options.bootstrap, `
      if(globalThis.sessionMarker) throw Error('globals survived reload');
      globalThis.sessionMarker=true;
      const previous = Number(NativeHost.storage.readText('counter') || 0);
      if(previous !== ${version - 1}) throw Error('save did not survive');
      NativeHost.storage.writeText('counter', String(previous+1));
      globalThis.pmjsSteam={flush(){NativeHost.storage.writeText('flushed',String(${version}));}};
      let ticked=false;
      globalThis.__pmjsTick=()=>{if(ticked)return;ticked=true;
        ${version < 3 ? 'NativeHost.runtime.reload();NativeHost.runtime.reload();' : 'NativeHost.runtime.quit();'}
      };
      globalThis.__pmjsRender=()=>{};
    `);
    return options;
  });
  assert.equal(result.code, 0);
  assert.equal(launches, 3);
  assert.equal(fs.readFileSync(path.join(options.saveRoot, 'counter'), 'utf8'), '3');
  assert.equal(fs.readFileSync(path.join(options.saveRoot, 'flushed'), 'utf8'), '3');
  assert.ok(addon);
});

test('supervisor propagates session failure without restarting', async () => {
  const { runSupervised } = require('../../runner/process/supervisor.cjs');
  const options = fixture('throw Error("session crash");');
  let launches = 0;
  const result = await runSupervised(() => { launches++; return { ...options, assetPreparation: 'off' }; });
  assert.equal(result.code, 1);
  assert.equal(launches, 1);
});

test('a failed reload flush leaves the current session running and permits a retry', async () => {
  const { runSupervised } = require('../../runner/process/supervisor.cjs');
  const options = fixture('');
  fs.writeFileSync(options.addon, `let alive=true; const value=(${native.toString()})([]); value.pollEvents=()=>alive; value.runtime.quit=()=>{alive=false;}; module.exports=value;`);
  options.assetPreparation = 'off';
  let launches = 0;
  const result = await runSupervised(() => {
    launches++;
    fs.writeFileSync(options.bootstrap, launches === 1 ? `
      let failed=true;
      globalThis.pmjsSteam={flush(){if(failed)throw Error('disk full');NativeHost.storage.writeText('flushed','yes');}};
      globalThis.__pmjsTick=()=>{
        if(NativeHost.runtime.reload()!==false)throw Error('failed flush accepted');
        NativeHost.storage.writeText('session-survived','yes');failed=false;
        if(NativeHost.runtime.reload()!==true)throw Error('retry rejected');
      };
      globalThis.__pmjsRender=()=>{};
    ` : `globalThis.__pmjsTick=()=>NativeHost.runtime.quit();globalThis.__pmjsRender=()=>{};`);
    return options;
  });
  assert.equal(result.code, 0); assert.equal(launches, 2);
  assert.equal(fs.readFileSync(path.join(options.saveRoot, 'session-survived'), 'utf8'), 'yes');
  assert.equal(fs.readFileSync(path.join(options.saveRoot, 'flushed'), 'utf8'), 'yes');
});

test('supervisor forwards termination to the active session without starting a replacement', async () => {
  const { runSupervised } = require('../../runner/process/supervisor.cjs');
  const options = fixture("NativeHost.storage.writeText('ready','yes');globalThis.__pmjsTick=()=>{};globalThis.__pmjsRender=()=>{};");
  fs.writeFileSync(options.addon, `let alive=true; const value=(${native.toString()})([]); value.pollEvents=()=>alive; value.runtime.quit=()=>{alive=false;}; module.exports=value;`);
  fs.mkdirSync(options.saveRoot, { recursive: true });
  let watcher, launches = 0;
  const ready = new Promise(resolve => {
    watcher = fs.watch(options.saveRoot, (_event, name) => { if (name === 'ready') resolve(); });
  });
  try {
    const running = runSupervised(() => { launches++; return { ...options, assetPreparation: 'off' }; });
    await ready;
    process.emit('SIGTERM');
    const result = await running;
    assert.equal(result.signal, 'SIGTERM'); assert.equal(launches, 1);
  } finally { watcher.close(); }
});

test('explicit V8 map limits retain their code-cache identity when starting the runner', () => {
  const runner = JSON.stringify(path.resolve(__dirname, '../../runner/index.cjs'));
  for (const flags of [['--max-valid-polymorphic-map-count=16'],
    ['--max-valid-polymorphic-map-count=4', '--max_valid_polymorphic_map_count=16']]) {
    const output = childProcess.execFileSync(process.execPath, [...flags, '-e', `
    const assert = require('node:assert/strict'), v8 = require('node:v8');
    const before = v8.cachedDataVersionTag();
    require(${runner}).run({}).then(() => { throw new Error('invalid runtime input accepted'); }, error => {
      assert.match(error.message, /required|addon/);
      assert.equal(v8.cachedDataVersionTag(), before, 'explicit V8 limit must survive runtime defaults');
    });
  `], {encoding:'utf8'});
    assert.match(output, /polymorphic_maps=16 /);
  }
});
