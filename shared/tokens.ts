import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeTranscriptPath } from './titles.ts';
import { piSessionFile, piTokens } from './pi.ts';
import { readWorkbuddySession, workbuddySessionFile } from './workbuddy-sessions.ts';
import type { AgentId } from './types.ts';

/**
 * 上下文已用量（token）解析。
 *
 * 屏幕第二行显示的 `117k` 就是这里算出来的。**只有分子，没有分母**——
 * 这是刻意的，见下方「为什么不显示分母」。
 *
 * ══ 三个 agent 的数据来源完全不同（均为实测，2026-08-04）══
 *
 *   Claude           → transcript 里 `message.usage` 四项相加
 *   Codex            → rollout 里 `payload.info.last_token_usage.total_tokens`
 *
 * ══ 为什么不显示分母 ══
 *
 * 三个来源里只有 Codex 自报窗口大小（`model_context_window`）。
 * **Claude 的 transcript 里没有窗口大小**，只有
 * `model: "claude-opus-5"`——要显示分母就得硬编码一张「模型名 → 窗口」
 * 的表，而那张表会随新模型发布静默失效，显示出错误的分母。
 *
 * 与其让三个 agent 有分母、一个没有（格式还不统一），不如统一只显示
 * 已用量。分母对使用者其实是个常量，看几次就记住了。
 *
 * ⚠️ 另一个现实约束：屏幕第二行放不下 `117k/1004k`。实测最坏组合
 * （WAITING + 59m 59s）需要 267px，而卡片只有 233px，会把状态词挤掉。
 * 只显示 `117k` 时最坏 210px，安全。详见 docs/FINDINGS.md。
 */

/** 单个会话的上下文用量。当前只用 used，maxTokens 留着备查。 */
export interface TokenUsage {
  /** 已用 token 数 */
  used: number;
  /** 窗口上限；Claude 侧拿不到，故可选。当前不上屏，仅供诊断。 */
  max?: number;
}

/**
 * ══ Claude 侧：transcript 里的 message.usage ══
 *
 * 实测每条 assistant 记录都带 usage，形如：
 *   {"input_tokens":2,"cache_creation_input_tokens":1397,
 *    "cache_read_input_tokens":152664,"output_tokens":6423,...}
 *
 * ⚠️ 四项必须【全部】相加才是当前上下文占用。只取 input_tokens 会得到 2，
 * 因为绝大部分内容都在 cache_read 里（实测 152664 / 160486 = 95%）。
 *
 * 每条 assistant 都写，所以 Claude 侧的数字是三个 agent 里最实时的。
 */
function claudeUsageOf(line: string): number | undefined {
  // 先做个廉价的字符串判断，避免对几万行里的绝大多数做 JSON.parse
  if (!line.includes('"usage"')) return undefined;
  try {
    const r = JSON.parse(line) as { message?: { usage?: Record<string, unknown> } };
    const u = r.message?.usage;
    if (!u) return undefined;
    const n = (k: string): number => (typeof u[k] === 'number' ? (u[k] as number) : 0);
    const total =
      n('input_tokens') +
      n('cache_creation_input_tokens') +
      n('cache_read_input_tokens') +
      n('output_tokens');
    return total > 0 ? total : undefined;
  } catch {
    return undefined;
  }
}

/**
 * ══ Codex 侧：最近一次模型请求的 last_token_usage ══
 *
 * total_token_usage 是历次请求的累计用量，会反复计入历史上下文，不能作
 * 当前上下文占用。取最后一条有效 token_count 的 last_token_usage.total_tokens
 * 作为最近一次请求的上下文近似值；不是流式实时计数，压缩后也允许下降。
 * cached_input_tokens / reasoning_output_tokens 已包含在总数中，不再额外相加。
 * 缺少 last 时不回退到累计值；仅有 rate_limits 的记录不会覆盖上次有效值。
 * model_context_window 仍只供诊断，不改变屏幕统一的显示格式。
 */
function codexUsageOf(line: string): TokenUsage | undefined {
  if (!line.includes('last_token_usage')) return undefined;
  try {
    const r = JSON.parse(line) as {
      type?: unknown;
      payload?: {
        type?: unknown;
        info?: {
          last_token_usage?: { total_tokens?: unknown };
          model_context_window?: unknown;
        };
      };
    };
    if (r.type !== 'event_msg' || r.payload?.type !== 'token_count') return undefined;
    const info = r.payload.info;
    const used = info?.last_token_usage?.total_tokens;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return undefined;
    const max = info?.model_context_window;
    return {
      used,
      ...(typeof max === 'number' && Number.isFinite(max) && max > 0 ? { max } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 流式扫整个 transcript，取【最后一条】用量记录。
 *
 * ⚠️ 为什么不能只读尾部固定字节（这是 titles.ts 踩过的同一个坑）：
 * 尾部 N KB 可能正好切在一条超大 tool_result 中间，导致一条 usage
 * 都扫不到。但这里与 titles 不同的是——titles 找的是「第一条」，
 * 可以命中即停；用量要的是「最后一条」，必须读到文件尾。
 *
 * 代价用两级缓存摊平：mtime 没变就完全不读（见 resolveTokens）。
 * 实测单次全量扫一个 7MB transcript 约 30ms，而 mtime 短路后
 * 绝大多数轮询根本不会走到这里。
 */
async function scanTail(
  file: string,
  pick: (line: string) => TokenUsage | number | undefined,
): Promise<TokenUsage | undefined> {
  let stream: ReturnType<typeof createReadStream> | undefined;
  let last: TokenUsage | undefined;
  try {
    stream = createReadStream(file, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      const v = pick(line);
      if (v === undefined) continue;
      last = typeof v === 'number' ? { used: v } : v;
    }
  } catch {
    /* 读不到就不填 */
  } finally {
    stream?.destroy();
  }
  return last;
}

/**
 * Claude transcript 路径。
 *
 * ⚠️ 这里【曾经】是 `join(..., cwd.replace(/\//g,'-'), sid+'.jsonl')`，
 * 与 titles.ts 各写了一份。2026-08-06 的线上故障证明这条公式本身是错的：
 * hook payload 里的 cwd 会跟着 Bash 的 `cd` 漂移，一漂移就拼出不存在的
 * 路径，用量直接从屏幕上消失（与标题同时失联，因为两边同款 bug）。
 *
 * 现在统一复用 titles.ts 的解析器：sessionId 是主键，cwd 只是提示。
 * 根因复盘写在 claudeTranscriptPath 上方，不在此重复。
 */

/**
 * Codex rollout 路径。要遍历 年/月/日 三层目录，开销不小，
 * 所以单独缓存——sessionId 不变，路径就不会变，可以无限期持有。
 */
const codexPathCache = new Map<string, string>();

async function codexFile(sessionId: string): Promise<string | undefined> {
  const cached = codexPathCache.get(sessionId);
  if (cached) return cached;

  const base = join(homedir(), '.codex', 'sessions');
  try {
    for (const y of (await readdir(base)).sort().reverse()) {
      for (const m of (await readdir(join(base, y))).sort().reverse()) {
        for (const d of (await readdir(join(base, y, m))).sort().reverse()) {
          const dp = join(base, y, m, d);
          const hit = (await readdir(dp)).find(
            (f) => f.startsWith('rollout-') && f.endsWith(`${sessionId}.jsonl`),
          );
          if (hit) {
            const full = join(dp, hit);
            codexPathCache.set(sessionId, full);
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

/**
 * transcript 侧（Claude / Codex）的解析缓存。
 *
 * 与 titles.ts 同构：TTL 到期后先 stat，mtime 没变就直接续期复用，
 * 连文件都不打开。这一层是必要的——用量要全量扫文件，比标题贵得多。
 */
interface Entry {
  usage?: TokenUsage;
  at: number;
  mtimeMs?: number;
  file?: string;
}
const fileCache = new Map<string, Entry>();

/** 命中缓存的 TTL。上游轮询 1~3s 一次，2s 足够。 */
const FILE_TTL_MS = 2_000;

/**
 * 解析单个会话的已用 token。拿不到返回 undefined（渲染层不显示）。
 *
 * @param cwd Claude 需要它拼 transcript 目录 slug；其余 agent 用不到。
 */
export async function resolveTokens(
  agent: AgentId,
  sessionId: string,
  cwd: string | undefined,
  now = Date.now(),
): Promise<TokenUsage | undefined> {
  // WorkBuddy 由独立读取器缓存；DB 删除不会改 JSONL mtime，不能被此处短路。
  if (agent === 'workbuddy') {
    const file = await workbuddySessionFile(sessionId, cwd);
    const used = file ? (await readWorkbuddySession(file))?.tokens : undefined;
    return used !== undefined ? { used } : undefined;
  }

  const key = `${agent}:${sessionId}`;
  const hit = fileCache.get(key);

  if (hit && now - hit.at < FILE_TTL_MS) return hit.usage;

  // TTL 到期，但文件没动过就没必要重扫（stat ~0.05ms vs 全量扫 ~30ms）
  if (hit?.file !== undefined && hit.mtimeMs !== undefined) {
    try {
      const { mtimeMs } = await stat(hit.file);
      if (mtimeMs === hit.mtimeMs) {
        hit.at = now;
        return hit.usage;
      }
    } catch {
      /* 文件没了 → 往下走完整解析 */
    }
  }

  let file: string | undefined;
  let usage: TokenUsage | undefined;

  if (agent === 'claude') {
    // 不再因为「没有 cwd」就放弃：sessionId 足以定位文件。
    file = await claudeTranscriptPath(sessionId, cwd);
    if (file) usage = await scanTail(file, claudeUsageOf);
  } else if (agent === 'codex') {
    file = await codexFile(sessionId);
    if (file) usage = await scanTail(file, codexUsageOf);
  } else if (agent === 'pi') {
    // pi：jsonl 尾部最后一条有效 assistant 的 usage（口径与 Claude 相同）。
    // 文件定位与 titles.ts 共用 piSessionFile 的永久缓存。
    file = await piSessionFile(sessionId, cwd);
    if (file) {
      const used = await piTokens(file);
      if (used !== undefined) usage = { used };
    }
  }

  // mtime 取在解析【之后】：解析期间若又有追加，这里拿到的是新值，
  // 下次会重扫。宁可多扫一次，也不要把旧内容配上新 mtime 而永久错过更新。
  let mtimeMs: number | undefined;
  if (file) {
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch {
      /* 拿不到就不短路 */
    }
  }

  fileCache.set(key, { usage, at: now, mtimeMs, file });
  return usage;
}

/**
 * 格式化成屏幕上的短文本：`117k`。
 *
 * ⚠️ 单位是 **token 不是字节**，所以不写 KB——底层三个来源给的都是
 * token 数，换算成 KB 需要反推字符数，中英文比例不同误差很大，
 * 而且 Claude 的 cache_read 部分根本没有对应原文可量。
 *
 * 取整到 k：屏幕上个位数没有意义，且 `117k` 比 `117563` 短一半。
 * 不足 1k 的显示 `0k` 而不是省略——「刚开始」本身也是有效信息。
 */
export function fmtTokens(used: number): string {
  if (!Number.isFinite(used) || used < 0) return '';
  return `${Math.round(used / 1000)}k`;
}

/** 测试与调试用 */
export function clearTokenCache(): void {
  fileCache.clear();
  codexPathCache.clear();
}
