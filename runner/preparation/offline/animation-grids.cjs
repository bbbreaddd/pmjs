'use strict';

const { parsePluginManifest } = require('../../plugin-manifest.cjs');

// Only accept the stock addressing sequence. Other animation effects (tone,
// mirroring, transforms) after setFrame do not affect source rectangles.
function stockCells(script, required) {
  const compact = script.replace(/\s+/g, '');
  const prefix = 'Sprite_Animation.prototype.updateCellSprite=function(sprite,cell){' +
    'varpattern=cell[0];if(pattern>=0){varsx=pattern%5*192;varsy=Math.floor(pattern%100/5)*192;' +
    'varmirror=this._mirror;sprite.bitmap=pattern<100?this._bitmap1:this._bitmap2;' +
    'sprite.setFrame(sx,sy,192,192);';
  if (!required && /Sprite_Animation\.prototype\.(?:loadBitmaps|updateAllCellSprites)=/.test(compact)) return false;
  const rest = compact.replace(prefix, '');
  return (!required || rest !== compact) && !/updateCellSprite=|defineProperty\([^,]+,['"]updateCellSprite['"]/.test(rest) &&
    !/\[['"]updateCellSprite['"]\]=/.test(rest);
}

function animationCells(read) {
  const text = name => read(name)?.toString('utf8').replace(/^\uFEFF/, '');
  const none = new Map();
  const sprites = text('js/rpg_sprites.js');
  if (!sprites || !stockCells(sprites, true) || read('js/rmmz_core.js')) return none;
  const manifest = text('js/plugins.js');
  if (!manifest) return none;
  for (const plugin of parsePluginManifest(manifest).plugins) {
    if (!plugin?.status) continue;
    if (typeof plugin.name !== 'string' || /[\\/]/.test(plugin.name)) return none;
    const script = text('js/plugins/' + plugin.name + '.js');
    if (script == null || !stockCells(script, false)) return none;
  }
  const data = JSON.parse(text('data/Animations.json') || '[]');
  if (!Array.isArray(data)) return none;
  const sheets = new Map();
  for (const entry of data) {
    if (!entry) continue;
    const names = [entry.animation1Name, entry.animation2Name].map(name => {
      if (typeof name !== 'string' || !name) return null;
      const key = 'img/animations/' + name.toLowerCase() + '.png';
      if (!sheets.has(key)) sheets.set(key, {name, max: -1});
      const sheet = sheets.get(key);
      if (sheet.name !== name) sheet.invalid = true;
      return sheet;
    });
    const invalidate = () => { for (const sheet of names) if (sheet) sheet.invalid = true; };
    if (entry.effectName || !Array.isArray(entry.frames)) { invalidate(); continue; }
    for (const frame of entry.frames) {
      if (!Array.isArray(frame)) { invalidate(); break; }
      for (const cell of frame) {
        const index = Array.isArray(cell) && cell[0];
        if (!Number.isInteger(index) || index < -1 || index >= 200) { invalidate(); break; }
        if (index === -1) continue;
        const sheet = names[index < 100 ? 0 : 1];
        if (sheet) sheet.max = Math.max(sheet.max, index % 100);
      }
    }
  }
  return sheets;
}

function animationGrid(sheet, width, height) {
  // MV still uses a stride of five. A shortened last row can only be
  // represented by a rectangular grid when it is the only row.
  const columns = width / 192, rows = height / 192;
  if (!sheet || sheet.invalid || sheet.max < 0 || !Number.isInteger(columns) || !Number.isInteger(rows) ||
      columns < 1 || columns > 5 || rows < 1 || (rows > 1 && columns !== 5) ||
      sheet.max >= columns * rows) return null;
  return [columns, rows];
}
module.exports = { animationCells, animationGrid };
