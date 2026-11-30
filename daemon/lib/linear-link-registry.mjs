// In-memory run → Linear issue links. No credentials are persisted here:
// the API key is either supplied per launch or read from LINEAR_API_KEY.
const links = new Map();

export function registerLinearRun({ runId, issueId, apiKey } = {}) {
  if (!runId || !issueId) return null;
  const link = { issueId, ...(apiKey ? { apiKey } : {}) };
  links.set(runId, link);
  return { ...link };
}

export function getLinearRun(runId) {
  const link = links.get(runId);
  return link ? { ...link } : null;
}

export function clearLinearRun(runId) {
  return links.delete(runId);
}
