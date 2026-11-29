import { authMiddleware, requestToken, verifyToken } from '../lib/auth.mjs';
import { asyncHandler, AppError } from '../lib/route-utils.mjs';
import { validateBody, z } from '../lib/validate.mjs';
import { prepare } from '../db/connection.mjs';

const PromptSchema = z.object({
  agentId: z.string().min(1),
  text: z.string().min(1).max(20000),
  delivery: z.enum(['steer', 'queue']).optional(),
  reason: z.string().max(120).optional(),
});

const InterruptSchema = z.object({
  agentId: z.string().min(1),
  reason: z.string().max(120).optional(),
});

const ConfigSchema = z.object({
  mode: z.enum(['observe', 'assist', 'intercept']).optional(),
  pollMs: z.number().int().min(1000).max(3600000).optional(),
  stallMs: z.number().int().min(1000).optional(),
  burnTokens: z.number().int().min(1).optional(),
  longRunMs: z.number().int().min(1000).optional(),
  cooldownMs: z.number().int().min(1000).optional(),
  autoActionSeverity: z.enum(['warning', 'critical']).optional(),
  includeSubagents: z.boolean().optional(),
});

export function registerFleetControlRoutes(app, control) {
  // SSE must be registered before any parameterised route. EventSource cannot
  // send headers, so ?token= accepts either the API key or a valid JWT.
  app.get('/api/v1/fleet-control/events', (req, res) => {
    const token = requestToken(req);
    const apiKey = process.env.NOKTA_API_KEY;
    const validJwt = token ? verifyToken(token) : null;
    const user = validJwt
      ? prepare('SELECT id, email, name, role, tier FROM users WHERE id = ?').get(validJwt.sub)
      : null;
    if (!(token && token === apiKey) && !user) {
      return res.status(401).json({ error: 'Authentication required', status: 401 });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const send = (event, data) => {
      if (!res.closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('fleet:snapshot', control.snapshot());
    const onEvent = (payload) => send(payload?.type || 'fleet:event', payload);
    control.on('fleet:event', onEvent);
    req.on('close', () => control.off('fleet:event', onEvent));
  });

  app.get(
    '/api/v1/fleet-control/agents',
    authMiddleware(),
    asyncHandler(async (req, res) => {
      if (req.query.refresh === 'true') await control.refresh();
      res.json(control.snapshot());
    }),
  );

  app.get(
    '/api/v1/fleet-control/status',
    authMiddleware(),
    asyncHandler(async (_req, res) => {
      res.json({
        ok: control.snapshot().ok,
        serviceUrl: control.client.baseUrl,
        lastPoll: control.lastPoll,
        counts: {
          agents: control.agents.length,
          running: control.agents.filter((a) => a.state === 'running').length,
          alerts: control.alerts.length,
          actions: control.actions.length,
        },
      });
    }),
  );

  app.post(
    '/api/v1/fleet-control/refresh',
    authMiddleware(),
    asyncHandler(async (_req, res) => {
      res.json(await control.refresh());
    }),
  );

  app.post(
    '/api/v1/fleet-control/prompt',
    authMiddleware(),
    validateBody(PromptSchema),
    asyncHandler(async (req, res) => {
      try {
        const { agentId, text, delivery, reason } = req.body;
        res.json(await control.prompt({ agentId, text, delivery, reason }));
      } catch (err) {
        if (err.status === 404) throw new AppError(`Agent ${req.body.agentId} not found`, 404);
        throw err;
      }
    }),
  );

  app.post(
    '/api/v1/fleet-control/interrupt',
    authMiddleware(),
    validateBody(InterruptSchema),
    asyncHandler(async (req, res) => {
      try {
        const { agentId, reason } = req.body;
        res.json(await control.interrupt({ agentId, reason }));
      } catch (err) {
        if (err.status === 404) throw new AppError(`Agent ${req.body.agentId} not found`, 404);
        throw err;
      }
    }),
  );

  app.get(
    '/api/v1/fleet-control/config',
    authMiddleware(),
    asyncHandler(async (_req, res) => {
      res.json(control.getConfig());
    }),
  );

  app.patch(
    '/api/v1/fleet-control/config',
    authMiddleware(),
    validateBody(ConfigSchema),
    asyncHandler(async (req, res) => {
      const config = control.setConfig(req.body);
      await control.persist();
      res.json(config);
    }),
  );
}
