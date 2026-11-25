import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineSplitter } from '../../src/util.js';

test('lineSplitter: a line split across chunks arrives whole, whatever the chunk boundaries', () => {
  const text = 'time="x" level=warning msg="first"\nrunning (00m01.0s), 10/10 VUs, 5 complete\r\n\nlast line without a newline';
  const want = ['time="x" level=warning msg="first"', 'running (00m01.0s), 10/10 VUs, 5 complete', '', 'last line without a newline'].filter(Boolean);
  for (let size = 1; size <= text.length; size++) { // every chunk size, so every possible boundary is hit
    const got = [], split = lineSplitter((l) => got.push(l));
    for (let i = 0; i < text.length; i += size) split.push(text.slice(i, i + size));
    split.end();
    assert.deepEqual(got.filter(Boolean), want, `chunk size ${size}`);
  }
});

test('lineSplitter: end() flushes a held-back line once, and nothing after it', () => {
  const got = [], split = lineSplitter((l) => got.push(l));
  split.push('half a li');
  assert.deepEqual(got, []);
  split.end(); split.end();
  assert.deepEqual(got, ['half a li']);
});
