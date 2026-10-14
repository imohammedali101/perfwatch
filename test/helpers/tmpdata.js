// Import this FIRST in any test that touches src/: db.js opens the database at import time,
// so the data folder must be chosen before any src module loads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'perfwatch-test-'));
process.env.PERFWATCH_DATA = TEST_DATA;
process.env.PERFWATCH_LH_CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-lh-child.js');
delete process.env.GOOGLE_API_KEY;

process.on('exit', () => { try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch { /* Windows may still hold the db */ } });
