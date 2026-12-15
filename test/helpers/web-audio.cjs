'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { runModule } = require('./runtime-context.cjs');

function installWebAudio(context, engine) {
  vm.createContext(context);
  runModule(context, 'js/pmjs-web/object-urls.js');
  runModule(context, 'js/pmjs-web/filesystem.js');
  runModule(context, 'js/pmjs-rpgmaker/native-audio.js');
  runModule(context, 'js/pmjs-' + engine + '/audio.js');
}

function testWebAudioListeners(engine, contextFor, settle) {
  test(engine + ' load hooks drain live callbacks and honor reentrant cancellation', async () => {
    const context = contextFor();
    const events = [];
    const original = context.WebAudio.prototype._onLoad;
    context.WebAudio.prototype._onLoad = function() {
      events.push('hook');
      return original.apply(this, arguments);
    };
    const url = context.URL.createObjectURL(new Blob([Uint8Array.from([1, 2])]));
    const audio = new context.WebAudio(url);
    audio.addLoadListener(() => { events.push('first'); audio.clear(); });
    audio.addLoadListener(() => events.push('obsolete'));
    await settle(context);
    assert.deepEqual(events, ['hook', 'first']);

    events.length = 0;
    const next = new context.WebAudio(url);
    next.addLoadListener(() => {
      events.push('first');
      next.addLoadListener(() => events.push('appended'));
    });
    next.addLoadListener(() => events.push('second'));
    await settle(context);
    assert.deepEqual(events, ['hook', 'first', 'second', 'appended']);
    next.clear();
    context.URL.revokeObjectURL(url);
  });

  test(engine + ' stop callbacks appended during dispatch run in the same stop', () => {
    const context = contextFor();
    context.NativeHost.media.loadAudio = () => ({ handle: 1, duration: 1 });
    const audio = new context.WebAudio('audio/se/test.ogg');
    const events = [];
    audio.addStopListener(() => {
      events.push('first');
      audio.addStopListener(() => events.push('appended'));
    });
    audio.addStopListener(() => events.push('second'));
    audio.stop();
    assert.deepEqual(events, ['first', 'second', 'appended']);
    audio.clear();
  });
}

module.exports = { installWebAudio, testWebAudioListeners };
