/**
 * 控制台的写接口。
 *
 * ⚠️ 本文件所有路由都必须过 denyRemote() —— 它们能重启服务、暴露本机状态。
 *    新增路由时【第一行】就写守卫，别放到参数校验后面：
 *    校验逻辑本身可能有副作用，也可能通过报错信息泄漏本机状态。
 *
 * ★ 串口桥接与固件烧录已迁至 collector（见 docs/DEPLOYMENT.md），server 端
 *   不再保留这两组路由与子进程托管，也不再依赖 serialport。
 */

import type { FastifyInstance } from 'fastify';
import { denyRemote } from '../control/guard.ts';
import { restartService } from '../control/restart.ts';
import { collectSysInfo } from '../control/sysinfo.ts';

export function registerControl(app: FastifyInstance): void {
  /* ─────────────────────── 服务端自身 ─────────────────────── */

  app.get('/api/control/sysinfo', async (req, reply) => {
    if (denyRemote(req, reply)) return;
    return collectSysInfo();
  });

  /**
   * 重启服务。
   *
   * ★ 这个接口的响应语义与其他接口【不同】：
   *   200 只表示「已受理，即将重启」，不代表重启成功 ——
   *   因为服务端活不到那一刻（见 restart.ts 开头）。
   *   重启是否真的成功，由前端轮询 /health 自己判定。
   */
  app.post('/api/control/restart', async (req, reply) => {
    if (denyRemote(req, reply)) return;

    const b = req.body as { rebuild?: unknown } | undefined;
    const rebuild = b?.rebuild === true;

    const r = await restartService(rebuild);
    if (!r.ok) {
      // 409 = 未装服务 / 编译失败
      return reply.code(409).send({ error: r.error, buildOutput: r.buildOutput });
    }
    return { ok: true, rebuilt: r.rebuilt, buildOutput: r.buildOutput };
  });
}
