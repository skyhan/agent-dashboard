/**
 * 「服务端自身」页的数据源（云端版）：运行状态 + 配置。
 *
 * ★ 与 control/sysinfo.ts 的区别：那个是【本机硬件】版（launchd / 板子 /
 *   mDNS），整组挂在 registerControl 门控下——云端 controlEnabled=false 时不
 *   注册、/api/control/sysinfo 直接 404，导致云端看板「服务端」页长期 NotFound。
 *   而其中真正属于云端 server 自己的（进程 / 监听鉴权 / TTL / 上限）被一起
 *   连坐了。
 *
 *   本端点拆出来常驻注册（不经控制门、token 鉴权、不 denyRemote），只返回
 *   云端 server 自身的可移植字段。本机硬件半边（板子 / launchd / mDNS / LAN
 *   取数）属于 collector 设备页，不在这里。
 */

import { networkInterfaces } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.ts';

/**
 * 本机网卡 IPv4 地址。云端 VPS 上就是它的对外/内网地址——collector 通过
 * centerUrl 连进来时确认「中心到底绑在哪个 IP」用。
 */
function lanAddresses(): string[] {
  const out: string[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push(`${name}: ${a.address}`);
    }
  }
  return out;
}

export async function collectSysInfo(): Promise<Record<string, unknown>> {
  return {
    process: {
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      node: process.version,
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      cwd: process.cwd(),
    },
    config: {
      port: config.port,
      host: config.host,
      // ⚠️ 只报告「有没有设」，绝不回传 token 本身——这个响应会进浏览器
      //    历史和 devtools，把令牌明文放进来等于白设。
      authEnabled: Boolean(config.authToken),
      authTokenLength: config.authToken.length,
      probeEnabled: config.probeEnabled,
      maxAgents: config.maxAgents,
      maxSessions: config.maxSessions,
      ttl: {
        busySec: config.ttl.busyMs / 1000,
        idleSec: config.ttl.idleMs / 1000,
        errorSec: config.ttl.errorMs / 1000,
      },
      sweepIntervalMs: config.sweepIntervalMs,
    },
    network: {
      lan: lanAddresses(),
      hint:
        config.host === '0.0.0.0'
          ? '监听所有网卡：collector 通过 centerUrl 连接本中心。'
          : '仅监听本机：collector 无法连入，仅本机访问。',
    },
  };
}

export function registerSysInfo(app: FastifyInstance): void {
  app.get('/api/sysinfo', async () => collectSysInfo());
}
