// 定位「DSH 安装」及它的 node_modules —— 供仓库脚本加载 DSH 自身模块做校验。
//
// 2026-10-26（0.2.1-rc.3 适配）为什么要重写
// ------------------------------------------
// rc.3 起 @deepseek-ai/* 全部打进 `<安装目录>/resources/app.asar`，磁盘上没有
// 可读副本，profile 的 node_modules 也不再包含它们。旧实现靠「profile 里能
// resolve 到 js-yaml」反推 node_modules，升级后会指向 profile/node_modules ⇒
// 扫描到 0 个包、把 46 个真名字报成「假名」、verify:persona 直接
// ERR_MODULE_NOT_FOUND。误判方向很危险：会逼人删掉真的守卫名单。
//
// 现在的顺序（先绑定真实安装，再谈模块能不能读）：
//   1. DSH_INSTALL_MODULES / DSH_MODULES（显式覆盖；应指向 <DSH 安装>/node_modules
//      或 asar 里的同一路径，即 …/app.asar/dsh/node_modules）
//   2. DSH_INSTALL_HOME（显式安装目录，须含 resources/app.asar）
//   3. Windows 注册表 Uninstall 项：DisplayName ~ 'DeepSeek Harness' 的 InstallLocation
//      （HKCU 优先——electron-builder 的按用户安装写在这里；再 HKLM / WOW6432Node）
//   4. 常见安装位置：%ProgramFiles%\DeepSeekHarness、%LOCALAPPDATA%\Programs\DeepSeekHarness
//   5. 旧兜底：profile package.json 反查（只有**真能读到核心包**时才认）
//
// 拿到目录后必须能读到核心包（DSH_CORE_PACKAGES），否则抛「无法核验」。
// asar 里的路径普通 Node 读不了 —— 那不是「缺包」，是「需要换运行时」：
// ensureElectronRuntime() 会用 DSH 自带 Electron（ELECTRON_RUN_AS_NODE=1）重跑
// 当前脚本；Electron 的 fs 打补丁能直接读 asar（已实测：readdir 307 个包、
// require/import 均可用）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 认为「这是 DSH 的 node_modules」必须能读到的包。 */
export const DSH_CORE_PACKAGES = [
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-system-prompt',
  'js-yaml',
];

/** 供 asar 扫描子进程识别「已经在 Electron 里跑」的标记，防无限重入。 */
const REEXEC_FLAG = 'DSH_ELECTRON_REEXEC';

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/** 路径是否落在 asar 归档里（Electron 的虚拟目录，普通 Node 不可读）。 */
export function isAsarPath(p) {
  return /(^|[\\/])app\.asar([\\/]|$)/i.test(String(p ?? ''));
}

/** 当前进程是不是 DSH 自带的 Electron 运行时（不是系统 node）。 */
export function isElectronRuntime() {
  return Boolean(process.versions.electron);
}

function hasCorePackage(nodeModulesDir, name) {
  try {
    return fs.existsSync(path.join(nodeModulesDir, name, 'package.json'));
  } catch {
    return false;
  }
}

/** 目录里能读到的核心包清单（asar 在纯 Node 下会返回空，属预期）。 */
export function readableCorePackages(nodeModulesDir) {
  return DSH_CORE_PACKAGES.filter((name) => hasCorePackage(nodeModulesDir, name));
}

/** 安装目录是否真的是 DSH 安装（看磁盘上那个 asar 文件，普通 Node 也能 stat）。 */
function looksLikeDshInstall(dir) {
  if (!dir) return false;
  try {
    return fs.existsSync(path.join(dir, 'resources', 'app.asar'));
  } catch {
    return false;
  }
}

/** Windows 注册表：按用户安装优先。失败一律返回 null（不阻塞其它来源）。 */
function registryInstallLocation() {
  if (process.platform !== 'win32') return null;
  const script = [
    "$ErrorActionPreference='SilentlyContinue';",
    "@('HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*') |",
    ' ForEach-Object { Get-ItemProperty $_ } |',
    " Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } |",
    ' Select-Object -First 1 -ExpandProperty InstallLocation',
  ].join(' ');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 20_000, windowsHide: true,
    });
    const line = String(out).split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return line || null;
  } catch {
    return null;
  }
}

function envInstallCandidates() {
  return [process.env.DSH_INSTALL_HOME].filter(Boolean);
}

function wellKnownCandidates() {
  if (process.platform !== 'win32') return [];
  const out = [];
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (base) out.push(path.join(base, 'DeepSeekHarness'));
  }
  if (process.env.LOCALAPPDATA) out.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeekHarness'));
  return out;
}

let cachedInstall;

/**
 * 找到 DSH 安装目录；找不到返回 null（由调用方决定是报错还是降级）。
 * @returns {string | null}
 */
export function findDshInstall() {
  if (cachedInstall !== undefined) return cachedInstall;

  const tried = [];
  const test = (dir, source) => {
    if (!dir) return null;
    tried.push(`${dir}（${source}）`);
    return looksLikeDshInstall(dir) ? dir : null;
  };

  // 1~2. 显式覆盖
  let hit = test(process.env.DSH_INSTALL_HOME, 'DSH_INSTALL_HOME');
  // 显式给了 DSH_INSTALL_MODULES 时，允许从 …/resources/app.asar/dsh/node_modules 反推安装目录
  const overrideModules = process.env.DSH_INSTALL_MODULES || process.env.DSH_MODULES;
  if (!hit && overrideModules) {
    const m = /[\\/](resources[\\/](?:app\.asar|app)[\\/](?:dsh[\\/])?node_modules)$/i.exec(overrideModules);
    if (m) hit = test(overrideModules.slice(0, overrideModules.length - m[1].length), 'DSH_INSTALL_MODULES 反推');
  }
  // 3. 注册表
  if (!hit) hit = test(registryInstallLocation(), '注册表');
  // 4. 常见位置
  if (!hit) {
    for (const dir of wellKnownCandidates()) {
      hit = test(dir, '常见安装位置');
      if (hit) break;
    }
  }

  cachedInstall = hit ?? null;
  cachedInstallTried = tried;
  return cachedInstall;
}

let cachedInstallTried = [];

/** 诊断用：已尝试过的安装目录。 */
export function dshInstallSearchTrace() {
  return [...cachedInstallTried];
}

// ── 旧兜底：profile 反查 ─────────────────────────────────────────────────────

function findNodeModules(resolvedFile) {
  let dir = path.dirname(resolvedFile);
  for (;;) {
    if (path.basename(dir) === 'node_modules') return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function candidateProfiles(home) {
  const names = [];
  const add = (n) => { if (n && !names.includes(n)) names.push(n); };
  add(process.env.DSH_PROFILE);
  add('web');
  add('default');
  try {
    for (const e of fs.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })) {
      if (e.isDirectory()) add(e.name);
    }
  } catch { /* profiles 目录不存在时忽略 */ }
  return names;
}

/**
 * profile 反查：只有返回的目录里**真的能读到核心包**才算数。
 * js-yaml 单凭一个包不再是证据（rc.3 的 profile 里它还在，DSH 包却搬进 asar 了）。
 */
function profileModulesDir(home) {
  for (const profile of candidateProfiles(home)) {
    const anchor = path.join(home, 'profiles', profile, 'package.json');
    if (!fs.existsSync(anchor)) continue;
    const req = createRequire(anchor);
    for (const spec of DSH_CORE_PACKAGES) {
      let dir = null;
      try { dir = findNodeModules(req.resolve(spec)); } catch { continue; }
      if (!dir) continue;
      if (readableCorePackages(dir).length === DSH_CORE_PACKAGES.length) return dir;
    }
  }
  return null;
}

// ── 对外主入口 ──────────────────────────────────────────────────────────────

let cachedModules;

/**
 * DSH 的 node_modules 目录（可能是 asar 内的虚拟路径）。
 * 找不到真实安装、也读不到核心包时抛「无法核验」，不做静默降级。
 * @returns {string}
 */
export function dshModulesDir() {
  if (cachedModules) return cachedModules;

  const override = process.env.DSH_INSTALL_MODULES || process.env.DSH_MODULES;
  if (override) {
    const dir = path.resolve(override);
    const readable = readableCorePackages(dir);
    if (!isAsarPath(dir) && readable.length !== DSH_CORE_PACKAGES.length) {
      throw new Error(
        `无法核验：DSH_INSTALL_MODULES/DSH_MODULES 指向的目录缺核心包。\n`
        + `  目录：${dir}\n`
        + `  读到：${readable.join(', ') || '(无)'}\n`
        + `  需要：${DSH_CORE_PACKAGES.join(', ')}`,
      );
    }
    cachedModules = dir;
    return dir;
  }

  const install = findDshInstall();
  if (install) {
    const asar = path.join(install, 'resources', 'app.asar');
    const asarModules = path.join(asar, 'dsh', 'node_modules');
    const dirModules = path.join(install, 'resources', 'app', 'node_modules');
    if (fs.existsSync(asar)) { cachedModules = asarModules; return asarModules; }
    if (fs.existsSync(dirModules)) { cachedModules = dirModules; return dirModules; }
  }

  const legacy = profileModulesDir(dshHome());
  if (legacy) { cachedModules = legacy; return legacy; }

  throw new Error(
    '无法核验：无法定位 DSH 安装目录及其 node_modules，已停止对账（不猜、不降级）。\n'
    + `  已尝试：${dshInstallSearchTrace().join('；') || '(无)'}\n`
    + '  请设置 DSH_INSTALL_HOME=<DSH 安装目录>（须含 resources/app.asar）后重试；\n'
    + '  或设置 DSH_INSTALL_MODULES=<…/node_modules>。',
  );
}

/**
 * 模块目录能不能被**当前进程**真正读取：缺包/读不到一律抛错。
 * asar 路径在纯 Node 下必然读不到 —— 调用方应先走 ensureElectronRuntime()。
 */
export function assertModulesReadable(nodeModulesDir = dshModulesDir()) {
  if (isAsarPath(nodeModulesDir) && !isElectronRuntime()) {
    throw new Error(
      `无法核验：DSH 模块在 app.asar 里，普通 Node 读不了。\n`
      + `  目录：${nodeModulesDir}\n`
      + '  请先调用 ensureElectronRuntime()（用 DSH 自带 Electron 重跑本脚本）。',
    );
  }
  const readable = readableCorePackages(nodeModulesDir);
  const missing = DSH_CORE_PACKAGES.filter((n) => !readable.includes(n));
  if (missing.length > 0) {
    throw new Error(
      `无法核验：${nodeModulesDir} 缺核心包 ${missing.join(', ')}。\n`
      + '  这通常意味着安装目录解析错了，或安装包不完整；不要据此对账工具名单。',
    );
  }
  return nodeModulesDir;
}

/** DSH 自带的 Electron 主程序（readdir 安装根目录，找 *Harness*.exe）。 */
export function electronExecutable() {
  const install = findDshInstall();
  if (!install) return null;
  const direct = path.join(install, 'DeepSeek Harness.exe');
  if (fs.existsSync(direct)) return direct;
  try {
    const exe = fs.readdirSync(install).find((n) => /harness.*\.exe$/i.test(n));
    return exe ? path.join(install, exe) : null;
  } catch {
    return null;
  }
}

/** 在 Electron 里跑一个脚本，返回 stdout（UTF-8）。 */
export function runInElectron(scriptPath, args = [], { timeout = 180_000 } = {}) {
  const exe = electronExecutable();
  if (!exe) {
    throw new Error(
      '无法核验：找不到 DSH 自带 Electron 主程序，无法读取 app.asar。\n'
      + `  已尝试：${dshInstallSearchTrace().join('；') || '(无)'}`,
    );
  }
  const res = spawnSync(exe, [scriptPath, ...args], {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', [REEXEC_FLAG]: '1' },
  });
  if (res.error) throw new Error(`无法核验：启动 Electron 失败：${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`无法核验：Electron 子进程退出码 ${res.status}\n${(res.stderr || '').slice(0, 2000)}`);
  }
  return res.stdout ?? '';
}

/**
 * 若 DSH 模块在 asar 里且当前是普通 Node，就用 DSH 自带 Electron 重跑本脚本。
 * Electron 的 fs 打补丁能直接读 asar（已实测）。返回即表示「已在可读环境里」。
 *
 * 调用位置必须在**任何按路径 import DSH 模块之前**；本函数可能不返回（process.exit）。
 */
export function ensureElectronRuntime() {
  const dir = dshModulesDir();
  if (isAsarPath(dir) && !isElectronRuntime()) {
    if (process.env[REEXEC_FLAG] === '1') {
      throw new Error(`无法核验：已在 Electron 子进程里仍读不到 asar（${dir}）。`);
    }
    const entry = process.argv[1];
    if (!entry) throw new Error('无法核验：没有脚本入口，无法用 Electron 重跑。');
    const exe = electronExecutable();
    if (!exe) {
      throw new Error(
        '无法核验：DSH 模块在 app.asar 里，需要 DSH 自带 Electron 才能读，但找不到主程序。\n'
        + `  已尝试：${dshInstallSearchTrace().join('；') || '(无)'}`,
      );
    }
    const res = spawnSync(exe, [entry, ...process.argv.slice(2)], {
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', [REEXEC_FLAG]: '1' },
    });
    if (res.error) throw new Error(`无法核验：启动 Electron 失败：${res.error.message}`);
    process.exit(res.status ?? 1);
  }
  assertModulesReadable(dir);
  return dir;
}

/** 便利：DSH 包目录（`<node_modules>/@deepseek-ai`）。 */
export function dshPackagesDirDefault() {
  return path.join(dshModulesDir(), '@deepseek-ai');
}

export { HERE, pathToFileURL };
