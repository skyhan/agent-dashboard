/**
 * 统一事件契约。
 *
 * Agent signals differ: Claude/Codex use hooks, pi uses its extension API,
 * WorkBuddy uses hooks with its own lifecycle vocabulary. 本文件定义的
 * AgentEvent 是唯一的内部表示——适配器负责把各自的原生信号翻译成它，
 * Store 与 HTTP 层完全不感知数据是推来的还是拉来的。
 */

/**
 * ══ pi 是第三个 push 类 agent（2026-08-25 接入）══
 *
 * pi（`@earendil-works/pi-coding-agent`，实测 0.84.3）与 Claude/Codex 不同：它
 * 【没有】那种「配置文件里登记 shell 命令」式的 hook，而是提供
 * 一等公民的 **扩展 API**——扩展是一个 .ts 文件，导出 `(pi: ExtensionAPI) => void`，
 * 由 pi 自己 import 后在进程内直接调 `pi.on('tool_execution_start', …)`。
 *
 * 所以 pi 走 **push**：我们把一个上报扩展装到
 *   ~/.pi/agent/extensions/agent-dashboard.ts
 * 由它把生命周期事件 POST 到 collector 的 /ingest/pi。这比轮询 jsonl 准得多
 * （亚秒级、带确定性的工具名与 toolCallId）。
 * 详见 shared/pi.ts 与 collector/assets/pi-extension.ts。
 */
/** Built-in display defaults only; this list is not a protocol allowlist. */
export const AGENT_IDS = ['claude', 'codex', 'pi', 'workbuddy'] as const;
export type BuiltinAgentId = (typeof AGENT_IDS)[number];
export type AgentId = string;

export const AGENT_ID_MAX_LENGTH = 48;
export const AGENT_LABEL_MAX_LENGTH = 64;

/** Safe for URLs, probe filenames and object keys; product names are not hardcoded. */
export function isAgentId(v: unknown): v is AgentId {
  return typeof v === 'string' && v.length <= AGENT_ID_MAX_LENGTH
    && /^[a-z]/.test(v) && !/[^a-z0-9_-]/.test(v)
    && v !== 'constructor' && v !== 'prototype';
}

export function cleanAgentLabel(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const label = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return label ? label.slice(0, AGENT_LABEL_MAX_LENGTH) : undefined;
}

export function agentLabelOf(id: AgentId): string {
  return Object.hasOwn(AGENT_LABELS, id) ? AGENT_LABELS[id as BuiltinAgentId] : id;
}

/** Built-in display names. Unknown agents use their plugin label or ID. */
export const AGENT_LABELS: Record<BuiltinAgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  workbuddy: 'WorkBuddy',
};

/**
 * 状态机取值。
 *
 * ══ WAITING 的语义（2026-07-31 重定义）══
 *
 * 旧语义是【时间维度】的「回合结束了」——Stop / SessionStart 都映射到它。
 * 问题是每个回合结束都会亮黄灯，而 WAITING 在 SCREEN_ORDER 里仅次于
 * ERROR，等于把最高优先级的视觉资源给了最常见的事件，常态化告警 = 噪音。
 *
 * 新语义是【因果维度】的「agent 被用户阻塞」：只有 agent 主动发问、
 * 你不响应它就永远不动的情况才算 WAITING。
 *
 * ⚠️ 三个 agent 的问询工具【各叫各的名字】，照搬会让那一侧完全静默。
 * 以下是当前实现的【全量】触发源（改动时请同步 docs/FINDINGS.md §1.3 的表）：
 *
 *   1. 问询工具（适配器在 pre_tool_use 时按 tool_name 覆盖成 WAITING）
 *        Claude → `AskUserQuestion`、`ExitPlanMode`（见 claude.ts ASK_TOOLS）
 *        Codex  → `request_user_input`、`request_permissions`
 *        pi     → 扩展侧按工具名判定（`question`/`ask*`/`*confirm*` 等，见
 *                 pi.ts ASK_TOOLS）。pi 的问询工具由扩展自行注册、名字不固定，
 *                 故用模式匹配而非固定白名单。
 *   2. 权限审批（hook 事件，不看 tool_name）
 *        Claude → `PermissionRequest`、`Elicitation`
 *        Codex  → `permission_request`
 *   3. Claude `Notification` 的两个子类型
 *        `permission_prompt` / `elicitation_dialog`
 *        （其余子类型如 idle_prompt / auth_success 归 IDLE，
 *          否则又会引入新的常态化告警）
 *
 * 「说完了等你下一句」不再是 WAITING，而是 IDLE —— 那种情况没有阻塞，
 * 晾着不会有任何损失。WAITING 只由确定性的信号触发，不确定的东西被
 * 赶出了高优先级状态。
 *
 * OFFLINE 与 IDLE 的区别：OFFLINE 表示该 agent 从未上报过任何事件
 * （很可能 hook 没装或没在用），IDLE 表示曾经活跃但已长时间静默。
 * 屏幕上应区别对待——OFFLINE 不该占用主视觉。
 */
export const AGENT_STATES = ['BUSY', 'WAITING', 'ERROR', 'IDLE', 'OFFLINE'] as const;
export type AgentState = (typeof AGENT_STATES)[number];

/** 注意：不包含内部标记 'ENDED'，它不应由外部注入。 */
export function isAgentState(v: unknown): v is AgentState {
  return typeof v === 'string' && (AGENT_STATES as readonly string[]).includes(v);
}

/**
 * 会话终止标记。
 *
 * 不是一个「状态」，而是一条「删除这个会话」的指令——因此刻意不放进
 * AGENT_STATES，避免它出现在优先级表、屏幕配色等任何按状态分支的地方。
 *
 * Phase 1 实测发现：Claude Code 启动时会一次性清理陈旧会话，900ms 内
 * 连发 16 条 SessionEnd。若把它们映射成 IDLE，这些死会话会一直参与聚合
 * 与计数，直到 idleMs(1h) 才被回收，导致 sessionCount 虚高（实测显示 17，
 * 真实活跃仅 1）。会话既然已结束，正确做法是立即移除。
 */
export type SessionEnded = 'ENDED';

/** Explicit terminal evidence only; silence, TTL, removal and replay are not turn ends. */
export interface TurnEnd {
  id: string;
  outcome: 'completed' | 'ended';
}

export function cleanTurnEnd(value: unknown): TurnEnd | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const e = value as Record<string, unknown>;
  if (typeof e.id !== 'string' || !e.id.trim() || e.id.length > 256 || /[\u0000-\u001f\u007f]/.test(e.id)
    || (e.outcome !== 'completed' && e.outcome !== 'ended')) return undefined;
  return { id: e.id, outcome: e.outcome };
}

/** 适配器产出的统一事件 */
export interface AgentEvent {
  agent: AgentId;
  /** Optional plugin display name, supplied by the collector rather than raw hooks. */
  agentLabel?: string;
  /** 会话标识。同一 agent 的不同会话独立跟踪。 */
  sessionId: string;
  /** 状态；'ENDED' 表示该会话已结束，应从 store 中移除 */
  state: AgentState | SessionEnded;
  /** 工作目录，用于在屏幕上展示项目名 */
  cwd?: string;
  /**
   * 会话标题（「在干什么活」），如「对话并发优化」。
   * 来源因 agent 而异，见各适配器。拿不到就不填，渲染层显示 Untitled。
   */
  title?: string;
  /** 工具名 / 错误摘要等补充信息，可选 */
  detail?: string;
  /** 事件时间戳 (epoch ms) */
  ts: number;
  /** 原始事件名，仅用于调试与探针记录 */
  rawEvent?: string;
  /** Present only on a qualified live terminal event, never inferred from IDLE. */
  turnEnd?: TurnEnd;
  /**
   * transcript 文件路径（Claude / Codex 的 hook payload 里带）。
   *
   * 用途：解除卡死的 WAITING。用户按 ESC 取消问询时 Claude
   * 【不发任何 hook】，但会往 transcript 写一条 tool_result。
   * 存下路径才能在 sweep 里回查。详见 store.verifyWaiting()。
   */
  transcriptPath?: string;
  /** 引发 WAITING 的 tool_use_id，回查时用它精确匹配 tool_result */
  toolUseId?: string;
  /**
   * 事件来源设备标识（collector 的 resolveDeviceId，通常取 deviceName 或主机名）。
   *
   * 由 collector 的 emit 包装层统一盖到每条事件上——无论来自 hook / 回填，
   * 都走同一个 emit，故全覆盖。中心据此区分多台机器的会话（见 SessionState.device）。
   * 中心的 /ingest 兼容路径（未接 collector 的旧 hook）不带此字段，对应会话无 device。
   */
  deviceId?: string;
}

/** Store 内部持有的单个会话状态 */
export interface SessionState {
  sessionId: string;
  state: AgentState;
  turnEnd?: TurnEnd;
  cwd?: string;
  title?: string;
  detail?: string;
  /**
   * 上下文已用 token 数。改造后由 collector 的 /enrich 推送、中心只存；
   * 本地回退模式（CENTER_LOCAL_SCAN 开启）下仍由 withTitles 现算覆盖。
   * 拿不到就不填（新会话）。0 是合法值（会话刚开始），用 !== undefined 判断。
   */
  tokens?: number;
  /** 最后一次收到事件或 TTL 衰减的时间 (epoch ms) */
  updatedAt: number;
  /** Actual event time; TTL must not advance the ordering guard for a delayed live Stop. */
  eventAt?: number;
  /** 当前状态的进入时间，用于计算"已持续多久" */
  since: number;
  /** 仅 WAITING 时保留：transcript 路径，用于回查取消 */
  transcriptPath?: string;
  /** 仅 WAITING 时保留：引发阻塞的 tool_use_id */
  toolUseId?: string;
  /** 来源设备标识（取自 AgentEvent.deviceId）。粘性：会话创建时写入，之后不变。 */
  device?: string;
}

/** 单个 agent 的聚合视图 */
export interface AgentView {
  id: AgentId;
  label: string;
  /** 聚合后的状态：取所有会话中优先级最高的 */
  state: AgentState;
  /**
   * 活跃会话数。
   * 只统计 BUSY / WAITING / ERROR——IDLE 是「曾经活跃但已静默」，
   * 把它算作活跃会显示出一堆用户早已忘记的僵尸会话。
   */
  sessionCount: number;
  /** 最活跃会话的项目名（cwd 的 basename） */
  project?: string;
  detail?: string;
  /** 当前状态已持续秒数 */
  sinceSec: number;
  updatedAt: number;
}

/**
 * 状态聚合优先级。一个 agent 有多个会话时，取优先级最高的作为整体状态。
 *
 * WAITING 现在排在最前：它表示某个会话正卡着等你回答，这比
 * 「另一个会话报错了」更需要你介入——错误已经发生且不可逆，
 * 而阻塞是持续的时间浪费。详见 AGENT_STATES 上的语义说明。
 */
export const STATE_PRIORITY: Record<AgentState, number> = {
  WAITING: 5,
  ERROR: 4,
  BUSY: 3,
  IDLE: 1,
  OFFLINE: 0,
};

/**
 * 会话维度视图 —— 屏幕主视图用这个，不用 AgentView。
 *
 * 为什么按会话而非按 agent：固定三行 agent 时，没在跑的 agent 也要占满
 * 三分之一屏。按会话展开后空闲 agent 自然不占位，且能带上 detail
 * （BUSY 态几乎总有值，如 Bash/Edit），信息密度显著更高。
 *
 * AgentView 保留不动：ESP32 的 compact() 与 Phase 1 的既有消费方仍在用它。
 */
export interface SessionView {
  agent: AgentId;
  /** agent 显示名，如 'Claude Code' */
  label: string;
  /** 短名，窄屏用，如 'claude' */
  short: AgentId;
  sessionId: string;
  state: AgentState;
  turnEnd?: TurnEnd;
  /** cwd 的 basename */
  project?: string;
  /** 会话标题，屏幕主行显示；无标题时渲染层回退到 project */
  title?: string;
  /** BUSY 时是工具名，ERROR 时是「工具名: 错误首行」 */
  detail?: string;
  sinceSec: number;
  updatedAt: number;
  /**
   * 上下文已用 token 数。屏幕第二行显示成 `117k`。
   *
   * **只有分子没有分母**：三个数据源里只有 Codex 自报窗口大小，
   * Claude 的 transcript 里没有（只有模型名），要显示分母
   * 就得硬编码「模型名 → 窗口」表，那张表会随新模型静默失效。
   * 加上屏幕第二行放不下 `117k/1004k`（实测最坏需 267px、只有 233px），
   * 故统一只显示已用量。详见 tokens.ts 头部。
   *
   * 拿不到就不填（新会话、或该 agent 尚未跑完一个回合）。
   */
  tokens?: number;
  /** 来源设备名（取自 SessionState.device）。模拟器据此标注会话来自哪台机器。 */
  device?: string;
}

/**
 * 屏幕排序：保证「最需要你动手的」永远在第一屏。
 *
 * WAITING 置顶（甚至高于 ERROR）：重定义后它只表示「agent 卡着等你回答」，
 * 是屏幕上唯一「你不动它就永远不动」的状态，早看一分钟就早一分钟解锁。
 * ERROR 相比之下已经发生、不可逆，晚看几分钟不增加损失。
 *
 * BUSY 靠后是因为 agent 自己在干活，你不用管。
 *
 * 数值与 STATE_PRIORITY 逐项相同，但二者语义不同（一个是聚合代表状态、
 * 一个是屏幕排序），故仍分开定义，避免将来一方调整时误改另一方。
 * ⚠️ 只有【相对顺序】进入契约，绝对值不进；固件不得依赖具体数字。
 */
export const SCREEN_ORDER: Record<AgentState, number> = {
  WAITING: 5,
  ERROR: 4,
  BUSY: 3,
  IDLE: 1,
  OFFLINE: 0,
};

/** 屏幕排序所需字段。since 是进入当前状态的精确时间 (epoch ms)。 */
export interface ScreenSortKey {
  state: AgentState;
  since: number;
  agent: string;
  sessionId: string;
}

/**
 * 排序比较器：先按屏幕优先级，同级取最近进入该状态的，最后用 agent/sessionId 兜底保证稳定。
 *
 * ⚠️ 同级不能用 updatedAt：它在每条事件（含 15s 保活心跳、每秒 transcript 扫描）上都会刷新，
 * 状态没变也会让会话跳到同级首位，屏幕顺序因此持续轮转。since 只在状态切换时变，
 * 且与屏幕显示的持续时长同源，顺序与时长一致。
 */
export function compareForScreen(a: ScreenSortKey, b: ScreenSortKey): number {
  const d = SCREEN_ORDER[b.state] - SCREEN_ORDER[a.state];
  if (d !== 0) return d;
  if (a.since !== b.since) return b.since - a.since;
  if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
  return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
}

/**
 * 清洗会话标题。
 *
 * ⚠️ 标题不保证是干净的单行。实测 WorkBuddy 有会话的 title 是一整段
 * markdown：「跨仓库上下文共享是……方案：\n\n## 核心诉求」。
 * 直接送到屏幕上会把布局撑坏，所以统一在这里收口：
 *   1. 只取首行（\n 之后全部丢弃）
 *   2. 去掉 markdown 标题符号与首尾空白
 *   3. 长度硬上限 80 —— 屏幕端还会按实测像素宽再截一次，
 *      这里只是防止把几 KB 的文本塞进 store 和 SSE 帧
 *
 * 返回 undefined 表示「没有可用标题」，渲染层据此显示 Untitled。
 */
export function cleanTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;

  // 逐行找第一句有内容的：跳过空行与代码围栏。
  // 实测有用户把整段需求包在 ```text 里，只取首行会得到「```text」。
  for (const line of raw.split('\n')) {
    const t = line.replace(/^#+\s*/, '').trim();
    if (!t) continue;
    if (/^```/.test(t)) continue;
    return t.length > 80 ? t.slice(0, 80) : t;
  }
  return undefined;
}

/** 给 ESP32 的精简响应。字段名刻意短——嵌入式内存与 JSON 缓冲敏感。 */
export interface CompactAgent {
  /** name */
  n: string;
  /** state */
  s: AgentState;
  /** project */
  p?: string;
  /** session count */
  c: number;
  /** seconds in current state */
  t: number;
}

export interface CompactResponse {
  agents: CompactAgent[];
  /** 服务端时间 (epoch 秒)——用 秒 而非 ISO 字符串，省去 ESP32 解析日期 */
  ts: number;
}

/**
 * 给 ESP32 的会话维度精简响应（屏幕主接口）。
 *
 * 为什么不复用 CompactAgent：后者是 agent 聚合维度（固定三行、无标题、
 * 无 detail、排序用 STATE_PRIORITY），而屏幕要的是会话维度
 * （空闲 agent 不占位、带标题与 detail、排序用 SCREEN_ORDER）。
 * 二者语义不同，硬套会让固件做不出 Phase 2 已验收的界面。
 *
 * 字段名 1~2 字母：ArduinoJson 需预分配解析缓冲，名字越短缓冲越小越稳。
 *
 * ⚠️ 可选字段一律「缺席」而非 null——嵌入式端 null 判断更易出错。
 */
export interface ScreenSession {
  /** agent 短名 */
  a: AgentId;
  /** state */
  st: AgentState;
  /** 当前状态已持续秒数 */
  u: number;
  /** title（会话标题） */
  t?: string;
  /** project */
  p?: string;
  /** detail */
  d?: string;
  /** sessionId —— 固件本地时长自增的键（需与 a 组合，sessionId 跨 agent 可能重名） */
  i: string;
  /**
   * 上下文已用 token 数（原始值，**未**取整到 k）。
   *
   * 取整放在渲染层而非这里：固件与 Web 模拟器可能选择不同的显示粒度
   * （将来若要做进度条就需要原始值），契约里传原始数字最通用。
   *
   * 缺席 = 拿不到（不是 0）。0 是合法值，表示会话刚开始。
   */
  k?: number;
  /**
   * 来源设备名（取自 SessionState.device，即 collector 的 deviceId）。
   * 短键 dv = device。仅多机场景携带；单机/旧 collector 不带，固件据此在
   * 第三行右端标注会话来自哪台机器。缺席=无（与其它可选字段一致，不置 null）。
   */
  dv?: string;
}

export interface ScreenResponse {
  /** 会话列表，已按 SCREEN_ORDER 排序 */
  s: ScreenSession[];
  /**
   * 裁剪【前】的会话总数。
   * 固件用 n - 6 算「+N more」——不能用 s.length，那是裁剪后的。
   */
  n: number;
  /** 服务端时间 (epoch 秒) */
  ts: number;
}

/**
 * 扫描参数 —— shared 里所有「读本机磁盘」的函数都显式收它，
 * 避免 shared 依赖任一端（center / collector）的 config。
 *
 * center 与 collector 各自从自己的 config 构造后传入。
 *
 * ⚠️ recentWindowMs 必须等于各端 ttl.idleMs：sweep 会删除 age > idleMs 的会话，
 * 若扫描窗口大于 idleMs，回填进来的陈旧会话会被下一次 sweep 立刻删掉；
 * 小于则两套时间口径。两者必须相等。两端默认都是 16h（TTL_IDLE_SEC）。
 */
export interface ScanConfig {
  /** 活跃窗口 (ms)，原 recentWindowMs() = config.ttl.idleMs */
  recentWindowMs: number;
}
