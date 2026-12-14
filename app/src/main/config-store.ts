/**
 * app 侧配置存储：读写 ~/.agent-dashboard-collector/config.json。
 *
 * 与 collector/src/config.ts 共享同一份文件格式（collector 只读，app 可写）。
 * app 改完配置后：写盘 → 用 collector.loadConfig() 重新读 → stop 旧 collector →
 * start 新 collector，实现热重启。
 *
 * 写入用「临时文件 + rename」原子替换，避免写一半被读到半截 JSON。
 * config.json 含 AUTH_TOKEN，文件权限收紧到 0600（仅本用户可读）。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

const CONFIG_DIR = join(homedir(), '.agent-dashboard-collector');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

/** 配置窗可编辑的字段（与 collector RawConfig 对齐，去掉高级项 scan/probeDir）。 */
export interface EditableConfig {
  centerUrl: string;
  token: string;
  deviceName: string;
  port: number;
  enabled: { claude: boolean; codex: boolean; pi: boolean; workbuddy: boolean };
  probe: boolean;
}

const DEFAULTS: EditableConfig = {
  centerUrl: 'http://localhost:8787',
  token: '',
  deviceName: '',
  port: 8788,
  enabled: { claude: true, codex: true, pi: true, workbuddy: true },
  probe: false,
};

/** 读配置文件；不存在则返回默认值（首次运行）。 */
export async function readEditableConfig(): Promise<EditableConfig> {
  try {
    const text = await readFile(CONFIG_PATH, 'utf8');
    const raw = JSON.parse(text) as Partial<EditableConfig>;
    return {
      centerUrl: typeof raw.centerUrl === 'string' ? raw.centerUrl : DEFAULTS.centerUrl,
      token: typeof raw.token === 'string' ? raw.token : DEFAULTS.token,
      deviceName: typeof raw.deviceName === 'string' ? raw.deviceName : DEFAULTS.deviceName,
      port: typeof raw.port === 'number' && raw.port > 0 ? raw.port : DEFAULTS.port,
      enabled: {
        claude: raw.enabled?.claude ?? DEFAULTS.enabled.claude,
        codex: raw.enabled?.codex ?? DEFAULTS.enabled.codex,
        pi: raw.enabled?.pi ?? DEFAULTS.enabled.pi,
        workbuddy: raw.enabled?.workbuddy ?? DEFAULTS.enabled.workbuddy,
      },
      probe: raw.probe ?? DEFAULTS.probe,
    };
  } catch {
    return { ...DEFAULTS, enabled: { ...DEFAULTS.enabled } };
  }
}

/**
 * 原子写配置。写完确保权限 0600（含 token，不可他人可读）。
 * 保留文件里存在但 EditableConfig 未覆盖的字段（如 recentWindowMs/probeDir）。
 */
export async function writeEditableConfig(next: EditableConfig): Promise<void> {
  // 先读现有全文，合并：EditableConfig 字段用新值，其余字段（高级项）保留。
  let existing: Record<string, unknown> = {};
  if (existsSync(CONFIG_PATH)) {
    try {
      existing = JSON.parse(await readFile(CONFIG_PATH, 'utf8')) as Record<string, unknown>;
    } catch {
      /* 旧文件坏 JSON，从空开始 */
    }
  }

  const merged: Record<string, unknown> = {
    ...existing,
    centerUrl: next.centerUrl,
    token: next.token,
    deviceName: next.deviceName,
    port: next.port,
    enabled: { ...next.enabled },
    probe: next.probe,
  };

  await mkdir(CONFIG_DIR, { recursive: true });

  // 原子替换：写临时文件 → rename。防止读到半截 JSON。
  const tmp = CONFIG_PATH + '.tmp';
  await writeFile(tmp, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  await chmod(tmp, 0o600);
  await rename(tmp, CONFIG_PATH);
}

export { CONFIG_PATH };
