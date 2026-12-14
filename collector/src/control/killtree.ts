/**
 * 「连孙子进程一起杀」的辅助。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 这个文件来自一次【实测踩坑】，不是预防性设计
 *
 * 第一版用的是 `child.kill('SIGTERM')`，看起来完全正确，实测也「像是」
 * 好使的 —— 直到关掉服务端后去看进程表：
 *
 *     99179  node .../tsx/dist/cli.mjs src/serial/bridge.ts
 *     99189  node --require .../preflight.cjs ... src/serial/bridge.ts
 *
 * 【两个】进程，而且 SIGTERM 之后仍然活着，最终被 init 收养（ppid=1）。
 *
 * 原因：`tsx` 不是「一个能跑 TS 的 node」，它是个【包装器】——
 * 自己先起一个进程，再 fork 出真正干活的那个。我们 spawn 拿到的
 * child.pid 是【包装器】的，kill 它只干掉了外壳，里面那个真正
 * 打开了串口的进程毫发无损。
 *
 * 后果正是 index.ts 注释里担心的那个：
 * 「服务端明明已经关了，却还是报 multiple access 烧不了固件」，
 * 而用户完全想不到去找一个已退出服务的遗留孙子进程。
 *
 * ★ 解法：spawn 时 detached:true 让子进程【自成一个进程组】，
 *   kill 时用 `process.kill(-pid)` —— 负号表示「发给整个进程组」，
 *   包装器和它 fork 的所有后代一网打尽。
 *
 * ⚠️ detached:true 的副作用要清楚：子进程脱离了父进程的控制终端，
 *    这正是我们要的（服务端 Ctrl-C 不该顺带把它的 SIGINT 广播过去，
 *    那会让「停止」的时序变得不可控）；但也意味着【必须显式清理】，
 *    忘了杀就是永久泄漏。所以 shutdown 路径上的调用不能省。
 * ════════════════════════════════════════════════════════════════════════
 */

import type { ChildProcess } from 'node:child_process';

/**
 * 杀掉子进程【及其整个进程组】。
 *
 * @param child   spawn 出来的子进程（必须是 detached:true 起的）
 * @param signal  先发哪个信号
 * @returns 是否成功发出信号
 */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): boolean {
  const pid = child.pid;
  if (!pid) return false;

  try {
    /*
     * 负 pid = 整个进程组。
     *
     * ⚠️ 只有 detached:true 起的进程才【自己就是】组长（pgid === pid），
     *    否则这里会误伤到服务端自己所在的进程组 —— 那就是自杀。
     *    这也是为什么本函数与 spawn 处的 detached:true 是【配套的】，
     *    改一处必须改另一处。
     */
    process.kill(-pid, signal);
    return true;
  } catch {
    // 组不存在（可能已经退干净了），退回到只杀这一个进程
    try {
      child.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 先礼后兵：SIGTERM 给宽限期，超时再 SIGKILL 整组。
 *
 * ★ 为什么不直接 SIGKILL：桥接进程收到 SIGTERM 后要关串口，
 *   而 port.close() 是异步的。直接强杀可能让串口来不及干净释放，
 *   下次打开会撞上 "Resource busy" —— 而这个状态要等操作系统回收，
 *   用户会以为是功能坏了。
 *
 * @param graceMs 宽限期。3 秒够关串口，又不至于让「停止」按钮卡太久。
 */
export function killTreeGraceful(
  child: ChildProcess,
  isStillRunning: () => boolean,
  graceMs = 3000,
  onForce?: () => void,
): void {
  killTree(child, 'SIGTERM');

  const timer = setTimeout(() => {
    if (!isStillRunning()) return;
    onForce?.();
    killTree(child, 'SIGKILL');
  }, graceMs);
  timer.unref?.();
}
