#!/bin/bash
# 通用上报脚本，被 Claude Code / Codex 的 hook 调用。
#
# 用法: report-event.sh <agent>
# hook payload 从 stdin 读入，原样转发给【本机 collector】。
#
# ══ 改造后：hook 打本地 collector，不再直打中心 ══
#
# collector 监听 127.0.0.1:8788，收 raw hook payload 后用 shared parser
# 翻译成 AgentEvent，异步转发中心 /events。localhost 往返几乎零延迟、
# 零失败，agent 关键路径只依赖本机进程、不依赖云——云断了进 collector
# 的本地队列，恢复后回放，agent 永不卡、事件几乎不丢。
#
# 本地这一跳【免鉴权】：collector 只绑 127.0.0.1，本机外没人能连。
# 鉴权统一移到 collector→中心那一跳（在 collector config / plist 里带 token）。
# 所以这里【不再从 launchd plist 读 token】——那段逻辑已删。
#
# ══ 设计约束：这个脚本跑在 agent 的关键路径上 ══
# Claude / Codex 的 hook 是【同步阻塞】的——这个脚本慢一秒，你的 agent 就卡一秒。
# 因此：
#   1. curl 强制 1 秒超时（-m 1）
#   2. 所有输出丢弃
#   3. 结尾 `|| true` + `exit 0`，保证任何失败都不影响 agent
#   4. collector 没启动时静默跳过，不报错、不重试
#
# 绝不能因为仪表盘的事而拖慢或中断真正的工作。

AGENT="${1:-unknown}"
# collector 本地端口。默认 8788；AGENT_DASHBOARD_PORT 仍可覆盖
# （兼容手动把 collector 起在别的端口的情况）。
PORT="${AGENT_DASHBOARD_PORT:-8788}"

# WorkBuddy 必须在任何 raw 读取/调试日志之前分流；不回退到原样转发。
# 仅使用已有 python3 的标准库。缺 Python / 超大或无效输入 / 本机离线都丢弃。
# 完整输入只在内存中短暂解析；不读取 transcript，不落盘，不继承 curlrc/代理。
if [ "$AGENT" = "workbuddy" ]; then
  command -v python3 >/dev/null 2>&1 || exit 0
  python3 -c '
import json, re, signal, subprocess, sys

try:
    # 包括 stdin 在内的总预算；curl 另有 1 秒网络预算，hook timeout 为 5 秒。
    signal.signal(signal.SIGALRM, lambda *_: sys.exit(0))
    signal.alarm(3)
    port = sys.argv[1]
    if not re.fullmatch(r"[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
        sys.exit(0)
    raw = sys.stdin.buffer.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024:
        sys.exit(0)
    payload = json.loads(raw)
    del raw
    if not isinstance(payload, dict):
        sys.exit(0)
    fields = (
        "hook_event_name", "session_id", "cwd", "transcript_path", "tool_name",
        "tool_use_id", "notification_type", "final_stop_reason", "source",
        "agent_id", "agent_type", "parent_session_id",
    )
    # 白名单值仅允许有界字符串，阻止嵌套对象夹带 prompt/tool_input/tool_response。
    safe = {k: payload[k] for k in fields
            if isinstance(payload.get(k), str) and len(payload[k]) <= 4096}
    del payload
    if not safe.get("hook_event_name"):
        sys.exit(0)
    subprocess.run([
        "curl", "-q", "--noproxy", "*", "--proxy", "", "--proto", "=http",
        "-s", "-m", "1", "--connect-timeout", "0.2", "--max-redirs", "0",
        "-X", "POST", "--url", "http://127.0.0.1:" + port + "/ingest/workbuddy",
        "-H", "content-type: application/json", "--data-binary", "@-",
    ], input=json.dumps(safe).encode(), stdout=subprocess.DEVNULL,
       stderr=subprocess.DEVNULL, timeout=1.5, check=False)
except Exception:
    pass
' "$PORT" >/dev/null 2>&1 || true
  exit 0
fi

# 其他 agent 保持原行为：hook payload 从 stdin 读入，原样转发。
PAYLOAD=$(cat)

# 本地免鉴权，直接 POST。失败即弃、吞输出、exit 0——
# collector 没跑时和原来「中心没跑」一样静默跳过，agent 不受影响。
curl -s -m 1 -X POST \
  "http://127.0.0.1:${PORT}/ingest/${AGENT}" \
  -H 'content-type: application/json' \
  -d "$PAYLOAD" \
  >/dev/null 2>&1 || true

exit 0
