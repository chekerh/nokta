/**
 * Nokta Autonomous Agent Launcher
 *
 * Launches coding agents for any registered project without requiring the human
 * to navigate terminal paths or remember which tool was used last.
 *
 * Usage from UI:
 *   window.launchAgent({ projectRoot, goal, adapter, model })
 *
 * The launcher:
 * 1. Looks up the project registry for last-used adapter/preferences
 * 2. Selects the appropriate adapter based on stack signals
 * 3. Spawns the agent process in the project's cwd
 * 4. Watches the SSE stream and updates the dashboard
 * 5. Handles self-healing retries and gate approvals
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'url';
import { spawn } from 'node:child_process';
import { createSafeEnv } from './safe-env.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const HEADLESS_PROVIDERS = new Set(['opencode']);

/**
 * Launch an agent for a given project and goal.
 * The launcher consults the project registry for last adapter/model preferences,
 * then falls back to sensible defaults.
 *
 * @param {Object} params
 * @param {string} params.projectRoot - Absolute path to the project
 * @param {string} params.goal - The task/goal for the agent
 * @param {string} [params.adapter] - Preferred adapter (opencode, claude, etc.)
 * @param {string} [params.model] - Preferred model identifier
 * @param {Object} [params.options] - Additional launch options
 * @returns {Object} Run info including runId, process, etc.
 */
export async function launchAgent({ projectRoot, goal, adapter, model, options = {} }) {
  // Resolve to absolute path if needed
  const resolvedProjectRoot = resolve(projectRoot);

  // Look up project registry for last adapter/model preferences
  const ProjectManager = await import('./project-manager.mjs');
  const pm = new ProjectManager.ProjectManager();
  const registry = await pm.getProjectRegistry(resolvedProjectRoot);

  // Determine adapter: registry preference → default to opencode
  const selectedAdapter = adapter || registry.lastAdapter || 'opencode';
  const selectedModel = model || registry.preferredModels?.[0] || '';

  // Build the command based on adapter. Only non-secret context is passed to
  // the child: handing it {...process.env} leaked every daemon secret into a
  // subprocess started in a user-supplied directory.
  let command;
  const cwd = resolvedProjectRoot;
  const env = { ...createSafeEnv(), NOKTA_PROJECT_ROOT: resolvedProjectRoot };

  if (selectedAdapter === 'claude') {
    command = ['/opt/anthropic/claude', '--task', goal];
  } else if (selectedAdapter === 'cursor') {
    command = ['cursor', '/task', goal];
  } else {
    selectedAdapter = 'opencode';
    command = ['opencode', 'run'];
    if (selectedModel) command.push('--model', selectedModel);
    command.push(goal);
  }

  // Register in the project registry
  try {
    await pm.registerProjectInRegistry(
      resolvedProjectRoot,
      selectedAdapter,
      [selectedModel || undefined],
      [], // stackSignals - would be computed from project analysis
      '', // trailPath - would be created/newly initialized
      options.linkedLinearId || '',  // Linear project ID if linking
    );
  } catch (e) {
    // Non-critical: launch proceeds even if registry update fails
    console.warn(`Could not update registry: ${e.message}`);
  }

  // Spawn the agent process. `command` is already an argv array; passing it
  // as the executable made Node stringify the whole array into a non-existent
  // path, so every launch failed with ENOENT.
  const child = spawn(command[0], command.slice(1), {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: false,
  });
  // Nothing reads these pipes; drain them so a chatty agent cannot block on
  // a full buffer and never emit the completion event.
  child.stdout?.resume();
  child.stderr?.resume();

  return {
    runId: Date.now().toString(36) + Math.random().toString(36).slice(2),
    projectRoot: resolvedProjectRoot,
    adapter: selectedAdapter,
    model: selectedModel || undefined,
    goal,
    process: child,
    command: command[0],
    startedAt: new Date().toISOString(),
    status: 'created',
  };
}

/**
 * Launch agent with full trail integration
 * Creates a trail session and feeds the agent the compiled context
 *
 * @param {Object} params - Same as launchAgent, plus trail integration
 * @returns {Object} Run info
 */
export async function launchAgentWithTrail({ projectRoot, goal, adapter, model, options = {}, trailData = {} }) {
  const runInfo = await launchAgent({ projectRoot, goal, adapter, model, options });

  // Trail integration is not implemented yet. Report it honestly instead of
  // returning trailIntegrated:true for a no-op.
  return {
    ...runInfo,
    trailIntegrated: false,
    trailSession: trailData.sessionId || `trail_${runInfo.runId}`,
    trailNote: 'Trail context injection is not implemented; the agent was launched without it.',
  };
}

/**
 * Check if an adapter is available/headless
 *
 * @param {string} adapter - Adapter name
 * @returns {boolean} True if the adapter can run headless
 */
export function isAdapterHeadless(adapter) {
  return HEADLESS_PROVIDERS.has(adapter.toLowerCase());
}

/**
 * Get available adapters for a project based on stack signals
 *
 * @param {string} projectRoot - Project path
 * @returns {Array} Available adapter names
 */
export async function getAvailableAdapters(projectRoot) {
  const ProjectManager = await import('./project-manager.mjs');
  const pm = new ProjectManager.ProjectManager();
  const registry = await pm.getProjectRegistry(resolve(projectRoot));

  const adapters = [];
  if (registry.lastAdapter) adapters.push(registry.lastAdapter);
  if (isAdapterHeadless('opencode')) adapters.push('opencode');
  if (isAdapterHeadless('claude')) adapters.push('claude');
  if (isAdapterHeadless('cursor')) adapters.push('cursor');

  return [...new Set(adapters)];
}
