/**
 * 判断是否运行在开发态（用 electron 命令行从源码启动）。
 *
 * ⚠️ 不能用 app.isPackaged 判定 dev：package-manual.sh 的打包方式是直接 cp dev
 * Electron.app 模板再塞 app.asar，Electron 运行时对这种 .app 即便从 app.asar
 * 双击启动（appPath 指向 app.asar、resourcesPath / execPath 都在 .app 内、argv
 * 无任何 dev 参数），仍把 isPackaged 判成 false。这会让自动换装的 if(!isPackaged)
 * 门禁永久生效，所有机器都升不动（0.1.1→0.1.3、0.1.3→0.1.4 全部失败）。
 *
 * 改用 dev 的可靠特征：
 *   - electron 命令行启动时 process.defaultApp 为 true
 *   - 或 execPath 指向 node_modules 的 Electron 模板
 */
export function isDevMode(): boolean {
  return (
    process.defaultApp === true ||
    process.execPath.includes('node_modules/electron/dist/Electron.app')
  );
}
