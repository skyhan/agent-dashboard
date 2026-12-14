/**
 * 重启 launchd 服务 —— 让改完的代码生效，不用切到终端。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 这个功能有个绕不开的性质：【服务端活不到把结果告诉你】
 *
 * 重启的本质是把当前这个 Node 进程杀掉。而处理这个 HTTP 请求的，
 * 正是这个进程自己。所以不存在「重启成功，返回 200」这种事 ——
 * 信号一发出，连接就断了，浏览器只会看到请求失败。
 *
 * 由此推出两条硬约束：
 *
 * ① 【重启动作必须交给一个活得比服务端久的进程去做】
 *    直接在请求处理器里 `launchctl kickstart -k` 是不行的：
 *    kickstart 会杀掉整个进程组（服务端就在里面），命令自己也会
 *    跟着死，重启可能执行到一半。所以要 spawn 一个 detached 的
 *    子进程，让它脱离出去，睡一小会儿等响应发完，再动手。
 *
 * ② 【所有会失败的检查必须在杀掉自己【之前】做完】
 *    编译失败这些，一旦进程没了就没人能报错了。
 *    所以顺序严格是：先查 → 再编译 → 都过了才 spawn 重启器。
 *    编译放在服务端进程里同步做（约 1s），失败就直接返回错误，
 *    服务继续跑旧版本 —— 与 CLI 的 rebuild 行为一致。
 *
 * ★ 为什么不直接调 `scripts/agent-dashboard rebuild`：
 *   那个脚本最后会调 cmd_status，且带一堆终端着色输出，
 *   在非 TTY 下解析起来很别扭。这里只取它的两个核心动作
 *   （tsc + kickstart），逻辑更短也更可控。
 *   ⚠️ 但要保持与它一致：编译命令必须是同一条，
 *      否则两边产物不同会出现「CLI 重建能跑、页面重建报错」的诡异分歧。
 * ════════════════════════════════════════════════════════════════════════
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LABEL = 'io.github.skyhan.agent-dashboard';
const SERVER_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * 留给 HTTP 响应发出去的时间。
 *
 * 800ms 的依据：响应体极小，本机回环下 write 基本是微秒级，
 * 但要留出 Fastify 序列化 + TCP 刷出 + 浏览器收完的余量。
 * 太短会让前端收不到「已受理」而误判失败；太长则用户干等。
 */
const GRACE_MS = 800;

export interface RestartResult {
  ok: boolean;
  error?: string;
  /** 编译输出，失败时给用户看 */
  buildOutput?: string;
  rebuilt?: boolean;
}

/** launchd 服务是否装了。没装的话重启无从谈起（开发模式跑的前台进程）。 */
async function isServiceInstalled(): Promise<boolean> {
  try {
    await execFileAsync('launchctl', ['print', `gui/${process.getuid?.() ?? 0}/${LABEL}`], {
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 编译 TypeScript → dist/。
 *
 * ⚠️ 必须显式 `--noEmit false`：tsconfig.json 里 noEmit 是 true
 *    （日常只用来做类型检查），不覆盖的话 tsc 会安静地什么都不产出，
 *    退出码还是 0 —— 于是「重建成功」但跑的还是旧代码。
 *    这个坑实际踩过，见 FINDINGS §4.4。
 */
async function build(): Promise<{ ok: boolean; output: string }> {
  const pnpm = ['/opt/homebrew/bin/pnpm', '/usr/local/bin/pnpm'].find((p) => existsSync(p));

  try {
    if (pnpm) {
      const { stdout, stderr } = await execFileAsync(
        pnpm,
        ['exec', 'tsc', '--outDir', 'dist', '--noEmit', 'false'],
        { cwd: SERVER_ROOT, timeout: 120_000 },
      );
      return { ok: true, output: `${stdout}${stderr}`.trim() };
    }

    /*
     * 找不到 pnpm 时退回直接调 node_modules 里的 tsc。
     * launchd 环境 PATH 极简，pnpm 很可能不在里面 —— 这条兜底
     * 让「装成服务后重建按钮失灵」不会发生。
     */
    const tscBin = `${SERVER_ROOT}node_modules/typescript/bin/tsc`;
    if (!existsSync(tscBin)) {
      return { ok: false, output: '找不到 pnpm，也找不到 node_modules/typescript。请先 pnpm install。' };
    }
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [tscBin, '--outDir', 'dist', '--noEmit', 'false'],
      { cwd: SERVER_ROOT, timeout: 120_000 },
    );
    return { ok: true, output: `${stdout}${stderr}`.trim() };
  } catch (e) {
    /*
     * tsc 报错时把诊断写在 stdout（不是 stderr），且退出码非 0
     * 会让 execFile 抛异常 —— 所以错误信息要从异常对象里捞。
     */
    const err = e as { stdout?: string; stderr?: string; message?: string };
    const out = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim();
    return { ok: false, output: out || err.message || '编译失败（无输出）' };
  }
}

/**
 * 真正触发重启：spawn 一个脱离的子进程，延迟后执行 kickstart。
 *
 * ★ 为什么用 `sh -c "sleep N && launchctl ..."` 而不是在 Node 里
 *   setTimeout 后再执行：setTimeout 的回调仍然跑在【本进程】里，
 *   而本进程马上就要被杀 —— 定时器根本等不到触发。
 *   必须把「等待」这件事也搬到外部进程去。
 */
function scheduleRestart(): void {
  const uid = process.getuid?.() ?? 0;

  const child = spawn(
    '/bin/sh',
    [
      '-c',
      // kickstart -k = 杀掉并重新拉起，比 bootout+bootstrap 更快更安全
      `sleep ${(GRACE_MS / 1000).toFixed(2)}; launchctl kickstart -k gui/${uid}/${LABEL}`,
    ],
    {
      /*
       * ★ detached + stdio:ignore + unref 三件套缺一不可：
       *   detached  —— 自成进程组，不会被 kickstart 连坐杀掉
       *   ignore    —— 不继承父进程的管道，否则父进程死后写管道会 EPIPE
       *   unref     —— 不让它拖住父进程的事件循环
       */
      detached: true,
      stdio: 'ignore',
    },
  );
  child.unref();
}

/**
 * 执行重启。
 *
 * @param rebuild 是否先重新编译（改了代码必须 true，只改配置可 false）
 */
export async function restartService(rebuild: boolean): Promise<RestartResult> {
  /*
   * ★ 检查顺序很关键：所有可能失败的事都要在【自杀之前】做完，
   *   否则失败信息随进程一起消失，用户只看到「服务没了」。
   */

  // ① 服务没装的话，杀了就起不来了（开发模式没有 launchd 守护）
  if (!(await isServiceInstalled())) {
    return {
      ok: false,
      error:
        'launchd 服务未安装，当前是前台运行（pnpm dev / pnpm start）。前台进程重启后不会自动拉起，请在终端里自行重启。',
    };
  }

  // ② 编译。失败就中止，服务保持跑旧版本 —— 与 CLI rebuild 一致
  let buildOutput: string | undefined;
  if (rebuild) {
    const r = await build();
    buildOutput = r.output;
    if (!r.ok) {
      return {
        ok: false,
        error: '编译失败，已中止重启。服务仍在运行旧版本。',
        buildOutput: r.output,
      };
    }
  }

  // ③ 到这里所有检查都过了，可以动手了
  scheduleRestart();

  return { ok: true, rebuilt: rebuild, buildOutput };
}
