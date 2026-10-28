// DSH 工具名抽取：**唯一实现**，供
//   · `scripts/scan-dsh-tool-names.mjs`（人工/升级时对账，打印清单）
//   · `scripts/test-preset-local-tools.mjs`（登记期断言，防拼错假名）
// 共同使用。
//
// 为什么要抽成模块：这两处过去各有一份实现，而测试那份是**模糊**的
// （`\bname:\s*['"]x['"]` 全文件乱扫 + 只认少数包名前缀 + 只读包根目录的
// cordis.patch.yml）。结果 0.2.0 对账时把 10 个**真实存在**的工具名误判成
// 「假名」——`dsh-mcp-resources` 与 `dsh-experimental-tool-agent-team` 不匹配它
// 的包名白名单，`subagent_codex` 写在 `dsh-web-app/presets/*.patch.yml` 而不是
// 包根。误判方向是危险的：它会逼人把真名字从守卫名单里删掉。
//
// 抽取规则（都要求**就近锚定**，不把 `systemPrompt.section({ name: 'tool:read' })`
// 这类非工具名当工具）：
//   ① `.register(defineTool({ … name: "X" … }))` —— DSH 所有工具包的注册形状
//   ② `toolName: "X"` / `toolName: z.string().default("X")` —— 配置化工具名
//      （dsh-tool-subagent 的 subagent / subagent_fork 就是这样声明的）
//   ③ YAML patch 里的 `toolName: X` 行（任意层级 *.patch.yml，含 presets/ 子目录）
//
// 2026-10-26（0.2.1-rc.3）：
//   · DSH 包搬进 app.asar，普通 Node 读不了 ⇒ 本模块在 asar 场景下自动改用
//     DSH 自带 Electron 跑一个子进程扫描（实现见 dsh-tool-scan-electron.mjs）。
//   · 插件目录里的历史备份（*.bak-*、*-backup 等）**单独标识**：它们能证明
//     「名字曾经存在」，不能当作**当前安装**的证据。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dshPackagesDirDefault, isAsarPath, isElectronRuntime, runInElectron,
} from './dsh-modules.mjs';

/** 名字形态：小写字母开头，允许下划线与连字符，长度合理。 */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{1,40}$/;

/** 备份/历史目录特征：`x.bak-20261021`、`backup-old`、`prev` 等。 */
export const HISTORICAL_DIR_RE = /(?:[._-](?:bak|backup|old|prev|copy|save)(?:[._-]|$)|^(?:bak|backup|old)[._-])/i;

/** 历史来源前缀：`names` 的 source 用它标记「只出现在备份里」。 */
export const HISTORICAL_SOURCE_PREFIX = '历史备份:';

/** DSH 自带包所在目录（`<node_modules>/@deepseek-ai`）。 */
export function dshPackagesDir() {
  const override = process.env.DSH_TOOL_PACKAGES;
  if (override) {
    // 覆盖变量只改「扫描来源」，不改模块加载源；两者指向不同安装会让对账失真，
    // 所以这里至少要求它真的是 DSH 的 @deepseek-ai 目录（asar 路径留给 Electron 校验）。
    const dir = path.resolve(override);
    if (!isAsarPath(dir)) {
      const missing = ['dsh-persona', 'dsh-system-prompt']
        .filter((n) => !fs.existsSync(path.join(dir, n, 'package.json')));
      if (missing.length > 0) {
        throw new Error(
          `无法核验：DSH_TOOL_PACKAGES 指向的不是 DSH 的 @deepseek-ai 目录（缺 ${missing.join(', ')}）：${dir}\n`
          + '  该变量只用于覆盖扫描来源；模块加载仍走 DSH_INSTALL_MODULES / 安装目录。',
        );
      }
    }
    return dir;
  }
  return dshPackagesDirDefault();
}

/** 用户安装的第三方插件目录（也会注册工具：plugin-guard / 超级注入器等）。 */
export function dshPluginDirs() {
  const home = process.env.DSH_HOME
    || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.dsh') : null);
  return [home ? path.join(home, 'plugins') : null].filter((p) => p && fs.existsSync(p));
}

function walkFiles(dir, out = [], depth = 0, maxDepth = 5) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < maxDepth) walkFiles(full, out, depth + 1, maxDepth); }
    else out.push(full);
  }
  return out;
}

/** 从一个 JS/TS 源文件里抽取工具名。 */
function extractFromSource(text, source, add) {
  for (const m of text.matchAll(/\.register\(\s*defineTool\(\{[\s\S]{0,400}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
  for (const m of text.matchAll(/\btoolName:\s*["']([^"']+)["']/g)) add(m[1], source);
  for (const m of text.matchAll(/\btoolName:\s*[^;\n]*?\.default\(\s*["']([^"']+)["']/g)) add(m[1], source);
  // 独立的一次性工具文件（defineTool 不挂在 .register( 上时的兜底）
  for (const m of text.matchAll(/defineTool\(\{[\s\S]{0,200}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
}

/** 从 YAML patch 里抽取配置化的工具名。 */
function extractFromPatch(text, source, add) {
  for (const m of text.matchAll(/^\s*(?:-\s*)?toolName:\s*([^\s#]+)\s*$/gm)) {
    add(m[1].replace(/^['"]|['"]$/g, ''), source);
  }
}

/** 某个名字是否在**当前安装**（非历史备份）里被看到过。 */
export function hasCurrentEvidence(sources) {
  for (const s of sources ?? []) {
    if (!String(s).startsWith(HISTORICAL_SOURCE_PREFIX)) return true;
  }
  return false;
}

/**
 * 抽取已安装 DSH（及其插件）里出现的全部工具名。
 *
 * @param options.packagesDir - `@deepseek-ai` 目录；缺省按 {@link dshPackagesDir} 解析。
 * @param options.pluginDirs - 第三方插件目录列表；缺省按 {@link dshPluginDirs} 解析。
 * @param options.forceLocal - 内部用：强制在**本进程**里扫描（Electron 子进程入口用）。
 * @returns `{ names: Map<name, Set<source>>, packages: string[], historicalPackages: string[] }`。
 *          `packages` 是当前安装里扫过的包/插件名，`historicalPackages` 是备份目录。
 *          名字读不到任何包时**抛错**（缺包 ⇒ 无法核验，绝不当成「全是假名」）。
 */
export function collectDshToolNames({ packagesDir, pluginDirs, forceLocal = false } = {}) {
  const pkgRoot = packagesDir ?? dshPackagesDir();
  if (!forceLocal && isAsarPath(pkgRoot) && !isElectronRuntime()) {
    return collectInElectronSubprocess({ packagesDir: pkgRoot, pluginDirs });
  }
  return collectLocally({ packagesDir: pkgRoot, pluginDirs });
}

/** 在 DSH 自带 Electron 里扫描（普通 Node 读不了 asar）。 */
function collectInElectronSubprocess({ packagesDir, pluginDirs }) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const helper = path.join(here, 'dsh-tool-scan-electron.mjs');
  const out = runInElectron(helper, [JSON.stringify({
    packagesDir,
    pluginDirs: pluginDirs ?? dshPluginDirs(),
  })]);
  const MARK = '__DSH_TOOL_SCAN__';
  const idx = out.lastIndexOf(MARK);
  if (idx < 0) {
    throw new Error(`无法核验：Electron 扫描子进程没有返回结果标记。\n${out.slice(0, 1500)}`);
  }
  let payload;
  try {
    payload = JSON.parse(out.slice(idx + MARK.length));
  } catch (error) {
    throw new Error(`无法核验：Electron 扫描结果不是合法 JSON：${error?.message ?? error}`);
  }
  if (!payload?.ok) throw new Error(`无法核验：asar 内工具扫描失败：${payload?.error ?? '(未知)'}`);
  const names = new Map((payload.names ?? []).map(([n, srcs]) => [n, new Set(srcs)]));
  return { names, packages: payload.packages ?? [], historicalPackages: payload.historicalPackages ?? [] };
}

/** 进程内的实际扫描（Electron 子进程也走这里）。 */
function collectLocally({ packagesDir, pluginDirs }) {
  const names = new Map();
  const packages = [];
  const historicalPackages = [];

  const addTo = (historical) => (name, source) => {
    if (!TOOL_NAME_RE.test(name)) return;
    const tagged = historical ? `${HISTORICAL_SOURCE_PREFIX}${source}` : source;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(tagged);
  };

  if (!fs.existsSync(packagesDir)) {
    throw new Error(
      `无法核验：DSH 包目录不存在：${packagesDir}\n`
      + '  这说明安装定位失败；不要据此判断守卫名单里有假名。',
    );
  }

  const roots = [{ dir: packagesDir, filter: /^dsh-/, forceHistorical: false, label: 'DSH' }];
  for (const dir of pluginDirs ?? dshPluginDirs()) {
    roots.push({
      dir,
      filter: null,
      forceHistorical: HISTORICAL_DIR_RE.test(path.basename(dir)),
      label: '插件',
    });
  }

  for (const { dir, filter, forceHistorical } of roots) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (filter && !filter.test(e.name)) continue;
      const historical = forceHistorical || HISTORICAL_DIR_RE.test(e.name);
      (historical ? historicalPackages : packages).push(e.name);
      const pkgDir = path.join(dir, e.name);
      const add = addTo(historical);
      for (const f of walkFiles(pkgDir)) {
        let text = '';
        try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
        if (/\.(js|mjs|cjs)$/.test(f) || f.endsWith('.d.ts')) extractFromSource(text, e.name, add);
        else if (/\.patch\.ya?ml$/.test(f)) extractFromPatch(text, e.name, add);
      }
    }
  }

  if (packages.length === 0) {
    throw new Error(
      `无法核验：${packagesDir} 下没有扫到任何 dsh-* 包。\n`
      + '  检查 DSH 安装是否完整（resources/app.asar 里的 dsh/node_modules）；'
      + '不要把「扫不到」当成「守卫名单里全是假名」。',
    );
  }
  return { names, packages, historicalPackages };
}

/** 便利包装：只要名字集合。 */
export function dshToolNameSet(options) {
  return new Set(collectDshToolNames(options).names.keys());
}

/**
 * 「危险语义」判定：与本地执行 / 文件 / 进程 / 派生 agent / 宿主运行期相关的名字。
 * 守卫**必须**覆盖它们。纯模型侧无害工具由 {@link SAFE_MODEL_TOOLS} 显式排除。
 *
 * 这是**发现用**的启发式（宁可多报，人工再判），不是安全边界本身；
 * 边界是守卫的 restrict 名单 + 执行期白名单。
 */
export const DANGER_TOOL_RE = /(pwsh|bash|shell|exec|spawn|process|terminal|pty|read|write|edit|file|fs_|glob|grep|patch|str_replace|subagent|agent_|teammate|workflow|worktree|ralph|job|skill|present|goal|plan|todo|memory|snapshot|rollback|incident|plugin|cordis|dsh_|dev_|import|install|reload|inject|stage|config|workspace|session|export|office|slash|command|schedule|voice|speech|team|mcp_resource)/;

/** 明确无害、允许出现在仿真会话 schema 里的模型侧工具。 */
export const SAFE_MODEL_TOOLS = new Set(['ask_user_question', 'todo_write']);
