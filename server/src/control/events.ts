/**
 * 原始上报事件的环形记录 —— 供控制台「Agent 数据」页排查用。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 为什么需要它：store 只保留「结论」，丢掉了「过程」
 *
 * store 里存的是每个会话的【当前状态】。当屏幕上的状态不符预期时，
 * 光看 store 无法回答最关键的那个问题：
 *
 *     是 agent 压根没上报？还是上报了但被适配器解析丢了？
 *
 * 这两种情况的排查方向完全相反（一个查 hook 配置，一个查适配器代码），
 * 而现有手段区分不了 —— PROBE=1 落盘是有的，但它要重启服务端才能开，
 * 且要去翻 jsonl 文件，属于「出了问题之后」才能用的工具。
 *
 * 这里在内存里【常驻】记录最近 N 条，代价极小（无磁盘 IO），
 * 但让「解析失败」这件事第一次变得【当场可见】：
 * 上报到了但 parsed=false，一眼就能定位到是适配器的问题。
 * ════════════════════════════════════════════════════════════════════════
 */

import type { AgentEvent } from '../../../shared/types.ts';

export interface RawEventRecord {
  seq: number;
  ts: number;
  /** URL 里的 agent 段，可能是非法值（正是要暴露的问题之一） */
  agent: string;
  /** 适配器是否成功解析出事件 */
  parsed: boolean;
  /** 解析失败的原因分类，便于一眼归因 */
  reason?: 'unknown-agent' | 'invalid-agent' | 'invalid-event' | 'agent-limit' | 'session-limit'
    | 'no-event' | 'error' | 'raw-format-deprecated' | `agent-mismatch:${string}`;
  /** 解析结果（成功时） */
  event?: Pick<AgentEvent, 'state' | 'sessionId' | 'cwd' | 'rawEvent'>;
  /** 原始 payload 的截断预览 —— 完整存会吃内存，且大多没必要 */
  preview: string;
}

/**
 * 保留条数。
 *
 * 200 的依据：hook 事件在 agent 忙时约每秒 1~3 条，200 条覆盖最近
 * 1~3 分钟，足够回溯「刚才那一下为什么没反应」。
 * 按预览 300 字节算约 60KB，可忽略。
 */
const MAX = 200;

/** 单条 payload 预览的最大长度。tool_input 可能有几十 KB，必须截断。 */
const PREVIEW_MAX = 300;

let seq = 0;
const buf: RawEventRecord[] = [];

function preview(raw: unknown): string {
  let s: string;
  try {
    s = typeof raw === 'string' ? raw : JSON.stringify(raw);
  } catch {
    // 循环引用等极端情况，不能让预览把上报流程搞崩
    s = String(raw);
  }
  s = s ?? '';
  return s.length > PREVIEW_MAX ? `${s.slice(0, PREVIEW_MAX)}…(${s.length}B)` : s;
}

/**
 * 记一条上报。
 *
 * ⚠️ 必须保证【绝不抛异常】—— 调用点在 ingest 的关键路径上，
 *    而 ingest 的第一原则是「无论 payload 多畸形都要快速返回 2xx」。
 *    一个记日志的辅助功能把 agent 拖慢是本末倒置。
 */
export function recordRaw(
  agent: string,
  raw: unknown,
  event: AgentEvent | null,
  reason?: RawEventRecord['reason'],
): void {
  try {
    buf.push({
      seq: ++seq,
      ts: Date.now(),
      agent,
      parsed: Boolean(event),
      // 解析成功也可能带标记（如 /ingest 的 agent-mismatch）；失败时无显式
      // reason 视为 no-event
      reason: event ? reason : (reason ?? 'no-event'),
      event: event
        ? {
            state: event.state,
            sessionId: event.sessionId,
            cwd: event.cwd,
            rawEvent: event.rawEvent,
          }
        : undefined,
      preview: preview(raw),
    });
    if (buf.length > MAX) buf.splice(0, buf.length - MAX);
  } catch {
    /* 记录失败绝不能影响上报主流程 */
  }
}

export function recentRaw(limit = 80): RawEventRecord[] {
  return buf.slice(-limit).reverse(); // 最新的在前
}

/** 统计概览：解析成功率是最有价值的单一指标。 */
export function rawStats(): {
  total: number;
  parsed: number;
  failed: number;
  byAgent: Record<string, { total: number; failed: number }>;
} {
  const byAgent: Record<string, { total: number; failed: number }> = Object.create(null);
  let parsed = 0;
  for (const r of buf) {
    byAgent[r.agent] ??= { total: 0, failed: 0 };
    const a = byAgent[r.agent];
    if (a) {
      a.total++;
      if (!r.parsed) a.failed++;
    }
    if (r.parsed) parsed++;
  }
  return { total: buf.length, parsed, failed: buf.length - parsed, byAgent };
}
