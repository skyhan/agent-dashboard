# Hook 安装说明

> **本文档描述的操作会修改仓库之外的文件。**
> 所有改动都必须由你**手动执行**，不会被任何自动化流程触发。
> 建议先跑 `--dry-run` 看清楚要改什么，再决定是否执行。

## 会被修改的文件

| 文件 | 改动 | 是否必需 |
|------|------|---------|
| `~/.claude/settings.json` | 新增 `hooks` 键（保留原有配置） | Claude Code 状态所需 |
| `~/.codex/config.toml` | 追加 `[[hooks.*]]` 配置块 | Codex 状态所需 |
| `~/.pi/agent/extensions/agent-dashboard.ts` | 复制上报扩展 | pi 状态所需 |


> 用 collector app 的机器不需要跑脚本：配置窗「安装 / 重装 agent hooks」按钮
> 是同一套安装的 app 内等价实现（Claude / Codex / pi 都装）。两条路径幂等互认。

> **⚠️ 脚本不会碰 `~/.codex/config.toml` 里的 `notify`。**
> Codex 0.146+ 的 hooks 是一等能力（stable），配置直接写进 `config.toml`，
> 不再走 legacy notify；而 `notify` 常已被别的工具（如 Codex Computer Use）
> 占用，改它会破坏该功能。**也不存在 `~/.codex/hooks/hooks.json` 这个文件**，
> 早期文档里的这一说法是错的。

**Claude 侧挂载的事件**（13 个）：`UserPromptSubmit`、`PreToolUse`、
`PostToolUse`、`SubagentStart`、`Stop`、`Notification`、`SessionStart`、
`SessionEnd`、`PostToolUseFailure`、`StopFailure`、`PermissionDenied`、
`PermissionRequest`、`Elicitation`。

其中 `PermissionRequest` 与 `Elicitation` 是**「等你操作」的精确信号**
（权限弹窗 / MCP 反向提问），缺了它们权限弹窗期间屏幕只能靠超时猜，
会长时间显示绿灯。**若你在 2026-07-31 之前装过 hook，需要重跑一次脚本
补上这两个**（脚本幂等，已存在的会跳过，不会重复叠加）。

---

## 第一步：预览（强烈建议）

```bash
cd /path/to/agent-dashboard      # 仓库根目录
./scripts/install-hooks.sh --dry-run
```

`--dry-run` 保证**不写入任何文件**，只打印将要做的改动。已验证执行前后
`~/.claude/settings.json` 与 `~/.codex/config.toml` 的 md5 完全不变。

## 第二步：安装

```bash
./scripts/install-hooks.sh
```

也可以只装其中一个：

```bash
./scripts/install-hooks.sh --only claude
./scripts/install-hooks.sh --only codex
```

安装前会自动把原文件备份到 `~/.agent-dashboard-backup/<时间戳>/`（pi 扩展除外——它是本仓库管理的副本，覆盖不备份）。

## 第三步：重启 agent / collector

hook 配置在启动时读取，**必须重启 Claude Code 与 Codex** 才会生效。

pi 的扩展对**新开的会话**直接生效；已运行的会话在 pi 里执行 `/reload` 热加载。
扩展装好后**还要重启 collector**（插件探测只在启动时跑一次，否则日志一直「Pi 未检测到」）。

## 第四步：验证

```bash
cd server && pnpm dev
```

然后在另一个终端：

```bash
curl -s localhost:8787/api/screen | python3 -m json.tool
```

或直接浏览器打开 <http://localhost:8787/> 看屏幕模拟器。

> 开了鉴权的话，curl 要加 `-H "X-Auth-Token: $TOKEN"`，浏览器要用
> `http://localhost:8787/?token=你的令牌`。

正常使用几个 agent，观察状态是否随之变化。

> **刚启动就看到几十个会话？属正常。** 服务端会把最近 16h 内的
> 各 agent 历史会话扫盘回填进来，这些绝大多数
> 是 `IDLE`。想确认 hook 装没装好，看的是「用着用着状态会不会变」，
> 而不是「列表里有没有东西」。

---

## 关于 Codex：走官方 hooks，不动 notify

> **⚠️ 本节曾描述过一套「notify 转发器」方案（生成
> `~/.codex/agent-dashboard-notify.sh` 并把 `notify` 指向它）。
> 那个方案【已废弃】，脚本不再生成该文件，你的机器上也不应存在它。**

如果你的 `~/.codex/config.toml` 里 `notify` 已经被别的工具占用：

```toml
notify = ["/path/to/your-existing-notify-program", "turn-ended"]
```

Codex 只支持**一个** notify 命令，改它会破坏那个工具。

好在 **Codex 0.146+ 的 lifecycle hooks 已是 stable 的一等能力**
（`codex features list` 里 `hooks stable true`），配置直接写进
`config.toml` 的 `[[hooks.*]]` 块，schema 与 Claude Code 一致。
所以现在**完全绕开了 notify**——脚本只追加 hooks 配置块，
`notify` 保持原样，Computer Use 不受影响。

Codex 侧挂载的事件：`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、
`Stop`、`SessionStart`、`SessionEnd`、`SubagentStart`、`SubagentStop`、
`PermissionRequest`。

> **⚠️ Codex 的 hooks 首次出现时是「待审核」状态**，必须在
> 「设置 > 钩子」或 TUI 里执行 `/hooks` **信任一次**才会真正执行
> （提示原文：`1 hook needs review before it can run.`）。
> 信任状态按命令内容哈希记录，**改了命令要重新信任**。

---

## 卸载

```bash
# 精确移除（保留你自己后来加的其他 hook）
./scripts/uninstall-hooks.sh

# 或从备份完整还原
./scripts/uninstall-hooks.sh --restore

# 查看有哪些备份
./scripts/uninstall-hooks.sh --list
```

卸载后同样需要重启 agent。

---

## 常见问题

**装了但状态一直是 OFFLINE**

按顺序排查：

1. 服务端起来了吗——`curl localhost:8787/health`（此接口**始终免鉴权**）
2. agent 重启过了吗（hook 只在启动时加载）
3. 手动测一下上报通路：
   ```bash
   echo '{"hook_event_name":"Stop","session_id":"t","cwd":"/tmp","stop_hook_active":false}' \
     | ./scripts/report-event.sh claude
   curl -s localhost:8787/api/screen
   ```
   能看到 `"i":"t"` 那条就说明上报通路是通的，问题出在 hook 配置。

4. **开了鉴权吗**——这是最隐蔽的一种：

   ```bash
   ./scripts/agent-dashboard status | grep 鉴权
   ```

   `report-event.sh` 的设计原则是「任何失败都不能影响 agent」，
   所以它**吞掉了所有错误**。一旦服务端开了 `AUTH_TOKEN` 而上报没带上，
   全部事件被 401 静默丢弃：**agent 侧毫无异常，屏幕慢慢变成一片 IDLE**，
   看起来完全像是 hook 没装。

   正常情况下脚本会自动从 plist 读令牌，不需要手动配。
   若你是用 `AUTH_TOKEN=xxx pnpm dev` 手动跑的服务（令牌不在 plist 里），
   就得显式告诉脚本：

   ```bash
   export AGENT_DASHBOARD_TOKEN=你的令牌
   ```

   服务端日志里能直接确认：`鉴权失败：请求未携带 token`。

**pi 状态一直是 OFFLINE / collector 日志「Pi 未检测到，跳过」**

插件探测要求两个条件同时成立：`~/.pi/agent/sessions` 目录存在（pi 跑过）且
`~/.pi/agent/extensions/agent-dashboard.ts` 存在（扩展装了）。按顺序排查：

```bash
ls ~/.pi/agent/extensions/agent-dashboard.ts   # 扩展装了吗
```

- 没装 → 跑 `./scripts/install-hooks.sh --only pi`，或 app 配置窗点安装。
- app 里报「扩展源不存在」→ app 版本太旧，先升级到 0.1.18+。
- 装了还是未检测到 → collector 没重启，重启 collector。
- 扩展上报的目标端口默认 8788，可用环境变量 `AGENT_DASHBOARD_COLLECTOR` 覆盖。

**重启服务端后，Claude / Codex 的历史会话没回来**

这两个 agent 是 hook 事件驱动的，服务端重启后会扫盘回填：

```bash
curl -s localhost:8787/api/diag/backfill | python3 -m json.tool
```

没扫到的常见原因：会话超出扫描窗口（默认 16h，取 `TTL_IDLE_SEC`）；
会话是空壳的（建了但没真正对话，被故意跳过）；
以及归档过的 Codex 会话（`~/.codex/archived_sessions` 故意不扫）。

**担心 hook 拖慢 agent**

上报脚本 `curl -m 1` 硬超时、输出全丢弃、结尾 `|| true` 且 `exit 0`。
服务端没启动时会立刻失败返回，不重试、不阻塞。

**端口冲突**

服务端与所有脚本都读 `AGENT_DASHBOARD_PORT`：

```bash
export AGENT_DASHBOARD_PORT=9000   # 脚本用
PORT=9000 pnpm dev                 # 服务端用
```
