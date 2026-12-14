import { app, safeStorage } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const API = 'https://api.github.com/repos/skyhan/agent-dashboard';
const MANIFEST = 'latest-viewer-win32-x64.json';
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
export interface ViewerUpdate { version: string; installerName: string; sha256: string; size: number; assetUrl: string; notes: string }
interface Asset { name: string; url: string; size: number }
let installing = false;
let writingToken = false;
function userPath(name: string): string { return join(app.getPath('userData'), name); }
function assertWindows(): void {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('当前仅支持 Windows x64 查看端更新');
}
function validToken(token: string): string {
  if (typeof token !== 'string' || token.length > 8192 || /[\u0000-\u001f\u007f]/.test(token)) {
    throw new Error('更新令牌格式无效');
  }
  return token.trim();
}
export async function readViewerUpdateToken(): Promise<string> {
  try {
    const record = JSON.parse(await readFile(userPath('update-token.json'), 'utf8'));
    if (record.format !== 'safeStorage' || typeof record.encrypted !== 'string' || !safeStorage.isEncryptionAvailable()) return '';
    return safeStorage.decryptString(Buffer.from(record.encrypted, 'base64'));
  } catch { return ''; }
}
export async function writeViewerUpdateToken(token: string): Promise<void> {
  if (writingToken) throw new Error('正在保存令牌，请稍候');
  if (token !== '') validToken(token);
  if (token && !safeStorage.isEncryptionAvailable()) throw new Error('系统凭据加密不可用，未保存更新令牌');
  writingToken = true;
  try {
    await mkdir(app.getPath('userData'), { recursive: true });
    const record = { format: 'safeStorage', encrypted: token ? safeStorage.encryptString(token.trim()).toString('base64') : '' };
    const temp = userPath('update-token.json.tmp');
    await writeFile(temp, JSON.stringify(record) + '\n', { mode: 0o600 });
    await rename(temp, userPath('update-token.json'));
  } finally { writingToken = false; }
}
function versionParts(value: string): number[] {
  if (!/^\d+\.\d+\.\d+$/.test(value)) throw new Error('更新版本格式无效');
  const parts = value.split('.').map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new Error('更新版本格式无效');
  return parts;
}
export function isNewerViewerVersion(remote: string, local: string): boolean {
  const a = versionParts(remote), b = versionParts(local);
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i]! > b[i]!; }
  return false;
}
function assetUrl(value: string): boolean {
  return typeof value === 'string' && /^https:\/\/api\.github\.com\/repos\/skyhan\/agent-dashboard\/releases\/assets\/\d+$/.test(value);
}
/** Exact platform manifest + exact EXE asset; never match the legacy Collector ZIP prefix. */
export function validateViewerManifest(value: unknown, releaseVersion: string, assets: Asset[]): ViewerUpdate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Windows 更新清单格式无效');
  const m = value as Record<string, unknown>;
  versionParts(releaseVersion);
  const name = `Agent-Dashboard-Viewer-${releaseVersion}-win-x64-Setup.exe`;
  if (m.platform !== 'win32' || m.arch !== 'x64' || m.version !== releaseVersion || m.installerName !== name
    || typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256)
    || typeof m.size !== 'number' || !Number.isSafeInteger(m.size) || m.size <= 0 || m.size > MAX_INSTALLER_BYTES) {
    throw new Error('Windows 更新清单的平台、版本、文件名或校验信息不匹配');
  }
  const matches = assets.filter(a => a?.name === name);
  const asset = matches[0];
  if (matches.length !== 1 || !asset || asset.size !== m.size || !assetUrl(asset.url)) throw new Error('Release 缺少对应 Windows 安装包或大小不一致');
  return { version: releaseVersion, installerName: name, sha256: m.sha256, size: m.size, assetUrl: asset.url,
    notes: typeof m.notes === 'string' ? m.notes.slice(0, 16000) : '' };
}
async function request(url: string, token: string, binary: boolean, signal: AbortSignal): Promise<Response> {
  if (!url.startsWith(`${API}/releases/`)) throw new Error('更新地址无效');
  let next = url;
  for (let redirects = 0; redirects < 5; redirects++) {
    const parsed = new URL(next);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || ![
      'api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
    ].includes(parsed.hostname)) throw new Error('更新下载重定向到不支持的地址');
    const response = await fetch(next, { signal, redirect: 'manual', headers: {
      Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json',
      'User-Agent': `Agent-Dashboard-Viewer/${app.getVersion()}`, 'X-GitHub-Api-Version': '2022-11-28',
      ...(token && parsed.hostname === 'api.github.com' ? { Authorization: `Bearer ${token}` } : {}),
    } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('更新下载重定向无地址');
      next = new URL(location, next).href;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new Error('更新令牌无效、权限不足或请求受限（需 Contents:Read）');
      if (response.status === 404) throw new Error('尚无可访问的 Release，请检查仓库权限');
      throw new Error(`更新请求失败 HTTP ${response.status}`);
    }
    return response;
  }
  throw new Error('更新下载重定向次数过多');
}
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('更新响应为空');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      length += result.value.length;
      if (length > 2 * 1024 * 1024) throw new Error('更新清单超过大小上限');
      chunks.push(result.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}
export async function checkViewerUpdate(token: string): Promise<ViewerUpdate | null> {
  assertWindows();
  token = validToken(token);
  const signal = AbortSignal.timeout(30000);
  const release = await boundedJson(await request(`${API}/releases/latest`, token, false, signal)) as {
    tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: Asset[];
  };
  if (!release || release.draft || release.prerelease || typeof release.tag_name !== 'string' || !Array.isArray(release.assets)) {
    throw new Error('Release 格式无效');
  }
  const version = release.tag_name.replace(/^v/, '');
  if (!isNewerViewerVersion(version, app.getVersion())) return null;
  const matches = release.assets.filter(a => a?.name === MANIFEST);
  if (matches.length !== 1 || !matches[0] || !assetUrl(matches[0].url)) {
    throw new Error('最新 Release 尚未提供 Windows 查看端更新清单');
  }
  const manifest = await boundedJson(await request(matches[0].url, token, true, signal));
  return validateViewerManifest(manifest, version, release.assets);
}

export async function installViewerUpdate(token: string, info: ViewerUpdate, progress: (percent: number) => void): Promise<void> {
  assertWindows();
  if (!app.isPackaged) throw new Error('开发模式不能安装更新');
  if (installing) throw new Error('更新正在进行');
  token = validToken(token);
  // Revalidate even internal callers, keeping filenames and executable downloads constrained.
  validateViewerManifest({ ...info, platform: 'win32', arch: 'x64' }, info.version,
    [{ name: info.installerName, size: info.size, url: info.assetUrl }]);
  if (!isNewerViewerVersion(info.version, app.getVersion())) throw new Error('不能安装旧版或相同版本');
  installing = true;
  const directory = userPath('updates');
  const dest = join(directory, `${randomUUID()}-${info.installerName}`);
  let launched = false;
  try {
    await mkdir(directory, { recursive: true });
    const response = await request(info.assetUrl, token, true, AbortSignal.timeout(10 * 60 * 1000));
    if (!response.body) throw new Error('下载响应为空');
    let bytes = 0;
    let lastPercent = -1;
    const hash = createHash('sha256');
    const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > info.size) { callback(new Error('安装包超过清单大小')); return; }
      hash.update(chunk);
      const percent = Math.min(99, Math.floor(bytes / info.size * 100));
      if (percent !== lastPercent) { lastPercent = percent; progress(percent); }
      callback(null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body as any), meter, createWriteStream(dest, { flags: 'wx' }));
    if (bytes !== info.size || hash.digest('hex') !== info.sha256) throw new Error('安装包 SHA-256 或大小校验失败，未执行安装');
    progress(100);
    // NSIS --updated waits for the existing instance; --force-run relaunches after silent install.
    // Spawn acknowledgement is required before the caller quits. No shell interpolation.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(dest, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); launched = true; resolve(); });
    });
    // The caller quits immediately; NSIS owns the executable until installation completes.
  } catch (error) {
    if (!launched) await unlink(dest).catch(() => {});
    throw error;
  } finally { if (!launched) installing = false; }
}
