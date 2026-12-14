/**
 * 自动更新器（自写，非 electron-updater）。
 *
 * 面向公开的 GitHub Releases（skyhan/agent-dashboard）。公开 release 资产可匿名
 * 下载，所以令牌是可选的：不配就直接匿名请求；若仓库是私有的，可另放一个
 * fine-grained PAT（只读、仅本仓库）到 ~/.agent-dashboard-collector/update-token.json
 * （0600，与 collector 的 config.json 同目录但独立文件，互不影响），请求时带
 * Authorization: Bearer。
 *
 * 流程：
 *   checkForUpdates → GET releases/latest 拿 tag_name 跟本地 app.getVersion() 比
 *     → 有新版才下 latest.json 资产拿 sha256/notes/zipName。
 *   performUpdate   → 流式下 zip（带进度）→ 校验 sha256 → ditto 解压 → 写一个
 *     detached 换装脚本：等旧进程退出 → 删旧 .app → 移新 .app → xattr -cr →
 *     open 启动 → 自删。主进程 spawn 完 unref，随即 app.exit(0)。
 *
 * 不签名也能成：本质只是文件替换；新 .app 由本 app 下载、无 Safari 那种
 * quarantine 属性，open 直接起，xattr -cr 是双保险。换装只在 app.isPackaged
 * 时执行——dev 下 execPath 指向 node_modules 里的 Electron，绝不能覆盖。
 *
 * 资产下载走 asset 的 API url + Accept: application/octet-stream，GitHub 会
 * 302 到一个预签名的 objects.githubusercontent.com 地址（签名在 query 里），
 * 不用再带 token，恰好绕开跨域重定向丢 Authorization header 的坑。
 *
 * 运行时只用 Node 内置（fetch / node:crypto / node:fs / node:child_process）
 * + macOS 自带 ditto / xattr / open，零 npm 依赖。esbuild externalize 掉
 * electron 与 node:* 即可。
 */

import { app } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDevMode } from './is-dev.ts';

// ── 配置 ──
const OWNER = 'skyhan';
const REPO = 'agent-dashboard';
const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
const ZIP_PREFIX = 'Agent-Dashboard-Collector-';
const MANIFEST_NAME = 'latest.json';
const APP_BUNDLE_NAME = 'Agent Dashboard Collector.app';

const TOKEN_DIR = join(homedir(), '.agent-dashboard-collector');
const TOKEN_PATH = join(TOKEN_DIR, 'update-token.json');

// ── 令牌存储（独立文件，0600，与 collector config.json 解耦）──

export async function readUpdateToken(): Promise<string> {
  try {
    const t = JSON.parse(await readFile(TOKEN_PATH, 'utf8')) as { token?: unknown };
    return typeof t.token === 'string' ? t.token.trim() : '';
  } catch {
    return '';
  }
}

export async function writeUpdateToken(token: string): Promise<void> {
  await mkdir(TOKEN_DIR, { recursive: true });
  const tmp = TOKEN_PATH + '.tmp';
  await writeFile(tmp, JSON.stringify({ token: token.trim() }, null, 2) + '\n', 'utf8');
  await chmod(tmp, 0o600);
  await rename(tmp, TOKEN_PATH);
}

// ── 版本比较（简易 semver：x.y.z 数字逐段比；忽略 pre-release）──

function parseVer(v: string): number[] {
  const core = v.replace(/^v/, '').split('-')[0] ?? '';
  return core.split('.').map((s) => parseInt(s, 10) || 0);
}
function isNewer(remote: string, local: string): boolean {
  const a = parseVer(remote);
  const b = parseVer(local);
  for (let i = 0; i < 3; i++) {
    const ra = a[i] ?? 0;
    const rb = b[i] ?? 0;
    if (ra !== rb) return ra > rb;
  }
  return false;
}

// ── HTTP 工具 ──

function authHeaders(token: string, accept: string): Record<string, string> {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': `Agent-Dashboard-Collector-Updater/${app.getVersion()}`,
  };
}

async function ghJson<T>(token: string, url: string): Promise<T> {
  const res = await fetch(url, { headers: authHeaders(token, 'application/vnd.github+json'), redirect: 'follow' });
  if (res.status === 401) throw new Error('更新令牌无效或已过期（401）');
  if (res.status === 403) throw new Error('更新令牌权限不足（403，需 Contents:Read 且令牌对仓库有读权限）');
  if (res.status === 404) throw new Error('找不到资源（404：尚无 release，或仓库为私有且未配令牌）');
  if (!res.ok) throw new Error(`GitHub 请求失败 HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** 下小文件到内存（manifest 等小资产）。 */
async function downloadToBuffer(token: string, assetApiUrl: string): Promise<Buffer> {
  const res = await fetch(assetApiUrl, {
    headers: authHeaders(token, 'application/octet-stream'),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

/** 流式下大文件到磁盘，带进度回调。 */
async function downloadToFile(
  token: string,
  assetApiUrl: string,
  destPath: string,
  onProgress?: (received: number, total: number) => void,
): Promise<void> {
  const res = await fetch(assetApiUrl, {
    headers: authHeaders(token, 'application/octet-stream'),
    redirect: 'follow',
  });
  if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const ws = createWriteStream(destPath);
  const reader = res.body.getReader();
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      await new Promise<void>((r) => ws.write(Buffer.from(value), () => r()));
      received += value.length;
      onProgress?.(received, total);
    }
  }
  await new Promise<void>((r, j) => ws.end((e?: Error | null) => (e ? j(e) : r())));
}

// ── 类型 ──

export interface UpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  notes?: string;
  pubDate?: string;
  zipApiUrl?: string;
  zipName?: string;
  zipSize?: number;
  sha256?: string;
  error?: string;
}

interface GhAsset {
  name: string;
  url: string; // api.github.com asset url
  size: number;
}
interface GhRelease {
  tag_name: string;
  body: string;
  published_at: string;
  assets: GhAsset[];
}
interface Manifest {
  version?: string;
  zipName?: string;
  sha256?: string;
  notes?: string;
  pubDate?: string;
}

// ── 检查更新 ──

export async function checkForUpdates(token: string): Promise<UpdateInfo> {
  const currentVersion = app.getVersion();
  let rel: GhRelease;
  try {
    rel = await ghJson<GhRelease>(token, `${API}/releases/latest`);
  } catch (e) {
    return { hasUpdate: false, currentVersion, latestVersion: currentVersion, error: String(e) };
  }
  const latestVersion = rel.tag_name.replace(/^v/, '');
  if (!isNewer(latestVersion, currentVersion)) {
    return { hasUpdate: false, currentVersion, latestVersion };
  }
  // 有新版：下 latest.json 资产拿 sha256 + notes
  const manifestAsset = rel.assets.find((a) => a.name === MANIFEST_NAME);
  const zipAsset = rel.assets.find((a) => a.name.startsWith(ZIP_PREFIX) && a.name.endsWith('.zip'));
  if (!manifestAsset || !zipAsset) {
    return {
      hasUpdate: true,
      currentVersion,
      latestVersion,
      error: 'release 缺少 latest.json 或 zip 资产（发版是否上传了这两个文件？）',
    };
  }
  let manifest: Manifest;
  try {
    manifest = JSON.parse((await downloadToBuffer(token, manifestAsset.url)).toString('utf8')) as Manifest;
  } catch (e) {
    return { hasUpdate: true, currentVersion, latestVersion, error: `读取 latest.json 失败：${String(e)}` };
  }
  return {
    hasUpdate: true,
    currentVersion,
    latestVersion,
    notes: manifest.notes || rel.body || '',
    pubDate: rel.published_at,
    zipApiUrl: zipAsset.url,
    zipName: zipAsset.name,
    zipSize: zipAsset.size,
    sha256: manifest.sha256,
  };
}

// ── 执行更新（下载 → 校验 → 解压 → 换装）──

function sha256File(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(p)
      .on('data', (d: Buffer) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

function runDitto(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn('ditto', args, { stdio: 'ignore' });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ditto 退出码 ${code}`))));
  });
}

/** 当前 app 的 .app bundle 路径（由 execPath 反推三层）。 */
function getInstallAppPath(): string {
  // execPath = <bundle>.app/Contents/MacOS/<exename>
  return resolve(process.execPath, '..', '..', '..');
}

/**
 * detached 换装脚本。脚本体不含 ${}（避免 TS 模板插值冲突）。
 * 参数：$1=旧进程 PID  $2=解压出的新 .app  $3=目标安装 .app  $4=临时工作目录
 */
const SWAP_SCRIPT = `#!/bin/bash
# 自动换装：等旧 app 退出 → 删旧 .app → 移新 .app → xattr -cr → 启动 → 清理
APP_PID="$1"; SRC_APP="$2"; DST_APP="$3"; WORKDIR="$4"
LOG="$HOME/Library/Logs/agent-dashboard-app/updater-swap.log"
mkdir -p "$(dirname "$LOG")"
log(){ echo "$(date '+%Y-%m-%d %H:%M:%S') $1" >> "$LOG"; }
log "=== swap start: pid=$APP_PID src=$SRC_APP dst=$DST_APP workdir=$WORKDIR"
# 安全：workdir 必须是我们建的临时目录；目标必须以 .app 结尾；源必须存在
case "$WORKDIR" in *adc-update*) : ;; *) log "abort: workdir 看起来不安全: $WORKDIR"; exit 1 ;; esac
case "$DST_APP" in *.app) : ;; *) log "abort: dst 不是 .app: $DST_APP"; exit 1 ;; esac
[ -d "$SRC_APP" ] || { log "abort: src 缺失"; exit 1; }
# 等旧进程退出（最多 ~120s，覆盖 before-quit 的 3s collector drain）
for i in $(seq 1 600); do
  kill -0 "$APP_PID" 2>/dev/null || { log "old pid gone"; break; }
  sleep 0.2
done
# 备份旧的，移入新的；失败回滚，绝不让用户没 app 可用
BAK="$DST_APP.bak"
rm -rf "$BAK"
if [ -d "$DST_APP" ]; then
  mv "$DST_APP" "$BAK" || { log "abort: 无法移走旧 app"; exit 1; }
fi
if ! mv "$SRC_APP" "$DST_APP"; then
  log "mv 失败，回滚备份"
  [ -d "$BAK" ] && mv "$BAK" "$DST_APP" 2>/dev/null || true
  exit 1
fi
xattr -cr "$DST_APP" 2>/dev/null || true
rm -rf "$BAK"
log "relaunching $DST_APP"
open "$DST_APP" 2>/dev/null || log "open 失败 — 请手动打开: $DST_APP"
log "=== swap done"
rm -rf "$WORKDIR"
`;

export async function performUpdate(
  token: string,
  info: UpdateInfo,
  onProgress: (received: number, total: number) => void,
  log: (m: string) => void,
): Promise<void> {
  if (isDevMode()) {
    throw new Error('开发模式不支持自动换装（dev 下 execPath 指向 node_modules 的 Electron，不能覆盖）');
  }
  if (!info.zipApiUrl || !info.sha256 || !info.zipName) {
    throw new Error('更新信息不完整，无法执行（缺 zipApiUrl/sha256/zipName）');
  }
  const workdir = await mkdtemp(join(tmpdir(), 'adc-update-'));
  const zipPath = join(workdir, info.zipName);

  log('开始下载更新包…');
  await downloadToFile(token, info.zipApiUrl, zipPath, onProgress);

  log('下载完成，校验 sha256…');
  const actual = await sha256File(zipPath);
  if (actual !== info.sha256) {
    await rm(workdir, { recursive: true, force: true });
    throw new Error(`sha256 校验失败（期望 ${info.sha256.slice(0, 12)}… 实际 ${actual.slice(0, 12)}…）`);
  }

  log('校验通过，解压…');
  const extracted = join(workdir, 'extracted');
  await mkdir(extracted, { recursive: true });
  await runDitto(['-x', '-k', zipPath, extracted]);
  const srcApp = join(extracted, APP_BUNDLE_NAME);
  if (!existsSync(srcApp)) {
    throw new Error(`解压后未找到 ${APP_BUNDLE_NAME}（zip 内容结构异常）`);
  }

  const dstApp = getInstallAppPath();
  const scriptPath = join(workdir, 'swap.sh');
  await writeFile(scriptPath, SWAP_SCRIPT, 'utf8');
  await chmod(scriptPath, 0o755);

  log('准备换装，app 即将退出并重启…');
  // detached：脱离父进程，独立 session，app.exit 后仍存活完成换装。
  const child = spawn('bash', [scriptPath, String(process.pid), srcApp, dstApp, workdir], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  // 返回后由调用方 app.exit(0)；脚本会等本进程退出再换装。
}
