import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-access-token-'));
process.env.NOKTA_DATA_DIR = dataDir;

const { prepare, closeDb } = await import('../daemon/db/connection.mjs');
const { migrate } = await import('../daemon/db/schema.mjs');
const { createToken, verifyToken, verifyAccessToken } = await import('../daemon/lib/auth.mjs');

migrate();
const USER = 'usr_access';
prepare('INSERT INTO users (id, email, name, password_hash, token_version) VALUES (?, ?, ?, ?, ?)').run(
  USER,
  'access@test.local',
  'Access Test',
  'x',
  1,
);

test.after(() => closeDb());

test('verifyAccessToken rejects a deleted user and a stale token_version', () => {
  const token = createToken({ sub: USER, tv: 1 });
  assert.ok(verifyToken(token), 'signature itself is valid');
  assert.ok(verifyAccessToken(token), 'current version is accepted');

  prepare('UPDATE users SET token_version = 2 WHERE id = ?').run(USER);
  assert.equal(verifyAccessToken(token), null, 'credential change invalidates the token');

  prepare('DELETE FROM users WHERE id = ?').run(USER);
  assert.equal(verifyAccessToken(token), null, 'deleted user invalidates the token');
});
