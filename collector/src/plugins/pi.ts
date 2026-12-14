import { parsePiEvent } from '../../../shared/pi.ts';
import type { AgentPlugin, AgentPluginContext } from './types.ts';

/**
 * pi 插件（push）。
 *
 * 与 Claude/Codex 同构：pi 的上报扩展（~/.pi/agent/extensions/agent-dashboard.ts，
 * 由 scripts/install-hooks.sh 安装）把生命周期事件 POST 到 /ingest/pi，
 * 这里只注册 parser——复用 shared/pi.ts 的 parsePiEvent。
 *
 * 区别在 discover()：Claude 探测的是「装没装 agent」，pi 还要探测
 * 「装没装我们的上报扩展」——pi 本体在而扩展不在时，pi 照跑但一个
 * 事件都不会来，屏幕上永远 OFFLINE。所以扩展缺失时返回 false，
 * 让控制页显示「未检测到」提醒用户跑 install-hooks.sh。
 *
 * 扩展的安装位置与探测见 shared/pi.ts 头注释与 install-hooks.sh。
 */
export class PiPlugin implements AgentPlugin {
  id = 'pi' as const;
  mode = 'push' as const;
  label = 'Pi';

  async discover(): Promise<boolean> {
    try {
      const { homedir } = await import('node:os');
      const { join } = await import('node:path');
      const { stat } = await import('node:fs/promises');

      const agentDir =
        process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');

      // pi 没跑过 → 没装（sessions 目录由 pi 首次运行时创建）
      try {
        await stat(join(agentDir, 'sessions'));
      } catch {
        return false;
      }

      // pi 装了但上报扩展没装 → 不会有事件，按未检测到处理
      await stat(join(agentDir, 'extensions', 'agent-dashboard.ts'));
      return true;
    } catch {
      return false;
    }
  }

  start(ctx: AgentPluginContext): void {
    ctx.registerIngest('pi', parsePiEvent);
  }

  stop(): void {
    // push 插件无需主动清理：路由由 collector http 层统一管理
  }
}
