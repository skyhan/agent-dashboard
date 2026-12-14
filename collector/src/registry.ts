import type { AgentEvent, AgentId } from '../../shared/types.ts';

/**
 * 活跃会话注册表 + WAITING 观察表。
 *
 * registry 是 enricher 慢路径的工作面：enricher 每 2s 遍历这里的活跃会话，
 * 调 resolveTitle/resolveTokens，发现变化就推 /enrich。
 *
 * WAITING 观察表是 verifyWaiting 职责下放后的落点：任何 WAITING 且带
 * transcriptPath+toolUseId 的事件登记进来，enricher 每 tick 回查工具结果。
 * Claude 取消后回 IDLE；Codex 已答复后回 BUSY，回合终止才回 IDLE。
 * 中心搬到云端后读不到本机 transcript，这个回查只有 collector 能做。
 */

interface TrackedSession {
  agent: AgentId;
  sessionId: string;
  cwd?: string;
  /** 上次推给中心的 title/tokens，用来 diff 避免重复推 */
  lastTitle?: string;
  lastTokens?: number;
}

export interface WaitingWatch {
  agent: AgentId;
  sessionId: string;
  transcriptPath: string;
  toolUseId?: string;
  sinceMs: number;
}

export class Registry {
  private sessions = new Map<string, TrackedSession>();
  private waiting = new Map<string, WaitingWatch>();

  private key(agent: AgentId, sessionId: string): string {
    return `${agent}:${sessionId}`;
  }

  /** 登记/更新一个活跃会话（来自快路径事件）。cwd 首次写入后不再更新（与 store 的粘性一致）。 */
  track(agent: AgentId, sessionId: string, cwd?: string): void {
    const k = this.key(agent, sessionId);
    const prev = this.sessions.get(k);
    this.sessions.set(k, {
      agent,
      sessionId,
      // cwd 粘性：一旦确定不更新。会话归属目录在创建时就固定。
      cwd: prev?.cwd ?? cwd,
      lastTitle: prev?.lastTitle,
      lastTokens: prev?.lastTokens,
    });
  }

  /** 会话结束/移除时清理（ENDED 或被 sweep 兜底删除时）。 */
  untrack(agent: AgentId, sessionId: string): void {
    const k = this.key(agent, sessionId);
    this.sessions.delete(k);
    this.waiting.delete(k);
  }

  /** 取所有活跃会话，供 enricher 遍历。 */
  trackedSessions(): TrackedSession[] {
    return [...this.sessions.values()];
  }

  /** Codex PermissionRequest 没有 tool_use_id，也要观察后续回合终止/启动。 */
  updateWaiting(event: AgentEvent): void {
    if (event.state === 'WAITING' && event.transcriptPath && (event.toolUseId || event.agent === 'codex')) {
      this.watchWaiting(event.agent, event.sessionId, event.transcriptPath, event.toolUseId, event.ts);
    } else {
      this.unwatchWaiting(event.agent, event.sessionId);
    }
  }

  /** 登记 WAITING 观察项（emit 包装层在转发 WAITING 事件时调用）。 */
  watchWaiting(agent: AgentId, sessionId: string, transcriptPath: string, toolUseId: string | undefined, sinceMs = Date.now()): void {
    this.waiting.set(this.key(agent, sessionId), { agent, sessionId, transcriptPath, toolUseId, sinceMs });
  }

  /** I/O 返回后必须仍是同一份观察；新 hook 即使复用了 id 也不能被旧回查覆盖。 */
  isCurrentWaiting(watch: WaitingWatch): boolean {
    return this.waiting.get(this.key(watch.agent, watch.sessionId)) === watch;
  }

  /** 离开 WAITING 时移除观察（收到 IDLE/BUSY/ENDED 等）。 */
  unwatchWaiting(agent: AgentId, sessionId: string): void {
    this.waiting.delete(this.key(agent, sessionId));
  }

  /** 取所有待回查的 WAITING 项。 */
  waitingWatch(): WaitingWatch[] {
    return [...this.waiting.values()];
  }

  /** 记录已推给中心的 title/tokens，供下次 diff。 */
  rememberPushed(agent: AgentId, sessionId: string, title?: string, tokens?: number): void {
    const k = this.key(agent, sessionId);
    const prev = this.sessions.get(k);
    if (!prev) return;
    if (title !== undefined) prev.lastTitle = title;
    if (tokens !== undefined) prev.lastTokens = tokens;
  }

  /** 取上次推过的值（enricher 用来判断是否需要再推）。 */
  pushedOf(agent: AgentId, sessionId: string): { title?: string; tokens?: number } {
    const prev = this.sessions.get(this.key(agent, sessionId));
    return { title: prev?.lastTitle, tokens: prev?.lastTokens };
  }

  /**
   * 清空所有会话的「已推送」记录（title/tokens）。
   *
   * 中心重启后内存被清，collector 侧 rememberPushed 仍记着旧值，
   * enricher diff 会误判「没变化」而不重推 → 中心拿不到 title/tokens。
   * 重连时调用本方法，强制下个 tick 全量重推。
   * 会话本身仍在 tracked（不丢活跃状态），仅清富信息缓存。
   */
  resetPushed(): void {
    for (const s of this.sessions.values()) {
      s.lastTitle = undefined;
      s.lastTokens = undefined;
    }
  }
}
