/**
 * 固件烧录任务执行器 —— 把 `pio run -t <target>` 包成可从网页触发的任务。
 *
 * ★ 本文件从 server/src/control/flash.ts 移植而来（桥接/烧录迁入 collector，
 *   见 docs/CLOUD-MIGRATION-PLAN.md）。核心改动：
 *   1) 去掉 serial-lock：collector 的串口占用靠「桥接在不在跑」判断（见
 *      bridge.ts 的 isRunning 回调），不再用 server 那套跨模块 serial-lock。
 *   2) firmware 目录路径：collector/src/control/ 比 server/src/control/
 *      深一级，import.meta.url 推导多退一层。
 *   3) 日志出口改成可注入的 Logger（复用 collector 日志面板）。
 *   原始注释（含踩坑说明）原样保留，便于对照。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 三个 target 是【三份独立烧录】的东西，不能混为一谈
 *   （完整说明见 docs/DEVELOPMENT.md「烧什么，取决于你改了什么」）
 *
 *     upload    固件      ~1.0MB   约 30s
 *     uploadfs  中文字体  ~2.4MB   1~2 分钟
 *     erase     整片擦除           约 10s，★有副作用
 *
 *   `-t upload` 【只烧固件】，不会带上字体 —— 改了 data/cn16.vlw 却只点
 *   upload，屏幕上中文会消失，而这个现象看起来像「字体 bug」，
 *   极易误判。所以前端必须把三个按钮的适用场景写在旁边。
 *
 * ★ erase 的副作用必须让用户知道：它会清空 NVS，而触摸校准参数存在那里
 *   （touch.cpp 用 Preferences）。擦完开机要重新点四个角校准。
 *   这就是它需要二次确认的原因 —— 不是怕擦坏，是怕用户不知道要重新校准。
 * ════════════════════════════════════════════════════════════════════════
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { killTree, killTreeGraceful } from './killtree.ts';
import { LogBuffer, procLines } from './logbuf.ts';
import { resolveDir } from '../paths.ts';
import type { CollectorLogger } from '../collector.ts';

export const flashLog = new LogBuffer();

/** 可执行的 pio 目标。 */
export const FLASH_TARGETS = ['build', 'upload', 'uploadfs', 'erase'] as const;
export type FlashTarget = (typeof FLASH_TARGETS)[number];

export function isFlashTarget(v: unknown): v is FlashTarget {
  return typeof v === 'string' && (FLASH_TARGETS as readonly string[]).includes(v);
}

/** 每个目标的元信息，前端直接拿去渲染，避免两边各写一份说明。 */
export const TARGET_INFO: Record<
  FlashTarget,
  { label: string; desc: string; danger: boolean; approxSec: number; needsBoard: boolean }
> = {
  build: {
    label: '仅编译',
    desc: '只编译不烧录，用于快速验证代码能否通过。不需要插板子，不占串口。',
    danger: false,
    approxSec: 20,
    needsBoard: false,
  },
  upload: {
    label: '烧录固件',
    desc: '改了 src/*.cpp、*.h 或 platformio.ini 编译选项后用这个。约 1.0MB。',
    danger: false,
    approxSec: 30,
    needsBoard: true,
  },
  uploadfs: {
    label: '烧录字体',
    desc: '改了 data/cn16.vlw（换字号/字体/补字）后用这个。约 2.4MB，要 1~2 分钟。改字体后还需再烧一次固件。',
    danger: false,
    approxSec: 100,
    needsBoard: true,
  },
  erase: {
    label: '整片擦除',
    desc: '改了 partitions.csv 时才需要。⚠️ 会清空 NVS，触摸校准参数丢失，开机需重新点四个角校准。擦除后必须重烧字体和固件。',
    danger: true,
    approxSec: 10,
    needsBoard: true,
  },
};

/** PlatformIO 环境名，来自 firmware/platformio.ini。 */
export const FLASH_ENVS = ['cyd35', 'cyd35_ili'] as const;
export type FlashEnv = (typeof FLASH_ENVS)[0] | (typeof FLASH_ENVS)[1];

export function isFlashEnv(v: unknown): v is FlashEnv {
  return typeof v === 'string' && (FLASH_ENVS as readonly string[]).includes(v);
}

interface FlashJob {
  id: number;
  target: FlashTarget;
  env: FlashEnv;
  startedAt: number;
  finishedAt?: number;
  status: 'running' | 'success' | 'failed' | 'cancelled';
  exitCode?: number | null;
}

/**
 * 固件工程目录（含 platformio.ini 的 firmware/）。
 *
 * ★ 解析优先级（高→低）：
 *   1. setFirmwareDir() 注入 —— collector 启动时从 config.firmwareDir 读
 *      （~/.agent-dashboard-collector/config.json 的 firmwareDir 字段）；
 *   2. 环境变量 FIRMWARE_DIR（resolveDir 第一优先级）；
 *   3. 候选相对路径（开发态自动找到仓库里的 firmware/）。
 *
 * ★ 兼容三种宿主（见 paths.ts 头注释）：
 *   · tsx 直跑：__dirname = collector/src/control/，退 3 层 → firmware/ ✓
 *   · esbuild CJS bundle（electron dev）：__dirname = app/dist/，退 2 层 → firmware/ ✓
 *   · 打包安装版：相对路径都退不到仓库 → 初始 null，靠 setFirmwareDir（config）
 *     或环境变量 FIRMWARE_DIR 指路。这是「打包版烧录报错」的根因。
 *
 * ⚠️ 历史坑：Stage 3 移植时误写成退 4 层，resolveDir 的 existsSync 校验让它现形为
 *   null —— 宁可显式报错也不返回一个看着对、其实不存在的路径。
 */
let firmwareDir: string | null = resolveDir('FIRMWARE_DIR', ['../../../firmware', '../../firmware']);

/**
 * 注入固件目录（collector 启动时从 config.firmwareDir 读后调用）。
 * 空值不覆盖 —— 保留初始 resolveDir 的结果（含 env FIRMWARE_DIR 命中）。
 */
export function setFirmwareDir(dir: string | null): void {
  if (dir) firmwareDir = dir;
}

let jobSeq = 0;
let current: FlashJob | null = null;
let proc: ChildProcess | null = null;
/** 最近一次完成的任务，页面刷新后仍能看到上次结果 */
let last: FlashJob | null = null;
let logger: CollectorLogger | null = null;

/** 注入日志出口（collector 启动时调用，转发到配置窗日志面板）。 */
export function setFlashLogger(log: CollectorLogger): void {
  logger = log;
}

export function flashState(): {
  current: FlashJob | null;
  last: FlashJob | null;
  pioPath: string | null;
  firmwareDir: string | null;
} {
  return { current, last, pioPath: findPio(), firmwareDir };
}

/**
 * 定位 pio 可执行文件。
 *
 * ★ 为什么不能直接 spawn('pio')：
 *   Electron/launchd 启动的进程 PATH 极简（通常只有 /usr/bin:/bin:/usr/sbin:/sbin），
 *   而 pio 装在 /opt/homebrew/bin 或 ~/.platformio/penv/bin。
 *   结果就是「终端里能烧、装成服务后 spawn ENOENT」这种环境差异 bug。
 *   显式枚举常见安装位置，找不到就明确报错告诉用户装在哪。
 */
function findPio(): string | null {
  const candidates = [
    process.env.PIO_PATH,
    '/opt/homebrew/bin/pio',
    '/usr/local/bin/pio',
    `${process.env.HOME}/.platformio/penv/bin/pio`,
    `${process.env.HOME}/.local/bin/pio`,
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * 启动一次烧录任务。
 *
 * @param isSerialBusy  串口是否被桥接占用（true 则拒绝，提示先暂停桥接）。
 *                      替代了 server 版的 serial-lock。
 * @returns 失败时返回中文原因；成功返回任务对象
 */
export function startFlash(
  target: FlashTarget,
  env: FlashEnv,
  isSerialBusy: () => boolean,
): { error: string } | { job: FlashJob } {
  if (current) {
    return { error: `已有烧录任务在运行（${TARGET_INFO[current.target].label}），请等它结束` };
  }

  const pio = findPio();
  if (!pio) {
    return {
      error:
        '找不到 pio 命令。请确认已安装 PlatformIO Core，或设置环境变量 PIO_PATH 指向 pio 可执行文件。',
    };
  }
  if (!firmwareDir) {
    return {
      error:
        '找不到固件工程目录（含 platformio.ini 的 firmware/）。打包版未内置固件源码 —— 请在 collector 配置（~/.agent-dashboard-collector/config.json 的 firmwareDir 字段）或环境变量 FIRMWARE_DIR 指定固件目录绝对路径。',
    };
  }

  const info = TARGET_INFO[target];

  /*
   * ★ 只有真正要碰板子的目标才检查串口占用。
   *   build 是纯编译，不开串口 —— 让它也检查的话，桥接跑着的时候
   *   就没法编译验证代码了，这个限制毫无必要且很烦人。
   *   串口占用判断走 collector 的桥状态（isSerialBusy 回调），
   *   替代了 server 版的 serial-lock。
   */
  if (info.needsBoard && isSerialBusy()) {
    return {
      error: '串口被桥接占用 —— 请先在「串口桥接」页暂停桥接，释放串口后再烧录。',
    };
  }

  const job: FlashJob = {
    id: ++jobSeq,
    target,
    env,
    startedAt: Date.now(),
    status: 'running',
  };
  current = job;

  // 每个任务开头清空日志：把上一次的输出混在一起看，很容易把上次的
  // 报错当成这次的。清空后 seq 仍单调递增（见 LogBuffer.clear 说明）。
  flashLog.clear();
  flashLog.push('system', `$ pio run -e ${env} ${target === 'build' ? '' : `-t ${target}`}`.trim());
  flashLog.push('system', `工作目录 ${firmwareDir}`);
  if (info.approxSec > 60) {
    flashLog.push('system', `预计耗时约 ${Math.round(info.approxSec / 60)} 分钟，请勿关闭页面`);
  }

  const args = ['run', '-e', env];
  if (target !== 'build') args.push('-t', target);

  const child = spawn(pio, args, {
    cwd: firmwareDir,
    env: {
      ...process.env,
      // pio 的进度条在非 TTY 下仍会输出大量 \r，关掉颜色让日志可读
      NO_COLOR: '1',
      PLATFORMIO_FORCE_ANSI: 'false',
      // 确保 pio 自己调用的 esptool 等子工具能被找到
      PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    /*
     * ★ 同 bridge-proc.ts：pio 自己会再 spawn esptool / 编译器等一堆
     *   子工具，而【真正打开串口的是 esptool 而不是 pio 本身】。
     *   不成组的话，「中止」只能干掉 pio，esptool 会继续写 flash ——
     *   而烧录写到一半被截断正是【把板子变砖】的典型原因。
     */
    detached: true,
  });

  proc = child;

  const out = procLines(flashLog, 'stdout');
  const err = procLines(flashLog, 'stderr');
  child.stdout?.on('data', out.feed);
  child.stderr?.on('data', err.feed);

  child.on('error', (e) => {
    flashLog.push('system', `启动 pio 失败：${e.message}`);
    logger?.warn(`烧录启动失败：${e.message}`);
    finish(null, 'failed');
  });

  child.on('exit', (code, signal) => {
    out.flush();
    err.flush();

    if (signal) {
      flashLog.push('system', `任务被中止（信号 ${signal}）`);
      finish(code, 'cancelled');
      return;
    }

    if (code === 0) {
      flashLog.push('system', `✓ ${info.label} 成功`);
      logger?.info(`烧录完成：${info.label}`);
      // 烧录成功后的后续动作提示——这是最容易漏做的一步
      if (target === 'erase') {
        flashLog.push('system', '下一步：必须依次执行「烧录字体」和「烧录固件」，否则板子无法启动。');
      } else if (target === 'uploadfs') {
        flashLog.push('system', '下一步：建议再执行一次「烧录固件」，字体与固件的字号约定是配套的。');
      }
      finish(code, 'success');
    } else {
      flashLog.push('system', `✗ ${info.label} 失败（退出码 ${code}）`);
      logger?.warn(`烧录失败：${info.label}（退出码 ${code}）`);
      hintFailure();
      finish(code, 'failed');
    }
  });

  return { job };
}

/**
 * 失败时给出排查提示。
 *
 * ★ 这不是锦上添花：烧录失败的原因高度集中在几个已知项上
 *   （见 DEVELOPMENT.md「烧录失败排查」），而 pio 的原始报错
 *   （比如 termios.error）对不熟悉的人完全没有指向性。
 *   在网页上看不到终端上下文，更需要把结论直接给出来。
 */
function hintFailure(): void {
  const recent = flashLog
    .tail(60)
    .map((l) => l.text)
    .join('\n');

  if (/multiple access|Resource busy/i.test(recent)) {
    flashLog.push('system', '↑ 串口被占用：检查是否有 pio device monitor 在跑（pkill -f "pio device monitor"），或先暂停串口桥接。');
  } else if (/Operation not permitted|termios/i.test(recent)) {
    flashLog.push(
      'system',
      '↑ 这是 macOS TCC 权限问题，不是代码问题。需在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」中授权终端/本应用，然后完全退出并重启它。⚠️ 此问题无法由 collector 自行绕过，可能需要你在自己的终端里执行烧录。',
    );
  } else if (/Failed to connect|Connecting\.\.\./i.test(recent)) {
    flashLog.push('system', '↑ 连不上板子：手动进下载模式 —— 按住 BOOT → 点一下 RST → 松开 RST → 看到 Connecting 有反应后松开 BOOT。也可能是用了纯充电线（换数据线）。');
  } else if (/No such file or directory.*cn16|data directory/i.test(recent)) {
    flashLog.push('system', '↑ 字体文件缺失：cn16.vlw 不入库，需先生成 —— cd tools && npm install && ./build-font.sh');
  }
}

function finish(code: number | null, status: FlashJob['status']): void {
  if (current) {
    current.status = status;
    current.exitCode = code;
    current.finishedAt = Date.now();
    last = current;
  }
  proc = null;
  current = null;
}

/** 中止正在跑的烧录任务。 */
export function cancelFlash(): string | null {
  if (!proc || !current) return '当前没有正在运行的烧录任务';
  const child = proc;
  flashLog.push('system', '正在中止…');
  killTreeGraceful(
    child,
    () => proc === child,
    3000,
    () => flashLog.push('system', '3s 内未退出，强制结束（SIGKILL 整个进程组）'),
  );
  return null;
}

/** collector 关闭时清理（确保不留下占串口的 esptool 孤儿进程）。 */
export function shutdownFlash(): void {
  if (proc) {
    // 同 shutdownBridge：进程即将退出，没机会跑宽限期定时器
    killTree(proc, 'SIGKILL');
    proc = null;
  }
  current = null;
}
