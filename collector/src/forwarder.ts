import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEventReceipt } from '../../shared/event-protocol.ts';
import { isAgentId, type AgentEvent } from '../../shared/types.ts';
import type { CollectorConfig } from './config.ts';

/**
 * 转发器 + 离线队列。
 *
 * emit(event) 立即返回（不阻塞 hook 调用方），异步把事件转发到中心 /events。
 * 中心不可达时落盘到 queue.jsonl，恢复后按 ts 顺序回放。
 *
 * ══ 已知限制 ══
 * 中心 store.apply 的乱序保护只有 1s 容差（now < prev.updatedAt - 1000 丢弃）。
 * 中心断几分钟、积压回放时，旧状态可能晚于新状态到达被打穿，短暂状态回退。
 * v1 不做事务压缩，接受「短暂回退、下个真实事件纠正」。
 *
 * ══ probe ══
 * probe 模式下原始上报落盘到本地（从中心 probe-output 搬来，落 collector 本机）。
 */

const QUEUE_PATH = join(homedir(), '.agent-dashboard-collector', 'queue.jsonl');
const MAX_BATCH_SIZE = 256;

/** 回放/探测循环间隔。中心断连后每 5s 探测一次是否恢复。 */
const REPLAY_INTERVAL_MS = 5_000;

export interface Forwarder {
  /** 快路径入口：立即返回，异步转发。 */
  emit(event: AgentEvent): void;
  /** 主动 flush 队列（关闭时用） */
  flush(): Promise<void>;
  /** 启动后台回放循环 */
  startReplay(): void;
  stop(): void;
}

/** 心跳上报的 agent 槽位（与 collector.ts 的 AgentSlot 同构，避免循环 import）。 */
export interface HeartbeatAgentSlot {
  label: string;
  mode: 'push' | 'poll';
  enabled: boolean;
  present: boolean;
}

/** 心跳 body 里由 collector 运行态提供的部分。 */
export interface HeartbeatStatus {
  /** collector 进程启动时间 (epoch ms) */
  startedAt?: number;
  agents?: HeartbeatAgentSlot[];
}

/** 心跳配置：deviceId 必填，getStatus 提供运行态元数据（启动后才就绪）。 */
export interface HeartbeatOpts {
  deviceId: string;
  getStatus?: () => HeartbeatStatus;
}

export function createForwarder(
  cfg: CollectorConfig,
  log: { warn: (m: string) => void; info: (m: string) => void },
  /** 中心从断连恢复时触发：main 据此重跑 backfill + 重置 enricher 缓存。 */
  onReconnect?: () => void,
  /** presence 心跳：每轮 replay 探测时 POST /heartbeat，上报 deviceId 等元数据。 */
  heartbeat?: HeartbeatOpts,
): Forwarder {
  // 待发缓冲：emit 立即塞进来，一个定时器批量发。
  let buffer: AgentEvent[] = [];
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let replayTimer: NodeJS.Timeout | undefined;
  // 上次探测到的中心 uptime（process.uptime()，进程启动后秒数，重启归零）。
  // 用它判定中心是否重启：uptime 回退 = 内存被清 = 必须重跑 backfill + 重推富信息。
  let lastUptime: number | undefined;
  // onReconnect 去重：一次重启只触发一次（避免 uptime 抖动重复回放）。
  let reconnectArmed = false;
  let warnedLegacyReceipt = false;

  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  // 本地这一跳免鉴权；collector→中心那一跳带 token。
  if (cfg.token) headers['authorization'] = `Bearer ${cfg.token}`;

  /**
   * 触发一次「中心重启后的恢复」回调。
   *
   * 中心重启后内存清空：
   *   · Claude/Codex 的 idle 历史会话会从屏幕消失 → main 重跑 backfill 补回；
   *   · title/tokens 也丢了，而 collector 侧 rememberPushed 还记着旧值，
   *     enricher 会误判「没变化」不重推 → resetPushed 强制下个 tick 全量重推。
   *
   * ══ 为什么用 uptime 回退判定，而不是「探测到 down 再 up」══
   * 中心重启很快（~2s），5s 探测间隔可能完全错过 down 窗口（探测前 up、探测后也 up）。
   * 而 uptime 是单调递增的进程时钟，重启必然归零——回退是确定性的重启信号，
   * 与探测时机无关。同时纯网络抖动（中心没重启、内存没清）uptime 不回退，
   * 不会误触发（那种情况队列自己回放即可，无需 backfill）。
   */
  function triggerReconnect(): void {
    if (!onReconnect || reconnectArmed) return;
    reconnectArmed = true;
    // 异步触发：避免在 replayTick 调用栈里重入 emit→forwarder.emit→scheduleFlush→send。
    queueMicrotask(() => {
      reconnectArmed = false;
      try {
        onReconnect();
      } catch (err) {
        log.warn(`重连回调异常：${String(err)}`);
      }
    });
  }

  /**
   * POST /heartbeat：上报 collector presence，同时拿回中心 uptime 用于重启检测。
   *
   * 替代旧 GET /health 探测——一次请求同时承担「我在线」与「中心你重启没」两件事。
   * /health 仍保留（给安装器/外部监控免鉴权用）；/heartbeat 走与 /events 同口径
   * 的 token 鉴权，是 collector↔center 的内部通道。
   *
   * ⚠️ 未传 heartbeat（旧调用方）时直接返回 {ok:false}——向后兼容，逐步迁移时
   *   不至于让未接入的 collector 误判中心挂了。但正式接入后必须传 heartbeat。
   */
  async function beatCenter(): Promise<{ ok: boolean; uptime?: number }> {
    if (!heartbeat) return { ok: false };
    try {
      const body = JSON.stringify({
        deviceId: heartbeat.deviceId,
        port: cfg.port,
        centerUrl: cfg.centerUrl,
        ...heartbeat.getStatus?.(),
      });
      const res = await fetch(`${cfg.centerUrl.replace(/\/$/, '')}/heartbeat`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return { ok: false };
      const j = (await res.json()) as { ok?: boolean; uptime?: number };
      return { ok: true, uptime: j.uptime };
    } catch {
      return { ok: false };
    }
  }

  async function writeProbe(event: AgentEvent): Promise<void> {
    if (!cfg.probe || !isAgentId(event.agent)) return;
    try {
      await mkdir(cfg.probeDir, { recursive: true });
      const line = JSON.stringify({ at: new Date().toISOString(), event }) + '\n';
      await appendFile(join(cfg.probeDir, `${event.agent}-forwarded.jsonl`), line, 'utf8');
    } catch {
      /* 探针失败不影响主流程 */
    }
  }

  async function enqueueToDisk(events: AgentEvent[]): Promise<void> {
    if (events.length === 0) return;
    try {
      await mkdir(join(homedir(), '.agent-dashboard-collector'), { recursive: true });
      const lines = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
      await appendFile(QUEUE_PATH, lines, 'utf8');
    } catch (err) {
      log.warn(`离线队列写入失败：${String(err)}`);
    }
  }

  /** 返回仍需重试的事件；HTTP 成功不代表事件已被中心接受。 */
  async function send(events: AgentEvent[], recordProbe = false): Promise<AgentEvent[]> {
    const retry: AgentEvent[] = [];
    for (let offset = 0; offset < events.length; offset += MAX_BATCH_SIZE) {
      const batch = events.slice(offset, offset + MAX_BATCH_SIZE);
      try {
        // deviceId 随事件本身进出离线队列，批量体仍只发 { events }。
        const res = await fetch(`${cfg.centerUrl.replace(/\/$/, '')}/events`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ events: batch }),
          // 转发不在 agent 关键路径上（hook 已被本地 ack），但仍给个上限避免挂死。
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          retry.push(...batch);
          continue;
        }
        const raw: unknown = await res.json();
        const receipt = parseEventReceipt(raw, batch.length);
        if (!receipt) {
          // 仅显式旧协议成功可兼容；未知版本或损坏的 v2 不能降级为成功。
          const legacy = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
            && !('protocolVersion' in raw) && 'ok' in raw && raw.ok === true;
          if (!legacy) {
            retry.push(...batch);
            continue;
          }
          if (!warnedLegacyReceipt) {
            warnedLegacyReceipt = true;
            log.warn('旧中心不提供接收回执，无法确认事件是否被接受');
          }
        }
        const rejected = new Map(receipt?.rejected.map((item) => [item.index, item]));
        const permanent = new Map<string, number>();
        for (const [index, event] of batch.entries()) {
          const rejection = rejected.get(index);
          if (rejection?.retryable) {
            retry.push(event);
          } else if (rejection) {
            permanent.set(rejection.reason, (permanent.get(rejection.reason) ?? 0) + 1);
          } else if (recordProbe) {
            // 保持原行为：只探针在线转发，不重复记录离线回放。
            void writeProbe(event);
          }
        }
        for (const [reason, count] of permanent) {
          log.warn(`中心永久拒绝 ${count} 条事件（reason=${JSON.stringify(reason.slice(0, 80))}），不再重试`);
        }
      } catch {
        // 网络失败、无法解析 JSON、无效回执均保留该批事件。
        retry.push(...batch);
      }
    }
    return retry;
  }

  async function flushBuffer(): Promise<void> {
    if (buffer.length === 0) return;
    const batch = buffer;
    buffer = [];
    // 只有暂时拒绝或未确认的子集落盘；接受和永久拒绝都不再重发。
    await enqueueToDisk(await send(batch, true));
  }

  function scheduleFlush(): void {
    if (stopped) return;
    if (timer) return;
    // 100ms 批量窗口：hook 事件往往成簇到达，攒一批一次发，减少请求数。
    timer = setTimeout(() => {
      timer = undefined;
      void flushBuffer().catch(() => {});
    }, 100);
    timer.unref?.();
  }

  /** 从磁盘队列读回积压事件。每行一个 JSON。 */
  async function readQueue(): Promise<AgentEvent[]> {
    try {
      const { readFile, unlink } = await import('node:fs/promises');
      const text = await readFile(QUEUE_PATH, 'utf8');
      // 读到就删，避免重复回放（发不出去会重新 enqueue）
      await unlink(QUEUE_PATH).catch(() => {});
      const out: AgentEvent[] = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as AgentEvent);
        } catch {
          /* 坏行跳过 */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async function replayTick(): Promise<void> {
    if (stopped) return;
    try {
      // 每轮都 POST /heartbeat：用返回的 uptime 回退判定中心是否重启（见 triggerReconnect 注释）。
      // 不依赖有没有积压事件——否则「中心重启期间无 agent 活动」时永远发现不了。
      const probe = await beatCenter();
      if (probe.ok && probe.uptime !== undefined) {
        if (lastUptime !== undefined && probe.uptime < lastUptime) {
          log.info(`检测到中心重启（uptime ${lastUptime}→${probe.uptime}），重跑 backfill 并重推富信息`);
          triggerReconnect();
        }
        lastUptime = probe.uptime;
      }
      // probe 失败（中心不可达）时 lastUptime 保留不动——恢复后 uptime 必然更小，
      // 同样会触发上面的回退判定。中心真的不可达期间，积压事件继续走队列回放。

      const pending = await readQueue();
      if (pending.length > 0) {
        // 按 ts 排序，尽量有序回放（仍受中心 1s 乱序容差限制）
        pending.sort((a, b) => a.ts - b.ts);
        // Historical state is useful after reconnect, historical celebrations are not.
        const retry = await send(pending.map(({ turnEnd: _turnEnd, ...event }) => event));
        if (retry.length > 0) {
          // 只重新落盘未确认/暂时拒绝的子集，不能重复发送已接受事件。
          await enqueueToDisk(retry);
          log.warn(`中心未确认接受，${retry.length} 条事件留在队列重试`);
        } else {
          log.info(`回放处理积压事件 ${pending.length} 条`);
        }
      }
    } catch (err) {
      log.warn(`回放异常：${String(err)}`);
    } finally {
      if (!stopped) {
        replayTimer = setTimeout(() => void replayTick(), REPLAY_INTERVAL_MS);
        replayTimer?.unref?.();
      }
    }
  }

  return {
    emit(event: AgentEvent): void {
      buffer.push(event);
      scheduleFlush();
    },
    async flush(): Promise<void> {
      // 关闭时把内存缓冲也发出去
      await flushBuffer();
    },
    startReplay(): void {
      // 启动时先跑一次（把上次崩溃遗留的队列回放），再进 5s 循环
      void replayTick();
    },
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (replayTimer) clearTimeout(replayTimer);
    },
  };
}

// WAITING 登记/回查不放在 forwarder 里——forwarder 只管「把事件送到中心」
// 这一件纯转发的事。WAITING 的观察表由 main 的 emit 包装层维护、enricher 回查，
// 职责分离，forwarder 不持有 Registry。
