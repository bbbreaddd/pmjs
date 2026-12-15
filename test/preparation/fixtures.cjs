'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { temporaryDirectory } = require('../helpers/temp.cjs');
const { preparationLocks } = require('../helpers/preparation-lock.cjs');
const { prepareGameAssets } = require('../../runner/preparation/index.cjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function fixture() {
  const root = temporaryDirectory('preparation-'), gameRoot = path.join(root, 'game');
  fs.mkdirSync(path.join(gameRoot, 'img/pictures'), { recursive: true });
  fs.writeFileSync(path.join(gameRoot, 'img/pictures/a.png'), PNG);
  const jobs = [], installed = [], warnings = [];
  const native = { assets: { ...preparationLocks(),
    sourcePath(source) { const file = path.join(gameRoot, source); return fs.existsSync(file) ? file : null; },
    sourceIdentity(source) { const stat = fs.statSync(path.join(gameRoot, source), { bigint: true }); return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'); },
    async processImage(source, directory, recipe, input) {
      jobs.push(source);
      fs.writeFileSync(path.join(directory, 'page-0.png'), fs.readFileSync(input || path.join(gameRoot, source)));
      return { version: 1, width: 1, height: 1, pages: [{ path: 'page-0.png', width: 1, height: 1 }],
        cells: [{ rect: [0,0,1,1], crop: [0,0,1,1], page: 0, atlas: [0,0,1,1], fill: [0,0,0,0] }] };
    },
    installPrepared(entries) { installed.splice(0, installed.length, ...entries); return { accepted: entries.map(entry => entry.source), rejected: [] }; }
  } };
  const options = { gameRoot, cacheRoot: path.join(root, 'cache'), native, pageCodec: 'png', maps: false,
    logger: { warn(message) { warnings.push(message); } } };
  return { root, gameRoot, jobs, installed, warnings, options,
    async run(extra = {}) { const result = await prepareGameAssets({ ...options, ...extra }); result.releaseCacheLease?.(); return result; } };
}

function catalogFixture() {
  const f = fixture();
  const assets = f.options.native.assets;
  f.options.fastStartup = true;
  assets.installPreparedCatalog = entries => ({ accepted: entries.map(entry => entry.source), rejected: [] });
  assets.installPrepared = (entries, capture) => {
    if (capture) {
      for (const entry of entries) entry.pageIdentities = entry.descriptor.pages.map(() => 'page-id');
    }
    return { accepted: entries.map(entry => entry.source), rejected: [] };
  };
  assets.installDerivedCatalog = () => ({ accepted: [], rejected: [] });
  return f;
}

module.exports = { fixture, catalogFixture, PNG, hash };
