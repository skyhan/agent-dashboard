import { cleanAgentLabel, cleanTitle, cleanTurnEnd, isAgentId, isAgentState, type AgentEvent } from './types.ts';

export const EVENT_PROTOCOL_VERSION = 2;
export type RejectionReason = 'invalid-agent' | 'invalid-event' | 'agent-limit' | 'session-limit';
export interface EventReceipt {
  protocolVersion: 2;
  ok: boolean;
  received: number;
  accepted: number;
  applied: number;
  rejected: Array<{ index: number; reason: RejectionReason; retryable: boolean }>;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

/** Unified wire events only. Native hooks must be translated by the collector. */
export function decodeEvent(raw: unknown): { event: AgentEvent } | { reason: RejectionReason } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { reason: 'invalid-event' };
  const e = raw as Record<string, unknown>;
  if (!isAgentId(e.agent)) return { reason: 'invalid-agent' };
  if ((e.state !== 'ENDED' && !isAgentState(e.state))
    || typeof e.sessionId !== 'string' || !e.sessionId.trim() || e.sessionId.length > 256
    || (e.ts !== undefined && (typeof e.ts !== 'number' || !Number.isFinite(e.ts) || e.ts <= 0 || e.ts > 8.64e15))) {
    return { reason: 'invalid-event' };
  }
  const turnEnd = e.state === 'IDLE' ? cleanTurnEnd(e.turnEnd) : undefined;
  return { event: {
    agent: e.agent, agentLabel: cleanAgentLabel(e.agentLabel),
    sessionId: e.sessionId, state: e.state, ts: typeof e.ts === 'number' ? e.ts : Date.now(),
    cwd: text(e.cwd, 8192), title: cleanTitle(e.title), detail: text(e.detail, 512),
    rawEvent: text(e.rawEvent, 128) ?? 'forwarded', transcriptPath: text(e.transcriptPath, 8192),
    toolUseId: text(e.toolUseId, 256), deviceId: text(e.deviceId, 128),
    ...(turnEnd ? { turnEnd } : {}),
  } };
}

/** Validate a v2 receipt before dropping any queued events. */
export function parseEventReceipt(raw: unknown, expected: number): EventReceipt | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as EventReceipt;
  if (r.protocolVersion !== EVENT_PROTOCOL_VERSION || r.received !== expected
    || !Number.isInteger(r.accepted) || r.accepted < 0 || r.accepted > expected
    || !Number.isInteger(r.applied) || r.applied < 0 || r.applied > r.accepted
    || !Array.isArray(r.rejected) || r.rejected.length !== expected - r.accepted
    || r.ok !== (r.rejected.length === 0)) return undefined;
  const indices = new Set<number>();
  for (const item of r.rejected) {
    if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= expected
      || indices.has(item.index) || typeof item.reason !== 'string' || typeof item.retryable !== 'boolean') return undefined;
    indices.add(item.index);
  }
  return r;
}
