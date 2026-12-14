/**
 * Agent Dashboard Collector — pi 扩展（上报器）
 *
 * 安装位置：~/.pi/agent/extensions/agent-dashboard.ts
 * 安装方式：scripts/install-hooks.sh 从本文件（collector/assets/）复制过去。
 * ⚠️ 安装的是【静态副本】——本文件更新后需重跑 install-hooks.sh 同步。
 *
 * ══ 工作方式 ══
 *
 * pi 的扩展是一等公民 API：本文件导出 `(pi: ExtensionAPI) => void`，由 pi
 * 在进程内 import。我们在各生命周期事件里把状态 POST 到本机 collector：
 *
 *   POST http://127.0.0.1:8788/ingest/pi
 *   { "event": "tool_execution_start", "sessionId": "…", "cwd": "…", … }
 *
 * payload 契约见 shared/pi.ts 的 PiReport（本文件不 import 仓库代码——
 * 扩展运行在 pi 的进程里，必须零依赖、单文件自包含）。
 *
 * ══ 设计约束（全部是刻意的）══
 *
 * 1. 【绝不阻塞 pi】。所有 fetch 走 fire-and-forget（void + catch），
 *    带超时；事件处理器立即返回。上报失败只丢状态，不影响 agent 本体。
 * 2. 【零依赖】。只用 pi 提供的 API 与 Node 内建 fetch，不 import
 *    仓库内任何模块——pi 用 jiti 加载本文件，node_modules 不可靠。
 *    ExtensionAPI 类型用动态 import() 类型表达式标注，仅类型层引用。
 * 3. 【collector 地址可配】。环境变量 AGENT_DASHBOARD_COLLECTOR 覆盖
 *    默认 http://127.0.0.1:8788（端口变了/远程 collector 场景）。
 *
 * ══ 事件选择（对照 pi 0.84.3 extensions/types.d.ts）══
 *
 *   session_start        → IDLE（新会话不阻塞；也让 collector 立刻看到会话）
 *   before_agent_start   → BUSY（用户提交 prompt）
 *   tool_call            → 问询类工具 → WAITING（细节见下）
 *   tool_execution_start → BUSY（detail=工具名）
 *   tool_execution_end   → BUSY（单次失败也归 BUSY，理由同 Claude 的
 *                          PostToolUseFailure：grep 退出码 1 是常态）
 *   agent_settled        → IDLE（整轮跑完，重试/压缩都不会再有）
 *   message_end          → assistant 且 stopReason==='error' → ERROR
 *                          （length 截断与 aborted 手动打断都不是故障）
 *
 * ══ WAITING 的判定 ══
 *
 * pi 的问询工具由扩展注册（如官方示例的 `question`），没有官方名单。
 * 这里用与 shared/pi.ts ASK_TOOL_PATTERNS 同源的模式匹配。判定挂在
 * tool_call（LLM 决定调用，发生在 execute 之前）——比 execution_start
 * 更早，用户看到选项列表的同时屏幕就亮黄灯。
 *
 * ══ 为什么不上报 tokens ══
 *
 * ctx.getContextUsage() 虽然可用，但 collector 的 enricher 每 2s 从
 * session jsonl 尾部解析 usage（shared/pi.ts piTokens），带 mtime 短路。
 * push 一份冗余数据只会制造两套口径。这里只发状态，量化信息走 enrich。
 */

const COLLECTOR_URL =
  (typeof process !== 'undefined' && process.env?.AGENT_DASHBOARD_COLLECTOR) ||
  'http://127.0.0.1:8788';

/** 与 shared/pi.ts ASK_TOOL_PATTERNS 保持同步（两侧任一处改动须同步另一处）。 */
const ASK_TOOL_PATTERNS = [
  /^question$/i,
  /^ask[_-]?/i,
  /^confirm[_-]?/i,
  /[_-]confirm$/i,
  /[_-]question$/i,
];

function isAskTool(name: string): boolean {
  return ASK_TOOL_PATTERNS.some((p) => p.test(name));
}

interface Report {
  event: string;
  sessionId: string;
  sessionFile?: string;
  cwd?: string;
  toolName?: string;
  detail?: string;
  stopReason?: string;
  error?: string;
  ts: number;
}

function post(report: Report): void {
  try {
    void fetch(`${COLLECTOR_URL.replace(/\/$/, '')}/ingest/pi`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(1_500),
    }).catch(() => {
      /* collector 不在/超时：静默丢弃。状态只是锦上添花，绝不打扰 agent。 */
    });
  } catch {
    /* fetch 本身抛（构造期）也静默 */
  }
}

export default function agentDashboard(
  pi: import('@earendil-works/pi-coding-agent').ExtensionAPI,
): void {
  // 每个事件现取 sessionManager 快照——resume/fork 之后 sessionId/sessionFile
  // 会变，缓存住会张冠李戴。
  function identity(
    event: { type: string },
    ctx: { sessionManager: { getSessionId(): string; getSessionFile(): string }; cwd: string },
  ): Report {
    return {
      event: event.type,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      cwd: ctx.cwd,
      ts: Date.now(),
    };
  }

  pi.on('session_start', (event, ctx) => {
    post(identity(event, ctx));
  });

  pi.on('before_agent_start', (event, ctx) => {
    post(identity(event, ctx));
  });

  // 问询类工具挂起 → WAITING。在 tool_call 阶段拦（早于 execution_start）。
  // input 各工具结构不同：question 是 {question}, confirm 是 {message}——
  // 找得到字符串字段就带上，找不到只报工具名（collector 侧显示「等待回答」）。
  pi.on('tool_call', (event, ctx) => {
    const name = event.toolName;
    if (!name || !isAskTool(name)) return undefined;
    const input = event.input as Record<string, unknown> | undefined;
    let question: string | undefined;
    if (input && typeof input === 'object') {
      for (const v of Object.values(input)) {
        if (typeof v === 'string' && v.trim()) {
          question = v;
          break;
        }
      }
    }
    post({ ...identity(event, ctx), toolName: name, detail: question });
    return undefined; // 不拦截工具本身
  });

  pi.on('tool_execution_start', (event, ctx) => {
    post({ ...identity(event, ctx), toolName: event.toolName });
  });

  pi.on('tool_execution_end', (event, ctx) => {
    post({ ...identity(event, ctx), toolName: event.toolName });
  });

  pi.on('message_end', (event, ctx) => {
    const m = event.message as { role?: string; stopReason?: string; errorMessage?: string };
    if (m?.role !== 'assistant') return;
    if (m.stopReason !== 'error') return;
    post({ ...identity(event, ctx), stopReason: m.stopReason, error: m.errorMessage });
  });

  pi.on('agent_settled', (event, ctx) => {
    post(identity(event, ctx));
  });
}
