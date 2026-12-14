import { decodeEvent, EVENT_PROTOCOL_VERSION, type EventReceipt } from '../../shared/event-protocol.ts';
import { recordRaw } from './control/events.ts';
import { store } from './store.ts';

/** Synchronous, bounded in-memory admission; no disk/network work delays the ACK. */
export function receiveEvents(body: unknown): EventReceipt {
  const events = body && typeof body === 'object' && 'events' in body
    ? (Array.isArray(body.events) ? body.events : [undefined])
    : [body];
  const receipt: EventReceipt = {
    protocolVersion: EVENT_PROTOCOL_VERSION, ok: true,
    received: events.length, accepted: 0, applied: 0, rejected: [],
  };
  for (const [index, raw] of events.entries()) {
    const decoded = decodeEvent(raw);
    if ('reason' in decoded) {
      receipt.rejected.push({ index, reason: decoded.reason, retryable: false });
      const agent = raw && typeof raw.agent === 'string' ? raw.agent.slice(0, 48) : 'unknown';
      recordRaw(agent, raw, null, decoded.reason);
      continue;
    }
    const result = store.receive(decoded.event);
    if (!result.accepted) {
      receipt.rejected.push({ index, reason: result.reason, retryable: result.retryable });
      recordRaw(decoded.event.agent, raw, null, result.reason);
    } else {
      receipt.accepted++;
      if (result.changed) receipt.applied++;
      recordRaw(decoded.event.agent, raw, decoded.event);
    }
  }
  receipt.ok = receipt.rejected.length === 0;
  return receipt;
}
