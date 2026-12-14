/**
 * 串口链路的公共部分：设备发现 + 「不复位」的打开方式。
 *
 * ★ 本文件从 server/src/serial/port.ts 原样迁移而来（串口桥迁入 collector，
 *   见 docs/CLOUD-MIGRATION-PLAN.md 阶段 3）。DTR/RTS 那套硬件讲究是
 *   踩坑验证出来的，原样保留、不改动逻辑，只更新文件头注释。
 *
 * ★ 这个文件存在的唯一理由是 DTR/RTS 那个坑。
 *   打开串口本身是一行代码的事，但【打开时不把板子搞重启】需要讲究，
 *   而这个讲究在探针和桥接里都要用，所以抽出来只写一遍。
 */

import { SerialPort } from 'serialport';

/**
 * CH340 的厂商/产品编号（南京沁恒 CH340，本板的 USB-转-串口 芯片）。
 *
 * ★ 为什么按 VID/PID 找而不是写死 /dev/cu.usbserial-1420：
 *   路径尾巴那个「1420」是 macOS 按【插在哪个口、第几个插上去】临时编的号，
 *   换个 USB 口、重启电脑、或先插了别的串口设备，这个数字就变。
 *   写死路径的脚本迟早会在某天报「设备不存在」，而且极难联想到原因。
 *   VID/PID 焊死在芯片里，永远不变。
 *
 * ⚠️ 局限：它认的是「某块 CH340 板子」而不是「你这块」。
 *    同时插两块 CYD 会认到第一块。目前只有一块，不处理。
 */
const CH340_VID = '1a86';
const CH340_PID = '7523';

/** 波特率。与 platformio.ini 的 monitor_speed 保持一致。 */
export const BAUD = 115200;

/**
 * 找到板子的串口路径。
 *
 * @returns 设备路径；没找到返回 null（调用方决定是报错还是重试）
 */
export async function findBoard(): Promise<string | null> {
  const ports = await SerialPort.list();
  const hit = ports.find(
    (p) =>
      p.vendorId?.toLowerCase() === CH340_VID &&
      p.productId?.toLowerCase() === CH340_PID,
  );
  if (!hit) return null;

  /*
   * ★ macOS 的同一个串口有两个设备节点，要挑对：
   *     /dev/tty.xxx —— 「呼入」节点，open() 会阻塞着等 DCD 载波信号
   *     /dev/cu.xxx  —— 「呼出」节点（callout），我们主动连设备就该用这个
   *   serialport 的 list() 返回的是 tty 那个，直接拿来用在某些场景会卡住。
   *   两者指向同一硬件，换个前缀即可。
   */
  return hit.path.replace('/dev/tty.', '/dev/cu.');
}

/**
 * 打开串口，且【不让板子重启】。
 *
 * ★★ 这是整个串口方案唯一有硬件门槛的地方，展开讲清楚：
 *
 * CH340 的 DTR 接在 ESP32 的 GPIO0 上，RTS 接在 EN（复位脚）上。
 * 这是【有意的设计】—— 烧录工具正是靠软件拉这两根线，
 * 模拟出「按住 BOOT 再点 RST」的物理按键动作，才实现了插着线就能刷固件。
 *
 * 但这两根线【不区分意图】：操作系统和串口库出于历史惯例，
 * 打开端口时默认就会置位 DTR/RTS。烧录工具这么干是故意的，
 * 而我们只想读写数据 —— 板子却会当场重启。
 *
 * 逃生口在于电路里夹了两级三极管，它们【看的是两根线的"差异"而非电平】：
 *
 *     DTR 与 RTS 不一致  →  有差异  →  触发复位 / 进烧录模式
 *     DTR 与 RTS 一致    →  无差异  →  芯片完全无感   ← 我们要的
 *
 * 所以做法是：autoOpen:false 先别急着开，等我们把两根线设成【相同值】
 * 再手动 open()。烧录工具制造差异，我们保持一致，各取所需。
 *
 * hupcl（hang up on close）是「关闭端口时拉一下复位」的老 Unix 规矩，
 * 不关掉的话脚本每次退出都会把板子重启一遍。
 */
export async function openNoReset(path: string): Promise<SerialPort> {
  const port = new SerialPort({
    path,
    baudRate: BAUD,
    autoOpen: false, // ← 手动开，好在 open 前后控制 DTR/RTS
    hupcl: false, // ← 关闭时不复位
  });

  await new Promise<void>((resolve, reject) => {
    port.open((err) => (err ? reject(err) : resolve()));
  });

  // 两根线设成相同值（都 false）→ 电路看不到差异 → 板子无感。
  await new Promise<void>((resolve, reject) => {
    port.set({ dtr: false, rts: false }, (err) =>
      err ? reject(err) : resolve(),
    );
  });

  return port;
}
