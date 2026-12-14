/**
 * 路径解析辅助 —— 兼容三种宿主：tsx(ESM)、esbuild CJS bundle(electron)、纯 ESM。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 问题背景：本仓 collector 源码会被 esbuild 打成【单个 CJS bundle】
 *   （app/esbuild.config.mjs，format:'cjs'）塞进 Electron 主进程。
 *   源码里 `fileURLToPath(new URL(rel, import.meta.url))` 这种 ESM 写法
 *   在 CJS bundle 里【取不到值】：esbuild 把 import.meta.url 编译成空对象
 *   （见构建告警 `"import.meta" is not available with the "cjs" output
 *   format and will be empty`），于是 `new URL(rel, undefined)` 抛
 *   `TypeError: Invalid URL`，把 Electron 主进程启动带走。
 *
 * ★ 解法：moduleDir() 按宿主取 __dirname 或 import.meta.url：
 *   · CJS bundle：Node 给每个 CJS 模块【局部注入】__dirname（= bundle 所在 app/dist/）；
 *   · tsx / 纯 ESM：__dirname 不注入，改用 import.meta.url。
 *
 * ★★ 关键坑（踩过三次）：
 *   1. __dirname 是【模块局部变量】，不是 globalThis 属性！`globalThis.__dirname` 永远是
 *      undefined。用 globalThis 取在 CJS bundle 里拿不到值，看似「兜底生效」实则失效。
 *   2. `new Function('return __dirname')()` 也拿不到——new Function 创建的函数有自己作用域，
 *      不继承外层 CJS 模块包裹函数注入的 __dirname。
 *   3. 裸 __dirname 在 ESM（tsx）下是【未声明变量】，直接写会 ReferenceError。
 *   解：用 `typeof __dirname !== 'undefined' ? __dirname : null`——
 *     · CJS bundle：esbuild 原样保留裸 __dirname，运行时 Node 注入模块局部值 ✓
 *     · ESM/tsx：typeof 对未声明变量返回 'undefined'（不抛），走 import.meta.url 兜底 ✓
 *     · typecheck：@types/node 全局声明 __dirname，typeof 判断合法通过 ✓
 *     用 @ts-ignore 抑制「裸 __dirname 引用」的潜在提示（必要时）。
 * ════════════════════════════════════════════════════════════════════════
 */

import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, resolve } from 'node:path';
import { existsSync } from 'node:fs';

/**
 * 当前文件所在目录。
 * CJS bundle 有 __dirname 直接用；tsx/纯 ESM 退 import.meta.url。
 * 返回 null（而非抛）—— resolveDir 会容错退回候选路径 / env。
 */
function getCjsDirname(): string | null {
  try {
    // typeof 对未声明变量返回 'undefined' 不抛错（ESM 安全）；裸引用仅 CJS 有效。
    // esbuild 在 CJS bundle 里原样保留裸 __dirname，运行时由 Node 注入模块局部值。
    // @ts-ignore —— ESM 下 __dirname 未声明，但 typeof 形式不实际执行引用，运行时安全。
    if (typeof __dirname !== 'undefined') {
      // @ts-ignore —— 同上，仅在 CJS 分支才会实际取值
      return __dirname as string;
    }
  } catch {
    /* ESM 下 __dirname 未声明，理论上 typeof 不抛，这里双保险 */
  }
  return null;
}

export function moduleDir(): string {
  // 优先 CJS __dirname（模块局部变量）。
  const cjs = getCjsDirname();
  if (cjs) return cjs;
  // tsx / 纯 ESM 退 import.meta.url。
  if (typeof import.meta !== 'undefined' && import.meta.url) {
    return dirname(fileURLToPath(import.meta.url));
  }
  throw new Error('moduleDir() 无法解析当前目录：宿主既无 __dirname 也无 import.meta.url');
}

/**
 * 在候选相对路径里找第一个真实存在的目录。
 *
 * 不同宿主下「当前文件」的位置不同，导致同一个目标目录的相对偏移不同，
 * 所以传一组候选，按命中顺序取。优先用环境变量给的绝对路径覆盖。
 *
 * @param envKey   环境变量名；设了且指向真实目录则直接用（打包后手动指路用）
 * @param cands    候选相对路径（相对 moduleDir()），按「tsx → bundle」顺序排
 * @returns        第一个存在的目录；都没有则 null（调用方自行报错）
 */
export function resolveDir(envKey: string, cands: string[]): string | null {
  const env = process.env[envKey];
  if (env && isAbsolute(env) && existsSync(env)) return env;

  let base: string;
  try {
    base = moduleDir();
  } catch {
    // 连 moduleDir 都解析不了（极端宿主），只剩 env 这条路；env 没命中就 null。
    return null;
  }
  for (const c of cands) {
    const p = resolve(base, c);
    if (existsSync(p)) return p;
  }
  return null;
}
