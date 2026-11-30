// Bridges orchestrator run events to Linear comments.
//
// The link between a run and a Linear issue is kept in memory (and optionally
// supplied through run metadata). API keys are never persisted to the run
// store: the fallback is the LINEAR_API_KEY environment variable.

import { syncRunToLinear } from './linear-integration.mjs';
import { NOOP_LOG } from './route-utils.mjs';
import { getLinearRun } from './linear-link-registry.mjs';

export { registerLinearRun, getLinearRun, clearLinearRun } from './linear-link-registry.mjs';

/** Wire the completion handler to an orchestrator. Extracted so the actual
 *  event registration can be tested without booting the whole daemon. */
export function registerLinearRunSync(orchestrator, { log, onError } = {}) {
  if (!orchestrator?.on) return null;
  const handler = createRunSyncHandler({ log, onError });
  orchestrator.on('run:completed', (run) => {
    handler(run).catch((err) =>
      log?.warn?.('Linear sync handler failed unexpectedly', { error: err.message }),
    );
  });
  return handler;
}

/**
 * Create an `orchestrator.on('run:completed')` handler.
 * Injectable dependencies keep the network out of unit tests.
 */
export function createRunSyncHandler({ getLink = getLinearRun, post = syncRunToLinear, log = NOOP_LOG, onError } = {}) {
  const posted = new Set();

  return async function handleRunCompleted(run) {
    if (!run || typeof run !== 'object' || !run.id) return;

    const link = getLink(run.id) || null;
    const issueId = link?.issueId || run.metadata?.linearIssueId || null;
    if (!issueId) return;

    // Dedupe before any await so two events for the same run cannot both post.
    if (posted.has(run.id)) return;
    posted.add(run.id);

    const apiKey = link?.apiKey || process.env.LINEAR_API_KEY || '';
    if (!apiKey) {
      onError?.({ runId: run.id, issueId, reason: 'missing-api-key', error: 'LINEAR_API_KEY is not configured' });
      log.warn('Linear sync skipped: no API key', { runId: run.id });
      return;
    }

    const runInfo = {
      runId: run.id,
      goal: run.goal || '',
      tokensUsed: run.tokensUsed || 0,
      costUsd: run.costUsd || 0,
    };
    try {
      await post(apiKey, issueId, runInfo, run.status || 'completed');
    } catch (err) {
      const detail = { runId: run.id, issueId, error: err.message };
      onError?.(detail);
      log.warn('Linear sync failed', detail);
    }
  };
}
