#!/bin/bash
# Agent Dashboard —— collector 后台常驻服务安装脚本（macOS launchd）
#
# 作用：把 collector 注册成登录时自启、崩溃自动拉起的后台服务。
#       collector 跑在本机 127.0.0.1:8788，收 hook、采本机 agent 数据、
#       转发中心。它是 hook 的直接落点，比中心更不能挂——但 report-event.sh
#       本就设计成「打不通就静默跳过 exit 0」，所以 collector 没跑时
#       agent 不报错（和原来「中心没跑」一致）。
#
# 与 install-service.sh（中心）配套：两者各自一个 plist、各自管理。
# 本地模式下中心也在本机（install-service.sh 装的，8787）；云端模式下
# 中心在 VPS，collector 的 --center-url 指向它。
#
# ⚠️ 本脚本会修改【仓库之外】的文件：
#     ~/Library/LaunchAgents/io.github.skyhan.agent-dashboard-collector.plist
#     ~/.agent-dashboard/collector*.log
#
# 安全约定同 install-service.sh：
#   1. 被覆盖的 plist 先备份到 ~/.agent-dashboard-backup/<时间戳>/
#   2. --dry-run 可预览而不落盘
#   3. --uninstall 一键还原
#   4. 幂等：重复运行不产生重复服务
#
# 用法:
#   ./install-collector-service.sh --dry-run        # 预览（建议先跑）
#   ./install-collector-service.sh                  # 安装并立即启动
#   ./install-collector-service.sh --uninstall      # 卸载
#   ./install-collector-service.sh --center-url https://dash.example.com
#   ./install-collector-service.sh --port 8788

set -euo pipefail

# 逐级解析软链再回推仓库根，理由同 install-service.sh。
SELF="${BASH_SOURCE[0]}"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *)  SELF="$(cd "$(dirname "$SELF")" && pwd)/$LINK" ;;
  esac
done

REPO_DIR="$(cd "$(dirname "$SELF")/.." && pwd)"
COLLECTOR_DIR="$REPO_DIR/collector"
LABEL="io.github.skyhan.agent-dashboard-collector"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
CENTER_PLIST="$HOME/Library/LaunchAgents/io.github.skyhan.agent-dashboard.plist"
LOG_DIR="$HOME/.agent-dashboard"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$HOME/.agent-dashboard-backup/$STAMP"

DRY_RUN=0
UNINSTALL=0
PORT="8788"
CENTER_URL=""
# 默认沿用旧 collector plist 里的 centerUrl；没有则回落到 localhost:8787
KEEP_CENTER_URL=1

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)    DRY_RUN=1; shift ;;
    --uninstall)  UNINSTALL=1; shift ;;
    --port)       PORT="${2:-8788}"; shift 2 ;;
    --center-url) CENTER_URL="${2:-}"; KEEP_CENTER_URL=0; shift 2 ;;
    -h|--help)    sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

say()   { printf '  %s\n' "$*"; }
head1() { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn()  { printf '  \033[33m! %s\033[0m\n' "$*"; }
ok()    { printf '  \033[32m✓ %s\033[0m\n' "$*"; }
err()   { printf '  \033[31m✗ %s\033[0m\n' "$*"; }

UID_NUM="$(id -u)"
DOMAIN="gui/$UID_NUM"

# ───────────────────────── 卸载 ─────────────────────────
if [ "$UNINSTALL" = "1" ]; then
  head1 "卸载 collector 服务"
  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    ok "collector 已停止并从 launchd 注销"
  else
    say "collector 服务未在运行"
  fi
  if [ -f "$PLIST" ]; then
    mkdir -p "$BACKUP_DIR"
    cp "$PLIST" "$BACKUP_DIR/"
    rm -f "$PLIST"
    ok "plist 已删除（备份在 $BACKUP_DIR/）"
  else
    say "plist 不存在"
  fi
  printf '\n  注意：中心服务（install-service.sh）未受影响。\n\n'
  exit 0
fi

# ───────────────────────── 前置检查 ─────────────────────────
head1 "[1/3] 环境检查"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  err "找不到 node。请先确保 node 在当前 shell 可用，再运行本脚本。"
  exit 1
fi
NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/node"
say "node: $NODE_BIN ($("$NODE_BIN" -v))"
case "$NODE_BIN" in
  *"/.nvm/"*) warn "这是 nvm 管理的 node。切换 node 版本后需重跑本脚本。" ;;
esac

# collector 用 tsx 跑（见 docs/COLLECTOR-REFACTOR.md §6.1）。
#
# ★ 启动方式：node --import tsx src/main.ts
#   tsx 的 .bin/tsx 是一个【shell 脚本 shim】（basedir=...），不是 JS 文件。
#   早期版本把 readlink -f 解析出的 shim 路径直接喂给 node，导致 node 把
#   shell 语法当 JS 解析，报 SyntaxError 退出（launchd 反复重启失败）。
#
#   正确做法是用 node 的 --import 钩子加载 tsx 的 ESM loader（tsx 包的
#   "." 导出即 dist/loader.mjs）。bare specifier "tsx" 会被 node 从
#   WorkingDirectory（collector/）下的 node_modules 解析，无需绝对路径——
#   这也避开了 tsx 升级后 register 文件名带 hash 变化的问题。
#
#   升级 tsx 后无需重跑本脚本（specifier 不变）；node 路径变了才需要重跑。
TSX_LINK="$COLLECTOR_DIR/node_modules/.bin/tsx"
if [ ! -x "$TSX_LINK" ]; then
  err "找不到 tsx。请先在 collector/ 下运行 pnpm install"
  exit 1
fi
# 只校验 tsx 已安装即可——plist 里用 bare specifier "tsx"，不固化任何路径。
say "tsx: 已安装（${TSX_LINK}，plist 用 --import tsx 加载）"

if [ ! -d "$COLLECTOR_DIR/node_modules" ]; then
  err "collector/node_modules 不存在，请先在 collector/ 下运行 pnpm install"
  exit 1
fi
say "依赖已安装"

# ── centerUrl ──
# 没显式指定 --center-url 时，沿用旧 collector plist 里的值；都没有则默认本机中心。
if [ "$KEEP_CENTER_URL" = "1" ] && [ -f "$PLIST" ]; then
  CENTER_URL="$(/usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:CENTER_URL" "$PLIST" 2>/dev/null || true)"
fi
if [ -z "$CENTER_URL" ]; then
  CENTER_URL="http://localhost:8787"
fi
say "centerUrl: $CENTER_URL"

# ── AUTH_TOKEN：collector→中心那一跳要和中心的鉴权对齐 ──
# 中心的 token 固化在中心 plist 里（唯一权威来源）。这里自动读出来塞进
# collector plist，避免「中心开了鉴权、collector 没同步」导致全部上报被静默 401。
# （report-event.sh → collector 这一跳本地免鉴权，不受影响。）
AUTH_TOKEN=""
if [ -f "$CENTER_PLIST" ]; then
  AUTH_TOKEN="$(/usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:AUTH_TOKEN" "$CENTER_PLIST" 2>/dev/null || true)"
fi
if [ -n "$AUTH_TOKEN" ]; then
  say "中心鉴权 token：已从中心 plist 读取并同步"
else
  say "中心未开鉴权（token 为空），collector→中心免鉴权"
fi

# 端口占用检查
EXISTING_PID="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1 || true)"
if [ -n "$EXISTING_PID" ]; then
  warn "端口 $PORT 已被 PID $EXISTING_PID 占用"
  say "  若那是你手动起的 collector，安装后请关掉，避免两个进程抢端口。"
fi

# ───────────────────────── 生成 plist ─────────────────────────
head1 "[2/3] 生成 launchd 配置"

mkdir -p "$LOG_DIR" 2>/dev/null || true

read -r -d '' PLIST_BODY <<EOF || true
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>

  <!-- 用 node --import tsx 转译 collector。launchd 的 PATH 里没有 nvm/pnpm，
       所以 node 用绝对路径；tsx 用 bare specifier（node 从 WorkingDirectory
       下的 node_modules 解析），避免固化随版本变化的带 hash 文件名。
       WorkingDirectory 设为 collector/，ProgramArguments 里用相对 src/main.ts。 -->
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>--import</string>
    <string>tsx</string>
    <string>src/main.ts</string>
  </array>

  <key>WorkingDirectory</key>
  <string>$COLLECTOR_DIR</string>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>

  <key>ThrottleInterval</key>
  <integer>10</integer>

  <key>StandardOutPath</key>
  <string>$LOG_DIR/collector.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/collector.error.log</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key>
    <string>$PORT</string>
    <key>CENTER_URL</key>
    <string>$CENTER_URL</string>
    <key>NODE_ENV</key>
    <string>production</string>
    <!-- collector→中心那一跳的鉴权 token（从中心 plist 同步）。
         本地 report-event.sh→collector 这一跳免鉴权，不读这个值。 -->
    <key>AUTH_TOKEN</key>
    <string>$AUTH_TOKEN</string>
    <!-- PATH：launchd 的默认 PATH 很短，补上常见的 node 安装位置，
         否则 spawn 子进程（如 hook reporter）会找不到解释器。 -->
    <key>PATH</key>
    <string>$(dirname "$NODE_BIN"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>

  <key>Nice</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
EOF

if [ "$DRY_RUN" = "1" ]; then
  say "将写入 $PLIST ："
  printf '\n\033[90m%s\033[0m\n\n' "$PLIST_BODY"
  printf '\n\033[36m=== DRY RUN 结束，未写入任何文件 ===\033[0m\n'
  printf '确认无误后去掉 --dry-run 重新运行。\n\n'
  exit 0
fi

[ -f "$PLIST" ] && { mkdir -p "$BACKUP_DIR"; cp "$PLIST" "$BACKUP_DIR/"; say "已备份旧 plist → $BACKUP_DIR/"; }
mkdir -p "$(dirname "$PLIST")"
printf '%s\n' "$PLIST_BODY" > "$PLIST"
if ! plutil -lint "$PLIST" >/dev/null 2>&1; then
  err "生成的 plist 格式非法"
  plutil -lint "$PLIST" || true
  exit 1
fi
ok "plist 已写入并通过校验"

# ───────────────────────── 加载服务 ─────────────────────────
head1 "[3/3] 启动 collector 服务"

if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  say "已卸载旧 collector 实例"
  sleep 1
fi

BOOT_RC=0
BOOT_ERR="$(launchctl bootstrap "$DOMAIN" "$PLIST" 2>&1)" || BOOT_RC=$?

if [ "$BOOT_RC" -ne 0 ]; then
  # 同 install-service.sh：bootstrap 在受限/沙箱会话里会报 EIO，和配置无关。
  warn "launchctl bootstrap 失败（退出码 ${BOOT_RC}）"
  say "  $BOOT_ERR"
  printf '\n'
  if printf '%s' "$BOOT_ERR" | grep -q "Input/output error"; then
    head1 "这不是配置错误"
    say "plist 已生成且通过 plutil 校验。失败原因是当前 shell 处在受限/沙箱会话。"
    printf '\n  请在你自己的\033[1m终端 App\033[0m里执行：\n\n'
    printf '      \033[36mlaunchctl bootstrap %s %s\033[0m\n\n' "$DOMAIN" "$PLIST"
    exit 0
  fi
  err "请检查 $LOG_DIR/collector.error.log"
  exit 1
fi
ok "collector 已注册到 launchd"

say "等待 collector 响应 ..."
HEALTHY=0
for _ in $(seq 1 25); do
  sleep 0.4
  if curl -s -m 1 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
done

printf '\n'
if [ "$HEALTHY" = "1" ]; then
  head1 "安装完成"
  ok "collector 已在 http://127.0.0.1:$PORT 运行"
  say "开机自启：已启用"
  say "崩溃拉起：已启用"
  say "转发中心：$CENTER_URL"
  printf '\n'
  say "hook（report-event.sh）默认打 $PORT，已自动生效。"
  say "日志：tail -f $LOG_DIR/collector.log"
else
  err "collector 已注册，但 ${PORT} 端口在 10 秒内没有响应"
  printf '\n  排查：\n'
  say "  tail -50 $LOG_DIR/collector.error.log"
  say "  launchctl print $DOMAIN/$LABEL | head -40"
  exit 1
fi
