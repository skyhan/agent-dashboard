/**
 * Agent hook 安装 —— 把 Claude / Codex / WorkBuddy 的 hook 指向本机 collector（127.0.0.1:8788）。
 *
 * 由配置窗「安装 / 重装 agent hooks」按钮触发（用户显式操作），不在启动时自动跑 ——
 * 保留「改 dotfiles 前由用户确认」的安全姿态，只是把入口从命令行挪进了 app。
 *
 * 与 scripts/install-hooks.sh 的关系：本模块是它在 app 内的等价实现（Node 重写），
 * 行为一致——事件清单、幂等规则、备份机制、Codex 标记块都保持同步。特别地，
 * Codex 的 MARKER 与脚本【逐字相同】，保证：
 *   1. 与脚本已装的机器幂等（不重复追加第二块）
 *   2. uninstall-hooks.sh（按标记移除）对 app 装的块同样有效
 *
 * reporter 脚本路径：app 打包时经 extraResources 塞进 .app/Contents/Resources/，
 * 安装时拷一份到稳定位置 ~/.agent-dashboard-collector/report-event.sh，hook 配置指向
 * 这个稳定路径——app 移动/升级都不影响已装 hook（每次安装顺带把拷贝刷新到最新）。
 *
 * ⚠️ Codex 的安全闸无法自动绕过：写进 config.toml 后，Codex 仍要求用户在
 * 「设置 > 钩子」或 /hooks 里审核信任一次才会真正触发。结果里会带上提醒。
 */
import { app } from 'electron';
import { isDevMode } from './is-dev.ts';
import { existsSync } from 'node:fs';
import { copyFile, readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';

const COLLECTOR_DIR = join(homedir(), '.agent-dashboard-collector');
const REPORTER_PATH = join(COLLECTOR_DIR, 'report-event.sh');
const BACKUP_BASE = join(homedir(), '.agent-dashboard-backup');

// ── 事件清单（与 install-hooks.sh 同步；改这里记得同步脚本）──
const CLAUDE_EVENTS = [
  'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SubagentStart',
  'Stop', 'Notification', 'SessionStart', 'SessionEnd',
  'PostToolUseFailure', 'StopFailure', 'PermissionDenied',
  'PermissionRequest', 'Elicitation',
];
const CODEX_EVENTS = [
  'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop',
  'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop',
  'PermissionRequest',
];
const WORKBUDDY_EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'PostToolUseFailure', 'PermissionRequest', 'Notification', 'FinalStop', 'SessionEnd',
];
// 与脚本逐字相同，保证幂等 + uninstall 兼容（别改文案）
const CODEX_MARKER_BEGIN = '# >>> agent-dashboard hooks (managed by scripts/install-hooks.sh) >>>';
const CODEX_MARKER_END = '# <<< agent-dashboard hooks <<<';

// ── 返回给 renderer 的结果 ──
export type HookAction = 'installed' | 'exists' | 'missing-app' | 'error';
export interface HookTargetResult {
  action: HookAction;
  detail?: string;
}
export interface HookInstallResult {
  reporter: { path: string; refreshed: boolean };
  claude: HookTargetResult;
  codex: HookTargetResult;
  workbuddy: HookTargetResult;
  pi: HookTargetResult;
  backupDir: string | null;
  errors: string[];
}

/** 开发态读仓库 scripts/，打包态读 .app/Contents/Resources/。 */
function reporterSrcPath(): string {
  if (!isDevMode()) return join(process.resourcesPath, 'report-event.sh');
  // dev：__dirname = app/dist，上两级到仓库根，再进 scripts/
  return join(__dirname, '..', '..', 'scripts', 'report-event.sh');
}

/** pi 扩展源码：开发态读仓库，打包态读 .app/Contents/Resources/。 */
function piExtensionSrcPath(): string {
  if (!isDevMode()) return join(process.resourcesPath, 'pi-extension.ts');
  return join(__dirname, '..', '..', 'collector', 'assets', 'pi-extension.ts');
}

/** 备份目录名时间戳，与脚本的 %Y%m%d-%H%M%S 对齐。 */
function stamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 把源文件备份到 ~/.agent-dashboard-backup/<stamp>/<basename>。调用方保证 file 存在。 */
async function backup(file: string, stampDir: string): Promise<void> {
  await mkdir(stampDir, { recursive: true });
  await copyFile(file, join(stampDir, basename(file)));
}

/**
 * 确保 reporter 拷贝到稳定位置且为最新。
 * 内容相同则不动（避免无谓的写 + 升级时才刷新）。
 */
async function ensureReporter(): Promise<{ path: string; refreshed: boolean }> {
  await mkdir(COLLECTOR_DIR, { recursive: true });
  const src = reporterSrcPath();
  if (!existsSync(src)) {
    throw new Error(`reporter 源不存在：${src}（打包 extraResources 可能漏配）`);
  }
  let needCopy = true;
  if (existsSync(REPORTER_PATH)) {
    try {
      const cur = await readFile(REPORTER_PATH, 'utf8');
      const want = await readFile(src, 'utf8');
      needCopy = cur !== want;
    } catch {
      needCopy = true;
    }
  }
  if (needCopy) {
    await copyFile(src, REPORTER_PATH);
    await chmod(REPORTER_PATH, 0o755);
  }
  return { path: REPORTER_PATH, refreshed: needCopy };
}

/**
 * Claude Code —— ~/.claude/settings.json。
 * 用 Node 安全改写 JSON（等价于脚本里的 python）：保留全部已有配置，
 * 只在 hooks 下新增/覆盖本项目的事件。幂等：命令含 'report-event.sh claude'
 * 即视为已挂载（覆盖旧脚本仓库路径与新 app 稳定路径两种装法），不叠加。
 */
async function installClaudeHooks(stampDir: string): Promise<HookTargetResult> {
  const settings = join(homedir(), '.claude', 'settings.json');
  if (!existsSync(settings)) {
    return { action: 'missing-app', detail: '未检测到 ~/.claude/settings.json（先运行一次 Claude Code 再装）' };
  }
  let cfg: Record<string, any>;
  try {
    const text = await readFile(settings, 'utf8');
    cfg = JSON.parse(text);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return { action: 'error', detail: 'settings.json 不是 JSON 对象' };
    }
  } catch (e) {
    return { action: 'error', detail: `settings.json 解析失败：${String(e)}` };
  }

  const has = (cmd: unknown): boolean =>
    typeof cmd === 'string' && cmd.includes('report-event.sh claude');
  const hooks = (cfg.hooks ??= {});
  let added = 0;
  let kept = 0;
  for (const ev of CLAUDE_EVENTS) {
    const entry = {
      matcher: '',
      hooks: [{ type: 'command', command: `${REPORTER_PATH} claude`, timeout: 5 }],
    };
    const existing = hooks[ev];
    if (Array.isArray(existing)) {
      const already = existing.some(
        (g: any) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => has(h?.command)),
      );
      if (already) { kept++; continue; }
      existing.push(entry);
      added++;
    } else {
      hooks[ev] = [entry];
      added++;
    }
  }
  if (added === 0) {
    return { action: 'exists', detail: `${kept} 个事件已挂载，无需改动` };
  }
  await backup(settings, stampDir);
  await writeFile(settings, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return { action: 'installed', detail: `挂载 ${added} 个事件${kept ? `，${kept} 个已存在` : ''}` };
}

/** 与 Python shlex.quote 一致，支持空格/引号路径，并用于精确识别托管命令。 */
function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

function isWorkBuddyCommand(hook: any): boolean {
  if (hook?.type !== 'command' || typeof hook.command !== 'string') return false;
  const suffix = ' workbuddy';
  if (!hook.command.endsWith(suffix)) return false;
  const executable = hook.command.slice(0, -suffix.length);
  const path = executable.startsWith("'") && executable.endsWith("'")
    ? executable.slice(1, -1).replace(/'"'"'/g, "'") : executable;
  return basename(path) === 'report-event.sh' && hook.command === `${shellQuote(path)} workbuddy`;
}

/** WorkBuddy settings.hooks：保留用户条目，不接受异常结构，也不注册 Stop/SubagentStop。 */
async function installWorkBuddyHooks(stampDir: string): Promise<HookTargetResult> {
  const configDir = process.env.WORKBUDDY_CONFIG_DIR || process.env.CODEBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');
  const settings = join(configDir, 'settings.json');
  if (!existsSync(settings)) {
    return { action: 'missing-app', detail: `未检测到 ${settings}（先运行一次 WorkBuddy 再装）` };
  }
  let cfg: Record<string, any>;
  try {
    cfg = JSON.parse(await readFile(settings, 'utf8'));
  } catch (e) {
    return { action: 'error', detail: `settings.json 解析失败：${String(e)}` };
  }
  const isObject = (value: unknown): value is Record<string, any> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(cfg) || ('hooks' in cfg && !isObject(cfg.hooks))) {
    return { action: 'error', detail: 'settings.json / hooks 不是 JSON 对象，未改动' };
  }
  const hooks = (cfg.hooks ??= {});
  if (WORKBUDDY_EVENTS.some(ev => ev in hooks && !Array.isArray(hooks[ev]))) {
    return { action: 'error', detail: 'hooks 事件不是数组，未改动' };
  }
  let added = 0;
  for (const ev of WORKBUDDY_EVENTS) {
    const groups = (hooks[ev] ??= []);
    if (groups.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some(isWorkBuddyCommand))) continue;
    groups.push({
      matcher: '',
      hooks: [{ type: 'command', command: `${shellQuote(REPORTER_PATH)} workbuddy`, timeout: 5 }],
    });
    added++;
  }
  if (added === 0) return { action: 'exists', detail: '全部事件已挂载，无需改动' };
  // settings.json 与 Claude 同名，独立子目录保证两份备份不会互相覆盖。
  const backupDir = join(stampDir, 'workbuddy');
  await mkdir(backupDir, { recursive: true });
  let dest = join(backupDir, 'settings.json');
  for (let n = 1; existsSync(dest); n++) dest = join(backupDir, `settings.${n}.json`);
  await copyFile(settings, dest);
  await writeFile(settings, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return { action: 'installed', detail: `挂载 ${added} 个事件（FinalStop）` };
}

/** 生成 Codex 的 TOML 块，与 install-hooks.sh 逐字对齐（已验证 Codex 可解析）。 */
function buildCodexBlock(): string {
  // PreToolUse / PostToolUse 带 matcher=""，其余不带——与脚本一致，别动。
  const withMatcher = new Set(['PreToolUse', 'PostToolUse']);
  const blocks = CODEX_EVENTS.map((ev) => {
    const head = `[[hooks.${ev}]]${withMatcher.has(ev) ? '\nmatcher = ""' : ''}`;
    return `${head}\n  [[hooks.${ev}.hooks]]\n  type = "command"\n  command = "${REPORTER_PATH} codex"`;
  }).join('\n\n');
  return (
    `${CODEX_MARKER_BEGIN}\n` +
    '# Codex hooks 为同步关键路径；report-event.sh 强制 1s 超时且永远 exit 0，\n' +
    '# 因此仪表盘不可用时不会阻塞或中断 Codex。\n' +
    `${blocks}\n${CODEX_MARKER_END}\n`
  );
}

/**
 * Codex —— ~/.codex/config.toml（官方 lifecycle hooks）。
 * 标记在则跳过（幂等）；不在则改前备份、追加标记块。不碰 notify（Computer Use 保持原样）。
 */
async function installCodexHooks(stampDir: string): Promise<HookTargetResult> {
  const config = join(homedir(), '.codex', 'config.toml');
  if (!existsSync(config)) {
    return { action: 'missing-app', detail: '未检测到 ~/.codex/config.toml（先运行一次 Codex 再装）' };
  }
  const text = await readFile(config, 'utf8');
  if (text.includes(CODEX_MARKER_BEGIN)) {
    return { action: 'exists', detail: 'hooks 块已存在（Codex 内已信任即生效）' };
  }
  await backup(config, stampDir);
  // 去掉尾部空行后用单个空行分隔，保证块顶在行首
  const base = text.replace(/\n+$/, '');
  await writeFile(config, base + '\n\n' + buildCodexBlock(), 'utf8');
  return { action: 'installed', detail: '已写入 hooks 块（需在 Codex 内信任一次）' };
}

/**
 * pi —— ~/.pi/agent/extensions/agent-dashboard.ts。
 * pi 自动发现 extensions/*.ts，无需注册；复制即生效。
 * 与 install-hooks.sh 的 pi 段行为一致：内容相同则跳过，不同则覆盖（不备份，
 * 扩展是本仓库管理的副本）。pi 本体未装也照装（mkdir -p），等 pi 首次运行时生效。
 */
async function installPiExtension(): Promise<HookTargetResult> {
  const src = piExtensionSrcPath();
  if (!existsSync(src)) {
    return { action: 'error', detail: `扩展源不存在：${src}（打包 extraResources 可能漏配）` };
  }
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
  const destDir = join(agentDir, 'extensions');
  const dest = join(destDir, 'agent-dashboard.ts');
  try {
    if (existsSync(dest)) {
      const cur = await readFile(dest, 'utf8');
      const want = await readFile(src, 'utf8');
      if (cur === want) {
        return { action: 'exists', detail: '扩展已安装且内容一致，跳过' };
      }
    }
    await mkdir(destDir, { recursive: true });
    await copyFile(src, dest);
    return { action: 'installed', detail: `已复制 → ${dest}（新会话生效，已运行的会话可 /reload）` };
  } catch (e) {
    return { action: 'error', detail: String(e) };
  }
}

/**
 * 一键安装：reporter → Claude → Codex → WorkBuddy → pi。任一步失败不阻断其余。
 * backupDir 只在确有写入时才指向实际备份目录。
 */
export async function installHooks(): Promise<HookInstallResult> {
  const result: HookInstallResult = {
    reporter: { path: REPORTER_PATH, refreshed: false },
    claude: { action: 'error' },
    codex: { action: 'error' },
    workbuddy: { action: 'error' },
    pi: { action: 'error' },
    backupDir: null,
    errors: [],
  };
  const stampDir = join(BACKUP_BASE, stamp());

  try {
    result.reporter = await ensureReporter();
  } catch (e) {
    result.errors.push(`reporter 准备失败：${String(e)}`);
    // reporter 没就绪，装了 hook 也指不上，直接返回
    result.claude = { action: 'error', detail: 'reporter 未就绪' };
    result.codex = { action: 'error', detail: 'reporter 未就绪' };
    result.workbuddy = { action: 'error', detail: 'reporter 未就绪' };
    return result;
  }

  try {
    result.claude = await installClaudeHooks(stampDir);
    if (result.claude.action === 'installed' && !result.backupDir) result.backupDir = stampDir;
  } catch (e) {
    result.claude = { action: 'error', detail: String(e) };
    result.errors.push(`Claude：${String(e)}`);
  }

  try {
    result.codex = await installCodexHooks(stampDir);
    if (result.codex.action === 'installed' && !result.backupDir) result.backupDir = stampDir;
  } catch (e) {
    result.codex = { action: 'error', detail: String(e) };
    result.errors.push(`Codex：${String(e)}`);
  }

  try {
    result.workbuddy = await installWorkBuddyHooks(stampDir);
    if (result.workbuddy.action === 'installed' && !result.backupDir) result.backupDir = stampDir;
  } catch (e) {
    result.workbuddy = { action: 'error', detail: String(e) };
    result.errors.push(`WorkBuddy：${String(e)}`);
  }

  try {
    result.pi = await installPiExtension();
  } catch (e) {
    result.pi = { action: 'error', detail: String(e) };
    result.errors.push(`Pi：${String(e)}`);
  }

  return result;
}
