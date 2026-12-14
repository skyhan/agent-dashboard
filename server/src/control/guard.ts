/**
 * 控制类接口的「只允许本机」守卫。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 为什么控制接口必须比读接口更严
 *
 * 服务端默认 `host: 0.0.0.0`（config.ts），这是 ESP32 跨设备取数的硬性要求。
 * 读接口在这个前提下最坏是「泄漏会话标题」——难受但不致命。
 *
 * 而控制接口能做的事完全不是一个量级：
 *   · POST /api/control/flash/erase  → 整片擦除板子的 flash
 *   · POST /api/control/bridge/start → 在你的 Mac 上 spawn 一个进程
 *
 * 如果沿用「读接口那套 token 可选」的逻辑，那么在【默认配置下】
 * （AUTH_TOKEN 未设置 = 开箱即用的绝大多数情况），同一个咖啡厅 Wi-Fi 里
 * 任何人 curl 一下就能擦掉你的板子。这不是「防误入」能兜住的风险等级。
 *
 * 所以这里不做成「可选的加固」，而是【结构性限制】：
 * 控制接口只认本机来源，与 AUTH_TOKEN 配没配无关。
 * 用户想放开也没有开关 —— 需要远程控制的话应该走 SSH，
 * 而不是把这个口子开在一个明文 HTTP 服务上。
 *
 * ⚠️ 它挡的是「网络上的其他机器」，不挡「本机上的其他程序」。
 * ════════════════════════════════════════════════════════════════════════
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * 本机回环地址的几种写法，全都要认。
 *
 * ★ 为什么不是简单比较 `=== '127.0.0.1'`：
 *   Node 在双栈（IPv6）环境下，来自 127.0.0.1 的连接在 req.ip 里
 *   经常表现为 IPv4-mapped IPv6 形式 `::ffff:127.0.0.1`，
 *   而浏览器访问 `localhost` 时又可能解析到纯 IPv6 的 `::1`。
 *   只判一种写法的话，会出现「Chrome 打开 localhost 能用、
 *   Safari 打开 127.0.0.1 却 403」这种莫名其妙的现象。
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isLoopback(ip: string | undefined): boolean {
  if (!ip) return false;
  if (LOOPBACK.has(ip)) return true;
  // 整个 127.0.0.0/8 都是回环，不止 .0.1
  if (ip.startsWith('127.')) return true;
  if (ip.startsWith('::ffff:127.')) return true;
  return false;
}

/**
 * 校验请求是否来自本机；不是则直接回 403 并返回 true（表示已拦截）。
 *
 * 设计成「返回是否已拦截」而不是抛异常，是为了让路由处理器里
 * `if (denyRemote(req, reply)) return;` 一行搞定，不用包 try/catch。
 *
 * ⚠️ 绝对不能改成信任 X-Forwarded-For 之类的头 —— 那个头客户端可随意
 *    伪造，除非前面确实有可信反代（本项目没有）。用 req.ip
 *    （来自 TCP 连接本身）才是唯一可靠的来源。
 */
export function denyRemote(req: FastifyRequest, reply: FastifyReply): boolean {
  if (isLoopback(req.ip)) return false;

  req.log.warn(
    { ip: req.ip, url: req.url },
    '控制接口拒绝非本机请求（控制类操作仅限 localhost）',
  );
  void reply.code(403).send({
    error: 'forbidden',
    detail: '控制类接口仅允许本机访问。请在运行服务端的机器上打开控制台。',
  });
  return true;
}
