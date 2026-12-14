import { resolveTitle } from '../../shared/titles.ts';
import { resolveTokens } from '../../shared/tokens.ts';
import { codexWaitingState, hasToolResult } from '../../shared/verify-waiting.ts';
import type { AgentEvent, AgentId } from '../../shared/types.ts';
import type { Registry, WaitingWatch } from './registry.ts';
import type { CollectorConfig } from './config.ts';

/**
 * 慢路径：enrichment + WAITING 回查。
 *
 * ══ enrichment（title / tokens）══
 * 每 2s 遍历 registry 的活跃会话，调 resolveTitle/resolveTokens。
 * 带 mtime 短路（shared 里已实现）：transcript 没动过就完全不读。
 * 发现 title 或 tokens 变了，推一条 /enrich 给中心。
 *
 * 这条路径读磁盘，但只在 2s 节奏上，开销和改造前中心端 withTitles 一模一样，
 * 只是搬了位置——中心搬到云端读不到本机文件，富信息采集必须下放到 collector。
 *
 * ══ WAITING 回查 ══
 * Claude 匹配 tool_use_id 解除 ESC 取消的等待；Codex 按 call_id 匹配
 * function_call_output/custom_tool_call_output，已答复回 BUSY，回合终止回 IDLE。
 * I/O 完成后确认观察未被新 hook 替换，再走快路径转发中心。
 *
 * 解决问询取消/已答复但后续 hook 缺失时屏幕卡 WAITING。
 * 中心搬到云端后 verifyWaiting 失效，秒级解除职责移交 collector。
 */

const ENRICH_INTERVAL_MS = 2_000;

export interface EnricherDeps {
  cfg: CollectorConfig;
  registry: Registry;
  /** emit IDLE/BUSY 解除事件（走快路径转发中心 /events） */
  emit: (event: AgentEvent) => void;
  /**
   * 推元数据更新给中心 /enrich。
   *
   * 返回是否送达。enricher 据此决定是否 rememberPushed：
   * 没送达就不记，下个 tick 会重新 diff 并重推（因为 pushedOf 仍是旧值）。
   * 这是 /enrich 与 /events 的关键区别——/events 有 forwarder 的离线队列兜底，
   * /enrich 是 fire-and-forget，只能靠「不确认就重试」保证最终一致。
   */
  pushEnrich: (e: { agent: AgentId; sessionId: string; title?: string; tokens?: number }) => Promise<boolean>;
  log: { warn: (m: string) => void; info: (m: string) => void };
}

export interface Enricher {
  start(): void;
  stop(): void;
}

type WaitingResolver = (watch: WaitingWatch) => Promise<'BUSY' | 'IDLE' | undefined>;

async function resolveWaiting(w: WaitingWatch): Promise<'BUSY' | 'IDLE' | undefined> {
  if (w.agent === 'codex') return codexWaitingState(w.transcriptPath, w.toolUseId, w.sinceMs);
  return w.toolUseId && await hasToolResult(w.transcriptPath, w.toolUseId) ? 'IDLE' : undefined;
}

/** Shared tick implementation with an injectable reader for deterministic race tests. */
export async function reconcileWaiting(
  deps: Pick<EnricherDeps, 'registry' | 'emit'>,
  resolve: WaitingResolver = resolveWaiting,
  stopped: () => boolean = () => false,
): Promise<void> {
  await Promise.all(deps.registry.waitingWatch().map(async (w) => {
    const state = await resolve(w);
    // A newly timestamped fallback would beat newer hooks at the center. Guard here,
    // after disk I/O, rather than relying on the center's timestamp tolerance.
    if (!state || stopped() || !deps.registry.isCurrentWaiting(w)) return;
    deps.registry.unwatchWaiting(w.agent, w.sessionId);
    deps.emit({
      agent: w.agent,
      sessionId: w.sessionId,
      state,
      ts: Date.now(),
      rawEvent: 'waiting-resolved',
    });
  }));
}

export function createEnricher(deps: EnricherDeps): Enricher {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      await enrichSessions();
      await checkWaiting();
    } catch (err) {
      deps.log.warn(`enricher tick 异常：${String(err)}`);
    } finally {
      if (!stopped) {
        timer = setTimeout(() => void tick(), ENRICH_INTERVAL_MS);
        timer.unref?.();
      }
    }
  }

  async function enrichSessions(): Promise<void> {
    const sessions = deps.registry.trackedSessions();
    if (sessions.length === 0) return;

    await Promise.all(
      sessions.map(async (s) => {
        const cwd = s.cwd;
        let title: string | undefined;
        let tokens: number | undefined;

        // title / tokens 各自独立 try（数据源不同，一侧失败不连累另一侧）
        try {
          title = await resolveTitle(s.agent, s.sessionId, cwd);
        } catch {
          /* 保持 undefined */
        }
        try {
          const usage = await resolveTokens(s.agent, s.sessionId, cwd);
          tokens = usage?.used;
        } catch {
          /* 保持 undefined */
        }

        const pushed = deps.registry.pushedOf(s.agent, s.sessionId);
        const titleChanged = title !== undefined && title !== pushed.title;
        const tokensChanged = tokens !== undefined && tokens !== pushed.tokens;

        if (!titleChanged && !tokensChanged) return;

        // 没送达就不 rememberPushed：下个 tick pushedOf 仍是旧值，
        // diff 会再次判定为「变了」并重推。只有确认送达才记下，避免丢更新。
        const ok = await deps.pushEnrich({ agent: s.agent, sessionId: s.sessionId, title, tokens });
        if (ok) deps.registry.rememberPushed(s.agent, s.sessionId, title, tokens);
      }),
    );
  }

  async function checkWaiting(): Promise<void> {
    await reconcileWaiting(deps, undefined, () => stopped);
  }

  return {
    start(): void {
      void tick();
    },
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
