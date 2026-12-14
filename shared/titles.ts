import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cleanTitle, type AgentId } from './types.ts';
import { piSessionFile, piTitle } from './pi.ts';
import { readWorkbuddySession, workbuddySessionFile } from './workbuddy-sessions.ts';

/**
 * 会话标题解析。
 *
 * ══ 为什么单独一个模块，而不是塞进各适配器 ══
 *
 * Claude 适配器是【无状态的 payload 翻译器】，跑在 hook 回调的热路径上。
 * 它自己的注释写得很清楚：hook 上报失败会拖慢 agent 本身。在那里读文件
 * 意味着每条 PreToolUse/PostToolUse 都要摸一次磁盘——一次对话几百条事件，
 * 这是不可接受的。
 *
 * 所以标题在【快照时】惰性解析，并带 TTL 缓存：屏幕 1s 刷一次，
 * 但标题几乎不变，没必要跟着刷。
 *
 * ══ 各 agent 的标题来源（均为实测）══
 *
 * Claude —— 三级回退：
 *   ① transcript jsonl 里的 `{"type":"custom-title","customTitle":"…"}`。
 *      这是【用户手动改名】才会写入的记录，优先级最高。
 *   ② `{"type":"ai-title","aiTitle":"…"}` 是 Claude Code 自动摘要的标题，
 *      Orca 等客户端也读取它；同一会话可能追加多条，取最后一条有效记录。
 *   ③ 两种标题都没有 → 取首条真实用户消息。
 *      ⚠️ 必须跳过 `<ide_opened_file>` 等注入块，否则会显示样板指令——
 *      那比不填更糟。过滤后仍为空就不填，渲染层显示 Untitled，不硬凑。
 *      详见 titleFromUserText()。
 *
 * Codex —— session_index.jsonl 的最新有效 thread_name 优先。
 *   改名追加到索引，不一定改变 rollout；索引独立刷新，不能被 rollout 缓存挡住。
 *   无索引标题才回退到 rollout 首条真实用户消息，跳过 AGENTS.md 等注入块。
 */

/**
 * 【命中】的缓存 TTL。
 *
 * ⚠️ 曾经是 30s，依据是「标题几乎不变」——这个前提【是错的】。
 * 三个 agent 都支持手动改名，实测磁盘上单个会话最多写了 55 条
 * custom-title 记录，改名是高频操作而非边缘情况。30s 意味着改完名
 * 最坏要盯着屏幕等半分钟才更新。
 *
 * 现在压到 2s。之所以敢压，是因为下面加了 mtime 短路：文件没动过
 * 就直接复用缓存，连读都不读（见 resolveTitle）。所以这个 TTL 实际
 * 只决定「多久 stat 一次」，而 stat 实测 ~0.05ms，比读文件便宜三个数量级。
 */
const TTL_MS = 2_000;

/**
 * 【未命中】的缓存 TTL，远短于命中。
 *
 * ⚠️ 实测 bug：会话刚建立时 transcript 里只有 queue-operation 记录，
 * 还没写入 user 消息，此时解析不出标题。若把这个 undefined 也缓存 30s，
 * 屏幕会先显示项目名，等你打完字、标题其实已经可用了，却要再等最多 30s
 * 才刷新——现象就是「开始显示项目目录，对话到一半才变成标题」。
 *
 * 「暂时没有」与「确实没有」在这里无法区分，所以未命中一律短 TTL 重试。
 * 代价可控：仅对真的没标题的会话发生，且 2s 才读一次盘。
 */
const MISS_TTL_MS = 2_000;

interface CacheEntry {
  title?: string;
  at: number;
  /** 解析时 transcript 的 mtimeMs；文件没动过就能直接复用 title */
  mtimeMs?: number;
  /** 解析时用的文件路径，供下次 stat（省一次路径推导） */
  file?: string;
  /** Codex 回退额外检测替换、截断和保留 mtime 的改写。 */
  fingerprint?: string;
}

const cache = new Map<string, CacheEntry>();

/** cwd → Claude transcript 目录 slug。`/` 全部换成 `-`（含开头那个）。 */
export function claudeSlug(cwd: string): string {
  return cwd.replace(/\//g, '-');
}

/**
 * sessionId → Claude transcript 真实路径。
 *
 * ══ 为什么不能只靠 cwd 拼路径（2026-08-06 实测的线上故障）══
 *
 * 原先 Claude 侧的路径是 `~/.claude/projects/<claudeSlug(cwd)>/<sid>.jsonl`，
 * 而 cwd 直接取自 hook payload。问题在于 **payload 里的 cwd 会跟着 Bash
 * 里的 `cd` 漂移**——它是「这条事件发生时的工作目录」，不是「会话所属目录」。
 *
 * 真实案例（会话 84340ca3，标题「sql日志不打印」）：会话属于
 * `/Users/me/workspace/worktrees/web-app`，但中途跑了
 *   `cd /Users/me/workspace/backend && git worktree add ...`
 * 于是 transcript 里 cwd 在两个目录间来回翻了 5 次（60 条 vs 21 条）。
 * 翻过去的那几十秒里，slug 指向 `-Users-me-workspace-backend`，
 * 那个目录下【没有】这个 sessionId 的文件，于是：
 *
 *   标题 → 读不到文件 → Untitled
 *   用量 → 同一个路径同样扑空 → 屏幕上连 `75k` 都消失
 *   项目名 → basename(cwd) 老实显示 backend（张冠李戴）
 *
 * 三个症状同源。cwd 一变回来又自愈，表现为「偶发几十秒，然后好了」，
 * 极难复现，所以这里必须把根因写清楚。
 *
 * ══ 修法：sessionId 才是主键，cwd 只当提示 ══
 *
 * sessionId 与 transcript 文件是一一对应且终身不变的，cwd 不是。
 * 所以：先用 cwd 猜（命中就零开销，覆盖 99% 情况），猜不中就拿 sessionId
 * 去 `~/.claude/projects/*` 反查真实文件。查到的路径永久缓存——
 * 文件不会改名，缓存不需要失效。这与 codexRolloutPath 是同一套思路。
 *
 * ⚠️ 缓存【只存成功结果】。找不到不能记 negative：新会话的 transcript
 * 可能还没落盘，记住「没有」会让它永远显示 Untitled。
 */
const claudePathCache = new Map<string, string>();

/** 判断路径是否为可读的普通文件。 */
async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

export async function claudeTranscriptPath(
  sessionId: string,
  cwd?: string,
): Promise<string | undefined> {
  const cached = claudePathCache.get(sessionId);
  // 缓存过的路径仍要确认还在——会话被删除/归档后应退回重新查找，
  // 而不是抱着一个已消失的路径一直失败。stat 约 0.05ms，可忽略。
  if (cached && (await isFile(cached))) return cached;
  if (cached) claudePathCache.delete(sessionId);

  // ① 先信 cwd（绝大多数情况一次命中，无额外开销）
  if (cwd) {
    const guess = join(homedir(), '.claude', 'projects', claudeSlug(cwd), `${sessionId}.jsonl`);
    if (await isFile(guess)) {
      claudePathCache.set(sessionId, guess);
      return guess;
    }
  }

  // ② cwd 不可信（被 cd 带偏 / 会话是 resume 过来的）→ 按 sessionId 反查。
  //    只 stat 每个 slug 下的确定文件名，不 readdir 目录内容：
  //    实测 ~40 个 slug 目录，一轮 stat 远快于逐个列目录。
  const root = join(homedir(), '.claude', 'projects');
  let slugs: string[];
  try {
    slugs = await readdir(root);
  } catch {
    return undefined;
  }

  const found = await Promise.all(
    slugs.map(async (slug) => {
      const f = join(root, slug, `${sessionId}.jsonl`);
      return (await isFile(f)) ? f : undefined;
    }),
  );

  const hit = found.find((f): f is string => f !== undefined);
  if (hit) claudePathCache.set(sessionId, hit);
  return hit;
}

/**
 * 从 Claude transcript 读手动标题与自动标题。
 *
 * custom-title / ai-title 都是【追加】写入的记录，同一会话可能有多条，
 * 分别取各自最后一条有效记录；手动改名在 claudeTitle 中优先。
 */
export async function claudeTitle(
  cwd: string | undefined,
  sessionId: string,
): Promise<string | undefined> {
  // ⚠️ 走 claudeTranscriptPath 而不是直接用 cwd 拼：cwd 会被 Bash 里的
  // `cd` 带偏，详见该函数上方的故障复盘。
  const file = await claudeTranscriptPath(sessionId, cwd);
  if (!file) return undefined;

  // ① custom-title（用户手动改名）优先；② ai-title（自动摘要）其次。
  const titles = await claudeStoredTitles(file);
  const stored = titles.custom ?? titles.generated;
  if (stored) return stored;

  // ③ 两种标题都没有 → 取首条真实用户消息。
  return firstUserTitle(file);
}

/**
 * 流式扫【全文】，分别找最后一条有效的 custom-title / ai-title。
 *
 * ══ 为什么不能只读尾部 N KB（2026-08-10 实测的线上故障）══
 *
 * 原先只读尾部 256KB，依据是「custom-title 是追加写入的，越靠后越新」。
 * 这个依据【看错了方向】：改名确实是追加写入，但改名这个动作本身
 * 几乎总发生在【对话早期】——你刚开一个会话、给它起个名，然后才是
 * 长达几小时的对话。于是 custom-title 停在文件前段，而文件不断变长，
 * 最终把它挤出尾部窗口。
 *
 * 真实案例（会话 f60e3bbb，改名为「toolServer链路现状文档」）：
 *   文件大小         669,004 字节
 *   尾部窗口起点     406,860 字节
 *   custom-title 在  139,100 字节   ← 早了 26.7 万字节，扫不到
 *
 * 扫不到就回退到 firstUserTitle()，而那条用户消息恰好以绝对路径开头，
 * 屏幕上就显示成了半截 `/Users/me/workspa…`。
 *
 * ⚠️ 这是【不可逆劣化】：文件只会越来越大，一旦越过阈值就再也回不来，
 * 表现为「之前名字是对的，某天突然变错且永远错着」。实测本机 182 个
 * transcript 中 99 个（54%）已超过 256KB，属于过半会话的必然归宿，
 * 不是边缘案例。
 *
 * ══ 为什么全文扫的开销可以接受（实测，非估算）══
 *
 * 本机 182 个 transcript / 133MB 实测：
 *   中位 327KB    全文扫 0.39 ms
 *   最大 7.92MB   全文扫 5.82 ms
 *
 * 且 resolveTitle 有 mtime 短路：文件没动过就直接复用缓存，连读都不读。
 * 只有【正在写入】的活跃会话才会真正重扫，而屏幕上最多 18 个会话。
 * 最坏情况（6 个活跃会话都是 p99 的 5.26MB，每 2s 重扫）实测仅 1.16% CPU；
 * 典型情况（3 个活跃 × 中位 327KB）只有 0.059%。
 *
 * ══ 为什么不「从头扫、命中即停」══
 *
 * 那样更快，但会取到【最旧】的名字。同一会话可以反复改名（实测最多 55 条
 * custom-title），必须取最后一条才是当前名字。5.82ms 的天花板摆在那儿，
 * 不值得为这点开销牺牲正确性。
 *
 * 逐行流式读而非一次性 readFile：7.9MB 的文件不会被整个读进内存，
 * 也不会 split('\n') 生成几万个字符串。
 */
async function claudeStoredTitles(
  file: string,
): Promise<{ custom?: string; generated?: string }> {
  let stream: ReturnType<typeof createReadStream> | undefined;
  const titles: { custom?: string; generated?: string } = {};
  try {
    stream = createReadStream(file, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      // 先做廉价的子串判断，绝大多数行直接跳过，不进 JSON.parse
      if (!line.includes('custom-title') && !line.includes('ai-title')) continue;
      try {
        const d = JSON.parse(line) as {
          type?: string;
          customTitle?: unknown;
          aiTitle?: unknown;
        };
        if (d.type === 'custom-title') {
          const t = cleanTitle(d.customTitle);
          if (t) titles.custom = t;
        } else if (d.type === 'ai-title') {
          const t = cleanTitle(d.aiTitle);
          if (t) titles.generated = t;
        }
        // 空标题不覆盖前面的有效记录，坏行也不会中断后续扫描。
      } catch {
        /* 坏行跳过，继续找后面的 */
      }
    }
  } catch {
    /* 读不到就当没有存储标题，交给 firstUserTitle 回退 */
  } finally {
    stream?.destroy();
  }
  return titles;
}

/**
 * 流式扫【头部】找首条真实用户消息，命中即停。
 *
 * ⚠️ 为什么不能「只读固定的前 N KB」——这是踩过的坑。
 *
 * 直觉上首条用户消息就在文件开头，读 64KB 足矣。实测【完全不成立】：
 * 60 个样本里首条 user 记录的字节偏移中位数 337KB、最大 1.46MB。
 * 极端例子是某会话的首条 user 记录【自身就有 1.46MB】（粘了超大内容），
 * 固定窗口会把它整条截断，导致解析失败 → 标题永久为空。
 *
 * 所以改成按行流式读、遇到第一条 user 就 return。这样：
 *   - 常规文件：读几十 KB 就停，远快于原来的全量读
 *   - 极端文件：最多读到首条 user 记录为止，不会把 7.9MB 全切成字符串
 * 无论哪种，都不再有「全量 split('\n') 生成几万个字符串」的开销。
 */
/**
 * 最多检查多少条 user 记录。
 *
 * 需要这个上限是因为：注入块过滤后为空时要继续往后扫（见下方注释），
 * 若一个会话【通篇】都是注入内容，没有上限就会把整个文件读完——
 * 那就退化回改造前的全量读了。实测真实用户输入最迟出现在第 6 条 user
 * 记录，取 24 留足余量。
 */
const MAX_USER_RECORDS = 24;

async function firstUserTitle(file: string): Promise<string | undefined> {
  let stream: ReturnType<typeof createReadStream> | undefined;
  let scanned = 0;
  try {
    stream = createReadStream(file, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      let d: { type?: string };
      try {
        d = JSON.parse(line) as { type?: string };
      } catch {
        continue;
      }
      if (d.type !== 'user') continue;
      const t = titleFromUserText(textBlocksOf(d));
      if (t) {
        // 命中即停：rl.close() 会顺带销毁底层流，不会继续读后面的几 MB
        rl.close();
        return t;
      }
      // ⚠️ 【不能】在这里 return —— 这是改流式时踩的真实 bug。
      //
      // 首条 user 记录常常整条都是注入块（实测 <local-command-caveat>、
      // <command-name>/reload-skills</command-name> 等），被 titleFromUserText
      // 过滤后为空。真正的用户输入可能在第 5、6 条 user 记录才出现。
      // 早退会让这类会话的标题永久为空——全量比对时抓到 6 个这样的样本。
      //
      // 所以要继续往后扫，直到某条过滤后仍有内容为止。
      if (++scanned >= MAX_USER_RECORDS) break;
    }
  } catch {
    /* 读不到就不填 */
  } finally {
    stream?.destroy();
  }
  return undefined;
}

/**
 * 从首条真实用户消息推断标题（Claude 的 custom-title 缺失时用）。
 *
 * ⚠️【实测】用户消息里混着客户端自动注入的块，不能直接取 content[0]：
 *   - `<ide_opened_file>…</ide_opened_file>` —— IDE 当前打开的文件，
 *     8 个样本里 4 个有，且总是排在真正的用户输入【前面】
 *   - `<local-command-caveat>…` —— 本地命令产生的说明
 *   - `<sandbox_context>` / `<system_reminder>` 等系统上下文
 *
 * 策略：跳过所有以 `<xxx>` 开头的块，取第一个真正像人话的。
 * 全被过滤掉就返回 undefined（渲染层显示 Untitled），不硬凑。
 */
const INJECTED_BLOCK = /^\s*<[a-z_-]+>/i;

export function titleFromUserText(blocks: string[]): string | undefined {
  for (const raw of blocks) {
    if (!raw || INJECTED_BLOCK.test(raw)) continue;
    const t = cleanTitle(raw);
    if (t) return t;
  }
  return undefined;
}

/** 从 transcript 的一条 user 记录里抽出所有 text 块 */
function textBlocksOf(d: unknown): string[] {
  const msg = (d as { message?: { content?: unknown } })?.message;
  const c = msg?.content;
  if (typeof c === 'string') return [c];
  if (!Array.isArray(c)) return [];
  return c
    .filter((b): b is { type?: string; text?: string } => typeof b === 'object' && b !== null)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string);
}

/** Codex 的索引是追加日志：同一 id 的最后一个有效 thread_name 才是当前名称。 */
interface CodexIndexEntry {
  at: number;
  fingerprint?: string;
  titles: Map<string, string>;
}

const codexIndexCache = new Map<string, CodexIndexEntry>();
const codexIndexPending = new Map<string, Promise<Map<string, string>>>();
const codexPathCache = new Map<string, string>();

function codexRoot(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

/** 供 backfill 共享索引快照；缺失/不可读时为空，不含 rollout 回退标题。 */
export function codexTitleIndex(root = codexRoot()): Promise<ReadonlyMap<string, string>> {
  return codexIndexTitles(root, Date.now());
}

function fileFingerprint(st: NonNullable<Awaited<ReturnType<typeof stat>>>): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

/** 全会话共享一次 stat/扫描；并发 enrichment 不会每个 session 重读一遍索引。 */
async function codexIndexTitles(root: string, now: number): Promise<Map<string, string>> {
  const file = join(root, 'session_index.jsonl');
  const pending = codexIndexPending.get(file);
  if (pending) return pending;
  const hit = codexIndexCache.get(file);
  if (hit && now >= hit.at && now - hit.at < TTL_MS) return hit.titles;

  const reading = (async () => {
    let titles = new Map<string, string>();
    let fingerprint: string | undefined;
    let stream: ReturnType<typeof createReadStream> | undefined;
    try {
      const st = await stat(file);
      if (st.isFile()) {
        fingerprint = fileFingerprint(st);
        if (hit?.fingerprint === fingerprint) {
          hit.at = now;
          return hit.titles;
        }
        if (st.size > 0) {
          // 固定为 stat 时的快照，避免追读持续追加的日志；记录读取前的指纹，
          // 读取中的改动会在下一轮被发现，而不是被读取后的 stat 吞掉。
          stream = createReadStream(file, { encoding: 'utf8', end: st.size - 1 });
          const rl = createInterface({ input: stream, crlfDelay: Infinity });
          for await (const line of rl) {
            try {
              const row = JSON.parse(line) as { id?: unknown; thread_name?: unknown } | null;
              if (!row || typeof row.id !== 'string' || !row.id.trim()) continue;
              const title = cleanTitle(row.thread_name);
              if (title) titles.set(row.id, title);
            } catch {
              /* 坏行/正在写的半行不覆盖上一个有效名称。 */
            }
          }
        }
      }
    } catch {
      // 删除、不可读或读流失败均丢弃旧表；短 TTL 后重试，不粘住已消失的改名。
      titles = new Map();
      fingerprint = undefined;
    } finally {
      stream?.destroy();
    }
    // 每次重读都全量替换，截断/原子替换后消失的 id 不会残留。
    codexIndexCache.set(file, { at: now, fingerprint, titles });
    return titles;
  })();
  codexIndexPending.set(file, reading);
  try {
    return await reading;
  } finally {
    if (codexIndexPending.get(file) === reading) codexIndexPending.delete(file);
  }
}

/** 路径按配置根隔离；只缓存命中，并检查文件删除/迁移。 */
async function codexRolloutPath(root: string, sessionId: string): Promise<string | undefined> {
  const key = `${root}\0${sessionId}`;
  const cached = codexPathCache.get(key);
  if (cached && await isFile(cached)) return cached;
  codexPathCache.delete(key);

  async function dirs(path: string): Promise<string[]> {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
  }
  const base = join(root, 'sessions');
  try {
    // 仅遍历 年/月/日 三层目录；杂项文件不应中断其它日期的查找。
    for (const y of await dirs(base)) {
      const yp = join(base, y);
      for (const m of await dirs(yp)) {
        const mp = join(yp, m);
        for (const d of await dirs(mp)) {
          const dp = join(mp, d);
          const hit = (await readdir(dp, { withFileTypes: true })).find(
            (f) => f.isFile() && f.name.startsWith('rollout-') && f.name.endsWith(`-${sessionId}.jsonl`),
          );
          if (hit) {
            const full = join(dp, hit.name);
            codexPathCache.set(key, full);
            return full;
          }
        }
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function codexTitle(sessionId: string): Promise<string | undefined> {
  const root = codexRoot();
  const now = Date.now();
  // 必须先看独立刷新的索引；rollout 没变不代表没有改名。
  const indexed = (await codexTitleIndex(root)).get(sessionId);
  if (indexed !== undefined) return indexed;

  const key = `codex:${root}\0${sessionId}`;
  const hit = cache.get(key);
  if (hit && now >= hit.at && now - hit.at < TTL_MS) return hit.title;

  const file = await codexRolloutPath(root, sessionId);
  let fingerprint: string | undefined;
  if (file) {
    try {
      fingerprint = fileFingerprint(await stat(file));
      if (hit?.title !== undefined && hit.file === file && hit.fingerprint === fingerprint) {
        hit.at = now;
        return hit.title;
      }
    } catch { /* 文件在定位后消失，回退读取会返回 undefined。 */ }
  }
  const title = file ? await codexRolloutTitle(file) : undefined;
  cache.set(key, { at: now, title, file, fingerprint });
  return title;
}

async function codexRolloutTitle(file: string): Promise<string | undefined> {
  // 与 Claude 同样走流式：只读到首条真实用户消息为止。
  // 样板（AGENTS.md / environment_context）也是 user 角色，所以这里
  // 不能命中 user 就停，要一直读到过滤后仍有内容的那条。
  let stream: ReturnType<typeof createReadStream> | undefined;
  try {
    stream = createReadStream(file, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      let d: { type?: string; payload?: { role?: string; content?: unknown } };
      try {
        d = JSON.parse(line) as typeof d;
      } catch {
        continue;
      }
      if (d?.type !== 'response_item' || d.payload?.role !== 'user') continue;

      const c = d.payload.content;
      const blocks: string[] = Array.isArray(c)
        ? c
            .filter((b): b is { text?: string } => typeof b === 'object' && b !== null)
            .map((b) => (typeof b.text === 'string' ? b.text : ''))
        : typeof c === 'string'
          ? [c]
          : [];

      const t = titleFromUserText(blocks.filter((b) => !CODEX_BOILERPLATE.test(b)));
      if (t) {
        rl.close();
        return t;
      }
    }
  } catch {
    /* 读不到就不填，渲染层显示 Untitled */
  } finally {
    stream?.destroy();
  }
  return undefined;
}

/** Codex 特有样板：AGENTS.md 全文注入。`<environment_context>` 由通用规则拦下。 */
const CODEX_BOILERPLATE = /^\s*#\s*AGENTS\.md\b/i;

/**
 * 解析某个会话的标题。带 TTL 缓存，失败返回 undefined（渲染层显示 Untitled）。
 */
export async function resolveTitle(
  agent: AgentId,
  sessionId: string,
  cwd: string | undefined,
): Promise<string | undefined> {
  const key = `${agent}:${sessionId}`;
  const now = Date.now();
  const hit = cache.get(key);

  // WorkBuddy 手动改名可只更新 DB，不改变 JSONL mtime。
  // 绕过本模块缓存，让会话读取器统一处理文件 stat 与 DB 的 2s TTL。
  if (agent === 'workbuddy') {
    const file = await workbuddySessionFile(sessionId, cwd);
    return file ? (await readWorkbuddySession(file))?.title : undefined;
  }

  // Codex 改名独立于 rollout；由 codexTitle 管理索引和回退的两份缓存。
  if (agent === 'codex') return codexTitle(sessionId);

  if (hit) {
    // 命中过的标题缓得久；没命中的快速重试（见 MISS_TTL_MS 说明）
    const ttl = hit.title ? TTL_MS : MISS_TTL_MS;
    if (now - hit.at < ttl) return hit.title;

    // TTL 到期，但【文件没动过就没必要重读】。
    // stat 实测 ~0.05ms，而读+解析一个 transcript 要 11ms（大文件 19ms），
    // 差三个数量级。改名一定会改 mtime（custom-title 是追加写入的），
    // 所以 mtime 没变 ⇒ 标题不可能变，直接续期复用。
    if (hit.title !== undefined && hit.file !== undefined && hit.mtimeMs !== undefined) {
      try {
        const { mtimeMs } = await stat(hit.file);
        if (mtimeMs === hit.mtimeMs) {
          hit.at = now; // 续期，避免每 2s 都 stat 同一个没变的文件
          return hit.title;
        }
      } catch {
        /* 文件没了/读不到 → 往下走完整解析，由它决定返回什么 */
      }
    }
  }

  let title: string | undefined;
  let file: string | undefined;
  if (agent === 'claude') {
    // 路径与 claudeTitle 内部走同一个解析器（结果已缓存，不会重复扫盘）。
    // ⚠️ 不再要求 cwd 存在：sessionId 自己就能定位文件，缺 cwd 时反查即可。
    file = await claudeTranscriptPath(sessionId, cwd);
    title = await claudeTitle(cwd, sessionId);
  } else if (agent === 'pi') {
    // 扩展上报的 sessionFile 已在 ingest 时存进事件（transcriptPath），
    // 但 registry/enricher 只按 agent+sessionId 走到这里，所以仍要定位
    // 一次文件——piSessionFile 结果有永久缓存，第二次起 O(1)。
    file = (await piSessionFile(sessionId, cwd)) ?? undefined;
    if (file) title = await piTitle(file);
  }

  // 记下解析时的 mtime，供下次短路。取 mtime 要在解析【之后】：
  // 若解析期间文件又被追加，这里拿到的是更新后的值，下次会重读——
  // 宁可多读一次，也不要把「解析前的 mtime」配上「解析后的内容」，
  // 那会让一次真实变更被永久错过。
  let mtimeMs: number | undefined;
  if (file) {
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch {
      /* 拿不到就不短路，下次照常重读 */
    }
  }

  cache.set(key, { title, at: now, mtimeMs, file });
  return title;
}

/** 测试与调试用；同时清理 Codex 索引与路径，避免跨配置根/用例保留旧快照。 */
export function clearTitleCache(): void {
  cache.clear();
  codexIndexCache.clear();
  codexIndexPending.clear();
  codexPathCache.clear();
}
