import { access, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkbuddyTracker } from '../../../shared/workbuddy.ts';
import { readWorkbuddySession, workbuddyConfigDir, workbuddySessionFile } from '../../../shared/workbuddy-sessions.ts';
import type { AgentPlugin, AgentPluginContext } from './types.ts';

/** Hooks drive state; bounded transcript reads only recover missed terminal notifications. */
export class WorkBuddyPlugin implements AgentPlugin {
  readonly id = 'workbuddy' as const;
  readonly label = 'WorkBuddy';
  readonly mode = 'push' as const;
  private readonly tracker = new WorkbuddyTracker();
  private timer?: ReturnType<typeof setInterval>;
  private generation = 0;
  private readonly seenProcesses = new Set<string>();

  async discover(): Promise<boolean> {
    try {
      await access(workbuddyConfigDir());
      return true;
    } catch { return false; }
  }

  start(ctx: AgentPluginContext): void {
    this.stop();
    const generation = this.generation;
    ctx.registerIngest(this.id, (raw) => {
      const event = this.tracker.parse(raw);
      if (event && (event.rawEvent === 'UserPromptSubmit'
        || event.state === 'IDLE' || event.state === 'ERROR' || event.state === 'ENDED')) {
        this.seenProcesses.delete(event.sessionId);
      }
      return event;
    });
    let checking = false;
    this.timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void this.reconcile(ctx, generation).catch((error: unknown) => {
        ctx.log.warn(`WorkBuddy 状态回查失败（已忽略）：${String(error)}`);
      }).finally(() => { checking = false; });
    }, 2000);
    this.timer.unref();
  }

  private async reconcile(ctx: AgentPluginContext, generation: number): Promise<void> {
    const active = this.tracker.active();
    const activeIds = new Set(active.map((event) => event.sessionId));
    for (const sessionId of this.seenProcesses) {
      if (!activeIds.has(sessionId)) this.seenProcesses.delete(sessionId);
    }
    if (!active.length) return;
    const live = await this.liveSessions();
    if (generation !== this.generation) return;
    for (const event of active) {
      if (!this.tracker.isCurrent(event)) continue;
      if (live?.has(event.sessionId)) this.seenProcesses.add(event.sessionId);
      const file = await workbuddySessionFile(event.sessionId, event.cwd);
      const snapshot = file ? await readWorkbuddySession(file) : undefined;
      if (generation !== this.generation) return;
      if (!this.tracker.isCurrent(event)) continue;
      // Only a newer terminal message can clear WAITING. Old completed turns cannot.
      const completed = snapshot?.terminalAtMs !== undefined && snapshot.terminalAtMs > event.ts;
      const exited = live !== undefined && this.seenProcesses.has(event.sessionId)
        && !live.has(event.sessionId);
      const expired = Date.now() - event.ts > ctx.scan.recentWindowMs;
      if (completed || exited || expired) {
        const next = this.tracker.reconcile(event,
          completed && snapshot?.state === 'ERROR' ? 'ERROR' : 'IDLE',
          completed ? snapshot!.terminalAtMs! : Date.now());
        if (next) {
          this.seenProcesses.delete(event.sessionId);
          ctx.emit(next);
        }
      } else if (snapshot?.toolResults) {
        const next = this.tracker.resolveTools(event, snapshot.toolResults);
        if (next) ctx.emit(next);
      }
    }
  }

  /** A live worker can be idle: use process registration only to confirm an observed exit. */
  private async liveSessions(): Promise<Set<string> | undefined> {
    const root = join(workbuddyConfigDir(), 'sessions');
    try {
      const ids = new Set<string>();
      for (const name of await readdir(root)) {
        if (!/^\d+\.json$/.test(name)) continue;
        try {
          const p = JSON.parse(await readFile(join(root, name), 'utf8')) as Record<string, unknown>;
          if (typeof p.sessionId !== 'string' || typeof p.pid !== 'number'
            || !Number.isSafeInteger(p.pid) || p.pid <= 0) continue;
          try { process.kill(p.pid, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
            // EPERM and other transient errors do not prove the process is gone.
          }
          ids.add(p.sessionId);
        } catch {
          // A worker can rewrite its registration in place. Do not infer exit from a partial read.
          return undefined;
        }
      }
      return ids;
    } catch { return undefined; }
  }

  stop(): void {
    this.generation++;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.tracker.clear();
    this.seenProcesses.clear();
  }
}
