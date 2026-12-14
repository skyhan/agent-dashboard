import { get as httpGet, type ClientRequest, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import { isAgentId, STATE_PRIORITY } from '../../../shared/types.ts';

export type PetScope = 'local' | 'all';
export type PetConnection = 'connecting' | 'online' | 'offline';
export interface PetSession {
  key: string;
  agent: string;
  label: string;
  title: string;
  detail: string;
  device: string;
  project?: string;
  tokens?: number;
  sinceAt?: number;
  updatedAt?: number;
  turnEnd?: { id: string; outcome: 'completed' | 'ended' };
  state: 'BUSY' | 'WAITING' | 'ERROR' | 'IDLE';
}
export interface PetCompletion {
  id: string;
  key: string;
  title: string;
  outcome: 'completed' | 'ended';
}
export interface PetSnapshot {
  connection: PetConnection;
  state: 'BUSY' | 'WAITING' | 'ERROR' | 'IDLE' | 'OFFLINE';
  scope: PetScope;
  deviceId: string;
  total: number;
  activeCount: number;
  counts: { busy: number; waiting: number; error: number; idle: number };
  sessions: PetSession[];
  completions?: PetCompletion[];
}

type Config = { centerUrl: string; token: string; deviceId: string; scope: PetScope };
type Timer = ReturnType<typeof setTimeout>;
const RESPONSE_TIMEOUT_MS = 10_000;
const FIRST_SNAPSHOT_TIMEOUT_MS = 10_000;
// The center sends a comment heartbeat every 20 seconds, even with no state changes.
const SILENCE_TIMEOUT_MS = 45_000;
const COALESCE_MS = 150;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
// Reject oversized frames as a whole; never publish a silently truncated session list.
const MAX_FRAME_CHARS = 2 * 1024 * 1024;
const MAX_ID_LENGTH = 256;
const CONTROLS = /[\u0000-\u001f\u007f]/;

function later(fn: () => void, ms: number): Timer {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function identity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
    && value.trim().length > 0 && !CONTROLS.test(value);
}

function text(value: unknown, limit: number): string {
  return typeof value === 'string'
    ? value.slice(0, limit).replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
    : '';
}

function readSessions(value: unknown, config: Config, previous: Map<string, PetSession>): Map<string, PetSession> | null {
  if (!record(value) || !Array.isArray(value.sessions)) return null;
  const sessions = new Map<string, PetSession>();
  const now = Date.now();
  const numeric = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  let validRows = 0;
  for (const row of value.sessions) {
    if (!record(row) || !isAgentId(row.agent) || !identity(row.sessionId)) continue;
    const state = row.state;
    if (state !== 'BUSY' && state !== 'WAITING' && state !== 'ERROR' && state !== 'IDLE' && state !== 'OFFLINE') continue;
    const device = row.device ?? '';
    if (device !== '' && !identity(device)) continue;
    validRows++;
    const key = JSON.stringify([row.agent, device, row.sessionId]);
    if (state === 'OFFLINE') { sessions.delete(key); continue; }
    if (config.scope === 'local' && (!config.deviceId || device !== config.deviceId)) continue;
    const prev = previous.get(key);
    const sinceAt = prev?.state === state && prev.sinceAt !== undefined ? prev.sinceAt
      : numeric(row.sinceSec) ? now - Math.min(row.sinceSec, now / 1000) * 1000 : undefined;
    sessions.set(key, {
      key, agent: row.agent, device, state,
      label: text(row.label, 64) || row.agent,
      title: text(row.title, 160),
      project: text(row.project, 160),
      detail: text(row.detail, 320),
      ...(numeric(row.tokens) ? { tokens: row.tokens } : {}),
      ...(numeric(row.updatedAt) ? { updatedAt: row.updatedAt } : {}),
      ...(sinceAt !== undefined ? { sinceAt } : {}),
      ...(state === 'IDLE' && record(row.turnEnd) && identity(row.turnEnd.id)
        && (row.turnEnd.outcome === 'completed' || row.turnEnd.outcome === 'ended')
        ? { turnEnd: { id: row.turnEnd.id, outcome: row.turnEnd.outcome } } : {}),
    });
  }
  // A genuine empty list (or a list filtered by scope) is valid, malformed rows alone are not.
  return value.sessions.length > 0 && validRows === 0 ? null : sessions;
}

function sameSessions(a: Map<string, PetSession>, b: Map<string, PetSession>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, row] of a) {
    const other = b.get(key);
    if (!other || row.state !== other.state || row.label !== other.label
      || row.title !== other.title || row.detail !== other.detail || row.project !== other.project
      || row.tokens !== other.tokens || row.sinceAt !== other.sinceAt || row.updatedAt !== other.updatedAt
      || row.turnEnd?.id !== other.turnEnd?.id || row.turnEnd?.outcome !== other.turnEnd?.outcome) return false;
  }
  return true;
}

export class PetStateBridge {
  private config?: Config;
  private connection: PetConnection = 'offline';
  private sessions = new Map<string, PetSession>();
  private generation = 0;
  private release?: () => void;
  private retryTimer?: Timer;
  private publishTimer?: Timer;
  private retryMs = RETRY_MIN_MS;
  private lastSignature = '';
  private activeTurns = new Set<string>();
  private lastTurnEnds = new Map<string, string>();
  private completions: PetCompletion[] = [];
  private completionSequence = 0;

  constructor(private readonly onSnapshot: (s: PetSnapshot) => void) {}

  private observeCompletions(next: Map<string, PetSession>): void {
    for (const key of this.activeTurns) if (!next.has(key)) this.activeTurns.delete(key);
    for (const key of this.lastTurnEnds.keys()) if (!next.has(key)) this.lastTurnEnds.delete(key);
    for (const [key, row] of next) {
      if (row.state === 'BUSY') this.activeTurns.add(key);
      else if (row.state === 'ERROR') this.activeTurns.delete(key);
      else if (row.turnEnd) {
        if (this.connection === 'online' && this.activeTurns.has(key)
          && row.turnEnd.id !== this.lastTurnEnds.get(key)) {
          this.completions.push({ id: String(++this.completionSequence), key,
            title: row.title || row.project || row.label, outcome: row.turnEnd.outcome });
          this.activeTurns.delete(key);
        }
        // Preserve deduplication through the next BUSY frame and metadata updates.
        this.lastTurnEnds.set(key, row.turnEnd.id);
      }
    }
  }

  start(config: { centerUrl: string; token: string; deviceId: string; scope: PetScope }): void {
    this.stop();
    const current = { ...config };
    this.config = current;
    this.retryMs = RETRY_MIN_MS;
    this.connection = 'connecting';
    let url: URL;
    try {
      if ((current.scope !== 'local' && current.scope !== 'all')
        || (current.deviceId !== '' && !identity(current.deviceId))
        || typeof current.centerUrl !== 'string' || current.centerUrl.length > 4096
        || typeof current.token !== 'string' || current.token.length > 8192 || CONTROLS.test(current.token)) throw new Error('Invalid config');
      url = new URL(current.centerUrl);
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) throw new Error('Invalid center URL');
      // Tokens are only carried in the Authorization header, never in URLs or snapshots.
      url = new URL('/stream', url);
    } catch {
      this.connection = 'offline';
      current.scope = current.scope === 'all' ? 'all' : 'local';
      current.deviceId = identity(current.deviceId) ? current.deviceId : '';
      this.publish();
      return;
    }
    this.publish();
    if (this.config === current) this.connect(url, current);
  }

  stop(): void {
    this.generation++;
    this.config = undefined;
    clearTimeout(this.retryTimer);
    clearTimeout(this.publishTimer);
    this.retryTimer = undefined;
    this.publishTimer = undefined;
    const release = this.release;
    this.release = undefined;
    release?.();
    this.sessions.clear();
    this.activeTurns.clear();
    this.lastTurnEnds.clear();
    this.completions = [];
    this.connection = 'offline';
    this.lastSignature = '';
  }

  private publish(): void {
    const config = this.config;
    if (!config) return;
    const sessions = [...this.sessions.values()].sort((a, b) =>
      STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state] || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    ).map(row => ({ ...row }));
    const counts = { busy: 0, waiting: 0, error: 0, idle: 0 };
    for (const row of sessions) {
      switch (row.state) {
        case 'BUSY': counts.busy++; break;
        case 'WAITING': counts.waiting++; break;
        case 'ERROR': counts.error++; break;
        case 'IDLE': counts.idle++; break;
      }
    }
    const snapshot: PetSnapshot = {
      connection: this.connection,
      state: this.connection === 'online' ? sessions[0]?.state ?? 'IDLE' : 'OFFLINE',
      scope: config.scope, deviceId: config.deviceId,
      total: sessions.length, activeCount: counts.busy + counts.waiting + counts.error,
      counts, sessions,
      ...(this.completions.length ? { completions: this.completions.map(e => ({ ...e })) } : {}),
    };
    // Trim only after copying every pending event into the delivered snapshot.
    // A >64-event burst must not lose events before its first publication.
    this.completions = this.completions.slice(-64);
    const signature = JSON.stringify(snapshot);
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    this.onSnapshot(snapshot);
  }

  private connect(url: URL, config: Config): void {
    const generation = this.generation;
    let alive = true;
    let request: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    let responseTimer: Timer | undefined;
    let firstTimer: Timer | undefined;
    let silenceTimer: Timer | undefined;
    let line = '', event = '', skipLF = false, frameSize = 0;
    let data: string[] = [];
    const decoder = new StringDecoder('utf8');
    const current = (): boolean => alive && this.generation === generation && this.config === config;
    const cleanup = (): void => {
      alive = false;
      clearTimeout(responseTimer);
      clearTimeout(firstTimer);
      clearTimeout(silenceTimer);
      line = ''; data = []; event = '';
      response?.destroy();
      request?.destroy();
    };
    this.release = cleanup;
    const fail = (): void => {
      if (!current()) return;
      cleanup();
      this.release = undefined;
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
      this.sessions.clear();
      this.activeTurns.clear();
      this.lastTurnEnds.clear();
      this.completions = [];
      this.connection = 'offline';
      const delay = this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
      this.retryTimer = later(() => {
        this.retryTimer = undefined;
        if (this.generation === generation && this.config === config) this.connect(url, config);
      }, delay);
      // Retry attempts stay offline until a valid snapshot arrives, avoiding status flicker.
      this.publish();
    };
    const accept = (payload: unknown): void => {
      const next = readSessions(payload, config, this.sessions);
      if (!next) { fail(); return; }
      clearTimeout(firstTimer);
      firstTimer = undefined;
      this.retryMs = RETRY_MIN_MS;
      if (this.connection === 'online' && sameSessions(this.sessions, next)) return;
      const initial = this.connection !== 'online';
      const completionSequence = this.completionSequence;
      this.observeCompletions(next);
      this.sessions = next;
      this.connection = 'online';
      // Baselines and terminal evidence are immediate. Only ordinary state churn is coalesced;
      // a transport close in the next 150ms must not discard a received completion.
      if (initial || completionSequence !== this.completionSequence) {
        clearTimeout(this.publishTimer);
        this.publishTimer = undefined;
        this.publish();
        return;
      }
      if (this.publishTimer === undefined) {
        this.publishTimer = later(() => {
          this.publishTimer = undefined;
          if (current()) this.publish();
        }, COALESCE_MS);
      }
    };
    const finishLine = (): void => {
      const value = line;
      line = '';
      if (value === '') {
        const payload = data.join('\n');
        const dispatch = data.length > 0 && (event === '' || event === 'message' || event === 'snapshot');
        data = []; event = ''; frameSize = 0;
        if (dispatch) {
          let parsed: unknown;
          try { parsed = JSON.parse(payload); } catch { fail(); return; }
          accept(parsed);
        }
        return;
      }
      frameSize += value.length + 1;
      if (frameSize > MAX_FRAME_CHARS) { fail(); return; }
      if (value.startsWith(':')) return;
      const colon = value.indexOf(':');
      const field = colon < 0 ? value : value.slice(0, colon);
      let content = colon < 0 ? '' : value.slice(colon + 1);
      if (content.startsWith(' ')) content = content.slice(1);
      if (field === 'data') data.push(content);
      else if (field === 'event') event = content;
    };
    const append = (fragment: string): boolean => {
      if (frameSize + line.length + fragment.length > MAX_FRAME_CHARS) { fail(); return false; }
      line += fragment;
      return true;
    };
    const receive = (chunk: Buffer): void => {
      if (!current()) return;
      clearTimeout(silenceTimer);
      silenceTimer = later(fail, SILENCE_TIMEOUT_MS);
      const value = decoder.write(chunk);
      let start = 0;
      for (let i = 0; i < value.length && current(); i++) {
        const code = value.charCodeAt(i);
        if (skipLF) {
          skipLF = false;
          if (code === 10) { start = i + 1; continue; }
        }
        if (code !== 10 && code !== 13) continue;
        if (!append(value.slice(start, i))) return;
        finishLine();
        start = i + 1;
        skipLF = code === 13;
      }
      if (current()) append(value.slice(start));
    };

    responseTimer = later(fail, RESPONSE_TIMEOUT_MS);
    try {
      const get = url.protocol === 'https:' ? httpsGet : httpGet;
      request = get(url, {
        agent: false,
        headers: { Accept: 'text/event-stream', ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}) },
      }, incoming => {
        // Even an already cancelled request can deliver a late response/error.
        incoming.on('error', fail);
        if (!current()) { incoming.destroy(); return; }
        response = incoming;
        clearTimeout(responseTimer);
        const type = incoming.headers['content-type'];
        // node:http does not follow redirects; reject every non-200 response explicitly.
        if (incoming.statusCode !== 200 || typeof type !== 'string' || !/^text\/event-stream(?:\s*;|$)/i.test(type.trim())) {
          fail(); return;
        }
        firstTimer = later(fail, FIRST_SNAPSHOT_TIMEOUT_MS);
        silenceTimer = later(fail, SILENCE_TIMEOUT_MS);
        incoming.on('data', receive);
        incoming.on('end', fail);
        incoming.on('aborted', fail);
        incoming.on('close', fail);
      });
      request.on('error', fail);
      request.on('close', fail);
    } catch {
      fail();
    }
  }
}
