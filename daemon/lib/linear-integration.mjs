/**
 * Nokta Linear Integration
 *
 * Syncs Linear issues with Nokta agent runs.
 * - Webhook handler for Linear events (issue status changes)
 * - Auto-launch agent when issue moves to "In Progress"
 * - Update Linear issue with agent progress/completion
 * - Link agent runs to Linear issues
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { launchAgent } from './agent-launcher.mjs';
import { registerLinearRun } from './linear-link-registry.mjs';
import { attachExternalRunCompletion } from './linear-run-completion.mjs';
import { SprintEngine } from './sprint-engine.mjs';

const LINEAR_API_URL = 'https://api.linear.app/graphql';
const LINEAR_WEBHOOK_SECRET = process.env.LINEAR_WEBHOOK_SECRET || '';

// Linear retries webhook deliveries. Remember issue ids in this process so a
// retried create cannot add a second planner item.
const handledIssueCreates = new Set();
const inFlightIssueCreates = new Set();

/**
 * Make a GraphQL request to Linear API
 *
 * @param {string} apiKey - Linear API key
 * @param {string} query - GraphQL query
 * @param {Object} variables - Query variables
 * @returns {Object} Response data
 */
async function linearRequest(apiKey, query, variables = {}) {
  const response = await fetch(LINEAR_API_URL, {
    method: 'POST',
    headers: {
      'Authorization': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    throw new Error(`Linear API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  if (data.errors) {
    throw new Error(`Linear API errors: ${data.errors.map(e => e.message).join(', ')}`);
  }

  return data.data;
}

/**
 * Get issue details from Linear
 *
 * @param {string} apiKey - Linear API key
 * @param {string} issueId - Linear issue ID
 * @returns {Object} Issue data
 */
export async function getLinearIssue(apiKey, issueId) {
  const query = `
    query GetIssue($id: String!) {
      issue(id: $id) {
        id
        identifier
        title
        description
        state {
          id
          name
          type
        }
        project {
          id
          name
        }
        team {
          id
          key
        }
        assignee {
          id
          name
        }
        labels {
          nodes {
            id
            name
          }
        }
        url
      }
    }
  `;

  return linearRequest(apiKey, query, { id: issueId });
}

/**
 * Update Linear issue with comment
 *
 * @param {string} apiKey - Linear API key
 * @param {string} issueId - Linear issue ID
 * @param {string} body - Comment body
 * @returns {Object} Comment data
 */
export async function commentOnLinearIssue(apiKey, issueId, body) {
  const mutation = `
    mutation CreateComment($issueId: String!, $body: String!) {
      commentCreate(input: { issueId: $issueId, body: $body }) {
        success
        comment {
          id
          body
          createdAt
        }
      }
    }
  `;

  return linearRequest(apiKey, mutation, { issueId, body });
}

/**
 * Update Linear issue state
 *
 * @param {string} apiKey - Linear API key
 * @param {string} issueId - Linear issue ID
 * @param {string} stateId - Target state ID
 * @returns {Object} Updated issue
 */
export async function updateLinearIssueState(apiKey, issueId, stateId) {
  const mutation = `
    mutation UpdateIssue($id: String!, $stateId: String!) {
      issueUpdate(id: $id, input: { stateId: $stateId }) {
        success
        issue {
          id
          identifier
          state {
            id
            name
            type
          }
        }
      }
    }
  `;

  return linearRequest(apiKey, mutation, { id: issueId, stateId });
}

/**
 * Get project states for a team
 *
 * @param {string} apiKey - Linear API key
 * @param {string} teamId - Team ID
 * @returns {Array} States
 */
export async function getLinearStates(apiKey, teamId) {
  const query = `
    query GetStates($teamId: String!) {
      team(id: $teamId) {
        states {
          nodes {
            id
            name
            type
          }
        }
      }
    }
  `;

  return linearRequest(apiKey, query, { teamId });
}

/**
 * Create a webhook handler for Linear events
 *
 * @param {Object} options - Handler options
 * @returns {Function} Express handler
 */
export function createLinearWebhookHandler({ projectManager, orchestrator, log }) {
  return async (req, res) => {
    // Fail closed: unsigned webhooks must never be able to launch agents.
    // Verify HMAC over the *raw* bytes, not the parsed body.
    if (!verifySignature(req.rawBody, req.headers['linear-signature'])) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const { action, type, data } = req.body && typeof req.body === 'object' ? req.body : {};

    log.info(`Linear webhook: ${action} ${type}`, { issueId: data?.id });

    if (type === 'Issue' && action === 'update') {
      await handleIssueUpdate(data, { projectManager, orchestrator, log });
    } else if (type === 'Issue' && action === 'create') {
      await handleIssueCreate(data, { projectManager, orchestrator, log });
    }

    res.json({ received: true });
  };
}

/**
 * Handle issue creation - auto-link to project if configured
 *
 * @param {Object} issue - Issue data from webhook
 * @param {Object} deps - Dependencies
 */
async function handleIssueCreate(issue, { projectManager, _orchestrator, log }) {
  if (!issue || typeof issue !== 'object' || typeof issue.id !== 'string' || !issue.id) {
    log.warn('Linear issue-create ignored: malformed issue payload');
    return null;
  }
  if (handledIssueCreates.has(issue.id)) {
    log.info(`Linear issue-create duplicate ignored: ${issue.identifier || issue.id}`);
    return null;
  }
  const rootPath = await findLinkedProjectRoot(issue, projectManager);
  if (!rootPath) {
    log.info(`Linear issue created with no linked project: ${issue.identifier || issue.id}`);
    return null;
  }
  // Mark in-flight synchronously after the last await: concurrent duplicate
  // deliveries must not both create an item. The id moves to the handled set
  // only after createItem succeeds, so a failed create can be retried.
  if (inFlightIssueCreates.has(issue.id)) {
    log.info(`Linear issue-create duplicate ignored: ${issue.identifier || issue.id}`);
    return null;
  }
  inFlightIssueCreates.add(issue.id);

  try {
    const engine = new SprintEngine(rootPath, { log });
    const item = await engine.createItem({
      type: 'task',
      status: 'backlog',
      title: `Linear ${issue.identifier || issue.id}: ${issue.title || ''}`.trim(),
      description: issue.description || '',
      labels: ['linear', issue.identifier || '', issue.id],
      evidence: issue.url ? [issue.url] : [],
      autoGenerated: true,
    });
    if (handledIssueCreates.size > 500) {
      handledIssueCreates.delete(handledIssueCreates.values().next().value);
    }
    handledIssueCreates.add(issue.id);
    log.info(`Linear issue ${issue.identifier || issue.id} linked to ${rootPath} as ${item.id}`);
    return { item, rootPath };
  } catch (err) {
    log.warn(`Could not link Linear issue ${issue.identifier || issue.id}: ${err.message}`);
    return null;
  } finally {
    inFlightIssueCreates.delete(issue.id);
  }
}

/**
 * Pick the single project whose stored linkedLinearId matches the issue's
 * project or team id. A project-id match is more specific than a team-id
 * match; remaining ties are resolved by sorted rootPath.
 */
async function findLinkedProjectRoot(issue, projectManager) {
  const projectId = typeof issue.project?.id === 'string' ? issue.project.id : '';
  const teamId = typeof issue.team?.id === 'string' ? issue.team.id : '';
  if (!projectId && !teamId) return null;

  const chart = typeof projectManager?.getOrgChart === 'function' ? projectManager.getOrgChart() : [];
  if (!Array.isArray(chart)) return null;

  const candidates = [];
  for (const project of chart) {
    const registry = await projectManager.getProjectRegistry(project.rootPath);
    const linked = registry?.linkedLinearId;
    if (!linked) continue;
    const reason = linked === projectId ? 'project' : linked === teamId ? 'team' : null;
    if (reason) candidates.push({ rootPath: project.rootPath, reason });
  }
  if (candidates.length === 0) return null;

  const projectMatches = candidates.filter((c) => c.reason === 'project');
  const pool = projectMatches.length ? projectMatches : candidates;
  // Code-point order, not localeCompare: locale collation is platform
  // dependent, so the same issue could link to different projects on macOS
  // and Linux.
  pool.sort((a, b) => {
    const left = String(a.rootPath);
    const right = String(b.rootPath);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return pool[0].rootPath;
}

/**
 * Handle issue update - trigger agent on status change to "In Progress"
 *
 * @param {Object} issue - Issue data from webhook
 * @param {Object} deps - Dependencies
 */
async function handleIssueUpdate(issue, { projectManager, orchestrator, log }) {
  const previousState = issue.previousState?.type;
  const currentState = issue.state?.type;

  log.info(`Issue ${issue.identifier} state: ${previousState} -> ${currentState}`);

  // Trigger agent when issue moves to "started" (In Progress)
  if (previousState !== 'started' && currentState === 'started') {
    log.info(`Issue ${issue.identifier} moved to In Progress, checking for linked project...`);

    // Find the project linked to this issue's team/project
    // For now, check if we have a project with matching linkedLinearId
    const projects = projectManager.getOrgChart();

    for (const proj of projects) {
      const registry = await projectManager.getProjectRegistry(proj.rootPath);
      if (registry.linkedLinearId &&
          (registry.linkedLinearId === issue.team?.id || registry.linkedLinearId === issue.project?.id)) {

        log.info(`Found linked project ${proj.name} for Linear issue ${issue.identifier}`);

        // Launch agent for this issue
        try {
          const goal = `Linear ${issue.identifier}: ${issue.title}\n\n${issue.description || ''}`;
          const runInfo = await launchAgent({
            projectRoot: proj.rootPath,
            goal,
            options: {
              linkedLinearId: issue.id,
              linearIssueId: issue.id,
              linearIdentifier: issue.identifier,
            },
          });

          // Link the spawned run to the Linear issue so the orchestrator's
          // run:completed handler can post a completion comment. The API key
          // stays in memory; LINEAR_API_KEY is the fallback at sync time.
          registerLinearRun({
            runId: runInfo.runId,
            issueId: issue.id,
            apiKey: process.env.LINEAR_API_KEY || undefined,
          });
          log.info(`Launched agent run ${runInfo.runId} for Linear issue ${issue.identifier}`);

          // Externally spawned agents do not go through the orchestrator's
          // executeRun(), so surface their exit as a completion event.
          attachExternalRunCompletion({
            orchestrator,
            childProcess: runInfo.process,
            runId: runInfo.runId,
            goal,
            issueId: issue.id,
            log,
          });

        } catch (err) {
          log.error(`Failed to launch agent for Linear issue ${issue.identifier}: ${err.message}`);
        }

        break;
      }
    }
  }

  // Update Linear with completion when agent finishes
  // This would be handled by the orchestrator emitting events
}

/**
 * Verify Linear webhook signature
 *
 * @param {Buffer|string} rawBody - Raw request bytes (req.rawBody)
 * @param {string} signature - Hex HMAC-SHA256 from the linear-signature header
 * @returns {boolean} Valid signature
 */
function verifySignature(rawBody, signature) {
  if (!LINEAR_WEBHOOK_SECRET || !rawBody || !signature) return false;
  const expected = createHmac('sha256', LINEAR_WEBHOOK_SECRET).update(rawBody).digest();
  let provided;
  try {
    provided = Buffer.from(String(signature), 'hex');
  } catch {
    return false;
  }
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/**
 * Register Linear webhook with Linear
 *
 * @param {string} apiKey - Linear API key
 * @param {string} webhookUrl - Public webhook URL
 * @param {string} teamId - Team ID to register for
 * @returns {Object} Webhook data
 */
export async function registerLinearWebhook(apiKey, webhookUrl, teamId) {
  const mutation = `
    mutation CreateWebhook($url: String!, $teamId: String!) {
      webhookCreate(input: { url: $url, teamId: $teamId, resourceTypes: [Issue], actions: [create, update] }) {
        success
        webhook {
          id
          url
        }
      }
    }
  `;

  return linearRequest(apiKey, mutation, { url: webhookUrl, teamId });
}

/**
 * Sync agent run progress to Linear issue
 *
 * @param {string} apiKey - Linear API key
 * @param {string} issueId - Linear issue ID
 * @param {Object} runInfo - Agent run info
 * @param {string} status - Run status
 */
export async function syncRunToLinear(apiKey, issueId, runInfo, status) {
  const statusEmoji = {
    running: '🔄',
    completed: '✅',
    failed: '❌',
    cancelled: '⏹️',
  }[status] || '📝';

  const body = `${statusEmoji} **Agent Update**\n` +
    `Run: \`${runInfo.runId?.slice(0, 12) || 'unknown'}\`\n` +
    `Status: ${status}\n` +
    `Goal: ${runInfo.goal?.slice(0, 200) || 'N/A'}\n` +
    `Tokens: ${runInfo.tokensUsed || 0}\n` +
    `Cost: $${(runInfo.costUsd || 0).toFixed(4)}\n` +
    `View: ${process.env.NOKTA_PUBLIC_URL || ''}/workspace.html?run=${runInfo.runId}`;

  return commentOnLinearIssue(apiKey, issueId, body);
}

export { linearRequest };
