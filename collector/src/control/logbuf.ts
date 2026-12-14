/**
 * 带上限的日志缓冲 + 订阅分发。
 *
 * 桥接进程和烧录任务都会产出【无上限增长】的输出流，而控制台要能
 * 「打开页面就看到刚才发生了什么」，所以必须在服务端留一份。
 *
 * ★ 为什么必须有上限：
 *   桥接进程是常驻的，它会把板子的心跳日志（每 10 秒一行）透传出来，
 *   再加上自己每 15 帧一行的推送统计。一天下来上万行。
 *   无上限数组 = 一个慢速内存泄漏，跑一周把服务端吃穷。
 *   环形裁剪后内存恒定在「行数 × 平均行长」，可预测。
 *
 * ★ 为什么日志要带 seq（自增序号）而不只是时间戳：
 *   前端 SSE 断线重连后要问「我上次看到第几行」。用时间戳做游标在
 *   同毫秒多行时会重复或丢行，自增序号没有这个歧义。
 */

/** 单行日志。 */
export interface LogLine {
  /** 全局自增序号，前端断线重连时作为游标 */
  seq: number;
  /** Unix 毫秒 */
  ts: number;
  /**
   * 通道。stderr 单独标出来是因为 pio 把编译进度也写 stderr，
   * 前端不该把它一律标红，但仍要能区分。
   */
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

type Listener = (line: LogLine) => void;

/**
 * 保留行数上限。
 *
 * 800 行的依据：pio 一次 upload 的完整输出约 60~120 行，erase 约 20 行，
 * 桥接稳定后每分钟约 6 行。800 行足够覆盖「一次完整烧录 + 前后文」，
 * 按平均 120 字节/行算约 96KB，内存代价可忽略。
 */
const MAX_LINES = 800;

export class LogBuffer {
  private lines: LogLine[] = [];
  private seq = 0;
  private listeners = new Set<Listener>();

  /**
   * 追加一行（或多行）。
   *
   * ⚠️ 入参可能是【任意切分的 chunk】而不是完整行 —— 子进程的 stdout
   *    是字节流，一次 data 事件可能给半行、也可能给三行半。
   *    行的重组由调用方（procLines）负责，这里只接完整行。
   */
  push(stream: LogLine['stream'], text: string): LogLine {
    const line: LogLine = { seq: ++this.seq, ts: Date.now(), stream, text };
    this.lines.push(line);

    // 环形裁剪：超了就从头砍。用 splice 而不是 shift 循环，
    // 避免一次追加多行时反复搬移数组。
    if (this.lines.length > MAX_LINES) {
      this.lines.splice(0, this.lines.length - MAX_LINES);
    }

    // 分发给订阅者。单个订阅者抛异常不能影响其他订阅者
    // （SSE 连接断开时 write 会抛，这在正常关页面时每次都会发生）。
    for (const fn of this.listeners) {
      try {
        fn(line);
      } catch {
        /* 连接已断，由各自的 close 处理器负责清理 */
      }
    }
    return line;
  }

  /** 取最近 n 行；afterSeq 用于断线重连时只取增量。 */
  tail(n = 200, afterSeq?: number): LogLine[] {
    const src =
      afterSeq === undefined ? this.lines : this.lines.filter((l) => l.seq > afterSeq);
    return src.slice(-n);
  }

  /** 当前最大序号，供前端记录游标。 */
  lastSeq(): number {
    return this.seq;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * 清空历史，但【不重置 seq】。
   *
   * ★ seq 必须保持单调：前端可能正拿着 seq=500 的游标，
   *   若清空后从 0 重新计数，那些行会被判定为「已看过」而永远不显示。
   */
  clear(): void {
    this.lines = [];
  }
}

/**
 * 把子进程的字节流切成完整行再喂给 LogBuffer。
 *
 * ★ 为什么需要这个：spawn 出来的 stdout 是【字节流不是行流】。
 *   直接 `buf.toString()` 当一行推进去，会得到「半行」和「三行挤在一起」
 *   混杂的结果，前端渲染出来是乱的。
 *   经典做法是留住最后一个不完整的片段，等下一个 chunk 拼上。
 *
 * @returns 一个 flush 函数，进程退出时调用，把残留的最后半行吐出来
 *          （很多程序最后一行不带换行符，不 flush 就永远丢失）
 */
export function procLines(
  buf: LogBuffer,
  stream: 'stdout' | 'stderr',
): { feed: (chunk: Buffer) => void; flush: () => void } {
  let pending = '';

  return {
    feed(chunk: Buffer): void {
      pending += chunk.toString('utf8');
      const parts = pending.split('\n');
      pending = parts.pop() ?? '';
      for (const p of parts) {
        const t = p.replace(/\r$/, '');
        // pio 用 \r 做同行进度刷新，会产生大量空行，滤掉
        if (t.trim()) buf.push(stream, t);
      }
    },
    flush(): void {
      const t = pending.replace(/\r$/, '').trim();
      if (t) buf.push(stream, t);
      pending = '';
    },
  };
}
