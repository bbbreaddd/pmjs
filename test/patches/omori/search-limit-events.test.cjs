'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(require.resolve('../../../patches/omori/search-limit.js'), 'utf8');
const fields = source.slice(source.indexOf('function field('), source.indexOf('function descriptor('));
const events = source.slice(source.indexOf('function eventFields('), source.indexOf('function followersReady('));

function check(array, character = event => event.valid === true) {
  const context = vm.createContext({ array, character, known: () => true, hasOwn: Object.hasOwn });
  return vm.runInContext('var unsafe = {};\n' + fields + '\n' + events + '\neventFields(array)', context);
}

test('holes are skipped while non-enumerable events and invalid replacements are checked', () => {
  const array = new Array(10002), valid = { valid: true, _priorityType: 1 };
  array[2] = valid;
  Object.defineProperty(array, 9000, { value: valid, writable: true, enumerable: false });
  assert.equal(check(array), true);
  array[9000] = {};
  assert.equal(check(array), false);
  array[9000] = valid;
  assert.equal(check(array), true);
});

test('owned and inherited indexed getters reject admission without invoking the getter', () => {
  for (const inherited of [false, true]) {
    const array = new Array(1002), target = inherited ? Object.create(Array.prototype) : array;
    if (inherited) Object.setPrototypeOf(array, target);
    let calls = 0;
    Object.defineProperty(target, 900, { get() { calls++; throw new Error('getter executed'); } });
    assert.equal(check(array), false);
    assert.equal(calls, 0);
  }
});

test('validation observes a future slot created while checking an earlier event', () => {
  const array = new Array(1002);
  array[2] = { valid: true, _priorityType: 1 };
  assert.equal(check(array, event => { array[950] = {}; return event.valid === true; }), false);
});

test('non-index properties do not become event candidates', () => {
  const array = new Array(1002);
  array.extra = {};
  array['01'] = {};
  array[-1] = {};
  assert.equal(check(array), true);
});
