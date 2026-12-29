'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { run } = require('../../runner/index.cjs');
const { parseTimingConfig, resolveSwapDefault } = require('../../runner/config.cjs');
const { advanceDeadline } = require('../../runner/game-loop.cjs');
const { fixture } = require('./fixtures.cjs');

for (const preparation of ['off', 'enabled', 'warm']) {
  for (const held of [false, true]) {
    test(`guest handoff discards startup input with preparation ${preparation} and controls ${held ? 'held' : 'released'}`, async () => {
      const options = fixture(`
        NativeHost.input.checkBoot();
        globalThis.__pmjsTick=()=>{}; globalThis.__pmjsRender=()=>{};
      `);
      options.assetPreparation = preparation === 'off' ? 'off' : 'on';
      options.mapPreparation = 'off';
      const host = require(options.addon);
      const calls = [];
      let booted, state, boots = 0;
      host.initialize = () => { booted = false; };
      host.pollEvents = () => {
        if (booted) return false;
        calls.push('poll');
        state = { keysDown: held ? [13] : [], keysPressed: [13],
          keyEvents: [{ keyCode: 13, down: true }, { keyCode: 13, down: false }],
          pointerEvents: [{ type: 'mousedown' }, { type: 'mouseup' }],
          gamepads: [{ index: 0, instance: 7, connected: true,
            buttonsDown: held ? [0] : [], buttonsPressed: [0], axes: held ? [0.75, 0] : [0, 0] }] };
        return true;
      };
      host.input.snapshot = () => {
        calls.push('snapshot');
        const result = structuredClone(state);
        state.keyEvents = [];
        state.pointerEvents = [];
        return result;
      };
      host.input.consumePressed = () => {
        calls.push('consume');
        state.keysPressed = [];
        state.gamepads[0].buttonsPressed = [];
      };
      host.input.checkBoot = () => {
        assert.deepEqual(calls.slice(-3), ['poll', 'snapshot', 'consume']);
        const first = host.input.snapshot();
        assert.deepEqual(first.keysPressed, []);
        assert.deepEqual(first.keyEvents, []);
        assert.deepEqual(first.pointerEvents, []);
        assert.deepEqual(first.keysDown, held ? [13] : []);
        assert.deepEqual(first.gamepads, [{ index: 0, instance: 7, connected: true,
          buttonsDown: held ? [0] : [], buttonsPressed: [], axes: held ? [0.75, 0] : [0, 0] }]);
        booted = true;
        boots++;
      };
      await run(options);
      if (preparation === 'warm') await run(options);
      assert.equal(boots, preparation === 'warm' ? 2 : 1);
    });
  }
}

test('quit in the final event batch closes the host without starting the guest', async () => {
  const options = fixture('throw new Error("guest must not boot after quit");');
  options.assetPreparation = 'off';
  const host = require(options.addon);
  let quits = 0;
  host.pollEvents = () => false;
  host.runtime.quit = () => { quits++; };
  host.input.snapshot = () => { throw new Error('input must not be sampled after quit'); };
  host.input.consumePressed = () => { throw new Error('input must not be consumed after quit'); };
  await run(options);
  assert.equal(quits, 1);
});

test('controller exit reaches guest persistence cleanup', async () => {
  const options = fixture(`
    globalThis.pmjsSteam = { flush() { NativeHost.input.flushed(); } };
    NativeHost.input.checkBoot();
    globalThis.__pmjsTick = () => {};
    globalThis.__pmjsRender = () => {};
  `);
  options.assetPreparation = 'off'; options.mapPreparation = 'off';
  const host = require(options.addon);
  let booted = false, flushed = 0;
  host.input.checkBoot = () => { booted = true; };
  host.input.flushed = () => { ++flushed; };
  host.pollEvents = () => !booted;
  try {
    await run(options);
    assert.equal(flushed, 1);
  } finally { delete globalThis.pmjsSteam; }
});

test('window tasks retain event order and fullscreen changes without ordinary events', async t => {
  const globals = ['PMJS', '__pmjsUpdateWindowState', '__pmjsDispatchWindowEvents'];
  const previous = globals.map(key => globalThis[key]);
  t.after(() => globals.forEach((key, index) => { globalThis[key] = previous[index]; }));
  const options = fixture(`
    globalThis.__pmjsUpdateWindowState = (state, events) => NativeHost.input.update(state, events);
    globalThis.__pmjsDispatchWindowEvents = events => NativeHost.input.deliver(events);
    globalThis.PMJS = { tasks: {
      enqueue(fn) { NativeHost.input.enqueued(); fn(); },
      stop() { this.stopped = true; },
      runFrame(fn) { return Promise.resolve(fn()); }
    } };
    globalThis.__pmjsTick = () => {};
    globalThis.__pmjsRender = () => {};
  `);
  options.assetPreparation = 'off';
  const host = require(options.addon);
  let frame = -2, queued = 0;
  const delivered = [], updates = [];
  const frames = [
    { fullscreen: false, events: [] },
    { fullscreen: false, events: [{ type: 'blur' }, { type: 'focus' }] },
    { fullscreen: true, events: [] },
    { fullscreen: true, events: [{ type: 'move', x: 3, y: 4 }] },
    { fullscreen: true, events: [] },
    { fullscreen: false, events: [{ type: 'leave-fullscreen' }] },
    { fullscreen: false, events: [] }
  ];
  host.pollEvents = () => ++frame < frames.length;
  host.runtime.windowState = () => ({ fullscreen: frames[frame].fullscreen });
  host.runtime.windowEvents = () => frames[frame].events;
  host.input.update = (state, events) => updates.push({ ...state, events });
  host.input.enqueued = () => { queued++; };
  host.input.deliver = events => { delivered.push([frame, events]); };
  await run(options);
  assert.deepEqual(updates, frames);
  assert.equal(queued, 5);
  assert.deepEqual(delivered, [0, 1, 2, 3, 5].map(index => [index, frames[index].events]));
});

for (const operation of ['snapshot', 'consumePressed']) {
  test(`input handoff ${operation} failure closes the host and prevents guest boot`, async () => {
    const options = fixture('throw new Error("guest must not boot after handoff failure");');
    options.assetPreparation = 'off';
    const host = require(options.addon);
    const failure = new Error('input handoff failed');
    let quits = 0;
    host.input[operation] = () => { throw failure; };
    host.runtime.quit = () => { quits++; };
    await assert.rejects(run(options), error => error === failure);
    assert.equal(quits, 1);
  });
}

test('timing config pins MV logic at 60 Hz and validates render rates', () => {
  assert.deepEqual(parseTimingConfig({}), { logicHz: 60, renderHz: 60,
    uncapped: false, renderPeriod: 1000 / 60, catchupMode: 'burst' });
  assert.equal(parseTimingConfig({ PMJS_RENDER_HZ: '30' }).renderPeriod, 1000 / 30);
  assert.equal(parseTimingConfig({ PMJS_RENDER_HZ: '120' }).renderHz, 120);
  const uncapped = parseTimingConfig({ PMJS_RENDER_HZ: '0' });
  assert.equal(uncapped.uncapped, true);
  assert.equal(parseTimingConfig({ PMJS_UNCAPPED: '1' }).uncapped, true);
  assert.equal(parseTimingConfig({ PMJS_RENDER_HZ: '30', PMJS_UNCAPPED: '1' }).uncapped, true);
  assert.equal(parseTimingConfig({ PMJS_CATCHUP_MODE: 'smooth' }).catchupMode, 'smooth');
  assert.equal(parseTimingConfig({ PMJS_CATCHUP_MODE: 'burst' }).catchupMode, 'burst');
  assert.throws(() => parseTimingConfig({ PMJS_CATCHUP_MODE: 'smooh' }), /PMJS_CATCHUP_MODE/);
  assert.throws(() => parseTimingConfig({ PMJS_RENDER_HZ: '45' }), /PMJS_RENDER_HZ/);
  assert.throws(() => parseTimingConfig({ PMJS_RENDER_HZ: 'abc' }), /PMJS_RENDER_HZ/);
  assert.throws(() => parseTimingConfig({ PMJS_RENDER_HZ: '-60' }), /PMJS_RENDER_HZ/);
  assert.throws(() => parseTimingConfig({ PMJS_LOGIC_HZ: '30' }), /PMJS_LOGIC_HZ/);
  assert.deepEqual(parseTimingConfig({ PMJS_LOGIC_HZ: '60' }).logicHz, 60);
});

test('uncapped render defaults the swap interval to 0 unless set', () => {
  assert.equal(resolveSwapDefault({}, parseTimingConfig({})), null);
  assert.equal(resolveSwapDefault({ PMJS_SWAP_INTERVAL: '1' },
    parseTimingConfig({ PMJS_RENDER_HZ: '0' })), null);
  assert.equal(resolveSwapDefault({}, parseTimingConfig({ PMJS_RENDER_HZ: '0' })), '0');
  assert.equal(resolveSwapDefault({ PMJS_SWAP_INTERVAL: '' },
    parseTimingConfig({ PMJS_UNCAPPED: '1' })), '0');
});

test('overdue scheduler skips expired deadlines without adding a full-period sleep', () => {
  const period = 1000 / 60;
  assert.ok(advanceDeadline(0, 32, period) <= 32);
  assert.ok(advanceDeadline(0, 40, period) <= 40);
  assert.ok(advanceDeadline(0, 100, period) <= 100);
  assert.equal(advanceDeadline(0, 10, period), period);
});
