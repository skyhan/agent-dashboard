import type { AgentEvent } from './types.ts';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const MAX_SESSIONS = 1000;

function text(value: unknown, max = 256): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    ? value
    : undefined;
}

interface TrackedSession {
  event: AgentEvent;
  questions: Map<string, string>;
  permissions: Set<string>;
  anonymousNotifications: number;
  questionCalls: Set<string>;
  waitingAt?: number;
}

/** WorkBuddy 5.4.7 hooks. Stop may resume the agent; only FinalStop ends a turn. */
export class WorkbuddyTracker {
  private readonly sessions = new Map<string, TrackedSession>();

  parse(raw: unknown, now = Date.now()): AgentEvent | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const p = raw as Record<string, unknown>;
    const name = text(p.hook_event_name);
    const sessionId = text(p.session_id);
    if (!name || !sessionId || !SESSION_ID.test(sessionId)) return null;

    // agent_id is a storage identity, not a reliable child flag. Use the child transcript layout.
    const transcript = text(p.transcript_path, 8192)?.replace(/\\/g, '/');
    if (transcript && /\/subagents\/agent-[^/]+\.jsonl$/.test(transcript)) return null;
    if (text(p.parent_session_id)) return null;

    const previous = this.sessions.get(sessionId);
    const questions = new Map(previous?.questions);
    const permissions = new Set(previous?.permissions);
    const questionCalls = new Set(previous?.questionCalls);
    let anonymousNotifications = previous?.anonymousNotifications ?? 0;
    let state: AgentEvent['state'];
    let detail: string | undefined;
    const tool = text(p.tool_name);
    const toolId = text(p.tool_use_id);

    switch (name) {
      case 'SessionStart':
        // Resume/compaction must not reset a running turn or a pending question.
        if (previous) return null;
        state = 'IDLE';
        break;
      case 'UserPromptSubmit':
        questions.clear();
        permissions.clear();
        questionCalls.clear();
        anonymousNotifications = 0;
        state = 'BUSY';
        break;
      case 'PreToolUse':
        if (!tool) return null;
        if (ASK_TOOLS.has(tool) && (!toolId || !questionCalls.has(toolId))) {
          // Desktop shows an ID-less notification first; Pre arrives after the answer.
          // Transfer one earlier notification to this call, never clear parallel waits.
          if (toolId) {
            if (anonymousNotifications > 0) anonymousNotifications--;
            questionCalls.add(toolId);
          }
          questions.set(toolId ?? tool, tool);
        }
        state = questions.size || permissions.size || anonymousNotifications ? 'WAITING' : 'BUSY';
        detail = tool;
        break;
      case 'PostToolUse':
      case 'PostToolUseFailure':
        if (!tool) return null;
        // A name-only completion cannot identify a pending parallel call.
        // Uncorrelated waits stay pending until a new turn or a terminal signal.
        if (toolId) {
          questions.delete(toolId);
          permissions.delete(toolId);
        }
        state = questions.size || permissions.size || anonymousNotifications ? 'WAITING' : 'BUSY';
        detail = tool;
        break;
      case 'PermissionRequest':
        permissions.add(toolId ?? tool ?? '*');
        state = 'WAITING';
        detail = '等待授权';
        break;
      case 'Notification':
        if (p.notification_type !== 'permission_prompt') return null;
        if (toolId || tool) permissions.add(toolId ?? tool!);
        else anonymousNotifications++;
        state = 'WAITING';
        detail = '等待授权';
        break;
      case 'FinalStop':
        if (p.final_stop_reason === 'failed') {
          state = 'ERROR';
          detail = 'WorkBuddy run failed';
        } else if (p.final_stop_reason === 'completed' || p.final_stop_reason === 'cancelled'
          || p.final_stop_reason === 'interrupted') {
          state = 'IDLE';
        } else {
          return null;
        }
        questions.clear();
        permissions.clear();
        questionCalls.clear();
        anonymousNotifications = 0;
        break;
      case 'SessionEnd':
        state = 'ENDED';
        break;
      default:
        return null;
    }

    if (state === 'WAITING') detail = questions.size ? '等待回答' : '等待授权';
    const event: AgentEvent = {
      agent: 'workbuddy', sessionId, state,
      cwd: text(p.cwd, 4096) ?? previous?.event.cwd,
      detail, ts: now, rawEvent: name,
      ...(name === 'FinalStop' && p.final_stop_reason === 'completed'
        ? { turnEnd: { id: `FinalStop:${text(p.turn_id, 220) ?? now}`, outcome: 'completed' as const } } : {}),
    };
    if (state === 'ENDED') this.sessions.delete(sessionId);
    else {
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, {
        event, questions, permissions, anonymousNotifications, questionCalls,
        waitingAt: state === 'WAITING' ? previous?.waitingAt ?? now : undefined,
      });
      if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    }
    return event;
  }

  active(): AgentEvent[] {
    return [...this.sessions.values()].map((s) => s.event)
      .filter((e) => e.state === 'BUSY' || e.state === 'WAITING');
  }

  isCurrent(event: AgentEvent): boolean {
    return this.sessions.get(event.sessionId)?.event === event;
  }

  /** Async reconciliation must not overwrite a hook received while reading the file. */
  reconcile(previous: AgentEvent, state: 'IDLE' | 'ERROR', ts: number): AgentEvent | null {
    if (!this.isCurrent(previous)) return null;
    const event: AgentEvent = {
      ...previous, state, ts, detail: state === 'ERROR' ? 'WorkBuddy run failed' : undefined,
      rawEvent: 'workbuddy:reconcile', turnEnd: undefined,
    };
    this.sessions.set(previous.sessionId, {
      event, questions: new Map(), permissions: new Set(),
      anonymousNotifications: 0, questionCalls: new Set(),
    });
    return event;
  }

  resolveTools(previous: AgentEvent, results: Array<{ callId: string; timestamp: number }>): AgentEvent | null {
    const current = this.sessions.get(previous.sessionId);
    if (!current || current.event !== previous || previous.state !== 'WAITING') return null;
    let at = 0;
    for (const result of results) {
      if (result.timestamp <= (current.waitingAt ?? previous.ts)) continue;
      const question = current.questions.delete(result.callId);
      const permission = current.permissions.delete(result.callId);
      if (question || permission) at = Math.max(at, result.timestamp);
    }
    if (!at || current.questions.size || current.permissions.size || current.anonymousNotifications) return null;
    const event: AgentEvent = { ...previous, state: 'BUSY', detail: undefined,
      // Other hooks may already have advanced the center's timestamp while waiting.
      ts: Math.max(previous.ts, at), rawEvent: 'workbuddy:tool-result' };
    current.event = event;
    current.waitingAt = undefined;
    return event;
  }

  clear(): void { this.sessions.clear(); }
}

/** Stateless convenience parser; the collector uses one tracker for the whole stream. */
export function parseWorkbuddyEvent(raw: unknown): AgentEvent | null {
  return new WorkbuddyTracker().parse(raw);
}
