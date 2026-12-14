import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.ts';
import { recordRaw } from '../control/events.ts';
import { store } from '../store.ts';
import { receiveEvents } from '../receive-events.ts';
import { isAgentId } from '../../../shared/types.ts';
import { EVENT_PROTOCOL_VERSION } from '../../../shared/event-protocol.ts';

/**
 * Legacy URL alias for unified events. Native hook translation lives in collectors.
 * Agent IDs are validated by shape, never by the compiled built-in display list.
 */
async function writeProbe(agent: string, raw: unknown): Promise<void> {
  if (!config.probeEnabled) return;
  try {
    await mkdir(config.probeDir, { recursive: true });
    const line = JSON.stringify({ at: Date.now(), agent, raw }) + '\n';
    await appendFile(join(config.probeDir, `${agent}-raw.jsonl`), line, 'utf8');
  } catch {
    // Probe failures must not affect event admission.
  }
}

export function registerIngest(app: FastifyInstance): void {
  app.post<{ Params: { agent: string } }>('/ingest/:agent', async (req, reply) => {
    const agent = req.params.agent;
    if (!isAgentId(agent)) {
      recordRaw(agent, req.body, null, 'invalid-agent');
      const received = req.body && typeof req.body === 'object' && 'events' in req.body
        && Array.isArray(req.body.events) ? req.body.events.length : 1;
      return reply.code(202).send({
        protocolVersion: EVENT_PROTOCOL_VERSION, ok: received === 0, received, accepted: 0, applied: 0,
        rejected: Array.from({ length: received }, (_, index) => ({ index, reason: 'invalid-agent', retryable: false })),
      });
    }
    const raw = req.body;
    void writeProbe(agent, raw);
    // Body identity remains authoritative for compatibility with the legacy alias.
    const receipt = receiveEvents(raw);
    if (raw && typeof raw === 'object' && 'agent' in raw && raw.agent !== agent && isAgentId(raw.agent)) {
      recordRaw(agent, raw, null, `agent-mismatch:${raw.agent}`);
    }
    return reply.code(202).send(receipt);
  });

  app.post('/debug/reset', async (_req, reply) => {
    store.reset();
    return reply.send({ ok: true });
  });
}
