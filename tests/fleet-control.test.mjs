import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  FleetControl,
  OpenCodeServiceClient,
  describeTerminal,
  discoverServiceUrl,
  parseProcessEnv,
  scanAgentProcesses,
} from '../daemon/lib/fleet-control.mjs';

const NOW = 1_790_000_000_000;

function mockFetch(overrides = {}) {
  const calls = [];
  return {
    calls,
    fn: async (url, options) => {
      calls.push({ url, options });
      const key = `${options.method || 'GET'} ${new URL(url).pathname}`;
      const result = overrides[key] ?? { ok: true, status: 200, data: null };
      return {
        ok: result.ok !== false,
        status: result.status || 200,
        text: async () => JSON.stringify(result.data ?? {}),
      };
    },
  };
}

function mockExec() {
  return (file, args) => {
    if (file === 'lsof' && args.includes('-iTCP')) {
      return 'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nopencode 42 mac 7u IPv4 0x1 0t0 TCP 127.0.0.1:49374 (LISTEN)\n';
    }
    if (file === 'ps' && args.includes('-ax')) {
      return '  100   1 opencode opencode\n  999   1 node node daemon/index.mjs daemon\n';
    }
    if (file === 'ps' && args.includes('eww')) {
      return 'opencode TERM_PROGRAM=Apple_Terminal TERM_SESSION_ID=ABC-123 PWD=/tmp/proj\n';
    }
    if (file === 'lsof' && args.includes('-a')) return 'p100\nn/tmp/proj\n';
    throw new Error(`unexpected exec: ${file} ${args.join(' ')}`);
  };
}

function sessionFixture(overrides = {}) {
  return {
    id: 'ses_test1',
    title: 'Test agent',
    agent: 'build',
    model: { id: 'model-x', providerID: 'provider-y' },
    cost: 0.25,
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    outcome: 'success',
    time: { created: NOW - 60000, updated: NOW, busy: NOW },
    ...overrides,
  };
}

test('parseProcessEnv and describeTerminal identify the owning terminal', () => {
  const env = parseProcessEnv('opencode TERM_PROGRAM=Apple_Terminal TERM_SESSION_ID=ABC-123 TMUX=/tmp/tmux-501/default,0');
  assert.equal(env.TERM_PROGRAM, 'Apple_Terminal');
  assert.equal(env.TERMINAL_PROGRAM, undefined);
  assert.equal(describeTerminal({ TERM_SESSION_ID: 'ABC-123' }).type, 'terminal-app');
  assert.equal(describeTerminal({ ITERM_SESSION_ID: 'abc' }).type, 'iterm');
  assert.equal(describeTerminal({ TMUX_PANE: '%3' }).type, 'tmux');
  assert.equal(describeTerminal({ VSCODE_IPC_HOOK_CLI: '/tmp/vscode' }).type, 'vscode');
});

test('scanAgentProcesses detects non-OpenCode harnesses', () => {
  const exec = (file, args) => {
    if (file === 'ps' && args.includes('-ax')) {
      return '  200   1 claude claude\n  201   1 node node claude-mem-mcp-server\n';
    }
    if (file === 'ps' && args.includes('eww')) return 'claude TERM_PROGRAM=iTerm.app ITERM_SESSION_ID=abc123\n';
    if (file === 'lsof') return 'p200\nn/tmp/other\n';
    return '';
  };
  const procs = scanAgentProcesses({ exec });
  assert.equal(procs.length, 1);
  assert.equal(procs[0].harness, 'claude');
  assert.equal(procs[0].terminal.type, 'iterm');
  assert.equal(procs[0].cwd, '/tmp/other');
});

test('discoverServiceUrl finds a listening opencode service', () => {
  assert.equal(discoverServiceUrl({ exec: mockExec(), env: {} }), 'http://127.0.0.1:49374');
  assert.equal(discoverServiceUrl({ exec: mockExec(), env: { NOKTA_OPENCODE_SERVICE_URL: 'http://x:1' } }), 'http://x:1');
});

test('OpenCodeServiceClient authenticates and sends prompt payload', async () => {
  const { fn, calls } = mockFetch({
    'POST /api/session/ses_test1/prompt': { ok: true, status: 200, data: { data: { ok: true } } },
  });
  const client = new OpenCodeServiceClient({
    baseUrl: 'http://127.0.0.1:1',
    password: 'secret',
    fetchImpl: fn,
  });
  assert.equal(client.ready, true);
  await client.prompt('ses_test1', 'hello', { delivery: 'steer', metadata: { nokta: true } });
  const req = calls[0];
  assert.equal(req.options.headers.Authorization, `Basic ${Buffer.from('opencode:secret').toString('base64')}`);
  assert.deepEqual(JSON.parse(req.options.body), {
    text: 'hello',
    delivery: 'steer',
    metadata: { nokta: true },
  });
  await assert.rejects(() => client.prompt('ses_test1', 'x', { delivery: 'bogus' }), /delivery/);
});

test('FleetControl correlates a live agent with its terminal and audits a prompt', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-fleet-'));
  const detail = { data: { data: { ...sessionFixture(), location: { directory: '/tmp/proj' } } } };
  const { fn } = mockFetch({
    'GET /api/session': { data: { data: [sessionFixture()] } },
    'GET /api/session/active': { data: { data: { ses_test1: { type: 'running' } } } },
    'GET /api/session/ses_test1': detail,
    'POST /api/session/ses_test1/prompt': { data: { data: { ok: true } } },
  });
  const control = new FleetControl({
    projectRoot: dir,
    dataDir: dir,
    baseUrl: 'http://127.0.0.1:1',
    password: 'pw',
    fetchImpl: fn,
    exec: mockExec(),
    now: () => NOW,
    config: { pollMs: 1000 },
  });
  const snap = await control.refresh();
  assert.equal(snap.agents.length, 1);
  const agent = snap.agents[0];
  assert.equal(agent.state, 'running');
  assert.equal(agent.pid, 100);
  assert.equal(agent.terminal.type, 'terminal-app');
  assert.equal(agent.terminal.id, 'ABC-123');
  assert.equal(agent.cwd, '/tmp/proj');

  const action = await control.prompt({ agentId: 'ses_test1', text: 'status?', reason: 'test' });
  assert.equal(action.type, 'prompt');
  assert.equal(action.ok, true);
  const persisted = JSON.parse(await fs.readFile(path.join(dir, 'fleet-control.json'), 'utf8'));
  assert.equal(persisted.actions.length, 1);
  assert.equal(persisted.actions[0].reason, 'test');
  await fs.rm(dir, { recursive: true, force: true });
});

test('FleetControl raises a stalled alert for an idle-but-running session', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nokta-fleet-'));
  const stale = sessionFixture({ time: { created: NOW - 900000, updated: NOW - 300000, busy: NOW - 300000 } });
  const { fn } = mockFetch({
    'GET /api/session': { data: { data: [stale] } },
    'GET /api/session/active': { data: { data: { ses_test1: { type: 'running' } } } },
    'GET /api/session/ses_test1': { data: { data: { ...stale, location: { directory: '/tmp/proj' } } } },
  });
  const alerts = [];
  const control = new FleetControl({
    projectRoot: dir,
    dataDir: dir,
    baseUrl: 'http://127.0.0.1:1',
    password: 'pw',
    fetchImpl: fn,
    exec: mockExec(),
    now: () => NOW,
    config: { stallMs: 120000, mode: 'observe' },
  });
  control.on('fleet:alert', (alert) => alerts.push(alert));
  await control.refresh();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'stalled');
  assert.equal(alerts[0].severity, 'warning');
  await fs.rm(dir, { recursive: true, force: true });
});
