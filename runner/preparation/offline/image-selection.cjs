'use strict';

const { performance } = require('node:perf_hooks');
const fs = require('node:fs');
const path = require('node:path');
const { descriptorOutputs, validDescriptor } = require('../asset-format.cjs');
const { animationCells, animationGrid } = require('./animation-grids.cjs');

function costs(descriptor, directory) {
  const area = descriptor.pages.map(page => 4 * page.width * page.height);
  const files = descriptorOutputs(descriptor).map(page => fs.statSync(path.join(directory, page.path)).size);
  const texture = descriptor.textureArtifact ? files.pop() : 0;
  const pages = files.reduce((a, b) => a + b, 0);
  return { pages, texture, bytes: pages + texture, count: area.length, largest: Math.max(0, ...area),
    decoded: area.reduce((a, b) => a + b, 0), retained: descriptor.textureRetainedBytes || descriptor.ordinaryRetainedBytes,
    pageRetained: descriptor.ordinaryRetainedBytes, plan: descriptor.texturePlan };
}

function prefer(candidate, baseline) {
  // Crossing a page boundary can introduce another synchronous decode.
  // Changing texture paths or frame isolation needs separate cadence evidence.
  if (candidate.count !== 1 || baseline.count !== 1 || candidate.plan !== baseline.plan ||
      candidate.texture || baseline.texture || !candidate.retained || !baseline.retained) return false;
  return candidate.largest < baseline.largest && candidate.retained <= baseline.retained;
}

function imageSelection(native, logger) {
  const { assets } = native;
  let sheets = new Map();
  try {
    const reader = native.runtime?.gameFiles;
    sheets = animationCells(name => {
      const file = reader?.resolve?.(name) || name;
      if (!native.fs.exists(file)) return null;
      const bytes = native.fs.readBytes(file);
      return reader?.decode?.(file, bytes) ?? bytes;
    });
  } catch (error) {
    logger.warn('[pmjs] animation cells unavailable: ' + error.message);
  }
  return {
    identity(source, pictureGrid) {
      const animation = sheets.get(source);
      return { version: animation || pictureGrid ? 2 : 1, animation, picture: pictureGrid,
        ...(source.startsWith('img/pictures/') ? { compareOriginal: true } : {}) };
    },
    async choose({ source, logicalSource, sourceHash, recipe, input, stage, options, policy, cancelled }) {
      if (assets.requiresOriginalUpload(input, options))
        return { descriptor: null, selection: { kind: 'ordinary' }, comparisons: [{ reason: 'separate-upload' }] };
      const run = async (directory, layout, kind) => {
        const start = performance.now(), cpu = process.cpuUsage();
        const descriptor = await assets.processImage(source, directory, layout || null, input, null, options);
        const elapsed = process.cpuUsage(cpu);
        const result = { kind, ms: performance.now() - start, cpuMicros: elapsed.user + elapsed.system };
        if (descriptor && validDescriptor(descriptor)) Object.assign(result, costs(descriptor, directory));
        return { descriptor, result };
      };
      const base = await run(stage, recipe, 'automatic');
      const descriptor = base.descriptor;
      const comparisons = [base.result];
      const current = { descriptor, comparisons };
      if (!descriptor || descriptor.workspaceConstrained || !base.result.count || descriptor.compression) return current;
      // A filtered atlas can beat its prepared pages but exceed even a full RGBA upload.
      const rgbaBytes = descriptor.width * descriptor.height * 4;
      if (policy.compareOriginal && base.result.count === 1 &&
          base.result.plan === 'filteredTiles' && base.result.texture && descriptor.textureRetainedBytes > rgbaBytes &&
          !descriptor.blockGrid && Math.max(descriptor.width, descriptor.height) <= assets.preparationVersion.pageSize) {
        let storage;
        try { storage = await assets.classifyImageStorage(input, options); }
        catch (error) { logger.warn('[pmjs] cannot compare original ' + source + ': ' + error.message); }
        if (storage?.opaque && storage.channels === 4 && storage.width === descriptor.width && storage.height === descriptor.height) {
          comparisons.push({kind: 'ordinary', bytes: 0, retained: rgbaBytes, reason: 'smaller-original-texture'});
          for (const file of descriptorOutputs(descriptor)) fs.unlinkSync(path.join(stage, file.path));
          return { descriptor: null, selection: { kind: 'ordinary' }, comparisons };
        }
      }
      const grid = animationGrid(policy.animation, descriptor.width, descriptor.height);
      const alternatives = [];
      if (grid && !recipe) alternatives.push({kind: 'cells', grid});
      if (policy.picture && recipe) alternatives.push({kind: 'whole', grid: [1, 1]});
      const frames = grid || policy.picture;
      if (frames && frames[0]*frames[1] > 1) alternatives.push({kind: 'frames', grid: frames, framePages: true});
      // The ordinary pages are identical with and without their optional texture.
      // Account for them directly, without regenerating identical payloads.
      if (base.result.texture) comparisons.push({ kind: 'pages', bytes: base.result.pages,
        retained: base.result.pageRetained, reason: 'preserve-texture-path' });
      for (const alternative of alternatives) {
        if (cancelled()) break;
        const directory = fs.mkdtempSync(path.join(stage, 'candidate-'));
        try {
          const layout = { source: logicalSource, sourceHash, grid: alternative.grid,
            ...(alternative.framePages ? { framePages: true } : {}) };
          let trial;
          try { trial = await run(directory, layout, alternative.kind); }
          catch (error) {
            if (error.code) throw error;
            comparisons.push({ kind: alternative.kind, reason: 'unsupported', message: error.message });
            continue;
          }
          const next = trial.descriptor, cost = trial.result;
          comparisons.push(cost);
          if (!next || next.workspaceConstrained || next.width !== descriptor.width || next.height !== descriptor.height ||
              next.compression || next.blockGrid || descriptor.blockGrid || alternative.framePages ||
              !prefer(cost, base.result)) {
            cost.reason = alternative.framePages ? 'cadence-unverified' : 'no-safe-reduction';
            continue;
          }
          // Only one non-frame alternative applies to a given asset.
          for (const file of descriptorOutputs(descriptor)) fs.unlinkSync(path.join(stage, file.path));
          for (const file of descriptorOutputs(next)) fs.renameSync(path.join(directory, file.path), path.join(stage, file.path));
          current.descriptor = next;
          current.selection = { kind: alternative.kind, grid: alternative.grid };
          cost.reason = 'smaller-single-page';
        } finally { fs.rmSync(directory, {recursive: true, force: true}); }
      }
      return current;
    }
  };
}

module.exports = { imageSelection, prefer };
