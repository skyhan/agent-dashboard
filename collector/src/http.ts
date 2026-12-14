import type { FastifyInstance } from 'fastify';
import type { AgentEvent, AgentId } from '../../shared/types.ts';
import type { IngestParser } from './plugins/types.ts';
import { registerControlRoutes, type ControlDeps } from './control/routes.ts';
import { resolveDir } from './paths.ts';

/**
 * collector 本地 http 收口。
 *
 * 起一个 fastify 绑 127.0.0.1:PORT，路由 POST /ingest/:agent 收 hook payload，
 * 调插件注册的 parser 翻译成 AgentEvent，补 ts/deviceId 后走 emit（快路径）。
 *
 * ══ 容错原则（同中心 /ingest）══
 * hook 在 agent 关键路径上，无论 payload 多畸形都快速 2xx，绝不拖慢 agent。
 * body 解析沿用中心的宽容策略（lenientParser）。
 */

type EmitFn = (event: AgentEvent) => void;

export interface HttpDeps {
  port: number;
  deviceId: string;
  emit: EmitFn;
  /** 插件注册的 parser 表：agent → parser */
  parsers: Map<AgentId, IngestParser>;
  log: { warn: (m: string) => void; info: (m: string) => void };
  /** 控制路由依赖（桥接/烧录）。不传则不挂控制路由。 */
  control?: ControlDeps;
}

const lenientParser = (
  _req: unknown,
  body: string,
  done: (err: Error | null, value?: unknown) => void,
): void => {
  if (typeof body !== 'string' || body.trim() === '') return done(null, {});
  try {
    done(null, JSON.parse(body));
  } catch {
    done(null, { _raw: body });
  }
};

export async function startHttp(deps: HttpDeps): Promise<{
  close: () => Promise<void>;
}> {
  const Fastify = (await import('fastify')).default;
  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
  });

  // 同时覆盖 application/json 与通配符（原因见中心 index.ts 注释）
  app.addContentTypeParser('application/json', { parseAs: 'string' }, lenientParser);
  app.addContentTypeParser('*', { parseAs: 'string' }, lenientParser);

  app.post<{ Params: { agent: string } }>('/ingest/:agent', async (req, reply) => {
    const agentParam = req.params.agent;
    // 立即确认，不让 hook 等待
    void reply.code(202).send({ ok: true });

    try {
      const parser = pickParser(deps.parsers, agentParam);
      if (!parser) return; // 没注册这个 agent 的 parser，静默丢弃

      const event = parser(req.body);
      if (!event) return;

      // 补 ts（缺省用 now）与 deviceId（中心第一阶段忽略，但字段备好）
      if (!event.ts || event.ts <= 0) event.ts = Date.now();

      deps.emit(event);
    } catch (err) {
      deps.log.warn(`ingest 处理失败（已忽略）：${String(err)}`);
    }
  });

  app.get('/health', async () => ({
    ok: true,
    uptime: Math.floor(process.uptime()),
    agents: [...deps.parsers.keys()],
  }));

  // 静态文件服务：control.html 等页面放 public/。★ 先注册 static，后注册 control
  // 路由——control 路由里 /control 用 reply.sendFile，依赖 static 装饰 reply。
  // resolveDir 兼容 tsx(../public) 与 CJS bundle(public)，见 paths.ts 头注释。
  const publicDir = resolveDir('COLLECTOR_PUBLIC_DIR', ['../public', 'public']);
  if (publicDir) {
    const fastifyStatic = (await import('@fastify/static')).default;
    await app.register(fastifyStatic, {
      root: publicDir,
      prefix: '/',
      decorateReply: true,
    });
  }

  /* ── 控制路由：设备管理页 + 桥接/烧录 API ──
   * 仅当传入 control 依赖时挂载（serial 关闭时不挂）。 */
  if (deps.control) {
    await registerControlRoutes(app, deps.control);
  }

  await app.listen({ port: deps.port, host: '127.0.0.1' });
  deps.log.info(`collector 本地收口 http://127.0.0.1:${deps.port}/ingest/:agent`);
  if (deps.control) {
    deps.log.info(`设备管理页 http://127.0.0.1:${deps.port}/control`);
  }

  return {
    close: async () => {
      await app.close();
    },
  };
}

/** 从 parser 表里按 agent 名找。 */
function pickParser(
  parsers: Map<AgentId, IngestParser>,
  agent: string,
): IngestParser | undefined {
  return parsers.get(agent as AgentId);
}
