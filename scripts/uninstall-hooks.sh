#!/bin/bash
# Agent Dashboard —— hook 卸载 / 回滚
#
# 两种模式：
#   1. 从备份还原（推荐）—— 完全恢复安装前状态
#   2. 精确移除       —— 只删我们加的部分，保留你后来的其他改动
#
# 用法:
#   ./uninstall-hooks.sh              # 精确移除
#   ./uninstall-hooks.sh --restore    # 从最近一次备份还原
#   ./uninstall-hooks.sh --list       # 列出所有备份
#   ./uninstall-hooks.sh --only workbuddy # 只移除 WorkBuddy（可与 --restore 合用）

set -euo pipefail

BACKUP_ROOT="$HOME/.agent-dashboard-backup"
WORKBUDDY_SETTINGS="${WORKBUDDY_CONFIG_DIR:-${CODEBUDDY_CONFIG_DIR:-$HOME/.workbuddy}}/settings.json"
MODE=""
ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --list|--restore) MODE="$1"; shift ;;
    --only)
      case "${2:-}" in
        claude|codex|pi|workbuddy) ONLY="$2"; shift 2 ;;
        *) printf '无效的 --only 目标\n' >&2; exit 1 ;;
      esac ;;
    *) printf '未知参数: %s\n' "$1" >&2; exit 1 ;;
  esac
done
want() { [ -z "$ONLY" ] || [ "$ONLY" = "$1" ]; }

say()  { printf '  %s\n' "$*"; }
head1() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓ %s\033[0m\n' "$*"; }
warn() { printf '  \033[33m! %s\033[0m\n' "$*"; }

if [ "$MODE" = "--list" ]; then
  head1 "可用备份"
  if [ -d "$BACKUP_ROOT" ]; then
    ls -1 "$BACKUP_ROOT" 2>/dev/null | sort -r | while read -r d; do
      say "$d  ($(ls -1 "$BACKUP_ROOT/$d" 2>/dev/null | tr '\n' ' '))"
    done
  else
    say "（无）"
  fi
  exit 0
fi

# ── 模式 1：从备份还原 ──
if [ "$MODE" = "--restore" ]; then
  LATEST=$(ls -1 "$BACKUP_ROOT" 2>/dev/null | sort -r | head -1 || true)
  if [ -z "$LATEST" ]; then
    warn "找不到备份，请改用精确移除（不带参数运行）"
    exit 1
  fi

  head1 "从备份还原: $LATEST"
  SRC="$BACKUP_ROOT/$LATEST"

  if want claude; then
    [ -f "$SRC/settings.json" ] && cp "$SRC/settings.json" "$HOME/.claude/settings.json" && ok "已还原 ~/.claude/settings.json"
  fi
  if want codex; then
    [ -f "$SRC/config.toml" ] && cp "$SRC/config.toml" "$HOME/.codex/config.toml" && ok "已还原 ~/.codex/config.toml"
  fi
  if want workbuddy && [ -f "$SRC/workbuddy/settings.json" ]; then
    SRC="$SRC/workbuddy" SETTINGS="$WORKBUDDY_SETTINGS" python3 <<'PY'
import os, re, shutil
src = os.environ['SRC']
names = [n for n in os.listdir(src) if re.fullmatch(r'settings(?:\.\d+)?\.json', n)]
name = max(names, key=lambda n: int(n.split('.')[1]) if n != 'settings.json' else 0)
shutil.copy2(os.path.join(src, name), os.environ['SETTINGS'])
print('  已还原 WorkBuddy settings.json（当前配置目录）')
PY
  fi

  printf '\n'
  say "重启 Claude Code / Codex / WorkBuddy 使改动生效。"
  exit 0
fi

# ── 模式 2：精确移除 ──
if want claude; then
head1 "[1/4] 移除 Claude Code hooks"
SETTINGS="$HOME/.claude/settings.json"
if [ -f "$SETTINGS" ]; then
  SETTINGS="$SETTINGS" python3 <<'PY'
import json, os
path = os.environ['SETTINGS']
try:
    cfg = json.load(open(path))
except Exception:
    print('  解析失败，跳过'); raise SystemExit(0)

hooks = cfg.get('hooks')
if not isinstance(hooks, dict):
    print('  未发现 hooks 键'); raise SystemExit(0)

def ours(group):
    return any(
        'report-event.sh claude' in str(h.get('command', ''))
        for h in group.get('hooks', []) if isinstance(h, dict)
    )

removed = 0
for ev in list(hooks):
    groups = hooks[ev]
    if not isinstance(groups, list):
        continue
    kept = [g for g in groups if not (isinstance(g, dict) and ours(g))]
    if len(kept) != len(groups):
        removed += 1
    if kept:
        hooks[ev] = kept          # 保留用户自己的其他 hook
    else:
        del hooks[ev]

if not hooks:
    del cfg['hooks']

json.dump(cfg, open(path, 'w'), indent=2)
open(path, 'a').write('\n')
print(f'  已从 {removed} 个事件中移除')
PY
  ok "完成"
else
  warn "文件不存在，跳过"
fi

fi

if want codex; then
head1 "[2/4] 移除 Codex hooks"
CONFIG="$HOME/.codex/config.toml"

if [ -f "$CONFIG" ]; then
  # 只删标记块内的内容，你自己写的任何配置（包括 notify）都不动。
  CONFIG="$CONFIG" python3 <<'PY'
import os

path = os.environ['CONFIG']
BEGIN = '# >>> agent-dashboard hooks (managed by scripts/install-hooks.sh) >>>'
END = '# <<< agent-dashboard hooks <<<'

lines = open(path).read().splitlines(keepends=True)
out, inside, removed = [], False, 0

for line in lines:
    s = line.strip()
    if s == BEGIN:
        inside = True
        removed += 1
        # 一并吃掉标记块前的那个空行，避免反复装卸遗留空行堆积
        if out and out[-1].strip() == '':
            out.pop()
        continue
    if s == END:
        inside = False
        continue
    if not inside:
        out.append(line)

if removed:
    open(path, 'w').write(''.join(out))
    print('  已移除 agent-dashboard hooks 配置块')
else:
    print('  未发现 agent-dashboard hooks 块，未改动')
PY
  ok "完成"
else
  warn "文件不存在，跳过"
fi

# 旧版遗留：notify 转发器（早期方案，现已改用官方 hooks）
SHIM="$HOME/.codex/agent-dashboard-notify.sh"
if [ -f "$CONFIG" ] && grep -q 'agent-dashboard-notify' "$CONFIG" 2>/dev/null; then
  ORIG=""
  if [ -f "$SHIM" ]; then
    ORIG=$(grep -E '^ORIGINAL_NOTIFY=' "$SHIM" | head -1 | sed -E 's/^ORIGINAL_NOTIFY="(.*)"$/\1/' || true)
  fi
  CONFIG="$CONFIG" ORIG="$ORIG" python3 <<'PY'
import os, re
path, orig = os.environ['CONFIG'], os.environ['ORIG']
text = open(path).read()
if orig and orig != '__ORIGINAL_NOTIFY__':
    new = f'notify = ["{orig}", "turn-ended"]'
    text = re.sub(r'^\s*notify\s*=.*$', new, text, count=1, flags=re.M)
    print(f'  已还原原 notify: {orig}')
else:
    text = re.sub(r'^\s*notify\s*=.*\n?', '', text, count=1, flags=re.M)
    print('  已移除 notify 行')
open(path, 'w').write(text)
PY
  ok "已清理旧版 notify 转发"
fi

# 旧版遗留：删除转发器脚本本身（单文件删除，非递归）
if [ -f "$SHIM" ]; then
  rm -f "$SHIM"
  ok "已删除旧版转发器 $SHIM"
fi

fi

# pi 扩展：单文件删除（我们安装的副本，删了即卸载，无其他状态残留）
if want pi; then
head1 "[3/4] 移除 pi 上报扩展"
PI_EXT="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/agent-dashboard.ts"
if [ -f "$PI_EXT" ]; then
  rm -f "$PI_EXT"
  ok "已删除 $PI_EXT"
else
  say "未安装，跳过"
fi

fi

if want workbuddy; then
  head1 "[4/4] 移除 WorkBuddy hooks"
  if [ -f "$WORKBUDDY_SETTINGS" ]; then
    SETTINGS="$WORKBUDDY_SETTINGS" python3 <<'PY'
import json, os, shlex
path = os.environ['SETTINGS']
try:
    with open(path) as f:
        cfg = json.load(f)
except (ValueError, OSError):
    print('  解析失败，未改动'); raise SystemExit(0)
if not isinstance(cfg, dict) or not isinstance(cfg.get('hooks'), dict):
    print('  未发现有效 hooks 键，未改动'); raise SystemExit(0)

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

hooks, removed = cfg['hooks'], 0
for ev, groups in list(hooks.items()):
    if not isinstance(groups, list):
        continue
    kept_groups, changed = [], False
    for g in groups:
        if not isinstance(g, dict) or not isinstance(g.get('hooks'), list):
            kept_groups.append(g)
            continue
        kept = [h for h in g['hooks'] if not ours(h)]
        if len(kept) == len(g['hooks']):
            kept_groups.append(g)
            continue
        removed += len(g['hooks']) - len(kept)
        changed = True
        if kept:
            kept_groups.append({**g, 'hooks': kept})
    if changed:
        if kept_groups:
            hooks[ev] = kept_groups
        else:
            del hooks[ev]
if removed:
    if not hooks:
        del cfg['hooks']
    with open(path, 'w') as f:
        json.dump(cfg, f, indent=2)
        f.write('\n')
print(f'  已移除 {removed} 条 WorkBuddy 命令（同组其他 hook 保留）')
PY
  else
    say "文件不存在，跳过"
  fi
fi

printf '\n'
say "卸载完成。重启 Claude Code / Codex / pi / WorkBuddy 使改动生效。"
say "如需完全还原原始文件: $0 --restore"
printf '\n'
