import type { AgentEvent, AgentId, ScanConfig } from '../../../shared/types.ts';

/**
 * collector 对外的「发事件」能力。
 *
 * emit 是快路径：parser 翻译出裸 AgentEvent（只含 state/sessionId/cwd/detail 等，
 * 不读文件）后立即调 emit，forwarder 异步转发中心。emit 本身立即返回，不阻塞 hook。
 *
 * 任何 state===WAITING 且带 transcriptPath/toolUseId 的事件，emit 包装层会顺带
 * 登记进 WAITING 观察表，由 enricher 定期回查。
 */
export interface EmitFn {
  (event: AgentEvent): void;
}

/** push 插件注册本地 hook 入口时用的 parser 签名 */
export type IngestParser = (raw: unknown) => AgentEvent | null;

/**
 * collector 提供给插件的上下文。
 * 插件通过它 emit 事件、注册本地 ingest 入口、拿到扫描参数与日志。
 */
export interface AgentPluginContext {
  deviceId: string;
  /** 快路径：发状态事件 → forwarder 转发中心 /events。立即返回，不阻塞。 */
  emit: EmitFn;
  /** push 插件注册本地 hook 入口：/ingest/:agent 收到 raw 后用 parser 翻译再 emit */
  registerIngest: (agent: AgentId, parse: IngestParser) => void;
  /** collector 的扫描参数 */
  scan: ScanConfig;
  log: { warn: (msg: string) => void; info: (msg: string) => void };
}

/**
 * agent 插件接口。
 *
 * 每个插件声明自己服务哪些 agent id、是 push 还是 poll、显示名，
 * 并实现 discover/start/stop。
 *
 * discover() 探测本机有没有装该 agent：没装就静默禁用（ENOENT 静默跳过原则），
 * 不报错、不刷警告。
 */
export interface AgentPlugin {
  id: AgentId | readonly AgentId[];
  mode: 'push' | 'poll';
  label: string;
  /** Optional per-agent display names for plugins serving multiple agents. */
  labels?: Readonly<Record<AgentId, string>>;
  discover(): Promise<boolean>;
  start(ctx: AgentPluginContext): void;
  stop(): void;
}
