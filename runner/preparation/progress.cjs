'use strict';

const { performance } = require('node:perf_hooks');

function progressClock(milliseconds) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

const RATE_WINDOW_MS = 10000;
const MAX_RATE_WINDOW_MS = 30000;

function stageKeyOf(phase) {
  return typeof phase === 'string' && phase.startsWith('map-') ? 'maps' : 'assets';
}

function rateBucketOf(phase) {
  if (phase === 'audio-view' || phase === 'audio-index') return 'audio';
  if (phase === 'validate' || phase === 'prepare' || phase === 'ready') return 'images';
  if (phase === 'map-validate' || phase === 'map-compile' || phase === 'map-pack') return 'maps';
  return null;
}

function stageProgress(current, elapsedMs, stageBaseline) {
  const stage = stageKeyOf(current.phase);
  const bucket = rateBucketOf(current.phase);
  const workDone = current.workTotal > 0
    ? (current.workCompleted ?? 0)
    : (current.completed || 0);
  if (!bucket) {
    if (stageBaseline && stageBaseline.stage !== stage) stageBaseline = null;
    return {
      baseline: stageBaseline,
      progress: {
        ...current,
        elapsedMs,
        ...(stageBaseline ? {
          stageElapsedMs: Math.max(0, elapsedMs - stageBaseline.startedMs),
          stageCompleted: stageBaseline.startedCompleted,
          recentRate: stageBaseline.lastRate ?? null
        } : {})
      }
    };
  }
  if (!stageBaseline || stageBaseline.bucket !== bucket) {
    stageBaseline = {
      stage,
      bucket,
      startedMs: elapsedMs,
      startedCompleted: workDone,
      samples: [{ elapsedMs, completed: workDone }],
      lastRate: null
    };
  } else {
    const samples = stageBaseline.samples;
    const last = samples[samples.length - 1];
    if (elapsedMs > last.elapsedMs) {
      samples.push({ elapsedMs, completed: workDone });
    } else {
      last.completed = Math.max(last.completed, workDone);
    }
    const cutoff = elapsedMs - RATE_WINDOW_MS;
    const maxCutoff = elapsedMs - MAX_RATE_WINDOW_MS;
    while (samples.length > 2 && samples[1].elapsedMs <= cutoff &&
           (workDone > samples[1].completed || samples[0].elapsedMs < maxCutoff)) {
      samples.shift();
    }
  }
  const anchor = stageBaseline.samples[0];
  const windowDone = Math.max(0, workDone - anchor.completed);
  const windowTime = Math.max(0, elapsedMs - anchor.elapsedMs);
  const recentRate = windowTime > 0 && windowDone > 0 ? windowDone * 1000 / windowTime : null;
  stageBaseline.lastRate = recentRate;
  return {
    baseline: stageBaseline,
    progress: {
      ...current,
      elapsedMs,
      stageElapsedMs: Math.max(0, elapsedMs - stageBaseline.startedMs),
      stageCompleted: stageBaseline.startedCompleted,
      recentRate
    }
  };
}

function progressLines(progress) {
  const { phase, stage, source = '', completed = 0, total = 0, generated = 0,
    hits = 0, fallback = 0, elapsedMs = 0, stageElapsedMs, stageCompleted,
    workCompleted, workTotal, stageIndex, stageCount, overallCompleted, overallTotal, recentRate } = progress;
  const mapStage = stage === 'maps' || stageKeyOf(phase) === 'maps';
  const titles = {
    discover: 'Finding game assets', wait: 'Waiting for asset cache',
    validate: 'Checking cached assets', prepare: 'Preparing new assets',
    'audio-view': 'Preparing audio',
    'map-discover': 'Finding maps',
    'map-wait': 'Waiting for map cache', 'map-compile': 'Compiling maps',
    'map-pack': 'Packing maps', 'map-validate': 'Checking cached maps',
    ready: 'Checking game assets', install: 'Finishing asset preparation',
    cleanup: 'Finishing asset preparation', complete: 'Assets ready',
    cancelled: 'Asset preparation cancelled', error: 'Continuing with original assets',
  };
  const useWorkCounts = workTotal > 0;
  const stageDone = useWorkCounts ? (workCompleted ?? 0) : completed;
  const stageTotal = useWorkCounts ? workTotal : total;
  const remaining = Math.max(0, stageTotal - stageDone);
  const hasOverall = stageCount > 1 && overallTotal > 0;
  const barDone = hasOverall ? (overallCompleted || 0) : stageDone;
  const barTotal = hasOverall ? overallTotal : stageTotal;
  const pct = barTotal > 0 ? Math.floor(barDone * 100 / barTotal) : (progress.terminal && phase === 'complete' ? 100 : 0);

  const hasStageBaseline = stageElapsedMs !== undefined && stageCompleted !== undefined;
  const rateDone = hasStageBaseline ? Math.max(0, stageDone - stageCompleted) : stageDone;
  const stageTime = hasStageBaseline ? stageElapsedMs : elapsedMs;
  const rate = recentRate !== undefined
    ? recentRate
    : (stageTime > 0 && rateDone > 0 ? rateDone * 1000 / stageTime : null);

  const working = phase === 'validate' || phase === 'prepare' ||
    phase === 'map-compile' || phase === 'map-pack' || phase === 'map-validate';
  const unit = mapStage ? 'maps/s' : 'files/s';
  let statusLine;
  if (phase === 'discover' || phase === 'start') {
    statusLine = mapStage ? 'Counting maps...' : 'Counting files...';
  } else if (phase === 'map-discover') {
    statusLine = 'Counting maps...';
  } else if (phase === 'audio-view' || phase === 'audio-index') {
    statusLine = hasOverall
      ? `Audio: ${completed} files  |  Overall: ${pct}%`
      : `${completed} / ${total} audio files`;
  } else if (hasOverall) {
    statusLine = `${mapStage ? 'Maps' : 'Assets'} (${stageIndex}/${stageCount}): ${stageDone} / ${stageTotal} (${remaining} left)  |  Overall: ${pct}%`;
  } else {
    statusLine = `${stageDone} / ${stageTotal} done (${pct}%)  |  ${remaining} left`;
  }
  const lines = [titles[phase] || (mapStage ? 'Preparing maps' : 'Preparing game assets'),
    statusLine,
    source ? `Current file: ${source.replace(/[\r\n\t]/g, ' ')}` : '',
    mapStage ? `Maps: ${generated} new, ${hits} reused  |  Skipped: ${fallback}`
      : `Cache: ${generated} new, ${hits} reused  |  Originals: ${fallback}`,
    `Elapsed: ${progressClock(elapsedMs)}  |  Speed: ${rate === null ? 'estimating...' : `${rate.toFixed(1)} ${unit}`}`];
  if (!progress.terminal && stageTotal && remaining && rate !== null && rateDone >= 3 &&
      (phase === 'ready' || working)) {
    lines.push(`Estimated time left: ${progressClock(remaining * 1000 / rate)}`);
  } else if (phase === 'prepare') {
    lines.push('Large files can take longer. Original files are preserved.');
  } else if (phase === 'wait' || phase === 'map-wait') {
    lines.push('Another launch is preparing this cache.');
  } else if (phase === 'discover' || phase === 'map-discover' || phase === 'validate' || phase === 'map-validate') {
    lines.push('Existing prepared assets are reused when unchanged.');
  } else if (phase === 'install' || phase === 'cleanup') {
    lines.push('All files checked; finishing up...');
  }
  return lines;
}

function createPreparationLog(details, { log = message => console.log(message), now = () => performance.now() } = {}) {
  const started = now();
  let updated = started, phaseStarted = started, progressAt = started, finished = false;
  let current = { phase: 'start', source: '', completed: 0, total: 0, generated: 0, hits: 0, fallback: 0 };
  const phases = {};
  const elapsed = value => Math.max(0, value).toFixed(1);
  const emit = (event, fields) => log(`[pmjs] preparation stage=${details.stage} event=${event} ${fields}`);
  emit('start', `started_at=${new Date().toISOString()} codec=${details.codec} ` +
    `verify_hashes=${details.verifyHashes} cache_root=${JSON.stringify(details.cacheRoot)}`);
  function progress(value) {
    if (finished) return;
    const time = now();
    if (['phase', 'source', 'completed', 'generated', 'hits', 'fallback'].some(key => current[key] !== value[key])) progressAt = time;
    if (current.phase !== value.phase) {
      phases[current.phase] = (phases[current.phase] || 0) + time - phaseStarted;
      phaseStarted = time;
      if (!(value.phase in phases) || /^(map-)?(discover|wait|install|publish|cleanup)$/.test(value.phase))
        emit('phase', `phase=${value.phase} elapsed_ms=${elapsed(time - started)} source=${JSON.stringify(value.source || '')}`);
    }
    current = value;
  }
  return {
    progress,
    heartbeat() {
      const time = now();
      if (finished || time - updated < 10000) return;
      updated = time;
      emit('progress', `phase=${current.phase} elapsed_ms=${elapsed(time - started)} ` +
        `phase_elapsed_ms=${elapsed(time - phaseStarted)} no_progress_ms=${elapsed(time - progressAt)} ` +
        `completed=${current.completed || 0} total=${current.total || 0} generated=${current.generated || 0} ` +
        `hits=${current.hits || 0} fallback=${current.fallback || 0} source=${JSON.stringify(current.source || '')}`);
    },
    finish(result, error) {
      if (finished) return;
      finished = true;
      const time = now();
      phases[current.phase] = (phases[current.phase] || 0) + time - phaseStarted;
      const status = error ? 'failed' : result.cancelled ? 'cancelled' : result.error ? 'failed' :
        result.failedFiles || result.installFailures || result.installed < result.prepared ? 'partial' : 'complete';
      const reused = (result.hits || 0) + (result.indexedNegative || 0) + (result.compilationHits || 0);
      const cache = status !== 'complete' ? 'incomplete' : result.generated ? (reused ? 'mixed' : 'cold') :
        (reused ? 'warm' : 'empty');
      emit('finish', `status=${status} cache=${cache} duration_ms=${elapsed(time - started)} ` +
        `codec=${details.codec} verify_hashes=${details.verifyHashes} cache_root=${JSON.stringify(details.cacheRoot)} ` +
        `generated=${result.generated || 0} hits=${result.hits || 0} fallback=${result.fallback ?? result.refused ?? 0} ` +
        `total=${result.total ?? result.maps?.length ?? 0} prepared=${result.prepared ?? result.selected ?? 0} ` +
        `installed=${result.installed || 0} failed_files=${result.failedFiles || 0} install_failures=${result.installFailures || 0} ` +
        `hashed_files=${result.validation?.hashedFiles || 0} ` +
        `hashed_bytes=${result.validation?.hashedBytes || 0} reused_files=${result.validation?.reusedFiles || 0} ` +
        `copied_bytes=${result.validation?.copiedBytes || 0} ` +
        `hash_categories=${JSON.stringify(result.validation?.hashedBytesByCategory || {})} ` +
        `snapshot_bytes=${result.additionalSnapshotBytes || 0} processing_ms=${(result.processingMs || 0).toFixed(1)} ` +
        `early_refusals=${result.earlyRefusals || 0} ` +
        `phase_ms=${JSON.stringify(Object.fromEntries(Object.entries(phases).map(([phase, ms]) => [phase, Number(elapsed(ms))])))} ` +
        `error=${JSON.stringify(error?.message || result.error || '')}`);
    }
  };
}

module.exports = { createPreparationLog, progressLines, stageProgress };
