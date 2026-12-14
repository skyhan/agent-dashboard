/**
 * 「本机状态」页的数据源：collector 运行状态 + 板子 + 网卡 + 扫描配置 + launchd。
 *
 * ★ 与云端 server 的 /api/sysinfo 的分工：那个只返回「中心 server 自身」的
 *   可移植字段（进程 / 监听鉴权 / TTL），因为本机硬件信息在云端 VPS 上无意义。
 *   本端点补的是【本机这一侧】——板子插没插、collector 连哪个中心、扫描插件
 *   开关、网卡 IP、是否跑成 launchd 服务。这些只有本机知道，云端看不到，
 *   正是从云端「服务端」页迁下来的一半。
 *
 * ★ findBoard 走动态 import（见 boardStatus）：静态 import 会把 serial/port.ts
 *   拉进模块图，port.ts 运行时 `import { SerialPort } from 'serialport'`——
 *   于是只要注册了 sysinfo 路由，serialport 原生模块就会被加载。动态 import
 *   保证只有真请求 /api/control/sysinfo 时才加载（与 server 版同款处理）。
 *
 * ★ launchd 仅在 collector 跑成常驻服务（scripts/install-collector-service.sh）
 *   时有意义；Electron 形态下 installed=false，属正常。
 */

import { exec } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { config } from '../config.ts';

const execAsync = promisify(exec);

/** collector 作为 launchd 常驻服务时的 label（见 install-collector-service.sh）。 */
const LAUNCHD_LABEL = 'io.github.skyhan.agent-dashboard-collector';

/**
 * 本机网卡 IPv4 地址。固件兜底配 centerUrl、或排查「collector 在哪台机器」时用。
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
 * ★ 「本进程」和「launchd 托管的服务」不一定是同一个：开发时前台跑的进程
 *   和 launchd 那个可能同时存在（端口冲突会让后起的起不来）。如实报告
 *   launchd 的看法，并给出当前 pid 供对照——pid 不一致就说明你正在看的
 *   这个 collector【不是】launchd 那个。
 */
async function launchdStatus(): Promise<{
  installed: boolean;
  pid?: number;
  lastExitCode?: number;
  isThisProcess?: boolean;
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
    // 非零退出 = 服务未安装/未加载。Electron 形态下的正常情况，不是错误。
    return { installed: false };
  }
}

/** 板子是否插着——直接决定烧录和桥接能不能用。 */
async function boardStatus(): Promise<{ present: boolean; path?: string }> {
  try {
    // 动态 import：避免静态 import 把 serialport 原生模块拉进 control 模块图。
    const { findBoard } = await import('../serial/port.ts');
    const path = await findBoard();
    return path ? { present: true, path } : { present: false };
  } catch {
    return { present: false };
  }
}

export async function collectSysInfo(): Promise<Record<string, unknown>> {
  const [launchd, board] = await Promise.all([launchdStatus(), boardStatus()]);

  return {
    process: {
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      node: process.version,
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      cwd: process.cwd(),
    },
    center: {
      url: config.centerUrl,
      // ⚠️ 只报告「有没有设」，绝不回传 token 本身——这个响应会进浏览器
      //    历史和 devtools，把令牌明文放进来等于白设。
      tokenEnabled: Boolean(config.token),
      deviceName: config.deviceName || '(hostname)',
    },
    listen: {
      port: config.port,
      // collector 本地控制端口固定绑 127.0.0.1（见 http.ts），不接受 host 配置。
      host: '127.0.0.1',
    },
    network: {
      lan: lanAddresses(),
      hint: 'collector 本地控制端口仅绑 127.0.0.1，公网/局域网不可达。',
    },
    board,
    scan: {
      enabled: config.enabled,
      serial: config.serial.enabled,
      probe: config.probe,
      probeDir: config.probeDir,
      recentWindowMs: config.scan.recentWindowMs,
    },
    launchd: { label: LAUNCHD_LABEL, ...launchd },
  };
}
