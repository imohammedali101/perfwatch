// Worker thread for large reports: its own read-only database connection (see db.js) and its own memory limit.
// Started by src/server.js; only text and a verdict travel back, never the run list.
import { parentPort, workerData } from 'node:worker_threads';
import { reportTask } from './report-task.js';

try {
  parentPort.postMessage({ ok: true, result: reportTask(workerData.task) });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e?.message || e), status: e?.status, expected: !!e?.expected });
}
