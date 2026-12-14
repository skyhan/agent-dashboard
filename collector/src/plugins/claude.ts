import { parseClaudeEvent } from '../../../shared/claude.ts';
import type { AgentPlugin, AgentPluginContext } from './types.ts';

/**
 * Claude Code 插件（push）。
 *
 * Claude 有完整 hook 系统，事件 POST 到 collector 的 /ingest/claude。
 * 这里只注册 parser——复用 shared/claude.ts 的 parseClaudeEvent，逻辑不动。
 * collector 收到 raw 后调它翻译成 AgentEvent，再走快路径 emit 转发中心。
 */
export class ClaudePlugin implements AgentPlugin {
  id = 'claude' as const;
  mode = 'push' as const;
  label = 'Claude Code';

  async discover(): Promise<boolean> {
    // 探测 ~/.claude/projects 是否存在。没装 Claude Code 就没有这个目录，
    // 静默禁用（ENOENT 跳过原则）。
    try {
      const { homedir } = await import('node:os');
      const { join } = await import('node:path');
      const { stat } = await import('node:fs/promises');
      await stat(join(homedir(), '.claude', 'projects'));
      return true;
    } catch {
      return false;
    }
  }

  start(ctx: AgentPluginContext): void {
    ctx.registerIngest('claude', parseClaudeEvent);
  }

  stop(): void {
    // push 插件无需主动清理：路由由 collector http 层统一管理
  }
}
