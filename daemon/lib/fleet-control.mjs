import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { EventEmitter } from 'node:events';
import { atomicWrite } from './atomic-write.mjs';

// Fleet Control Plane
// -------------------
// Nokta's older `fleet.mjs` can only *list* processes and spawn fresh headless
// runs. This module adds the missing half: it discovers the live agents that
// are already attached to an OpenCode service, attributes them to the terminal
// or IDE that owns them, and exposes prompt / interrupt / supervision over the
// same session. Every external action is audited to .nokta/fleet-control.json.

const NOOP_LOG = { info() {}, warn() {}, error() {}, debug() {} };

const KNOWN_HARNESSES = ['opencode', 'claude', 'codex', 'cursor', 'gemini', 'aider'];

const TERMINAL_KEYS = [
  'TERM_SESSION_ID',
  'ITERM_SESSION_ID',
  'TMUX',
  'TMUX_PANE',
  'WEZTERM_PANE',
  'KITTY_WINDOW_ID',
  'ALACRITTY_WINDOW_ID',
  'VSCODE_IPC_HOOK_CLI',
  'WT_SESSION',
  'TERM_PROGRAM',
  'TERM',
];

const DEFAULT_CONFIG = {
  mode: 'observe', // observe | assist | intercept
  pollMs: 5000,
  stallMs: 120000,
  burnTokens: 4000,
  longRunMs: 600000,
  cooldownMs: 600000,
  autoActionSeverity: 'warning', // warning | critical
  includeSubagents: false,
};

function asNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function normalizeDir(dir) {
  if (!dir || typeof dir !== 'string') return '';
  return path.resolve(dir).toLowerCase();
}

export function parseProcessEnv(raw = '') {
  const env = {};
  for (const key of TERMINAL_KEYS) {
    const match = new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(raw);
    if (match) env[key] = match[1];
  }
  return env;
}

export function describeTerminal(env = {}) {
  if (env.TMUX || env.TMUX_PANE) {
    return { type: 'tmux', id: env.TMUX_PANE || env.TMUX, detail: env.TERMINAL_PROGRAM || '' };
  }
  if (env.ITERM_SESSION_ID) return { type: 'iterm', id: env.ITERM_SESSION_ID, detail: '' };
  if (env.TERM_SESSION_ID) return { type: 'terminal-app', id: env.TERM_SESSION_ID, detail: '' };
  if (env.WEZTERM_PANE) return { type: 'wezterm', id: env.WEZTERM_PANE, detail: '' };
  if (env.KITTY_WINDOW_ID) return { type: 'kitty', id: env.KITTY_WINDOW_ID, detail: '' };
  if (env.ALACRITTY_WINDOW_ID) return { type: 'alacritty', id: env.ALACRITTY_WINDOW_ID, detail: '' };
  if (env.VSCODE_IPC_HOOK_CLI || /vscode/i.test(env.TERM_PROGRAM || '')) {
    return { type: 'vscode', id: env.VSCODE_IPC_HOOK_CLI || 'vscode', detail: '' };
  }
  if (env.WT_SESSION) return { type: 'windows-terminal', id: env.WT_SESSION, detail: '' };
  return { type: env.TERM_PROGRAM || env.TERM || 'unknown', id: '', detail: '' };
}

/** Find the port of a locally running `opencode serve` process. */
export function discoverServiceUrl({ exec = execFileSync, env = process.env } = {}) {
  if (env.NOKTA_OPENCODE_SERVICE_URL) return env.NOKTA_OPENCODE_SERVICE_URL.replace(/\/$/, '');
  try {
    const out = exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 5000 });
    for (const line of out.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      const command = fields[0] || '';
      const addr = fields.find((f) => /^(127\.0\.0\.1|localhost|\[?::1\]?|\*):\d+$/.test(f));
      if (!addr || !/opencode/i.test(command)) continue;
      const port = addr.split(':').pop();
      return `http://127.0.0.1:${port}`;
    }
  } catch {
    /* lsof unavailable or no listeners */
  }
  return null;
}

export function servicePassword({ env = process.env, fsSync = { existsSync, readFileSync } } = {}) {
  if (env.OPENCODE_SERVICE_PASSWORD) return env.OPENCODE_SERVICE_PASSWORD;
  try {
    const file = path.join(homedir(), '.config', 'opencode', 'service.json');
    if (!fsSync.existsSync(file)) return null;
    const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    return parsed.password || null;
  } catch {
    return null;
  }
}

export class OpenCodeServiceClient extends EventEmitter {
  constructor({
    baseUrl,
    password,
    fetchImpl = fetch,
    timeoutMs = 8000,
    log = NOOP_LOG,
  } = {}) {
    super();
    this.baseUrl = baseUrl ? baseUrl.replace(/\/$/, '') : null;
    this.password = password;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.log = log;
  }

  get ready() {
    return Boolean(this.baseUrl && this.password);
  }

  get authHeaders() {
    const token = Buffer.from(`opencode:${this.password}`).toString('base64');
    return { Authorization: `Basic ${token}` };
  }

  configure(baseUrl, password) {
    this.baseUrl = baseUrl ? baseUrl.replace(/\/$/, '') : this.baseUrl;
    this.password = password || this.password;
  }

  async request(method, endpoint, body) {
    if (!this.ready) throw new Error('OpenCode service is not configured (no URL or password)');
    const url = `${this.baseUrl}${endpoint}`;
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        ...this.authHeaders,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const message = data?.message || data?.error || `HTTP ${res.status}`;
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async listSessions() {
    const res = await this.request('GET', '/api/session');
    return Array.isArray(res?.data) ? res.data : [];
  }

  async activeSessions() {
    const res = await this.request('GET', '/api/session/active');
    return res?.data || {};
  }

  async getSession(id) {
    const res = await this.request('GET', `/api/session/${encodeURIComponent(id)}`);
    return res?.data || null;
  }

  async prompt(id, text, { delivery = 'steer', metadata, id: messageId } = {}) {
    if (!['steer', 'queue'].includes(delivery)) {
      throw new Error('delivery must be "steer" or "queue"');
    }
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/prompt`, {
      ...(messageId ? { id: messageId } : {}),
      text,
      delivery,
      ...(metadata ? { metadata } : {}),
    });
  }

  async interrupt(id) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/interrupt`, {});
  }
}

/**
 * Read the process table and attribute each live agent harness to its terminal.
 * This is read-only: no signals are sent and no files are changed.
 */
export function scanAgentProcesses({ exec = execFileSync } = {}) {
  const out = [];
  try {
    const raw = exec('ps', ['-ax', '-o', 'pid=,ppid=,comm=,args='], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    for (const line of raw.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const [, pid, ppid, comm, args] = match;
      const base = path.basename(comm).toLowerCase();
      const firstArg = path.basename((args.trim().split(/\s+/)[0] || '')).toLowerCase();
      const harness =
        KNOWN_HARNESSES.find((name) => base === name) ||
        KNOWN_HARNESSES.find((name) => firstArg === name);
      if (!harness) continue;
      // Serving processes and one-shot headless runs are not interactive
      // sessions sitting in a terminal, so they are not part of the fleet.
      if (/\bserve\b/.test(args) || /\brun\s+--print\b/.test(args)) continue;
      let envRaw = '';
      try {
        envRaw = exec('ps', ['eww', '-p', pid, '-o', 'command='], {
          encoding: 'utf8',
          timeout: 3000,
          maxBuffer: 1024 * 1024,
        });
      } catch {
        /* environment may be unavailable for another user's process */
      }
      let cwd = null;
      try {
        const lsof = exec('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], {
          encoding: 'utf8',
          timeout: 3000,
        });
        const found = /^n(.+)$/m.exec(lsof);
        if (found) cwd = found[1].trim();
      } catch {
        /* process may have exited */
      }
      const env = parseProcessEnv(envRaw);
      out.push({
        pid: Number(pid),
        ppid: Number(ppid),
        harness,
        command: args.trim(),
        cwd,
        env,
        terminal: describeTerminal(env),
      });
    }
  } catch {
    /* ps missing — process attribution degrades to "unknown terminal" */
  }
  return out;
}

const SEVERITY_RANK = { info: 0, warning: 1, critical: 2 };

export class FleetControl extends EventEmitter {
  constructor({
    projectRoot = process.cwd(),
    dataDir,
    log = NOOP_LOG,
    fetchImpl,
    exec,
    baseUrl,
    password,
    now = () => Date.now(),
    config = {},
  } = {}) {
    super();
    this.projectRoot = projectRoot;
    this.dataDir = dataDir || path.join(projectRoot, '.nokta');
    this.log = log;
    this.now = now;
    this.exec = exec;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.client = new OpenCodeServiceClient({
      baseUrl: baseUrl || discoverServiceUrl({ exec }),
      password: password === undefined ? servicePassword() : password,
      fetchImpl,
      log,
    });
    this.agents = [];
    this.alerts = [];
    this.actions = [];
    this.lastPoll = null;
    this.error = null;
    this._previous = new Map();
    this._lastAction = new Map();
    this._timer = null;
    this._polling = false;
  }

  statePath() {
    return path.join(this.dataDir, 'fleet-control.json');
  }

  async loadState() {
    try {
      const data = JSON.parse(await fs.readFile(this.statePath(), 'utf8'));
      this.alerts = Array.isArray(data.alerts) ? data.alerts.slice(-200) : [];
      this.actions = Array.isArray(data.actions) ? data.actions.slice(-200) : [];
      if (data.config && typeof data.config === 'object') {
        this.config = { ...this.config, ...data.config };
      }
    } catch {
      /* first run or corrupt state: start clean */
    }
  }

  async persist() {
    await atomicWrite(this.statePath(), {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      config: this.config,
      lastPoll: this.lastPoll,
      error: this.error,
      agents: this.agents.map((a) => ({
        id: a.id,
        title: a.title,
        cwd: a.cwd,
        state: a.state,
        terminal: a.terminal,
        pid: a.pid,
        model: a.model,
        tokens: a.tokens,
        cost: a.cost,
      })),
      alerts: this.alerts.slice(-200),
      actions: this.actions.slice(-200),
    });
  }

  setConfig(patch = {}) {
    const allowed = Object.keys(DEFAULT_CONFIG);
    for (const [key, value] of Object.entries(patch)) {
      if (allowed.includes(key)) this.config[key] = value;
    }
    return { ...this.config };
  }

  getConfig() {
    return { ...this.config };
  }

  async refresh() {
    if (this._polling) return this.snapshot();
    this._polling = true;
    try {
      if (!this.client.ready) {
        const foundUrl = discoverServiceUrl({ exec: this.exec });
        const foundPassword = servicePassword();
        if (foundUrl || foundPassword) this.client.configure(foundUrl, foundPassword);
      }
      if (!this.client.ready) {
        this.error = 'OpenCode service not discovered';
        this.agents = [];
        return this.snapshot();
      }
      const [sessions, active, processes] = await Promise.all([
        this.client.listSessions(),
        this.client.activeSessions(),
        Promise.resolve(scanAgentProcesses({ exec: this.exec })),
      ]);
      const byDir = new Map();
      for (const proc of processes) {
        if (!proc.cwd) continue;
        const key = normalizeDir(proc.cwd);
        if (!byDir.has(key)) byDir.set(key, []);
        byDir.get(key).push(proc);
      }

      const detailCache = new Map();
      const matchedPids = new Set();
      const agents = [];
      for (const session of sessions) {
        if (session.parentID && !this.config.includeSubagents) continue;
        const state = active[session.id] ? 'running' : 'idle';
        let detail = session;
        if (state === 'running' || !session.location?.directory) {
          try {
            if (!detailCache.has(session.id)) {
              detailCache.set(session.id, await this.client.getSession(session.id));
            }
            detail = detailCache.get(session.id) || session;
          } catch {
            /* list payload is still usable when a detail call fails */
          }
        }
        const cwd = detail.location?.directory || session.location?.directory || null;
        const key = normalizeDir(cwd);
        const matches = key ? byDir.get(key) || [] : [];
        const proc = matches[0] || null;
        if (proc) matchedPids.add(proc.pid);
        const tokens = {
          input: detail.tokens?.input || 0,
          output: detail.tokens?.output || 0,
          reasoning: detail.tokens?.reasoning || 0,
          cacheRead: detail.tokens?.cache?.read || 0,
        };
        agents.push({
          id: session.id,
          title: session.title || detail.title || '(untitled session)',
          cwd,
          project: cwd ? path.basename(cwd) : null,
          agent: session.agent || detail.agent || 'build',
          model: session.model || detail.model || null,
          state,
          outcome: session.outcome || detail.outcome || null,
          tokens,
          cost: session.cost || detail.cost || 0,
          time: detail.time || session.time || {},
          terminal: proc?.terminal || { type: 'service', id: '', detail: '' },
          pid: proc?.pid || null,
          parentId: session.parentID || null,
          controllable: true,
        });
      }
      // Harnesses without an OpenCode service session (Claude Code, Codex,
      // Gemini, Cursor, Aider) are still visible as process-only agents. They
      // carry terminal attribution but are not promptable through this bridge.
      for (const proc of processes) {
        if (matchedPids.has(proc.pid)) continue;
        agents.push({
          id: `pid:${proc.pid}`,
          title: `${proc.harness} — ${proc.command.slice(0, 60)}`,
          cwd: proc.cwd,
          project: proc.cwd ? path.basename(proc.cwd) : null,
          agent: proc.harness,
          model: null,
          state: 'external',
          outcome: null,
          tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 },
          cost: 0,
          time: {},
          terminal: proc.terminal,
          pid: proc.pid,
          parentId: null,
          controllable: false,
          source: 'process',
        });
      }
      agents.sort((a, b) => {
        const rank = (s) => (s === 'running' ? 0 : s === 'idle' ? 1 : 2);
        if (rank(a.state) !== rank(b.state)) return rank(a.state) - rank(b.state);
        return (b.time?.updated || 0) - (a.time?.updated || 0);
      });
      this.agents = agents;
      this.lastPoll = new Date(this.now()).toISOString();
      this.error = null;
      const alerts = this._analyze(agents);
      if (this.config.mode !== 'observe') {
        for (const alert of alerts) {
          await this._maybeAutoAct(alert);
        }
      }
      await this.persist();
      return this.snapshot();
    } catch (err) {
      this.error = err.message;
      this.log.warn('Fleet control refresh failed', { error: err.message });
      return this.snapshot();
    } finally {
      this._polling = false;
    }
  }

  _analyze(agents) {
    const now = this.now();
    const fresh = [];
    for (const agent of agents) {
      const key = agent.id;
      const previous = this._previous.get(key);
      const lastActivity = agent.time?.busy || agent.time?.updated || 0;
      const idleFor = lastActivity ? now - lastActivity : 0;
      const tokenTotal = agent.tokens.input + agent.tokens.output + agent.tokens.reasoning;
      const tokenDelta = previous ? tokenTotal - previous.tokenTotal : 0;
      const runningFor = agent.time?.busy ? now - agent.time.busy : 0;
      const kinds = [];

      if (agent.outcome === 'failed' || /error/i.test(agent.outcome || '')) {
        kinds.push({ kind: 'failed', severity: 'critical', detail: `outcome=${agent.outcome}` });
      }
      if (agent.state === 'running' && idleFor > this.config.stallMs) {
        kinds.push({
          kind: 'stalled',
          severity: 'warning',
          detail: `no activity for ${Math.round(idleFor / 1000)}s`,
        });
      }
      if (previous && tokenDelta > this.config.burnTokens && runningFor < 180000) {
        kinds.push({
          kind: 'token-burst',
          severity: 'warning',
          detail: `+${tokenDelta} tokens since last poll`,
        });
      }
      if (agent.state === 'running' && runningFor > this.config.longRunMs) {
        kinds.push({
          kind: 'long-running',
          severity: 'info',
          detail: `busy for ${Math.round(runningFor / 60000)}m`,
        });
      }

      for (const item of kinds) {
        const alert = {
          id: `${agent.id}:${item.kind}:${Math.floor(now / this.config.cooldownMs)}`,
          agentId: agent.id,
          title: agent.title,
          cwd: agent.cwd,
          terminal: agent.terminal,
          kind: item.kind,
          severity: item.severity,
          detail: item.detail,
          at: new Date(now).toISOString(),
        };
        fresh.push(alert);
      }
      this._previous.set(key, { tokenTotal, state: agent.state, at: now });
    }
    for (const id of this._previous.keys()) {
      if (!agents.some((a) => a.id === id)) this._previous.delete(id);
    }
    const known = new Set(this.alerts.map((a) => a.id));
    const newAlerts = fresh.filter((a) => !known.has(a.id));
    if (newAlerts.length > 0) {
      this.alerts.push(...newAlerts);
      this.alerts = this.alerts.slice(-200);
      for (const alert of newAlerts) {
        this.emit('fleet:alert', alert);
        this.emit('fleet:event', { type: 'alert', alert });
      }
    }
    return newAlerts;
  }

  async _maybeAutoAct(alert) {
    const rank = SEVERITY_RANK[alert.severity] || 0;
    const threshold = SEVERITY_RANK[this.config.autoActionSeverity] ?? 1;
    if (rank < threshold) return;
    const cooldownKey = `${alert.agentId}:${alert.kind}`;
    const last = this._lastAction.get(cooldownKey) || 0;
    if (this.now() - last < this.config.cooldownMs) return;
    this._lastAction.set(cooldownKey, this.now());

    const guidance = [
      'Nokta supervisor check-in:',
      `- Signal: ${alert.kind} (${alert.detail}).`,
      'State briefly: (1) what you are doing now, (2) the evidence you have, (3) the next concrete step.',
      'If you are stuck, stop guessing and report the blocker instead of retrying the same action.',
    ].join('\n');
    try {
      if (this.config.mode === 'intercept' && alert.severity === 'critical') {
        await this.interrupt({ agentId: alert.agentId, reason: 'supervisor' });
      }
      await this.prompt({
        agentId: alert.agentId,
        text: guidance,
        delivery: 'steer',
        reason: `supervisor:${alert.kind}`,
      });
    } catch (err) {
      this.log.warn('Supervisor auto-action failed', { error: err.message, agentId: alert.agentId });
    }
  }

  async prompt({ agentId, text, delivery = 'steer', reason = 'manual', metadata } = {}) {
    if (!agentId || typeof text !== 'string' || text.trim() === '') {
      throw new Error('agentId and non-empty text are required');
    }
    if (text.length > 20000) throw new Error('prompt text exceeds 20000 characters');
    const agent = this.agents.find((a) => a.id === agentId) || (await this.client.getSession(agentId));
    await this.client.prompt(agentId, text, {
      delivery,
      metadata: { ...(metadata || {}), nokta: true, reason },
    });
    const action = {
      type: 'prompt',
      agentId,
      title: agent?.title || null,
      cwd: agent?.cwd || null,
      delivery,
      reason,
      preview: text.slice(0, 300),
      at: new Date(this.now()).toISOString(),
      ok: true,
    };
    this.actions.push(action);
    this.actions = this.actions.slice(-200);
    this.emit('fleet:event', { type: 'prompt', action });
    await this.persist();
    return action;
  }

  async interrupt({ agentId, reason = 'manual' } = {}) {
    if (!agentId) throw new Error('agentId is required');
    const agent = this.agents.find((a) => a.id === agentId);
    const result = await this.client.interrupt(agentId);
    const action = {
      type: 'interrupt',
      agentId,
      title: agent?.title || null,
      cwd: agent?.cwd || null,
      reason,
      at: new Date(this.now()).toISOString(),
      ok: true,
      result: result?.data ?? null,
    };
    this.actions.push(action);
    this.actions = this.actions.slice(-200);
    this.emit('fleet:event', { type: 'interrupt', action });
    await this.persist();
    return action;
  }

  snapshot() {
    return {
      ok: Boolean(this.client.ready) && !this.error,
      error: this.error,
      serviceUrl: this.client.baseUrl,
      lastPoll: this.lastPoll,
      config: this.getConfig(),
      agents: this.agents.map((a) => ({ ...a })),
      alerts: this.alerts.slice(-50),
      actions: this.actions.slice(-50),
    };
  }

  async start() {
    await this.loadState();
    const interval = asNumber(this.config.pollMs, DEFAULT_CONFIG.pollMs);
    this._timer = setInterval(() => {
      this.refresh().catch((err) => this.log.warn('Fleet poll failed', { error: err.message }));
    }, interval);
    this._timer.unref?.();
    await this.refresh();
    return this;
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
}
