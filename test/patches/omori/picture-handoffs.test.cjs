'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../../patches/omori/picture-handoffs.js'), 'utf8');

function fixture(map, event, index, entries, visible = []) {
  const bitmaps = new Map();
  const pictures = new Map(visible);
  const list = [];
  for (const [index, code, parameters] of entries) list[index] = { code, indent: 0, parameters };

  function Interpreter() {}
  Interpreter.prototype.command231 = function() {
    pictures.set(this._params[0], this._params[1]);
    return true;
  };
  Interpreter.prototype.command235 = function() {
    pictures.delete(this._params[0]);
    return true;
  };

  vm.runInNewContext(source, {
    Game_Interpreter: Interpreter,
    ImageManager: { loadPicture(name) {
      if (!bitmaps.has(name)) bitmaps.set(name, {
        state: 'loading',
        isReady() { return this.state === 'ready'; },
        isError() { return this.state === 'error'; }
      });
      return bitmaps.get(name);
    } },
    PMJS: { phases: { on(phase, id, install) { install(); } } }
  });

  const interpreter = Object.assign(new Interpreter(), { _mapId: map, _eventId: event, _index: index, _list: list });
  function execute() {
    const { code, parameters } = list[interpreter._index];
    interpreter._params = parameters;
    return interpreter['command' + code]();
  }
  return { bitmaps, pictures, list, execute };
}

function intro() {
  return fixture(999, 1, 12, [
    [12, 231, [5, 'black_screen', 0, 0, 0, 0, 100, 100, 255, 0]],
    [13, 232, [5, 0, 0, 0, 0, 0, 100, 100, 0, 0, 720, false]],
    [15, 231, [2, 'before_white_space_1', 0, 0, 0, 0, 100, 100, 255, 0]]
  ]);
}

test('the intro waits for the cover and slide before starting the fade', () => {
  const { bitmaps, execute, pictures } = intro();
  assert.equal(execute(), false);
  assert.equal(pictures.size, 0);
  bitmaps.get('black_screen').state = 'ready';
  assert.equal(execute(), false);
  bitmaps.get('before_white_space_1').state = 'ready';
  assert.equal(execute(), true);
  assert.equal(pictures.get(5), 'black_screen');
});

test('the night door holds the opaque cover while any replacement is loading', () => {
  const { bitmaps, execute, pictures } = fixture(78, 10, 38, [
    [32, 231, [65, 'black_screen', 0, 0, 0, 0, 100, 100, 0, 0]],
    [33, 232, [65, 0, 0, 0, 0, 0, 100, 100, 255, 0, 25, true]],
    [35, 231, [62, 'mari_window_left', 0, 0, -20, 0, 100, 100, 255, 0]],
    [36, 231, [63, 'mari_window_right', 0, 0, -30, 0, 100, 100, 255, 0]],
    [38, 235, [65]],
    [40, 231, [59, 'black_screen', 0, 0, 0, 0, 100, 100, 255, 0]],
    [41, 231, [60, 'fa_outside_night', 0, 0, 0, 0, 100, 100, 255, 0]],
    [43, 231, [61, 'mari_mannequin_night', 0, 0, 100, 45, 100, 100, 255, 0]]
  ], [[65, 'black_screen']]);
  assert.equal(execute(), false);
  assert.equal(pictures.get(65), 'black_screen');
  for (const bitmap of bitmaps.values()) bitmap.state = 'ready';
  bitmaps.get('mari_window_right').state = 'loading';
  assert.equal(execute(), false);
  bitmaps.get('mari_window_right').state = 'ready';
  assert.equal(execute(), true);
  assert.equal(pictures.has(65), false);
});

test('failed assets and edited event sequences follow the ordinary command', () => {
  const failed = intro();
  assert.equal(failed.execute(), false);
  failed.bitmaps.get('black_screen').state = 'ready';
  failed.bitmaps.get('before_white_space_1').state = 'error';
  assert.equal(failed.execute(), true);

  const edited = intro();
  edited.list[13].parameters[10] = 90;
  assert.equal(edited.execute(), true);
  assert.equal(edited.bitmaps.size, 0);
});
