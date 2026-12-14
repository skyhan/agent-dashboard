import type { AgentEvent, AgentState, SessionEnded } from './types.ts';

/**
 * Codex 适配器。
 *
 * Codex 0.146+ 有一等公民的 lifecycle hooks（`codex features list` 显示
 * `hooks stable true`），配置写在 ~/.codex/config.toml 的 `hooks` 顶层键，
 * schema 与 Claude Code 完全一致（三层嵌套 + matcher + type:command）。
 *
 * ⚠️ hooks 首次出现时是「待审核」状态，必须由用户在
 *    「设置 > 钩子」或 TUI 的 /hooks 里信任一次才会执行。
 *    二进制里的提示原文：`1 hook needs review before it can run.`
 *    信任状态按命令内容哈希记录（trusted_hash），改了命令要重新信任。
 *
 * notify 是遗留通道（二进制内部名 `legacy_notify`），我们不再使用，
 * 因此 ~/.codex/config.toml 的 notify 保持原样，Codex Computer Use 不受影响。
 * parseCodexNotify 仍保留，用于兼容早期已装转发器的环境。
 */

/**
 * 事件 → 状态映射。
 *
 * 事件名取自二进制中的 HookEventsToml（PascalCase）：
 * PreToolUse / PermissionRequest / PostToolUse / PreCompact / PostCompact /
 * SessionStart / SessionEnd / UserPromptSubmit / SubagentStart / SubagentStop / Stop
 *
 * 已实测真实事件流（本地跑 `PROBE=1` 可把原始上报落盘到 probe-output/ 复现），
 * 并沿用 Claude 侧实测得出的三条结论：
 *   ① 单次工具失败不判 ERROR（多半是 agent 正常探索）；
 *   ② 会话结束直接删除，而不是留个 OFFLINE 尸位；
 *   ③ 上下文压缩（PreCompact/PostCompact）不打断状态。
 * ⚠️ 实测样本仅 7 条，覆盖的事件种类远少于上面列出的全集；
 * 未观测到的事件保留映射不会有副作用（不发就不触发）。
 */
const STATE_BY_HOOK: Record<string, AgentState | SessionEnded> = {
  // 干活中
  user_prompt_submit: 'BUSY',
  pre_tool_use: 'BUSY',
  post_tool_use: 'BUSY',
  subagent_start: 'BUSY',
  subagent_stop: 'BUSY', // subagent 结束不代表主流程结束，仍在忙

  // 回合自然结束 → IDLE（不再是 WAITING）。
  // 同 Claude：「说完了」不阻塞，不应占用最高优先级的黄灯。
  stop: 'IDLE',
  session_start: 'IDLE',

  // 审批流程可能等待人工；明确 Never 策略在解析时忽略。
  // default 模式仍可能由 Guardian 自动审批，仅 hook 无法区分其决策结果。
  permission_request: 'WAITING',

  // 会话结束 → 删除，而不是降级为 IDLE。
  // 理由同 Claude：留着僵尸会话会虚高 sessionCount，
  // 且在无活跃会话时把整体状态误拉成 IDLE。详见 types.ts 的 SessionEnded。
  session_end: 'ENDED',

  // pre_compact / post_compact 刻意不映射：
  // 上下文压缩期间会话是连续的，压缩完立刻继续干活，
  // 若按 WAITING 处理屏幕会闪一下黄灯。
};

/**
 * 问询类工具名。
 *
 * ⚠️ 【实测坐坑点】Codex 的问询工具叫 `request_user_input`，
 * 【不是】Claude 那个 `AskUserQuestion`。两边名字完全不同——
 * 若照搬 Claude 的工具名去匹配，Codex 侧会完全静默。
 *
 * 实测依据（probe-output/codex-raw.jsonl，session 019fb7a2）：
 * PreToolUse(request_user_input) 之后无 PostToolUse，事件流停止。
 * tool_input.questions 结构为 header/id/question/options。
 */
const ASK_TOOLS = new Set([
  'request_user_input',
  /**
   * request_permissions —— 模型主动申请提权，挂起等用户批准。
   *
   * 二进制佐证：有独立 handler `core/src/tools/handlers/request_permissions.rs`，
   * 且有独立的挂起队列（"No pending request_permissions found for call_id:"
   * / "Overwriting existing pending request_permissions for call_id:"），
   * 与 request_user_input、exec approval 并列为三套 pending 状态机。
   *
   * 触发前提（二进制原文）：仅当 approval policy 为 OnRequest 时可用。
   * ⚠️ 未实测——本机 permission_mode 恒为 bypassPermissions，触发不了。
   */
  'request_permissions',
]);

interface CodexNotifyPayload {
  type?: string;
  'thread-id'?: string;
  'turn-id'?: string;
  cwd?: string;
  'last-assistant-message'?: string;
}

interface CodexHookPayload {
  hook_event_name?: string;
  session_id?: string;
  turn_id?: string;
  stop_hook_active?: boolean;
  cwd?: string;
  tool_name?: string;
  permission_mode?: string;
  /** SessionStart 的来源：startup | resume | clear | compact */
  source?: string;
  transcript_path?: string;
  /** 本次工具调用的 id */
  tool_use_id?: string;
}

/**
 * 解析 notify 上报（遗留通道）。notify 只传一个 JSON 字符串 argv。
 * 仅为兼容早期已安装转发器的环境而保留；新装不再走这条路。
 */
export function parseCodexNotify(raw: unknown): AgentEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as CodexNotifyPayload;

  if (p.type !== 'agent-turn-complete') return null;

  const sessionId = p['thread-id'] || 'unknown';
  const ts = Date.now();
  const turnId = typeof p['turn-id'] === 'string' && p['turn-id'].trim() ? p['turn-id'].slice(0, 220) : String(ts);

  return {
    agent: 'codex',
    sessionId,
    // 回合结束不阻塞 → IDLE（同 STATE_BY_HOOK 里的 stop）
    state: 'IDLE',
    cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
    ts,
    rawEvent: 'notify:agent-turn-complete',
    turnEnd: { id: `turn:${turnId}`, outcome: 'ended' },
  };
}

/** 解析官方 hooks 上报。事件名为 PascalCase，统一转 snake_case 后查表。 */
export function parseCodexHook(raw: unknown): AgentEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as CodexHookPayload;

  const name = typeof p.hook_event_name === 'string' ? p.hook_event_name : undefined;
  if (!name) return null;

  // PascalCase → snake_case（同时兼容已是 snake_case 的输入）
  const key = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

  // 上下文压缩触发的 SessionStart 不代表新会话，忽略以免黄灯闪烁。
  if (key === 'session_start' && p.source === 'compact') return null;
  if (key === 'stop' && p.stop_hook_active === true) return null;

  // PermissionRequest runs BEFORE hook/guardian/user approval, not after a user
  // prompt is shown. Codex hook_runtime maps Never to bypassPermissions: it cannot
  // establish a human wait. Ignore rather than BUSY so an existing question stays
  // WAITING. Other/unknown modes remain conservative; ask tools are unaffected.
  if (key === 'permission_request' && p.permission_mode === 'bypassPermissions') return null;

  let state = STATE_BY_HOOK[key];
  if (!state) return null;

  // 问询工具挂起 → WAITING（覆盖 pre_tool_use:BUSY）。
  // 同 Claude：只看 pre_tool_use，post 表示已答完、该回 BUSY。
  const isAskTool = typeof p.tool_name === 'string' && ASK_TOOLS.has(p.tool_name);
  if (key === 'pre_tool_use' && isAskTool) state = 'WAITING';

  let detail: string | undefined;
  if (key === 'permission_request') {
    // payload 的 tool_name 是 required 字段（二进制内嵌 JSON Schema
    // `permission-request.command.input` 确认），带上它比光写「等待批准」
    // 信息量大得多，例如「等待批准: Bash」。
    detail = typeof p.tool_name === 'string' ? `等待批准: ${p.tool_name}` : '等待批准';
  } else if (state === 'WAITING' && isAskTool) {
    detail = p.tool_name === 'request_permissions' ? '等待批准' : '等待回答';
  } else if (state === 'BUSY' && typeof p.tool_name === 'string') detail = p.tool_name;

  const ts = Date.now();
  const turnId = typeof p.turn_id === 'string' && p.turn_id.trim() ? p.turn_id.slice(0, 220) : String(ts);
  return {
    agent: 'codex',
    sessionId: p.session_id || 'unknown',
    state,
    cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
    detail,
    ts,
    rawEvent: key,
    ...(key === 'stop' ? { turnEnd: { id: `turn:${turnId}`, outcome: 'ended' as const } } : {}),
    // 仅 WAITING 需要：用于 sweep 里回查用户是否已取消
    transcriptPath: state === 'WAITING' && typeof p.transcript_path === 'string' ? p.transcript_path : undefined,
    toolUseId: state === 'WAITING' && typeof p.tool_use_id === 'string' ? p.tool_use_id : undefined,
  };
}

/**
 * 统一入口：自动判别是 notify 还是 hook 格式。
 * notify 有 type 字段，hook 有 hook_event_name 字段。
 */
export function parseCodexEvent(raw: unknown): AgentEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  if ('type' in raw) return parseCodexNotify(raw);
  return parseCodexHook(raw);
}
