import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';

// Import after env is set so the module reads a known key.
process.env.LINEAR_API_KEY = 'env-linear-key';
const {
  createRunSyncHandler,
  registerLinearRun,
  getLinearRun,
  clearLinearRun,
  registerLinearRunSync,
} = await import('../daemon/lib/linear-run-sync.mjs');
const { attachExternalRunCompletion } = await import('../daemon/lib/linear-run-completion.mjs');
const { createLinearFailureLedger } = await import('../daemon/lib/linear-failure-ledger.mjs');

function makeRun(overrides = {}) {
  return {
    id: 'run-123',
    goal: 'Fix the dashboard',
    status: 'completed',
    metadata: {},
    ...overrides,
  };
}

test('register/get/clear linear run links', () => {
  registerLinearRun({ runId: 'r1', issueId: 'iss_1', apiKey: 'key-1' });
  assert.deepEqual(getLinearRun('r1'), { issueId: 'iss_1', apiKey: 'key-1' });
  clearLinearRun('r1');
  assert.equal(getLinearRun('r1'), null);
});

test('posts exactly one completion comment for a linked run', async () => {
  const calls = [];
  const handle = createRunSyncHandler({
    getLink: () => ({ issueId: 'iss_1', apiKey: 'key-1' }),
    post: async (...args) => calls.push(args),
  });
  const run = makeRun({ goal: 'Danger $(touch /tmp/pwned) `id`' });
  await handle(run);
  await handle(run);
  assert.equal(calls.length, 1);
  const [apiKey, issueId, runInfo, status] = calls[0];
  assert.equal(apiKey, 'key-1');
  assert.equal(issueId, 'iss_1');
  assert.equal(status, 'completed');
  assert.equal(runInfo.runId, 'run-123');
  assert.equal(runInfo.goal, 'Danger $(touch /tmp/pwned) `id`', 'text is passed as data, not executed');
});

test('null, missing and empty run inputs are ignored without crashing', async () => {
  const calls = [];
  const handle = createRunSyncHandler({ getLink: () => null, post: async (...a) => calls.push(a) });
  await handle(null);
  await handle(undefined);
  await handle({});
  await handle(makeRun({ id: '', goal: '' }));
  assert.equal(calls.length, 0);
});

test('runs without a Linear issue never post', async () => {
  const calls = [];
  const handle = createRunSyncHandler({ getLink: () => null, post: async (...a) => calls.push(a) });
  await handle(makeRun());
  assert.equal(calls.length, 0);
});

test('missing API key is reported and never throws into the orchestrator', async () => {
  const calls = [];
  const errors = [];
  const handle = createRunSyncHandler({
    getLink: () => ({ issueId: 'iss_1' }),
    post: async (...a) => calls.push(a),
    onError: (e) => errors.push(e),
  });
  const old = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  await handle(makeRun());
  process.env.LINEAR_API_KEY = old;
  assert.equal(calls.length, 0);
  assert.equal(errors[0].reason, 'missing-api-key');
});

test('a failing Linear API call is contained and reported', async () => {
  const errors = [];
  const handle = createRunSyncHandler({
    getLink: () => ({ issueId: 'iss_1', apiKey: 'key-1' }),
    post: async () => {
      throw new Error('Linear 500');
    },
    onError: (e) => errors.push(e),
  });
  await handle(makeRun());
  assert.equal(errors[0].error, 'Linear 500');
});

test('run metadata can supply the issue id when no registry link exists', async () => {
  const calls = [];
  const handle = createRunSyncHandler({ getLink: () => null, post: async (...a) => calls.push(a) });
  await handle(makeRun({ metadata: { linearIssueId: 'iss_from_metadata' } }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'iss_from_metadata');
});

test('a run:completed event with a Linear issue in metadata posts one comment', async () => {
  const calls = [];
  const orchestrator = new EventEmitter();
  const handle = createRunSyncHandler({ getLink: () => null, post: async (...a) => calls.push(a) });
  orchestrator.on('run:completed', (run) => handle(run));
  const run = makeRun({ metadata: { linearIssueId: 'iss_from_event' } });
  orchestrator.emit('run:completed', run);
  orchestrator.emit('run:completed', run);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'iss_from_event');
});

test('registerLinearRunSync wires the real event name and records failures', async () => {
  const errors = [];
  const orchestrator = new EventEmitter();
  registerLinearRunSync(orchestrator, { onError: (e) => errors.push(e) });
  const old = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  orchestrator.emit('run:completed', makeRun({ metadata: { linearIssueId: 'iss_x' } }));
  process.env.LINEAR_API_KEY = old;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].reason, 'missing-api-key');
});

test('external run completion emits exactly one event even on error + exit + close', () => {
  const orchestrator = new EventEmitter();
  const events = [];
  orchestrator.on('run:completed', (run) => events.push(run));
  const child = new EventEmitter();
  attachExternalRunCompletion({
    orchestrator,
    childProcess: child,
    runId: 'run-ext',
    goal: 'external goal',
    issueId: 'iss_ext',
  });
  child.emit('error', new Error('spawn failed'));
  child.emit('exit', 0);
  child.emit('close', 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'failed');
  assert.equal(events[0].error, 'spawn failed');
  assert.equal(events[0].metadata.linearIssueId, 'iss_ext');
});

test('failure ledger records bounded structured entries', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'nokta-linear-ledger-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = createLinearFailureLedger(root);
  await ledger.record({ runId: 'r1', reason: 'api-error', error: 'boom' });
  const entries = await ledger.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, 'api-error');
  assert.ok(entries[0].at);

  for (let i = 0; i < 101; i++) {
    await ledger.record({ runId: `burst-${i}`, reason: 'api-error' });
  }
  const bounded = await ledger.list();
  assert.equal(bounded.length, 100, 'ledger is capped at 100 entries');
  assert.ok(!bounded.some((e) => e.runId === 'r1'), 'oldest entries are dropped');
});

test('syncRunToLinear sends data through GraphQL variables, not string interpolation', async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (_url, options) => {
    captured = JSON.parse(options.body);
    return { ok: true, json: async () => ({ data: {} }) };
  };
  try {
    const { syncRunToLinear } = await import('../daemon/lib/linear-integration.mjs');
    await syncRunToLinear('key-1', 'iss_1', { runId: 'run-123', goal: '$(whoami)' }, 'completed');
    assert.match(captured.query, /mutation CreateComment\(\$issueId: String!, \$body: String!\)/);
    assert.equal(captured.variables.issueId, 'iss_1');
    assert.equal(typeof captured.variables.body, 'string');
    assert.ok(!captured.query.includes('$(whoami)'), 'user text must not be in the query string');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
