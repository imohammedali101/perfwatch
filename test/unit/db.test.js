import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { all, stmtCacheSize, writeLocalConfig, getLocalConfig, DATA_DIR } from '../../src/db.js';

test('the prepared-statement cache stays bounded when SQL text varies', () => {
  // Like report queries whose IN list grows with every new batch.
  for (let n = 1; n <= 1000; n++) all(`SELECT ? AS x WHERE 1 IN (${Array(n).fill('?').join(',')})`, 1, ...Array(n).fill(1));
  assert.ok(stmtCacheSize() <= 200, `cache holds ${stmtCacheSize()} statements`);
  assert.equal(all('SELECT 1 AS one')[0].one, 1);
});

test('local-config.json is replaced in one step: a leftover partial temp file never becomes the config', () => {
  const tmp = path.join(DATA_DIR, 'local-config.json.tmp');
  fs.writeFileSync(tmp, '{ "chromePath": "half writt'); // a crash during an earlier write
  writeLocalConfig({ chromePath: '/opt/chrome', k6Path: 'k6' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'local-config.json'), 'utf8')), { chromePath: '/opt/chrome', k6Path: 'k6' });
  assert.equal(getLocalConfig().chromePath, '/opt/chrome');
  assert.equal(fs.existsSync(tmp), false, 'the temp file is gone after the rename');
});
