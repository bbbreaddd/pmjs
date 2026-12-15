'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');
const { temporaryDirectory } = require('./helpers/temp.cjs');

for (const { name, configured, explicitReducer } of [
  { name: 'use the V8 default', configured: false, explicitReducer: false },
  { name: 'honor configured reducer policy', configured: true, explicitReducer: false },
  { name: 'honor explicit reducer flags', configured: true, explicitReducer: true }
]) {
  test('session workers retain collection and ' + name, async t => {
    const originalArgs = process.execArgv;
    t.after(() => { process.execArgv = originalArgs; });
    if (explicitReducer) process.execArgv = [...originalArgs, '--memory-reducer'];
    const directory = temporaryDirectory('supervisor-collection-');
    const worker = path.join(directory, 'worker.cjs');
    const resultFile = path.join(directory, 'collection.json');
    fs.writeFileSync(worker, `
      process.once('message', () => {
        require('node:fs').writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({gc:typeof global.gc,args:process.execArgv}));
        process.send({ type:'pmjs-session-complete',reload:false }, () => process.exit(0));
      });
    `);
    const { runSupervised } = require('../runner/process/supervisor.cjs');
    const options = { saveRoot: path.join(directory, 'saves') };
    if (configured) {
      options.config = path.join(directory, 'config.json');
      fs.writeFileSync(options.config, JSON.stringify({ memoryReducer: false }));
    }
    const result = await runSupervised(options, { worker });
    assert.equal(result.code, 0);
    const child = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(child.gc, 'function');
    if (configured) assert.equal(child.args[0], '--no-memory-reducer');
    else assert.ok(!child.args.includes('--no-memory-reducer'));
    if (explicitReducer) assert.ok(child.args.lastIndexOf('--memory-reducer') > 0);
  });
}

for (const policy of [
  { name: 'unconfigured default', args: [], injected: false, configured: false },
  { name: 'game configuration', args: [], injected: true },
  { name: 'explicit inlining argument', args: ['--turbo-inlining'], injected: true },
  { name: 'explicit argument', args: ['--max-semi-space-size=12'], injected: false },
  { name: 'environment override', args: [], environment: '"--max_semi_space_size=12"', injected: false }
]) {
  test('worker young generation honors ' + policy.name, async t => {
    const originalArgs = process.execArgv, originalEnvironment = process.env.NODE_OPTIONS;
    t.after(() => {
      process.execArgv = originalArgs;
      if (originalEnvironment === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = originalEnvironment;
    });
    process.execArgv = policy.args;
    if (policy.environment === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = policy.environment;
    const directory = temporaryDirectory('supervisor-young-generation-');
    const worker = path.join(directory, 'worker.cjs'), resultFile = path.join(directory, 'arguments.json');
    fs.writeFileSync(worker, `process.once('message', () => {
      require('node:fs').writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({args:process.execArgv,environment:process.env.NODE_OPTIONS}));
      process.send({type:'pmjs-session-complete',reload:false}, () => process.exit(0));
    });`);
    const options = { saveRoot: path.join(directory, 'saves') };
    if (policy.configured !== false) {
      options.config = path.join(directory, 'config.json');
      fs.writeFileSync(options.config, JSON.stringify({ v8SemiSpaceMiB: 8, v8TurboInlining: false, v8Arguments: ['--invocation-count-for-turbofan=100', '--minimum-invocations-after-ic-update=50'] }));
    }
    const result = await require('../runner/process/supervisor.cjs').runSupervised(options, { worker });
    assert.equal(result.code, 0);
    const child = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(child.args.includes('--max-semi-space-size=8'), policy.injected);
    assert.equal(child.args.includes('--no-turbo-inlining'), policy.configured !== false);
    assert.equal(child.args.includes('--invocation-count-for-turbofan=100'), policy.configured !== false);
    assert.equal(child.args.includes('--minimum-invocations-after-ic-update=50'), policy.configured !== false);
    if (policy.args.includes('--turbo-inlining'))
      assert.ok(child.args.indexOf('--turbo-inlining') > child.args.indexOf('--no-turbo-inlining'));
    for (const argument of policy.args) assert.ok(child.args.includes(argument));
    assert.equal(child.environment, policy.environment);
  });
}

for (const stream of ['stdout', 'stderr']) {
  test(`a broken ${stream} reader preserves worker logs across reloads`, async () => {
    const directory = temporaryDirectory('supervisor-output-');
    const worker = path.join(directory, 'worker.cjs');
    const parent = path.join(directory, 'parent.cjs');
    const resultFile = path.join(directory, 'result.json');
    fs.writeFileSync(worker, `
      setTimeout(() => process.exit(4), 2000);
      process.once('message', options => {
        process.${stream}.write('x'.repeat(32768));
        setTimeout(() => process.${stream}.write('LATE_WORKER_OUTPUT\\n',
          () => process.send({ type: 'pmjs-session-complete', reload: options.attempt === 1 },
            () => process.exit(0))), 50);
      });
    `);
    fs.writeFileSync(parent, `
      const fs = require('node:fs');
      let attempt = 0;
      require(${JSON.stringify(path.resolve(__dirname, '../runner/process/supervisor.cjs'))})
        .runSupervised(() => ({ saveRoot: ${JSON.stringify(path.join(directory, 'saves'))},
          attempt: ++attempt }),
          { worker: ${JSON.stringify(worker)} })
        .then(result => fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(result)));
    `);
    const child = spawn(process.execPath, [parent], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, killSignal: 'SIGKILL'
    });
    child[stream].destroy();
    const other = stream === 'stdout' ? 'stderr' : 'stdout';
    let diagnostics = '';
    child[other].on('data', chunk => { diagnostics += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null, diagnostics);
    assert.equal(code, 0, diagnostics);
    assert.equal(JSON.parse(fs.readFileSync(resultFile, 'utf8')).code, 0);
    const logs = path.join(directory, 'logs');
    const entries = fs.readdirSync(logs).sort();
    assert.equal(entries.length, 2);
    assert.match(fs.readFileSync(path.join(logs, entries[0]), 'utf8'),
      new RegExp('terminal-output-unavailable stream=' + stream));
    for (const entry of entries) {
      const content = fs.readFileSync(path.join(logs, entry), 'utf8');
      assert.match(content, /LATE_WORKER_OUTPUT/);
      assert.match(content, /session-exit code=0 signal=null/);
    }
  });
}

test('the real session worker stops when its supervisor crashes', async () => {
  const directory = temporaryDirectory('session-parent-loss-');
  const parent = path.join(directory, 'parent.cjs');
  const exitFile = path.join(directory, 'worker-exit.txt');
  const observer = path.join(directory, 'observe-exit.cjs');
  fs.writeFileSync(observer, `process.once('exit', code =>
    require('node:fs').writeFileSync(${JSON.stringify(exitFile)}, String(code)));`);
  fs.writeFileSync(parent, `
    const { fork } = require('node:child_process');
    const child = fork(${JSON.stringify(path.resolve(__dirname, '../runner/session.cjs'))}, [],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        execArgv: ['--require', ${JSON.stringify(observer)}] });
    child.once('message', () => {
      process.stdout.write(String(child.pid) + '\\n', () => process.kill(process.pid, 'SIGKILL'));
    });
  `);
  const child = spawn(process.execPath, [parent], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', diagnostics = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  const timeout = setTimeout(() => {
    child.kill('SIGKILL');
    const pid = Number(output.trim());
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
  }, 5000);
  try {
    // The worker inherits stderr, so close also waits for its descriptor to close.
    const [, signal] = await once(child, 'close');
    assert.equal(signal, 'SIGKILL');
    assert.match(diagnostics, /Supervisor connection lost; stopping session/);
    const pid = Number(output.trim());
    assert.ok(pid > 0);
    assert.equal(fs.readFileSync(exitFile, 'utf8'), '1');
  } finally { clearTimeout(timeout); }
});
