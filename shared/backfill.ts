import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { type AgentEvent, type AgentState } from './types.ts';
import { isAskTool, piTitle } from './pi.ts';
import { scanWorkbuddySessions } from './workbuddy-sessions.ts';
import { codexTitleIndex } from './titles.ts';

/**
 * 启动回填适配器 —— 把 Claude / Codex 的历史会话补进分母。
 *
 * ══ 为什么需要它 ══
 *
 * Claude / Codex / pi / WorkBuddy 都是【hook 事件驱动】的——事件只在 agent
 * 实际动作时推来，服务端重启后内存清空，那些开着但此刻没动静的会话
 * 就彻底消失了，直到用户下次在里面敲一句话。
 *
 * 本模块在启动时扫一次磁盘，把重启前活着的会话补回来。
 *
 * ══ 一次性，不轮询 ══
 *
 * 只在启动时跑一次。之后实时状态完全交给 hook——hook 是推送的、
 * 亚秒级的，比轮询文件准得多。这里只负责「重启后别丢历史」。
 *
 * ══ 为什么不会与 hook 重复计数（实测验证）══
 *
 * store 以 `agent + sessionId` 为键。回填用的 sessionId 直接取自
 * 磁盘文件名，而 hook payload 里的 session_id 与文件名【完全一致】——
 * 拿 probe-output/ 的 248 条真实事件核对过：
 *
 *   claude: 226 条 transcript_path 的文件名含 session_id，不匹配 0
 *   codex :  22 条同上，不匹配 0
 *
 * 所以同一个会话无论从哪条路进来，都会收敛到同一条记录，不会翻倍。
 *
 * ⚠️ 反过来不成立：hook 见过的会话【不一定】有磁盘文件。实测有一个
 * Codex session_id 全盘搜不到 rollout 文件。所以回填是【补充】而非
 * 替代，不能指望它覆盖全部会话。
 */

// 扫描窗口由调用方传入（= 各端 ttl.idleMs，默认 16h），
// 保证三个端的分母口径统一。shared 不再持有 config，口径由两端各自传入。
// ⚠️ 每次扫描【开头取一次】存进局部变量，不要在循环里反复调用——
//    同一轮扫描内窗口必须恒定，否则先后两道筛选的口径会不一致。

/**
 * ⚠️【2026-08-05 实测踩过的坑】mtime 不等于「最后说话时间」。
 *
 * 现象：重启服务后屏幕上冒出一堆几天前的会话，且 IDLE 时长【完全相同】
 * （实测 8 条会话同为 40m58s）。
 *
 * 根因：Claude Code 会在【自身启动/刷新会话列表】时批量回写 transcript 的
 * 尾部元数据记录（`last-prompt`、`custom-title` 这类没有 timestamp 字段的
 * 客户端状态行）。这一下把一整批文件的 mtime 全刷成同一个时刻——
 *
 *   mtime 08-05 14:48:03  ← 元数据回写
 *   最后一条真实对话       2026-07-30T12:55:42Z  ← 实际是 6 天前
 *
 * 于是 12h 窗口把这些陈旧会话全放了进来，而 `ts = mtimeMs` 又让它们的
 * since 完全一致，屏幕上就是一排时间一模一样的 IDLE。
 *
 * 修法：活跃时间一律取【transcript 内最后一条带 timestamp 的真实记录】，
 * 只有解析不到时才退回 mtime。文件被 touch 不代表有人在说话。
 */

/** 解析记录里的 ISO timestamp，非法值返回 undefined（不能让 NaN 混进时间轴）。 */
function parseTs(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * 回填出的 BUSY 最长可信时长。
 *
 * ⚠️【实测踩过的坑】Codex 的 task_started / task_complete 是成对的，
 * 但会话中途被关掉时 task_complete 【永远不会】写入。实测有个会话
 * 停在 task_started 上，mtime 已是 42 分钟前——若直接判 BUSY，
 * 屏幕上会永久亮一盏假绿灯，这正是 TTL 机制要消灭的东西。
 *
 * 因此回填出的 BUSY 必须再过一道静默检查：超过这个窗口一律降为 IDLE。
 */
const BUSY_MAX_IDLE_MS = 5 * 60 * 1000;

/** 单个 transcript 最多读多少 —— 有些 Claude jsonl 接近 1MB。 */
const MAX_READ_BYTES = 2 * 1024 * 1024;

export interface BackfillSession {
  agent: 'claude' | 'codex' | 'pi' | 'workbuddy';
  sessionId: string;
  state: AgentState;
  cwd?: string;
  title?: string;
  detail?: string;
  /** 文件 mtime。仅供诊断展示——【不要】拿它当活跃时间，见上文 parseTs 处的说明。 */
  mtimeMs: number;
  /**
   * 真实活跃时间：transcript 内最后一条带 timestamp 的对话记录。
   * Claude/Codex/pi 解析不到时退回 mtimeMs；WorkBuddy 缺时间则不回填。
   * 状态判定、TTL、屏幕时长都以它为准。
   */
  activeAtMs: number;
  file: string;
}

/** 安全读文件，超大只读尾部（Codex 状态标记在尾部，Claude 走另一条路径）。 */
async function readCapped(file: string, size: number): Promise<string | undefined> {
  try {
    if (size <= MAX_READ_BYTES) return await readFile(file, { encoding: 'utf8' });
    const { open } = await import('node:fs/promises');
    const buf = Buffer.alloc(MAX_READ_BYTES);
    const fh = await open(file, 'r');
    try {
      await fh.read(buf, 0, MAX_READ_BYTES, size - MAX_READ_BYTES);
    } finally {
      await fh.close();
    }
    return buf.toString('utf8');
  } catch {
    return undefined;
  }
}

function parseLines(content: string): unknown[] {
  const out: unknown[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 截断处的半行 JSON，跳过 */
    }
  }
  return out;
}

/* ════════════════════════════ Claude ════════════════════════════ */

/**
 * 问询工具名（Claude 侧）。
 *
 * ⚠️ 两个 push 类 agent 的「向用户提问」工具各叫各的，不能共用一个名字判断：
 *   Claude → AskUserQuestion
 *   Codex  → request_user_input
 * 漏掉任一个，那个 agent 的 WAITING 就会被误判成 IDLE。
 */
const CLAUDE_ASK_TOOLS = new Set(['AskUserQuestion']);

interface ClaudeRecord {
  type?: string;
  isSidechain?: boolean;
  cwd?: string;
  timestamp?: string;
  message?: { content?: unknown; stop_reason?: string };
}

/**
 * 从 Claude transcript 推断状态。
 *
 * ══ 实测依据（14 个真实会话）══
 *
 * 尾部那条 assistant 记录的 stop_reason 把两种情况分得很干净：
 *
 *   stop_reason=tool_use + AskUserQuestion → 挂起问询，真在等你 → WAITING
 *   stop_reason=end_turn                   → 回合正常结束        → IDLE
 *
 * 实测 14 个会话里 13 个 end_turn、1 个挂着 AskUserQuestion，无歧义。
 *
 * ⚠️ 其余一律 IDLE，【刻意不回填 BUSY】。理由：Claude 的 transcript 没有
 * 「正在生成」标记，硬猜只会造假绿灯；而真在跑的会话 hook 会立刻推事件
 * 覆盖掉这个 IDLE（hook 是亚秒级的）。
 *
 * 宁可漏报不可误报——这与「单次工具失败（PostToolUseFailure）不判为 ERROR」
 * 是同一个取舍：实测中大量工具失败是 agent 正常探索的一部分（如 grep 无命中
 * 返回 exit 1），拿它们点亮屏幕上最醒目的红色大多是误报。
 * 状态宁愿晚一拍变准，也不要快一拍变错。
 */
export function claudeStateOf(records: ClaudeRecord[]): { state: AgentState; detail?: string } {
  const conv = records.filter(
    (r) => (r.type === 'user' || r.type === 'assistant') && r.isSidechain !== true,
  );
  const last = conv[conv.length - 1];
  if (!last) return { state: 'IDLE' };

  const content = last.message?.content;
  if (last.type === 'assistant' && Array.isArray(content)) {
    const asking = (content as Array<{ type?: string; name?: string }>).some(
      (b) => b?.type === 'tool_use' && typeof b.name === 'string' && CLAUDE_ASK_TOOLS.has(b.name),
    );
    if (asking) return { state: 'WAITING', detail: '等待回答' };
  }
  return { state: 'IDLE' };
}

/** 扫 ~/.claude/projects/<slug>/<sessionId>.jsonl */
async function scanClaude(now: number, windowMs: number): Promise<BackfillSession[]> {
  const root = join(homedir(), '.claude', 'projects');
  let slugs: string[];
  try {
    slugs = await readdir(root);
  } catch {
    return [];
  }

  const out: BackfillSession[] = [];

  await Promise.all(
    slugs.map(async (slug) => {
      const dir = join(root, slug);
      let files: string[];
      try {
        files = await readdir(dir);
      } catch {
        return;
      }

      await Promise.all(
        files
          .filter((f) => f.endsWith('.jsonl'))
          .map(async (f) => {
            const file = join(dir, f);
            let size: number;
            let mtimeMs: number;
            try {
              const st = await stat(file);
              if (now - st.mtimeMs > windowMs) return;
              size = st.size;
              mtimeMs = st.mtimeMs;
            } catch {
              return;
            }

            const content = await readCapped(file, size);
            if (!content) return;
            const records = parseLines(content) as ClaudeRecord[];

            // ⚠️ 跳过没有真实对话的空壳会话。实测有些 jsonl 只有
            // queue-operation / last-prompt / system 记录（新建后没说话，
            // 或纯客户端状态记录）。把它们填进去会凭空虚增分母。
            const conv = records.filter(
              (r) => (r.type === 'user' || r.type === 'assistant') && r.isSidechain !== true,
            );
            if (conv.length === 0) return;

            // 真实活跃时间取【最后一条带 timestamp 的对话记录】，而非 mtime。
            // 只有对话记录才算数：last-prompt / custom-title 这些元数据行既没有
            // timestamp、又恰恰是污染 mtime 的元凶。
            //
            // ⚠️ 不能假设 timestamp 单调递增就直接取末条——超大文件走的是
            // 「只读尾部」分支，截断后首条可能是半行；这里取所有可解析值的
            // 最大值，对乱序与截断都稳。
            let activeAtMs = 0;
            for (const r of conv) {
              const ts = parseTs(r.timestamp);
              if (ts !== undefined && ts > activeAtMs) activeAtMs = ts;
            }
            // 一条都解析不出来（老格式/全被截断）才退回 mtime。
            if (activeAtMs === 0) activeAtMs = mtimeMs;

            // ⚠️ 【关键】拿真实时间【再筛一次】窗口。
            // 上面那道 mtime 预筛只是省 I/O，它挡不住被元数据回写刷新过的
            // 陈旧会话——正是这些会话造成了「重启后翻出几天前的对话」。
            if (now - activeAtMs > windowMs) return;

            const { state, detail } = claudeStateOf(records);

            // cwd 从记录里取（比 slug 反推可靠 —— slug 是有损编码）
            const cwd = records.find((r) => typeof r.cwd === 'string')?.cwd;

            out.push({
              agent: 'claude',
              sessionId: basename(f, '.jsonl'),
              state,
              cwd,
              detail,
              mtimeMs,
              activeAtMs,
              file,
            });
          }),
      );
    }),
  );

  return out;
}

/* ════════════════════════════ Codex ════════════════════════════ */

/**
 * rollout 文件名 → sessionId。
 * 形如 `rollout-2026-07-31T18-05-17-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.jsonl`
 * （末段是 36 位 UUID）
 *
 * ⚠️ 不能用 split('-') 数段 —— 时间戳里也全是横杠，实测那样会把 UUID
 * 从中间截断，导致标题索引匹配不上。必须用正则锚定 36 位 UUID。
 */
const ROLLOUT_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{36})\.jsonl$/i;

interface CodexRecord {
  type?: string;
  timestamp?: string;
  payload?: { type?: string; cwd?: string; payload?: { cwd?: string } };
}

/**
 * 从 Codex rollout 推断状态。
 *
 * ══ 为什么 Codex 的判定是确定的 ══
 *
 * rollout jsonl 里有【确定性】的 task_started / task_complete 事件对，
 * 不需要靠 mtime 猜。实测 8 个会话中 7 个完美配对。
 *
 * ⚠️ 但【不能用计数】（started > complete 就算 BUSY）。实测那个第 8 个会话
 * 是 7/6 —— 中途被关掉，task_complete 永远不会来，计数法会让它永远 BUSY。
 * 正确做法是【取最后一个标记】，再叠加 BUSY_MAX_IDLE_MS 静默检查。
 * 两道保险后，8 个会话全部落到正确状态。
 */
export function codexStateOf(records: CodexRecord[], idleMs: number): AgentState {
  let marker: string | undefined;
  for (const r of records) {
    const pt = r.payload?.type;
    if (pt === 'task_started' || pt === 'task_complete') marker = pt;
  }
  if (marker === 'task_started' && idleMs <= BUSY_MAX_IDLE_MS) return 'BUSY';
  return 'IDLE';
}

/**
 * 扫 ~/.codex/sessions/<年>/<月>/<日>/rollout-*.jsonl
 *
 * ⚠️ 刻意【不扫】 ~/.codex/archived_sessions —— 那是用户明确归档的，
 * 不该再出现在「当前在忙什么」的屏幕上。
 */
async function scanCodex(now: number, windowMs: number): Promise<BackfillSession[]> {
  const root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  const titles = await codexTitleIndex();
  const out: BackfillSession[] = [];

  /** 递归下探 年/月/日 三层 */
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }

    if (depth < 3) {
      await Promise.all(entries.map((e) => walk(join(dir, e), depth + 1)));
      return;
    }

    await Promise.all(
      entries.map(async (f) => {
        const m = ROLLOUT_RE.exec(f);
        if (!m?.[1]) return;
        const sessionId = m[1];
        const file = join(dir, f);

        let size: number;
        let mtimeMs: number;
        try {
          const st = await stat(file);
          if (now - st.mtimeMs > windowMs) return;
          size = st.size;
          mtimeMs = st.mtimeMs;
        } catch {
          return;
        }

        const content = await readCapped(file, size);
        if (!content) return;
        const records = parseLines(content) as CodexRecord[];

        // 与 Claude 同理：rollout 每条记录都自带顶层 timestamp，用它而非 mtime。
        // Codex 目前未观测到批量回写，但判定依据统一才不会两边行为漂移。
        let activeAtMs = 0;
        for (const r of records) {
          const ts = parseTs(r.timestamp);
          if (ts !== undefined && ts > activeAtMs) activeAtMs = ts;
        }
        if (activeAtMs === 0) activeAtMs = mtimeMs;

        if (now - activeAtMs > windowMs) return;

        // 静默时长同样以真实活跃时间计算，否则 BUSY 的 5min 静默检查
        // 会被一次无关的文件 touch 重新「续命」。
        const state = codexStateOf(records, now - activeAtMs);
        const meta = records.find((r) => r.type === 'session_meta');
        const cwd = meta?.payload?.cwd ?? meta?.payload?.payload?.cwd;

        out.push({
          agent: 'codex',
          sessionId,
          state,
          cwd,
          title: titles.get(sessionId),
          mtimeMs,
          activeAtMs,
          file,
        });
      }),
    );
  };

  await walk(root, 0);
  return out;
}

/* ════════════════════════════ pi ════════════════════════════ */

/**
 * pi 会话文件名 → sessionId。
 * 形如 `2026-08-25T10-34-21-0123_36位uuid.jsonl`（时间戳内也是横杠，
 * 与 Codex 的 ROLLOUT_RE 同理用正则锚定，不能 split('-')）。
 *
 * 目录：~/.pi/agent/sessions/--<cwd编码>--/，会话树的 cwd 在文件头行，
 * 所以 sessionId 靠文件名、cwd 靠读头（scanPi 里做）。
 */
const PI_SESSION_RE = /^[\dT:-]+_([0-9a-f-]{36})\.jsonl$/i;

interface PiRecord {
  type?: string;
  timestamp?: string;
  cwd?: string;
  name?: string;
  message?: {
    role?: string;
    content?: unknown;
    stopReason?: string;
  };
}

/**
 * 从 pi 会话 jsonl 推断状态。
 *
 * 判定依据与 pi.ts 的 push 侧同源：尾部最后一条 assistant 的
 * toolCall（stopReason==='toolUse'）若是问询类工具 → WAITING。
 * 其余一律 IDLE——理由同 claudeStateOf：transcript 没有「正在生成」
 * 标记，硬猜 BUSY 只会造假绿灯；真在跑的会话扩展会立刻推事件覆盖。
 */
export function piStateOf(records: PiRecord[]): { state: AgentState; detail?: string } {
  const conv = records.filter((r) => r.type === 'message');
  for (let i = conv.length - 1; i >= 0; i--) {
    const m = conv[i]!.message;
    if (m?.role !== 'assistant') continue;
    // 最后一条 assistant：只有它还没被后续 toolResult 兑现，才算挂起
    const isLastAssistant = !conv
      .slice(i + 1)
      .some((r) => r.message?.role === 'toolResult' || r.message?.role === 'user');
    if (!isLastAssistant) return { state: 'IDLE' };
    if (m.stopReason === 'toolUse' && Array.isArray(m.content)) {
      const ask = (m.content as Array<{ type?: string; name?: string }>).some(
        (b) => b?.type === 'toolCall' && typeof b.name === 'string' && isAskTool(b.name),
      );
      if (ask) return { state: 'WAITING', detail: '等待回答' };
    }
    return { state: 'IDLE' };
  }
  return { state: 'IDLE' };
}

/**
 * 扫 ~/.pi/agent/sessions/--*--/*.jsonl
 *
 * pi 的 jsonl 每条都有顶层 timestamp（含 header），活跃时间取最大值即可；
 * 未观测到 Claude 那种元数据批量回写，但统一走「真实时间再筛一次」逻辑，
 * 两边行为不漂移。
 */
async function scanPi(now: number, windowMs: number): Promise<BackfillSession[]> {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
  const root = join(agentDir, 'sessions');
  let dirs: string[];
  try {
    dirs = await readdir(root);
  } catch {
    return []; // pi 没装/没跑过
  }

  const out: BackfillSession[] = [];

  await Promise.all(
    dirs.map(async (dir) => {
      const dp = join(root, dir);
      let files: string[];
      try {
        files = await readdir(dp);
      } catch {
        return;
      }

      await Promise.all(
        files.map(async (f) => {
          const m = PI_SESSION_RE.exec(f);
          if (!m?.[1]) return;
          const sessionId = m[1];
          const file = join(dp, f);

          let size: number;
          let mtimeMs: number;
          try {
            const st = await stat(file);
            if (now - st.mtimeMs > windowMs) return;
            size = st.size;
            mtimeMs = st.mtimeMs;
          } catch {
            return;
          }

          const content = await readCapped(file, size);
          if (!content) return;
          const records = parseLines(content) as PiRecord[];

          // 空壳会话（只有 header，没说过话）不算数，与 Claude 同理
          if (!records.some((r) => r.type === 'message')) return;

          let activeAtMs = 0;
          for (const r of records) {
            const ts = parseTs(r.timestamp);
            if (ts !== undefined && ts > activeAtMs) activeAtMs = ts;
          }
          if (activeAtMs === 0) activeAtMs = mtimeMs;

          if (now - activeAtMs > windowMs) return;

          // cwd：header（首条 type=session）里自带
          const cwd = records.find((r) => r.type === 'session' && typeof r.cwd === 'string')?.cwd;
          const { state, detail } = piStateOf(records);
          // 标题：session_info 命名优先，否则首条用户消息（piTitle 流式读，不重复解析全文）
          const title = await piTitle(file).catch(() => undefined);

          out.push({
            agent: 'pi',
            sessionId,
            state,
            cwd,
            title,
            detail,
            mtimeMs,
            activeAtMs,
            file,
          });
        }),
      );
    }),
  );

  return out;
}

/* ════════════════════════════ 对外接口 ════════════════════════════ */

/** 扫描 Claude + Codex + pi + WorkBuddy 的历史会话（供诊断端点复用）。 */
export async function scanBackfill(now = Date.now(), windowMs: number): Promise<BackfillSession[]> {
  const [claude, codex, pi, workbuddy] = await Promise.all([
    scanClaude(now, windowMs),
    scanCodex(now, windowMs),
    scanPi(now, windowMs),
    scanWorkbuddySessions(now, windowMs),
  ]);
  return [
    ...claude,
    ...codex,
    ...pi,
    ...workbuddy.map((session) => ({ ...session, agent: 'workbuddy' as const })),
  ].sort((a, b) => b.activeAtMs - a.activeAtMs);
}

/**
 * 转成统一事件。
 *
 * ⚠️ ts 用真实活跃时间而非 now：用 now 会让 TTL
 * 衰减永远不触发，历史会话就再也不会被清理掉了。
 *
 * ⚠️ 也【不能】用 mtime：它会被 Claude 的元数据回写批量刷新，导致一堆
 * 陈旧会话的 since 挤在同一时刻（屏幕上表现为一排时长完全相同的 IDLE）。
 */
export async function collectBackfillEvents(now = Date.now(), windowMs: number): Promise<AgentEvent[]> {
  return (await scanBackfill(now, windowMs)).map((s) => ({
    agent: s.agent,
    sessionId: s.sessionId,
    state: s.state,
    cwd: s.cwd,
    title: s.title,
    detail: s.detail,
    ts: s.activeAtMs,
    rawEvent: `backfill:${s.state}`,
  }));
}
