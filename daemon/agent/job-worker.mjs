#!/usr/bin/env node
import { AgentOrchestrator } from './orchestrator.mjs';
import { ProviderManager } from '../lib/provider-manager.mjs';
import { ChatHandler } from '../lib/chat-handler.mjs';
import { SprintEngine } from '../lib/sprint-engine.mjs';
import { DecisionEngine } from '../lib/decision-engine.mjs';
import { migrate } from '../db/schema.mjs';
import { logger } from '../lib/logger.mjs';
import { runWithRequestId } from '../lib/request-id.mjs';

const log = logger.child({ service: 'job-worker' });

async function execute() {
  const runId = process.env.NOKTA_JOB_RUN_ID;
  const projectRoot = process.env.NOKTA_JOB_PROJECT_ROOT || process.cwd();
  const timeout = parseInt(process.env.NOKTA_JOB_TIMEOUT || '300000', 10);
  const userId = process.env.NOKTA_JOB_USER_ID || null;

  if (!runId) {
    console.error('NOKTA_JOB_RUN_ID not set');
    process.exit(1);
  }

  log.info(`Worker started for run: ${runId}`);

  migrate();
  const providerManager = new ProviderManager({ log });
  // Without the user id, encrypted provider keys stored in the DB are never
  // loaded and authenticated queued runs silently have no provider.
  await providerManager.initDefaults(userId);

  const chatHandler = new ChatHandler(providerManager, { projectRoot, log });
  const decisionEngine = new DecisionEngine(projectRoot, { log });
  // Queued runs execute here, not in server.mjs, so anything the orchestrator
  // needs must be constructed here too. Without the sprint engine the `review`
  // step dereferenced null and failed the run, so every plan containing a
  // review step was doomed whenever it went through the queue.
  const sprintEngine = new SprintEngine(projectRoot, { log, chatHandler, decisionEngine });
  const orchestrator = new AgentOrchestrator(projectRoot, {
    log,
    providerManager,
    chatHandler,
    sprintEngine,
  });

  try {
    const result = await Promise.race([
      orchestrator.executeRun(runId, userId),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Job timeout')), timeout)),
    ]);

    // Output progress as JSON lines for the parent process
    console.log(JSON.stringify({ type: 'job:completed', data: { runId, result } }));
    log.info(`Worker completed run: ${runId}`);
    process.exit(0);
  } catch (err) {
    console.error(JSON.stringify({ type: 'job:failed', data: { runId, error: err.message } }));
    log.error(`Worker failed: ${err.message}`);
    process.exit(1);
  }
}

async function main() {
  // AsyncLocalStorage cannot cross the process boundary, so the id the parent
  // inherited from the originating request is restarted here; everything the
  // worker logs or calls out to from this point is correlated again.
  const requestId = process.env.NOKTA_JOB_REQUEST_ID;
  if (requestId) return runWithRequestId(requestId, execute);
  return execute();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
