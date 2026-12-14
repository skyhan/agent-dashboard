#!/bin/bash
# Agent Dashboard —— 后台常驻服务安装脚本（Linux systemd）
#
# 作用：把 server 注册成开机自启、崩溃自动拉起的后台服务（云端部署用）。
#       对应 macOS 上的 install-service.sh（launchd），二者逻辑平行。
#
# 目标系统：Alibaba Cloud Linux 4（glibc 2.34+，Node 20 原生可跑）。
#           CentOS 7 的 glibc 2.17 跑不了 Node 20，必须先换系统或用容器。
#
# ⚠️ 本脚本会修改【仓库之外】的文件：
#     /etc/systemd/system/agent-dashboard.service   （unit 文件）
#     /etc/agent-dashboard.env                        （环境变量，含 token，0600）
#     /var/log/agent-dashboard/                       （日志目录）
#
# 用法（在 ECS 上、以可写 /etc 的用户执行，通常 sudo）:
#   sudo ./install-systemd.sh --dry-run     # 预览
#   sudo ./install-systemd.sh               # 安装并立即启动
#   sudo ./install-systemd.sh --uninstall   # 卸载
#   sudo ./install-systemd.sh --port 18787  # 自定义端口（默认 8787）
#   sudo ./install-systemd.sh --token auto  # 自动生成强随机令牌（推荐）
#   sudo ./install-systemd.sh --token 字符串
#
# ─────────────────────────────────────────────────────────────────────────
# ★ 为什么走 systemd 而不是 pm2/docker
#
# 阿里云 Linux 4 的 glibc 够新、systemd 是原生服务管理器，开机自启、
# 崩溃拉起、日志归集（journalctl）全是它内置能力。pm2 等于重造这些轮子
# 还多一个 Node 依赖层；docker 在这台机器上纯属多余（见方案文档阶段 1）。
#
# ★ 为什么 token 放 /etc/agent-dashboard.env 而不是写死在 unit 里
#
# systemd 的 EnvironmentFile 指令把敏感配置与 unit 声明分离：unit 可以
# 入库/被 review，token 所在的 env 文件设 0600 权限、不入库。
# 这也比 launchd 把 token 塞进 plist 更干净。
# ─────────────────────────────────────────────────────────────────────────

set -euo pipefail

# 逐级解析软链后回推仓库根（理由同 install-service.sh）
SELF="${BASH_SOURCE[0]}"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *)  SELF="$(cd "$(dirname "$SELF")" && pwd)/$LINK" ;;
  esac
done

REPO_DIR="$(cd "$(dirname "$SELF")/.." && pwd)"
SERVER_DIR="$REPO_DIR/server"
UNIT_NAME="agent-dashboard"
UNIT_FILE="/etc/systemd/system/${UNIT_NAME}.service"
ENV_FILE="/etc/agent-dashboard.env"
LOG_DIR="/var/log/agent-dashboard"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="/etc/agent-dashboard-backup/$STAMP"

DRY_RUN=0
UNINSTALL=0
PORT="8787"
HOST_BIND="0.0.0.0"
AUTH_TOKEN=""
# 云端默认关闭 control（串口/烧录/重启/sysinfo）：VPS 无板子、launchctl 专属逻辑、
# 反代后 denyRemote 失效——三重理由见 config.ts controlEnabled 注释。
CONTROL_ENABLED="0"
# 云端默认关闭 mDNS：固件走 USB 串口桥（迁入 collector），不靠 mDNS 发现中心。
MDNS_ENABLED="0"
KEEP_TOKEN=1   # 默认沿用旧 env 文件里的 token

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)   DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --port)      PORT="${2:-8787}"; shift 2 ;;
    --host)      HOST_BIND="${2:-0.0.0.0}"; shift 2 ;;
    --token)     AUTH_TOKEN="${2:-}"; KEEP_TOKEN=0; shift 2 ;;
    --no-token)  AUTH_TOKEN="";       KEEP_TOKEN=0; shift ;;
    --control)   CONTROL_ENABLED="1"; shift ;;   # 罕见：云端要远程烧录时才开
    -h|--help)   sed -n '2,33p' "$0"; exit 0 ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

# 输出工具（定义在令牌处理前，见 install-service.sh 同名说明）
say()   { printf '  %s\n' "$*"; }
head1() { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn()  { printf '  \033[33m! %s\033[0m\n' "$*"; }
ok()    { printf '  \033[32m✓ %s\033[0m\n' "$*"; }
err()   { printf '  \033[31m✗ %s\033[0m\n' "$*"; }

# ── 令牌处理 ──────────────────────────────────────────────────────
# 同 install-service.sh 的 auto 逻辑，但用 Linux 的 openssl（更可靠）
if [ "$AUTH_TOKEN" = "auto" ]; then
  AUTH_TOKEN="$(openssl rand -hex 24 2>/dev/null || head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-48)"
  if [ ${#AUTH_TOKEN} -lt 32 ]; then
    err "令牌生成失败（只得到 ${#AUTH_TOKEN} 位）"
    exit 1
  fi
fi

# 沿用旧 env 文件里的 token（幂等：改代码重跑不应清掉 token）
if [ "$KEEP_TOKEN" = "1" ] && [ -f "$ENV_FILE" ]; then
  AUTH_TOKEN="$(grep -E '^AUTH_TOKEN=' "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"' || true)"
fi

# ───────────────────────── 卸载 ─────────────────────────
if [ "$UNINSTALL" = "1" ]; then
  head1 "卸载 Agent Dashboard 服务"
  systemctl stop "$UNIT_NAME" 2>/dev/null || true
  systemctl disable "$UNIT_NAME" 2>/dev/null || true
  if [ -f "$UNIT_FILE" ]; then
    mkdir -p "$BACKUP_DIR"
    cp "$UNIT_FILE" "$BACKUP_DIR/"
    rm -f "$UNIT_FILE"
    ok "unit 已删除（备份在 $BACKUP_DIR/）"
  else
    say "unit 不存在"
  fi
  [ -f "$ENV_FILE" ] && { cp "$ENV_FILE" "$BACKUP_DIR/env.bak" 2>/dev/null || true; rm -f "$ENV_FILE"; ok "env 文件已删除"; }
  systemctl daemon-reload
  printf '\n'
  say "日志目录 $LOG_DIR 保留未动，如需清理请手动删除。"
  exit 0
fi

# ───────────────────────── 前置检查 ─────────────────────────
head1 "[1/4] 环境检查"

# 检查是否 root（写 /etc 需要）
if [ "$(id -u)" -ne 0 ]; then
  err "需要 root 权限写 $UNIT_FILE 和 $ENV_FILE，请用 sudo 运行"
  exit 1
fi

# systemd 在不在
if ! command -v systemctl >/dev/null 2>&1; then
  err "找不到 systemctl，这台机器不是 systemd 系统？阿里云 Linux 4 应自带。"
  exit 1
fi

# node 版本（阿里云 Linux 4 上 dnf install nodejs 或 NodeSource 装的）
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  err "找不到 node。阿里云 Linux 4: dnf install -y nodejs（或用 NodeSource 装 node 20+）"
  exit 1
fi
NODE_BIN="$(readlink -f "$NODE_BIN")"
NODE_MAJOR="$("$NODE_BIN" -e 'process.stdout.write(String(process.versions.node.split(".")[0]))')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  err "node 版本 $("$NODE_BIN" -v) 低于要求的 20。请升级：dnf install -y nodejs 或 NodeSource"
  exit 1
fi
say "node: $NODE_BIN ($("$NODE_BIN" -v))"

# glibc（确认不是 CentOS 7 那种老系统）
# ⚠️ 不要写成 `ldd --version | head -1`：head 读完首行就退出，ldd 继续写后续版权行时
# 吃 SIGPIPE（退出码 141），pipefail + set -e 会让脚本在这里无声退出（取决于时序，偶发）。
# awk 读完全部输入再输出，不会提前关管道。
GLIBC_VER="$(ldd --version 2>&1 | awk 'NR == 1 && match($0, /[0-9]+\.[0-9]+/) { print substr($0, RSTART, RLENGTH) }')"
say "glibc: $GLIBC_VER（需 ≥ 2.28）"

# 依赖
if [ ! -d "$SERVER_DIR/node_modules" ]; then
  err "server/node_modules 不存在，请先在 server/ 下运行 pnpm install"
  exit 1
fi
say "依赖已安装"

# 端口占用
EXISTING_PID="$(ss -ltnp 2>/dev/null | grep ":$PORT " | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2 || true)"
if [ -n "$EXISTING_PID" ]; then
  warn "端口 $PORT 已被 PID $EXISTING_PID 占用"
  say "  若是手动起的 dev server，安装后请关掉，避免抢端口。"
fi

# ───────────────────────── 构建 ─────────────────────────
head1 "[2/4] 构建"

BUILD_DIR="$SERVER_DIR/dist"
if [ "$DRY_RUN" = "1" ]; then
  say "将执行: cd server && ./node_modules/.bin/tsc --outDir dist --noEmit false"
  say "产物: $BUILD_DIR/server/src/index.js"
else
  say "编译 TypeScript → dist/ ..."
  # 用项目本地 tsc（node_modules/.bin/tsc），不依赖全局 pnpm 在 sudo 的 PATH 里——
  # sudo 默认 secure_path 可能不含 /usr/local/bin，pnpm exec 会报 command not found。
  ( cd "$SERVER_DIR" && ./node_modules/.bin/tsc --outDir dist --noEmit false ) 2>&1 | sed 's/^/    /' || {
    err "构建失败。先修复编译错误再安装服务。"
    exit 1
  }
  if [ ! -f "$BUILD_DIR/server/src/index.js" ]; then
    err "构建完成但找不到 $BUILD_DIR/server/src/index.js"
    exit 1
  fi
  ok "构建完成"
fi

# ───────────────────────── 生成 unit + env ─────────────────────────
head1 "[3/4] 生成 systemd 配置"

mkdir -p "$LOG_DIR" 2>/dev/null || true

# 环境变量文件（敏感，0600）
# EnvironmentFile 用 KEY=VALUE 格式，不要引号包值（systemd 会把引号当字面量）
ENV_BODY="PORT=$PORT
HOST=$HOST_BIND
NODE_ENV=production
AUTH_TOKEN=$AUTH_TOKEN
MDNS_ENABLED=$MDNS_ENABLED
CONTROL_ENABLED=$CONTROL_ENABLED
"

# systemd unit
# ★ ExecStart 用 node 绝对路径跑编译产物，不依赖 pnpm/tsx（systemd 的 PATH 极简）
# ★ WorkingDirectory=server/ 让 staticRoot 的 cwd 回退命中 public/（见 index.ts:150）
# ★ EnvironmentFile 把 token 等敏感配置与 unit 分离，env 文件 0600 不入库
# ★ journal 不是写文件：systemd 默认捕获 stdout/stderr 进 journald，
#    journalctl -u agent-dashboard 即可看日志，比 launchd 的文件日志更顺手。
read -r -d '' UNIT_BODY <<EOF || true
[Unit]
Description=Agent Dashboard server (status aggregation)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$SERVER_DIR
ExecStart=$NODE_BIN $BUILD_DIR/server/src/index.js
EnvironmentFile=$ENV_FILE

# 崩溃自动拉起（对应 launchd KeepAlive）。RestartSec=10 防止疯狂重启刷屏。
Restart=always
RestartSec=10

# 优雅停止：先 SIGTERM，10s 不退再 SIGKILL（给 mDNS goodbye 包 + app.close 时间）
KillSignal=SIGTERM
TimeoutStopSec=10

# 日志归 journald（不写文件），用 journalctl -u agent-dashboard 查看
StandardOutput=journal
StandardError=journal

# 低优先级：后台仪表盘不该和真正的工作抢资源
Nice=5

[Install]
WantedBy=multi-user.target
EOF

if [ "$DRY_RUN" = "1" ]; then
  say "将写入 $UNIT_FILE ："
  printf '\n\033[90m%s\033[0m\n\n' "$UNIT_BODY"
  say "将写入 $ENV_FILE （权限 0600）："
  printf '\n\033[90m%s\033[0m\n\n' "$ENV_BODY"
  printf '\033[36m=== DRY RUN 结束，未写入任何文件 ===\033[0m\n'
  exit 0
fi

# 备份旧文件
[ -f "$UNIT_FILE" ] && { mkdir -p "$BACKUP_DIR"; cp "$UNIT_FILE" "$BACKUP_DIR/"; }
[ -f "$ENV_FILE" ] && { mkdir -p "$BACKUP_DIR"; cp "$ENV_FILE" "$BACKUP_DIR/env.bak" 2>/dev/null || true; }

# 写 env（先临时文件再 mv，保证原子；权限 0600）
TMP_ENV="$(mktemp)"
printf '%s\n' "$ENV_BODY" > "$TMP_ENV"
install -m 0600 "$TMP_ENV" "$ENV_FILE"
rm -f "$TMP_ENV"
ok "env 文件已写入 $ENV_FILE（0600）"

# 写 unit
printf '%s\n' "$UNIT_BODY" > "$UNIT_FILE"
ok "unit 已写入 $UNIT_FILE"

systemctl daemon-reload
ok "systemd 已重载"

# ───────────────────────── 启动服务 ─────────────────────────
head1 "[4/4] 启动服务"

systemctl enable "$UNIT_NAME"
systemctl restart "$UNIT_NAME"

say "等待服务响应 ..."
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
  ok "服务已在 http://0.0.0.0:$PORT 运行"
  say "开机自启：已启用"
  say "崩溃拉起：已启用（Restart=always）"
  [ "$CONTROL_ENABLED" = "1" ] && warn "control 端点已启用（/api/control/* 暴露）" || say "control 端点：已关闭（安全默认）"
  say "mDNS：已关闭（云端无意义，固件走 USB 串口桥）"
  printf '\n'

  if [ -n "$AUTH_TOKEN" ]; then
    head1 "访问令牌（鉴权已启用）"
    printf '      \033[36m%s\033[0m\n' "$AUTH_TOKEN"
    printf '\n'
    say "填进 collector 配置（centerUrl + token），指向云端："
    say "  centerUrl = http://<ECS公网IP>:$PORT"
    say "  token     = $AUTH_TOKEN"
    printf '\n'
    say "浏览器看模拟器：http://<ECS公网IP>:$PORT/?token=$AUTH_TOKEN"
  else
    warn "未启用鉴权：公网任何人都能读到你的会话标题（prompt 原文）"
    say "  开启：sudo ./install-systemd.sh --token auto"
  fi
  printf '\n'
  say "常用命令："
  say "  sudo systemctl status $UNIT_NAME"
  say "  sudo systemctl restart $UNIT_NAME"
  say "  sudo journalctl -u $UNIT_NAME -f"
  printf '\n'
  say "改了服务端代码后，重新构建并重启："
  say "  cd $SERVER_DIR && pnpm build && sudo systemctl restart $UNIT_NAME"
  printf '\n'
  say "⚠️ 阿里云安全组记得放行端口 $PORT（入方向 TCP）"
else
  err "服务已启动，但 $PORT 端口在 10 秒内没有响应"
  printf '\n'
  say "排查："
  say "  sudo journalctl -u $UNIT_NAME -n 50 --no-pager"
  say "  sudo systemctl status $UNIT_NAME"
  exit 1
fi
