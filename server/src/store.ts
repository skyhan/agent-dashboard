import { EventEmitter } from 'node:events';
import { basename } from 'node:path';
import { config } from './config.ts';
import {
  AGENT_IDS,
  agentLabelOf,
  cleanAgentLabel,
  cleanTurnEnd,
  isAgentId,
  isAgentState,
  STATE_PRIORITY,
  compareForScreen,
  type AgentEvent,
  type AgentId,
  type AgentState,
  type AgentView,
  type CompactAgent,
  type CompactResponse,
  type ScreenResponse,
  type ScreenSortKey,
  type ScreenSession,
  type SessionState,
  type SessionView,
} from '../../shared/types.ts';

// 中心是纯状态机，不读本机文件。富信息（title/tokens）由 collector 的 enricher
// 通过 /enrich 推送（applyEnrich），WAITING 回查由 collector 的 enricher 承担。
// resolveTitle/resolveTokens/hasToolResult 已随采集职责搬到 collector。

/**
 * 内存状态存储。
 *
 * 刻意不做持久化——状态本身是瞬时的，重启后由 agent 的下一个事件重建即可。
 * 引入数据库只会增加复杂度而无收益。
 */
export const STORE_LIMITS = { agents: 128, sessionsPerAgent: 1000, sessions: 10000 } as const;

export type EventAcceptance =
  | { accepted: true; changed: boolean }
  | { accepted: false; reason: 'invalid-agent' | 'invalid-event' | 'agent-limit' | 'session-limit'; retryable: boolean };

export class AgentStore extends EventEmitter {
  /** agent -> sessionId -> 状态 */
  private sessions = new Map<AgentId, Map<string, SessionState>>();
  private labels = new Map<AgentId, string>();
  private lastSeen = new Map<AgentId, number>();
  private ended = new Map<string, { ts: number; at: number }>();
  private sweepTimer?: NodeJS.Timeout;

  constructor() {
    super();
    for (const id of AGENT_IDS) this.sessions.set(id, new Map());
  }

  /** Compatibility API: whether the accepted event changed visible state. */
  apply(event: AgentEvent): boolean {
    const result = this.receive(event);
    return result.accepted && result.changed;
  }

  /** Admission is separate from change detection: duplicate/stale events are not failures. */
  receive(event: AgentEvent): EventAcceptance {
    if (!isAgentId(event.agent)) return { accepted: false, reason: 'invalid-agent', retryable: false };
    if (typeof event.sessionId !== 'string' || !event.sessionId.trim() || event.sessionId.length > 256
      || !Number.isFinite(event.ts) || event.ts <= 0 || event.ts > 8.64e15
      || (event.state !== 'ENDED' && !isAgentState(event.state))) {
      return { accepted: false, reason: 'invalid-event', retryable: false };
    }
    const key = `${event.agent}:${event.sessionId}`;
    const ended = this.ended.get(key);
    if (ended && event.ts <= ended.ts) return { accepted: true, changed: false };
    let bucket = this.sessions.get(event.agent);
    const prev = bucket?.get(event.sessionId);
    const now = event.ts;
    const previousEventAt = prev?.eventAt ?? prev?.updatedAt;
    if (previousEventAt !== undefined && now < previousEventAt - 1000) return { accepted: true, changed: false };
    // Keep bounded terminal evidence even when the session was capacity-rejected.
    // Otherwise a later retry could resurrect it after ENDED was acknowledged.
    if (event.state === 'ENDED') {
      this.ended.delete(key);
      this.ended.set(key, { ts: now, at: Date.now() });
      if (this.ended.size > STORE_LIMITS.sessions) this.ended.delete(this.ended.keys().next().value!);
      if (!prev || !bucket) return { accepted: true, changed: false };
      bucket.delete(event.sessionId);
      this.lastSeen.set(event.agent, Date.now());
      this.emit('change', this.snapshot());
      return { accepted: true, changed: true };
    }
    if (!bucket && this.sessions.size >= STORE_LIMITS.agents) {
      return { accepted: false, reason: 'agent-limit', retryable: true };
    }
    if (!prev) {
      const count = [...this.sessions.values()].reduce((n, sessions) => n + sessions.size, 0);
      if ((bucket?.size ?? 0) >= STORE_LIMITS.sessionsPerAgent || count >= STORE_LIMITS.sessions) {
        return { accepted: false, reason: 'session-limit', retryable: true };
      }
    }
    if (!bucket) {
      bucket = new Map();
      this.sessions.set(event.agent, bucket);
    }
    this.lastSeen.set(event.agent, Date.now());

    const label = cleanAgentLabel(event.agentLabel);
    const labelChanged = label !== undefined && label !== this.labels.get(event.agent);
    if (labelChanged) this.labels.set(event.agent, label);
    const stateChanged = prev?.state !== event.state;
    const turnEnd = event.state === 'IDLE' && (previousEventAt === undefined || now >= previousEventAt)
      ? cleanTurnEnd(event.turnEnd) : undefined;
    const turnEndChanged = prev?.turnEnd?.id !== turnEnd?.id || prev?.turnEnd?.outcome !== turnEnd?.outcome;

    /**
     * cwd 一旦确定就【不再更新】——首次写入者胜。
     *
     * ⚠️ 2026-08-06 实测故障：Claude 的 hook payload 里 cwd 是「本条事件
     * 发生时的工作目录」，会跟着 Bash 里的 `cd` 跑。真实案例里一个属于
     * web-app 的会话，因为跑了
     *   `cd /Users/me/workspace/backend && git worktree add ...`
     * 导致 cwd 在两个目录间来回翻了 5 次，屏幕上的项目名跟着变成了
     * 另一个仓库（张冠李戴），几十秒后又自己变回来。
     *
     * 会话的归属目录在它创建时就固定了，本就不该变。所以这里只认第一次
     * 拿到的值；后续事件带来的 cwd 一律忽略。
     *
     * 副作用是可接受的：真正切目录的唯一途径是开新会话，而新会话有新的
     * sessionId，走的是另一条记录，不受此影响。
     *
     * 注：标题与用量的路径推导【不再依赖 cwd】（见 titles.ts 的
     * claudeTranscriptPath），这里兜住的是屏幕上显示的项目名。
     */
    bucket.set(event.sessionId, {
      sessionId: event.sessionId,
      state: event.state,
      turnEnd,
      cwd: prev?.cwd ?? event.cwd,
      // device 同样粘性：会话创建时由首条带 deviceId 的事件写入，之后不变
      // （会话归属机器本就不该变）。与 cwd 一样首次写入者胜。
      device: event.deviceId ?? prev?.device,
      // title 与 cwd 同样是「粘性」的：一次拿到就一直保留，不随状态变化清空。
      // detail 相反——它描述当前在做什么，状态一变就必须失效。
      title: event.title ?? prev?.title,
      detail: event.detail ?? (stateChanged ? undefined : prev?.detail),
      // tokens 同样粘性：事件里带了就保留。collector 的 /enrich 会持续刷新，
      // 事件里不带时不覆盖已有值。
      tokens: prev?.tokens,
      updatedAt: now,
      eventAt: Math.max(previousEventAt ?? now, now),
      // 状态未变则保留原 since，这样"已持续 5 分钟"是准确的
      since: stateChanged ? now : (prev?.since ?? now),
      // 仅 WAITING 携带回查线索；一旦离开 WAITING 就丢弃，
      // 避免陈旧路径被后续误用。
      transcriptPath: event.state === 'WAITING' ? event.transcriptPath : undefined,
      toolUseId: event.state === 'WAITING' ? event.toolUseId : undefined,
    });

    if (stateChanged || labelChanged || turnEndChanged) this.emit('change', this.snapshot());
    return { accepted: true, changed: stateChanged || labelChanged || turnEndChanged };
  }

  /**
   * TTL 衰减扫描。把长时间无更新的状态逐级降级。
   * 这是防止"agent 崩溃后屏幕永远绿灯"的关键机制。
   */
  sweep(now = Date.now()): boolean {
    let changed = false;

    for (const [, bucket] of this.sessions) {
      for (const [sid, s] of bucket) {
        const age = now - s.updatedAt;
        let next: AgentState | null = null;

        // BUSY/ERROR 超时直接落到 IDLE，【不再经过 WAITING】。
        // 重定义后 WAITING = 「agent 卡着等你回答」，是一个由明确信号
        // 触发的事实，不能靠「超时了」推断出来——否则一个跑太久的
        // npm install 会被误报成「在等你」，正是要消除的假警报。
        if (s.state === 'BUSY' && age > config.ttl.busyMs) next = 'IDLE';
        else if (s.state === 'ERROR' && age > config.ttl.errorMs) next = 'IDLE';
        // WAITING 超时 → 直接移除会话。
        //
        // ⚠️ 这里【曾经】是「刻意不衰减」，理由是 AskQuestion 挂起 20 分钟
        // 完全正常（人去开会了），降级等于在最需要提醒时关掉提醒。
        // 那个理由本身没错，但它默认了「总会有人来解除」——实测不成立：
        //
        //   - /debug/emit 造的会话没有 transcriptPath，collector 回查够不着；
        //   - 带 hook 的 agent 若在 WAITING 时进程被 kill，不发 SessionEnd，
        //     transcript 里那个 tool_use 也永远等不到结果。
        //
        // 两种情况都是【永久僵尸】，实测已卡住 17.5 小时占着屏幕。
        //
        // 取 idleMs（默认 16h）而非 waitingMs（15min）：十几个小时远超任何
        // 真实的「等你回答」，所以不会误杀正在等待的会话——原设计意图
        // 完整保留；它只兜底「再也不会有人来解除」的情况。
        else if (s.state === 'WAITING' && age > config.ttl.idleMs) {
          bucket.delete(sid);
          changed = true;
          continue;
        } else if (s.state === 'IDLE' && age > config.ttl.idleMs) {
          // 彻底过期，移除会话。agent 整体会回落到 OFFLINE。
          bucket.delete(sid);
          changed = true;
          continue;
        }

        if (next) {
          bucket.set(sid, { ...s, state: next, turnEnd: undefined, updatedAt: now, since: now });
          changed = true;
        }
      }
    }

    for (const [key, terminal] of this.ended) {
      if (now - terminal.at > config.ttl.idleMs) this.ended.delete(key);
    }
    // Reclaim empty dynamic entries so the registry stays bounded over long uptimes.
    for (const [id, bucket] of this.sessions) {
      if (bucket.size === 0 && !(AGENT_IDS as readonly string[]).includes(id)
        && now - (this.lastSeen.get(id) ?? 0) > config.ttl.idleMs) {
        this.sessions.delete(id);
        this.labels.delete(id);
        this.lastSeen.delete(id);
        changed = true;
      }
    }
    if (changed) this.emit('change', this.snapshot());
    return changed;
  }

  startSweeping(): void {
    if (this.sweepTimer) return;
    // 纯内存 TTL 扫描：遍历 sessions Map 检查 updatedAt，不读文件。
    // WAITING 回查（读 transcript）已搬到 collector 的 enricher，中心不做。
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, config.sweepIntervalMs);
    // 不阻止进程退出
    this.sweepTimer.unref?.();
  }

  stopSweeping(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /**
   * 把某个 agent 的多个会话聚合成一行视图。
   * 取优先级最高的状态——ERROR 优先于 BUSY，出问题必须第一时间可见。
   */
  private viewOf(id: AgentId, now: number): AgentView {
    const bucket = this.sessions.get(id)!;
    const list = [...bucket.values()];

    if (list.length === 0) {
      return {
        id,
        label: this.labels.get(id) ?? agentLabelOf(id),
        state: 'OFFLINE',
        sessionCount: 0,
        sinceSec: 0,
        updatedAt: 0,
      };
    }

    // 先按状态优先级，同优先级取最近更新的
    const top = list.reduce((a, b) => {
      const pa = STATE_PRIORITY[a.state];
      const pb = STATE_PRIORITY[b.state];
      if (pa !== pb) return pa > pb ? a : b;
      return a.updatedAt >= b.updatedAt ? a : b;
    });

    return {
      id,
      label: this.labels.get(id) ?? agentLabelOf(id),
      state: top.state,
      sessionCount: list.filter(
        (s) => s.state === 'BUSY' || s.state === 'WAITING' || s.state === 'ERROR',
      ).length,
      project: top.cwd ? basename(top.cwd) : undefined,
      detail: top.detail,
      sinceSec: Math.max(0, Math.floor((now - top.since) / 1000)),
      updatedAt: top.updatedAt,
    };
  }

  /** 完整快照，供 Web 模拟器与调试使用 */
  snapshot(now = Date.now()): AgentView[] {
    return [...this.sessions.keys()].map((id) => this.viewOf(id, now));
  }

  hasSession(agent: AgentId, sessionId: string): boolean {
    return this.sessions.get(agent)?.has(sessionId) ?? false;
  }

  /**
   * 合并 collector 推送上来的元数据（title / tokens），不动 state。
   *
   * 与 apply 的区别：apply 是「状态事件」，state 必填且可能改变状态机；
   * applyEnrich 是「元数据更新」，只刷新 title/tokens 这两个粘性展示字段。
   * 两条路径职责分明，避免把「状态」和「元数据」塞进同一个契约。
   *
   * 会话不存在则丢弃：collector 的 enricher 2s 轮推一次，
   * 下一轮该会话大概率已被 /events 建立起来，无需在此凭空创建。
   * （凭空创建会漏掉 state，store 会出现无状态的脏记录。）
   *
   * device 不由 enrich 处理：它由 apply 在会话创建时写入（取自
   * AgentEvent.deviceId），applyEnrich 经 { ...prev } 展开自动保留。
   * enrich 携带的 deviceId 字段保留在签名里仅为契约对称，此不读取。
   */
  applyEnrich(e: {
    deviceId?: string;
    agent: AgentId;
    sessionId: string;
    title?: string;
    tokens?: number;
  }): boolean {
    const bucket = this.sessions.get(e.agent);
    if (!bucket) return false;
    const prev = bucket.get(e.sessionId);
    if (!prev) return false;

    let changed = false;
    const next: SessionState = { ...prev };
    if (e.title !== undefined && e.title !== prev.title) {
      next.title = e.title;
      changed = true;
    }
    // tokens 用 !== undefined 判断：0 是合法值（会话刚开始）。
    if (e.tokens !== undefined && e.tokens !== prev.tokens) {
      next.tokens = e.tokens;
      changed = true;
    }
    if (!changed) return false;

    bucket.set(e.sessionId, next);
    this.emit('change', this.snapshot());
    return true;
  }

  /**
   * 会话维度快照：把所有 agent 的会话摊平成一张表，按屏幕优先级排序。
   * 空闲 agent 的 OFFLINE 会话不返回——屏幕上不画空位。
   *
   * 注意：只取非 OFFLINE 的会话。OFFLINE 是聚合层的空态，
   * 在 session 维度上不存在（没有会话就没有行）。
   */
  sessionSnapshot(now = Date.now()): SessionView[] {
    // 用精确的 since 排序，而不是取整后的 sinceSec，否则亚秒差的两行会随时间推移来回换位。
    const out: { key: ScreenSortKey; view: SessionView }[] = [];
    for (const [id, bucket] of this.sessions) {
      for (const s of bucket.values()) {
        if (s.state === 'OFFLINE') continue;
        out.push({ key: { state: s.state, since: s.since, agent: id, sessionId: s.sessionId }, view: {
          agent: id,
          label: this.labels.get(id) ?? agentLabelOf(id),
          short: id,
          sessionId: s.sessionId,
          state: s.state,
          ...(s.turnEnd ? { turnEnd: { ...s.turnEnd } } : {}),
          project: s.cwd ? basename(s.cwd) : undefined,
          title: s.title,
          detail: s.detail,
          // tokens 已在 SessionState 里（由 collector /enrich 推送）。
          // 用 !== undefined 语义：0 是合法值。
          tokens: s.tokens,
          device: s.device,
          sinceSec: Math.max(0, Math.floor((now - s.since) / 1000)),
          updatedAt: s.updatedAt,
        } });
      }
    }
    return out.sort((a, b) => compareForScreen(a.key, b.key)).map(e => e.view);
  }

  /** 精简响应，供 ESP32 使用。字段短、时间用秒。 */
  compact(now = Date.now()): CompactResponse {
    const agents: CompactAgent[] = this.snapshot(now)
      .sort((a, b) => STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state] || b.updatedAt - a.updatedAt)
      .slice(0, config.maxAgents)
      .map((v) => ({
        n: v.label,
        s: v.state,
        ...(v.project ? { p: v.project } : {}),
        c: v.sessionCount,
        t: v.sinceSec,
      }));
    return { agents, ts: Math.floor(now / 1000) };
  }

  /**
   * 会话维度精简响应，供 ESP32 屏幕使用。
   *
   * 接收已携带 title/tokens 的列表（由 collector /enrich 推送并存在 SessionState），
   * 本方法只做同步精简格式转换。
   *
   * 可选字段一律省略而非置 null：嵌入式端 containsKey() 判断比 isNull()
   * 更不易写错，且省字节。
   */
  screen(list: SessionView[], now = Date.now()): ScreenResponse {
    const s: ScreenSession[] = list.slice(0, config.maxSessions).map((v) => ({
      a: v.agent,
      st: v.state,
      u: v.sinceSec,
      ...(v.title ? { t: v.title } : {}),
      ...(v.project ? { p: v.project } : {}),
      ...(v.detail ? { d: v.detail } : {}),
      i: v.sessionId,
      // ⚠️ 用 !== undefined 而非真值判断：0 是合法值（会话刚开始），
      // 写成 `v.tokens ? …` 会把它当成「拿不到」而整个省略。
      ...(v.tokens !== undefined ? { k: v.tokens } : {}),
      ...(v.device ? { dv: v.device } : {}),
    }));
    // n 取裁剪【前】的长度——固件的「+N more」依赖它
    return { s, n: list.length, ts: Math.floor(now / 1000) };
  }

  /** 仅供测试与调试：清空所有状态 */
  reset(): void {
    this.sessions.clear();
    this.labels.clear();
    this.lastSeen.clear();
    this.ended.clear();
    for (const id of AGENT_IDS) this.sessions.set(id, new Map());
    this.emit('change', this.snapshot());
  }
}

export const store = new AgentStore();
