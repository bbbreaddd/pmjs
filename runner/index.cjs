'use strict';

const hostProcess = process;
const { createDiagnostics } = require('./diagnostics/diagnostics.cjs');
const { runSession } = require('./startup.cjs');

function sendSupervisorHeartbeat(processHandle, heartbeat) {
  if (!processHandle || typeof processHandle.send !== 'function' || !processHandle.connected) return false;
  try { processHandle.send({ type: 'pmjs-heartbeat', heartbeat }, () => {}); return true; }
  catch (_) { return false; }
}

// A separate wrapper covers failures before native initialization's inner try/finally.
async function run(input, hooks = {}) {
  // Shared scene walks encounter many display-object subclass shapes.
  const v8 = require('node:v8');
  const mapLimitFlag = hostProcess.execArgv.slice().reverse().find(argument => /^--max[-_]valid[-_]polymorphic[-_]map[-_]count=/.test(argument));
  if (!mapLimitFlag) v8.setFlagsFromString('--max-valid-polymorphic-map-count=128');
  const mapLimit = mapLimitFlag ? mapLimitFlag.slice(mapLimitFlag.indexOf('=') + 1) : '128';
  console.log('[pmjs] v8 polymorphic_maps=' + mapLimit + ' cached_data_tag=' + v8.cachedDataVersionTag());
  let runtimeNative = null;
  const diagnostics = createDiagnostics({ getNative: () => runtimeNative,
    onHeartbeat: heartbeat => {
      sendSupervisorHeartbeat(hostProcess, heartbeat);
    } });
  if (typeof hooks.onMemorySnapshot === 'function') {
    hooks.onMemorySnapshot(request => diagnostics.supervisorMemorySnapshot(request));
  }
  diagnostics.start();
  try {
    return await runSession(input, diagnostics, native => { runtimeNative = native; });
  } catch (error) {
    diagnostics.report('fatal-error', error);
    throw error;
  } finally {
    diagnostics.stop();
    if (typeof hooks.onMemorySnapshot === 'function') hooks.onMemorySnapshot(null);
  }
}

module.exports = { run, sendSupervisorHeartbeat };
