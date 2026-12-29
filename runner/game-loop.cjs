'use strict';

const { performance } = require('node:perf_hooks');
const hostTimers = require('node:timers');
const { createInputFilter } = require('./settings.cjs');
const { createFpsCounter } = require('./diagnostics/fps-counter.cjs');
const { setImmediate: hostSetImmediate, setTimeout: hostSetTimeout } = hostTimers;

function advanceDeadline(deadline, now, period) {
  let next = deadline + period;
  if (next < now - period) {
    next += Math.floor((now - next) / period) * period;
  }
  return next;
}

function createGameLoop({ native, timing, settings, dispatcher, preparationLifecycle,
  diagnostics, memoryReclaimer, setRenderLimit, invalidations }) {
  let finishSession, cancelFrameSchedule, fpsCounter;
  let startupError;
  if (globalThis.__pmjsStartup) globalThis.__pmjsStartup.then(preparationLifecycle.complete).catch(error => { startupError = error; });
  else preparationLifecycle.complete();

  function start(options, startupStarted) {
    let deadline = timing.uncapped ? 0 : native.runtime.monotonicNow() + timing.renderPeriod;
    console.log(`[pmjs] timing logic_hz=${timing.logicHz} ` +
      (timing.uncapped ? 'render_hz=uncapped' : `render_hz=${timing.renderHz}`));
    diagnostics.startPlaying(timing.renderHz);
    console.log(`[pmjs] ready size=${options.width}x${options.height} startup_ms=${(performance.now() - startupStarted).toFixed(1)}`);
    fpsCounter = createFpsCounter(native);
    let diagnosticsFrameIndex = 0, previousSwap;
    const filterInput = createInputFilter();
    return new Promise((resolve, reject) => {
      finishSession = resolve;
      native.runtime.scheduling.onFatal = reject;
      let frameHandle, immediateFrame = false, previousFullscreen;
      cancelFrameSchedule = () => {
        if (immediateFrame) hostTimers.clearImmediate(frameHandle);
        else hostTimers.clearTimeout(frameHandle);
        frameHandle = undefined;
      };
      function schedule() {
        if (dispatcher && dispatcher.stopped) return;
        if (timing.uncapped) { immediateFrame = true; frameHandle = hostSetImmediate(tick); return; }
        const delay = Math.max(0, deadline - native.runtime.monotonicNow());
        immediateFrame = delay < 1;
        frameHandle = immediateFrame ? hostSetImmediate(tick) : hostSetTimeout(tick, delay);
      }
      function tick() {
        frameHandle = undefined;
        if (dispatcher && dispatcher.stopped) return;
        if (preparationLifecycle.refreshing) { schedule(); return; }
        try {
          if (startupError) throw startupError;
          invalidations.flush();
          if (!native.pollEvents()) { invalidations.flush(true); resolve(); return; }
          const events = globalThis.__pmjsDispatchWindowEvents && typeof native.runtime.windowEvents === 'function'
            ? native.runtime.windowEvents() : null;
          let windowState;
          if (typeof globalThis.__pmjsUpdateWindowState === 'function') {
            windowState = native.runtime.windowState();
            globalThis.__pmjsUpdateWindowState(windowState, events);
          }
          if (events) {
            if (events.length || !windowState || windowState.fullscreen !== previousFullscreen) {
              if (dispatcher) dispatcher.enqueue(() => globalThis.__pmjsDispatchWindowEvents(events), { errorMode: 'event' });
              else globalThis.__pmjsDispatchWindowEvents(events);
            }
            previousFullscreen = windowState && windowState.fullscreen;
          }
          const now = performance.now();
          const input = native.input.snapshot();
          const captured = settings.update(input);
          if (setRenderLimit(settings.frameRate())) {
            diagnostics.startPlaying(timing.renderHz);
            deadline = timing.uncapped ? 0 : native.runtime.monotonicNow();
          }
          if (captured) native.input.consumePressed();
          if (typeof globalThis.__pmjsReceiveInput === 'function')
            globalThis.__pmjsReceiveInput(filterInput(input, captured));
          const sample = (++diagnosticsFrameIndex & 7) === 0;
          let phases;
          const frame = () => {
            native.beginFrame();
            return Promise.resolve(globalThis.__pmjsTick(now)).then(() => {
              if (dispatcher && dispatcher.stopped) return;
              const renderStart = sample ? performance.now() : 0;
              globalThis.__pmjsRender(now);
              if (settings.isOpen()) settings.draw();
              else if (settings.isVisible()) settings.hide();
              native.renderFrame();
              if (globalThis.__pmjsAfterPresent) globalThis.__pmjsAfterPresent();
              const swapStart = sample ? performance.now() : 0;
              native.swapFrame();
              // Time adjacent swaps only around the sampled frame, including pacing between them.
              if (sample) {
                const end = performance.now();
                phases = { beforeRender: renderStart - now, render: swapStart - renderStart,
                  swap: end - swapStart, interval: end - previousSwap };
              } else if ((diagnosticsFrameIndex & 7) === 7) previousSwap = performance.now();
              diagnostics.presented();
              fpsCounter.frame(settings.fpsCounter(), native.runtime.monotonicNow());
              invalidations.flush();
            });
          };
          const complete = dispatcher ? dispatcher.runFrame(frame) : frame();
          complete.then(async () => {
            if (memoryReclaimer.pending) {
              // Engines without a boundary hook still get the critical-pressure trim.
              await memoryReclaimer.atBoundary(typeof globalThis.__pmjsMemoryReclamationBoundary === 'function' ?
                globalThis.__pmjsMemoryReclamationBoundary() : null);
            }
            if (sample) {
              const observedAt = performance.now();
              diagnostics.observeFrame(observedAt - now, observedAt, phases);
              memoryReclaimer.poll(observedAt);
            }
            if (!timing.uncapped) {
              deadline = advanceDeadline(deadline, native.runtime.monotonicNow(), timing.renderPeriod);
            }
            schedule();
          }).catch(reject);
        } catch (error) {
          reject(error);
        }
      }
      schedule();
    });
  }
  return {
    start,
    finish() { finishSession?.(); },
    disposeCounter() { fpsCounter?.dispose(); },
    cancel() { cancelFrameSchedule?.(); }
  };
}

module.exports = { createGameLoop, advanceDeadline };
