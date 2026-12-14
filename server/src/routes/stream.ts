import type { FastifyInstance } from 'fastify';
import { store } from '../store.ts';
import type { AgentView } from '../../../shared/types.ts';

/**
 * SSE 推送，供 Web 模拟器实时更新。
 *
 * 为什么模拟器用 SSE 而 ESP32 用轮询：浏览器端要的是即时反馈（调 UI 时
 * 状态变化要马上看到），而 ESP32 上维持长连接会增加内存与重连复杂度，
 * 3-5 秒轮询对物理仪表盘完全够用。
 */
export function registerStream(app: FastifyInstance): void {
  app.get('/stream', (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // sessions 直接取 store 快照——title/tokens 由 collector 的 /enrich 推送并
    // 存在 store 里，不再现读 transcript（中心是纯状态机，不读本机文件）。
    const send = (agents: AgentView[]): void => {
      const sessions = store.sessionSnapshot();
      reply.raw.write(`data: ${JSON.stringify({ sessions, agents, ts: Date.now() })}\n\n`);
    };

    // 立即推一次当前状态，避免页面打开后空白等到下次变化
    send(store.snapshot());

    const onChange = (agents: AgentView[]): void => send(agents);
    store.on('change', onChange);

    // 心跳，防止中间代理掐断空闲连接
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {
        /* noop */
      }
    }, 20_000);
    heartbeat.unref?.();

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      store.off('change', onChange);
    });
  });
}
