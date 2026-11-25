import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { lineSplitter, fetchWithTimeout, sleep, pageIdentity } from '../../src/util.js';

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

// A server that sends its headers and a little of the body and then goes quiet. The deadline used to stop applying once the
// headers had arrived, so reading the body (pre-flight, the crawl, PSI, the exit-IP lookup) could wait for ever.
test('fetchWithTimeout: the deadline also covers reading the body', async () => {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('partial'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    const res = await fetchWithTimeout(`http://127.0.0.1:${server.address().port}/`, {}, 300);
    const outcome = await Promise.race([res.text().then(() => 'finished', (e) => `rejected (${e.name})`), sleep(3000).then(() => 'HUNG')]);
    assert.match(outcome, /^rejected/, `reading a stalled body: ${outcome}`);
    assert.ok(Date.now() - t0 < 2000, 'the deadline was not honoured');
  } finally { server.closeAllConnections(); server.close(); }
});

test('fetchWithTimeout: a server that never answers is reported as "Timed out after Ns"', async () => {
  const server = http.createServer(() => {}); // accepts the connection, never replies
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(fetchWithTimeout(`http://127.0.0.1:${server.address().port}/`, {}, 300), /Timed out after 0s|Timed out after 1s/);
  } finally { server.closeAllConnections(); server.close(); }
});

test('pageIdentity: the same page under a trailing slash, a query string or a fragment, a different page under another host or path', () => {
  assert.equal(pageIdentity('https://a.test/page/'), 'https://a.test/page');
  assert.equal(pageIdentity('https://a.test/page?utm=1#top'), 'https://a.test/page');
  assert.equal(pageIdentity('https://a.test'), 'https://a.test/');
  assert.notEqual(pageIdentity('https://a.test/'), pageIdentity('https://www.a.test/'));
  assert.notEqual(pageIdentity('https://a.test/en'), pageIdentity('https://a.test/de'));
  assert.equal(pageIdentity('not a url'), 'not a url');
});
