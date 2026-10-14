// One PerfWatch server per data folder. Imported first by server.js, so it runs before db.js
// opens or upgrades the database.
//
// The lock is an exclusive SQLite transaction on a small lock file, held for the life of the
// process. The operating system releases it when the process ends in any way (including a
// crash or kill -9), so there is never a stale lock to clean up, and two servers starting at
// the same moment cannot both win.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.env.PERFWATCH_DATA || 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const PID_FILE = path.join(DATA_DIR, 'instance.pid');

let held = null;
try {
  held = new DatabaseSync(path.join(DATA_DIR, 'instance.lock'));
  held.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
} catch {
  let other = '?';
  try { other = fs.readFileSync(PID_FILE, 'utf8').trim() || '?'; } catch { /* unknown */ }
  console.error(`PerfWatch is already running (process ${other}) on this data folder. Stop it first.`);
  process.exit(1);
}
fs.writeFileSync(PID_FILE, String(process.pid)); // only for the message above
try { fs.rmSync(path.join(DATA_DIR, 'perfwatch.lock'), { force: true }); } catch { /* lock file of older versions */ }

/** Kept exported so the lock is never garbage-collected and released early. */
export const instanceLock = held;
