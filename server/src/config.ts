/** 集中配置。TTL 阈值需要在 Phase 1 实测后校准，因此全部可通过环境变量覆盖。 */

import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, resolve } from 'node:path';
import { existsSync } from 'node:fs';

/**
 * 解析当前模块目录 —— 兼容 tsx(ESM) 与 esbuild CJS bundle(Electron 进程内兜底 server)。
 * CJS bundle 有 __dirname（globalThis 实测）；tsx/纯 ESM 退 import.meta.url。
 * 不能只用 import.meta.url：esbuild 打 CJS 时它被编译为空对象，
 * `new URL(rel, undefined)` 会抛 TypeError 崩 Electron 主进程（见 collector/src/paths.ts 头注释）。
 */
function moduleDir(): string | null {
  const dir = (globalThis as Record<string, unknown>).__dirname;
  if (typeof dir === 'string') return dir;
  if (typeof import.meta !== 'undefined' && import.meta.url) {
    return dirname(fileURLToPath(import.meta.url));
  }
  return null;
}

/** 在候选相对路径里找第一个真实存在的目录，找不到返回 null。 */
function resolveDir(envKey: string, cands: string[]): string | null {
  const env = process.env[envKey];
  if (env && isAbsolute(env) && existsSync(env)) return env;
  const base = moduleDir();
  if (!base) return null;
  for (const c of cands) {
    const p = resolve(base, c);
    if (existsSync(p)) return p;
  }
  return null;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 机器名，用作 mDNS 实例名的后缀。
 *
 * 两处清洗都是必需的：
 *
 * ① 去掉域名后缀。os.hostname() 在部分机器上返回 FQDN（如 foo.local、
 *   foo.lan）。直接拼进实例名会得到 "agent-dashboard-foo.local"，
 *   跟 mDNS 自己的 .local 域名混在一起，看着很迷惑。
 *
 * ② 过滤非常规字符。实例名里出现空格、中文、标点虽然协议上允许（UTF-8），
 *   但会让 dns-sd 命令行需要转义，也给固件端的字符串比对埋坑。
 *   中文主机名在 macOS 上并不罕见（「小明的 MacBook」）。
 *
 * 全部被滤掉时回退到 "host"，保证实例名不会以横线结尾。
 */
function shortHostname(): string {
  const raw = hostname().split('.')[0] ?? '';
  const cleaned = raw.replace(/[^A-Za-z0-9-]/g, '').replace(/^-+|-+$/g, '');
  return cleaned || 'host';
}

export const config = {
  port: envInt('PORT', 8787),

  /**
   * ⚠️ 默认 `0.0.0.0` = 监听所有网卡，**局域网内任何人都能访问**。
   * （设了 AUTH_TOKEN 后需要凭据，但默认不开 —— 见 authToken 字段）
   *
   * 这是 ESP32 要跨设备拉数据的必然要求（绑 127.0.0.1 板子就连不上了），
   * 但要清楚代价：`/api/snapshot` 会返回**会话标题**（你的 prompt 原文）
   * 与 **cwd**（本机目录名）。在公共 Wi-Fi 或不可信网络下，这等于对外广播
   * 你在做什么项目。
   *
   * 只在本机用模拟器、暂时不接板子时，建议 `HOST=127.0.0.1 pnpm dev`。
   */
  host: process.env.HOST ?? '0.0.0.0',

  /**
   * 访问令牌。设了就启用鉴权，不设（或空串）则完全关闭 —— 保持老用法开箱即用。
   *
   * ★ 这是【局域网自用】级别的防护，不是安全边界，别拿它当 HTTPS 用：
   *   token 在明文 HTTP 里裸奔，同网段抓包就能拿到。它挡的是
   *   「同一个咖啡厅 Wi-Fi 下有人顺手扫端口」，不是定向攻击。
   *   真要严防，用 HOST=127.0.0.1 或防火墙，而不是加长这个 token。
   *
   * 校验放在 onRequest 钩子里，覆盖所有路由（豁免见 auth.ts）。
   */
  authToken: process.env.AUTH_TOKEN?.trim() || '',

  /**
   * mDNS（Bonjour）服务广播。
   *
   * ★ 解决的问题：固件里原先写死 `http://192.168.1.100:8787`，
   *   而这个 IP 是 DHCP 分配的 —— 换个网络（家里→公司）、路由器重启、
   *   甚至只是隔了几天租约到期，IP 就变了，屏幕直接变砖，
   *   得重新编译烧录才能改。
   *
   * 广播后固件按【服务类型】查询，拿到的是当场解析的 IP + 端口，
   * 与具体网段无关。服务名固定，IP 随便变。
   *
   * ⚠️ 云端部署默认关闭：云 VPS 没有 mDNS 意义（固件走 USB 串口桥，
   *   不靠 mDNS 发现中心），且 mDNS 在公网网卡上广播无益。本机开发时
   *   显式 `MDNS_ENABLED=1` 开启。
   */
  mdnsEnabled: process.env.MDNS_ENABLED === '1',

  /**
   * mDNS 实例名。默认带上机器名，形如 agent-dashboard-MBP-7F3K2M9Q。
   *
   * ★ 为什么不能只叫 "agent-dashboard"：
   *   两台电脑同时跑本服务时【必然重名】。Bonjour 检测到重名会自动改成
   *   "agent-dashboard (2)" —— 而这个改名发生在【运行时】，取决于谁先启动。
   *
   *   后果是固件端的 MDNS_INSTANCE 配置会失效：板子指定要连
   *   "agent-dashboard"，那台机器却被改成了 "(2)"，于是永远找不到。
   *   今天正常、明天换个开机顺序就连不上，这种飘忽故障最难排查。
   *
   *   带上机器名后天然唯一，不会触发自动改名，配置也就不会飘。
   *   顺带在日志/屏幕上能一眼看出数据来自哪台机器 —— 多机场景直接受益。
   */
  mdnsName: process.env.MDNS_NAME?.trim() || `agent-dashboard-${shortHostname()}`,

  /**
   * TTL 衰减阈值（毫秒）。
   *
   * 事件驱动的固有问题：agent 崩溃时最后一个事件停留在 BUSY，
   * 屏幕会永远显示绿灯。TTL 让状态自动降级。
   */
  ttl: {
    /**
     * BUSY 超时 → IDLE。
     * 90s 是权衡值：长时间单次工具调用（如 npm install）期间不产生任何事件，
     * 阈值过短会误判。实测发现误判可调大，或让适配器发心跳。
     */
    busyMs: envInt('TTL_BUSY_SEC', 90) * 1000,
    /**
     * @deprecated 仍未被使用。
     *
     * WAITING 【不做降级】——挂起 20 分钟是正常的（人去开会了），
     * 降级它等于在最需要提醒的时候关掉提醒。这个 15min 的短阈值
     * 正是当初被否掉的方案，不要拿它来做超时。
     *
     * 但 WAITING 现在有【超长兜底清理】，走的是 idleMs（默认 16h）而非本字段，
     * 用于兜住「agent 进程猝死、再也没人来解除」的僵尸会话。详见 store.sweep()。
     * 保留本字段仅为兼容已设置 TTL_WAITING_SEC 的环境。
     */
    waitingMs: envInt('TTL_WAITING_SEC', 15 * 60) * 1000,
    /**
     * IDLE 超时 → 会话被清除。
     *
     * 16 小时 = 覆盖一整个工作日【外加晚间加班】。原值 60min 太短：
     * 上午开的会话下午就从屏幕上消失了，但它实际还开着；后调到 12h
     * 仍不够——早 9 点开的会话晚 9 点就没了。
     *
     * 注意这只影响「多久后从列表里消失」，不影响状态准确性——
     * BUSY→IDLE 仍是 90s，agent 崩溃不会长时间停在绿灯。
     */
    idleMs: envInt('TTL_IDLE_SEC', 16 * 60 * 60) * 1000,
    /** ERROR 超时 → IDLE（错误状态不应无限停留） */
    errorMs: envInt('TTL_ERROR_SEC', 5 * 60) * 1000,
  },

  /**
   * TTL 扫描间隔。
   *
   * sweep 是【纯内存】操作：遍历 sessions Map 检查 updatedAt，
   * 不读文件、不发网络请求，几十条会话耗时微秒级。
   *
   * ★ 它同时也是延迟来源：BUSY→IDLE 的降级不是实时的，
   *   而是由本定时器发现的（store.sweep 只在 changed 时 emit）。
   *   5s 时屏幕上绿灯变灰最多要多等 5 秒，纯粹是定时器粒度造成的。
   *   降到 1s 把这段粒度压掉，代价可忽略。
   *
   * ⚠️ 这不影响 TTL_BUSY_SEC（90s）本身，只影响「多久发现超时」。
   *   若观察到 agent 在 90s 左右被误降级，那是阈值问题，不是本值。
   */
  sweepIntervalMs: envInt('SWEEP_INTERVAL_SEC', 1) * 1000,

  /** 给 ESP32 的响应中最多返回几个 agent，防止 JSON 撑爆解析缓冲 */
  maxAgents: envInt('MAX_AGENTS', 8),

  /**
   * /api/screen 最多返回几个会话。
   *
   * 18 = 3 页 × 6 格。屏幕支持翻页后，返回的会话不再只是「当前能看到的」，
   * 而是「翻页能看到的」，所以上限要能装满几页。
   *
   * 上限不再放大的理由：实测典型载荷约 140 B/会话，18 条 ≈ 2.5 KB；
   * 最坏情况（中文标题顶格 80 字）单条 389 B，18 条 ≈ 7 KB，
   * ArduinoJson 缓冲需按 8 KB 量级预留。再大就要担心 ESP32 内存了。
   *
   * 注意响应里的 n 是裁剪【前】的总数，总页数计算不受这个上限影响。
   */
  maxSessions: envInt('MAX_SESSIONS', 18),

  /** 探针模式：把所有原始上报落盘到 probe-output/，供 Phase 1 校准 */
  probeEnabled: process.env.PROBE === '1',
  /*
   * probeDir：优先 env PROBE_DIR；否则从 moduleDir 候选解析。
   * ★ 不再用 `new URL('../../probe-output/', import.meta.url)` 直求值 ——
   *   esbuild 打 CJS bundle 时 import.meta.url 为空对象，会抛 TypeError 崩 Electron
   *   进程内兜底 server（server 会被 app 的 esbuild 一起 inline 进 main.cjs）。
   *   找不到时退 cwd()/probe-output（launchd/systemd 的 WorkingDirectory 是 server/）。
   */
  probeDir:
    process.env.PROBE_DIR ??
    resolveDir('PROBE_DIR', ['../../probe-output', '../probe-output']) ??
    resolve(process.cwd(), 'probe-output'),

  /**
   * 控制台（重启 / sysinfo）是否启用。
   *
   * ★ 默认 false（安全默认）：这些端点能重启服务、暴露本机状态。
   *   云端部署时：
   *     1) restart.ts 的 `launchctl kickstart`、sysinfo.ts 的 `launchctl print`
   *        是 macOS launchd 专属，Linux 上语义失效；
   *     2) guard.ts 的 denyRemote() 靠 req.ip 判本机，前置反代后
   *        所有请求都来自 127.0.0.1，守卫形同虚设——必须靠这里整体门控。
   *   本机开发时显式 `CONTROL_ENABLED=1` 开启。
   *
   * ★ 串口桥接 / 固件烧录已迁至 collector，server 端不再保留，
   *   serialport 原生模块也不再是 server 的依赖。
   *
   * 关闭时：registerControl 不注册路由，云端镜像不加载 control 模块。
   */
  controlEnabled: process.env.CONTROL_ENABLED === '1',
} as const;
