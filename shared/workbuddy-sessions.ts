import { lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { titleFromUserText } from './titles.ts';
import { cleanTitle } from './types.ts';

/** WorkBuddy 与旧 CodeBuddy 配置兼容；每次调用取值，避免把 HOME/配置根缓进模块。 */
export function workbuddyConfigDir(): string {
  return process.env.WORKBUDDY_CONFIG_DIR || process.env.CODEBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');
}

export interface WorkbuddySession {
  sessionId: string;
  cwd?: string;
  title?: string;
  /** 最新有效 assistant usage；不是累计消耗，也不是 DB 的 used 字段。 */
  tokens?: number;
  state: 'IDLE' | 'ERROR';
  /** 仅来自 message/reasoning/function_call/function_call_result 的 epoch ms。 */
  activeAtMs: number;
  /** 文件顺序最后实际活动为 completed/failed/cancelled assistant 时才有值。 */
  terminalAtMs?: number;
  /** 有界尾部中明确 completed/incomplete 的 result；不保留或检查 output 内容。 */
  toolResults?: Array<{ callId: string; timestamp: number }>;
  mtimeMs: number;
  file: string;
}

// UUID 文件才是会话；warmup/prewarm/unknown 等假 ID、nil UUID 不应进入分母。
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WINDOW_BYTES = 1024 * 1024;
const CACHE_LIMIT = 512;
const DB_TTL_MS = 2_000;

interface FileEntry {
  mtimeMs: number;
  size: number;
  session?: WorkbuddySession;
}
interface DbMeta {
  title?: string;
  deleted?: boolean;
}
const pathCache = new Map<string, string>();
const fileCache = new Map<string, FileEntry>();
const dbCache = new Map<string, { at: number; meta: DbMeta }>();

function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

function projectsRoot(): string {
  return resolve(workbuddyConfigDir(), 'projects');
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    // 不跟随 symlink 到 skills、日志、认证文件或其它目录。
    return (await lstat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/** 只列 projects 的直接子目录，不递归，也不进入 symlink。 */
async function projectDirs(root: string): Promise<string[]> {
  try {
    if (!(await isDirectory(root))) return [];
    return (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** 所有读取入口都限定在配置根下 projects/<cwd编码>/<UUID>.jsonl。 */
async function sessionStat(file: string, root: string) {
  if (dirname(dirname(file)) !== root || !file.endsWith('.jsonl')) return undefined;
  if (!SESSION_ID_RE.test(basename(file, '.jsonl'))) return undefined;
  try {
    if (!(await isDirectory(root)) || !(await isDirectory(dirname(file)))) return undefined;
    const st = await lstat(file);
    return st.isFile() ? st : undefined;
  } catch {
    return undefined;
  }
}

/** sessionId 是主键，cwd 仅为提示；真实目录为 projects，不是 sessions。 */
export async function workbuddySessionFile(sessionId: string, cwd?: string): Promise<string | undefined> {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const root = projectsRoot();
  const key = `${root}\0${sessionId}`;
  const cached = pathCache.get(key);
  if (cached && (await sessionStat(cached, root))) {
    remember(pathCache, key, cached);
    return cached;
  }
  pathCache.delete(key);

  const dirs = await projectDirs(root);
  const hint = cwd?.replace(/[\\/]/g, '-').replace(/^-+|-+$/g, '');
  if (hint && dirs.includes(hint)) dirs.splice(0, 0, ...dirs.splice(dirs.indexOf(hint), 1));
  for (const dir of dirs) {
    const file = join(root, dir, `${sessionId}.jsonl`);
    if (!(await sessionStat(file, root))) continue;
    remember(pathCache, key, file);
    return file;
  }
  // 不缓存 miss：新会话可能下一轮才落盘。
  return undefined;
}

type DbCtor = new (path: string, opts: { readOnly: boolean }) => {
  prepare(sql: string): { all(): unknown[]; get(id: string): unknown };
  close(): void;
};
let sqlite: Promise<DbCtor | undefined> | undefined;

function loadSqlite(): Promise<DbCtor | undefined> {
  // Node 20 没有此模块；惰性可选加载，绝不成为启动依赖。
  return (sqlite ??= import('node:sqlite')
    .then((mod) => mod.DatabaseSync as unknown as DbCtor)
    .catch(() => undefined));
}

async function sessionMeta(root: string, sessionId: string): Promise<DbMeta> {
  const file = join(dirname(root), 'workbuddy.db');
  const key = `${file}\0${sessionId}`;
  const now = Date.now();
  const hit = dbCache.get(key);
  if (hit && now >= hit.at && now - hit.at < DB_TTL_MS) {
    remember(dbCache, key, hit);
    return hit.meta;
  }

  let meta: DbMeta = {};
  let db: InstanceType<DbCtor> | undefined;
  try {
    if ((await lstat(file)).isFile()) {
      const Ctor = await loadSqlite();
      if (Ctor) {
        db = new Ctor(file, { readOnly: true });
        const columns = new Set(
          (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((r) => r.name),
        );
        const idColumn = ['id', 'session_id', 'sessionId'].find((name) => columns.has(name));
        const fields = ['custom_title', 'title', 'deleted_at'].filter((name) => columns.has(name));
        if (idColumn && fields.length) {
          // 列名仅来自上述白名单；ID 使用绑定参数。绝不 SELECT * 或读正文/used。
          const row = db.prepare(`SELECT ${fields.join(', ')} FROM sessions WHERE "${idColumn}" = ? LIMIT 1`)
            .get(sessionId) as Record<string, unknown> | undefined;
          if (row) {
            const deleted = row.deleted_at;
            meta = {
              title: cleanTitle(row.custom_title) ?? cleanTitle(row.title),
              deleted: deleted != null && deleted !== '' && deleted !== 0 && deleted !== '0',
            };
          }
        }
      }
    }
  } catch {
    // 缺模块/文件/表、锁竞争或 schema 不兼容，均降级到 JSONL。
  } finally {
    try { db?.close(); } catch { /* optional DB */ }
  }
  remember(dbCache, key, { at: now, meta });
  return meta;
}

function object(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : undefined;
}

function tokenCount(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function usageOf(raw: unknown): number | undefined {
  const usage = object(raw);
  if (!usage) return undefined;
  const total = tokenCount(usage.total_tokens);
  if (total !== undefined) return total;
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  // cache_read_input_tokens 已包含在 input 中，不能按 Claude 的口径再加一次。
  return input !== undefined && output !== undefined ? tokenCount(input + output) : undefined;
}

function textBlocks(raw: unknown): string[] {
  if (typeof raw === 'string') return [raw];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((block) => {
    const b = object(block);
    return b?.type === 'text' && typeof b.text === 'string' ? [b.text] : [];
  });
}

/** 固定字节预算，额外的一字节只用于判断 tail 起点是否恰好在行边界。 */
async function readWindow(handle: FileHandle, start: number, length: number, atEnd: boolean): Promise<string> {
  const prefix = start > 0 ? 1 : 0;
  const buffer = Buffer.alloc(length + prefix);
  let bytes = 0;
  while (bytes < buffer.length) {
    const read = await handle.read(buffer, bytes, buffer.length - bytes, start - prefix + bytes);
    if (!read.bytesRead) break;
    bytes += read.bytesRead;
  }
  let from = prefix;
  if (prefix && buffer[0] !== 10) {
    const newline = buffer.subarray(0, bytes).indexOf(10);
    if (newline < 0) return '';
    from = newline + 1;
  }
  const end = atEnd ? bytes : buffer.subarray(0, bytes).lastIndexOf(10) + 1;
  return end > from ? buffer.subarray(from, end).toString('utf8') : '';
}

function parseWindows(windows: Array<{ text: string; first: boolean; last: boolean }>, file: string, mtimeMs: number): WorkbuddySession | undefined {
  const sessionId = basename(file, '.jsonl');
  let cwd: string | undefined;
  let firstTitle: string | undefined;
  let aiTitle: string | undefined;
  let tokens: number | undefined;
  let activeAtMs = 0;
  let terminalAtMs: number | undefined;
  const toolResults: NonNullable<WorkbuddySession['toolResults']> = [];
  let state: WorkbuddySession['state'] = 'IDLE';
  for (const window of windows) {
    // 大文件头尾之间有未读区间：不能沿用头部旧的结束信号。
    terminalAtMs = undefined;
    for (const line of window.text.split('\n')) {
      if (!line.trim()) continue;
      let record: Record<string, unknown> | undefined;
      try { record = object(JSON.parse(line)); } catch {
        terminalAtMs = undefined; // 尾部半行可能正在写入下一轮，保守不解卡。
        continue;
      }
      if (!record) continue;
      // 字段存在但不匹配（含 null/非法值）的一整条记录都不可参与推断。
      if ('sessionId' in record && record.sessionId !== sessionId) continue;
      if (record.type === 'ai-title') {
        aiTitle = cleanTitle(record.aiTitle) ?? aiTitle;
        continue;
      }
      const message = record.type === 'message' && (record.role === 'user' || record.role === 'assistant');
      const reasoning = record.type === 'reasoning';
      const tool = record.type === 'function_call' || record.type === 'function_call_result';
      if (!message && !reasoning && !tool) continue;
      // 最后一条实际活动按文件顺序判断，不以默认 IDLE 或最大 timestamp 代替结束信号。
      // 即使后续 user/tool/reasoning 缺时间或时间倒退，也必须清除旧终结记录。
      terminalAtMs = undefined;
      if (!cwd && typeof record.cwd === 'string' && record.cwd.trim()) cwd = record.cwd;
      if (message && record.role === 'user' && window.first && !firstTitle) {
        firstTitle = titleFromUserText(textBlocks(record.content));
      }
      // 失败/取消的回复不能覆盖上一条有效用量；缺省 status 的旧记录仍兼容。
      if (message && record.role === 'assistant'
        && record.status !== 'failed' && record.status !== 'cancelled' && record.status !== 'error') {
        tokens = usageOf(object(record.message)?.usage) ?? tokens;
      }
      const ts = record.timestamp;
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0 || ts > 8.64e15) continue;
      if (window.last && record.type === 'function_call_result'
        && (record.status === 'completed' || record.status === 'incomplete')
        && typeof record.callId === 'string' && record.callId.trim()) {
        toolResults.push({ callId: record.callId, timestamp: ts });
      }
      terminalAtMs = window.last && message && record.role === 'assistant'
        && (record.status === 'completed' || record.status === 'failed' || record.status === 'cancelled')
        ? ts : undefined;
      if (ts >= activeAtMs) {
        activeAtMs = ts;
        state = message && record.role === 'assistant' && (record.status === 'failed' || record.status === 'error')
          ? 'ERROR' : 'IDLE';
      }
    }
  }
  if (!activeAtMs) return undefined;
  return {
    sessionId, cwd, title: aiTitle ?? firstTitle, tokens, state, activeAtMs,
    ...(terminalAtMs !== undefined ? { terminalAtMs } : {}),
    ...(toolResults.length ? { toolResults } : {}), mtimeMs, file,
  };
}

/**
 * 至多读头尾各 1MiB（小文件合并为一次、最多 2MiB），半行/坏行跳过。
 * 超长记录及中间窗口之外的元数据可能读不到；宁可缺省，不做全文件大读。
 * 缓存仅保留摘要，以读取前的 stat 配对，追加期间的变更会在下一次触发重读。
 */
export async function readWorkbuddySession(file: string): Promise<WorkbuddySession | undefined> {
  file = resolve(file);
  const root = projectsRoot();
  const st = await sessionStat(file, root);
  if (!st) {
    fileCache.delete(file);
    return undefined;
  }
  const meta = await sessionMeta(root, basename(file, '.jsonl'));
  if (meta.deleted) return undefined;

  let entry = fileCache.get(file);
  if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
    let handle: FileHandle | undefined;
    try {
      handle = await open(file, 'r');
      const before = await handle.stat();
      if (!before.isFile()) return undefined;
      const windows = before.size <= 2 * WINDOW_BYTES
        ? [{ text: await readWindow(handle, 0, before.size, true), first: true, last: true }]
        : [
          { text: await readWindow(handle, 0, WINDOW_BYTES, false), first: true, last: false },
          { text: await readWindow(handle, before.size - WINDOW_BYTES, WINDOW_BYTES, true), first: false, last: true },
        ];
      entry = {
        mtimeMs: before.mtimeMs,
        size: before.size,
        session: parseWindows(windows, file, before.mtimeMs),
      };
    } catch {
      fileCache.delete(file);
      return undefined;
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  remember(fileCache, file, entry);
  const session = entry.session;
  // DB 元数据不混进文件缓存，否则 JSONL mtime 不变时会永远看不到改名/删除。
  return session ? {
    ...session, title: meta.title ?? session.title,
    ...(session.toolResults ? { toolResults: session.toolResults.map((result) => ({ ...result })) } : {}),
  } : undefined;
}

/** 一层 projects 扫描；只用真实活动时间过滤，touch/改名都不能让旧会话复活。 */
export async function scanWorkbuddySessions(now: number, windowMs: number): Promise<WorkbuddySession[]> {
  if (!Number.isFinite(now) || !Number.isFinite(windowMs) || windowMs < 0) return [];
  const root = projectsRoot();
  const sessions = new Map<string, WorkbuddySession>();
  for (const dir of await projectDirs(root)) {
    try {
      for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        if (!SESSION_ID_RE.test(basename(entry.name, '.jsonl'))) continue;
        const session = await readWorkbuddySession(join(root, dir, entry.name));
        if (!session || session.activeAtMs > now || now - session.activeAtMs > windowMs) continue;
        const previous = sessions.get(session.sessionId);
        if (!previous || session.activeAtMs > previous.activeAtMs) sessions.set(session.sessionId, session);
      }
    } catch {
      // 目录可能在扫描时被删除；不影响其它项目。
    }
  }
  return [...sessions.values()].sort((a, b) => b.activeAtMs - a.activeAtMs);
}

/** 测试/调试用；不影响用户文件或可选 SQLite 模块的可用性。 */
export function clearWorkbuddySessionCache(): void {
  pathCache.clear();
  fileCache.clear();
  dbCache.clear();
}
