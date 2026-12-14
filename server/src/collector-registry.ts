import { EventEmitter } from 'node:events';

/**
 * collector 在线注册表。
 *
 * 与 store 平级、职责分离：store 管「会话状态」，registry 管「哪些 collector
 * 此刻连着」。中心此前是纯事件驱动——没有事件就没有存在感，于是「collector
 * 在线但无活动」的设备在中心完全不可见（见 COLLECTOR-REFACTOR 心跳方案）。
 * 本模块用 collector 的周期心跳补上这层 presence。
 *
 * ══ 刻意不做持久化 ══
 * 与 store 同一哲学：注册表是「此刻谁活着」，重启后由 collector 在 5s 内
 * 重新心跳自动重建。给心跳落盘没有意义，只会多一条与 store 平行的状态
 * 同步烦恼。
 */

/** 心跳间隔 = collector forwarder 的 REPLAY_INTERVAL_MS（5s）。中心据此设过期阈值。 */
const HEARTBEAT_INTERVAL_MS = 5_000;
/** 超过 3 跳（15s）没心跳 → 标 stale（在线但通信异常）。 */
export const STALE_MS = HEARTBEAT_INTERVAL_MS * 3;
/** 超过 60s 没心跳 → 判定离线，从注册表移除。 */
export const GONE_MS = 60_000;
/** sweep 间隔。与 store.sweep 同一套哲学：纯内存扫描。 */
const SWEEP_INTERVAL_MS = 10_000;

/**
 * 心跳上报的 agent 槽位（与 collector 的 AgentSlot 对齐）。
 * 中心不依赖 collector 包，故这里独立声明同构类型。
 */
export interface CollectorAgentSlot {
  label: string;
  mode: 'push' | 'poll';
  enabled: boolean;
  present: boolean;
}

/** collector POST /heartbeat 的 body。与 collector 的 CollectorStatus 字段对齐。 */
export interface HeartbeatBody {
  deviceId: string;
  /** collector 进程启动时间 (epoch ms) */
  startedAt?: number;
  /** collector 本地 http 端口 */
  port?: number;
  /** collector 配置的中心地址（排障用：确认它连的是不是这个中心） */
  centerUrl?: string;
  /** 各 agent 检测/启用情况 */
  agents?: CollectorAgentSlot[];
}

/** 注册表内一条记录。 */
interface CollectorEntry {
  deviceId: string;
  startedAt?: number;
  port?: number;
  centerUrl?: string;
  agents?: CollectorAgentSlot[];
  /** 首次收到心跳的时间。 */
  firstSeen: number;
  /** 最近一次心跳到达时间（中心时钟，不受 collector 时钟漂移影响）。 */
  lastSeen: number;
}

/** 对外暴露的单条 collector 视图。 */
export interface CollectorView {
  deviceId: string;
  startedAt?: number;
  port?: number;
  centerUrl?: string;
  agents?: CollectorAgentSlot[];
  firstSeen: number;
  lastSeen: number;
  /** 距上次心跳秒数。 */
  ageSec: number;
  /** 在线状态：active=正常心跳；stale=超期未心跳（疑似断连）。 */
  status: 'active' | 'stale';
}

export class CollectorRegistry extends EventEmitter {
  private collectors = new Map<string, CollectorEntry>();
  private sweepTimer?: NodeJS.Timeout;

  /**
   * 收到一次心跳：upsert 设备记录，刷新 lastSeen。
   *
   * 可选字段缺失时保留旧值——collector 的 startedAt/agents 在进程生命周期内
   * 不变，但某次心跳因故只带部分字段时不应把已有值清掉。
   */
  beat(body: HeartbeatBody): boolean {
    const deviceId = body.deviceId?.trim();
    if (!deviceId) return false;
    const now = Date.now();
    const prev = this.collectors.get(deviceId);
    this.collectors.set(deviceId, {
      deviceId,
      firstSeen: prev?.firstSeen ?? now,
      lastSeen: now,
      startedAt: body.startedAt ?? prev?.startedAt,
      port: body.port ?? prev?.port,
      centerUrl: body.centerUrl ?? prev?.centerUrl,
      agents: body.agents ?? prev?.agents,
    });
    // 不为每次心跳 emit change——5s 一次太频繁。presence 的「谁进谁出」
    // 才是 SSE/模拟器关心的，由 sweep 在 active↔stale 翻转、或 GONE 删除时 emit。
    return true;
  }

  /** 列出所有已知 collector，附在线状态。 */
  list(now = Date.now()): CollectorView[] {
    return [...this.collectors.values()].map((e) => {
      const age = now - e.lastSeen;
      return {
        deviceId: e.deviceId,
        startedAt: e.startedAt,
        port: e.port,
        centerUrl: e.centerUrl,
        agents: e.agents,
        firstSeen: e.firstSeen,
        lastSeen: e.lastSeen,
        ageSec: Math.floor(age / 1000),
        status: age > STALE_MS ? 'stale' : 'active',
      };
    });
  }

  /**
   * 过期清理：超过 GONE_MS 仍无心跳 → 判定离线，移除。
   *
   * stale↔active 的「标」不在 sweep 里做——它是 list() 时实时算的，无状态、
   * 不会与 sweep 时机错位。sweep 只管「彻底删除」这一件不可逆的事。
   */
  sweep(now = Date.now()): boolean {
    let changed = false;
    for (const [deviceId, e] of this.collectors) {
      if (now - e.lastSeen > GONE_MS) {
        this.collectors.delete(deviceId);
        changed = true;
      }
    }
    if (changed) this.emit('change', this.list(now));
    return changed;
  }

  startSweeping(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  stopSweeping(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /** 仅供测试与调试。 */
  reset(): void {
    this.collectors.clear();
    this.emit('change', this.list());
  }
}

export const collectorRegistry = new CollectorRegistry();
