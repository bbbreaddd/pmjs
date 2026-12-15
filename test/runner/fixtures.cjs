'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { temporaryDirectory } = require('../helpers/temp.cjs');

function fixture(source) {
  const root = temporaryDirectory('pmjs-runner-');
  const bootstrap = path.join(root, 'bootstrap.js');
  fs.writeFileSync(bootstrap, source);
  const addon = writeAddon(root);
  return { addon, gameRoot: root, bootstrap,
    saveRoot: path.join(root, 'save'), width: 320, height: 240, title: 'Test' };
}

function native(polls = [true, false]) {
  let now = 0, guestInput = false;
  const locks = new Map();
  return { initialize() {}, pollEvents: () => !guestInput || (polls.shift() ?? false),
    finishLogicStep() {}, beginFrame() {}, renderFrame() {}, swapFrame() {},
    runtime: { env() { return ''; }, monotonicNow: () => (now += 100), quit() {} },
    fs: { mountWritableOverlay() {}, updateWritableOverlay() {}, readText() { return null; } },
    render: {}, scene: {}, images: {}, assets: {
      preparationWorkspaceVersion: 1, preparationLz4Version: 'fixture-lz4-v1',
      tryAcquirePreparationLock(root) {
        if (locks.has(root)) return null;
        const token = { root };
        locks.set(root, token);
        return token;
      },
      releasePreparationLock(token) { if (locks.get(token.root) === token) locks.delete(token.root); }
    },
    input: { snapshot() { guestInput = true; return {}; }, consumePressed() {} }, canvas: {}, media: {} };
}

function writeAddon(root, polls = [true, false]) {
  const addon = path.join(root, 'addon.cjs');
  fs.writeFileSync(addon, `module.exports = (${native.toString()})(${JSON.stringify(polls)});`);
  return addon;
}

module.exports = { fixture, writeAddon, native };
