'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parsePluginManifest } = require('../../plugin-manifest.cjs');
const { automaticRecipe, oliviaPictureGrid } = require('../recipes/image.cjs');
const { validRecipes } = require('../asset-format.cjs');
const { automaticImageRecipes } = require('../recipes/yed-sideview.cjs');

const setupCall = /^this\.setupPictureCustomFrames\s*\(\s*(\d+|[\w$]+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/;
const pictureShow = /^\$gameScreen\.showPicture\s*\(\s*(\d+)\s*,\s*(['"])([^'"\\;]+)\2(?:\s*,\s*-?\d+(?:\.\d+)?){7,8}\s*\)$/;
const animationCall = /^this\.setPictureAnimation\(\s*([\w$]+)\s*,\s*\[([\d,\s]*)\](?:\s*,\s*[\w]+)*\s*\)$/;
const frameCall = /^this\.setPictureFrameIndex\(\s*([\w$]+)\s*,\s*(\d+)\s*\)$/;
const removeCall = /^this\.removePictureCustomFrames\(\s*([\w$]+)\s*\)$/;
const pinCall = /^this\.pinPictureToMap\(\s*([\w$]+)\s*(?:,\s*(?:true|false)\s*)?\)$/;
const layerCall = /^BattleManager\.setPictureDisplayLayer\(\s*['"][a-z]+['"]\s*\)$/;
const barriers = new Set([102, 117, 118, 357, 402, 403, 404]);
const pngMagic = '89504e470d0a1a0a';
const encryptedMagic = '5250474d560000000003010000000000';
const supportedPlugins = ['Olivia_AnimatedPictures', 'PictureAnimation'];
const nonScriptLoopCommands = new Set([0, 113, 230, 232, 411, 412]);

function findStableLoopEnd(list, start, indent) {
  for (let index = start + 1; index < list.length; index++) {
    const {code, parameters, indent: level} = list[index];
    if (code === 413 && (level || 0) === indent) return index;
    if (nonScriptLoopCommands.has(code) || (code === 111 && parameters[0] !== 12) ||
        (code === 122 && parameters[3] !== 4)) continue;
    if (code === 355 && (animationCall.test(parameters[0].trim().replace(/;\s*$/, '')) ||
        frameCall.test(parameters[0].trim().replace(/;\s*$/, '')))) continue;
    return -1;
  }
  return -1;
}

function scanList(list, source, record) {
  let pictures = new Map();
  const branches = [];
  const stableLoopEnds = new Set();
  let skippedIndent = null;
  for (let index = 0; index < list.length; index++) {
    const command = list[index];
    const params = command.parameters || [];
    const indent = command.indent || 0;
    const endingSkippedPath = skippedIndent !== null;
    if (endingSkippedPath) {
      if (command.code !== 118 && (indent >= skippedIndent ||
          ![411, 412, 402, 403, 404, 413].includes(command.code))) continue;
      skippedIndent = null;
    }
    switch (command.code) {
      case 111:
        if (params[0] === 12) pictures.clear();
        branches.push({ entry: new Map(pictures) });
        break;
      case 411: {
        const branch = branches.at(-1);
        if (!branch) { pictures.clear(); break; }
        branch.truthy = endingSkippedPath ? null : pictures;
        pictures = new Map(branch.entry);
        break;
      }
      case 412: {
        const branch = branches.pop();
        const other = branch?.truthy === undefined ? branch?.entry : branch.truthy;
        if (endingSkippedPath) { pictures = new Map(other || []); break; }
        if (other === null) break;
        for (const [slot, picture] of pictures) {
          const alternative = other?.get(slot);
          if (alternative?.name !== picture.name) pictures.delete(slot);
          else if (alternative.layout !== picture.layout) pictures.set(slot, { name: picture.name });
        }
        break;
      }
      case 112: {
        const end = findStableLoopEnd(list, index, indent);
        if (end >= 0) stableLoopEnds.add(end);
        else pictures.clear();
        break;
      }
      case 413:
        if (!stableLoopEnds.has(index)) pictures.clear();
        break;
      case 122:
        if (params[3] === 4) pictures.clear();
        break;
      case 231:
        pictures.set(params[0], { name: params[1] });
        break;
      case 235:
        pictures.delete(params[0]);
        break;
      case 113:
      case 115:
      case 119:
        pictures.clear();
        skippedIndent = indent;
        break;
      case 355: {
        const start = index;
        const lines = [params[0]];
        while (list[index + 1]?.code === 655) lines.push(list[++index].parameters[0]);
        const statements = lines.filter(line => !line.trimStart().startsWith('//'))
          .join('\n').split(';').map(value => value.trim()).filter(Boolean);
        const bindings = new Map();
        const slotFor = id => /^\d+$/.test(id) ? Number(id) : bindings.get(id);
        // Only accept blocks made entirely of the supported literal statements.
        const parsed = statements.map(statement => ({
          declare: /^(?:var|let|const)\s+([\w$]+)\s*=\s*(\d+)$/.exec(statement),
          setup: setupCall.exec(statement), show: pictureShow.exec(statement),
          animation: animationCall.exec(statement), frame: frameCall.exec(statement),
          pin: pinCall.test(statement), remove: removeCall.exec(statement), layer: layerCall.test(statement)
        }));
        if (parsed.some(item => !Object.values(item).some(Boolean))) {
          const script = lines.join('\n');
          const possibleCalls = [...script.matchAll(/setupPictureCustomFrames\s*\(\s*(?:(\d+)\s*,)?/g)];
          for (const [, slot] of possibleCalls) {
            const names = new Set([...pictures]
              .filter(([id]) => slot === undefined || id === Number(slot)).map(([, picture]) => picture.name));
            for (const {show} of parsed)
              if (show && (slot === undefined || Number(show[1]) === Number(slot))) names.add(show[3]);
            if (!names.size) names.add(undefined);
            for (const name of names)
              record({source, commandIndex: start, name, reason: 'unsupported script'});
          }
          pictures.clear();
          break;
        }
        for (const item of parsed) {
          if (item.declare) bindings.set(item.declare[1], Number(item.declare[2]));
          if (item.show) pictures.set(Number(item.show[1]), { name: item.show[3] });
          if (item.remove) {
            const slot = slotFor(item.remove[1]);
            const picture = pictures.get(slot);
            if (picture) pictures.set(slot, { name: picture.name });
          }
          const sampling = item.animation || item.frame;
          if (sampling) {
            const layout = pictures.get(slotFor(sampling[1]))?.layout;
            for (const value of sampling[2].split(',').map(value => value.trim()).filter(Boolean))
              layout?.observedFrames.add(Number(value));
          }
          if (!item.setup) continue;
          const [, id, ...dimensions] = item.setup;
          const slot = slotFor(id);
          const name = pictures.get(slot)?.name;
          if (slot === undefined && pictures.size) {
            const names = new Set([...pictures.values()].map(picture => picture.name));
            for (const name of names)
              record({source, commandIndex: start, name, reason: 'picture slot has no unambiguous binding'});
            continue;
          }
          const [width, height, columns, rows] = dimensions.map(Number);
          const layout = {source, commandIndex: start, slot, name, width, height, columns, rows,
            observedFrames: new Set()};
          if (name) pictures.set(slot, { name, layout });
          else layout.reason = 'picture slot has no unambiguous binding';
          record(layout);
        }
        break;
      }
      case 356:
        // MV plugin commands can run arbitrary game code.
        pictures.clear();
        break;
      default:
        if (barriers.has(command.code)) pictures.clear();
    }
  }
}

function imageDimensions(file, key) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const header = Buffer.alloc(40);
    const length = fs.readSync(fd, header, 0, header.length, 0);
    let png = header.subarray(0, length);
    if (key && length === 40 && png.subarray(0, 16).toString('hex') === encryptedMagic) {
      png = png.subarray(16);
      for (let index = 0; index < key.length; index++) png[index] ^= key[index];
    }
    if (png.length < 24 || png.subarray(0, 8).toString('hex') !== pngMagic ||
        png.toString('ascii', 12, 16) !== 'IHDR') return;
    return [png.readUInt32BE(16), png.readUInt32BE(20)];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function describeLayout(evidence, dimensions) {
  const {width, height, columns, rows} = evidence[0];
  const layout = {width, height, columns, rows, evidence: evidence.map(({observedFrames, ...site}) =>
    ({ ...site, observedFrames: [...observedFrames].sort((a, b) => a - b) }))};
  const count = columns * rows;
  if (![width, height, columns, rows, count].every(n => Number.isSafeInteger(n) && n > 0) || count > 4096)
    return {...layout, status: 'invalid-geometry'};
  const cellWidth = width / columns;
  const cellHeight = height / rows;
  const frameIndexes = new Set(evidence.flatMap(site => [...site.observedFrames]));
  const invalidFrameIndexes = [...frameIndexes].filter(index => !Number.isSafeInteger(index) || index < 0 || index >= count);
  const frames = Array.from({length: count}, (_, index) => {
    const authored = [(index % columns) * cellWidth, Math.floor(index / columns) * cellHeight, cellWidth, cellHeight];
    const observed = frameIndexes.has(index);
    const usage = observed ? 'observed' : 'unknown';
    if (!dimensions) return {index, authored, observed, usage};
    const [x, y, w, h] = authored.map(Math.floor);
    const left = Math.min(x, dimensions[0]), top = Math.min(y, dimensions[1]);
    const sampled = [left, top, Math.min(w, dimensions[0] - left), Math.min(h, dimensions[1] - top)];
    return {index, authored, sampled, observed, usage,
      clipped: sampled[2] < w || sampled[3] < h};
  });
  const status = !dimensions ? 'missing-image' : width > dimensions[0] || height > dimensions[1] ? 'extends-past-image'
    : width === dimensions[0] && height === dimensions[1] ? 'full-image' : 'subregion';
  return {...layout, status, cellWidth, cellHeight, fractional: width % columns !== 0 || height % rows !== 0,
    invalidFrameIndexes, frames};
}

function detect(root, files = {
  read: name => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name)) : null,
  list: name => fs.existsSync(path.join(root, name)) ? fs.readdirSync(path.join(root, name)) : [],
  sourcePath: name => path.join(root, name)
}) {
  const byPicture = new Map();
  const unresolved = [];
  const uncertainPictures = new Set();
  const pictureNames = new Map();
  for (const file of files.list('img/pictures')) {
    const match = /^(.*)\.(?:png_?|rpgmvp)$/i.exec(file);
    if (match && !pictureNames.has(match[1].toLowerCase()))
      pictureNames.set(match[1].toLowerCase(), match[1]);
  }
  function record(item) {
    const pictureKey = typeof item.name === 'string' ? item.name.toLowerCase() : undefined;
    if (item.reason) {
      unresolved.push(item);
      if (pictureKey) uncertainPictures.add(pictureKey);
      return;
    }
    if (!byPicture.has(pictureKey)) byPicture.set(pictureKey, new Map());
    const layouts = byPicture.get(pictureKey);
    const key = [item.width, item.height, item.columns, item.rows].join(',');
    if (!layouts.has(key)) layouts.set(key, []);
    layouts.get(key).push(item);
  }
  const read = file => {
    const bytes = files.read('data/' + file);
    return bytes == null ? null : JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''));
  };
  const system = read('System.json') || {};
  const key = /^[a-f0-9]{32}$/i.test(system.encryptionKey) ? Buffer.from(system.encryptionKey, 'hex') : null;
  const pluginSource = files.read('js/plugins.js');
  const enabled = new Set();
  if (pluginSource) {
    try {
      for (const plugin of parsePluginManifest(Buffer.from(pluginSource).toString('utf8')).plugins)
        if (plugin?.status) enabled.add(plugin.name);
    } catch {
      record({source: {file: 'js/plugins.js'}, reason: 'plugin manifest is not static JSON'});
    }
  }
  const plugins = supportedPlugins.filter(name => enabled.has(name));
  const imageSize = name => {
    if (/[\\/]/.test(name)) return;
    name = pictureNames.get(name.toLowerCase()) || name;
    for (const suffix of ['.png', '.png_', '.rpgmvp']) {
      const file = files.sourcePath('img/pictures/' + name + suffix);
      const found = file && imageDimensions(file, key);
      if (found) return found;
    }
  };
  function recordPluginLayout(name, columns, rows, source) {
    const dimensions = typeof name === 'string' && imageSize(name);
    if (!dimensions) {
      record({ name, source, reason: 'plugin layout requires readable image dimensions' });
      return;
    }
    const [width, height] = dimensions;
    record({name, width, height, columns, rows, source, observedFrames: new Set()});
  }
  function scan(list, source) {
    scanList(list, source, record);
    if (!enabled.has('PictureAnimation')) return;
    for (let index = 0; index < list.length; index++) {
      const command = list[index];
      const [plugin, action, , args] = command.parameters || [];
      if (command.code !== 357 || plugin !== 'PictureAnimation' || action !== 'INIT') continue;
      const next = list[index + 1];
      const site = {...source, commandIndex: index, plugin};
      const cells = Number(args?.cellNumber);
      const direction = args?.direction;
      if (next?.code !== 231 || next.indent !== command.indent ||
          !Number.isSafeInteger(cells) || cells < 2 || !['vertical', 'horizon'].includes(direction)) {
        const name = next?.code === 231 && next.indent === command.indent ? next.parameters[1] : undefined;
        record({name, source: site, reason: 'unresolved PictureAnimation initialization'});
      } else {
        recordPluginLayout(next.parameters[1], direction === 'horizon' ? cells : 1,
          direction === 'vertical' ? cells : 1, site);
      }
    }
  }
  if (enabled.has('Olivia_AnimatedPictures')) {
    for (const name of pictureNames.values()) {
      const grid = oliviaPictureGrid(name);
      if (grid) recordPluginLayout(name, grid[0], grid[1],
        {file: 'js/plugins.js', plugin: 'Olivia_AnimatedPictures'});
    }
  }
  for (const file of files.list('data').filter(name => /^(?:Map\d+|Troops|CommonEvents)\.json$/.test(name)).sort()) {
    const value = read(file);
    const events = value?.events || value;
    if (!Array.isArray(events)) continue;
    for (const entry of events) {
      if (!entry) continue;
      if (entry.list) scan(entry.list, {file, event: entry.id});
      for (const [page, value] of (entry.pages || []).entries())
        scan(value.list, {file, event: entry.id, page});
    }
  }
  const pictures = [];
  const verified = [];
  const rejected = [];
  for (const [pictureKey, uses] of [...byPicture].sort(([a], [b]) => a.localeCompare(b))) {
    const name = pictureNames.get(pictureKey) || uses.values().next().value[0].name;
    const image = 'img/pictures/' + name + '.png';
    const dimensions = imageSize(name);
    const layouts = [...uses.values()].map(evidence => describeLayout(evidence, dimensions));
    const hasUnresolvedSetup = uncertainPictures.has(pictureKey);
    pictures.push({image, dimensions: dimensions || null, hasUnresolvedSetup, layouts});
    const [layout] = layouts;
    const evidence = layouts.flatMap(item => item.evidence.map(({observedFrames, ...site}) => site));
    let reason;
    if (layouts.length > 1) reason = 'conflicting authored grids';
    else if (hasUnresolvedSetup) reason = 'also used by an unresolved setup';
    else if (!dimensions) reason = 'picture PNG unavailable';
    else if (layout.status !== 'full-image' || layout.fractional) reason = 'grid does not fit picture dimensions';
    if (reason) rejected.push({image, reason, evidence});
    else {
      const {columns, rows, cellWidth, cellHeight} = layout;
      verified.push({image, columns, rows, cellWidth, cellHeight, evidence});
    }
  }
  return {pictures, verified, rejected, unresolved, plugins};
}

function offlinePictureGrids(gameRoot, native) {
  const reader = native?.runtime?.gameFiles;
  const files = native ? {
    read(name) {
      const source = reader?.resolve?.(name) || name;
      const bytes = native.fs.readBytes(source);
      return bytes == null ? null : reader?.decode?.(source, bytes) ?? bytes;
    },
    list(name) {
      const entries = native.fs.readDirectory(name) || [];
      return [...new Set(entries.map(entry => reader?.canonical
        ? path.posix.basename(reader.canonical(name + '/' + entry)) : entry))];
    },
    sourcePath: name => native.assets.sourcePath(name)
  } : undefined;
  const report = detect(gameRoot, files);
  // A missing key permits filename inference. A null grid explicitly rejects it.
  const grids = new Map();
  for (const {image, columns, rows} of report.verified) grids.set(image.toLowerCase(), [columns, rows]);
  for (const {image} of report.rejected) grids.set(image.toLowerCase(), null);
  for (const {name} of report.unresolved) {
    if (typeof name === 'string' && name) grids.set('img/pictures/' + name.toLowerCase() + '.png', null);
  }
  return grids;
}

async function offlineRecipeResolver(gameRoot, recipes = []) {
  const configured = new Map(validRecipes(recipes).map(recipe => [recipe.source.toLowerCase(), recipe]));
  const metadata = await automaticImageRecipes({ gameRoot });
  const frames = new Map(metadata.sideview);
  const pictures = offlinePictureGrids(gameRoot);
  return async (source, sourceHash, header) => {
    const key = source.toLowerCase();
    if (configured.has(key)) return { ...configured.get(key), source, sourceHash };
    return automaticRecipe(path.join(gameRoot, source), source, sourceHash, header, frames, { pictureGrid: pictures.get(key), olivia: metadata.olivia });
  };
}

module.exports = {detect, scanList, offlinePictureGrids, offlineRecipeResolver};
