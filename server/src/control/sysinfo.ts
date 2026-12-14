/**
 * 「服务端自身」页的数据源：运行状态、配置、launchd。
 *
 * ★ 存在意义：这些信息目前散落在几个地方 —— `scripts/agent-dashboard status`
 *   看服务、`dns-sd -B` 看 mDNS。排查一个「屏幕没数据」的问题要在终端里
 *   敲几条命令，还得记得住。汇总到一页后，多数问题一眼就能定位到是哪一环断了。
 */

import { exec } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { config } from '../config.ts';
import { MDNS_SERVICE_TYPE, mdnsActive } from '../mdns.ts';
// ★ 板子探测（findBoard）已随串口桥接迁至 collector，server 端不再探测 USB。

const execAsync = promisify(exec);

const LAUNCHD_LABEL = 'io.github.skyhan.agent-dashboard';

/**
 * 本机在局域网里的 IPv4 地址 —— 固件配 SERVER_BASE_URL 兜底时要用。
 *
 * mDNS 查不到时（跨 VLAN、AP 客户端隔离）用户就得手动填这个 IP，
 * 而「我这台机器在局域网里是多少」本身就是个需要查的事。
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

/**
 * launchd 服务状态。
 *
 * ★ 注意区分两件事：「本进程」和「launchd 托管的服务」不一定是同一个。
 *   开发时 pnpm dev 跑的是前台进程，launchd 那个可能同时也在跑
 *   （端口冲突会让后起的那个起不来）。所以这里如实报告 launchd 的
 *   看法，并把当前进程 pid 一起给出来供对照 —— pid 不一致就说明
 *   你正在看的这个服务【不是】launchd 那个。
 */
async function launchdStatus(): Promise<{
  installed: boolean;
  pid?: number;
  lastExitCode?: number;
  isThisProcess?: boolean;
  raw?: string;
}> {
  try {
    const { stdout } = await execAsync(
      `launchctl print gui/$(id -u)/${LAUNCHD_LABEL} 2>/dev/null`,
      { timeout: 3000 },
    );
    const pid = /\bpid = (\d+)/.exec(stdout)?.[1];
    const exitCode = /last exit code = (\d+)/.exec(stdout)?.[1];
    const parsedPid = pid ? Number(pid) : undefined;
    return {
      installed: true,
      pid: parsedPid,
      lastExitCode: exitCode ? Number(exitCode) : undefined,
      isThisProcess: parsedPid === process.pid,
    };
  } catch {
    // 非零退出 = 服务未安装/未加载。这是正常情况（开发模式），不是错误
    return { installed: false };
  }
}

export async function collectSysInfo(): Promise<Record<string, unknown>> {
  const launchd = await launchdStatus();

  return {
    process: {
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      node: process.version,
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      execPath: process.execPath,
      cwd: process.cwd(),
    },
    config: {
      port: config.port,
      host: config.host,
      // ⚠️ 只报告「有没有设」，绝不回传 token 本身。这个响应会进浏览器
      //    历史和 devtools，把令牌明文放进来等于白设。
      authEnabled: Boolean(config.authToken),
      authTokenLength: config.authToken.length,
      mdnsEnabled: config.mdnsEnabled,
      mdnsName: config.mdnsName,
      mdnsServiceType: `_${MDNS_SERVICE_TYPE}._tcp`,
      mdnsActive: mdnsActive(),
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
          ? '监听所有网卡：局域网内可访问（ESP32 取数需要）。控制类接口已限制为仅本机。'
          : '仅监听本机：ESP32 无法取数，只能用模拟器。',
    },
    launchd: { label: LAUNCHD_LABEL, ...launchd },
  };
}
