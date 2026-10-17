// Worker thread for the Results page: its own read-only database connection, its own memory limit.
// Started by src/server.js for each request; it never touches the server's connection or state.
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { computeResults } from './results.js';

try {
  const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  const result = computeResults(db, workerData.query, workerData.settings);
  db.close();
  parentPort.postMessage({ ok: true, result });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e?.message || e) });
}
