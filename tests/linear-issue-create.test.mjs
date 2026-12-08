import assert from 'node:assert/strict';
import test from 'node:test';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';

const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'nokta-linear-create-db-'));
process.env.NOKTA_DATA_DIR = dataDir;
process.env.LINEAR_WEBHOOK_SECRET = 'create-webhook-secret';

const { createLinearWebhookHandler } = await import('../daemon/lib/linear-integration.mjs');
const { SprintEngine } = await import('../daemon/lib/sprint-engine.mjs');

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

function newRoot(t) {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'nokta-linear-create-'));
  t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeProjectManager(projects) {
  return {
    getOrgChart: () => projects.map((p) => ({ rootPath: p.rootPath, name: p.name || path.basename(p.rootPath) })),
    getProjectRegistry: async (rootPath) => ({
      linkedLinearId: projects.find((p) => p.rootPath === rootPath)?.linkedLinearId || '',
    }),
  };
}

function issuePayload(overrides = {}) {
  return {
    id: `iss_${Math.random().toString(36).slice(2, 10)}`,
    identifier: 'TEAM-42',
    title: 'New issue',
    description: 'Description',
    url: 'https://linear.app/team/issue/TEAM-42',
    team: { id: 'team-1' },
    project: { id: 'proj-1' },
    ...overrides,
  };
}

function makeReq(payload, { sign = true, rawOverride } = {}) {
  const raw = rawOverride ?? JSON.stringify({ action: 'create', type: 'Issue', data: payload });
  const signature = createHmac('sha256', 'create-webhook-secret').update(raw).digest('hex');
  return {
    rawBody: Buffer.from(raw),
    body: rawOverride ? undefined : { action: 'create', type: 'Issue', data: payload },
    headers: sign ? { 'linear-signature': signature } : {},
  };
}

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

async function itemsIn(root) {
  return new SprintEngine(root, { log: noopLog }).listItems({ label: 'linear' });
}

test('missing team and project ids create no item and still return 200', async (t) => {
  const root = newRoot(t);
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([{ rootPath: root, linkedLinearId: 'team-1' }]),
    orchestrator: null,
    log: noopLog,
  });
  const res = makeRes();
  await handler(makeReq(issuePayload({ team: undefined, project: undefined })), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(await itemsIn(root), []);
});

test('zero matching projects creates no item', async (t) => {
  const root = newRoot(t);
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([{ rootPath: root, linkedLinearId: 'other-team' }]),
    orchestrator: null,
    log: noopLog,
  });
  const res = makeRes();
  await handler(makeReq(issuePayload()), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(await itemsIn(root), []);
});

test('project-id match wins; remaining tie uses sorted rootPath', async (t) => {
  const rootA = newRoot(t);
  const rootB = newRoot(t);
  const rootC = newRoot(t);
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([
      { rootPath: rootB, linkedLinearId: 'team-1' },
      { rootPath: rootC, linkedLinearId: 'team-1' },
      { rootPath: rootA, linkedLinearId: 'proj-1' },
    ]),
    orchestrator: null,
    log: noopLog,
  });
  const res = makeRes();
  await handler(makeReq(issuePayload()), res);
  assert.equal(res.statusCode, 200);
  assert.equal((await itemsIn(rootA)).length, 1, 'project match wins');
  assert.deepEqual(await itemsIn(rootB), []);
  assert.deepEqual(await itemsIn(rootC), []);
});

test('two team-only matches resolve to the lexicographically first rootPath', async (t) => {
  const first = newRoot(t);
  const second = newRoot(t);
  const [rootA, rootB] = [first, second].sort();
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([
      { rootPath: rootB, linkedLinearId: 'team-1' },
      { rootPath: rootA, linkedLinearId: 'team-1' },
    ]),
    orchestrator: null,
    log: noopLog,
  });
  await handler(makeReq(issuePayload({ project: undefined })), makeRes());
  assert.equal((await itemsIn(rootA)).length, 1);
  assert.deepEqual(await itemsIn(rootB), []);
});

test('duplicate sequential and concurrent deliveries create one item', async (t) => {
  const root = newRoot(t);
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([{ rootPath: root, linkedLinearId: 'team-1' }]),
    orchestrator: null,
    log: noopLog,
  });
  const payload = issuePayload();
  await handler(makeReq(payload), makeRes());
  await handler(makeReq(payload), makeRes());
  await Promise.all([
    handler(makeReq(payload), makeRes()),
    handler(makeReq(payload), makeRes()),
  ]);
  assert.equal((await itemsIn(root)).length, 1);
});

test('malformed payload, wrong action and wrong type create nothing', async (t) => {
  const root = newRoot(t);
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([{ rootPath: root, linkedLinearId: 'team-1' }]),
    orchestrator: null,
    log: noopLog,
  });

  const malformed = makeReq(null, { rawOverride: '{not json' });
  malformed.body = undefined;
  const res1 = makeRes();
  await handler(malformed, res1);
  assert.equal(res1.statusCode, 200);

  const noId = makeReq(issuePayload({ id: undefined }));
  const res2 = makeRes();
  await handler(noId, res2);
  assert.equal(res2.statusCode, 200);

  const wrongAction = makeReq(issuePayload());
  wrongAction.body = { action: 'update', type: 'Issue', data: wrongAction.body.data };
  await handler(wrongAction, makeRes());

  const wrongType = makeReq(issuePayload());
  wrongType.body = { action: 'create', type: 'Comment', data: wrongType.body.data };
  await handler(wrongType, makeRes());

  assert.deepEqual(await itemsIn(root), []);
});

test('unsigned request is rejected and creates nothing', async (t) => {
  const root = newRoot(t);
  const logs = [];
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([{ rootPath: root, linkedLinearId: 'team-1' }]),
    orchestrator: null,
    log: { ...noopLog, warn: (...args) => logs.push(args) },
  });
  const res = makeRes();
  await handler(makeReq(issuePayload(), { sign: false }), res);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(await itemsIn(root), []);
  assert.ok(!JSON.stringify(logs).includes('create-webhook-secret'));
});

test('a failed create frees the issue id so a retry can still add the item', async (t) => {
  const root = newRoot(t);
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([{ rootPath: root, linkedLinearId: 'team-1' }]),
    orchestrator: null,
    log: noopLog,
  });
  const payload = issuePayload();

  const original = SprintEngine.prototype.createItem;
  SprintEngine.prototype.createItem = async () => {
    throw new Error('transient store failure');
  };
  try {
    const res = makeRes();
    await handler(makeReq(payload), res);
    assert.equal(res.statusCode, 200);
  } finally {
    SprintEngine.prototype.createItem = original;
  }
  assert.deepEqual(await itemsIn(root), []);

  const res2 = makeRes();
  await handler(makeReq(payload), res2);
  assert.equal(res2.statusCode, 200);
  assert.equal((await itemsIn(root)).length, 1, 'retry after a failed create must add the item');
});

test('long non-ASCII title is stored as data without command interpretation', async (t) => {
  const root = newRoot(t);
  const title = 'إصلاح $(touch /tmp/pwned) — ' + 'x'.repeat(300);
  const handler = createLinearWebhookHandler({
    projectManager: makeProjectManager([{ rootPath: root, linkedLinearId: 'team-1' }]),
    orchestrator: null,
    log: noopLog,
  });
  await handler(makeReq(issuePayload({ title })), makeRes());
  const items = await itemsIn(root);
  assert.equal(items.length, 1);
  assert.ok(items[0].title.includes(title.slice(0, 20)));
  assert.ok(!fsSync.existsSync('/tmp/pwned'));
});
