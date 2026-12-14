import type { FastifyInstance } from 'fastify';
import { recordRaw } from '../control/events.ts';
import { store } from '../store.ts';
import { cleanTitle, isAgentId } from '../../../shared/types.ts';
import { EVENT_PROTOCOL_VERSION } from '../../../shared/event-protocol.ts';

/** Metadata never creates sessions or changes state. A missing session must be retried. */
export function registerEnrich(app: FastifyInstance): void {
  app.post('/enrich', async (req, reply) => {
    const b = req.body as {
      deviceId?: unknown; agent?: unknown; sessionId?: unknown; title?: unknown; tokens?: unknown;
    } | undefined;
    const reject = (reason: string, retryable = false) => reply.code(202).send({
      protocolVersion: EVENT_PROTOCOL_VERSION, ok: false, accepted: false, reason, retryable,
    });
    if (!b || !isAgentId(b.agent)) return reject('invalid-agent');
    if (typeof b.sessionId !== 'string' || !b.sessionId.trim() || b.sessionId.length > 256) return reject('invalid-event');
    const title = cleanTitle(b.title);
    const tokens = typeof b.tokens === 'number' && Number.isFinite(b.tokens) && b.tokens >= 0 ? b.tokens : undefined;
    if (title === undefined && tokens === undefined) return reject('invalid-event');
    if (!store.hasSession(b.agent, b.sessionId)) return reject('missing-session', true);
    const applied = store.applyEnrich({
      agent: b.agent, sessionId: b.sessionId, title, tokens,
      deviceId: typeof b.deviceId === 'string' ? b.deviceId : undefined,
    });
    recordRaw(b.agent, b, {
      agent: b.agent, sessionId: b.sessionId, state: 'IDLE', ts: Date.now(), rawEvent: 'enrich',
    });
    return reply.code(202).send({ protocolVersion: EVENT_PROTOCOL_VERSION, ok: true, accepted: true, applied });
  });
}
