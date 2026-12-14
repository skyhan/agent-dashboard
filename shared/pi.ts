import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cleanTitle } from './types.ts';
import { titleFromUserText } from './titles.ts';
import type { AgentEvent, AgentState } from './types.ts';

/**
 * pi（@earendil-works/pi-coding-agent）适配器。
 *
 * ══ 为什么 pi 走 push 而不是 poll ══
 *
 * pi 没有 Claude/Codex 那种「settings 里登记 shell 命令」的 hook，而是
 * 一等公民的扩展 API：扩展是一个 .ts 文件，导出 `(pi: ExtensionAPI) => void`，
 * 由 pi 在进程内 import，直接 `pi.on('tool_execution_start', …)`。
 *
 * 本仓库的上报扩展装在 `~/.pi/agent/extensions/agent-dashboard.ts`（由
 * scripts/install-hooks.sh 安装，见 collector/assets/pi-extension.ts 源码），
 * 它把生命周期事件 POST 到 collector 的 `/ingest/pi`，payload 即
 * PiReport —— 本文件的 parsePiEvent 就是那个 payload 的解析器。
 *
 * 与轮询相比：亚秒级、工具名与 toolCallId 确定、有显式的 turn 边界，
 * 不需要任何 mtime 猜测。
 *
 * ══ 事件 → 状态映射（对照 0.84.3 的 extensions/types.d.ts）══
 *
 *   session_start           → IDLE（新会话不阻塞）
 *   before_agent_start      → BUSY（用户提交 prompt，agent loop 开始）
 *   agent_start             → BUSY（turn 内层循环，与 before_agent_start 成对）
 *   tool_execution_start    → BUSY（detail=工具名）
 *   tool_execution_end      → BUSY（工具完成不代表回合结束）
 *                             isError=true 时也归 BUSY 而非 ERROR——理由同
 *                             Claude 的 PostToolUseFailure：单次 grep 退出码 1
 *                             是 agent 工作流常态，不配点亮红灯。
 *   agent_settled           → IDLE（整轮跑完：重试/压缩/续跑都不会再有）
 *   tool_call(question 类)  → WAITING（问询工具挂起，见 ASK_TOOLS）
 *   message_end(assistant,
 *     stopReason==='error') → ERROR（LLM 层真失败，如 API 报错）
 *
 *   session_shutdown        → 不上报。pi 的 shutdown 事件在进程退出前触发，
 *                             但「进程退出」≠「会话结束」——用户 Ctrl+D 后
 *                             随时 `pi -c` 续上，同一个 sessionId 还活着。
 *                             映射成 ENDED 会让屏幕上的会话闪没。IDLE 的
 *                             idleMs(1h) 超时回收足够了。
 *
 * ══ WAITING：tool_call 阶段拦，而非 tool_execution_start ══
 *
 * pi 的事件流是两层：`tool_call`（LLM 决定要调，可 block）发生在
 * `tool_execution_start`（工具真正开始跑）之前。问询工具（如 question）
 * 的「等人」发生在 execute() 内部——即 execution_start 之后、execution_end
 * 之前。两个时机报 WAITING 都行，这里选 tool_call：
 *
 *   1. 更早——用户在 TUI 里看到选项列表的同时，屏幕就亮黄灯；
 *   2. tool_call 带 input（如 question 文本），WAITING 的 detail 能直接
 *      显示在等什么，而不只是工具名。
 */

/**
 * 问询类工具名模式。pi 的问询工具由扩展自行注册（如官方示例的
 * `question`），名字没有官方白名单，故用模式匹配。故意宽松：
 * 误判的代价只是多亮一盏黄灯，而漏判是用户干等没提醒。
 */
const ASK_TOOL_PATTERNS = [
  /^question$/i,
  /^ask[_-]?/i,
  /^confirm[_-]?/i,
  /[_-]confirm$/i,
  /[_-]question$/i,
];

export function isAskTool(toolName: string): boolean {
  return ASK_TOOL_PATTERNS.some((p) => p.test(toolName));
}

/**
 * collector `/ingest/pi` 收到的单条上报。由 collector/assets/pi-extension.ts
 * 构造，字段全部来自 pi 的 ExtensionAPI 事件与 ctx。
 */
export interface PiReport {
  /** pi 事件名，如 'tool_execution_start' */
  event: string;
  /** pi 的 sessionId（UUID），稳定且可跨重启续用（pi -c） */
  sessionId: string;
  /** 会话 jsonl 绝对路径，title/tokens 解析与 WAITING 回查都靠它 */
  sessionFile?: string;
  cwd?: string;
  /** 工具名（tool_* 事件） */
  toolName?: string;
  /** WAITING detail 用：question 文本 / 权限类摘要 */
  detail?: string;
  /** assistant message_end 的 stopReason */
  stopReason?: string;
  /** 错误摘要（stopReason==='error' 时取 message 首行） */
  error?: string;
  /** 扩展侧自报的上下文用量（ctx.getContextUsage().tokens） */
  tokens?: number;
  ts: number;
}

const STATE_BY_EVENT: Record<string, AgentState> = {
  session_start: 'IDLE',
  before_agent_start: 'BUSY',
  agent_start: 'BUSY',
  tool_execution_start: 'BUSY',
  tool_execution_end: 'BUSY',
  agent_end: 'BUSY',
  agent_settled: 'IDLE',
};

/**
 * 把扩展上报翻译成统一事件。返回 null 表示不需要改变状态
 * （未知事件、message_end 里 user/toolResult 角色等）。
 *
 * 容错原则与 claude.ts 相同：payload 缺字段不抛异常，解析失败
 * 不能拖慢 pi 本体（扩展虽是 fire-and-forget，但 collector 这边
 * 也要保证不炸）。
 */
export function parsePiEvent(raw: unknown): AgentEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as PiReport;

  const eventName = typeof p.event === 'string' ? p.event : undefined;
  const sessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : 'unknown';
  if (!eventName) return null;

  let state = STATE_BY_EVENT[eventName];

  // ── WAITING：问询类 tool_call 挂起 ──
  if (eventName === 'tool_call' && typeof p.toolName === 'string' && isAskTool(p.toolName)) {
    state = 'WAITING';
  }

  // ── ERROR：LLM 层失败。stopReason 参考值：stop/length/toolUse/error/aborted。
  //    length（输出截断）与 aborted（用户手动打断）都不是故障。
  if (eventName === 'message_end' && p.stopReason === 'error') {
    state = 'ERROR';
  }

  if (!state) return null;

  let detail: string | undefined;
  if (state === 'WAITING') {
    const q = typeof p.detail === 'string' ? p.detail.split('\n')[0]!.trim() : '';
    detail = q ? cleanTitle(q) ?? '等待回答' : '等待回答';
  } else if (state === 'ERROR') {
    const first = typeof p.error === 'string' ? p.error.split('\n')[0]!.trim() : '';
    detail = first ? first.slice(0, 60) : 'LLM error';
  } else if (state === 'BUSY' && typeof p.toolName === 'string') {
    detail = p.toolName;
  }

  return {
    agent: 'pi',
    sessionId,
    state,
    cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
    detail,
    ts: typeof p.ts === 'number' ? p.ts : Date.now(),
    rawEvent: eventName,
    // WAITING 回查靠 sessionFile：pi 的 jsonl 里 toolResult 挂着同一个
    // toolCallId，用户答完会立刻落盘（enricher 的 hasToolResult 能扫到）。
    transcriptPath:
      state === 'WAITING' && typeof p.sessionFile === 'string' ? p.sessionFile : undefined,
    toolUseId:
      state === 'WAITING' && eventName === 'tool_call' ? (p.toolName as string) : undefined,
  };
}

/**
 * ══ session jsonl 定位 ══
 *
 * 目录规则（0.84.3 session-manager.js getDefaultSessionDirPath）：
 *   ~/.pi/agent/sessions/--<cwd 绝对路径 / → ->--/
 * 文件名 `<ISO时间戳 : . → ->_<sessionId>.jsonl`。
 *
 * 通常不需要扫——扩展上报的 PiReport.sessionFile 就是绝对路径。
 * 这层反查只为两个场景：collector 重启后 enricher 只拿 registry 里
 * 记的 sessionId+cwd（backfill），以及 /ingest 直接打过来、没带
 * sessionFile 的旧版扩展。
 */
const piPathCache = new Map<string, string>();

export async function piSessionFile(sessionId: string, cwd?: string): Promise<string | undefined> {
  const cached = piPathCache.get(sessionId);
  if (cached) return cached;

  // PI_CODING_AGENT_DIR 环境变量可覆盖默认 ~/.pi/agent（与 pi 的 getAgentDir 一致）
  const agentDir =
    process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
  const sessionsRoot = join(agentDir, 'sessions');

  try {
    const dirs = (await readdir(sessionsRoot)).sort().reverse();
    for (const dir of dirs) {
      const dp = join(sessionsRoot, dir);
      let files: string[];
      try {
        files = await readdir(dp);
      } catch {
        continue;
      }
      // sessionId 匹配文件名中段；同名 sessionId 理论上唯一（UUID）
      const hit = files.find(
        (f) => f.endsWith(`_${sessionId}.jsonl`) && f.endsWith('.jsonl'),
      );
      if (hit) {
        const full = join(dp, hit);
        piPathCache.set(sessionId, full);
        return full;
      }
    }
  } catch {
    /* 目录不存在（pi 没跑过）→ undefined */
  }
  return undefined;
}

/**
 * ══ 标题 ══
 *
 * pi 没有独立的会话命名存储；标题取首条真实用户消息（与
 * Claude/Codex 同策略）。jsonl 里 user 消息也可能带样板：`pi -p` 的
 * prompt 就是纯用户输入，但 AGENTS.md 之类会进 system prompt 而非
 * user 消息，所以 pi 的 user 首条基本干净——仍走 titleFromUserText
 * 的通用过滤（`<xxx>` 块拦截），防御性足够。
 *
 * 另有 session_info 条目（`/name` 命令或 `--name` 参数）存用户手起的
 * 会话名，优先级高于首条消息——实现上先扫它，扫到就用。
 */
export async function piTitle(sessionFile: string): Promise<string | undefined> {
  let stream: ReturnType<typeof createReadStream> | undefined;
  try {
    stream = createReadStream(sessionFile, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      let d: {
        type?: string;
        name?: string;
        message?: { role?: string; content?: unknown };
      };
      try {
        d = JSON.parse(line) as typeof d;
      } catch {
        continue;
      }
      // 用户手动命名的会话（session_info 条目，取最新一条即覆盖语义）
      if (d.type === 'session_info' && typeof d.name === 'string') {
        const t = cleanTitle(d.name);
        if (t) {
          rl.close();
          return t;
        }
      }
      if (d.type !== 'message' || d.message?.role !== 'user') continue;

      const c = d.message.content;
      const blocks: string[] =
        typeof c === 'string'
          ? [c]
          : Array.isArray(c)
            ? c
                .filter(
                  (b): b is { type?: string; text?: string } =>
                    typeof b === 'object' && b !== null,
                )
                .filter((b) => b.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text as string)
            : [];
      const t = titleFromUserText(blocks);
      if (t) {
        rl.close();
        return t;
      }
    }
  } catch {
    /* 读不到就 undefined，渲染层显示 Untitled */
  } finally {
    stream?.destroy();
  }
  return undefined;
}

/**
 * ══ token 已用量 ══
 *
 * pi 的 assistant 消息带标准 usage{input,output,cacheRead,cacheWrite}。
 * 上下文已用量 ≈ 最近一条有效 assistant 的 totalTokens
 * （compaction.js calculateContextTokens：totalTokens || 四项和）。
 * 与 Claude 侧「四项相加」口径一致，跳过 aborted/error 的消息。
 */
export async function piTokens(sessionFile: string): Promise<number | undefined> {
  // 只扫尾部：会话可以很长，但最新 usage 永远在文件尾。
  // 64KB 足够容纳几十条消息（一条 assistant 含 thinking 也就几 KB）。
  const CHUNK = 64 * 1024;
  let handle: import('node:fs/promises').FileHandle | undefined;
  try {
    const { open } = await import('node:fs/promises');
    handle = await open(sessionFile, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - CHUNK);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8');

    // 从后往前找最后一条 assistant 的 usage
    for (const line of text.split('\n').reverse()) {
      if (!line) continue;
      try {
        const d = JSON.parse(line) as {
          type?: string;
          message?: {
            role?: string;
            stopReason?: string;
            usage?: {
              input?: number;
              output?: number;
              cacheRead?: number;
              cacheWrite?: number;
              totalTokens?: number;
            };
          };
        };
        const m = d.message;
        if (d.type !== 'message' || m?.role !== 'assistant') continue;
        if (m.stopReason === 'aborted' || m.stopReason === 'error') continue;
        const u = m.usage;
        if (!u) continue;
        const used =
          u.totalTokens ??
          (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
        if (used > 0) return used;
      } catch {
        continue;
      }
    }
  } catch {
    /* 文件没了/读不了 → undefined */
  } finally {
    await handle?.close().catch(() => {});
  }
  return undefined;
}

/** 测试与调试用：清掉 session 文件路径缓存 */
export function clearPiPathCache(): void {
  piPathCache.clear();
}
