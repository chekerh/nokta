import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

const HOOK = new URL('../daemon/lib/continuous-learning-v2/hooks/observe.sh', import.meta.url).pathname;

test('CLV2 hook appends a structured observation and never fails the tool call', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-clv2-'));
  const payload = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'git status', secret: 'x'.repeat(300) },
    session_id: 'ses_test',
  });
  const result = spawnSync('bash', [HOOK], {
    input: payload,
    encoding: 'utf8',
    env: { ...process.env, NOKTA_CLV2_PROJECT_ROOT: root, CLAUDE_HOOK_EVENT_NAME: 'PostToolUse' },
  });
  assert.equal(result.status, 0, result.stderr);

  const dir = path.join(root, '.clv2', 'observations', path.basename(root));
  const files = await fs.readdir(dir);
  assert.equal(files.length, 1);
  const lines = (await fs.readFile(path.join(dir, files[0]), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]);
  assert.equal(record.event, 'PostToolUse');
  assert.equal(record.tool, 'Bash');
  assert.equal(record.sessionId, 'ses_test');
  assert.ok(record.tool_input_summary.command === 'git status');
  assert.ok(record.tool_input_summary.secret.length <= 200);
  await fs.rm(root, { recursive: true, force: true });
});

test('CLV2 hook tolerates malformed stdin', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-clv2-'));
  const result = spawnSync('bash', [HOOK], {
    input: 'not json',
    encoding: 'utf8',
    env: { ...process.env, NOKTA_CLV2_PROJECT_ROOT: root },
  });
  assert.equal(result.status, 0);
  await fs.rm(root, { recursive: true, force: true });
});
