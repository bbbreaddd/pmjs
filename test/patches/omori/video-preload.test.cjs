'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('failed video preloads are evicted without clearing pending or healthy entries', () => {
  const cache = new Map();
  function loadVideo(name) {
    if (!cache.has(name)) {
      cache.set(name, { baseTexture: { source: new EventTarget(), hasLoaded: false } });
    }
    return cache.get(name);
  }
  const player = {
    loadVideo,
    newVideo: name => ({ texture: loadVideo(name) }),
    releaseVideo: name => cache.delete(name),
    isReady: () => [...cache.values()].every(texture => texture.baseTexture.hasLoaded),
  };
  const warnings = [];
  const script = path.join(__dirname, '../../../patches/omori/video-preload.js');
  vm.runInNewContext(fs.readFileSync(script, 'utf8'), {
    PMJS: { plugins: { onLoaded(name, id, install) {
      assert.equal(name, 'YSP_VideoPlayer');
      install();
    } } },
    ysp: { VideoPlayer: player },
    console: { warn: (...args) => warnings.push(args) },
  });

  const failed = player.loadVideo('missing.webm');
  const valid = player.newVideo('credits.webm').texture;
  failed.baseTexture.source.dispatchEvent(new Event('error'));
  assert.equal(cache.has('missing.webm'), false);
  assert.equal(player.isReady(), false);
  valid.baseTexture.hasLoaded = true;
  valid.baseTexture.source.dispatchEvent(new Event('canplay'));
  assert.equal(player.isReady(), true);
  assert.equal(warnings.length, 1);

  const stale = player.loadVideo('retry.webm');
  player.releaseVideo('retry.webm');
  const current = player.loadVideo('retry.webm');
  stale.baseTexture.source.dispatchEvent(new Event('error'));
  assert.equal(cache.get('retry.webm'), current);
  current.baseTexture.source.dispatchEvent(new Event('error'));
  assert.equal(player.isReady(), true);
});
