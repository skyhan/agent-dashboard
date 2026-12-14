/**
 * collector CLI 入口（launchd / 手动 `pnpm start` 用）。
 *
 * 编排核心已抽到 collector.ts 的 startCollector()，本文件只负责：
 *   1. loadConfig() 读配置；
 *   2. startCollector() 启动；
 *   3. SIGINT/SIGTERM → handle.stop() → process.exit(0)。
 *
 * Electron 主进程不走这里——它直接 import startCollector，用自己的生命周期
 * 管理（app.whenReady / before-quit），不依赖信号。
 */

import { loadConfig } from './config.ts';
import { startCollector } from './collector.ts';

const log = {
  info: (m: string): void => console.log(`[collector] ${m}`),
  warn: (m: string): void => console.warn(`[collector] ${m}`),
};

async function main(): Promise<void> {
  const config = loadConfig();
  const handle = await startCollector(config, { log });

  let shuttingDown = false;
  const shutdown = async (sig: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`收到 ${sig}，正在关闭…`);
    try {
      await handle.stop();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[collector] 启动失败:', err);
  process.exit(1);
});
