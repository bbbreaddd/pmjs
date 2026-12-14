'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const native = require(path.resolve(process.argv[2]));
const gameRoot = path.resolve(process.argv[3]);
native.initialize({ gameRoot, assetRoot: '', windowTitle: 'Native failure contracts', width: 32, height: 32 });

async function checkObjectUrlVideo() {
  const context = vm.createContext({
    Blob, console, performance, __pmjsBuiltinRequire: require,
    PMJS: { images: {} }, NativeHost: native, CanvasContext2D: function() {}
  });
  const webRoot = path.join(__dirname, '../js/pmjs-web');
  for (const file of ['scheduler.js', 'events.js', 'object-urls.js']) {
    vm.runInContext(fs.readFileSync(path.join(webRoot, file), 'utf8'), context);
  }
  vm.runInContext(require('./helpers/web-element-sources.cjs').source, context);

  const bytes = fs.readFileSync(path.join(gameRoot, 'unknown-duration.webm'));
  const url = context.URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
  const video = context.document.createElement('video');
  const source = context.document.createElement('source');
  source.src = url;
  video.appendChild(source);
  try {
    await new Promise((resolve, reject) => {
      video.addEventListener('canplay', resolve);
      video.addEventListener('error', event => reject(event.error));
      video.load();
    });
    assert.equal(video.readyState, video.HAVE_ENOUGH_DATA);
    assert.ok(video.videoWidth > 0);
  } finally {
    context.URL.revokeObjectURL(url);
    video.removeChild(source);
    video.load();
  }
}

(async () => {
  await checkObjectUrlVideo();
  const video = await native.media.loadVideoAsync('unknown-duration.webm');
  assert.equal(video.duration, 0, 'fixture must have no duration metadata');
  for (const invalidTime of [NaN, Infinity, -1]) {
    assert.throws(() => native.media.updateVideo(video.handle, invalidTime), /invalid video timestamp/);
  }
  let ended = false, lastFrame = -1;
  for (let tick = 0; tick < 240; tick++) {
    const time = Math.min(tick / 40, 1.1);
    lastFrame = native.media.updateVideo(video.handle, time);
    ended = native.media.videoEnded(video.handle, time);
    if (time < 1) assert.equal(ended, false, 'EOF ended before the final frame duration');
    if (ended) break;
    await delay(5);
  }
  assert.equal(ended, true, 'durationless playback never reached EOF');
  assert.equal(lastFrame, 0.75, 'EOF preceded the final frame upload');
  native.media.updateVideo(video.handle, 0);
  assert.equal(native.media.videoEnded(video.handle, 0), false, 'seek retained the old EOF');
  native.media.releaseVideo(video.handle);
  console.log('unknown-duration video presents the last frame and reaches EOF');
})().catch(error => { console.error(error); process.exitCode = 1; });
