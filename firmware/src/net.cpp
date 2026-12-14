/**
 * net.cpp —— 网络层实现
 *
 * 见 net.h 文件头的设计要点。
 */

#include "net.h"
#include "serial_link.h"   // serialLinkActive()：新鲜度判定要计入串口通道
#include <WiFi.h>
#include <ESPmDNS.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>

// 显式引入，不依赖间接包含：
//   time.h   —— time/localtime_r/configTime（NTP 对时）
//   string.h —— strcmp/strncpy
#include <time.h>
#include <sys/time.h>   // settimeofday()：用帧里的 ts 兜底对时，见 applyServerTime()
#include <string.h>

static Session  g_sessions[MAX_SESSIONS];
static int      g_count = 0;   // s[] 实际条数
static int      g_total = 0;   // n，裁剪【前】的总数
static NetStats g_stats = {0, 0, 0, 0, false};

/* ============================================================
 * 本地时长自增（API.md §6.1）
 *
 * ★ 为什么不能直接显示服务端的 u 字段：
 *   u 是【服务端生成快照那一刻】算好的秒数。按当前轮询间隔（2 秒），
 *   如果直接显示，屏幕上的时长会每 2 秒跳一次（0s → 2s → 4s），
 *   中间那秒是冻结的，看起来像卡死。
 *   （轮询再快也不能取消本机自增：只要间隔 > 1s 就会跳字。）
 *
 * 解法：收到 u 时换算成"该状态的起始时刻"存下来，
 *      渲染时用 (now - since_at) 现算，于是本地每秒平滑自增。
 *
 * ⚠️ 键必须是 sessionId（字段 i），不能用数组下标 ——
 *    服务端每次返回的顺序会变（按优先级排序），下标不稳定。
 */
struct SinceEntry {
  char     id[40];
  uint32_t startedAtMs;   // 本地 millis()，不是服务端时间
  bool     used;
};
static SinceEntry g_since[MAX_SESSIONS];

/** 查找/建立某会话的状态起始时刻，返回本地已持续秒数。 */
static uint32_t trackSince(const char* id, uint32_t serverSec) {
  const uint32_t now = millis();

  for (auto& e : g_since) {
    if (e.used && !strcmp(e.id, id)) {
      // 已知会话：若服务端报的秒数与本地推算差得多（>2s），
      // 说明状态变了（u 被重置）或时钟漂移，以服务端为准重新锚定。
      uint32_t localSec = (now - e.startedAtMs) / 1000;
      int32_t  drift    = (int32_t)localSec - (int32_t)serverSec;
      if (drift > 2 || drift < -2) {
        e.startedAtMs = now - serverSec * 1000UL;
        return serverSec;
      }
      return localSec;
    }
  }

  // 新会话：找个空位锚定
  for (auto& e : g_since) {
    if (!e.used) {
      e.used = true;
      strncpy(e.id, id, sizeof(e.id) - 1);
      e.id[sizeof(e.id) - 1] = '\0';
      e.startedAtMs = now - serverSec * 1000UL;
      return serverSec;
    }
  }
  return serverSec;  // 表满，退化成直接用服务端值
}

/**
 * 回收本轮未出现的会话槽位。
 *
 * 必须做：会话会被服务端删除（SessionEnd 或 IDLE TTL，默认 16h），
 * 不回收的话 18 个槽位很快占满，之后新会话全部退化成"直接用服务端值"，
 * 时长又开始随轮询间隔跳字。
 *
 * 调用时机：parseScreen() 填完 g_sessions 之后。
 */
static void pruneSince() {
  for (auto& e : g_since) {
    if (!e.used) continue;
    bool alive = false;
    for (int i = 0; i < g_count; i++) {
      if (!strcmp(g_sessions[i].id, e.id)) { alive = true; break; }
    }
    if (!alive) e.used = false;
  }
}

/* ============================================================ */

bool netBegin(const char* ssid, const char* pass, uint32_t timeoutMs) {
  WiFi.mode(WIFI_STA);

  // 让底层协议栈也参与重连（与上层的退避重连是互补关系，不冲突）：
  // 底层负责"信号闪断"这种毫秒级恢复，上层退避负责"路由器重启"这种长时间断网。
  WiFi.setAutoReconnect(true);
  WiFi.persistent(false);   // 不把凭据写 flash，避免反复擦写

  // ⚠️ 关掉 WiFi 省电模式。默认的 MODEM 省电会让 RTT 抖到几百毫秒，
  //    对秒级轮询没必要省这点电（本设备是 USB 供电，不是电池）。
  //    ★ 副作用：射频常开意味着【轮询频率几乎不影响功耗】——
  //    因为省电的前提（间隙期进 modem sleep）已被主动放弃。
  WiFi.setSleep(false);

  WiFi.begin(ssid, pass);

  const uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < timeoutMs) {
    delay(250);
    Serial.print('.');
  }
  Serial.println();

  g_stats.wifiUp = (WiFi.status() == WL_CONNECTED);
  if (g_stats.wifiUp) {
    Serial.printf("[net] WiFi connected, ip=%s rssi=%d\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
  } else {
    Serial.println("[net] WiFi FAILED");
  }
  return g_stats.wifiUp;
}

/* ============================================================
 * WiFi 断线重连（指数退避）
 *
 * ★ 为什么要退避而不是死命重试：
 *   WiFi.reconnect() 本身要占用射频和 CPU。路由器重启、搬动设备、
 *   信号弱都会导致长时间连不上，若每个轮询周期都硬试一次，
 *   既发热又拖慢主循环（屏幕会明显卡顿）。
 *
 *   退避策略：2s → 4s → 8s ... 封顶 60s。连上后立刻重置回 2s，
 *   保证"临时抖动"能快速恢复，"长时间断网"不空转。
 * ============================================================ */

static constexpr uint32_t RECONNECT_MIN_MS = 2000;
static constexpr uint32_t RECONNECT_MAX_MS = 60000;

static uint32_t g_reconnectDelayMs = RECONNECT_MIN_MS;
static uint32_t g_nextReconnectAt  = 0;

/** 缓存时区参数，供断线恢复后补对时用。 */
static long g_tzOffsetSec = 0;
static int  g_tzDstSec    = 0;
static bool g_tzCached    = false;

static void netTryReconnect() {
  const uint32_t now = millis();
  if (now < g_nextReconnectAt) return;

  Serial.printf("[net] WiFi down, reconnecting (next backoff %lus)\n",
                (unsigned long)(g_reconnectDelayMs / 1000));
  WiFi.reconnect();

  g_nextReconnectAt = now + g_reconnectDelayMs;
  g_reconnectDelayMs *= 2;
  if (g_reconnectDelayMs > RECONNECT_MAX_MS) g_reconnectDelayMs = RECONNECT_MAX_MS;
}

/* ============================================================
 * NTP 对时
 * ============================================================ */

static bool g_timeSynced = false;

void netTimeBegin(long tzOffsetSec, int dstSec,
                  const char* s1, const char* s2, const char* s3) {
  g_tzOffsetSec = tzOffsetSec;
  g_tzDstSec    = dstSec;
  g_tzCached    = true;

  // configTime() 只是【发起】对时，不阻塞等待结果。
  // SNTP 客户端在后台跑，通常 1~3 秒后系统时间就被校准。
  configTime(tzOffsetSec, dstSec, s1, s2, s3);
  Serial.printf("[ntp] sync started (tz=%+lds) via %s\n", tzOffsetSec, s1);
}

/**
 * 判断系统时钟是否已被 NTP 校准。
 *
 * ★ 判据：ESP32 未对时的话 time() 返回的是从 1970-01-01 开始的小数字
 *   （开机秒数）。只要年份还在 1970，就说明没对上。
 *   这里用 2021-01-01（epoch 1609459200）当门槛，比判断 tm_year 更直观。
 */
static bool clockLooksValid() {
  const time_t now = time(nullptr);
  return now > 1609459200;   // 2021-01-01 00:00:00 UTC
}

/**
 * 用响应里的 `ts`（服务端 epoch 秒）兜底对时。
 *
 * ★ 为什么需要：NTP 要走网络。串口通道下 WiFi 往往根本没连上
 *   （WiFi 不可用时心跳日志里就是 wifi=0 clk=0），
 *   于是 netTimeNow() 永远返回 false，底栏时钟永远显示 "--:--"。
 *   —— 屏幕有数据却没有时间，这不合理。
 *
 *   而 `ts` 是 API.md §2 的【必填】字段，每一帧都带着，
 *   来源是 Mac 的系统时钟（本身就由 NTP 校准，比板子问 NTP 还准）。
 *   既然数据已经送到眼前，就没必要再去网络上要一次。
 *
 * ★ 只在【时钟还没有效】时设置一次，之后不再管：
 *   ① 每帧都 settimeofday() 会让时钟被反复往回拨（2 秒一帧，
 *      网络/串口延迟让每次的 ts 都略有抖动），秒数会肉眼可见地跳。
 *   ② NTP 一旦成功，它比 ts 更精确（ts 有传输延迟），不该被覆盖。
 *   所以这是纯粹的【兜底】：NTP 能用就用 NTP，用不了才用 ts。
 *
 * ⚠️ 不拿 ts 做【新鲜度】判定 —— API.md §7 明确要求用「本地上次成功
 *    拉取时刻」。拉不到数据时根本没有新 ts，而那正是最需要报警的时刻。
 *    这里只用它设置一次墙上时钟，两者用途不同，不冲突。
 */
static void applyServerTime(uint32_t ts) {
  if (ts == 0) return;              // 字段缺失或为 0，忽略
  if (clockLooksValid()) return;    // 已有有效时钟（NTP 或先前的 ts），不覆盖

  struct timeval tv = { .tv_sec = (time_t)ts, .tv_usec = 0 };
  settimeofday(&tv, nullptr);

  /* 时区：localtime_r() 按 TZ 环境变量换算，没设的话会当 UTC —— 差 8 小时。
   *
   * ★ 这里【不用 configTime()】：那个函数除了设时区还会重启 SNTP 客户端，
   *   而串口场景下 WiFi 可能正在后台重连，重启 SNTP 会打断它。
   *   setenv+tzset 只动时区，副作用最小。
   *
   * POSIX TZ 的符号是【反的】：东八区要写 "UTC-8"。
   * 用整数小时拼（东八区 28800/3600 = 8 → "UTC-8"）。
   */
  if (g_tzCached) {
    char tz[24];
    const long totalSec = g_tzOffsetSec + g_tzDstSec;
    snprintf(tz, sizeof(tz), "UTC%+ld", -totalSec / 3600);
    setenv("TZ", tz, 1);
    tzset();
  }

  time_t now = time(nullptr);
  struct tm lt;
  localtime_r(&now, &lt);
  Serial.printf("[time] 用服务端 ts 对时: %04d-%02d-%02d %02d:%02d:%02d\n",
                lt.tm_year + 1900, lt.tm_mon + 1, lt.tm_mday,
                lt.tm_hour, lt.tm_min, lt.tm_sec);
}

bool netTimeSynced() {
  if (!g_timeSynced && clockLooksValid()) {
    g_timeSynced = true;
    time_t now = time(nullptr);
    struct tm lt;
    localtime_r(&now, &lt);
    /* ⚠️ 这里【不能】打成 "[ntp] synced" —— 本函数的判据只是
     *   「时钟看起来有效」，而时钟可能是 applyServerTime() 用帧里的 ts
     *   设的，NTP 根本没跑过（串口通道下 wifi=0 就是这种情况）。
     *   打 ntp 会让人以为网络通了，从而朝完全错误的方向排查。
     *   真正的 NTP 发起在 netTimeBegin()，那里有单独的 "[ntp] sync started"。
     */
    Serial.printf("[time] 时钟已就绪: %04d-%02d-%02d %02d:%02d:%02d\n",
                  lt.tm_year + 1900, lt.tm_mon + 1, lt.tm_mday,
                  lt.tm_hour, lt.tm_min, lt.tm_sec);
  }
  return g_timeSynced;
}

bool netTimeNow(int& hh, int& mm) {
  if (!netTimeSynced()) return false;   // 未对时：不改 hh/mm，调用方显示 --:--
  const time_t now = time(nullptr);
  struct tm lt;
  localtime_r(&now, &lt);
  hh = lt.tm_hour;
  mm = lt.tm_min;
  return true;
}

/**
 * 解析 /api/screen 响应。
 *
 * ⚠️ API.md §2.1：可选字段 t/p/d 是【真的缺席】，不是 null 也不是空串。
 *    ArduinoJson 的 `| "默认值"` 语法正好覆盖这种情况。
 */
static bool parseScreen(const String& body) {
  // 18 条会话 + 字符串，24KB 足够（ESP32 有 320KB RAM）。
  // 用 JsonDocument（ArduinoJson 7）自动管理，不用手算容量。
  JsonDocument doc;

  // ★ API.md §7 第 2 条：必须检查返回值。
  //   解析失败时【保留上一帧】，绝不清空 —— 清空会让屏幕闪一下空态。
  DeserializationError err = deserializeJson(doc, body);
  if (err) {
    Serial.printf("[net] JSON parse failed: %s\n", err.c_str());
    return false;
  }

  JsonArray arr = doc["s"].as<JsonArray>();
  if (arr.isNull()) {
    Serial.println("[net] missing 's' array");
    return false;
  }

  /* 用服务端时间兜底对时（详见 applyServerTime 的注释）。
   *
   * 放在这里而不是 netApplyJson()：两条通道（HTTP / 串口）的数据
   * 都流经 parseScreen，写一处就同时覆盖两者。
   * 内部有「时钟已有效就跳过」的保护，所以每帧调用是安全的。
   */
  applyServerTime(doc["ts"] | 0u);

  g_total = doc["n"] | 0;

  int i = 0;
  for (JsonObject o : arr) {
    if (i >= MAX_SESSIONS) break;
    Session& s = g_sessions[i];

    const char* a  = o["a"]  | "";
    const char* st = o["st"] | "IDLE";
    const char* t  = o["t"]  | "";
    const char* p  = o["p"]  | "";
    const char* d  = o["d"]  | "";
    const char* id = o["i"]  | "";
    const char* dv = o["dv"] | "";

    strncpy(s.agent,   a, sizeof(s.agent) - 1);   s.agent[sizeof(s.agent) - 1]     = '\0';
    strncpy(s.title,   t, sizeof(s.title) - 1);   s.title[sizeof(s.title) - 1]     = '\0';
    strncpy(s.project, p, sizeof(s.project) - 1); s.project[sizeof(s.project) - 1] = '\0';
    strncpy(s.detail,  d, sizeof(s.detail) - 1);  s.detail[sizeof(s.detail) - 1]   = '\0';
    strncpy(s.id,     id, sizeof(s.id) - 1);      s.id[sizeof(s.id) - 1]           = '\0';
    strncpy(s.device, dv, sizeof(s.device) - 1); s.device[sizeof(s.device) - 1] = '\0';

    s.state    = uiParseState(st);
    s.sinceSec = trackSince(id, (uint32_t)(o["u"] | 0));

    // 上下文已用量（可选字段 k）。
    // ⚠️ 缺省值必须是 -1 而不是 0：0 是合法值（会话刚开始），
    //    用 0 兜底会把「没给」和「刚开始」混为一谈。
    s.tokens = (int32_t)(o["k"] | -1);
    i++;
  }
  g_count = i;

  // 回收已消失会话的槽位（必须在 g_count 更新后调用）
  pruneSince();
  return true;
}

/**
 * 公开入口：给【串口通道】复用 parseScreen()。声明见 net.h。
 *
 * ★ 这里额外更新 lastOkMs，是为了让新鲜度判定与数据来源【解耦】：
 *   netFillModel() 只看「最后一次拿到数据是多久以前」，
 *   不关心那份数据是 HTTP 拉的还是串口推的。
 *   于是「串口断了」和「网断了」在 UI 上是同一件事 —— 语义一致，
 *   也不必为第二条通道再写一套告警逻辑。
 */
bool netApplyJson(const String& body) {
  if (!parseScreen(body)) return false;
  g_stats.lastOkMs = millis();
  g_stats.okCount++;
  return true;
}

/* ============================================================
 * 服务端地址发现（mDNS）—— 设计说明见 net.h
 * ============================================================ */

/** 当前生效的服务端地址。空串表示还没发现过任何可用地址。 */
static char g_serverUrl[96] = "";
static bool g_fromMdns      = false;
static char g_fallbackUrl[96] = "";
static char g_instance[40]    = "";
static bool g_mdnsStarted     = false;

/** 访问令牌。空串 = 服务端未开鉴权。 */
static char g_token[80] = "";
static bool g_authFailed = false;

void netSetToken(const char* token) {
  if (!token) { g_token[0] = '\0'; return; }
  strncpy(g_token, token, sizeof(g_token) - 1);
  g_token[sizeof(g_token) - 1] = '\0';
}

bool netAuthFailed()  { return g_authFailed; }
const char* netServerUrl() { return g_serverUrl; }
bool netUsingMdns()   { return g_fromMdns; }

/**
 * 用 mDNS 查一次服务端。
 *
 * ⚠️ 【阻塞】1~3 秒。queryService() 要等组播应答，这是协议固有延迟，
 *    没有非阻塞版本可用。所以只能在启动/重发现时调，不能进 loop。
 *
 * @return true 表示查到并已写入 g_serverUrl
 */
static bool mdnsQuery() {
  // MDNS.begin() 只需成功一次。重复调用在部分 core 版本上会重置
  // 内部状态并偶发返回 false，所以用标志位保护。
  //
  // ★ 主机名用 "esp32-agentdash"：它是【本机】在局域网里的名字，
  //   与我们要找的服务无关，但必须给 —— 不给的话部分 core 版本
  //   会拒绝初始化。顺带的好处是可以从电脑 ping esp32-agentdash.local 排障。
  if (!g_mdnsStarted) {
    if (!MDNS.begin("esp32-agentdash")) {
      Serial.println("[mdns] MDNS.begin() failed");
      return false;
    }
    g_mdnsStarted = true;
  }

  Serial.println("[mdns] querying _agentdash._tcp ...");

  /* ⚠️ 这个 core 版本的 queryService() 【没有超时参数】，内部固定等约 1 秒。
   *
   *    别照着网上的例子写成 queryService(svc, proto, 3000) —— 那是较新
   *    ESP-IDF/Arduino core 才有的重载，在本项目锁定的
   *    espressif32@6.9.0 上直接编译不过（实测报 "candidate expects 2
   *    arguments, 3 provided"）。改 core 版本的代价远大于这里多试一次。
   *
   *    固定 1 秒偏短：Wi-Fi 刚连上时协议栈可能还没就绪，首查常常空手而归。
   *    所以下面用【重试 2 次】来补偿，而不是去调超时。
   */
  int n = 0;
  for (int attempt = 0; attempt < 2 && n <= 0; attempt++) {
    if (attempt) {
      Serial.println("[mdns] retrying ...");
      delay(500);   // 只在 setup 的发现阶段执行，不影响 loop 流畅度
    }
    n = MDNS.queryService("agentdash", "tcp");
  }

  if (n <= 0) {
    Serial.println("[mdns] no service found");
    return false;
  }

  // 找到多个实例时（多台机器都跑了服务端），按实例名挑。
  // 没指定实例名就取第 0 个 —— 单机场景下这是绝大多数情况。
  //
  // ⚠️ hostname(idx) 返回的是【实例名】（如 "agent-dashboard"），
  //    不是主机名。本 core 没有 answerHostname()，别去调。
  int pick = 0;
  if (g_instance[0]) {
    pick = -1;
    for (int i = 0; i < n; i++) {
      if (MDNS.hostname(i) == g_instance) { pick = i; break; }
    }
    if (pick < 0) {
      Serial.printf("[mdns] found %d service(s) but none named '%s'\n", n, g_instance);
      return false;
    }
  }

  // ⚠️ 取 IP 的方法叫 IP(idx)，不是 address(idx)（后者不存在于本 core）。
  const IPAddress ip   = MDNS.IP(pick);
  const uint16_t  port = MDNS.port(pick);

  // ⚠️ 必须校验 IP 有效性。存在「查到了 SRV 记录但 A 记录还没解析出来」
  //    的中间态，此时 IP() 返回 0.0.0.0。直接拿去拼 URL 的话，
  //    之后每次 HTTP 都连 0.0.0.0 失败，而 mDNS 这边显示"发现成功"，
  //    症状极具误导性。宁可这轮判失败，下轮重试。
  if (ip == IPAddress((uint32_t)0) || port == 0) {
    Serial.println("[mdns] resolved record has invalid ip/port, ignoring");
    return false;
  }

  snprintf(g_serverUrl, sizeof(g_serverUrl), "http://%s:%u",
           ip.toString().c_str(), (unsigned)port);
  g_fromMdns = true;
  Serial.printf("[mdns] found %d service(s), using %s (%s)\n",
                n, g_serverUrl, MDNS.hostname(pick).c_str());

  /* ── 用 TXT 记录提前发现「配置不一致」──
   *
   * 服务端在 TXT 里放了 auth=token|none（绝不会放 token 本身，
   * mDNS 是明文广播，放进去等于公开钥匙）。
   *
   * 这里比对一下就能在【第一次 HTTP 请求之前】把话说清楚：
   * 服务端要 token 而固件没配，或反过来。否则用户只能看到一个
   * 干巴巴的 401，还得自己去猜是哪边配错了。
   */
  if (MDNS.hasTxt(pick, "auth")) {
    const bool serverWantsToken = (MDNS.txt(pick, "auth") == "token");
    if (serverWantsToken && !g_token[0]) {
      Serial.println("[mdns] ⚠️ 服务端已开启鉴权，但固件未配置 SERVER_TOKEN —— 请在 config.h 填写");
    } else if (!serverWantsToken && g_token[0]) {
      Serial.println("[mdns] ⚠️ 固件配了 SERVER_TOKEN，但服务端未开鉴权（多余的头会被忽略，不影响使用）");
    }
  }
  return true;
}

bool netDiscover(const char* fallbackUrl, const char* instance) {
  // 记住参数，重发现时不必再传
  if (fallbackUrl) {
    strncpy(g_fallbackUrl, fallbackUrl, sizeof(g_fallbackUrl) - 1);
    g_fallbackUrl[sizeof(g_fallbackUrl) - 1] = '\0';
  }
  if (instance) {
    strncpy(g_instance, instance, sizeof(g_instance) - 1);
    g_instance[sizeof(g_instance) - 1] = '\0';
  }

  // 没连上 Wi-Fi 时 mDNS 必然失败，直接用兜底地址，别白等 3 秒。
  if (WiFi.status() == WL_CONNECTED && mdnsQuery()) return true;

  if (g_fallbackUrl[0]) {
    strncpy(g_serverUrl, g_fallbackUrl, sizeof(g_serverUrl) - 1);
    g_serverUrl[sizeof(g_serverUrl) - 1] = '\0';
    g_fromMdns = false;
    Serial.printf("[mdns] falling back to fixed address %s\n", g_serverUrl);
    return true;
  }

  Serial.println("[mdns] no address available (mDNS failed and no fallback configured)");
  g_serverUrl[0] = '\0';
  return false;
}

/**
 * 连续失败到一定次数后重新发现地址。
 *
 * ★ 为什么需要：服务端所在的电脑重启后，DHCP 很可能给它换个 IP。
 *   此时缓存的地址永久失效，而固件若只会重试同一个地址，
 *   就再也连不上了 —— 屏幕一直 offline，只能重启板子。
 *
 * ★ 阈值取 5 次（约 20 秒）而不是 1 次：单次失败太常见了
 *   （服务端重启、Wi-Fi 抖一下、请求超时），每次都触发 3 秒阻塞的
 *   mDNS 查询会让屏幕频繁卡顿，反而放大了偶发故障的影响。
 *
 * ★ 只在【用兜底地址】或【mDNS 地址失效】时才有意义，
 *   但两种情况都值得重查：兜底地址也可能是错的。
 */
static constexpr uint32_t REDISCOVER_AFTER_FAILS = 5;
static uint32_t g_failStreak = 0;

bool netPoll() {
  static uint32_t nextAt = 0;
  const char* baseUrl = g_serverUrl;

  // ★ API.md §7 第 8 条：HTTP 不能阻塞在 loop 里。
  //   这里用时间片：没到点就立刻返回，绝不 delay。
  //   （HTTPClient 本身是阻塞的，但单次请求 <5s 且 4s 才一次，
  //    对本项目的刷新率可接受。若将来上 LVGL 动画，改成独立 task。）
  const uint32_t now = millis();
  if (now < nextAt) return false;
  nextAt = now + POLL_INTERVAL_MS;

  if (WiFi.status() != WL_CONNECTED) {
    g_stats.wifiUp = false;
    g_stats.failCount++;
    // ⚠️ 必须把 lastHttpCode 也标成失败。否则它会一直停留在上一次成功的
    //    200 上，netFillModel() 的 linkDown 判据就永远为假，
    //    断网后底栏会显示 "stale" 而不是 "offline" —— 掩盖了真正的故障。
    g_stats.lastHttpCode = -1;
    netTryReconnect();
    return false;
  }

  // 刚从断线恢复：重置退避，并补一次 NTP
  if (!g_stats.wifiUp) {
    Serial.println("[net] WiFi recovered");
    g_reconnectDelayMs = RECONNECT_MIN_MS;
    // 断网期间系统时钟仍在走，一般不用重对；但若之前从未对上，这里补一次
    if (!netTimeSynced() && g_tzCached) {
      configTime(g_tzOffsetSec, g_tzDstSec, "ntp.aliyun.com",
                 "cn.pool.ntp.org", "pool.ntp.org");
    }
  }
  g_stats.wifiUp = true;

  /* 还没有任何可用地址（开机时 mDNS 没查到且没配兜底）。
   *
   * ⚠️ 这里【必须限流】。netDiscover() 会阻塞 1~2 秒（mDNS 查询 + 重试），
   *    而轮询是 2 秒一轮 —— 若每轮都查，主循环会基本卡死在 mDNS 里，
   *    触摸迟钝、时钟卡顿，屏幕看起来像死机。
   *
   *    30 秒一次足够：服务端启动后最多晚半分钟被发现，
   *    而这半分钟里屏幕是流畅的（显示 "no data · waiting..."）。
   *    宁可晚一点连上，也不能让界面一直卡着。
   */
  if (!baseUrl || !baseUrl[0]) {
    g_stats.lastHttpCode = -1;
    g_stats.failCount++;

    static uint32_t nextDiscoverAt = 0;
    if (millis() >= nextDiscoverAt) {
      nextDiscoverAt = millis() + 30000;
      netDiscover(nullptr, nullptr);   // 参数已在首次调用时记住
    }
    return false;
  }

  char url[160];
  snprintf(url, sizeof(url), "%s/api/screen", baseUrl);

  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);          // ★ §7 第 1 条
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(url)) {
    g_stats.failCount++;
    g_failStreak++;
    return false;
  }

  /* ── 携带访问令牌 ──
   *
   * 用 X-Auth-Token 而不是 Authorization: Bearer，纯粹是省事：
   * 不用在嵌入式端拼 "Bearer " 前缀字符串。服务端两种都认（见 auth.ts）。
   *
   * 未配置 token 时【不发这个头】。发一个空头会让服务端把它当成
   * "提供了但不对"，日志里就成了"token 不匹配"——而真实情况是
   * "根本没配"。两者的排查方向完全不同，不能混淆。
   */
  if (g_token[0]) http.addHeader("X-Auth-Token", g_token);

  const int code = http.GET();
  g_stats.lastHttpCode = code;

  bool refreshed = false;
  if (code == HTTP_CODE_OK) {
    String body = http.getString();
    if (parseScreen(body)) {
      g_stats.lastOkMs = millis();
      g_stats.okCount++;
      g_authFailed = false;
      g_failStreak = 0;      // 成功即清零，只统计"连续"失败
      refreshed = true;
    } else {
      g_stats.failCount++;   // 解析失败：保留上一帧，见 parseScreen
    }
  } else if (code == HTTP_CODE_UNAUTHORIZED) {
    /* ★ 401 单独处理，且【不计入重发现的失败连击】。
     *
     * 401 说明地址是【对的】—— 服务端就在那儿，还回了个规范的响应，
     * 只是不让进。此时重新跑 mDNS 发现毫无意义：查回来的还是同一台机器，
     * 却要白白阻塞 3 秒、每 20 秒一次，屏幕持续卡顿。
     *
     * 正确做法是把状态透出去让 UI 显示"auth failed"，
     * 引导用户去改 config.h 里的 token，而不是徒劳地重试网络。
     */
    g_authFailed = true;
    g_stats.failCount++;
    Serial.println("[net] HTTP 401 unauthorized —— 检查 config.h 的 SERVER_TOKEN 是否与服务端 AUTH_TOKEN 一致");
  } else {
    g_stats.failCount++;
    g_failStreak++;
    Serial.printf("[net] HTTP %d (streak=%lu)\n", code, (unsigned long)g_failStreak);
  }

  http.end();

  /* ── 连续失败达阈值：地址可能已经变了，重新发现 ──
   *
   * 典型场景：跑服务端的电脑重启后 DHCP 换了 IP。缓存地址永久失效，
   * 不重发现的话屏幕会一直 offline，只能手动重启板子。
   *
   * 重置计数放在这里而不是等发现成功——发现失败也要重新计数，
   * 否则会退化成"每轮都查一次 mDNS"，又回到阻塞卡顿的老问题。
   */
  if (g_failStreak >= REDISCOVER_AFTER_FAILS) {
    g_failStreak = 0;
    Serial.println("[net] 连续失败，重新发现服务端地址 ...");
    netDiscover(nullptr, nullptr);
  }

  return refreshed;
}

/**
 * 总页数。
 *
 * ⚠️ API.md §2.1 的坑：会话数 > 18 时，服务端只下发 18 条，但 n 仍是
 *    真实总数（可能几十）。若直接用 ceil(n/6) 当页数，会翻出空白页 ——
 *    看起来像设备坏了。
 *
 *    契约规定取： min(ceil(n/6), ceil(s.length/6))
 */
int netPageCount() {
  const int byTotal = (g_total + CELLS - 1) / CELLS;
  const int byList  = (g_count + CELLS - 1) / CELLS;
  int pages = byTotal < byList ? byTotal : byList;
  return pages < 1 ? 1 : pages;
}

void netFillModel(ScreenModel& m) {
  m.sessions = g_sessions;
  m.count    = g_count;
  m.pages    = netPageCount();

  /* ── 新鲜度（API.md §6.2 的三态表）──
   *
   * | 条件                  | 显示                        |
   * |-----------------------|-----------------------------|
   * | 拉取成功且 < 90s      | ● ok                        |
   * | 连着但 > 90s 无数据   | ▲ stale · updated Xm ago    |
   * | 拉取失败 / 超时        | ▲ offline · last Xs ago     |
   *
   * ★ 判据必须用【本地上次成功拉取时刻】，不能用响应里的 ts ——
   *   拉不到数据时根本没有新 ts，而那正是最需要报警的时刻。
   *
   * ★ 必须区分 offline 与 stale：
   *   offline = 网络断了 / 服务端挂了（要去查）
   *   stale   = 连接正常但久无更新（可能只是没人在干活）
   *   混为一谈会让人分不清"要不要去修"。
   */
  const uint32_t now = millis();
  const uint32_t age = (g_stats.lastOkMs == 0) ? now : (now - g_stats.lastOkMs);
  const uint32_t sec = age / 1000;

  /* 数据链路是否真的断了。
   *
   * ★ 判据是【两条通道都不通】，不是「WiFi 不通」。
   *   本指示器的语义是「数据流是否健康 / 屏幕上的内容能不能信」，
   *   而不是「WiFi 连没连上」。以前两者等价是因为只有一条通道；
   *   加了串口之后就必须分开 —— 否则会出现最糟的失败模式：
   *   屏幕内容明明是实时的（串口每 2 秒在刷），底栏却说 offline。
   *   一个用来决定「要不要信任屏幕」的指示器在说谎，比没有它更坏。
   *
   * ★ 串口活着就直接判定链路健康：它是点对点的，能收到合法帧
   *   本身就证明数据流通畅，不存在 WiFi 那种「连上了但 TCP 不通」
   *   的中间态（企业网/访客网常见）。
   *
   * 拔线后 serialLinkActive() 会在 SERIAL_QUIET_MS(6s) 内转 false，
   * 届时若 WiFi 也不通，就正确回落到 offline。
   */
  const bool wifiDown = !g_stats.wifiUp ||
                        (g_stats.lastHttpCode != 0 && g_stats.lastHttpCode != 200);
  const bool linkDown = !serialLinkActive() && wifiDown;

  char ageStr[16];
  uiFormatDuration(sec, ageStr, sizeof(ageStr));
  if (!ageStr[0]) snprintf(ageStr, sizeof(ageStr), "0s");

  if (g_authFailed) {
    /* ★ 鉴权失败必须与"网络不通"区分开。
     *
     * 两者的处置方式完全相反：401 要去改 config.h 的 token，
     * offline 要去查网络/服务端。若都显示成 "offline"，
     * 用户会拿着一个配置问题去反复排查路由器 —— 而屏幕上
     * 明明有足够的位置说清楚真正的原因。
     */
    m.fresh.ok = false;
    snprintf(m.fresh.label, sizeof(m.fresh.label), "auth failed");
    snprintf(m.fresh.text,  sizeof(m.fresh.text), "check token");
  } else if (g_stats.lastOkMs == 0) {
    // 从没成功过：开机还在连，或者地址/密码填错了
    //
    // ★ 串口场景下不能只看 wifiUp：此时 wifi=0 是常态，
    //   若显示 "disconnected" 会让人去查网络，而实际上只是
    //   桥接脚本还没启动 —— 排查方向完全错了。
    m.fresh.ok = false;
    snprintf(m.fresh.label, sizeof(m.fresh.label), "no data");
    snprintf(m.fresh.text,  sizeof(m.fresh.text),
             (g_stats.wifiUp || serialLinkActive()) ? "waiting..." : "disconnected");
  } else if (linkDown) {
    m.fresh.ok = false;
    snprintf(m.fresh.label, sizeof(m.fresh.label), "offline");
    snprintf(m.fresh.text,  sizeof(m.fresh.text), "last %s ago", ageStr);
  } else if (age > STALE_AFTER_MS) {
    m.fresh.ok = false;
    snprintf(m.fresh.label, sizeof(m.fresh.label), "stale");
    snprintf(m.fresh.text,  sizeof(m.fresh.text), "updated %s ago", ageStr);
  } else {
    /* ★ ok 态也把【当前用的哪条通道】写进 label："ok · usb"。
     *
     *   两条通道送的数据完全一样，光看内容分不出走的是哪条。
     *   拔了线却没发现、或以为在走串口其实早已回落 WiFi，
     *   都会让人对链路状态产生错误判断。
     *
     * ⚠️ 分隔符用 ASCII 的 '·'（底栏走内置点阵字体，没有 VLW，
     *    中文和多字节符号会画成乱码）—— 这里用 "." 而非·。
     */
    m.fresh.ok = true;
    snprintf(m.fresh.label, sizeof(m.fresh.label), "ok . %s",
             serialLinkActive() ? "usb" : "wifi");
    m.fresh.text[0] = '\0';
  }
}

const NetStats& netStats() { return g_stats; }
