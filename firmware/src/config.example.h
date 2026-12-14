/**
 * config.example.h —— 配置模板
 *
 * ★ 用法：复制成 config.h 再填自己的值。
 *
 *     cp src/config.example.h src/config.h
 *
 * config.h 已被 .gitignore 排除 —— WiFi 密码不入库。
 */

#pragma once

// ── WiFi ───────────────────────────────────────────────────────────
//
// ⚠️ 只支持 WPA2 Personal（家用路由器 / 手机热点）。
//    企业网的 WPA2 Enterprise（802.1X，要用户名+密码）用不了 ——
//    两参数的 WiFi.begin() 没法传身份凭据。
//    办公网还常有客户端隔离策略，即便连上也 ping 不通 Mac。
//
// ★ 这种情况用【USB 串口通道】，不用改这里：线本来就插着，
//   服务端跑 `cd server && pnpm serial:bridge` 即可。
//   板子自动优先用串口，脚本关掉后 6 秒内回落 WiFi。
//   详见 docs/DEVELOPMENT.md「USB 串口通道」。
#define WIFI_SSID  "your-ssid"
#define WIFI_PASS  "your-password"

// ── 服务端地址 ─────────────────────────────────────────────────────
//
// ★ 默认【留空即可】—— 固件会用 mDNS 自动发现服务端，不需要填 IP。
//
//   服务端启动时会在局域网广播 "_agentdash._tcp" 服务，
//   固件开机时问一句「谁提供这个服务」，拿回当场解析的 IP 和端口。
//   于是换网络、路由器重启、DHCP 换号都不用重新烧录固件。
//
//   在 Mac 上可以验证服务端确实在广播：
//       dns-sd -B _agentdash._tcp
//
// ── 什么时候需要填下面这个兜底地址 ──
//
//   mDNS 是【链路本地】协议，不跨路由。以下情况会查不到，必须填 IP：
//     · 服务端与板子不在同一个二层网络（跨 VLAN / 跨子网）
//     · 路由器/AP 开了「客户端隔离」（部分公共与企业 Wi-Fi 默认开启）
//     · 交换机过滤了组播流量
//
//   填的是跑服务端那台机器的【局域网 IP】，不能写 localhost ——
//   对 ESP32 来说 localhost 是它自己。Mac 上查本机 IP：
//       ipconfig getifaddr en0
//
//   结尾不要加斜杠，固件会自己拼 "/api/screen"。
//
// ⚠️ 两者是【互补】不是二选一：填了 IP 也仍然优先用 mDNS，
//    只有 mDNS 查不到时才回落到这个地址。所以填上没有坏处。
#define SERVER_BASE_URL  ""
// #define SERVER_BASE_URL  "http://192.168.1.100:8787"   // 需要兜底时取消注释

// ── 访问令牌 ───────────────────────────────────────────────────────
//
// 与服务端的 AUTH_TOKEN 环境变量【必须一致】。
// 服务端没设 AUTH_TOKEN 时，这里留空。
//
// 服务端如何设置：
//     AUTH_TOKEN=你的令牌 pnpm dev          # 前台
//     sudo ./scripts/install-systemd.sh --token auto   # Linux systemd
//
// ⚠️ 填错的表现是屏幕底栏显示 "auth failed · check token"，
//    而不是 "offline" —— 看到它就来改这一行，不用去查网络。
#define SERVER_TOKEN  ""

// ── mDNS 实例名（可选）────────────────────────────────────────────
//
// 只有【局域网里同时跑了多个服务端】时才需要填，用来指定连哪一台。
// 留空 = 找到哪个用哪个（单机场景下就该留空）。
//
// 服务端默认实例名带机器名，形如：
//     agent-dashboard-MBP-7F3K2M9Q
//
// 查看局域网里实际有哪些（在跑服务端的电脑上执行）：
//     dns-sd -B _agentdash._tcp
//
// ⚠️ 填了就必须【完全一致】，否则宁可查不到也不会随便连别的。
//    拿不准就留空 —— 单机场景下填了反而多一个出错点。
#define MDNS_INSTANCE  ""

// ── 时区（NTP 对时用）─────────────────────────────────────────────
// ESP32 没有电池供电的 RTC，断电就忘记时间，必须开机后从网络问。
//
// 偏移是【秒】：东八区 = 8 * 3600 = 28800
//   北京/上海  28800     东京 32400     伦敦 0
//   纽约 -18000（EST）   洛杉矶 -28800（PST）
#define TZ_OFFSET_SEC  28800

// 夏令时偏移（秒）。中国不用夏令时，填 0。
// 美国/欧洲等地区如需自动切换夏令时，填 3600。
#define TZ_DST_SEC     0
