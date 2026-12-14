import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { FastifyError } from 'fastify';
import { registerAuth } from './auth.ts';
import { collectorRegistry } from './collector-registry.ts';
import { config } from './config.ts';
import { MDNS_SERVICE_TYPE, startMdns, stopMdns } from './mdns.ts';
import { registerCollectors } from './routes/collectors.ts';
import { registerApi } from './routes/api.ts';
import { registerSysInfo } from './routes/sysinfo.ts';
import { registerEnrich } from './routes/enrich.ts';
import { registerEvents } from './routes/events.ts';
import { registerIngest } from './routes/ingest.ts';
import { registerStream } from './routes/stream.ts';
import { store } from './store.ts';

/*
 * ⚠️ control 相关模块（registerControl）【按需】动态 import，不在顶部静态拉入：
 *
 *   control 整组端点（重启 / sysinfo）是本机操作，云端部署默认关闭
 *   （CONTROL_ENABLED 默认 false，见 config.ts）。
 *
 *   ★ 串口桥接 / 固件烧录已迁至 collector，server 端不再托管子进程，
 *     shutdown 路径也不再需要杀 bridge/flash 子进程。
 *
 *   按需 import 后：control 关闭时这些模块根本不被加载，云端镜像更干净，
 *   也杜绝了「忘了门控某个 control 端点」的暴露面。
 */

/**
 * 动态加载 control 路由（仅 controlEnabled 时调用）。
 * 拆成函数是为了让「加载 control」这件事在代码里显式、可检索。
 */
async function loadControl(app: FastifyInstance): Promise<void> {
  const { registerControl } = await import('./routes/control.ts');
  registerControl(app);
}

/**
 * 交互式终端下用 pino-pretty 美化日志，否则输出原始 JSON。
 *
 * pino-pretty 是 devDependency —— 生产安装（--prod）时不存在。
 * 必须探测可用性后再启用，否则 pino 会在启动时直接抛
 * `unable to determine transport target for "pino-pretty"` 而崩溃。
 * 日志美化只是锦上添花，绝不该成为服务起不来的原因。
 */
function prettyTransport(): { target: string; options: Record<string, unknown> } | undefined {
  if (!process.stdout.isTTY) return undefined;
  try {
    createRequire(import.meta.url).resolve('pino-pretty');
    return {
      target: 'pino-pretty',
      options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
    };
  } catch {
    return undefined; // 未安装，退回 JSON 日志
  }
}

/**
 * 生产环境（launchd 常驻）默认关闭「每请求」日志。
 *
 * 为什么不是简单地把 level 提到 warn：
 * 日志量的来源几乎全是请求日志——Fastify 每个请求打两行
 * （incoming request + request completed）。而 ESP32 每 3~5 秒轮询
 * 一次 /api/screen，模拟器开着还会再叠一路 /api/snapshot，
 * 一天下来几万行。但启动横幅、回填结果、插件告警这些
 * 低频的 info/warn 恰恰是排查问题时最需要的。
 *
 * 所以这里分开处理：关掉高频的请求日志，保留低频的生命周期日志。
 * 一刀切提到 warn 会把有用的那部分也一起弄丢。
 *
 * 需要临时看请求时：重启服务并带上 LOG_REQUESTS=1
 */
const logRequests = process.env.LOG_REQUESTS === '1' || process.stdout.isTTY;

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? 'info',
    transport: prettyTransport(),
  },
  // 关掉 Fastify 自带的 req/res 两行日志（只关这两行，app.log.* 不受影响）。
  //
  // 用 LogController 而不是顶层的 disableRequestLogging：后者在 fastify@5
  // 已标记废弃，每次启动都会打一条 FSTDEP023 警告，且 fastify@6 会移除。
  logController: new LogController({ disableRequestLogging: !logRequests }),
  // hook 上报可能带较大的 tool_input，放宽一点
  bodyLimit: 2 * 1024 * 1024,
});

/**
 * 显式的错误处理器。
 *
 * ⚠️ 关掉请求日志后这个是【必须】的：实测在 disableRequestLogging 下，
 * 未捕获异常导致的 500 不会留下任何日志——请求静默失败，排查时无从下手。
 * 这里把 5xx 单独记下来，保证"安静"只针对成功请求，故障永远可见。
 */
app.setErrorHandler((err: FastifyError, req, reply) => {
  const status = err.statusCode ?? 500;
  if (status >= 500) {
    req.log.error({ err: err.message, url: req.url, stack: err.stack }, '请求处理失败');
  }
  void reply.status(status).send({ error: status >= 500 ? 'Internal Server Error' : err.message });
});

/**
 * 宽容的 body 解析。
 *
 * 这些接口跑在 agent 的关键路径上——hook 是同步阻塞 agent 执行的，
 * 返回 4xx/5xx 可能导致 hook 脚本报错、重试甚至拖慢 agent。
 * 因此无论 body 多畸形都要解析成功，把判断权交给适配器
 * （适配器解析失败会静默丢弃，见 adapters/*.ts）。
 *
 * 注意：必须同时覆盖 application/json 与通配符。
 * '*' 只作用于【未注册】的 content-type，而 Fastify 内置了严格的
 * JSON parser——若不显式覆盖，声明了 content-type: application/json
 * 的畸形 body 会在进入我们的 parser 之前就被 400 拒绝。
 */
const lenientParser = (
  _req: unknown,
  body: string,
  done: (err: Error | null, value?: unknown) => void,
): void => {
  if (typeof body !== 'string' || body.trim() === '') return done(null, {});
  try {
    done(null, JSON.parse(body));
  } catch {
    // 非 JSON 也照单全收，交给适配器判断
    done(null, { _raw: body });
  }
};

app.addContentTypeParser('application/json', { parseAs: 'string' }, lenientParser);
app.addContentTypeParser('*', { parseAs: 'string' }, lenientParser);

/**
 * ⚠️ 鉴权必须在所有路由【之前】注册。
 *
 * Fastify 的 onRequest 钩子只对【注册之后】添加的路由生效。
 * 放到 registerApi 之后的话，钩子照样会跑（因为是同一个作用域的全局钩子），
 * 但把「先设防线，再开门」这个顺序写进代码，比依赖框架细节更不容易出错 ——
 * 将来若有人把某个路由拆进独立 plugin，顺序错了就会静默漏防。
 */
registerAuth(app);

registerApi(app);
registerCollectors(app);
registerSysInfo(app);
// ★ control 路由按需注册：云端默认关闭（config.controlEnabled=false）。
//   关闭时 /api/control/* 整组不注册（请求得到 404），control 依赖图也不加载。
if (config.controlEnabled) {
  await loadControl(app);
}
registerEnrich(app);
registerEvents(app);
registerIngest(app);
registerStream(app);

/**
 * 静态资源根目录（Web 模拟器 index.html）。
 *
 * 两套部署形态下解析路径不同：
 *   - tsx dev：import.meta.url = .../server/src/index.ts，../public = server/public ✓
 *   - 生产 dist：import.meta.url = .../server/dist/server/src/index.js，
 *     ../public = server/dist/server/public ✗（public 不在 dist 里）
 *
 * 所以先试 import.meta.url 的相对路径，找不到就退回 process.cwd()/public——
 * launchd plist 的 WorkingDirectory 是 server/，故 cwd/public = server/public，
 * 无论 dist 是扁平还是嵌套都能命中。public 是静态文件，本就不该进 dist。
 */
const staticRoot = (() => {
  const rel = fileURLToPath(new URL('../public', import.meta.url));
  if (existsSync(rel)) return rel;
  return resolve(process.cwd(), 'public');
})();

await app.register(fastifyStatic, {
  root: staticRoot,
  prefix: '/',
});

store.startSweeping();
collectorRegistry.startSweeping();

const shutdown = async (signal: string): Promise<void> => {
  app.log.info(`收到 ${signal}，正在关闭…`);
  store.stopSweeping();
  collectorRegistry.stopSweeping();
  // 必须 await：要让 mDNS 的 goodbye 包发出去，否则固件会拿着
  // 已失效的地址重试到缓存过期（详见 mdns.ts 的 stopMdns 说明）。
  await stopMdns();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.port, host: config.host });

/**
 * mDNS 广播必须在 listen() 【之后】启动。
 *
 * 广播的含义是「我在 <ip>:<port> 提供服务，来连吧」。若在真正开始监听前
 * 就喊出去，固件可能在这个空窗期连过来吃一个 ECONNREFUSED——
 * 而固件那侧会把它记成一次失败、进入退避重试，白白多等几秒。
 * 先把门打开，再吆喝。
 */
startMdns((msg) => app.log.info(msg));

app.log.info(`模拟器  http://localhost:${config.port}/`);
app.log.info(`ESP32   http://localhost:${config.port}/api/screen`);
if (config.mdnsEnabled) {
  app.log.info(`mDNS    ${config.mdnsName}._${MDNS_SERVICE_TYPE}._tcp（固件自动发现，无需写死 IP）`);
}
app.log.info(`鉴权    ${config.authToken ? '已启用（AUTH_TOKEN）' : '未启用'}`);
if (config.probeEnabled) app.log.info(`探针输出 ${config.probeDir}`);
