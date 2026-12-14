#!/bin/bash
# Agent Dashboard —— hook 安装脚本
#
# ⚠️ 本脚本会修改【仓库之外】的文件：
#     ~/.claude/settings.json      （新增 hooks 键）
#     ~/.codex/config.toml         （追加官方 lifecycle hooks 配置块）
#     ~/.pi/agent/extensions/agent-dashboard.ts （复制 pi 上报扩展）
#     ~/.workbuddy/settings.json   （新增 hooks；WORKBUDDY_CONFIG_DIR > CODEBUDDY_CONFIG_DIR）
#
# 因此它【不会】被任何自动化流程执行，必须由你手动运行、看清楚再确认。
#
# 安全措施：
#   1. 所有被修改的文件先备份到 ~/.agent-dashboard-backup/<时间戳>/
#   2. --dry-run 可预览全部改动而不落盘
#   3. uninstall-hooks.sh 可一键还原（Codex 精确移除标记块）
#   4. Codex 走官方 stable hooks（非 legacy notify），不碰 Computer Use
#
# 用法:
#   ./install-hooks.sh --dry-run     # 预览（建议先跑这个）
#   ./install-hooks.sh               # 实际安装
#   ./install-hooks.sh --only claude # 只装某一个（claude/codex/pi/workbuddy）

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPTS_DIR="$REPO_DIR/scripts"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$HOME/.agent-dashboard-backup/$STAMP"

DRY_RUN=0
ONLY=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --only)
      case "${2:-}" in
        claude|codex|pi|workbuddy) ONLY="$2"; shift 2 ;;
        *) printf '无效的 --only 目标\n' >&2; exit 1 ;;
      esac ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

say()  { printf '  %s\n' "$*"; }
head1() { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn() { printf '  \033[33m! %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓ %s\033[0m\n' "$*"; }

want() { [ -z "$ONLY" ] || [ "$ONLY" = "$1" ]; }

if [ "$DRY_RUN" = "1" ]; then
  printf '\n\033[36m=== DRY RUN —— 不会写入任何文件 ===\033[0m\n'
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "需要 python3 来安全地改写 JSON"; exit 1
fi

backup() {
  local f="$1"
  [ -f "$f" ] || return 0
  if [ "$DRY_RUN" = "1" ]; then say "备份 $f"; return 0; fi
  mkdir -p "$BACKUP_DIR"
  cp "$f" "$BACKUP_DIR/$(basename "$f")"
  say "已备份 → $BACKUP_DIR/$(basename "$f")"
}

if [ "$DRY_RUN" != "1" ]; then
  chmod +x "$SCRIPTS_DIR/report-event.sh" 2>/dev/null || true
fi

# ───────────────────────── Claude Code ─────────────────────────
if want claude; then
  head1 "[1/4] Claude Code —— ~/.claude/settings.json"
  SETTINGS="$HOME/.claude/settings.json"

  if [ ! -f "$SETTINGS" ]; then
    warn "文件不存在，跳过（请先运行一次 Claude Code）"
  else
    backup "$SETTINGS"
    REPORTER="$SCRIPTS_DIR/report-event.sh"

    # 用 python 改写：保留文件里已有的所有配置，只新增/覆盖 hooks 键。
    # 注意 Claude 的 hooks 必须是三层嵌套结构，两层会被拒绝。
    DRY_RUN=$DRY_RUN SETTINGS="$SETTINGS" REPORTER="$REPORTER" python3 <<'PY'
import json, os, sys

path = os.environ['SETTINGS']
reporter = os.environ['REPORTER']
dry = os.environ['DRY_RUN'] == '1'

with open(path) as f:
    cfg = json.load(f)

# 需要挂钩的事件。BUSY 侧 + WAITING 侧 + ERROR 侧。
#
# PermissionRequest / Elicitation 是「等用户」的精确信号，缺一不可：
#   - PermissionRequest：权限弹窗出现（官方文档 "Run before permission prompt"）。
#     不订阅它，权限弹窗期间屏幕只能靠超时猜，会长时间显示绿灯。
#   - Elicitation：MCP server 反向请求用户输入。
# Notification 也保留——它的 permission_prompt / elicitation_dialog
# 子类型同样表示阻塞，由适配器按 notification_type 分流。
events = [
    'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SubagentStart',
    'Stop', 'Notification', 'SessionStart', 'SessionEnd',
    'PostToolUseFailure', 'StopFailure', 'PermissionDenied',
    'PermissionRequest', 'Elicitation',
]

hooks = cfg.setdefault('hooks', {})
added, kept = [], []

for ev in events:
    entry = {
        'matcher': '',
        'hooks': [{
            'type': 'command',
            'command': f'{reporter} claude',
            'timeout': 5,
        }],
    }
    existing = hooks.get(ev)
    if isinstance(existing, list):
        # 已有其他 hook —— 保留它们，只追加我们的（幂等：重复安装不叠加）
        already = any(
            isinstance(g, dict) and any(
                isinstance(h, dict) and 'report-event.sh claude' in str(h.get('command', ''))
                for h in g.get('hooks', [])
            )
            for g in existing
        )
        if already:
            kept.append(ev)
            continue
        existing.append(entry)
        added.append(ev)
    else:
        hooks[ev] = [entry]
        added.append(ev)

if dry:
    print('  将挂载事件: ' + ', '.join(added) if added else '  无需改动')
    if kept:
        print('  已存在，跳过: ' + ', '.join(kept))
    print('  --- 预览 hooks 键 ---')
    print(json.dumps({'hooks': cfg['hooks']}, indent=2)[:900])
else:
    with open(path, 'w') as f:
        json.dump(cfg, f, indent=2)
        f.write('\n')
    print(f'  已挂载 {len(added)} 个事件' + (f'，{len(kept)} 个已存在' if kept else ''))
PY
    [ "$DRY_RUN" = "1" ] || ok "Claude Code 配置完成"
  fi
fi

# ───────────────────────── Codex ─────────────────────────
if want codex; then
  head1 "[2/4] Codex —— ~/.codex/config.toml（官方 lifecycle hooks）"
  CONFIG="$HOME/.codex/config.toml"
  MARKER_BEGIN="# >>> agent-dashboard hooks (managed by scripts/install-hooks.sh) >>>"
  MARKER_END="# <<< agent-dashboard hooks <<<"

  if [ ! -f "$CONFIG" ]; then
    warn "文件不存在，跳过"
  elif grep -Fq "$MARKER_BEGIN" "$CONFIG"; then
    ok "Codex hooks 已存在，跳过"
  else
    # Codex 0.146+ 的 hooks 是 stable 一等能力（非 legacy notify），配置必须写进
    # config.toml，随后由用户在 Codex 的「设置 > 钩子」或 /hooks 审核并信任。
    # 不碰 notify：它目前由 Codex Computer Use 使用，保持原样即可。
    REPORTER="$SCRIPTS_DIR/report-event.sh"
    EVENTS="UserPromptSubmit PreToolUse PostToolUse Stop SessionStart SessionEnd SubagentStart SubagentStop PermissionRequest"

    if [ "$DRY_RUN" = "1" ]; then
      say "将向 $CONFIG 追加官方 hooks 配置块"
      say "事件: $EVENTS"
      say "不会修改 notify（Computer Use 保持原样）"
      say "安装后须在 Codex「设置 > 钩子」或 /hooks 中审核并信任新 hook"
    else
      backup "$CONFIG"
      cat >> "$CONFIG" <<EOF

$MARKER_BEGIN
# Codex hooks 为同步关键路径；report-event.sh 强制 1s 超时且永远 exit 0，
# 因此仪表盘不可用时不会阻塞或中断 Codex。
[[hooks.UserPromptSubmit]]
  [[hooks.UserPromptSubmit.hooks]]
  type = "command"
  command = "$REPORTER codex"

[[hooks.PreToolUse]]
matcher = ""
  [[hooks.PreToolUse.hooks]]
  type = "command"
  command = "$REPORTER codex"

[[hooks.PostToolUse]]
matcher = ""
  [[hooks.PostToolUse.hooks]]
  type = "command"
  command = "$REPORTER codex"

[[hooks.Stop]]
  [[hooks.Stop.hooks]]
  type = "command"
  command = "$REPORTER codex"

[[hooks.SessionStart]]
  [[hooks.SessionStart.hooks]]
  type = "command"
  command = "$REPORTER codex"

[[hooks.SessionEnd]]
  [[hooks.SessionEnd.hooks]]
  type = "command"
  command = "$REPORTER codex"

[[hooks.SubagentStart]]
  [[hooks.SubagentStart.hooks]]
  type = "command"
  command = "$REPORTER codex"

[[hooks.SubagentStop]]
  [[hooks.SubagentStop.hooks]]
  type = "command"
  command = "$REPORTER codex"

[[hooks.PermissionRequest]]
  [[hooks.PermissionRequest.hooks]]
  type = "command"
  command = "$REPORTER codex"
$MARKER_END
EOF
      ok "Codex hooks 配置已追加（notify / Computer Use 未改动）"
      warn "下一步：重启 Codex，在「设置 > 钩子」或 /hooks 审核并信任新 hooks"
    fi
  fi
fi

# ───────────────────────── pi ─────────────────────────
if want pi; then
  head1 "[3/4] pi —— ~/.pi/agent/extensions/agent-dashboard.ts"
  SRC="$REPO_DIR/collector/assets/pi-extension.ts"
  DEST_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions"
  DEST="$DEST_DIR/agent-dashboard.ts"

  if [ ! -f "$SRC" ]; then
    warn "源文件不存在：$SRC"
  elif [ -f "$DEST" ] && cmp -s "$SRC" "$DEST"; then
    ok "扩展已安装且内容一致，跳过"
  else
    if [ "$DRY_RUN" = "1" ]; then
      say "将复制 $SRC"
      say "    → $DEST"
      [ -f "$DEST" ] && warn "目标已存在但内容不同，将覆盖（旧文件不备份，扩展是本仓库管理的副本）"
    else
      mkdir -p "$DEST_DIR"
      cp "$SRC" "$DEST"
      ok "扩展已安装 → $DEST"
      say "pi 会自动发现 ~/.pi/agent/extensions/*.ts，无需注册"
      say "已运行的 pi 会话可用 /reload 热加载，新会话直接生效"
    fi
  fi
fi

# ───────────────────────── WorkBuddy ─────────────────────────
if want workbuddy; then
  SETTINGS="${WORKBUDDY_CONFIG_DIR:-${CODEBUDDY_CONFIG_DIR:-$HOME/.workbuddy}}/settings.json"
  head1 "[4/4] WorkBuddy —— $SETTINGS"
  if [ ! -f "$SETTINGS" ]; then
    warn "文件不存在，跳过（请先运行一次 WorkBuddy）"
  else
    DRY_RUN=$DRY_RUN SETTINGS="$SETTINGS" REPORTER="$SCRIPTS_DIR/report-event.sh" BACKUP_DIR="$BACKUP_DIR" python3 <<'PY'
import json, os, shlex, shutil

path = os.environ['SETTINGS']
with open(path) as f:
    cfg = json.load(f)
events = [
    'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
    'PostToolUseFailure', 'PermissionRequest', 'Notification', 'FinalStop', 'SessionEnd',
]
# 不猜测/覆盖不认识的格式，整份文件验证成功后才写入。
if not isinstance(cfg, dict) or ('hooks' in cfg and not isinstance(cfg['hooks'], dict)):
    raise SystemExit('  settings.json / hooks 不是 JSON 对象，未改动')
hooks = cfg.setdefault('hooks', {})
if any(ev in hooks and not isinstance(hooks[ev], list) for ev in events):
    raise SystemExit('  hooks 事件不是数组，未改动')

def ours(h):
    if not isinstance(h, dict) or h.get('type') != 'command' or not isinstance(h.get('command'), str):
        return False
    try:
        parts = shlex.split(h['command'])
    except ValueError:
        return False
    return (len(parts) == 2 and parts[1] == 'workbuddy'
            and os.path.basename(parts[0]) == 'report-event.sh'
            and h['command'] == shlex.quote(parts[0]) + ' workbuddy')

added = 0
for ev in events:
    groups = hooks.setdefault(ev, [])
    if any(isinstance(g, dict) and isinstance(g.get('hooks'), list)
           and any(ours(h) for h in g['hooks']) for g in groups):
        continue
    groups.append({'matcher': '', 'hooks': [{
        'type': 'command',
        'command': shlex.quote(os.environ['REPORTER']) + ' workbuddy',
        'timeout': 5,
    }]})
    added += 1

if os.environ['DRY_RUN'] == '1':
    print(f'  将挂载 {added} 个事件（FinalStop，不注册 Stop/SubagentStop）')
elif added:
    # 独立命名，绝不覆盖同轮 Claude 的 settings.json 备份。
    backup_dir = os.path.join(os.environ['BACKUP_DIR'], 'workbuddy')
    os.makedirs(backup_dir, exist_ok=True)
    dest = os.path.join(backup_dir, 'settings.json')
    # 同一秒内再次修改时保留每一份备份；restore 取最后一份。
    n = 0
    while os.path.exists(dest):
        n += 1
        dest = os.path.join(backup_dir, f'settings.{n}.json')
    shutil.copy2(path, dest)
    with open(path, 'w') as f:
        json.dump(cfg, f, indent=2)
        f.write('\n')
    print(f'  已备份 → {dest}')
    print(f'  已挂载 {added} 个事件')
else:
    print('  全部事件已挂载，无需改动')
PY
  fi
fi

# ───────────────────────── 收尾 ─────────────────────────
if [ "$DRY_RUN" = "1" ]; then
  printf '\n\033[36m=== DRY RUN 结束，未写入任何文件 ===\033[0m\n'
  printf '确认无误后去掉 --dry-run 重新运行。\n\n'
else
  head1 "安装完成"
  say "备份目录: $BACKUP_DIR"
  say "回滚:     $SCRIPTS_DIR/uninstall-hooks.sh"
  printf '\n'
  say "下一步："
  say "  1. 启动服务端:  cd server && PROBE=1 pnpm dev"
  say "  2. 重启 Claude Code / Codex / WorkBuddy 使 hook 生效"
  say "  3. Codex 还要在「设置 > 钩子」或 /hooks 审核并信任新 hooks（只一次）"
  say "  4. 查看状态:    curl localhost:8787/api/snapshot"
  printf '\n'
fi
