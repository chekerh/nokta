# Nokta AI Operating System

[![CI/CD](https://github.com/chekerh/nokta/actions/workflows/ci.yml/badge.svg)](https://github.com/chekerh/nokta/actions/workflows/ci.yml)
[![Security](https://img.shields.io/badge/security-0%20vulns-00c853)](https://github.com/chekerh/nokta/security)
[![License](https://img.shields.io/badge/license-MIT-00c853)](LICENSE)

Nokta is a best-practice operating system for AI software agents. It gives Codex,
Claude, Cursor, Sahara, and future tools a shared way to work like disciplined
senior engineers: evidence first, token efficient, security aware, test driven,
and always resumable through file-backed trails.

Nokta is not a personal coding-style notebook. Its defaults are broad software
engineering practices, with optional local overlays added later when a project
needs them.

## What Nokta Provides

- A context compiler that scans a target project and selects only the relevant
  operating rules, stack packs, and agent instructions.
- A trail-file protocol so every agent can resume from durable project state
  instead of relying on hidden chat history.
- Hard gates for preflight, evidence, mutation, token budget, security,
  verification, and handoff.
- Adapters for Codex, Claude, Cursor, and Sahara.
- A fork-and-modify path for ECC, keeping upstream strengths while adding Nokta's
  stricter trail and gate model.

## Quick Start

Run the test suite:

```bash
npm test
```

Compile context for a project:

```bash
node compiler/nokta-compile.mjs --target /path/to/project --adapter codex --task "fix failing tests"
```

Write compiled context into a project:

```bash
node compiler/nokta-compile.mjs --target /path/to/project --adapter codex --out /path/to/project/.ai/compiled-context.md
```

Check trail gates for a project:

```bash
node compiler/nokta-gates.mjs --target /path/to/project
```

Start the local multi-project workspace:

```bash
./run_app.sh --workspace
```

It serves the same workspace state on `http://127.0.0.1:4317` and `4318`,
skipping occupied ports. Add repositories from the dashboard, choose Codex CLI
models, configure checks, and let Nokta analyze, implement, test, repair once,
and independently verify each task. Use `./run_app.sh --workspace --ports
4500,4501` to choose a different port range.

## Dashboard (daemon)

The daemon hosts the main web UI on port `4217`:

```bash
npm install
npm run daemon          # serves http://127.0.0.1:4217
```

Or with the wrapper:

```bash
./run_app.sh            # daemon mode
./run_app.sh --dev      # lint + tests, then start
./run_app.sh --status   # check if it is running
./run_app.sh --stop     # stop it
```

Open `http://127.0.0.1:4217` in a browser. On first run, register an account
from the login screen (email + password); that account owns the local data under
`.nokta/`. Set `NOKTA_DATA_DIR=/path/to/data` to keep state outside the repo.

```bash
PORT=4217 HOST=127.0.0.1 NOKTA_AUTO_WATCHER=false npm run daemon
```

### Fleet Control — supervise the agents already running

Nokta discovers live OpenCode sessions attached to the local OpenCode service,
attributes each one to the terminal tab (`TERM_SESSION_ID`), iTerm pane, tmux
pane or VS Code window that owns it, and can prompt or interrupt any of them:

```bash
node cli.mjs fleet agents --once                    # list live sessions + terminals
node cli.mjs fleet watch                            # live view + supervisor alerts
node cli.mjs fleet prompt ses_abc123 "status?"      # steer the running turn
node cli.mjs fleet prompt ses_abc123 "next step" --delivery queue
node cli.mjs fleet interrupt ses_abc123             # stop the current turn
node cli.mjs fleet status                           # supervisor mode + last poll
```

HTTP equivalents live under `/api/v1/fleet-control/*`, with an SSE stream at
`/api/v1/fleet-control/events`, and a **Fleet Control** tab in the dashboard.
The supervisor watches for stalled sessions, token bursts, long-running turns
and failures. Mode is `observe` by default; set it through the dashboard or
`PATCH /api/v1/fleet-control/config` to `assist` (prompt on issue) or
`intercept` (interrupt, then prompt). Disable the poller with
`NOKTA_FLEET_SUPERVISOR=false`.

The supervisor never auto-acts on the session that drives Nokta — set
`NOKTA_OWN_SESSION_ID=ses_…` to its session ID. Only sessions updated within
`sessionMaxAgeMs` (24h by default) are shown; currently running sessions are
always included. Non-OpenCode harnesses are detected but read-only.

Skills from `NOKTA_SOURCE_SKILLS_DIR` are indexed into `NOKTA_SKILLS_DIR`
(`npm run skill:index`). Names in `NOKTA_SKILLS_ALWAYS` are injected into every
agent prompt regardless of the query; the rest are selected by relevance.

Continuous-learning v2 writes tool-use observations to `.clv2/observations/`.
Its observer script is always copied to `~/.claude/hooks/observe.sh`; appending
it to `~/.claude/settings.json` is opt-in with `NOKTA_CLV2_INSTALL_HOOKS=true`.

## Core Workflow

Every agent follows:

```text
Orient -> Plan -> Act -> Verify -> Record -> Handoff
```

"Think" means leaving concise, useful engineering notes in the trail:
hypotheses, evidence, decisions, risks, validation, and next actions. It does
not require exposing hidden chain-of-thought.

## Repository Map

- `OPERATING-SYSTEM.md` defines universal agent behavior.
- `schemas/` contains JSON schemas for packs, agents, trails, compiled context,
  and gates.
- `packs/` contains curated rules and capability packs.
- `agents/` defines agent roles and handoff contracts.
- `compiler/` scans a project, selects packs, emits compact context, and checks
  trail gates.
- `adapters/` contains target-tool instructions.
- `trail-template/` contains reusable trail files for downstream projects.
- `.ai/trail/` is this repo's own live trail.
- `sources/` records upstream references and import policy.
- `upstream/ecc/` is reserved for a later ECC fork or vendor import.

## Upstream Inspiration

Nokta intentionally learns from ECC's skills, agents, token economics, and
security posture, but does not load the full ECC corpus by default. The compiler
selects only what the current project and task need.
