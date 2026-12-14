/**
 * 极简 Token 鉴权。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 这道防护能挡什么、不能挡什么 —— 先说清楚，免得误以为安全了
 *
 * 服务端默认监听 0.0.0.0（ESP32 要跨设备取数，绑 127.0.0.1 板子就连不上），
 * 而 /api/snapshot 会返回【会话标题】（你的 prompt 原文）与 **cwd**（目录名）。
 * 在公共 Wi-Fi 下，这等于对同网段广播你在做什么项目。
 *
 * 加上 token 后，「顺手扫到 8787 端口就能看你在干嘛」这条路被堵住了。
 *
 * ⚠️ 但它【不是】安全边界：
 *   · 明文 HTTP，token 在网线上裸奔，同网段抓包即可获取
 *   · 无重放保护、无过期机制
 *   · 局域网内的主动攻击者依然拿得到
 *
 * 定位是「防误入」而非「防攻击」。真要严防：HOST=127.0.0.1 只跑模拟器，
 * 或用防火墙限制来源网段。把 token 加长到 64 位也改变不了上面三条。
 * ════════════════════════════════════════════════════════════════════════
 */

import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.ts';

/**
 * 免鉴权路径。
 *
 * ★ /health 必须豁免：它是【存活探测】，被 install-systemd.sh 的安装后检查、
 *   scripts/agent-dashboard status 以及 launchd 排障用。让它要 token 的话，
 *   「服务是否活着」与「token 配得对不对」两个问题会纠缠在一起 ——
 *   健康检查返回 401 时，你分不清是服务挂了还是配置错了。
 *   它只返回 {ok, uptime}，不含任何会话信息，公开无代价。
 * /session-view.js 仅含纯绘图函数，公开它可避免静态资源 URL 传播 token。
 */
const PUBLIC_PATHS = new Set(['/health', '/session-view.js']);

/**
 * 从请求里取 token。三种写法都认，按常见程度排序：
 *
 *   1. Authorization: Bearer <token>   —— 标准做法，脚本/curl 用
 *   2. X-Auth-Token: <token>           —— ESP32 用（省掉拼 "Bearer " 的字符串操作）
 *   3. ?token=<token>                  —— 浏览器直接开模拟器用
 *
 * ★ 为什么一定要支持 query 参数：Web 模拟器是【纯静态页面】，
 *   浏览器地址栏敲不出自定义 header。没有这条路，开了 token 后
 *   模拟器就彻底打不开了 —— 而模拟器是改 UI 的唯一权威（见 DEVELOPMENT.md）。
 *
 *   代价是 token 会出现在浏览器历史与服务端访问日志里。局域网自用场景下
 *   可接受；介意的话用 HOST=127.0.0.1 且不设 token。
 */
function extractToken(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();

  const header = req.headers['x-auth-token'];
  if (typeof header === 'string' && header) return header.trim();

  const q = (req.query as Record<string, unknown> | undefined)?.token;
  if (typeof q === 'string' && q) return q.trim();

  return undefined;
}

/**
 * 定长时间比较，避免通过响应耗时逐字节爆破 token。
 *
 * ⚠️ timingSafeEqual 要求两个 Buffer【长度相同】，否则直接抛异常 ——
 *    而「长度不等」本身就是不匹配，先判长度即可。
 *    长度会泄漏（本来就能从 token 长度推断），但内容不会。
 */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * 注册鉴权钩子。未配置 AUTH_TOKEN 时【完全不注册】，零开销、零行为变化。
 */
export function registerAuth(app: FastifyInstance): void {
  const expected = config.authToken;

  if (!expected) {
    app.log.warn('未设置 AUTH_TOKEN，接口无鉴权（局域网内任何人可读会话标题与目录名）');
    return;
  }

  // 太短的 token 等于没有。不阻断启动（用户可能就想要个形式上的开关），
  // 但必须明确警告 —— 静默接受一个 3 位 token 会给人虚假的安全感。
  if (expected.length < 8) {
    app.log.warn(`AUTH_TOKEN 仅 ${expected.length} 位，过短易被暴力枚举，建议 ≥16 位`);
  }

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    // 只豁免精确路径；页面本体和 API 仍需凭据，不按扩展名放行。
    // 注意用 req.url 会带上 query string，必须先切掉再比对。
    const path = req.url.split('?')[0] ?? req.url;
    if (PUBLIC_PATHS.has(path)) return;

    const got = extractToken(req);
    if (got && safeEqual(got, expected)) return;

    /* ── 401 的两个特殊处理 ────────────────────────────────────────────
     *
     * ① 必须带 WWW-Authenticate。curl / 浏览器据此知道该带凭据，
     *    否则只看到一个光秃秃的 401，不知道要怎么补救。
     *
     * ② 日志【只打一次同类告警】不现实，但要足够醒目：
     *    最容易出问题的场景是「服务端设了 token，hook 脚本没同步」——
     *    此时 agent 事件全部被拒，屏幕一片 OFFLINE，而 hook 端因为
     *    设计上吞掉所有错误（见 report-event.sh），完全不会报错。
     *    故障只在服务端这行日志里可见，必须写清楚是谁被拒了。
     */
    reply.header('WWW-Authenticate', 'Bearer realm="agent-dashboard"');
    req.log.warn(
      { url: req.url, ip: req.ip, hasToken: Boolean(got) },
      got ? '鉴权失败：token 不匹配' : '鉴权失败：请求未携带 token',
    );
    return reply.code(401).send({ error: 'unauthorized' });
  });

  app.log.info('已启用 Token 鉴权（仅 /health、/session-view.js 公开）');
}
