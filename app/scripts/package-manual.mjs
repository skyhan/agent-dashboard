import { createReadStream, existsSync, lstatSync, statSync, realpathSync, readlinkSync, readFileSync, readdirSync,
  mkdirSync, mkdtempSync, copyFileSync, chmodSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP_NAME = 'Agent Dashboard Collector';
const BUNDLE_ID = 'io.github.skyhan.agent-dashboard';
const ENTRIES = [
  ['src/main/index.ts', 'main.cjs'], ['src/preload/index.ts', 'preload.cjs'],
  ['src/preload/tray.ts', 'tray-preload.cjs'], ['src/preload/pet.ts', 'pet-preload.cjs'],
];
const ASSETS = [['src/renderer', 'renderer'], ['../collector/public', 'public'], ['../server/public', 'server-public'],
  ['../server/public/session-view.js', 'renderer/session-view.js']];
const NATIVE_ROOTS = ['serialport'];
// .noindex 后缀让 Spotlight 跳过归档，系统「应用程序」列表不再把旧包算作重复安装。
const ARCHIVE_DIR = 'archive.noindex';
const DEFAULT_KEEP_ARCHIVES = 2;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function requirePath(path, directory = false) {
  const stat = statSync(path);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(`文件类型不符：${path}`);
  return path;
}

function json(path) { return JSON.parse(readFileSync(path, 'utf8')); }

function validateTemplate(path, root = realpathSync(path)) {
  const stat = lstatSync(path);
  if (!inside(root, realpathSync(path))) throw new Error(`Electron 模板链接越界：${path}`);
  if (stat.isSymbolicLink()) {
    // ditto 保留链接；绝对链接会仍然指向源模板，不能允许后续写入。
    if (isAbsolute(readlinkSync(path))) throw new Error(`Electron 模板含绝对链接：${path}`);
  } else if (stat.isDirectory()) {
    for (const name of readdirSync(path)) validateTemplate(join(path, name), root);
  } else if (!stat.isFile()) throw new Error(`Electron 模板含不支持的文件：${path}`);
}

function packageRoot(name, from, modulesRoot) {
  if (!PACKAGE_NAME.test(name)) throw new Error(`非法依赖名称：${name}`);
  const locations = createRequire(join(from, 'package.json')).resolve.paths(name) || [];
  for (const location of locations) {
    const candidate = join(location, name);
    if (!existsSync(join(candidate, 'package.json'))) continue;
    const real = realpathSync(candidate);
    if (!inside(modulesRoot, real)) throw new Error(`依赖不在本机 app/node_modules 内：${name}`);
    if (json(join(real, 'package.json')).name !== name) throw new Error(`依赖名称不匹配：${candidate}`);
    return real;
  }
  const error = new Error(`本地依赖缺失：${name}（引用方 ${from}）`);
  error.code = 'MODULE_NOT_FOUND';
  throw error;
}

/** 按实际 Node 解析位置建图；版本不同的同名包不能错误地合并。 */
export function dependencyGraph(appDir, roots = NATIVE_ROOTS, warn = console.warn) {
  const modulesRoot = realpathSync(join(appDir, 'node_modules'));
  const graph = new Map();
  const visit = source => {
    if (graph.has(source)) return graph.get(source);
    const pkg = json(join(source, 'package.json'));
    const node = { source, pkg, edges: [] };
    graph.set(source, node);
    const optional = pkg.optionalDependencies || {};
    const peers = pkg.peerDependencies || {};
    const peerMeta = pkg.peerDependenciesMeta || {};
    const names = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(optional), ...Object.keys(peers), ...Object.keys(peerMeta)]);
    for (const name of [...names].sort()) {
      const required = Object.hasOwn(pkg.dependencies || {}, name) && !Object.hasOwn(optional, name)
        || Object.hasOwn(peers, name) && peerMeta[name]?.optional !== true;
      let dependency;
      try { dependency = packageRoot(name, source, modulesRoot); }
      catch (error) {
        if (required || error.code !== 'MODULE_NOT_FOUND') throw error;
        warn(`跳过未安装的可选依赖：${pkg.name} → ${name}`);
        continue;
      }
      node.edges.push({ name, node: visit(dependency) });
    }
    return node;
  };
  const rootNodes = roots.map(name => ({ name, node: visit(packageRoot(name, appDir, modulesRoot)) }));
  return { graph, roots: rootNodes };
}

export function allowedPayload(name) {
  return !name.startsWith('.') && !/^(?:skills?|node_modules|tests?|__tests__|__mocks__|coverage|logs?|pet-preview-data|preview-data)$/i.test(name)
    && !/(?:\.map|\.log|\.tsbuildinfo)$/i.test(name)
    && !/(?:^|[._-])(?:test|spec)(?:[._-]|$)/i.test(name);
}

/** 应用资源和依赖解引用软链，但拒绝跳出源目录或形成环的链接。 */
export function copyPayload(source, target, allowed = allowedPayload, root = realpathSync(source), ancestors = new Set()) {
  const real = realpathSync(source);
  if (!inside(root, real)) throw new Error(`源链接越界：${source}`);
  const stat = statSync(real);
  if (stat.isDirectory()) {
    if (ancestors.has(real)) throw new Error(`源链接形成环：${source}`);
    const branch = new Set(ancestors).add(real);
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(real).sort()) {
      if (allowed(name)) copyPayload(join(real, name), join(target, name), allowed, root, branch);
    }
  } else if (stat.isFile()) {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(real, target);
    chmodSync(target, stat.mode & 0o777);
  } else throw new Error(`不支持的源文件类型：${source}`);
}

export function stageDependencies(plan, staging) {
  // 每个分支保留自己的闭包，祖先中已存在的同一实际包可直接按 Node 规则解析。
  const install = (edge, destination, ancestors) => {
    const existing = ancestors.get(edge.name);
    if (existing?.source === edge.node.source) return;
    if ([...ancestors.values()].some(node => node.source === edge.node.source)) throw new Error(`无法安全展开依赖环：${edge.name}`);
    const target = join(destination, 'node_modules', edge.name);
    copyPayload(edge.node.source, target);
    const branch = new Map(ancestors).set(edge.name, edge.node);
    for (const child of edge.node.edges) install(child, target, branch);
  };
  for (const root of plan.roots) install(root, staging, new Map());
}

/** 只逐个 unlink 本次 staging 内的文件；不跟随链接，不删除目录。 */
export function clearStagingFiles(path, root = path) {
  if (!inside(root, path)) throw new Error(`清理路径越界：${path}`);
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) clearStagingFiles(join(path, name), root);
  } else if (path !== root) unlinkSync(path);
  else throw new Error(`拒绝清理非目录 staging：${path}`);
}

function run(command, args, cwd, extraEnv = {}) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, ...extraEnv } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`命令失败：${command}（${result.status ?? result.signal}）`);
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** PACKAGE_KEEP_ARCHIVES 为非负整数；非法值回落默认，不让打包因配置失败。 */
export function archiveKeep(value = process.env.PACKAGE_KEEP_ARCHIVES, warn = console.warn) {
  if (value === undefined || value === '') return DEFAULT_KEEP_ARCHIVES;
  if (/^\d+$/.test(value)) return Number(value);
  warn(`PACKAGE_KEEP_ARCHIVES 无效（${value}），按默认保留 ${DEFAULT_KEEP_ARCHIVES} 份`);
  return DEFAULT_KEEP_ARCHIVES;
}

function previousVersion(target) {
  try {
    const version = json(join(target, 'latest.json')).version;
    if (typeof version === 'string' && /^[0-9A-Za-z.-]+$/.test(version)) return version;
  } catch { /* 旧产物缺清单时只用随机后缀区分 */ }
  return 'unknown';
}

/** 移进当前用户废纸篓（可恢复），不做任何删除；重名时追加序号。 */
export function moveToTrash(path, trashDir = join(homedir(), '.Trash')) {
  const name = basename(path);
  let destination = join(trashDir, name);
  for (let n = 2; existsSync(destination); n++) destination = join(trashDir, `${name} ${n}`);
  renameSync(path, destination);
  return destination;
}

/** 归档只保留最新 keep 份，超出的移进废纸篓；失败只警告，打包结果不受影响。 */
export function pruneArchives(releaseDir, keep, trash = moveToTrash, warn = console.warn) {
  const root = join(releaseDir, ARCHIVE_DIR);
  if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return [];
  const entries = readdirSync(root).filter(name => !name.startsWith('.')).map(name => join(root, name))
    .filter(path => { const stat = lstatSync(path); return stat.isDirectory() && !stat.isSymbolicLink(); })
    .map(path => ({ path, time: lstatSync(path).birthtimeMs }))
    .sort((a, b) => b.time - a.time || (a.path < b.path ? 1 : -1));
  const moved = [];
  for (const { path } of entries.slice(keep)) {
    try { moved.push({ path, destination: trash(path) }); }
    catch (error) { warn(`旧归档未能移进废纸篓，已原样保留：${path}（${error.message}）`); }
  }
  return moved;
}

/** 构建失败时不触碰旧发布目录；成功后才无损换位。 */
export function promoteRelease(candidate, releaseDir) {
  const target = join(releaseDir, 'mac-arm64');
  let archive;
  let previous = false;
  try { lstatSync(target); previous = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous) {
    const archiveRoot = join(releaseDir, ARCHIVE_DIR);
    mkdirSync(archiveRoot, { recursive: true });
    const reservation = mkdtempSync(join(archiveRoot, `${previousVersion(target)}-`));
    archive = join(reservation, 'mac-arm64');
    renameSync(target, archive);
  }
  try { renameSync(candidate, target); }
  catch (error) {
    if (archive) renameSync(archive, target);
    throw error;
  }
  return { target, archive };
}

export async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('此入口仅支持本机 macOS arm64 打包。');
  const appDir = realpathSync(APP_DIR);
  const localRequire = createRequire(join(appDir, 'package.json'));
  const modulesRoot = realpathSync(join(appDir, 'node_modules'));
  const pkg = json(join(appDir, 'package.json'));
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) throw new Error('package.json 版本无效。');
  for (const name of ['esbuild', '@electron/asar', 'electron']) packageRoot(name, appDir, modulesRoot);
  const esbuild = localRequire('esbuild');
  const asar = localRequire('@electron/asar');
  if (typeof esbuild.build !== 'function' || typeof asar.createPackageWithOptions !== 'function'
    || typeof asar.getRawHeader !== 'function') throw new Error('本地构建工具 API 缺失。');
  const template = requirePath(join(packageRoot('electron', appDir, modulesRoot), 'dist/Electron.app'), true);
  for (const path of ['Contents/Info.plist', 'Contents/MacOS/Electron']) requirePath(join(template, path));
  requirePath(join(template, 'Contents/Frameworks/Electron Framework.framework'), true);
  validateTemplate(template);
  const icon = requirePath(join(appDir, 'build/icon.icns'));
  const reporter = requirePath(join(appDir, '../scripts/report-event.sh'));
  const pi = requirePath(join(appDir, '../collector/assets/pi-extension.ts'));
  for (const [source] of ENTRIES) requirePath(join(appDir, source));
  for (const [source] of ASSETS) requirePath(join(appDir, source), !source.endsWith('.js'));
  for (const command of ['/usr/bin/ditto', '/usr/bin/codesign', '/usr/bin/plutil', '/usr/bin/lipo']) requirePath(command);
  const plan = dependencyGraph(appDir);
  const bindings = [...plan.graph.values()].find(node => node.pkg.name === '@serialport/bindings-cpp');
  if (!bindings) throw new Error('缺少 serialport 原生 binding 依赖。');
  const native = requirePath(join(bindings.source, 'prebuilds/darwin-x64+arm64/@serialport+bindings-cpp.node'));
  run('/usr/bin/lipo', [join(template, 'Contents/MacOS/Electron'), '-verify_arch', 'arm64'], appDir);
  run('/usr/bin/lipo', [native, '-verify_arch', 'arm64'], appDir);

  const releaseDir = join(appDir, 'release');
  // 不让已有 release 软链把产物导向工作区外。
  if (existsSync(releaseDir) && (lstatSync(releaseDir).isSymbolicLink() || !statSync(releaseDir).isDirectory())) throw new Error('release 必须是本地真实目录。');
  mkdirSync(releaseDir, { recursive: true });
  const work = mkdtempSync(join(releaseDir, '.package-staging-'));
  const candidate = mkdtempSync(join(releaseDir, '.mac-arm64-next-'));
  const staging = join(work, 'app');
  const dist = join(staging, 'dist');
  const tmp = join(work, 'tmp');
  mkdirSync(tmp, { recursive: true });
  console.log(`打包暂存：${work}`);
  console.log(`本地依赖闭包：${plan.graph.size} 个实际包`);
  try {
    console.log('构建白名单入口（仅写入 release，关闭 source maps）');
    await Promise.all(ENTRIES.map(([entry, output]) => esbuild.build({
      absWorkingDir: appDir, entryPoints: [entry], outfile: join(dist, output),
      bundle: true, platform: 'node', target: 'node22', format: 'cjs', sourcemap: false,
      external: ['node:*', 'electron', 'serialport', '@serialport/*'], logLevel: 'info',
    })));
    for (const [source, output] of ASSETS) copyPayload(join(appDir, source), join(dist, output));
    for (const [, output] of ENTRIES) requirePath(join(dist, output));
    writeFileSync(join(staging, 'package.json'), JSON.stringify({
      name: pkg.name, version: pkg.version, private: true, type: 'module', main: 'dist/main.cjs',
      description: pkg.description, dependencies: Object.fromEntries(plan.roots.map(({ name, node }) => [name, node.pkg.version])),
    }, null, 2) + '\n');
    stageDependencies(plan, staging);

    const bundle = join(candidate, `${APP_NAME}.app`);
    const resources = join(bundle, 'Contents/Resources');
    const env = { TMPDIR: tmp, TMP: tmp, TEMP: tmp };
    // ditto 保持 Electron Framework 的内部相对软链及完整 bundle 元数据。
    run('/usr/bin/ditto', [template, bundle], appDir, env);
    const defaultArchive = join(resources, 'default_app.asar');
    if (existsSync(defaultArchive)) unlinkSync(defaultArchive);
    await asar.createPackageWithOptions(staging, join(resources, 'app.asar'), {
      unpack: '*.node', unpackDir: '**/node_modules/@serialport/bindings-cpp',
    });
    copyFileSync(reporter, join(resources, 'report-event.sh'));
    chmodSync(join(resources, 'report-event.sh'), 0o755);
    copyFileSync(pi, join(resources, 'pi-extension.ts'));
    copyFileSync(icon, join(resources, 'electron.icns'));
    const plist = join(bundle, 'Contents/Info.plist');
    const fields = { CFBundleIdentifier: BUNDLE_ID, CFBundleName: APP_NAME, CFBundleDisplayName: APP_NAME,
      CFBundleShortVersionString: pkg.version, CFBundleVersion: pkg.version, CFBundleIconFile: 'electron.icns', LSUIElement: true,
      ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256',
        hash: createHash('sha256').update(asar.getRawHeader(join(resources, 'app.asar')).headerString).digest('hex') } },
    };
    // -replace 对不存在的顶层键也可写入，不依赖模板是否已有 LSUIElement。
    for (const [key, value] of Object.entries(fields)) run('/usr/bin/plutil', ['-replace', key, '-json', JSON.stringify(value), plist], appDir, env);
    run('/usr/bin/plutil', ['-lint', plist], appDir, env);
    run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', bundle], appDir, env);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', bundle], appDir, env);

    const zipName = `Agent-Dashboard-Collector-${pkg.version}.zip`;
    const zipPath = join(candidate, zipName);
    run('/usr/bin/ditto', ['-c', '-k', '--keepParent', bundle, zipPath], appDir, env);
    const manifest = { version: pkg.version, zipName, sha256: await sha256(zipPath),
      pubDate: new Date().toISOString(), notes: process.env.RELEASE_NOTES || '' };
    writeFileSync(join(candidate, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
    clearStagingFiles(work);
    const promoted = promoteRelease(candidate, releaseDir);
    if (promoted.archive) console.log(`旧产物已归档：${promoted.archive}`);
    const keep = archiveKeep();
    for (const { path, destination } of pruneArchives(releaseDir, keep)) console.log(`超出保留数（${keep}）的旧归档已移进废纸篓：${path} → ${destination}`);
    console.log(`打包完成：${join(promoted.target, `${APP_NAME}.app`)}`);
    console.log(`更新包：${join(promoted.target, zipName)}`);
    console.log(`清单：${join(promoted.target, 'latest.json')}`);
    console.log(`SHA-256：${manifest.sha256}`);
    try { console.log(`暂存空目录已移进废纸篓：${moveToTrash(work)}`); }
    catch (error) { console.warn(`暂存文件已逐个清理，空目录保留：${work}（${error.message}）`); }
  } catch (error) {
    console.error(`打包未完成；保留现场：${work}，${candidate}`);
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(`打包失败：${error.message}`); process.exitCode = 1; });
}
