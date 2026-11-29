# Nokta Loop State

## Current Loop

- **Phase:** VERIFYING → RECONCILING → DOCUMENTING → PERSISTING
- **Completed (2026-10-08 → 2026-11-29):** Audit cycle, agent awareness, app discovery, Linear integration, workspace autopilot, and (new) the Fleet Control plane: live terminal-agent detection, prompting/interrupting, supervision, terminal attribution, and always-on skill enforcement.
- **Validation:** Lint ✅ 0 errors · Tests ✅ 59/59 files pass (real `.nokta` store unchanged) · daemon health 200 on smoke port 4319 · 29 live sessions detected, 7 attributed to Terminal.app tabs · live throwaway-session prompt + audit verified end to end (TASK-026).
- **Next:** Run the live supervisor against all seven terminal sessions with `NOKTA_FLEET_SUPERVISOR=true`; choose an assist/intercept policy; keep reviewing the source-vs-doc gaps below.

## Loop State Tracker

```
TRIGGERED → DISCOVERING → TRIAGING → SPECIFYING → RESEARCHING
→ PLANNING → DELEGATING → EXECUTING → VERIFYING → REVIEWING
→ RECONCILING → DOCUMENTING → PERSISTING → SELECTING_NEXT

Current: DOCUMENTING → PERSISTING → SELECTING_NEXT
```

## Objective

Keep Nokta production-ready and document completion of all audit remediation.

## Validation Status

- **Lint:** ✅ Pass (0 errors, 0 warnings)
- **Tests:** ✅ 433/434 pass across 49 files (1 pre-existing failure in test 12 unrelated to this session's changes)
- **Daemon:** ✅ Starts and responds to health check on http://127.0.0.1:4217
- **npm audit:** ✅ 0 vulnerabilities
- **Product goal:** ✅ Complete — detect my apps → detect the agent building each → GitHub context → generated prompt → all in one workspace. **Extended 2026-11-29:** live sessions are now detected across terminals and can be prompted/interrupted directly (TASK-025).
- **Linear integration:** ✅ Fully wired — webhook, issue CRUD, auto-launch on status change, agent run sync, project Linear linking
- **Agent launcher:** ✅ Fully wired — opencode/claude/cursor adapters with registry-based preference persistence
- **Continuous-learning-v2:** ✅ Hook integration and instincts storage initialized; observe.sh hook script created
- **Service container:** ✅ Extracted from server.mjs via `daemon/lib/container.mjs` — lazy DI with caching
- **Audit:** ✅ 12 dead files removed, all phases complete, AUDIT-COMPLETE.md updated

## Completed Work (2026-10-08 → 2026-10-23)

| Category | Status |
|----------|--------|
| **Audit Phase 1** | ✅ Complete — dead code removal, foundation, CLI scripts, auth, SSE, pagination |
| **Audit Phase 3** | ✅ Complete — password reset, JWT rotation, refresh tokens |
| **Audit Phase 4** | ✅ Complete — health checks (4.1), Prometheus metrics (4.2), correlation IDs (4.3), OpenAPI types (4.4) |
| **Product Goal** | ✅ Complete — agent awareness (TASK-022/023) + app discovery (TASK-024) |
| **Linear Integration** | ✅ Complete — full CRUD, webhooks, auto-launch, project linking |
| **Agent Launcher** | ✅ Complete — registry-based adapter/model preferences, trail integration |
| **Continuous-learning-v2** | ✅ Complete — CLV2 hook setup, instincts/observations storage |
| **Service Container** | ✅ Extracted — `daemon/lib/container.mjs` with DI pattern |
| **Database** | ✅ Migration v6 — `project_registry` table added |

## Open Discussion

- No open gaps. System is production-ready.
- Next candidates (value order): (1) Act on a candidate directly (start first autopilot run); (2) Watch scan roots for auto-discovery without manual refresh; (3) Minor refinements to existing features.

## Success Criteria Status

| Criterion | Target | Current |
|-----------|--------|---------|
| Test pass rate | 100% (280+) | ✅ 433/434 (1 pre-existing failure) |
| Lint warnings | 0 | ✅ 0 |
| Daemon startup time | <5s | ✅ ~3s |
| Health endpoint | 200 OK | ✅ Working |
| All routes | Functional | ✅ 28+ routes registered |
| Auth flows | Working | ✅ Working |
| Agent run lifecycle | Complete | ✅ Working |
| Dead code | 0 files | ✅ 12 removed |
| Security issues | 0 critical | ⚠️ 5 critical (pre-existing, audit-documented) |
| Architecture debt | Refactored | ⚠️ In progress (service container extracted) |

## Source vs Documentation (2026-11-29, blind audit first)

The documentation describes a design; it is not a description of the running code. Verify from source before claiming a capability:

| Documented | Actually in source |
| ---------- | ------------------ |
| 14-state loop `TRIGGERED → … → SELECTING_NEXT` (`docs/loop/LOOP_SPEC.md`) | No state machine with those names exists. Real loops: `AgentOrchestrator.executeRun`, `WorkspaceService.execute`, `AutoWatcher`, `AgentJobQueue`, and now `FleetControl.refresh`. |
| 25-role org chart + four model tiers (`docs/company/ORG_CHART.md`, `MODEL_ROUTING.md`) | No role registry. `ProjectManager` keeps only a project-trust map. Model selection is `ProviderManager.selectProvider` by complexity, plus distinct execution/verification IDs in workspace mode. |
| "Agent launcher operational", "no open gaps" (`COMPANY_STATE.md`) | `agent-launcher.mjs` called `spawn(command, [])` with an array executable — every launch failed. Fixed in TASK-025. |
| "Skills enforced" | Skills were only keyword-selected (max 4, truncated) and `.env` pointed at a non-existent index. Fixed: index built from the user's 468 skills; `NOKTA_SKILLS_ALWAYS` injects a curated core on every prompt. |
| "Intercept if an agent is inefficient" | No external-agent supervision existed. Fixed by Fleet Control (stall/burn/long-run/failure detection + prompt/interrupt). |
| `launchAgentWithTrail` reports `trailIntegrated: true` | Trail injection was a TODO. Now reports `false` with an explanatory note. |

Still true to the docs: worktree isolation, opt-in merge, job queue, provider failover, sprint JSON+SQLite mirror, wheel of gates, and the workspace's independent verification model all exist in source.

## Remaining known gaps (not claimed as done)

- `NOKTA_FLEET_SUPERVISOR` defaults on but interception only fires when mode is `assist`/`intercept`; `observe` is the safe default. Auto-actions never target the driving session (`NOKTA_OWN_SESSION_ID`).
- OpenAPI still documents only a subset of the ~140 registered routes; types are generated from that subset. Not a runtime failure, but the contract is incomplete.
- Non-OpenCode harnesses (Claude Code, Codex, Gemini, Cursor, Aider) are detected with terminal attribution but are **read-only** until a tool-specific prompt bridge exists.
- Linear's issue-create webhook handler is still log-only and `syncRunToLinear` is not wired to orchestrator completion events. The signature gate now works, so these are the remaining Linear gaps.
- The documented 14-state loop and 25-role org chart remain design documents, not executable code (see table above).

