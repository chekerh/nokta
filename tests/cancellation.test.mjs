import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-cancel-'));
process.env.NOKTA_DATA_DIR = dataDir;

const { prepare, closeDb } = await import('../daemon/db/connection.mjs');
const { migrate } = await import('../daemon/db/schema.mjs');
const dbStorage = await import('../daemon/agent/db-storage.mjs');
const { AgentOrchestrator, normalizeSteps } = await import('../daemon/agent/orchestrator.mjs');
const { AgentJobQueue } = await import('../daemon/agent/job-queue.mjs');

migrate();
const USER = 'usr_cancel';
prepare('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)').run(
  USER,
  'cancel@test.local',
  'Cancel Test',
  'x',
);

function makeRun(status = 'created') {
  return {
    id: 'run_cancel_' + Date.now().toString(36),
    user_id: USER,
    project_root: dataDir,
    goal: 'cancel test',
    status,
    trigger: 'manual',
    currentStep: 0,
    error: null,
    metadata: {},
    steps: normalizeSteps([{ type: 'shell', name: 'noop', command: 'true' }]),
    output: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

test.after(() => closeDb());

test('a cancelled DB run is never resurrected by executeRun', async () => {
  const run = makeRun('cancelled');
  dbStorage.insertRun(run);
  const orchestrator = new AgentOrchestrator(dataDir, {
    isolation: false,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  await assert.rejects(() => orchestrator.executeRun(run.id, USER), /cancelled/);
  assert.equal(dbStorage.getRunById(USER, run.id).status, 'cancelled');
});

test('AgentJobQueue.cancel drops pending jobs and reports them', async () => {
  const queue = new AgentJobQueue({ log: { info() {}, warn() {}, error() {}, debug() {} } });
  // Do not start the queue: an idle queue keeps the job pending so we can
  // prove cancellation removes it before a worker claims it.
  const id = 'run_queued_' + Date.now().toString(36);
  const pending = queue.enqueue(id, { projectRoot: dataDir });
  pending.catch(() => {});
  assert.equal(queue.getStatus(id), 'queued');
  const result = queue.cancel(id);
  assert.equal(result.removedQueued, 1);
  assert.equal(queue.getStatus(id), null);
  assert.equal(queue.getQueueLength(), 0);
  queue.stop();
});

test('saveRuns merge keeps a cancellation written by another process', async () => {
  const { saveRuns } = await import('../daemon/agent/storage.mjs');
  const run = makeRun('cancelled');
  await saveRuns(dataDir, [run]);
  const other = makeRun();
  other.status = 'running';
  await saveRuns(dataDir, [other]);
  // The stale worker's whole-array write must not erase the cancelled row.
  const all = JSON.parse(await fs.readFile(path.join(dataDir, '.nokta', 'agent-runs.json'), 'utf8'));
  assert.equal(all.runs.find((r) => r.id === run.id).status, 'cancelled');
});
