import type { AgentEvent, AgentState, SessionEnded } from './types.ts';

/**
 * Claude Code 适配器。
 *
 * 三个 agent 里信号最干净的一个：完整 hook 系统，每个事件的 payload
 * 都带 session_id 与 cwd，状态映射是确定的，无需任何启发式推断。
 *
 * hook 配置写在 ~/.claude/settings.json，由用户手动执行
 * scripts/install-hooks.sh 安装（本仓库不修改仓库外文件）。
 */

/**
 * 事件 → 状态映射。
 *
 * Phase 1 实测（209 条真实事件）确认实际收到的事件为：
 * UserPromptSubmit / PreToolUse / PostToolUse / Stop /
 * SessionStart / SessionEnd / PostToolUseFailure。
 * 其余事件未观测到，保留映射不会有副作用（不发就不触发）。
 */
const STATE_BY_EVENT: Record<string, AgentState | SessionEnded> = {
  // 用户提交 prompt / 工具开始或结束 → 正在干活
  UserPromptSubmit: 'BUSY',
  PreToolUse: 'BUSY',
  PostToolUse: 'BUSY',
  SubagentStart: 'BUSY',
  SubagentStop: 'BUSY', // subagent 结束不代表主流程结束，仍在忙

  /**
   * 工具执行失败——归为 BUSY 而非 ERROR。
   *
   * 实测中两次 PostToolUseFailure 都是 grep 退出码 1（「未找到匹配」），
   * 这在 agent 工作流里完全正常。单次工具失败通常不影响对话继续，
   * agent 自己会处理；拿它点亮桌面上最醒目的红灯是误报。
   * ERROR 只留给更明确的信号。
   */
  PostToolUseFailure: 'BUSY',

  /**
   * 回合自然结束 → IDLE（不再是 WAITING）。
   *
   * Stop 只说明「agent 说完了」，没有任何东西在阻塞——你可以现在回、
   * 也可以明天回，没有损失。把它归入 WAITING 会让黄灯成为常态，
   * 淹没真正需要你动手的 AskUserQuestion。详见 types.ts 的语义说明。
   */
  Stop: 'IDLE',

  /**
   * Notification 在此登记为 IDLE 只是【默认值】，真正的状态由下面
   * BLOCKING_NOTIFICATIONS 按 notification_type 覆盖。
   *
   * ⚠️ 必须留在表里：parseClaudeEvent 有一句 `if (!state) return null`，
   * 查不到映射的事件会被直接丢弃。曾因把这条删掉导致按子类型分流的
   * 逻辑永远执行不到（单测捕获）。
   */
  Notification: 'IDLE',

  /**
   * 权限弹窗弹出来了 → WAITING。
   *
   * 官方内嵌文档原文（二进制提取）：
   *   `| PermissionRequest | Tool name | Run before permission prompt |`
   *
   * 时序是 PreToolUse 【先于】PermissionRequest（二进制里有
   * "Hook approved tool use for X, bypassing permission prompt"，即 Pre 跑完
   * 才决定要不要弹窗）。所以它是「弹窗真的出现了」的精确信号，
   * 比靠「Pre 之后久无 Post」超时猜测干净得多。
   */
  PermissionRequest: 'WAITING',

  /** MCP server 反向请求用户输入，同样阻塞。仅用 MCP 时触发。 */
  Elicitation: 'WAITING',

  // 异常
  StopFailure: 'ERROR',

  /**
   * ⚠️ PermissionDenied 【不是】用户点了拒绝。
   *
   * 官方 summary："After auto mode classifier denies a tool call"。
   * 二进制里的文案："Permission for this action was denied by the
   * Claude Code auto mode classifier." —— 是自动分类器拒绝，无人参与，
   * agent 会自己继续跑。跟单次工具失败同级，归 BUSY 而非 ERROR，
   * 理由同 PostToolUseFailure（不拿它点亮桌面最醒目的红灯）。
   */
  PermissionDenied: 'BUSY',

  // 会话生命周期。新开会话同样不阻塞，归 IDLE。
  SessionStart: 'IDLE',
  SessionEnd: 'ENDED', // 直接移除会话，详见 types.ts 的 SessionEnded
};

/**
 * 问询类工具名 —— 这些工具一旦发起就会【挂起】直到用户回答。
 *
 * 实测依据（probe-output/claude-raw.jsonl，session 203fe556）：
 * PreToolUse(AskUserQuestion) 之后【没有】PostToolUse，也没有 Stop，
 * 事件流到此完全停止——因为工具还挂在那里等用户点选项。
 *
 * 必须在 STATE_BY_EVENT 查表【之后】覆盖成 WAITING：
 * 否则 PreToolUse 会先点亮 BUSY，然后靠 90s TTL 慢慢衰减，
 * 屏幕上前 90 秒是绿的，完全看不出在等你。
 *
 * 用户回答后 Claude 会发 PostToolUse(同名工具) → 自动回到 BUSY，
 * 退出路径是干净的，不会卡死在 WAITING。
 */
const ASK_TOOLS = new Set([
  'AskUserQuestion',
  /**
   * ExitPlanMode —— 等用户审阅并确认计划。
   *
   * 实测 tool_result 文本已证实它确实在等人：
   *   "User has approved your plan..."
   *   "User chose to stay in plan mode and continue planning"
   *   "The user doesn't want to proceed with this tool use..."
   *
   * 延迟统计（133 份真实 transcript）中位数 171.2s / 17 次调用，
   * 而 Bash 是 0.2s、Edit 1.1s —— 高出 2~3 个数量级，是干净的离群点。
   * （对比：AskUserQuestion 346.9s / 58 次。）
   *
   * ⚠️ EnterPlanMode 不阻塞（实测延迟 0.0s），切勿加入。
   */
  'ExitPlanMode',
]);

/**
 * Notification 的 notification_type 中属于「等用户」的取值。
 *
 * 二进制里 matcherMetadata 明确：fieldToMatch: "notification_type"，
 * 已确认存在的取值：permission_prompt / idle_prompt /
 * auth_success / elicitation_dialog。
 *
 * 只有前者两类是阻塞；idle_prompt（「Claude is waiting for your input」
 * 的闲置提醒）与 auth_success 不是，否则又会引入新的常态化告警。
 */
const BLOCKING_NOTIFICATIONS = new Set(['permission_prompt', 'elicitation_dialog']);

interface ClaudeHookPayload {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  stop_hook_active?: boolean;
  message?: string;
  /** Notification 的子类型，见 BLOCKING_NOTIFICATIONS */
  notification_type?: string;
  /** transcript 路径，用于回查被 ESC 取消的问询 */
  transcript_path?: string;
  /** 本次工具调用的 id */
  tool_use_id?: string;
  reason?: string;
  /** SessionStart 的来源：startup | resume | compact */
  source?: string;
  /** 失败事件的错误文本。注意：不是 reason，实测为 error。 */
  error?: string;
}

/**
 * 把 Claude hook payload 翻译成统一事件。
 * 返回 null 表示该事件不需要改变状态。
 *
 * 容错原则：payload 可能缺字段，任何情况下都不能抛异常——
 * hook 上报失败会拖慢 agent 本身。
 */
export function parseClaudeEvent(raw: unknown): AgentEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as ClaudeHookPayload;

  const eventName = typeof p.hook_event_name === 'string' ? p.hook_event_name : undefined;
  if (!eventName) return null;

  let state = STATE_BY_EVENT[eventName];
  if (!state) return null;

  // Notification 按子类型分流：只有权限弹窗 / MCP 追问才是阻塞。
  // 拿不到 notification_type 时保守归 IDLE，宁可漏报不误报。
  if (eventName === 'Notification') {
    state =
      typeof p.notification_type === 'string' && BLOCKING_NOTIFICATIONS.has(p.notification_type)
        ? 'WAITING'
        : 'IDLE';
  }

  // 问询工具挂起 → WAITING（覆盖上面的 PreToolUse:BUSY）。
  // 只看 PreToolUse：PostToolUse 意味着用户已经答完了，那时该回 BUSY。
  const isAskTool = typeof p.tool_name === 'string' && ASK_TOOLS.has(p.tool_name);
  if (eventName === 'PreToolUse' && isAskTool) state = 'WAITING';

  // 关键陷阱：Stop 在每个 assistant 回合结束时都触发，包括 subagent
  // 恢复主流程之前。stop_hook_active === true 表示 Stop hook 已重新
  // 触发了循环，此时并非真的在等用户输入，必须忽略。
  if (eventName === 'Stop' && p.stop_hook_active === true) return null;

  // 上下文压缩会触发一次 SessionStart(source=compact)，但会话本身是连续的，
  // 压缩完立刻继续干活。若按 WAITING 处理，屏幕会闪一下黄灯。忽略之。
  if (eventName === 'SessionStart' && p.source === 'compact') return null;

  const sessionId = typeof p.session_id === 'string' && p.session_id ? p.session_id : 'unknown';

  let detail: string | undefined;
  if (eventName === 'PostToolUseFailure') {
    // 失败详情在 error 字段（不是 reason）。取首行并截断，
    // 因为 error 可能是几千字的完整命令输出。
    const firstLine = typeof p.error === 'string' ? p.error.split('\n')[0]!.trim() : '';
    const tool = typeof p.tool_name === 'string' ? p.tool_name : eventName;
    detail = firstLine ? `${tool}: ${firstLine}`.slice(0, 60) : tool;
  } else if (state === 'WAITING') {
    // 屏幕上直接告诉你在等什么，而不是干巴巴的工具名。
    // 权限类带上工具名（如「等待批准: Bash」），信息量更大。
    if (eventName === 'PermissionRequest') {
      detail = typeof p.tool_name === 'string' ? `等待批准: ${p.tool_name}` : '等待批准';
    } else if (eventName === 'Notification') {
      detail = p.notification_type === 'elicitation_dialog' ? '等待输入' : '等待批准';
    } else if (eventName === 'Elicitation') detail = '等待输入';
    else if (p.tool_name === 'ExitPlanMode') detail = '等待确认计划';
    else detail = '等待回答';
  } else if (state === 'BUSY' && typeof p.tool_name === 'string') detail = p.tool_name;
  else if (state === 'ERROR') detail = (p.reason ?? p.error ?? p.tool_name ?? eventName).slice(0, 60);
  else if (eventName === 'Notification' && typeof p.message === 'string') {
    // 非阻塞类 Notification（idle_prompt / auth_success）仍带上文案
    detail = p.message.slice(0, 60);
  }

  const ts = Date.now();
  return {
    agent: 'claude',
    sessionId,
    state,
    cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
    detail,
    ts,
    rawEvent: eventName,
    ...(eventName === 'Stop' ? { turnEnd: { id: `Stop:${ts}`, outcome: 'completed' as const } } : {}),
    // 仅 WAITING 需要：用于 sweep 里回查用户是否已 ESC 取消
    transcriptPath: state === 'WAITING' && typeof p.transcript_path === 'string' ? p.transcript_path : undefined,
    toolUseId: state === 'WAITING' && typeof p.tool_use_id === 'string' ? p.tool_use_id : undefined,
  };
}
