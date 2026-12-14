import type { FastifyInstance } from 'fastify';
import { collectorRegistry, type HeartbeatBody } from '../collector-registry.ts';
import { store } from '../store.ts';

/**
 * collector presence 通道：心跳上报 + 在线 collector 列表。
 *
 * /heartbeat 替代了旧 forwarder 里 GET /health 的探测，一次请求同时承担：
 *   - collector 上报自己的存在与元数据（deviceId / agents / port…）；
 *   - 中心返回 {ok, uptime}，collector 据 uptime 回退判定中心是否重启
 *     （见 collector forwarder.ts 的 triggerReconnect）。
 *
 * 鉴权与 /events 同口径（Bearer token），不像 /health 免鉴权——这是
 * collector 专属内部通道，不是公共存活探针。/health 仍保留给安装器与
 * 外部监控用。
 */
export function registerCollectors(app: FastifyInstance): void {
  /**
   * collector → 中心的心跳。
   *
   * body 校验只卡 deviceId——这是唯一必填项，缺失说明请求不是合法 collector
   * 心跳。其余字段缺失时 registry 保留旧值，故不强校验。
   */
  app.post('/heartbeat', async (req, reply) => {
    const body = req.body as Partial<HeartbeatBody> | undefined;
    if (!body || typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return reply.code(400).send({ error: 'missing deviceId' });
    }
    collectorRegistry.beat({
      deviceId: body.deviceId,
      startedAt: typeof body.startedAt === 'number' ? body.startedAt : undefined,
      port: typeof body.port === 'number' ? body.port : undefined,
      centerUrl: typeof body.centerUrl === 'string' ? body.centerUrl : undefined,
      agents: Array.isArray(body.agents) ? body.agents : undefined,
    });
    return { ok: true, uptime: Math.floor(process.uptime()) };
  });

  /**
   * 列出当前已知 collector 及在线状态，并 join store 算每个设备最近一次
   * 事件上报时间——区分「心跳活着」与「真在产出事件」两个维度。
   *
   * 这正是此前缺失的能力：心跳活着但 lastEventAgeSec 很久没动，说明 collector
   * 在线但那台机器没在跑 agent；心跳超期（status=stale）说明通信异常。
   */
  app.get('/api/collectors', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const now = Date.now();
    const collectors = collectorRegistry.list(now);

    // 把 store 的会话按 device 聚合：取每个 device 的最近 updatedAt + 会话数。
    const sessions = store.sessionSnapshot(now);
    const lastEventByDev = new Map<string, number>();
    const countByDev = new Map<string, number>();
    for (const s of sessions) {
      if (!s.device) continue;
      countByDev.set(s.device, (countByDev.get(s.device) ?? 0) + 1);
      const prev = lastEventByDev.get(s.device);
      if (prev === undefined || s.updatedAt > prev) lastEventByDev.set(s.device, s.updatedAt);
    }

    return {
      collectors: collectors.map((c) => {
        const lastEventAt = lastEventByDev.get(c.deviceId) ?? null;
        return {
          ...c,
          lastEventAt,
          lastEventAgeSec: lastEventAt !== null ? Math.floor((now - lastEventAt) / 1000) : null,
          sessionCount: countByDev.get(c.deviceId) ?? 0,
        };
      }),
      ts: now,
    };
  });
}
