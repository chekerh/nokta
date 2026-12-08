import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-linear-validation-'));
process.env.NOKTA_DATA_DIR = dataDir;

const { registerLinearRoutes } = await import('../daemon/routes/linear.mjs');
const { closeDb } = await import('../daemon/db/connection.mjs');

const routes = new Map();
const app = {
  get: (p, ...handlers) => routes.set(`GET ${p}`, handlers),
  post: (p, ...handlers) => routes.set(`POST ${p}`, handlers),
};
registerLinearRoutes(
  app,
  { getOrgChart: () => [] },
  null,
  { info() {}, warn() {}, error() {} },
);

test.after(() => closeDb());

test('Linear body routes use real Zod validation and reject missing fields', () => {
  const cases = [
    ['POST /api/v1/linear/issue/:issueId/comment', {}],
    ['POST /api/v1/linear/issue/:issueId/state', {}],
    ['POST /api/v1/linear/webhook/register', {}],
    ['POST /api/v1/linear/sync-run', {}],
    ['POST /api/v1/projects/:projectRoot/linear-link', {}],
  ];
  for (const [key, body] of cases) {
    const chain = routes.get(key);
    assert.ok(chain, `route missing: ${key}`);
    const validate = chain[1];
    let error = null;
    validate({ body, headers: {} }, {}, (err) => {
      error = err;
    });
    assert.equal(error?.status, 400, `${key} must reject an empty body`);
  }
});

test('sync-run keeps a populated runInfo object instead of stripping it', () => {
  const validate = routes.get('POST /api/v1/linear/sync-run')[1];
  const runInfo = { runId: 'run-1', goal: 'ship it', tokensUsed: 1234, costUsd: 0.25 };
  const req = { body: { apiKey: 'k', issueId: 'iss-1', runInfo, status: 'completed' }, headers: {} };
  validate(req, {}, (err) => {
    assert.ok(!err, 'valid body must pass validation');
  });
  assert.deepEqual(req.body.runInfo, runInfo);
});

test('valid linear-link body passes validation', () => {
  const validate = routes.get('POST /api/v1/projects/:projectRoot/linear-link')[1];
  let error = null;
  const req = { body: { linearId: 'team-1', linearType: 'team' }, headers: {} };
  validate(req, {}, (err) => {
    error = err;
  });
  assert.ok(!error, 'valid body must not produce a validation error');
  assert.equal(req.body.linearId, 'team-1');
});
