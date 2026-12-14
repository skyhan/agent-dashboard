import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface ViewerConfig { centerUrl: string; token: string }
const CONTROLS = /[\u0000-\u001f\u007f]/;
export const EMPTY_VIEWER_CONFIG: ViewerConfig = { centerUrl: '', token: '' };

/** The center exposes root-relative endpoints; reject paths instead of silently connecting elsewhere. */
export function normalizeViewerConfig(input: unknown): ViewerConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('中心配置格式无效');
  const { centerUrl, token } = input as Record<string, unknown>;
  if (typeof centerUrl !== 'string' || !centerUrl.trim() || centerUrl.length > 4096 || CONTROLS.test(centerUrl)) {
    throw new Error('请填写中心地址，例如 https://dashboard.example.com');
  }
  let url: URL;
  try { url = new URL(centerUrl.trim()); } catch { throw new Error('中心地址必须是完整的 HTTP 或 HTTPS 地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('请填写中心根地址，不要包含账号、路径、查询参数或锚点');
  }
  if (typeof token !== 'string' || token.length > 8192 || CONTROLS.test(token)) throw new Error('中心 Token 格式无效');
  return { centerUrl: url.origin, token: token.trim() };
}

export async function readViewerConfig(path: string): Promise<ViewerConfig> {
  try { return normalizeViewerConfig(JSON.parse(await readFile(path, 'utf8'))); }
  catch { return { ...EMPTY_VIEWER_CONFIG }; }
}

export async function writeViewerConfig(path: string, input: unknown): Promise<ViewerConfig> {
  const config = normalizeViewerConfig(input);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, path);
  return config;
}
