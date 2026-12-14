'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const fixture = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'assets/reference/skia65-text.json.gz'))));
require('./helpers/skia65-reference-contract.cjs').validate(fixture);
const native = require(path.resolve(process.argv[2]));
native.initialize({ gameRoot: path.resolve(process.argv[3]), assetRoot: '', width: 224, height: 72,
  windowTitle: 'Skia65 cached text contracts' });
assert.equal(native.canvas.glyphStats().backend, 'skia65');
function premul(bytes) {
  const pixels = Buffer.from(bytes);
  for (let i = 0; i < pixels.length; i += 4)
    for (let channel = 0; channel < 3; ++channel)
      pixels[i + channel] = Math.floor((pixels[i + channel] * pixels[i + 3] + 127) / 255);
  return pixels;
}
function compare(item) {
  const style = { bold: !!item.bold, italic: !!item.italic, lineJoin: item.join, lineCap: item.cap, miterLimit: item.miterLimit };
  const expected = fixture.records.find(row => row.name === item.name && row.layer === 'full');
  const canvas = native.canvas.create(item.width, item.height);
  const background = expected.background.reduce((value, channel) => (value * 256 + channel) >>> 0, 0);
  native.canvas.fillRect(canvas.handle, 0, 0, item.width, item.height, background);
  const width = native.canvas.measureText(item.fontFiles, item.text, item.size, style);
  assert.equal(width, expected.width, item.name);
  const x = item.align === 'center' ? item.x - width / 2 : item.x;
  for (const draw of item.draws || [{ text: item.text, x, y: item.y }]) {
    native.canvas.drawText(canvas.handle, item.fontFiles, draw.text, draw.x, draw.y, item.size, item.outline, item.stroke, style);
    native.canvas.drawText(canvas.handle, item.fontFiles, draw.text, draw.x, draw.y, item.size,
      ((item.fill & 0xffffff00) | Math.round((item.fill & 255) * item.alpha)) >>> 0, 0, style);
  }
  const pixels = premul(native.canvas.readPixels(canvas.handle, 0, 0, item.width, item.height));
  assert.deepEqual(pixels, Buffer.from(expected.pixels, 'base64'), item.name);
  native.canvas.release(canvas.handle);
}
for (const item of fixture.cases) compare(item);
for (const item of fixture.cases.slice().reverse()) compare(item);
const font = 'text-shaping.ttf';
const clipped = native.canvas.create(224, 72);
const beforeClipped = native.canvas.glyphStats();
native.canvas.drawText(clipped.handle, font, 'AV To', 12.25, 200.75, 24.5, 0xffffffff, 1);
const clippedPixels = native.canvas.readPixels(clipped.handle, 0, 0, 224, 72);
assert.ok(clippedPixels.every(channel => channel === 0));
assert.equal(native.canvas.glyphStats().layoutRequests - beforeClipped.layoutRequests, 1);
native.canvas.release(clipped.handle);
const characterFonts = [font, font];
const characters = Array.from({ length: 64 }, (_, index) => String.fromCharCode(33 + index));
const characterStart = native.canvas.glyphStats();
for (const text of characters) native.canvas.measureText(characterFonts, text, 28);
const warm = native.canvas.glyphStats();
assert.ok(warm.layoutCacheBytes - characterStart.layoutCacheBytes <= 64 * 1024);
for (const text of characters) native.canvas.measureText(characterFonts, text, 28);
assert.ok(native.canvas.glyphStats().layoutHits - warm.layoutHits >= 32,
  'A working set of recent character layouts remains resident');

const paragraphFonts = [font, font, font];
const paragraphs = Array.from({ length: 8 }, (_, index) => String.fromCharCode(65 + index).repeat(128));
const paragraphStart = native.canvas.glyphStats();
for (const text of paragraphs) native.canvas.measureText(paragraphFonts, text, 28);
const bytePressure = native.canvas.glyphStats();
assert.ok(bytePressure.layoutCacheBytes - paragraphStart.layoutCacheBytes <= 64 * 1024);
for (let index = 0; index < 200; ++index)
  native.canvas.measureText(font, `SAMPLE ${index} AV ffi é`, 28);
const before = native.canvas.glyphStats();
assert.ok(before.layoutCacheBytes <= before.fontStacks * 64 * 1024);
assert.ok(before.metricCacheBytes <= before.fontStacks * 128 * 20);
assert.ok(before.scratchBytes <= 128 * 1024);
const retained = native.canvas.create(224, 72);
native.canvas.drawText(retained.handle, font, 'AV To', 12.25, 38.75, 24.5, 0xffffffff, 0);
for (let count = 1; count <= 17; ++count)
  native.canvas.measureText(Array(count).fill(font), 'AV To', 24.5);
const reference = fixture.records.find(row => row.name === 'fractional' && row.layer === 'fill');
const beforeRetained = native.canvas.glyphStats();
assert.deepEqual(premul(native.canvas.readPixels(retained.handle, 0, 0, 224, 72)),
  Buffer.from(reference.pixels, 'base64'), 'Queued text survives font-stack eviction');
assert.equal(native.canvas.glyphStats().layoutRequests - beforeRetained.layoutRequests, 1);
native.canvas.release(retained.handle);
for (const item of fixture.cases) compare(item);
assert.equal(native.canvas.memory().liveCount, 0);
assert.ok(native.canvas.glyphStats().fontStacks <= 16);
console.log(JSON.stringify({ comparisons: fixture.cases.length * 3 + 1, stats: native.canvas.glyphStats() }));
