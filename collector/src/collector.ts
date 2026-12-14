/**
 * collector 编排核心 —— 与运行时宿主解耦的可复用启动器。
 *
 * 把原本写死在 main.ts 里的启动/关闭流程抽出来，参数化「配置」与「日志」，
 * 使同一份 collector 逻辑既能被 CLI 入口（main.ts / launchd）驱动，也能被
 * Electron 主进程驱动。宿主只需：
 *   const handle = await startCollector(cfg, { log, onStatus });
 *   …
 *   await handle.stop();   // 优雅关闭，不调 process.exit
 *
 * 职责链（与 main.ts 原注释一致）：
 *   hook / 回填  →  emit(包装层: 登记 registry + WAITING 观察)  →  forwarder(快路径 /events)
 *                                              ↓ 2s tick
 *                                          enricher(慢路径: title/tokens → /enrich; WAITING 回查 → IDLE)
 *
 * emit 是唯一的快路径入口，被 http / 插件 / 回填 / enricher 共用。
 * 它在 forwarder.emit 之外多包一层 registry 书写：track 活跃会话、登记/移除
 * WAITING 观察。这层书写的产物只给 enricher 慢路径用，不影响转发本身。
 */

import { collectBackfillEvents } from '../../shared/backfill.ts';
import { agentLabelOf, cleanAgentLabel, isAgentId, type AgentEvent, type AgentId } from '../../shared/types.ts';
import { EVENT_PROTOCOL_VERSION } from '../../shared/event-protocol.ts';
import type { CollectorConfig } from './config.ts';
import { resolveDeviceId } from './device.ts';
import { createForwarder } from './forwarder.ts';
import { createEnricher } from './enricher.ts';
import { startHttp } from './http.ts';
import type { IngestParser, AgentPlugin, AgentPluginContext } from './plugins/types.ts';
import { Registry } from './registry.ts';
import { ClaudePlugin } from './plugins/claude.ts';
import { CodexPlugin } from './plugins/codex.ts';
import { PiPlugin } from './plugins/pi.ts';
import { WorkBuddyPlugin } from './plugins/workbuddy.ts';
import { LogBuffer } from './control/logbuf.ts';
import { startSerialBridge, type SerialBridgeHandle } from './serial/bridge.ts';

export interface CollectorLogger {
  info: (m: string) => void;
  warn: (m: string) => void;
}

/** 插件探测结果，供 GUI 展示「哪些 agent 检测到 / 启用」。 */
export interface AgentSlot {
  label: string;
  mode: 'push' | 'poll';
  /** 配置里是否启用 */
  enabled: boolean;
  /** 本机是否检测到该 agent */
  present: boolean;
}

/** collector 运行态快照，供托盘图标 / 配置窗状态栏显示。 */
export interface CollectorStatus {
  running: boolean;
  deviceId: string;
  centerUrl: string;
  port: number;
  agents: AgentSlot[];
  startedAt: number;
}

export interface CollectorOptions {
  /** 日志出口。缺省走 console（CLI 场景）。Electron 传入以把日志转发到 renderer。 */
  log?: CollectorLogger;
  /** 状态变化时回调（启动完成、各插件探测结果就绪后触发一次；stop 后触发 running=false）。 */
  onStatus?: (status: CollectorStatus) => void;
  /** Host-supplied plugin set. Omit to use bundled plugins; no center registration required. */
  plugins?: AgentPlugin[];
}

export interface CollectorHandle {
  /** 优雅关闭：停 enricher / 插件 / http / flush 队列 / 停 forwarder。不调 process.exit。 */
  stop(): Promise<void>;
  /** 当前运行态快照。 */
  getStatus(): CollectorStatus;
}

/** 按插件 id 查 cfg.enabled。 */
function isEnabled(p: AgentPlugin, cfg: CollectorConfig): boolean {
  const id = Array.isArray(p.id) ? p.id[0] : p.id;
  if (id === 'claude') return cfg.enabled.claude;
  if (id === 'codex') return cfg.enabled.codex;
  if (id === 'pi') return cfg.enabled.pi;
  if (id === 'workbuddy') return cfg.enabled.workbuddy;
  return true;
}

/**
 * 给关闭路径的每个 await 一个硬上限。fastify close 可能因残留 keep-alive
 * 连接等待、forwarder.flush 的 send 在中心不可达时要等 5s abort——都可能
 * 在退出时拖死进程（托盘图标不消失的根因）。到点即放弃等待，绝不把退出
 * 卡在网络/连接上（与 report-event.sh 的「1s 超时、绝不阻塞」一脉相承）。
 */
async function withTimeout(p: Promise<unknown>, ms: number): Promise<void> {
  let t: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      p,
      new Promise<void>((r) => {
        t = setTimeout(r, ms);
        t.unref?.();
      }),
    ]);
  } catch {
    /* 忽略——关闭路径绝不因失败而中断后续清理 */
  } finally {
    if (t) clearTimeout(t);
  }
}

/**
 * 启动一个 collector 实例。返回的 handle 可 stop()。
 *
 * 同一进程内不要并发启动两个实例——它们会抢同一个本地端口（cfg.port）。
 * Electron 用 requestSingleInstanceLock 在更上层保证只有一个 app 进程。
 */
export async function startCollector(
  cfg: CollectorConfig,
  opts: CollectorOptions = {},
): Promise<CollectorHandle> {
  const log: CollectorLogger = opts.log ?? {
    info: (m: string): void => console.log(`[collector] ${m}`),
    warn: (m: string): void => console.warn(`[collector] ${m}`),
  };

  const deviceId = resolveDeviceId(cfg.deviceName);
  log.info(`deviceId = ${deviceId}`);
  log.info(`center = ${cfg.centerUrl}`);
  log.info(`scan window = ${cfg.scan.recentWindowMs}ms`);

  // 提前声明，供 forwarder 心跳闭包引用——它们在后面才赋值（插件探测后 / 就绪后），
  // 闭包在调用时取最新值即可，不在这两行赋值没关系。
  let agentSlots: AgentSlot[] = [];
  let startedAt = 0;
  // 串口桥接 handle，stop() 闭包引用；启动时才赋值（见下方 serial 分支）。
  let serialBridge: SerialBridgeHandle | null = null;

  const registry = new Registry();
  const pluginLabels = new Map<AgentId, string>();
  const forwarder = createForwarder(cfg, log, () => {
    // 中心从断连恢复：补回重启后丢失的历史会话 + 强制 enricher 重推 title/tokens。
    log.info('中心恢复，重跑 backfill 并重置 enricher 缓存');
    void runBackfill();
    registry.resetPushed();
  }, {
    deviceId,
    getStatus: () => ({ startedAt, agents: agentSlots }),
  });

  // collector→中心那一跳的公共请求头（本地 /ingest 这一跳免鉴权）。
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.token) headers['authorization'] = `Bearer ${cfg.token}`;

  /**
   * 唯一的快路径 emit。在 forwarder.emit 之外做 registry 书写：
   *   - ENDED → untrack（会话结束，enricher 不再管它）
   *   - 其它  → track（enricher 每 2s 遍历活跃会话算 title/tokens）
   *   - WAITING 且带回查路径 → 登记观察（Codex 审批允许无 toolUseId）
   *   - 非 WAITING → 移除观察（已离开阻塞，不用再回查）
   *
   * 这层书写是同步的、绝不能抛——抛了会断掉转发。try 兜底，失败只丢书签不丢事件。
   */
  function emit(event: AgentEvent): void {
    try {
      if (event.state === 'ENDED') {
        registry.untrack(event.agent, event.sessionId);
      } else {
        registry.track(event.agent, event.sessionId, event.cwd);
        registry.updateWaiting(event);
      }
    } catch (err) {
      log.warn(`emit 书写异常（已忽略，事件仍转发）：${String(err)}`);
    }
    // 统一盖 deviceId：无论事件来自 hook / 回填 / enricher 的 IDLE 回放，
    // 都走这个 emit 包装层，故每条转发到中心的事件都带来源设备标识。
    // 中心 store.apply 据此写 SessionState.device，模拟器据此标注会话归属机器。
    forwarder.emit({ ...event, agentLabel: pluginLabels.get(event.agent) ?? agentLabelOf(event.agent), deviceId });
  }

  /**
   * 慢路径 pushEnrich：fire-and-forget POST /enrich，返回是否送达。
   * 没送达时 enricher 不 rememberPushed，下个 tick 重推——/enrich 没有离线队列，
   * 只能靠这种「不确认就重试」保证最终一致。
   */
  async function pushEnrich(e: {
    agent: AgentId;
    sessionId: string;
    title?: string;
    tokens?: number;
  }): Promise<boolean> {
    try {
      const res = await fetch(`${cfg.centerUrl.replace(/\/$/, '')}/enrich`, {
        method: 'POST',
        headers,
        body: JSON.stringify(e),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return false;
      const receipt = await res.json() as { protocolVersion?: number; ok?: boolean; accepted?: boolean } | null;
      // Legacy centers only returned {ok:true}; v2 explicitly confirms metadata acceptance.
      return receipt?.ok === true && (receipt.protocolVersion === undefined ||
        (receipt.protocolVersion === EVENT_PROTOCOL_VERSION && receipt.accepted === true));
    } catch {
      return false;
    }
  }

  const enricher = createEnricher({ cfg, registry, emit, pushEnrich, log });

  // ── 插件：push 插件先 start（注册 parser），http 才有路由表可用 ──
  const parsers = new Map<AgentId, IngestParser>();
  const ctx: AgentPluginContext = {
    deviceId,
    emit,
    registerIngest: (agent, parse) => {
      parsers.set(agent, parse);
    },
    scan: cfg.scan,
    log,
  };

  const pluginCandidates: AgentPlugin[] = opts.plugins ?? [
    new ClaudePlugin(),
    new CodexPlugin(),
    new PiPlugin(),
    new WorkBuddyPlugin(),
  ];
  const started: AgentPlugin[] = [];

  for (const p of pluginCandidates) {
    const ids: readonly string[] = typeof p.id === 'string' ? [p.id] : p.id;
    if (!ids.length || ids.some((id) => !isAgentId(id) || pluginLabels.has(id))) {
      throw new Error(`Invalid or duplicate plugin IDs: ${ids.join(',')}`);
    }
    for (const id of ids) {
      pluginLabels.set(id, cleanAgentLabel(p.labels?.[id])
        ?? (ids.length === 1 ? cleanAgentLabel(p.label) : undefined) ?? agentLabelOf(id));
    }
    const enabled = isEnabled(p, cfg);
    if (!enabled) {
      log.info(`${p.label} 已在配置中禁用，跳过`);
      agentSlots.push({ label: p.label, mode: p.mode, enabled: false, present: false });
      continue;
    }
    const present = await p.discover().catch(() => false);
    agentSlots.push({ label: p.label, mode: p.mode, enabled: true, present });
    if (!present) {
      log.info(`${p.label} 未检测到，跳过`);
      continue;
    }
    if (p.mode === 'push') {
      // push 插件 start 即注册 parser，必须在 http 监听前完成
      p.start(ctx);
    }
    started.push(p);
    log.info(`${p.label} 已启用（${p.mode}）`);
  }

  // ── 串口桥接：常插 USB 时把 /api/screen 的帧经串口推给 ESP32 ──
  // 进程内跑（见 bridge.ts 头注释）；板子不在则安静等待，插上自动恢复。
  // 中心地址就是转发用的同一个 centerUrl，零额外配置。
  // ★ 起在 http 之前：control 路由要拿 bridge handle 注入。
  // 串口桥接日志缓冲：设备管理页「串口桥接」tab 的 SSE 源。
  // ★ 对应 server 版 bridge-proc.ts 的模块级 bridgeLog —— 但 collector 桥是
  //   进程内跑的（没有子进程 stdout 途径），改用「双写 logger」：bridge.ts
  //   照常用 opts.log，这里把 log 包一层，info/warn 同时写 collector 主日志
  //   + bridgeLog。serial 模块无感、不引入 control 依赖（分层 control→serial，
  //   不能反过来让 serial import control/logbuf）。板子透传的串口输出也走
  //   log.info，自然一并进 bridgeLog，在桥接 tab 可见。
  const bridgeLog = new LogBuffer();
  if (cfg.serial.enabled) {
    const screenUrl = `${cfg.centerUrl.replace(/\/$/, '')}/api/screen`;
    const bridgeLogWrap: CollectorLogger = {
      info: (m: string): void => { log.info(m); bridgeLog.push('system', m); },
      warn: (m: string): void => { log.warn(m); bridgeLog.push('system', m); },
    };
    serialBridge = startSerialBridge({ screenUrl, token: cfg.token, log: bridgeLogWrap });
  } else {
    log.info('串口桥接已在配置中禁用，跳过');
  }

  // ── 本地 http 收口（hook 打这里；control 路由挂设备管理页）──
  const http = await startHttp({
    port: cfg.port,
    deviceId,
    emit,
    parsers,
    log,
    control: { bridge: serialBridge, log, firmwareDir: cfg.firmwareDir, bridgeLog },
  });

  // ── poll 插件在 http 之后启动：轮询产出的事件直接走 emit ──
  // 内置插件都是 push 类，这一步目前对它们无操作；保留是为了让宿主注入的
  // poll 插件（opts.plugins）也能拿到完整 ctx。
  for (const p of started) {
    if (p.mode === 'poll') p.start(ctx);
  }

  // ── 回填：把各 agent 的历史会话补进 registry 与中心 ──
  // 启动时跑一次；中心重连后再跑一次（中心重启清空内存，idle 会话会丢）。
  // ts 用真实活跃时间（collectBackfillEvents 内部已处理），中心乱序保护
  // 保证不覆盖更新的真实事件。
  async function runBackfill(): Promise<void> {
    try {
      const now = Date.now();
      const events = (await collectBackfillEvents(now, cfg.scan.recentWindowMs))
        .filter((event) => (event.agent !== 'workbuddy' || cfg.enabled.workbuddy)
          && (!opts.plugins || started.some((p) => typeof p.id === 'string'
            ? p.id === event.agent : p.id.includes(event.agent))));
      for (const e of events) emit(e);
      // Enrichment must follow session creation: /enrich cannot update a missing session.
      // Otherwise the initial 202 is cached as delivered before the 100ms event batch arrives.
      await forwarder.flush();
      if (events.length > 0) log.info(`回填 ${events.length} 条历史会话`);
    } catch (err) {
      log.warn(`回填失败（已忽略）：${String(err)}`);
    }
  }

  await runBackfill();

  // ── 慢路径 + 离线队列回放 ──
  enricher.start();
  forwarder.startReplay();

  log.info(`collector 就绪：本地 http://127.0.0.1:${cfg.port} → 中心 ${cfg.centerUrl}`);

  startedAt = Date.now();
  let stopped = false;

  const status: CollectorStatus = {
    running: true,
    deviceId,
    centerUrl: cfg.centerUrl,
    port: cfg.port,
    agents: agentSlots,
    startedAt,
  };
  opts.onStatus?.(status);

  return {
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      log.info('正在关闭 collector…');
      enricher.stop();
      for (const p of started) {
        try {
          p.stop();
        } catch (err) {
          log.warn(`插件 ${p.label} stop 异常：${String(err)}`);
        }
      }
      // 串口桥接：先停，释放 USB 端口（本地操作，stop 会等端口真正关闭再 resolve）。
      if (serialBridge) {
        try {
          await withTimeout(serialBridge.stop(), 2_000);
        } catch {
          /* ignore */
        }
      }
      try {
        await withTimeout(http.close(), 2_000);
      } catch {
        /* ignore */
      }
      // 先 drain 内存缓冲（发不出去会落盘队列，下次启动回放），再停定时器。
      // 给 2s 上限：中心可达时 <100ms 完成；不可达时不等 send 的 5s abort，到点放弃
      // （残留连接同理）——宁可丢这批尾部事件，也不让退出卡死。
      try {
        await withTimeout(forwarder.flush(), 2_000);
      } catch {
        /* ignore */
      }
      forwarder.stop();
      status.running = false;
      opts.onStatus?.(status);
      log.info('collector 已关闭');
    },
    getStatus(): CollectorStatus {
      return status;
    },
  };
}
