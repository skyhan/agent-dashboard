import type { FastifyInstance } from 'fastify';
import { recentRaw, rawStats } from '../control/events.ts';
import { store } from '../store.ts';
import { receiveEvents } from '../receive-events.ts';
import { decodeEvent } from '../../../shared/event-protocol.ts';
import { AGENT_STATES, type AgentEvent } from '../../../shared/types.ts';

/**
 * /events receives collector-translated events, never native hooks.
 * Admission is synchronous and memory-only; 202 includes accepted/applied/rejected
 * so a successful HTTP request can no longer conceal rejected agent events.
 * /ingest remains a compatibility alias for the same unified protocol.
 */
export function registerEvents(app: FastifyInstance): void {
  app.post('/events', async (req, reply) => {
    return reply.code(202).send(receiveEvents(req.body));
  });

  /** Manual events use the same validation, dynamic registration and limits. */
  app.post('/debug/emit', async (req, reply) => {
    const b = req.body as Partial<AgentEvent> | undefined;
    const decoded = decodeEvent({ ...b, sessionId: b?.sessionId || 'debug', ts: Date.now(), rawEvent: 'debug' });
    if ('reason' in decoded) {
      return reply.code(400).send({
        error: `need { agent, state, sessionId?, cwd? }; state must be one of ${AGENT_STATES.join('|')}`,
      });
    }
    const result = store.receive(decoded.event);
    if (!result.accepted) return reply.code(429).send({ ok: false, reason: result.reason });
    return reply.send({ ok: true, snapshot: store.snapshot() });
  });

  /** Read-only diagnostics remain available when cloud control routes are disabled. */
  app.get('/api/raw', async (req) => {
    const q = req.query as Record<string, unknown> | undefined;
    const limitRaw = typeof q?.limit === 'string' ? Number(q.limit) : 80;
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 80;
    return { stats: rawStats(), events: recentRaw(limit) };
  });
}
