/**
 * mDNS / Bonjour 服务广播 —— 让固件不用写死 IP。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 为什么需要它
 *
 * 固件原先写死 `#define SERVER_BASE_URL "http://192.168.1.100:8787"`。
 * 那个 IP 是路由器 DHCP 分配的，不是常量：
 *   · 笔记本从家里搬到公司 → 整个网段都变了
 *   · 路由器重启 / DHCP 租约到期 → 同一网段内也可能换号
 *   · 家里换个路由器 → 192.168.1.x 变成 192.168.31.x
 *
 * 任何一种情况屏幕都直接变砖，而修复手段是【改代码 + 重新编译烧录】。
 *
 * mDNS 把「地址」换成了「名字」：服务端在局域网广播
 * "我叫 agent-dashboard，提供 _agentdash._tcp 服务，在 <当前IP>:<端口>"，
 * 固件开机时喊一嗓子问「谁提供 _agentdash._tcp」，拿回当场解析的 IP。
 * 网段怎么变都无所谓 —— 名字不变。
 *
 * ★ 为什么用自定义服务类型 _agentdash._tcp，而不是 _http._tcp
 *
 * 局域网里 _http._tcp 的东西太多了（打印机、路由器管理页、NAS、
 * 各种开发服务器），固件查到一堆结果还得逐个甄别。
 * 自定义类型等于一个天然的过滤器，查到的必然是本服务。
 *
 * ★ 已知边界：mDNS 是【链路本地】协议（TTL=1，不跨路由）。
 *   服务端与 ESP32 必须在同一个二层网络里。跨 VLAN、
 *   或者 AP 开了「客户端隔离」时会查不到 —— 固件保留写死 IP 作兜底，
 *   正是为了这些情况。
 * ════════════════════════════════════════════════════════════════════════
 */

import { Bonjour, type Service } from 'bonjour-service';
import { config } from './config.ts';

/** 服务类型。固件端 `MDNS.queryService("agentdash", "tcp")` 与此对应。 */
export const MDNS_SERVICE_TYPE = 'agentdash';

let bonjour: Bonjour | undefined;
let service: Service | undefined;

/**
 * 开始广播。失败绝不能影响服务本身 —— mDNS 只是「更方便找到我」，
 * 固件还有写死 IP 的兜底路径。
 *
 * @param log 记录日志，避免本模块直接依赖 fastify 实例
 */
export function startMdns(log: (msg: string) => void): void {
  if (!config.mdnsEnabled) {
    log('mDNS 广播已关闭（MDNS_ENABLED=0）');
    return;
  }

  try {
    bonjour = new Bonjour();
    service = bonjour.publish({
      name: config.mdnsName,
      type: MDNS_SERVICE_TYPE,
      port: config.port,
      /**
       * TXT 记录：给固件的元信息。
       *
       * ⚠️ 【绝对不要把 token 本身放进来】。mDNS 是【明文广播】给
       *    整个局域网的，任何设备都能收到 TXT 内容 —— 放进去等于
       *    把钥匙贴在门上，鉴权当场失效。
       *
       *    这里只放「需不需要 token」这个布尔值。它让固件能在
       *    401 时给出准确提示（「服务端要 token，你没配」），
       *    而不是让用户对着一块空屏猜。知道「这扇门上锁了」
       *    并不能帮你开锁。
       */
      txt: {
        path: '/api/screen',
        auth: config.authToken ? 'token' : 'none',
        ver: '1',
      },
    });

    // 广播是 UDP 组播，没有「连接成功」的概念，publish() 立刻返回。
    // 真正的验证手段是下面提示的 dns-sd 命令。
    log(`mDNS 广播中：${config.mdnsName}._${MDNS_SERVICE_TYPE}._tcp:${config.port}`);
  } catch (err) {
    // 常见失败原因：组播端口 5353 被占（另一个 Bonjour 实现在跑）、
    // 容器/受限网络不允许组播。都不影响写死 IP 的老路径。
    log(`mDNS 广播启动失败，忽略（固件可继续用写死 IP）：${String(err)}`);
    bonjour = undefined;
    service = undefined;
  }
}

/**
 * 停止广播并主动发「我下线了」通告。
 *
 * ★ 为什么不能只是进程退出了事：不发 goodbye 包的话，
 *   客户端缓存里的记录要等 TTL 自然过期（默认 120 秒）。
 *   这段时间里固件会拿着一个【已经没人监听的地址】反复重试，
 *   屏幕上表现为「服务明明重启好了，板子却还黑着一分钟」。
 *
 * 注意 unpublishAll 是异步的，关闭流程要 await 它，
 * 否则进程先退了，goodbye 包根本没来得及发出去。
 */
export async function stopMdns(): Promise<void> {
  if (!bonjour) return;
  await new Promise<void>((resolve) => {
    // 兜底超时：网络异常时 unpublishAll 的回调可能一直不来，
    // 不能让关服务卡在这里 —— 关不掉比晚 1 秒关掉严重得多。
    const timer = setTimeout(resolve, 1000);
    timer.unref?.();
    bonjour?.unpublishAll(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  bonjour.destroy();
  bonjour = undefined;
  service = undefined;
}

/** 当前是否在广播（供 /health 等诊断用）。 */
export function mdnsActive(): boolean {
  return Boolean(service);
}
