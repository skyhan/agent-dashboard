/**
 * collector 配置。
 *
 * 来源优先级：env > ~/.agent-dashboard-collector/config.json > 默认值。
 * 与中心的 config.ts 风格一致：env 覆盖 json，json 覆盖默认。
 *
 * ══ 为什么是 loadConfig() 函数而非模块级常量 ══
 * 原本 config 是模块级 `export const config = {...}`，import 时一次性求值。
 * 但 Electron app 要支持「改配置后热重启 collector」——改了 config.json 后
 * 必须能重新读取。模块级常量做不到（ESM 模块只求值一次）。
 *
 * 所以拆成 loadConfig() 函数：每次调用都重新读 json + env，返回新的配置对象。
 * - CLI 入口（main.ts / launchd）：调一次 loadConfig() 启动，行为与原来一致；
 * - Electron 入口：改配置后 loadConfig() 拿新值，stop 旧 collector、start 新的。
 *
 * 保留 `export const config = loadConfig()` 兼容任何仍直接 import config 的地方
 * （目前只有 main.ts，且已改为显式 loadConfig；但留着不破坏外部引用）。
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ScanConfig } from '../../shared/types.ts';

const CONFIG_PATH = join(homedir(), '.agent-dashboard-collector', 'config.json');

/**
 * 默认活跃窗口 = 16h，与中心 TTL_IDLE_SEC 默认一致。
 *
 * ⚠️ 一致性约束（见 shared/types.ts ScanConfig 注释）：sweep 会删除 age > idleMs
 * 的会话，若 collector 扫描窗口大于中心 idleMs，回填进来的陈旧会话会被中心
 * 下一次 sweep 立刻删掉；小于则两套时间口径。两端必须相等。
 * 若中心改了 TTL_IDLE_SEC，这里必须同步（或通过 config.json / env 覆盖）。
 */
const DEFAULT_RECENT_WINDOW_MS = 16 * 60 * 60 * 1000;
const DEFAULT_PORT = 8788;

interface RawConfig {
  centerUrl?: string;
  token?: string;
  deviceName?: string;
  port?: number;
  recentWindowMs?: number;
  enabled?: { claude?: boolean; codex?: boolean; pi?: boolean; workbuddy?: boolean };
  probe?: boolean;
  probeDir?: string;
  /** 串口桥接：把屏幕数据经 USB 推给 ESP32。详见 docs/CLOUD-MIGRATION-PLAN.md 阶段 3。 */
  serial?: { enabled?: boolean };
  /**
   * 固件工程目录（含 platformio.ini 的 firmware/）。
   * 打包安装版退不到仓库固件目录，靠这里指路。空则走 env FIRMWARE_DIR / 开发态自动解析。
   * 详见 flash.ts 的 firmwareDir 解析优先级注释。
   */
  firmwareDir?: string;
}

function readJsonConfig(): RawConfig {
  try {
    const text = readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(text) as RawConfig;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // 没有配置文件是正常的——首次运行，全走默认 + env。
    return {};
  }
}

function envStr(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

function envInt(name: string): number | undefined {
  const v = process.env[name];
  if (!v) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function envBool(name: string): boolean | undefined {
  const v = process.env[name];
  if (v === undefined) return undefined;
  return v === '1' || v === 'true';
}

export interface CollectorConfig {
  /** 中心 server 地址。本地模式 http://localhost:8787；云端模式 https://… */
  centerUrl: string;
  /** 中心鉴权 token（collector→中心那一跳用；本地这一跳免鉴权） */
  token: string;
  /** 设备名，留空走 hostname 默认 */
  deviceName: string;
  /** collector 本地 http 端口，hook 打这里 */
  port: number;
  /** 各插件是否启用 */
  enabled: { claude: boolean; codex: boolean; pi: boolean; workbuddy: boolean };
  /** 串口桥接开关。默认 true：屏幕常插 USB，插上即亮、零配置。 */
  serial: { enabled: boolean };
  /** 探针：原始上报落盘 */
  probe: boolean;
  probeDir: string;
  /** 固件工程目录（含 platformio.ini 的 firmware/）。空则走 env / 开发态解析。 */
  firmwareDir: string;
  /** 构造好的 ScanConfig，传给 shared 的扫描函数 */
  scan: ScanConfig;
}

/**
 * 读取并构造一份 collector 配置。每次调用都重新读 json + env。
 * 用于启动与「改配置后热重启」。
 */
export function loadConfig(): CollectorConfig {
  const raw = readJsonConfig();
  return {
    centerUrl: envStr('CENTER_URL') ?? raw.centerUrl ?? 'http://localhost:8787',
    token: envStr('AUTH_TOKEN') ?? (typeof raw.token === 'string' ? raw.token : '') ?? '',
    deviceName: envStr('DEVICE_NAME') ?? (typeof raw.deviceName === 'string' ? raw.deviceName : ''),
    port: envInt('PORT') ?? (typeof raw.port === 'number' ? raw.port : DEFAULT_PORT),
    enabled: {
      claude: envBool('ENABLE_CLAUDE') ?? raw.enabled?.claude ?? true,
      codex: envBool('ENABLE_CODEX') ?? raw.enabled?.codex ?? true,
      pi: envBool('ENABLE_PI') ?? raw.enabled?.pi ?? true,
      workbuddy: envBool('ENABLE_WORKBUDDY') ?? raw.enabled?.workbuddy ?? true,
    },
    serial: { enabled: envBool('SERIAL_ENABLED') ?? raw.serial?.enabled ?? true },
    probe: envBool('PROBE') ?? raw.probe ?? false,
    probeDir: envStr('PROBE_DIR') ?? raw.probeDir ?? join(homedir(), '.agent-dashboard-collector', 'probe'),
    firmwareDir: envStr('FIRMWARE_DIR') ?? raw.firmwareDir ?? '',
    scan: {
      recentWindowMs: envInt('TTL_IDLE_SEC')
        ? envInt('TTL_IDLE_SEC')! * 1000
        : typeof raw.recentWindowMs === 'number'
          ? raw.recentWindowMs
          : DEFAULT_RECENT_WINDOW_MS,
    },
  };
}

/** 兼容现有 `import { config }`。新代码请用 loadConfig()。 */
export const config: CollectorConfig = loadConfig();

export const CONFIG_PATH_EXPORTED = CONFIG_PATH;
