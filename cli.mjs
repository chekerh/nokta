#!/usr/bin/env node
import { isSupportedNodeVersion, MIN_NODE_VERSION } from './daemon/lib/node-version.mjs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SprintEngine } from './daemon/lib/sprint-engine.mjs';
import { logger } from './daemon/lib/logger.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function _runCmd(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      stdio: 'inherit',
      cwd: opts.cwd || process.cwd(),
      shell: process.platform === 'win32',
    });
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}`));
    });
    proc.on('error', reject);
  });
}

function getGitBranch() {
  return new Promise((resolve, reject) => {
    import('node:child_process')
      .then(({ execSync }) => {
        try {
          const branch = execSync('git branch --show-current', { encoding: 'utf8' }).trim();
          resolve(branch);
        } catch {
          resolve('main');
        }
      })
      .catch(reject);
  });
}

// execSync defaults to a 1 MiB buffer, which any real PR-sized diff exceeds.
// Exceeding it raises ENOBUFS, which the old bare `catch` turned into a
// misleading "No diff found" rather than an error.
const MAX_DIFF_BUFFER = 128 * 1024 * 1024;

// Returns { diff } on success, or { diff: '', error } when git itself failed.
// An empty diff and a failed diff are different outcomes and must not be
// conflated.
function getDiff(branch) {
  return new Promise((resolve) => {
    import('node:child_process')
      .then(({ execSync }) => {
        try {
          const base = branch === 'main' ? 'HEAD~1' : 'main';
          const diff = execSync(`git diff ${base}...HEAD`, {
            encoding: 'utf8',
            maxBuffer: MAX_DIFF_BUFFER,
          });
          resolve({ diff });
        } catch (error) {
          resolve({ diff: '', error });
        }
      })
      .catch((error) => resolve({ diff: '', error }));
  });
}

async function cmdReviewPr(args) {
  const branch = args[0] || (await getGitBranch());
  const projectRoot = process.cwd();
  const log = logger.child ? logger.child({ module: 'cli' }) : logger;

  log.info(`Reviewing branch: ${branch}`);
  const { diff, error } = await getDiff(branch);

  if (error) {
    log.error('Could not compute the diff', {
      branch,
      cause: error.code || error.message,
    });
    process.exitCode = 1;
    return;
  }

  if (!diff) {
    console.log('No diff found. Make sure you have commits to review.');
    return;
  }

  const engine = new SprintEngine(projectRoot, { log });
  const result = await engine.reviewPR(branch, diff);

  console.log(`\n=== PR Review: ${branch} ===\n`);
  console.log(`Branch: ${result.summary.branch}`);
  console.log(`Total additions: ${result.summary.totalAdditions}`);
  console.log(`Issues found: ${result.summary.issuesFound}`);
  console.log(`  Errors: ${result.summary.errors}`);
  console.log(`  Warnings: ${result.summary.warnings}`);
  console.log(`Overall: ${result.summary.overall}`);
  console.log(`Linked tasks: ${result.summary.linkedTasks.join(', ') || 'none'}`);
  console.log(`Auto-close tasks: ${result.summary.autoCloseTasks.join(', ') || 'none'}`);

  if (result.comments.length > 0) {
    console.log('\n--- Issues ---\n');
    for (const c of result.comments) {
      console.log(`[${c.severity.toUpperCase()}] ${c.file}:${c.line || '?'}`);
      console.log(`  Rule: ${c.rule}`);
      console.log(`  Message: ${c.message}`);
      if (c.suggestion) console.log(`  Suggestion: ${c.suggestion}`);
      console.log('');
    }
  }

  if (result.summary.overall === 'changes-requested') {
    console.log('\n⚠️  Changes requested before merging.\n');
    process.exit(1);
  } else if (result.summary.overall === 'approved') {
    console.log('\n✅ PR looks good to merge.\n');
  } else {
    console.log('\n💬 Comments added — review before merging.\n');
  }
}

async function cmdReviewBranch(args) {
  const branch = args[0] || (await getGitBranch());
  const projectRoot = process.cwd();
  const log = logger.child ? logger.child({ module: 'cli' }) : logger;

  log.info(`Reviewing branch: ${branch}`);
  const { diff, error } = await getDiff(branch);

  if (error) {
    log.error('Could not compute the diff', {
      branch,
      cause: error.code || error.message,
    });
    process.exitCode = 1;
    return;
  }

  if (!diff) {
    console.log('No diff found. Make sure you have commits to review.');
    return;
  }

  const files = diff
    .split('\n')
    .filter((l) => l.startsWith('+++ b/'))
    .map((l) => l.slice(6));

  console.log(`\nBranch: ${branch}`);
  console.log(`Changed files: ${files.length}`);
  console.log('Files:');
  for (const f of files) {
    console.log(`  - ${f}`);
  }

  const engine = new SprintEngine(projectRoot, { log });
  const result = await engine.reviewPR(branch, diff);

  console.log(
    `\nIssues: ${result.summary.issuesFound} (${result.summary.errors} errors, ${result.summary.warnings} warnings)`,
  );
  console.log(`Overall: ${result.summary.overall}`);
}

async function cmdCompile(args) {
  const target = args[0] || process.cwd();
  console.log(`Compiling context for: ${target}`);
  const { compileContext } = await import('./compiler/lib/compile.mjs');
  try {
    const result = compileContext({ target, adapter: 'codex', task: 'general software engineering task' });
    if (args.includes('--out')) {
      const outIdx = args.indexOf('--out');
      const outPath = args[outIdx + 1];
      if (outPath) {
        const fs = await import('node:fs');
        fs.writeFileSync(outPath, result.markdown);
        console.log(`Wrote compiled context to ${outPath}`);
      }
    } else {
      console.log(result.markdown);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

async function cmdGates(args) {
  const target = args[0] || process.cwd();
  console.log(`Evaluating trail gates for: ${target}`);
  const { evaluateTrailGates } = await import('./compiler/lib/gates.mjs');
  const results = evaluateTrailGates(target);
  const { evaluateUiGates } = await import('./compiler/lib/ui-gates.mjs');
  results.push(...evaluateUiGates(target));
  for (const r of results) {
    const status = r.status.toUpperCase();
    const remediation = r.remediation ? ` → ${r.remediation}` : '';
    console.log(`[${status}] ${r.gate}: ${r.message}${remediation}`);
  }
  const failures = results.filter((r) => r.status === 'fail');
  if (failures.length > 0) {
    console.log(`\n${failures.length} gate(s) failed.`);
    process.exit(1);
  } else {
    console.log('\nAll gates passed.');
  }
}

async function cmdFleet(args) {
  const sub = args[0];
  const projectRoot = process.cwd();
  const { FleetTransport, scanRunningAgents } = await import('./daemon/lib/fleet.mjs');
  const fleet = new FleetTransport(projectRoot, { log: undefined });

  if (sub === 'discover') {
    const { discoverAgents } = await import('./daemon/lib/fleet.mjs');
    const agents = discoverAgents();
    if (agents.length === 0) { console.log('No live agent sessions detected.'); return; }
    const register = args.includes('--register');
    const seen = new Set();
    for (const a of agents) {
      console.log(`• ${a.command.includes('freebuff') ? 'freebuff' : 'opencode'} pid=${a.pid} root=${a.projectRoot}${a.branch ? ` branch=${a.branch}` : ''}`);
      if (a.goal) console.log(`    goal: ${a.goal}`);
      if (register) {
        const provider = a.command.includes('freebuff') ? 'freebuff' : 'opencode';
        const key = `${provider}:${a.projectRoot}`;
        if (seen.has(key)) continue;
        seen.add(key);
        await fleet.register({ project: a.projectRoot, provider, pid: a.pid, cwd: a.projectRoot });
      }
    }
    if (register && seen.size > 0) console.log(`Registered ${seen.size} session(s) into the fleet.`);
    return;
  }

  if (sub === 'list' || sub === undefined) {
    const sessions = await fleet.list();
    if (sessions.length === 0) console.log('No fleet sessions registered.');
    for (const s of sessions) console.log(`  • ${s.provider.padEnd(9)} ${s.project}\t(from ${s.cwd})${s.port ? ` [port ${s.port}]` : ''}${s.lastError ? ` [ERR ${s.lastError}]` : ''}`);
    const running = scanRunningAgents().filter((r) => /opencode|freebuff/.test(r.command));
    if (running.length > 0) {
      console.log('\nLive harness processes (not yet in fleet):');
      for (const r of running) console.log(`  pid ${String(r.pid).padEnd(7)} cmd: ${r.command.slice(0, 80)}`);
    }
    return;
  }

  if (sub === 'add') {
    const [, project, provider = 'opencode', ...rest] = args;
    if (!project) {
      console.error('Usage: nokta fleet add <projectDir> [opencode|freebuff] [--port N] [--pid N]');
      process.exit(1);
    }
    let port;
    let pid;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--port' && rest[i + 1]) port = Number(rest[++i]);
      if (rest[i] === '--pid' && rest[i + 1]) pid = Number(rest[++i]);
    }
    const entry = await fleet.register({ project, provider, port, pid });
    console.log(`Registered ${entry.provider} on ${entry.project}${entry.port ? ` (port ${entry.port})` : ''}`);
    return;
  }

  if (sub === 'remove') {
    const [, project, provider] = args;
    if (!project) {
      console.error('Usage: nokta fleet remove <projectDir> [provider]');
      process.exit(1);
    }
    const removed = await fleet.forget(project, provider);
    console.log(`Removed ${removed} session(s)`);
    return;
  }

  if (sub === 'run') {
    const [, project] = args;
    const rest = args.slice(2);
    let provider = 'opencode';
    const promptParts = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--provider' && rest[i + 1]) provider = rest[++i];
      else promptParts.push(rest[i]);
    }
    const prompt = promptParts.join(' ');
    if (!project || !prompt) {
      console.error('Usage: nokta fleet run <projectDir> "<prompt>" [--provider opencode|freebuff]');
      process.exit(1);
    }
    try {
      const res = await fleet.run(project, prompt, { provider });
      console.log(`[${res.provider}] exit ${res.exitCode} in ${res.cwd}`);
      if (res.stdout) console.log(res.stdout.slice(0, 4000));
      if (res.stderr) console.error(res.stderr.slice(0, 2000));
      if (res.exitCode !== 0) process.exit(res.exitCode ?? 1);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    return;
  }

  if (sub === 'plan') {
    const [, project] = args;
    const rest = args.slice(2);
    let provider = 'opencode';
    const parts = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--provider' && rest[i + 1]) provider = rest[++i];
      else parts.push(rest[i]);
    }
    const task = parts.join(' ');
    if (!project || !task) {
      console.error('Usage: nokta fleet plan <projectDir> "<task>" [--provider opencode|freebuff]');
      process.exit(1);
    }
    const plan = await fleet.plan(project, task, { provider });
    const enqueued = await fleet.enqueue(plan);
    console.log(`Planned ${enqueued.id} for ${enqueued.provider} @ ${enqueued.cwd}`);
    console.log(enqueued.prompt);
    console.log(`\nRun it with: nokta fleet queue send ${enqueued.id}`);
    return;
  }

  if (sub === 'queue') {
    const sub2 = args[1];
    if (!sub2 || sub2 === 'list') {
      const items = await fleet.queueList();
      if (items.length === 0) { console.log('Queue empty.'); return; }
      for (const it of items) {
        console.log(`• ${it.id}  [${it.status}]  ${it.provider}  ${it.cwd || it.project}`);
      }
      return;
    }
    if (sub2 === 'send') {
      const id = args[2];
      if (!id) { console.error('Usage: nokta fleet queue send <id>'); process.exit(1); }
      try {
        const res = await fleet.sendQueued(id);
        console.log(`[${res.provider}] exit ${res.exitCode} in ${res.cwd}`);
        if (res.stdout) console.log(res.stdout.slice(0, 4000));
        if (res.stderr) console.error(res.stderr.slice(0, 2000));
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
      return;
    }
    console.error('Usage: nokta fleet queue <list|send <id>>');
    process.exit(1);
  }

  // --- Live control plane: prompt/interrupt the agents already running in a
  // terminal or IDE, and continuously report what they are doing. ---
  if (['watch', 'agents', 'prompt', 'send', 'interrupt', 'status', 'supervise'].includes(sub)) {
    const { FleetControl } = await import('./daemon/lib/fleet-control.mjs');
    const control = new FleetControl({ projectRoot });
    await control.refresh({ supervise: false });
    const snap = control.snapshot();

    if (sub === 'status' || sub === 'supervise') {
      console.log(`OpenCode service: ${snap.serviceUrl || 'not discovered'}`);
      console.log(`Supervisor: ${snap.config.mode} (poll ${snap.config.pollMs}ms)`);
      console.log(`Agents: ${snap.agents.length} (${snap.agents.filter((a) => a.state === 'running').length} running)`);
      console.log(`Last poll: ${snap.lastPoll || 'never'}${snap.error ? ` [${snap.error}]` : ''}`);
      for (const alert of snap.alerts.slice(-5)) {
        console.log(`  ! [${alert.severity}] ${alert.kind}: ${alert.title} — ${alert.detail}`);
      }
      return;
    }

    if (sub === 'watch' || sub === 'agents') {
      const once = args.includes('--once');
      const print = (state) => {
        console.log(`\nLive agents (${state.agents.length}) — ${state.lastPoll || 'no poll'}`);
        for (const a of state.agents) {
          const term = a.terminal?.type === 'service' ? '' : ` [${a.terminal?.type}:${String(a.terminal?.id).slice(0, 8)}]`;
          const pid = a.pid ? ` pid=${a.pid}` : '';
          console.log(
            `  ${a.state === 'running' ? '●' : '○'} ${a.id.slice(0, 20)}  ${a.title.slice(0, 44).padEnd(44)}  ${a.state.padEnd(7)}${term}${pid}`,
          );
          console.log(`      ${a.cwd || '(no directory)'}  model=${a.model?.id || a.model || '?'}`);
        }
        for (const alert of state.alerts.slice(-5)) {
          console.log(`  ! [${alert.severity}] ${alert.kind}: ${alert.title} — ${alert.detail}`);
        }
      };
      print(snap);
      if (once) return;
      const interval = Number(args[args.indexOf('--interval') + 1]) || 5000;
      control.setConfig({ pollMs: interval });
      control.on('fleet:event', (event) => {
        if (event.type === 'alert') {
          console.log(`[${event.alert.severity}] ${event.alert.kind}: ${event.alert.title} — ${event.alert.detail}`);
        }
      });
      await control.start({ unref: false });
      process.once('SIGINT', () => {
        control.stop();
        process.exit(0);
      });
      console.log(`\nWatching ${control.client.baseUrl} every ${interval}ms. Ctrl-C to stop.`);
      return;
    }

    const resolveAgent = (needle) => {
      if (!needle) return null;
      const exact = control.agents.find((a) => a.id === needle);
      if (exact) return exact;
      const partial = control.agents.filter(
        (a) => a.id.startsWith(needle) || a.title.toLowerCase().includes(needle.toLowerCase()),
      );
      if (partial.length === 1) return partial[0];
      if (partial.length > 1) {
        throw new Error(`Ambiguous agent "${needle}" — matches ${partial.map((a) => a.id.slice(0, 16)).join(', ')}`);
      }
      return null;
    };

    if (sub === 'prompt' || sub === 'send') {
      const [, target, ...rest] = args;
      const flags = {};
      const words = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--delivery' && rest[i + 1]) flags.delivery = rest[++i];
        else words.push(rest[i]);
      }
      const text = words.join(' ').trim();
      if (!target || !text) {
        console.error('Usage: nokta fleet prompt <sessionId|title> "<text>" [--delivery steer|queue]');
        process.exit(1);
      }
      try {
        const agent = resolveAgent(target);
        if (!agent) throw new Error(`No live agent matches "${target}"`);
        const action = await control.prompt({ agentId: agent.id, text, delivery: flags.delivery || 'steer' });
        console.log(`Prompted ${agent.title} (${agent.id.slice(0, 20)}) at ${action.at}`);
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
      return;
    }

    if (sub === 'interrupt') {
      const target = args[1];
      if (!target) {
        console.error('Usage: nokta fleet interrupt <sessionId|title>');
        process.exit(1);
      }
      try {
        const agent = resolveAgent(target);
        if (!agent) throw new Error(`No live agent matches "${target}"`);
        const action = await control.interrupt({ agentId: agent.id });
        console.log(`Interrupted ${agent.title} (${agent.id.slice(0, 20)}) at ${action.at}`);
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
      return;
    }
  }

  console.error('Usage: nokta fleet <list|add|remove|run|plan|queue|discover|agents|watch|prompt|interrupt|status> ...');
  process.exit(1);
}

async function cmdDetect(args) {
  const target = args[0] || process.cwd();
  console.log(`Detecting project stack at: ${target}`);
  const { detectProject } = await import('./compiler/lib/detect.mjs');
  const result = detectProject(target);
  console.log(`\nStacks: ${result.stacks.join(', ') || 'none detected'}`);
  console.log(`Package managers: ${result.packageManagers.join(', ') || 'none detected'}`);
  console.log(`Files analyzed: ${result.files.length}`);
}

async function cmdSearch(args) {
  const query = args[0];
  if (!query) {
    console.error('Usage: nokta search <query>');
    process.exit(1);
  }
  const { semanticSearch } = await import('./daemon/lib/semantic.mjs');
  const target = process.cwd();
  const result = await semanticSearch(query, target, { maxResults: 15 });

  console.log(`\n🔍 Semantic search: "${query}"`);
  console.log(`Indexed ${result.indexedFiles} files, vocab: ${result.vocabSize} terms\n`);

  if (result.total === 0) {
    console.log('No matches found.');
    return;
  }

  for (const r of result.results) {
    console.log(`  ${r.file} (score: ${r.score})`);
    if (r.snippet) {
      const lines = r.snippet.split('\n');
      for (const line of lines.slice(0, 3)) {
        console.log(`    ${line}`);
      }
    }
    console.log('');
  }
}

async function cmdDaemon(args) {
  const sub = args[0];
  const projectRoot = process.cwd();
  const port = process.env.NOKTA_PORT || '4217';

  if (sub === 'stop') {
    const pidFile = path.join(projectRoot, '.nokta', 'daemon.pid');
    try {
      const fs = await import('node:fs');
      const pid = parseInt(fs.default.readFileSync(pidFile, 'utf8').trim(), 10);
      process.kill(pid, 'SIGTERM');
      console.log(`Daemon (PID ${pid}) stopped.`);
    } catch (err) {
      console.error(`Could not stop daemon: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  if (sub === 'status') {
    try {
      const resp = await fetch(`http://localhost:${port}/health`);
      const health = await resp.json();
      console.log(`Daemon: ${health.status}`);
      console.log(`Version: ${health.version}`);
      console.log(`Providers: ${health.providers?.length || 0}`);
      for (const p of health.providers || []) {
        const icon = p.healthy ? '✅' : p.enabled ? '⚠️' : '⚫';
        console.log(`  ${icon} ${p.name}`);
      }
    } catch {
      console.log('Daemon: not running');
      process.exit(1);
    }
    return;
  }

  if (sub === 'start' || !sub) {
    console.log(`Starting Nokta daemon on port ${port}...`);
    const proc = spawn('node', [path.join(__dirname, 'daemon', 'index.mjs'), 'daemon'], {
      stdio: 'inherit',
      cwd: projectRoot,
      env: { ...process.env, NOKTA_PORT: port },
    });
    const fs = await import('node:fs');
    fs.default.writeFileSync(path.join(projectRoot, '.nokta', 'daemon.pid'), String(proc.pid));
    proc.on('exit', () => {
      try {
        fs.default.unlinkSync(path.join(projectRoot, '.nokta', 'daemon.pid'));
      } catch {}
    });
    return;
  }

  console.error(`Unknown daemon subcommand: ${sub}`);
  console.log('Usage: nokta daemon [start|stop|status]');
  process.exit(1);
}

async function cmdTrail(args) {
  const sub = args[0];
  const target = args[1] || process.cwd();

  if (sub === 'init') {
    const { initProject } = await import('./compiler/nokta-init.mjs');
    initProject(target);
    console.log('Trail initialized.');
    return;
  }

  if (sub === 'status') {
    const trailPath = path.join(target, '.ai', 'trail');
    const fs = await import('node:fs');
    if (!fs.default.existsSync(trailPath)) {
      console.log('No trail found.');
      return;
    }
    const files = fs.default.readdirSync(trailPath);
    console.log(`Trail: ${files.length} files`);
    for (const f of files) {
      console.log(`  - ${f}`);
    }
    return;
  }

  if (sub === 'validate') {
    const { evaluateTrailGates } = await import('./compiler/lib/gates.mjs');
    const results = evaluateTrailGates(target);
    const failures = results.filter((r) => r.status === 'fail');
    for (const r of results) {
      const status = r.status.toUpperCase();
      console.log(`[${status}] ${r.gate}: ${r.message}`);
    }
    if (failures.length > 0) {
      console.log(`\n${failures.length} gate(s) failed.`);
      process.exit(1);
    }
    console.log('\nAll gates passed.');
    return;
  }

  console.error(`Unknown trail subcommand: ${sub}`);
  console.log('Usage: nokta trail [init|status|validate] [target]');
  process.exit(1);
}

async function cmdDecisions(args) {
  const sub = args[0];
  const projectRoot = process.cwd();
  const { DecisionEngine } = await import('./daemon/lib/decision-engine.mjs');
  const engine = new DecisionEngine(projectRoot);

  if (sub === 'list' || sub === 'ls') {
    const filters = {};
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--type' && args[i + 1]) filters.type = args[i + 1];
      if (args[i] === '--status' && args[i + 1]) filters.status = args[i + 1];
    }
    const decisions = await engine.listDecisions(filters);
    if (decisions.length === 0) {
      console.log('No decisions recorded.');
      return;
    }
    for (const d of decisions) {
      const icon = d.status === 'accepted' ? '✅' : d.status === 'proposed' ? '💡' : '❌';
      console.log(`${icon} ${d.id}: ${d.title} [${d.type}] ${d.status}`);
    }
    return;
  }

  if (sub === 'show') {
    const id = args[1];
    if (!id) {
      console.error('Usage: nokta decisions show <id>');
      process.exit(1);
    }
    try {
      const decision = await engine.getDecision(id);
      console.log(`Decision: ${decision.title}`);
      console.log(`ID: ${decision.id}`);
      console.log(`Status: ${decision.status}`);
      console.log(`Type: ${decision.type}`);
      console.log(`Created: ${decision.createdAt}`);
      if (decision.context) console.log(`Context: ${decision.context}`);
      if (decision.decision) console.log(`Decision: ${decision.decision}`);
      if (decision.consequences) console.log(`Consequences: ${decision.consequences}`);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    return;
  }

  if (sub === 'create') {
    const title = args[1];
    const type = args[2] || 'architectural';
    if (!title) {
      console.error('Usage: nokta decisions create <title> [type]');
      process.exit(1);
    }
    const decision = await engine.createDecision({
      title,
      type,
      status: 'proposed',
      context: 'Created via CLI',
      decision: '',
      consequences: '',
    });
    console.log(`Created decision: ${decision.id}`);
    console.log(`View with: nokta decisions show ${decision.id}`);
    return;
  }

  console.error(`Unknown decisions subcommand: ${sub}`);
  console.log('Usage: nokta decisions [list|show|create]');
  process.exit(1);
}

async function cmdKanban() {
  const port = process.env.NOKTA_PORT || '4217';
  const { execFileSync } = await import('node:child_process');
  if (!/^\d+$/.test(String(port))) throw new Error('NOKTA_PORT must be numeric');
  const url = `http://localhost:${port}/`;
  console.log(`Opening Nokta Kanban board in browser: ${url}`);
  execFileSync('open', [url], { stdio: 'ignore' });
}

async function cmdChat(args) {
  const projectRoot = process.cwd();
  const { ProviderManager } = await import('./daemon/lib/provider-manager.mjs');
  const { ChatHandler } = await import('./daemon/lib/chat-handler.mjs');
  const log = logger.child ? logger.child({ module: 'cli' }) : logger;

  const providerManager = new ProviderManager({ log });
  await providerManager.initDefaults();
  const chatHandler = new ChatHandler(providerManager, { projectRoot, log });
  const query = args.join(' ') || 'Hello, who are you?';

  console.log(`\n💬 Nokta Chat: ${query}\n`);
  const result = await chatHandler.handleChat([{ role: 'user', content: query }], {
    stream: false,
    temperature: 0.7,
  });
  console.log(result.content + '\n');
}

async function cmdDoctor(_args) {
  const projectRoot = process.cwd();
  const { execSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const log = logger.child ? logger.child({ module: 'cli' }) : logger;

  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  // Node version
  add(`Node.js >= ${MIN_NODE_VERSION}`, isSupportedNodeVersion(), process.version);

  // git
  let gitOk = false; let gitDetail = '';
  try {
    gitDetail = execSync('git --version', { encoding: 'utf8' }).trim();
    gitOk = true;
  } catch (e) {
    gitDetail = e.message;
  }
  add('git available', gitOk, gitDetail || 'not found');

  // git repo
  let isRepo = false;
  try {
    execSync('git rev-parse --is-inside-work-tree', { cwd: projectRoot, encoding: 'utf8', stdio: 'pipe' });
    isRepo = true;
  } catch {}
  add('project is a git repo', isRepo, isRepo ? projectRoot : 'not a git repository');

  // .nokta writable
  const dataDir = process.env.NOKTA_DATA_DIR || path.join(projectRoot, '.nokta');
  let writable = false;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const testFile = path.join(dataDir, '.doctor-write-test');
    fs.writeFileSync(testFile, 'ok');
    fs.unlinkSync(testFile);
    writable = true;
  } catch {
    writable = false;
  }
  add('.nokta writable', writable, dataDir);

  // Provider health
  const { ProviderManager } = await import('./daemon/lib/provider-manager.mjs');
  const providerManager = new ProviderManager({ log });
  await providerManager.initDefaults();
  const health = await providerManager.health();
  const healthy = Object.entries(health).filter(([, h]) => h?.status === 'ok');
  add('LLM provider healthy', healthy.length > 0, healthy.length ? healthy.map(([id]) => id).join(', ') : 'none — install Ollama or set API key');

  // Worktree dir
  const wtDir = path.join(dataDir, 'worktrees');
  let wtOk = true;
  try { fs.mkdirSync(wtDir, { recursive: true }); } catch { wtOk = false; }
  add('worktree dir usable', wtOk, wtDir);

  // npm/node modules
  add('node_modules present', fs.existsSync(path.join(projectRoot, 'node_modules')), path.join(projectRoot, 'node_modules'));

  // Sprint store loadable
  let sprintOk = true; let sprintDetail = '';
  try {
    const { SprintEngine } = await import('./daemon/lib/sprint-engine.mjs');
    const engine = new SprintEngine(projectRoot, { log });
    const summary = await engine.getSummary();
    sprintDetail = `${summary.totalItems} items`;
  } catch (e) {
    sprintOk = false; sprintDetail = e.message;
  }
  add('sprint store loadable', sprintOk, sprintDetail);

  // Print scorecard
  console.log('\n🩺 Nokta Doctor — environment scorecard\n');
  let passed = 0;
  for (const c of checks) {
    const icon = c.ok ? '✅' : '❌';
    console.log(`${icon} ${c.name.padEnd(28)} ${c.detail}`);
    if (c.ok) passed++;
  }
  console.log(`\n${passed}/${checks.length} checks passed.`);
  if (passed < checks.length) {
    console.log('Fix the failing checks above, then re-run: nokta doctor');
    process.exitCode = 1;
  } else {
    console.log('All good. Try: nokta demo');
  }
}

async function pickHealthyProvider(providerManager) {
  const health = await providerManager.health();
  const preference = ['ollama', 'openai', 'claude', 'openrouter'];
  for (const id of preference) {
    if (health[id]?.status === 'ok') return id;
  }
  return Object.keys(health).find((id) => health[id]?.status === 'ok') || null;
}

async function cmdDemo(_args) {
  const projectRoot = process.cwd();
  const { ProviderManager } = await import('./daemon/lib/provider-manager.mjs');
  const { ChatHandler } = await import('./daemon/lib/chat-handler.mjs');
  const { AgentOrchestrator } = await import('./daemon/agent/orchestrator.mjs');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const log = logger.child ? logger.child({ module: 'cli' }) : logger;

  console.log('\n⚡ Nokta Demo — running one agent task end-to-end\n');

  const providerManager = new ProviderManager({ log });
  await providerManager.initDefaults();

  const chosen = await pickHealthyProvider(providerManager);
  if (!chosen) {
    console.error('No healthy LLM provider found.');
    console.error('');
    console.error('To enable one:');
    console.error('  • Install Ollama (https://ollama.com) and run:  ollama pull llama3.2');
    console.error('  • Or set OPENAI_API_KEY / ANTHROPIC_API_KEY / OPENROUTER_API_KEY');
    process.exit(1);
  }
  console.log(`Provider: ${chosen}`);

  const chatHandler = new ChatHandler(providerManager, { projectRoot, log });
  const { SprintEngine } = await import('./daemon/lib/sprint-engine.mjs');
  const sprintEngine = new SprintEngine(projectRoot, { log, chatHandler });
  const orchestrator = new AgentOrchestrator(projectRoot, {
    log,
    providerManager,
    chatHandler,
    sprintEngine,
    isolation: false,
  });

  const goal = "Create a file named NOKTA_DEMO.md containing a short hello message and today's date.";
  try { fs.unlinkSync(path.join(projectRoot, 'NOKTA_DEMO.md')); } catch {}
  console.log(`Task:    ${goal}\n`);
  const run = await orchestrator.runTask(goal);

  console.log(`\nRun status: ${run.status}`);
  if (Array.isArray(run.output)) {
    for (const o of run.output) {
      console.log(`  - [${o.status}] ${o.step || o.type}${o.error ? '  → ' + o.error : ''}`);
    }
  }

  const demoFile = path.join(projectRoot, 'NOKTA_DEMO.md');
  if (fs.existsSync(demoFile)) {
    console.log('\n--- NOKTA_DEMO.md ---');
    console.log(fs.readFileSync(demoFile, 'utf8'));
    console.log('---------------------');
    try { fs.unlinkSync(demoFile); } catch {}
    console.log('\n✨ Demo complete. Try: nokta agent run "<your task>"');
  } else {
    console.log('\n(No NOKTA_DEMO.md was created — the model may need a different prompt or a larger model.)');
    console.log('Run status above shows what happened. Try a larger model or: nokta agent run "<your task>"');
  }
}

async function cmdAgent(args) {
  const sub = args[0];
  const projectRoot = process.cwd();
  const { SprintEngine } = await import('./daemon/lib/sprint-engine.mjs');
  const { ProviderManager } = await import('./daemon/lib/provider-manager.mjs');
  const { ChatHandler } = await import('./daemon/lib/chat-handler.mjs');
  const { AgentOrchestrator } = await import('./daemon/agent/orchestrator.mjs');
  const log = logger.child ? logger.child({ module: 'cli' }) : logger;

  if (sub === 'list' || sub === 'ls') {
    const engine = new SprintEngine(projectRoot, { log });
    const data = await engine._load();
    const items = Object.values(data.items);
    const pending = items.filter((i) => i.status === 'backlog' || i.status === 'ready');
    const inProgress = items.filter((i) => i.status === 'in-progress' || i.status === 'review');
    const done = items.filter((i) => i.status === 'done');
    console.log(`Total items: ${items.length}`);
    console.log(`  Backlog/Ready: ${pending.length}`);
    console.log(`  In Progress/Review: ${inProgress.length}`);
    console.log(`  Done: ${done.length}`);
    if (pending.length > 0) {
      console.log('\nPending items:');
      for (const item of pending.slice(0, 10)) {
        console.log(`  📋 [${item.priority}] ${item.title} (${item.id})`);
      }
    }
    return;
  }

  if (sub === 'run') {
    const dryRun = args.includes('--dry-run');
    const task = args.filter((a) => a !== '--dry-run')[1];
    if (!task) {
      console.error('Usage: nokta agent run <task description> [--dry-run]');
      process.exit(1);
    }
    console.log(`Running agent task: ${task}`);
    const providerManager = new ProviderManager({ log });
    await providerManager.initDefaults();
    const chosen = await pickHealthyProvider(providerManager);
    if (!chosen) {
      console.error('No healthy LLM provider. Run `nokta doctor` for setup.');
      process.exit(1);
    }
    console.log(`Provider: ${chosen}`);
    const chatHandler = new ChatHandler(providerManager, { projectRoot, log });
    const { SprintEngine } = await import('./daemon/lib/sprint-engine.mjs');
    const sprintEngine = new SprintEngine(projectRoot, { log, chatHandler });
    const orchestrator = new AgentOrchestrator(projectRoot, { log, providerManager, chatHandler, sprintEngine });
    if (dryRun) {
      const steps = await orchestrator.generateSteps(task, { provider: chosen });
      console.log('\nDry run — planned steps (not executed):');
      for (const step of steps) console.log(`  - [${step.type}] ${step.name || ''}`);
      return;
    }
    const run = await orchestrator.runTask(task, { provider: chosen });
    console.log(`\nRun complete: ${run.status}`);
    if (run.steps && Array.isArray(run.steps)) {
      for (const step of run.steps) {
        console.log(`  - [${step.status || 'pending'}] ${step.name}`);
      }
    }
    const wt = run.metadata?.worktree;
    if (wt?.path) {
      console.log(`\nWorktree: ${wt.path}`);
      console.log(`Branch: ${wt.branch}`);
      console.log(`To apply edits: git merge ${wt.branch}  (or set NOKTA_AUTO_MERGE=true)`);
    }
    if (run.result) console.log(run.result);
    return;
  }

  if (sub === 'rollback') {
    const runId = args[1];
    if (!runId) {
      console.error('Usage: nokta agent rollback <run-id>');
      process.exit(1);
    }
    const { execFileSync } = await import('node:child_process');
    let commit = '';
    try {
      commit = execFileSync('git', ['log', '--all', `--grep=nokta run ${runId}`, '-1', '--format=%H'], { encoding: 'utf8' }).trim();
    } catch {}
    if (!commit) {
      console.error(`No commit found for run ${runId}.`);
      process.exit(1);
    }
    try {
      execFileSync('git', ['revert', '--no-edit', commit], { stdio: 'inherit' });
      console.log(`Rolled back ${runId} (${commit.slice(0, 8)}).`);
    } catch (err) {
      console.error(`Rollback failed: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  if (sub === 'clean') {
    const all = args.includes('--all');
    const { cleanStaleWorktrees } = await import('./daemon/agent/worktree.mjs');
    const { removed, kept } = cleanStaleWorktrees(projectRoot, { all });
    console.log(`Removed ${removed.length} worktree(s): ${removed.join(', ') || '(none)'}`);
    if (kept.length) console.log(`Kept ${kept.length}: ${kept.join(', ')}`);
    return;
  }

  console.error(`Unknown agent subcommand: ${sub}`);
  console.log('Usage: nokta agent [list|run|clean|rollback]');
  process.exit(1);
}

async function cmdIndex() {
  const projectRoot = process.cwd();
  const { SprintEngine } = await import('./daemon/lib/sprint-engine.mjs');
  const log = logger.child ? logger.child({ module: 'cli' }) : logger;
  const engine = new SprintEngine(projectRoot, { log });
  const summary = await engine.getSummary();

  console.log(`\n📊 Nokta Project Index: ${projectRoot}\n`);
  console.log(`📋 Items: ${summary.totalItems}`);
  console.log(`   Backlog: ${summary.byStatus.backlog}`);
  console.log(`   Ready: ${summary.byStatus.ready}`);
  console.log(`   In Progress: ${summary.byStatus['in-progress']}`);
  console.log(`   Review: ${summary.byStatus.review}`);
  console.log(`   Done: ${summary.byStatus.done}`);
  console.log('\n🏷  Priority:');
  console.log(`   P0: ${summary.byPriority.P0}`);
  console.log(`   P1: ${summary.byPriority.P1}`);
  console.log(`   P2: ${summary.byPriority.P2}`);
  console.log(`   P3: ${summary.byPriority.P3}`);
  console.log(`   P4: ${summary.byPriority.P4}`);
  console.log(`\n🏗️  Epics: ${summary.epics}`);
  console.log(`💡 Initiatives: ${summary.initiatives}`);
  console.log(`🏃 Sprints: ${summary.sprints}`);
  if (summary.activeSprint) {
    console.log(`📍 Active Sprint: ${summary.activeSprint.name || summary.activeSprint.id}`);
  }
  console.log('\n✨ Nokta: Evidence-first, token-efficient AI operating system.');
}

async function cmdReviewAdversarial(args) {
  const file = args[0];
  if (!file) {
    console.error('Usage: nokta review-adversarial <file>');
    process.exit(1);
  }
  const projectRoot = process.cwd();
  const { CriticAgent } = await import('./daemon/lib/critic-agent.mjs');
  const { ChatHandler } = await import('./daemon/lib/chat-handler.mjs');
  const { ProviderManager } = await import('./daemon/lib/provider-manager.mjs');
  const log = logger.child ? logger.child({ module: 'cli' }) : logger;

  const providerManager = new ProviderManager({ log });
  await providerManager.initDefaults();
  const chatHandler = new ChatHandler(providerManager, { projectRoot, log });
  const critic = new CriticAgent({ chatHandler, log });

  console.log(`\n🔍 Adversarial review: ${file}\n`);
  const result = await critic.adversarialReview(null, {
    file,
    projectRoot,
    maxRounds: 2,
  });

  if (result.passed) {
    console.log('✅ Review passed. No critical or high issues.');
  } else {
    const issues = result.feedback?.issues || [];
    const criticalHigh = issues.filter((i) => ['critical', 'high'].includes(i.severity));
    console.log(`❌ Found ${criticalHigh.length} critical/high issues:\n`);
    for (const issue of criticalHigh) {
      console.log(`[${issue.severity}] ${issue.category} — ${issue.message}`);
      if (issue.suggestion) console.log(`  → ${issue.suggestion}`);
      console.log('');
    }
  }
}

async function cmdSandbox(args) {
  const code = args.join(' ');
  if (!code) {
    console.error('Usage: nokta sandbox "<javascript-code>"');
    console.error('Example: nokta sandbox "console.log(\"hello\")"');
    process.exit(1);
  }
  const { SandboxManager } = await import('./daemon/lib/sandbox.mjs');
  const sandbox = new SandboxManager({ log: logger, useDocker: false });
  const result = await sandbox.exec(code, { fileName: 'exec.mjs' });
  const json = result.toJSON();
  if (json.passed) {
    console.log('✅ Execution passed');
  } else {
    console.log('❌ Execution failed');
  }
  if (json.stdout) console.log('stdout:', json.stdout);
  if (json.stderr) console.log('stderr:', json.stderr);
  console.log('exit code:', json.exitCode, '| duration:', json.durationMs + 'ms');
  await sandbox.cleanup();
}

async function cmdSkills() {
  const { rankSkills } = await import('./daemon/lib/skill-synthesizer.mjs');
  const projectRoot = process.cwd();
  const skills = await rankSkills(projectRoot);
  console.log(`\n🧠 Learned Skills (${skills.length} total)\n`);
  for (const s of skills.slice(0, 15)) {
    console.log(`  ${s.name} (score: ${s.rankingScore.toFixed(2)})`);
    console.log(`    ${s.category} • ${s.occurrences} occurrences`);
  }
  if (skills.length > 15) {
    console.log(`\n... and ${skills.length - 15} more`);
  }
}

async function cmdMigrate(args) {
  const sub = args[0] || 'up';
  const projectRoot = process.cwd();
  const _log = logger.child ? logger.child({ module: 'cli' }) : logger;

  if (sub === 'status') {
    const { getMigrationStatus } = await import('./daemon/db/schema.mjs');
    const status = await getMigrationStatus();
    console.log(`\n📊 Migration Status (project: ${projectRoot})\n`);
    console.log(`Current version: v${status.currentVersion}`);
    console.log(`Total migrations: ${status.totalMigrations}`);
    console.log('\nApplied migrations:');
    status.appliedMigrations.forEach((v) => console.log(`  v${v.version} - ${v.applied_at}`));
    return;
  }

  if (sub === 'down') {
    const target = parseInt(args[1], 10) || 0;
    const { migrateDown } = await import('./daemon/db/schema.mjs');
    console.log(`\n📦 Rolling back migrations to v${target}...\n`);
    try {
      const version = await migrateDown(target);
      console.log(`\n✅ Rollback complete. Database at v${version}`);
    } catch (err) {
      console.error(`\n❌ Rollback failed: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  console.log('\n📦 Running migrations up...\n');
  const { migrate } = await import('./daemon/db/schema.mjs');
  try {
    const version = await migrate();
    console.log(`\n✅ All migrations complete. Database at v${version}`);
  } catch (err) {
    console.error(`\n❌ Migration failed: ${err.message}`);
    process.exit(1);
  }
}

function showHelp() {
  console.log(`
nokta — AI Operating System

Usage:
  nokta <command> [options]

Commands:
  doctor                          Check environment (Node, git, providers, writability)
  demo                            Run one agent task end-to-end (first-run value)
  compile <target> [--out <file>]  Compile context for a project
  gates <target>                   Evaluate trail + rendered-UI gates
  detect <target>                  Detect project stack
  review-pr [branch]               Review PR on a branch
  review-branch [branch]           Review a branch
  daemon [start|stop|status]       Manage the Nokta daemon
  trail [init|status|validate]     Manage the trail protocol
  decisions [list|show|create]     Manage architectural decisions
  kanban | ui                      Open the Nokta dashboard in browser
  chat [query]                     Chat with Nokta via LLM
  agent [list|run]                 List items or run an agent task
  index                            Show project index/dashboard
  search <query>                   Semantic code search
  fleet <list|add|remove|run|plan|queue|discover|agents|watch|prompt|interrupt|status>
                                        Track external agents, and prompt/interrupt live terminal sessions
  review-adversarial <file>        Adversarial code review (critic → implementer → critique)
  sandbox "<code>"                 Safe code execution in sandbox
  skills                           Show synthesized skills
  migrate [status|up|down]         Manage database migrations

Options:
  --help                           Show this help message
  --version                        Show version

Examples:
  nokta compile .                  Compile context for current project
  nokta compile . --out .ai/compiled-context.md
  nokta gates .                    Check trail gate compliance
  nokta detect .                   Detect tech stack
  nokta review-pr feature/auth     Review PR on feature/auth branch
  nokta review-branch              Review current branch
  nokta daemon start               Start the daemon
  nokta daemon status              Check daemon health
  nokta trail status               Show trail files
  nokta decisions list             List architectural decisions
  nokta kanban                     Open Kanban board
  nokta chat "How do I handle auth in Express?"  Ask Nokta
  nokta agent list                 List pending sprint items
  nokta agent run "Implement auth"  Run an agent task
  nokta index                      Show project dashboard
  nokta search "auth middleware"   Semantic search the codebase
  nokta review-adversarial src/index.ts  Adversarial code review
  nokta sandbox "console.log('hello')"    Safe code execution in sandbox
  nokta skills                              List learned skills ranked by effectiveness
  nokta migrate [up|down|status]            Database migrations
`);
}

const commands = {
  doctor: cmdDoctor,
  demo: cmdDemo,
  compile: cmdCompile,
  gates: cmdGates,
  detect: cmdDetect,
  'review-pr': cmdReviewPr,
  'review-branch': cmdReviewBranch,
  daemon: cmdDaemon,
  trail: cmdTrail,
  decisions: cmdDecisions,
  kanban: cmdKanban,
  ui: cmdKanban,
  chat: cmdChat,
  agent: cmdAgent,
  index: cmdIndex,
  search: cmdSearch,
  fleet: cmdFleet,
  'review-adversarial': cmdReviewAdversarial,
  sandbox: cmdSandbox,
  skills: cmdSkills,
  migrate: cmdMigrate,
};

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h') {
    showHelp();
    return;
  }

  if (cmd === '--version' || cmd === '-v') {
    const fs = await import('node:fs');
    const pkgPath = path.join(__dirname, 'package.json');
    const pkg = JSON.parse(fs.default.readFileSync(pkgPath, 'utf8'));
    console.log(pkg.version);
    return;
  }

  const handler = commands[cmd];
  if (!handler) {
    console.error(`Unknown command: ${cmd}`);
    console.log('');
    showHelp();
    process.exit(1);
  }

  try {
    await handler(args.slice(1));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

main();
