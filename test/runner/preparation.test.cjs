'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { run } = require('../../runner/index.cjs');
const { phaseStatus } = require('../../runner/preparation/index.cjs');
const { createPreparationLog } = require('../../runner/preparation/progress.cjs');
const { fixture, native } = require('./fixtures.cjs');

test('preparation logs bounded heartbeats, current work and phase durations with a monotonic clock', () => {
  let clock = 0;
  const lines = [];
  const reporter = createPreparationLog({ stage: 'images', codec: 'lz4', cacheRoot: '/cache', verifyHashes: false },
    { now: () => clock, log: line => lines.push(line) });
  reporter.progress({ phase: 'validate', completed: 0, total: 2 });
  clock = 2000;
  reporter.progress({ phase: 'prepare', source: 'img/a\n.png', completed: 0, total: 2 });
  clock = 9999; reporter.heartbeat();
  assert.equal(lines.some(line => line.includes('event=progress')), false);
  clock = 10000; reporter.heartbeat();
  const heartbeat = lines.at(-1);
  assert.match(heartbeat, /phase=prepare elapsed_ms=10000.0 phase_elapsed_ms=8000.0 no_progress_ms=8000.0/);
  assert.ok(heartbeat.includes('source="img/a\\n.png"'));
  reporter.heartbeat();
  assert.equal(lines.filter(line => line.includes('event=progress')).length, 1);
  clock = 12000;
  reporter.finish({ status: 'complete', generated: 2, installed: 2, validation: { hashedFiles: 2, hashedBytes: 400 } });
  assert.match(lines.at(-1), /status=complete cache=cold duration_ms=12000.0/);
  assert.match(lines.at(-1), /hashed_files=2 hashed_bytes=400/);
  assert.match(lines.at(-1), /phase_ms=\{"start":0,"validate":2000,"prepare":10000\}/);
  const count = lines.length;
  clock = 30000; reporter.heartbeat(); reporter.finish({});
  assert.equal(lines.length, count);
});

test('preparation summaries distinguish cache reuse, partial generation, failure and cancellation', () => {
  for (const [result, expected] of [
    [{ generated: 0, hits: 20 }, 'status=complete cache=warm'],
    [{ generated: 1, hits: 20 }, 'status=complete cache=mixed'],
    [{ generated: 1, indexedNegative: 20 }, 'status=complete cache=mixed'],
    [{ generated: 0 }, 'status=complete cache=empty'],
    [{ generated: 0, hits: 20, cancelled: true }, 'status=cancelled cache=incomplete'],
    [{ generated: 0, cancelled: true, error: 'map preparation cancelled' }, 'status=cancelled cache=incomplete'],
    [{ generated: 0, hits: 20, failedFiles: 1 }, 'status=partial cache=incomplete'],
    [{ generated: 1, prepared: 2, installed: 1 }, 'status=partial cache=incomplete'],
    [{ generated: 1, installFailures: 1 }, 'status=partial cache=incomplete'],
    [{ generated: 0, hits: 20, error: 'disk failed' }, 'status=failed cache=incomplete']
  ]) {
    const lines = [];
    const reporter = createPreparationLog({ stage: 'images', codec: 'lz4', cacheRoot: '/cache', verifyHashes: false },
      { now: () => 0, log: line => lines.push(line) });
    reporter.finish({ ...result, status: phaseStatus(result) });
    assert.ok(lines.at(-1).includes(expected), lines.at(-1));
  }
});

test('runner logs cold and validated warm preparation before boot and includes total startup time', async t => {
  const options = fixture('NativeHost.input.checkBoot(); globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};');
  options.mapPreparation = 'off';
  fs.mkdirSync(path.join(options.gameRoot, 'img/pictures'), { recursive: true });
  fs.writeFileSync(path.join(options.gameRoot, 'img/pictures/test.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64'));
  const host = require(options.addon);
  host.assets.processImage = async () => null;
  host.assets.installPrepared = () => ({ accepted: [], rejected: [] });
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  t.mock.method(console, 'warn', () => {});
  let booted = false;
  host.input.checkBoot = () => { booted = true; };
  host.pollEvents = () => !booted;
  for (const cache of ['cold', 'warm']) {
    booted = false;
    await run(options);
    const summary = lines.findIndex(line => line.includes('event=finish status=complete cache='+cache));
    const ready = lines.findIndex(line => line.includes('[pmjs] ready'));
    assert.ok(summary >= 0 && ready > summary, lines.join('\n'));
    assert.match(lines[ready], /startup_ms=\d+\.\d/);
    assert.ok(lines.some(line => /preparation event=finish status=complete duration_ms=\d+\.\d/.test(line)));
    lines.length = 0;
  }
  options.mapPreparation = 'on';
  fs.mkdirSync(path.join(options.gameRoot, 'data'), { recursive: true });
  fs.writeFileSync(path.join(options.gameRoot, 'data/Map001.json'), '{}');
  booted = false;
  await run(options);
  const imageFinish = lines.findIndex(line => line.includes('stage=images event=finish'));
  const mapStart = lines.findIndex(line => line.includes('stage=maps event=start'));
  assert.ok(imageFinish >= 0 && imageFinish < mapStart);
  assert.ok(lines.some(line => line.includes('stage=maps event=finish status=failed cache=incomplete')));
  assert.ok(lines.some(line => line.includes('preparation event=finish status=failed')));
});

test('a retryable map failure reports partial preparation for the phase and startup', async t => {
  const { prepareStartupAssets } = require('../../runner/preparation/startup.cjs');
  const f = require('../helpers/map-preparation.cjs').fixture(t);
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  t.mock.method(console, 'warn', () => {});
  f.native.runtime = {};
  f.native.pollEvents = () => true;
  t.mock.method(f.native.assets, 'processTiles', async () => { throw new Error('temporary I/O failure'); }, { times: 1 });
  const options = { gameRoot: f.gameRoot, saveRoot: path.dirname(f.cacheRoot), rebuildRequest: null,
    assetPreparation: { enabled: false, maps: true, cacheRoot: f.cacheRoot } };
  await prepareStartupAssets(options, f.native);
  const summary = JSON.parse(lines.find(line => line.startsWith('[pmjs] preparation summary ')).split('summary ')[1]);
  assert.equal(summary.maps.failed, 1);
  assert.ok(lines.some(line => line.includes('stage=maps event=finish status=partial cache=incomplete')), lines.join('\n'));
  assert.ok(lines.some(line => line.includes('preparation event=finish status=partial')));
  lines.length = 0;
  await prepareStartupAssets(options, f.native);
  assert.ok(lines.some(line => line.includes('stage=maps event=finish status=complete')));
  assert.ok(lines.some(line => line.includes('preparation event=finish status=complete')));
});

test('unnamed native invalidations discard the startup catalog before shutdown', async t => {
  const options = fixture('NativeHost.input.checkBoot(); globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};');
  options.mapPreparation = 'off';
  const host = require(options.addon);
  host.assets.processImage = async () => null;
  host.assets.installPrepared = () => ({ accepted: [], rejected: [] });
  host.assets.installPreparedCatalog = () => ({ accepted: [], rejected: [] });
  host.assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  let booted = false, report = false;
  host.input.checkBoot = () => { booted = true; };
  host.pollEvents = () => !booted;
  host.assets.consumePreparationInvalidations = () => report ? (report = false, 3) : 0;
  host.assets.consumePreparationFailures = () => [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await run(options);
  const root = path.join(options.saveRoot, 'asset-cache/preparation-v1');
  const catalog = path.join(root, fs.readdirSync(root)[0], 'startup-catalog.json');
  assert.equal(fs.existsSync(catalog), true);
  booted = false; report = true;
  await run(options);
  assert.equal(fs.existsSync(catalog), false);
});

test('preparation cancellation polls the host, waits for its worker and prevents guest boot', async () => {
  const f = fixture('throw new Error("guest must not boot after cancellation");');
  fs.mkdirSync(path.join(f.gameRoot, 'img/pictures'), { recursive: true });
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/test.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const marker = path.join(f.gameRoot, 'closed');
  fs.writeFileSync(f.addon, `
    const native = (${native.toString()})([false]);
    let workerStarted = false;
    native.pollEvents = () => !workerStarted;
    native.assets.processImage = () => {
      workerStarted = true;
      return new Promise(resolve => setTimeout(() => resolve(null), 50));
    };
    native.assets.installPrepared = () => { throw new Error('cancelled preparation must not install'); };
    native.runtime.quit = () => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'closed');
    module.exports = native;
  `);
  await run(f);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'closed');
  assert.deepEqual(fs.readdirSync(path.join(f.saveRoot, 'asset-cache/preparation-v1', fs.readdirSync(path.join(f.saveRoot, 'asset-cache/preparation-v1'))[0], 'entries')), []);
});

test('settings stays open while preparation completes and the guest starts', { timeout: 10000 }, async t => {
  const clock = require('node:perf_hooks').performance;
  const oldNow = Object.getOwnPropertyDescriptor(clock, 'now');
  let now = 50000, shown = 0, guestBooted = false, cleared = 0;
  const progressPresentations = [];
  Object.defineProperty(clock, 'now', { configurable: true, value: () => now });
  const f = fixture('NativeHost.input.checkBoot(); globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};');
  fs.mkdirSync(path.join(f.gameRoot, 'img/pictures'), { recursive: true });
  fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/test.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const host = require(f.addon);
  host.pollEvents = () => !guestBooted && !t.signal.aborted;
  host.input.snapshot = () => {
    now += 100;
    return { gamepads: [{ connected: true, instance: 1,
      buttonsDown: [16, 0], buttonsPressed: [], axes: [0, 0] }] };
  };
  host.input.checkBoot = () => { assert(shown > 0); guestBooted = true; };
  host.runtime.preparationProgress = value => { progressPresentations.push(value); };
  host.runtime.preparationClear = () => { cleared++; };
  host.runtime.settingsOverlay = () => ({ hasFont: true });
  let finishPreparation;
  t.signal.addEventListener('abort', () => finishPreparation?.(null), { once: true });
  host.runtime.settingsPresent = visible => {
    if (visible) { shown++; finishPreparation?.(null); }
  };
  host.assets.processImage = () => new Promise(resolve => {
    finishPreparation = resolve;
    if (shown || t.signal.aborted) resolve(null);
  });
  host.assets.installPrepared = () => ({ accepted: [], rejected: [] });
  try {
    await run(f);
    assert(shown > 0);
    assert(guestBooted);
    assert(progressPresentations.some(value => value.force && value.present === false));
    assert.equal(cleared, 1);
  } finally {
    if (oldNow) Object.defineProperty(clock, 'now', oldNow);
    else delete clock.now;
  }
});

for (const failure of ['poll', 'presentation', 'progress callback']) {
  test('preparation ' + failure + ' failure stops work and rejects with the original error', async () => {
    const f = fixture('throw new Error("guest must not boot after preparation failure");');
    fs.mkdirSync(path.join(f.gameRoot, 'img/pictures'), { recursive: true });
    fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/test.png'),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    fs.writeFileSync(path.join(f.gameRoot, 'img/pictures/test2.png'),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    fs.writeFileSync(f.addon, `
      const native = (${native.toString()})();
      const failure = ${JSON.stringify(failure)};
      const error = new Error('preparation host failed');
      let workerStarted = false, finish;
      native.error = error;
      native.settled = false;
      native.closed = false;
      native.jobs = 0;
      native.pollEvents = () => {
        if (workerStarted && failure === 'poll') {
          setImmediate(finish);
          throw error;
        }
        return true;
      };
      native.runtime.preparationProgress = progress => {
        if (progress.terminal) throw new Error('later progress failed');
        if (failure === 'progress callback' && progress.phase === 'prepare') {
          setImmediate(finish);
          throw error;
        }
        if (failure === 'presentation' && workerStarted) {
          setImmediate(finish);
          throw error;
        }
      };
      native.assets.processImage = () => {
        native.jobs++;
        workerStarted = true;
        return new Promise(resolve => {
          finish = () => { native.settled = true; resolve(null); };
        });
      };
      native.assets.installPrepared = () => { throw new Error('failed preparation must not install'); };
      native.runtime.quit = () => { native.closed = true; };
      module.exports = native;
    `);
    const host = require(f.addon);
    await assert.rejects(run(f), error => error === host.error);
    assert.equal(host.settled, true);
    assert.equal(host.jobs, 1);
    assert.equal(host.closed, true);
    assert.deepEqual(fs.readdirSync(path.join(f.saveRoot, 'asset-cache/preparation-v1', fs.readdirSync(path.join(f.saveRoot, 'asset-cache/preparation-v1'))[0], 'entries')), []);
  });
}
