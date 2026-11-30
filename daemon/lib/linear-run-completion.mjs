// Emit a single run:completed event for an externally spawned agent process.
// Spawn failures surface as 'error' (not 'exit'), so both are handled and a
// guard ensures exactly one event even if the runtime emits both.

export function attachExternalRunCompletion({
  orchestrator,
  childProcess,
  runId,
  goal,
  issueId,
  log,
} = {}) {
  if (!orchestrator?.emit || !childProcess?.once || !runId) return () => {};

  let emitted = false;
  const finish = (status, error) => {
    if (emitted) return;
    emitted = true;
    try {
      orchestrator.emit('run:completed', {
        id: runId,
        runId,
        goal: goal || '',
        status,
        ...(error ? { error } : {}),
        metadata: { linearIssueId: issueId },
      });
    } catch (err) {
      log?.warn?.('Failed to emit external run completion', { runId, error: err.message });
    }
  };

  childProcess.once('exit', (code) => finish(code === 0 ? 'completed' : 'failed'));
  childProcess.once('error', (err) => finish('failed', err.message));
  childProcess.once('close', (code) => finish(code === 0 ? 'completed' : 'failed'));

  return () => {
    emitted = true;
  };
}
