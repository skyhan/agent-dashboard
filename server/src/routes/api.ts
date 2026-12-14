import type { FastifyInstance } from 'fastify';
import { store } from '../store.ts';
import { EVENT_PROTOCOL_VERSION } from '../../../shared/event-protocol.ts';

/** 面向 ESP32 与 Web 模拟器的读取接口 */
export function registerApi(app: FastifyInstance): void {
  /**
   * 给 ESP32 屏幕的主接口（会话维度）。契约见 docs/API.md。
   *
   * 为什么不是 /api/agents：屏幕按会话展开而非按 agent 聚合
   * （见 Phase 2 结论）。聚合视图拿不到会话标题与 detail，
   * 且排序语义相反，固件用它做不出已验收的界面。
   */
  app.get('/api/screen', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const now = Date.now();
    // title/tokens 由 collector 的 enricher 通过 /enrich 推送并存在 store 里，
    // 请求时直接用，不再现读 transcript（中心是纯状态机，不读本机文件）。
    return store.screen(store.sessionSnapshot(now), now);
  });

  /**
   * ⚠️ 兼容保留（agent 聚合维度）。新代码请用 /api/screen。
   *
   * 保留原因：Phase 0 起就存在，可能有既有消费方。
   * 它的排序用 STATE_PRIORITY（BUSY > WAITING），与屏幕所需相反。
   */
  app.get('/api/agents', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return store.compact();
  });

  /**
   * 给 Web 模拟器的完整快照（字段可读，含 detail）。
   *
   * 同时返回两个维度：
   *   - sessions：屏幕主视图用，已按优先级排好序，空闲 agent 不占位
   *   - agents：聚合视图，保留给既有消费方与调试对照
   */
  app.get('/api/snapshot', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const now = Date.now();
    // 同 /api/screen：title/tokens 来自 collector /enrich，不再现算。
    return { sessions: store.sessionSnapshot(now), agents: store.snapshot(now), ts: now };
  });

  /**
   * 诊断端点：中心当前汇聚的全部会话及按 Agent ID 动态统计的 counts。
   *
   * 不扫本机文件（中心是纯状态机）；不按内置产品过滤，包含运行中
   * 新接入的插件、collector backfill 与 hook 转发的会话（包括 IDLE）。
   */
  app.get('/api/diag/backfill', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const now = Date.now();
    const sessions = store.sessionSnapshot(now);
    const counts: Record<string, number> = Object.create(null);
    for (const s of sessions) counts[s.agent] = (counts[s.agent] ?? 0) + 1;
    return {
      found: sessions.length,
      counts,
      byAgent: counts, // 兼容旧消费方；与 counts 同源，不补固定产品零项。
      sessions: sessions.map((s) => ({
        agent: s.agent,
        label: s.label || s.agent,
        sessionId: s.sessionId,
        state: s.state,
        project: s.project,
        title: s.title,
        sinceSec: s.sinceSec,
      })),
    };
  });

  app.get('/health', async () => ({
    ok: true,
    uptime: Math.floor(process.uptime()),
    protocolVersion: EVENT_PROTOCOL_VERSION,
    capabilities: { dynamicAgents: true, eventReceipts: true },
  }));
}
