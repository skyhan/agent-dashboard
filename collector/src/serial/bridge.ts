/**
 * 串口桥接（进程内版）—— 每 2 秒把一帧屏幕数据推给板子（USB 线）。
 *
 * ★ 本文件由 server/src/serial/bridge.ts 迁移改造而来，核心区别：
 *   ┌──────────────────┬─────────────────────────────────────────┐
 *   │ server 版（原）    │ 独立进程，自带 main()/process.exit(1)，   │
 *   │                    │ 由 bridge-proc.ts 作为子进程 spawn        │
 *   ├──────────────────┼─────────────────────────────────────────┤
 *   │ collector 版（本） │ 进程内模块：startSerialBridge() 立即返回，  │
 *   │                    │ 循环 fire-and-forget；stop() 干净关闭端口   │
 *   └──────────────────┴─────────────────────────────────────────┘
 *
 *   迁移理由见 docs/CLOUD-MIGRATION-PLAN.md 阶段 3：collector 在 Electron
 *   主进程里是 inline 跑的（app/src/main/index.ts 直接 import startCollector），
 *   走子进程就得在 asar 里单打一个 bridge bundle 再 spawn，太绕。进程内
 *   天然兼容 tsx 开发 + Electron 打包两种宿主。
 *
 *   进程内反而比子进程少一个坑：server 版的 bridge-proc.ts 当初费大力气
 *   隔离，一个真实痛点是「tsx 包装器 fork 的孙子进程被 init 收养、退出后
 *   还占着串口」（见 server killtree.ts 注释）。进程内不存在这问题——
 *   进程一死 OS 自动回收串口 fd，不会留孤儿。
 *
 * ★ 数据契约【零重复】：仍直接转发服务端 /api/screen 的响应体，不解析、
 *   不重组。固件两条通道（串口 / WiFi）用同一个 parseScreen() 解析，
 *   只要这里原样转发，就不可能出现「插线正常、拔线出问题」的分歧 bug。
 *
 * ★ 板子侧不依赖 HTTP：串口是点对点的，线插在哪儿对面就是谁 ——
 *   没有寻址问题，板子那边 mDNS / URL / 超时 / 401 整套都不需要了。
 *
 * ★ 但【本桥接自己】要走一次 HTTP 去拿数据，原因和 server 版一致：
 *   store 是云端 server 进程的【内存】状态，本进程直接 import 只会得到
 *   一个全新的空 store。所以必须向【运行中的中心 server】要数据，拿到
 *   的 body 原样转发给板子。
 */

import type { SerialPort } from 'serialport';
import type { CollectorLogger } from '../collector.ts';
import { findBoard, openNoReset, BAUD } from './port.ts';

/**
 * 推送间隔。与固件 net.h 的 POLL_INTERVAL_MS 对齐。
 *
 * ★ 别小于 1 秒：115200 下 2KB 约需 178ms，1 秒间隔已是 18% 占空比。
 *   而屏幕本来就每秒才重绘一次，推得再快也看不出差别。
 */
const PUSH_INTERVAL_MS = 2000;

/** 找不到板子时的重试间隔（比如 USB 还没插上）。 */
const RETRY_MS = 3000;

/** stop() 等待循环退出的上限兜底：正常路径走可中断 sleep，几乎瞬退。 */
const STOP_GRACE_MS = 3000;

/** 可被 stop() 打断的 sleep：stop 一来立即 resolve，避免热重启时旧端口还没释放。 */
type InterruptibleSleep = (ms: number) => Promise<void>;

export interface SerialBridgeOptions {
  /** 中心 /api/screen 地址。本机模式 http://localhost:8787/api/screen；云端 https://域名/api/screen */
  screenUrl: string;
  /** 中心鉴权 token（空则不带 X-Auth-Token 头，对应中心未开鉴权） */
  token: string;
  /** 日志出口（复用 collector 的 logger，转发到配置窗日志面板） */
  log: CollectorLogger;
}

export interface SerialBridgeHandle {
  /** 优雅关闭：打断 sleep + 置停止位，等循环退出（含端口关闭）后 resolve。幂等。 */
  stop(): Promise<void>;
  /** 暂停推送：真正关闭并释放串口（供烧录独占），resume 时重连。 */
  pause(): void;
  /** 恢复推送。幂等。 */
  resume(): void;
  /** 当前状态快照，供控制台页面渲染。 */
  state(): BridgeStatus;
  /** 桥是否正在占用串口（端口开着且未暂停）。烧录用它判断串口忙不忙。 */
  isSerialBusy(): boolean;
}

/** 桥的状态，供页面渲染（对齐 server 版 bridge-proc 的 BridgeStatus）。 */
export type BridgeStatus =
  | { status: 'stopped' }
  | { status: 'waiting' }                  // 等板子插入
  | { status: 'running'; since: number }   // 推送中
  | { status: 'paused'; since: number };    // 端口已关闭释放给 esptool，resume 后重连

/**
 * 取一帧数据 —— 直接转发服务端 /api/screen 的响应体。
 *
 * ⚠️ 必须把响应里的换行去掉：NDJSON 协议靠 '\n' 分帧，
 *    body 里夹杂换行会把一帧切成两半，两半都解析失败。
 *    （Fastify 默认返回紧凑 JSON，不应该有，但这是便宜的保险）
 */
async function fetchFrame(opts: SerialBridgeOptions): Promise<string> {
  const headers: Record<string, string> = {};
  // 中心开了鉴权就带上 X-Auth-Token（中心 auth.ts 同时认 Bearer / X-Auth-Token / query）。
  if (opts.token) headers['X-Auth-Token'] = opts.token;

  const res = await fetch(opts.screenUrl, {
    headers,
    signal: AbortSignal.timeout(3000),
  });

  if (!res.ok) {
    throw new Error(
      res.status === 401
        ? '401 鉴权失败 —— collector 的 token 与中心不一致'
        : `HTTP ${res.status}`,
    );
  }

  return (await res.text()).replace(/[\r\n]/g, '');
}

/**
 * 一次连接的生命周期：连上 → 循环推送 → 断开时返回。
 *
 * 拆成独立函数是为了让「重连」只是外层的一个 while 循环，
 * 不用在推送逻辑里到处判断连接状态。
 *
 * @param shouldExit  退出探测：返回 true（stopped 或 paused）时循环退出并关闭端口。
 *                     ★ 暂停也走这条退出路径——关端口释放串口给 esptool（见外层注释）。
 * @param sleep       可被 stop / pause-resume 打断的 sleep。
 */
async function runOnce(
  path: string,
  opts: SerialBridgeOptions,
  shouldExit: () => boolean,
  sleep: InterruptibleSleep,
): Promise<void> {
  const log = opts.log;
  const port: SerialPort = await openNoReset(path);
  log.info(`串口已连接 ${path} @ ${BAUD}，每 ${PUSH_INTERVAL_MS / 1000}s 推送一帧`);

  let alive = true;
  /*
   * deliberate：主动关闭标志。closePort 会触发 'close' 事件，默认会被当成
   * 「USB 被拔掉」误报。暂停/恢复现在频繁走 closePort（每次暂停都释放串口），
   * 必须区分「主动关」与「意外断」，否则日志被假报警刷屏。
   */
  let deliberate = false;
  const die = (why: string): void => {
    if (!alive) return;
    alive = false;
    if (!deliberate) log.warn(`串口连接中断：${why}`);
  };

  port.on('error', (e: Error) => die(e.message));
  port.on('close', () => die('端口已关闭（USB 被拔掉？）'));

  /*
   * 把板子的日志透传到 collector 日志。
   *
   * ★ 这不是必须的，但很有用：不用另开 pio device monitor
   *   就能看到板子在说什么（而且那个也开不了 —— 端口被本桥接占着）。
   */
  let logBuf = '';
  port.on('data', (chunk: Buffer) => {
    logBuf += chunk.toString('utf8');
    const lines = logBuf.split('\n');
    logBuf = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.replace(/\r$/, '');
      if (t.trim()) log.info(`  │ ${t}`);
    }
  });

  let seq = 0;
  while (alive && !shouldExit()) {
    let frame: string;
    try {
      frame = await fetchFrame(opts);
    } catch (e) {
      /* 取数失败【不杀连接】：中心可能只是在重启。
       * 板子那边有 STALE_AFTER_MS(90s) 兜底，短暂断流不会误报。 */
      const msg = e instanceof Error ? e.message : String(e);
      log.warn(`取数失败：${msg}`);
      if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed')) {
        log.warn('→ 中心不可达？检查 centerUrl 配置');
      }
      await sleep(PUSH_INTERVAL_MS);
      continue;
    }

    // 固件的行缓冲与 UART RX 缓冲都是 8192 字节，超了会被整帧丢弃
    if (frame.length > 7000) {
      log.warn(`帧过大 ${frame.length}B，接近固件上限 8192B`);
    }

    const ok = await write(port, frame + '\n');
    if (!ok) break;

    seq++;
    if (seq % 15 === 0) {
      log.info(`已推送 ${seq} 帧（最近一帧 ${frame.length}B）`);
    }
    await sleep(PUSH_INTERVAL_MS);
  }

  // 主动关闭：置 deliberate 让随后的 'close' 事件不误报「USB 被拔掉」。
  deliberate = true;
  await closePort(port);
}

function write(port: SerialPort, data: string): Promise<boolean> {
  return new Promise((resolve) => {
    port.write(data, (err) => {
      if (err) {
        // 不在此处打日志（die 已记录），只返回失败让外层重连
        resolve(false);
        return;
      }
      port.drain(() => resolve(true));
    });
  });
}

function closePort(port: SerialPort): Promise<void> {
  return new Promise((resolve) => {
    // 关闭前再把两根线置一致，避免 close 动作本身触发复位（与 probe.ts 同理）
    port.set({ dtr: false, rts: false }, () => {
      port.close(() => resolve());
    });
  });
}

/**
 * 启动串口桥接。立即返回 handle，推送循环在后台 fire-and-forget 跑。
 *
 * 行为：
 *   · 板子不在 → 安静等待（首次打一条日志，之后不重复刷屏），插上自动恢复；
 *   · 中心不可达 → 不杀连接，记一条 warn，等下个 tick 重试；
 *   · 端口打不开（权限 / 被占用）→ 记一条带排查建议的 warn，3s 后重试（自愈）。
 *
 * ★ 不再用 process.exit：那是 server 独立进程时代的做法。进程内 exit
 *   会把整个 collector（乃至 Electron 主进程）带走。任何"致命"错误都
 *   降级为「停掉桥接任务、记日志、继续重试或退出循环」，绝不波及宿主。
 *
 * ★ stop() 用可中断 sleep：Electron 改配置触发 stop+start 热重启时，
 *   旧 bridge 的端口必须在新 bridge 起来之前释放，否则新 bridge 撞
 *   "Resource busy"。普通 sleep 要等满 2~3s，可中断 sleep 在 stop
 *   到来的瞬间 resolve，端口随之 closePort，整条退出 < 1s。
 */
export function startSerialBridge(opts: SerialBridgeOptions): SerialBridgeHandle {
  const log = opts.log;
  let stopped = false;
  let paused = false;            // 暂停标志：true 时外层不找板子不 open，串口完全释放给 esptool
  let portOpen = false;          // 端口当前是否物理开着（isSerialBusy 真值来源）
  let status: BridgeStatus = { status: 'waiting' };

  // stop 信号：stop() 触发后所有 sleep 立即 resolve，循环跳到退出检查。
  let fireStop: () => void = () => {};
  const stopSignal = new Promise<void>((resolve) => {
    fireStop = resolve;
  });

  // pause-tick 信号：pause()/resume() 触发，打断在途 sleep 让循环尽快响应状态切换。
  // ★ 可重置：每次 fire 后重建新 Promise，原 Promise 只能 resolve 一次，pause 多次会失效。
  let firePauseTick: () => void = () => {};
  let pauseSignal: Promise<void> = new Promise<void>((resolve) => {
    firePauseTick = resolve;
  });
  const resetPauseTick = (): void => {
    pauseSignal = new Promise<void>((resolve) => {
      firePauseTick = resolve;
    });
  };

  // 统一 sleep：超时 / stop / pause-resume 切换任一发生即醒。
  const sleep: InterruptibleSleep = (ms: number) =>
    Promise.race([
      new Promise<void>((r) => setTimeout(r, ms).unref?.()),
      stopSignal,
      pauseSignal,
    ]);

  // done 在后台循环退出时 resolve，使 stop() 能等到端口真正关闭。
  const done = new Promise<void>((resolve) => {
    void (async (): Promise<void> => {
      let noBoardLogged = false; // "没找到板子"只打一次，插上恢复后再允许打一次
      try {
        log.info('串口桥接启动');
        while (!stopped) {
          /*
           * 暂停期间：不 findBoard、不 openNoReset。runOnce 已随退出 closePort，
           * 整个暂停期间串口【完全释放】—— esptool 才能独占 tty 完成 SLIP 同步烧录。
           *
           * ★ 这是修「暂停后烧录仍退出码 1」的关键：原先 pause 只置标志、
           *   端口保持 open，bridge 的 port.on('data') 与 esptool 抢同一 tty，
           *   把 esptool 的 SLIP sync 响应吃掉 → 同步失败。日志里能看到板子
           *   ROM bootloader 输出（ets / rst:0x1 / boot:0x3 / waiting for download）
           *   透传进 collector，正是 bridge 还在持端读端口的铁证。
           *   现在暂停 = 真关端口，恢复 = 重连（多花 ~100ms openNoReset，值）。
           */
          while (!stopped && paused) {
            await sleep(PUSH_INTERVAL_MS);
          }
          if (stopped) break;

          let path: string | null;
          try {
            path = await findBoard();
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            log.warn(`findBoard 异常：${msg}`);
            await sleep(RETRY_MS);
            continue;
          }

          if (!path) {
            if (!noBoardLogged) {
              log.info(`没找到板子（VID:PID = 1a86:7523），等待插入…`);
              noBoardLogged = true;
            }
            status = { status: 'waiting' };
            await sleep(RETRY_MS);
            continue;
          }

          // 找到了，重置标志，下次再丢时可以再报一次
          noBoardLogged = false;

          try {
            portOpen = true;
            status = { status: 'running', since: Date.now() };
            // shouldExit = stopped || paused：暂停也触发 runOnce 退出（关端口释放串口）。
            await runOnce(path, opts, () => stopped || paused, sleep);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            log.warn(`串口连接异常：${msg}`);
            if (msg.includes('Operation not permitted')) {
              log.warn(
                'macOS 权限问题（非代码问题）：「系统设置→隐私与安全性→完全磁盘访问权限」勾上 App 后完全重启',
              );
            } else if (msg.includes('Resource busy') || msg.includes('cannot open')) {
              log.warn(
                '串口被占用 —— pio device monitor 还开着？或 server 的串口桥接也在跑？解决：pkill -f "pio device monitor"',
              );
            }
            status = { status: 'waiting' };
          } finally {
            portOpen = false;
          }

          if (stopped) break;
          if (paused) {
            // runOnce 因暂停退出：端口已关闭，置 paused 状态，交给顶部 while(paused) 接住。
            status = { status: 'paused', since: Date.now() };
            log.info('串口已释放，可烧录固件');
          } else {
            // 意外断开（USB 拔了等）：短暂等一下重连。
            status = { status: 'waiting' };
            await sleep(RETRY_MS);
          }
        }
        log.info('串口桥接已停止');
      } finally {
        resolve();
      }
    })();
  });

  return {
    async stop(): Promise<void> {
      if (!stopped) {
        stopped = true;
        fireStop(); // 打断当前 sleep，让循环立即进入退出检查
      }
      // 等循环退出（runOnce 内 closePort 也会跑完）后再 resolve；
      // STOP_GRACE_MS 兜底防止 openNoReset 卡住等异常路径拖死宿主退出。
      await Promise.race([done, new Promise<void>((r) => setTimeout(r, STOP_GRACE_MS).unref?.())]);
    },
    pause(): void {
      if (stopped || paused) return;
      paused = true;
      // 状态先置 paused 给前端即时反馈；端口真正关闭要等 runOnce 退出（≤一个 fetch/sleep 周期）。
      // isSerialBusy 以 portOpen 为准：关闭前仍 true（拒绝烧录），关闭后 false（放行）。
      status = { status: 'paused', since: Date.now() };
      log.info('串口桥接已暂停');
      firePauseTick(); // 打断 runOnce 内的 sleep，让它尽快 shouldExit → closePort 释放串口
      resetPauseTick(); // 重建，供下次 pause/resume 触发
    },
    resume(): void {
      if (stopped || !paused) return;
      paused = false;
      status = { status: 'waiting' }; // 等外层重新 findBoard + openNoReset → running
      log.info('串口桥接已恢复推送');
      firePauseTick(); // 打断顶部 while(paused) hold，让外层继续找板子重连
      resetPauseTick();
    },
    state(): BridgeStatus {
      return status;
    },
    isSerialBusy(): boolean {
      // 串口是否被桥接物理占用 = 端口开着。
      // ★ 不用 && !paused：暂停期间 portOpen 已为 false（runOnce 退出关了端口），
      //   自然返回 false 放行烧录；暂停→关端口的过渡期 portOpen 仍 true，返回 true
      //   拒绝烧录（避免 esptool 与桥抢端口）。以「端口开没开」判断，杜绝
      //   「已暂停但端口没释放就放行」的竞态。
      return portOpen;
    },
  };
}
