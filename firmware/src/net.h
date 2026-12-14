/**
 * net.h —— WiFi + /api/screen 轮询 + JSON 解析
 *
 * 契约见 docs/API.md §2.1（响应结构）与 §7（固件实现清单）。
 *
 * 设计要点（对应 API.md §7 的编号）：
 *   1. HTTP GET 必须设 5s 超时
 *   2. deserializeJson() 返回值必须检查；失败时【保留上一帧】并标记 stale
 *   3. 可选字段（t/p/d）会真的缺席，取值必须兜底
 *   6. 本地 since_at 表自增时长（服务端 u 只在快照那一刻正确）
 *   7. 本地新鲜度判定
 *   8. HTTP 不要写在 loop() 里 —— 这里用非阻塞状态机分片执行
 */

#pragma once
#include <Arduino.h>
#include "ui.h"

/** 服务端最多下发的会话数（MAX_SESSIONS = 3 页 x 6 格）。 */
static constexpr int MAX_SESSIONS = 18;

/**
 * 轮询间隔。
 *
 * ★ 为什么是 2000 而不是更小：
 *   端到端延迟由三段【并列叠加】构成，轮询只是其中一段：
 *     · collector 侧侧采集与 TTL sweep
 *     · TTL sweep（服务端 SWEEP_INTERVAL_SEC）
 *     · 本轮询间隔
 *   服务端两段已降到 1s，此处再往下压收益迅速衰减：
 *   2s→1.5s 平均只快 0.25s，请求量却涨 33%。
 *
 * ★ 为什么取 2000 这个整数：
 *   REDRAW_INTERVAL_MS 是 1000（main.cpp，每秒重绘让时长走字）。
 *   取其整数倍可使轮询与重绘相位稳定 —— 每两次重绘对应一次数据刷新。
 *   1500 这类值会与重绘持续错拍，无功能影响但也无任何好处。
 *
 * ⚠️ 别小于 HTTP_TIMEOUT_MS（5000）太多：netPoll() 是同步阻塞的，
 *    超时那一轮会自然错过下个时间片。间隔越小，超时轮次占比越高，
 *    网络抖动时表现越不平稳。2s 下超时约吃掉 2.5 个周期，可接受。
 */
static constexpr uint32_t POLL_INTERVAL_MS = 2000;

/** HTTP 超时。API.md §7 强制要求。 */
static constexpr uint16_t HTTP_TIMEOUT_MS = 5000;

/**
 * 数据陈旧阈值。超过这个时间没成功拿到数据，底栏显示告警。
 *
 * 这是【安全项】：设备断网时画面会冻结在最后一帧，
 * 若不提示，用户会把陈旧画面当成实时状态（API.md §6.2）。
 *
 * ★ 90 秒是契约规定的值（API.md §6.2 的表：「连着但 > 90s 无数据」），
 *   与 Web 模拟器 freshness() 里的 `age > 90` 一致。
 *   ❗ 别随手改小：轮询间隔才 2 秒，但偶尔一次超时是正常的，
 *   阈值太小会让底栏频繁闪告警，反而让人忽略真正的断网。
 *
 * ⚠️ 轮询从 4s 降到 2s 后，本阈值相对变宽松了（45 个周期才告警，
 *    原为 22 个）。这是【有意保留】的现状：它是安全项，改松容易改紧难，
 *    应先观察实机告警频率再决定是否收紧，而不是跟着轮询间隔机械等比缩放。
 */
static constexpr uint32_t STALE_AFTER_MS = 90000;

struct NetStats {
  uint32_t lastOkMs;      // 最后一次成功拉取的 millis()
  uint32_t okCount;
  uint32_t failCount;
  int      lastHttpCode;
  bool     wifiUp;
};

/** 连 WiFi（阻塞，仅在 setup 调用一次）。 */
bool netBegin(const char* ssid, const char* pass, uint32_t timeoutMs = 20000);

/* ============================================================
 * NTP 对时
 *
 * ★ 为什么必须有：ESP32 板上【没有电池供电的 RTC】。
 *   一断电就完全不知道现在几点，上电那刻只知道"我开机 0 秒了"。
 *   不对时的话底栏时钟显示的其实是【开机时长】——
 *   下午三点插电会显示 00:00，是错的。
 *
 *   ⚠️ 错误的信息比没有信息更坏：用户瞟一眼 "02:15" 会当成凌晨两点。
 *   所以未对时成功时，UI 必须【降级显示 --:--】而不是显示假时间。
 * ============================================================ */

/**
 * 启动 NTP 对时（非阻塞发起）。
 *
 * @param tzOffsetSec 时区偏移秒数。东八区 = 8*3600 = 28800
 * @param dstSec      夏令时偏移，国内为 0
 */
void netTimeBegin(long tzOffsetSec, int dstSec,
                  const char* s1 = "ntp.aliyun.com",
                  const char* s2 = "cn.pool.ntp.org",
                  const char* s3 = "pool.ntp.org");

/**
 * 取当前本地时间。
 *
 * @return true  已成功对时，hh/mm 有效
 *         false 尚未对时，hh/mm 未被修改，调用方应显示 "--:--"
 */
bool netTimeNow(int& hh, int& mm);

/** 是否已完成过一次 NTP 对时。 */
bool netTimeSynced();

/* ============================================================
 * 服务端地址发现（mDNS）
 *
 * ★ 为什么需要：原先地址是 config.h 里写死的
 *   `#define SERVER_BASE_URL "http://192.168.1.100:8787"`。
 *   那个 IP 由路由器 DHCP 分配，不是常量 —— 换网络（家→公司）、
 *   路由器重启、租约到期都会让它变，而每变一次都要
 *   【改代码 + 重新编译 + 重新烧录】才能救回来。
 *
 *   mDNS 把「地址」换成「名字」：服务端广播自己叫 agent-dashboard、
 *   提供 _agentdash._tcp 服务；固件问「谁提供这个服务」，
 *   拿回当场解析的 IP + 端口。网段怎么变都不用动固件。
 *
 * ★ 为什么仍然保留写死 IP 作兜底（而不是纯 mDNS）：
 *   mDNS 是【链路本地】协议（TTL=1，不跨路由），以下情况必然失败：
 *     · 服务端与板子不在同一个二层网络（跨 VLAN / 跨子网）
 *     · AP 开了「客户端隔离」（很多公共 Wi-Fi 和部分企业 AP 默认开）
 *     · 组播被交换机过滤
 *   这些场景下写死 IP 是唯一出路。两者是互补关系，不是二选一。
 *
 * ★ 解析结果必须【缓存】：queryService() 是【阻塞】调用，实测要 1~3 秒
 *   （等组播应答的固有延迟，不是实现问题）。轮询间隔才 2 秒，
 *   每轮都查一次会让主循环几乎一直卡在 mDNS 上，屏幕直接卡死。
 *   所以只在「启动」与「连续失败后」才重新发现，平时用缓存地址。
 * ============================================================ */

/**
 * 解析服务端地址。
 *
 * 顺序：先试 mDNS，失败则回落到 fallbackUrl（config.h 里写死的那个）。
 * 结果存入内部缓存，之后 netPoll() 直接用。
 *
 * ⚠️ 【阻塞】1~3 秒，只在 setup() 与重新发现时调用，绝不能放进 loop()。
 *
 * @param fallbackUrl 写死的兜底地址，可为 nullptr / 空串（表示只用 mDNS）
 * @param instance    要找的实例名，nullptr 表示「找到哪个算哪个」
 * @return true 表示拿到了可用地址（无论来自 mDNS 还是兜底）
 */
bool netDiscover(const char* fallbackUrl, const char* instance = nullptr);

/** 当前正在使用的服务端地址，形如 "http://192.168.1.23:8787"。 */
const char* netServerUrl();

/** 当前地址是否由 mDNS 发现（false = 用的写死兜底地址）。 */
bool netUsingMdns();

/**
 * 设置访问令牌。空串 / nullptr 表示服务端未开鉴权，请求不带凭据。
 *
 * 必须在 netPoll() 之前调用（通常在 setup 里从 config.h 读）。
 */
void netSetToken(const char* token);

/**
 * 最近一次请求是否因鉴权失败（401）被拒。
 *
 * ★ 单独暴露这个状态，是因为 401 与「网络不通」的处置方式完全不同：
 *   前者要去改配置（token 写错/没写），后者要去查网络。
 *   若都笼统显示成 "offline"，用户会一直排查网络，
 *   而真正的原因在 config.h 里 —— 屏幕必须能区分这两件事。
 */
bool netAuthFailed();

/**
 * 非阻塞轮询。每次 loop() 调用一次。
 *
 * 地址取自 netDiscover() 的缓存结果，不再需要外部传入。
 *
 * @return true 表示本次调用刷新了数据（调用方应重绘）
 */
bool netPoll();

/**
 * 解析一段 /api/screen 格式的 JSON 并应用为最新数据。
 *
 * ★ 为什么要把它公开出来：串口通道（serial_link.cpp）送来的 body
 *   与 HTTP 响应体【格式完全相同】。暴露这一个入口，两条通道就能
 *   共用同一份解析逻辑与同一套数据结构 —— 契约零重复，
 *   将来改 API.md 也只需要改一处。
 *
 * 成功时内部会更新 lastOkMs（新鲜度判定用），因此无论数据来自
 * 哪条通道，netFillModel() 的陈旧告警语义都保持一致。
 *
 * @return true 表示解析成功且已应用（调用方应重绘）
 */
bool netApplyJson(const String& body);

/** 把最新数据填进 ScreenModel（含本地时长自增与新鲜度判定）。 */
void netFillModel(ScreenModel& m);

/** 总页数。⚠️ 见 net.cpp 里关于 min() 的说明。 */
int netPageCount();

const NetStats& netStats();
