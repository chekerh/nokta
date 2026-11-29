import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';

// The secret is read when the module is imported, so set it first.
process.env.LINEAR_WEBHOOK_SECRET = 'test-webhook-secret';
const { createLinearWebhookHandler } = await import('../daemon/lib/linear-integration.mjs');

const RAW = JSON.stringify({
  action: 'update',
  type: 'Issue',
  data: { id: 'iss_1', identifier: 'NOK-1', state: { type: 'started' } },
});

function makeReq(signature, raw = RAW) {
  return {
    rawBody: Buffer.from(raw),
    body: JSON.parse(raw),
    headers: signature === undefined ? {} : { 'linear-signature': signature },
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

const handler = createLinearWebhookHandler({
  projectManager: { getOrgChart: () => [] },
  orchestrator: null,
  log: { info() {}, error() {} },
});

const valid = createHmac('sha256', 'test-webhook-secret').update(RAW).digest('hex');

test('valid raw-body HMAC is accepted', async () => {
  const res = makeRes();
  await handler(makeReq(valid), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { received: true });
});

test('missing, malformed and tampered signatures are rejected', async () => {
  for (const sig of [undefined, 'deadbeef', 'zz'.repeat(32), '0'.repeat(64)]) {
    const res = makeRes();
    await handler(makeReq(sig), res);
    assert.equal(res.statusCode, 401, `signature ${sig} must be rejected`);
  }
  const tampered = makeReq(valid, RAW + ' ');
  const res = makeRes();
  await handler(tampered, res);
  assert.equal(res.statusCode, 401, 'body/signature mismatch must be rejected');
});

test('missing raw body fails closed', async () => {
  const req = makeReq(valid);
  delete req.rawBody;
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 401);
});
