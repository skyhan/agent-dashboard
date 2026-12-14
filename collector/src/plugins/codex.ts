import { parseCodexEvent } from '../../../shared/codex.ts';
import type { AgentPlugin, AgentPluginContext } from './types.ts';

/**
 * Codex 插件（push）。
 *
 * Codex 0.146+ 有与 Claude 同构的 lifecycle hooks，事件 POST 到 /ingest/codex。
 * 复用 shared/codex.ts 的 parseCodexEvent（自动判别 notify / hook 格式）。
 */
export class CodexPlugin implements AgentPlugin {
  id = 'codex' as const;
  mode = 'push' as const;
  label = 'Codex';

  async discover(): Promise<boolean> {
    try {
      const { homedir } = await import('node:os');
      const { join } = await import('node:path');
      const { stat } = await import('node:fs/promises');
      await stat(join(homedir(), '.codex', 'sessions'));
      return true;
    } catch {
      return false;
    }
  }

  start(ctx: AgentPluginContext): void {
    ctx.registerIngest('codex', parseCodexEvent);
  }

  stop(): void {
    // push 插件无需主动清理
  }
}
