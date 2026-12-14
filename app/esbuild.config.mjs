// esbuild 构建脚本：把 Electron 主进程 + preload 打成 CJS bundle。
//
// 主进程 bundle 把 collector/src/ 与 shared/ 全部 inline 进 dist/main.cjs。
// 打包后的 app 靠这一个文件 + renderer 静态资源 + node_modules 里的原生模块。
// 两种东西不能 inline：
//   · node:sqlite / node:fs 等 Node 内置模块 → 走运行时提供（node:* 前缀）
//   · electron → 由 Electron 框架运行时注入
//   · serialport / @serialport/* → 原生模块（.node 二进制），inline 进 bundle 后
//     __dirname 指向 dist/、node-gyp-build 找不到 .node，运行时 dlopen 必崩。
//     必须 external + electron-builder asarUnpack 解包，见 electron-builder.json。
// fastify 是纯 JS，会被正常 inline 进 bundle。
//
// 运行：`node esbuild.config.mjs`（dev/package 脚本都先调它）

import { build } from 'esbuild';
import { cpSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

if (process.argv.includes('--viewer')) {
  const { buildViewer } = await import('./scripts/package-windows.mjs');
  await buildViewer();
} else {
// Entry outputs are overwritten; keep other local preview artifacts intact.
mkdirSync(join(__dirname, 'dist'), { recursive: true });

const shared = {
  absWorkingDir: __dirname,
  bundle: true,
  platform: 'node',
  target: 'node22', // Electron 43 的内嵌 Node 主版本
  format: 'cjs',
  sourcemap: true,
  // 不能 inline 的三类依赖：
  //   · node:* → Node 内置模块，运行时提供
  //   · electron → 框架运行时注入
  //   · serialport / @serialport/* → 原生模块（.node 二进制），inline 后
  //     node-gyp-build 找不到 .node 会 dlopen 失败，必须 external + asarUnpack。
  //     esbuild 的 external 只接受字符串（regex 是 plugin onResolve 才用的），
  //     用通配串 @serialport/* 覆盖所有子包（bindings-cpp 等）。
  external: ['node:*', 'electron', 'serialport', '@serialport/*'],
  logLevel: 'info',
};

await Promise.all([
  build({
    ...shared,
    entryPoints: ['src/main/index.ts'],
    outfile: 'dist/main.cjs',
  }),
  build({
    ...shared,
    entryPoints: ['src/preload/index.ts'],
    outfile: 'dist/preload.cjs',
  }),
  build({
    ...shared,
    entryPoints: ['src/preload/tray.ts'],
    outfile: 'dist/tray-preload.cjs',
  }),
  build({
    ...shared,
    entryPoints: ['src/preload/pet.ts'],
    outfile: 'dist/pet-preload.cjs',
  }),
]);

// 复制 renderer 静态资源（纯 HTML，无需 bundle）
cpSync(join(__dirname, 'src', 'renderer'), join(__dirname, 'dist', 'renderer'), {
  recursive: true,
});
copyFileSync(join(__dirname, '../server/public/session-view.js'), join(__dirname, 'dist/renderer/session-view.js'));

// 复制 collector/public（设备管理页 control.html）到 dist/public。
// collector 的 http server 用 fastify-static 从这里发 /control 页；
// paths.resolveDir 在 bundle 模式下按 'public' 候选命中 dist/public（见 paths.ts）。
// 源在 collector/public、bundle 在 app/dist，相对位置不同，靠复制对齐。
const collectorPublic = join(__dirname, '..', 'collector', 'public');
cpSync(collectorPublic, join(__dirname, 'dist', 'public'), { recursive: true });

// 复制 server/public（模拟器 index.html）到 dist/server-public。
// 进程内本地兜底 server 用 fastify-static 从这里发模拟器页；
// server-manager.ts 的 staticRoot = join(__dirname, 'server-public') 命中这里。
const serverPublic = join(__dirname, '..', 'server', 'public');
cpSync(serverPublic, join(__dirname, 'dist', 'server-public'), { recursive: true });

console.log('✅ 构建完成：dist/main.cjs + dist/preload.cjs + dist/tray-preload.cjs + dist/pet-preload.cjs + dist/renderer/ + dist/public/ + dist/server-public/');
}
