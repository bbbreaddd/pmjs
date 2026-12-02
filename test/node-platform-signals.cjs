'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const addon = path.resolve(process.argv[2]);

if (process.argv[4] === 'child') {
  const native = require(addon);
  native.initialize({ gameRoot: path.resolve(process.argv[3]), width: 16, height: 16,
    windowTitle: 'Signal termination' });
  process.send('ready');
  if (process.argv[5] === 'busy') for (;;) { /* Guest JavaScript cannot consume quit events. */ }
  else if (process.argv[5] === 'blocked') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  else setInterval(() => { native.beginFrame(); native.renderFrame(); }, 16);
} else {
  const test = require('node:test');
  for (const mode of ['frames', 'busy', 'blocked']) for (const signal of ['SIGTERM', 'SIGINT']) {
    test(`${signal} terminates the initialized Node host during ${mode}`, { timeout: 10000 }, async t => {
      const child = fork(__filename, [addon, process.argv[3], 'child', mode], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc']
      });
      const exited = once(child, 'exit');
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      });
      await once(child, 'message');
      child.kill(signal);
      const [code, terminated] = await exited;
      assert.ok(terminated === signal || code === (signal === 'SIGINT' ? 130 : 143),
        `unexpected exit: code=${code}, signal=${terminated}`);
    });
  }
}
