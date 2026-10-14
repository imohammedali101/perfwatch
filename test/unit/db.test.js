import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { all, stmtCacheSize } from '../../src/db.js';

test('the prepared-statement cache stays bounded when SQL text varies', () => {
  // Like report queries whose IN list grows with every new batch.
  for (let n = 1; n <= 1000; n++) all(`SELECT ? AS x WHERE 1 IN (${Array(n).fill('?').join(',')})`, 1, ...Array(n).fill(1));
  assert.ok(stmtCacheSize() <= 200, `cache holds ${stmtCacheSize()} statements`);
  assert.equal(all('SELECT 1 AS one')[0].one, 1);
});
