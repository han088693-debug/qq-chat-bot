// 发布前隐私与敏感信息扫描（**离线、只读、不联网**）。
//
// 为什么需要它：这个项目在一台真实机器上跑过，工作树里散落着真实 QQ 号、群号、本机绝对路径、
// 令牌、以及个人化的人格卡内容。任何一次"忘了 gitignore 就直接推"都会把这些永久写进公开仓库历史
// ——而 Git 历史里的东西删提交是删不掉的（还会被 fork 保留）。
//
// 工作方式：扫描**将要被提交的内容**（`git ls-files` 的文件 + 未跟踪但没被 ignore 的文件），
// 逐条匹配规则；命中即失败（退出码 1），并只打印**脱敏后的片段**（绝不回显凭据本身）。
//
// 用法：
//   node scripts/privacy-scan.mjs                # 扫描当前工作树（推荐：提交前/发布前）
//   node scripts/privacy-scan.mjs --tracked-only # 只扫 git 已跟踪文件
//   node scripts/privacy-scan.mjs --json         # 机读输出
//
// 规则来源：`scripts/privacy-rules.json`（可自己加；里面的值是**你机器上的真实标识**，不入库）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 自测（scripts/test-privacy-scan.mjs）用临时目录当根；正常调用不设这个变量。
const ROOT = path.resolve(process.env.QQ_BRIDGE_PRIVACY_ROOT || path.join(__dirname, '..'));
const RULES_FILE = path.join(ROOT, 'scripts', 'privacy-rules.json');
const args = process.argv.slice(2);
const trackedOnly = args.includes('--tracked-only');
const asJson = args.includes('--json');
// 单文件单规则最多试这么多次；超过即视为「结果不完整」→ 直接失败，不再静默放过。
const MAX_ATTEMPTS = Number(process.env.QQ_BRIDGE_PRIVACY_MAX_ATTEMPTS) || 200000;
const MAX_MS = Number(process.env.QQ_BRIDGE_PRIVACY_MAX_MS) || 30000;

// 默认规则：即使没有 privacy-rules.json 也能挡住最常见的一类泄漏。
const DEFAULT_RULES = {
  comment: '默认规则。请把 privacy-rules.json 加进 .gitignore（它含你的真实 QQ 号/路径），本文件是脱敏模板。',
  deny: [
    { name: '本机绝对路径（Windows 用户目录）', pattern: '[A-Za-z]:\\\\Users\\\\[^\\\\\\s"\'`]{2,}', flags: 'i' },
    { name: '本机绝对路径（非系统盘的顶层目录）', pattern: '(?<![A-Za-z0-9])(?!C:)[A-Za-z]:\\\\[^\\\\\\s"\'`|<>]{2,}\\\\', flags: 'i' },
    // QQ 号在 hex / base64 片段里会出现纯数字串（PNG 夹具就踩过），相邻是 hex 字符时跳过；
    // 正常文本里的号码旁边是空格/中文/标点，不受影响。
    { name: 'QQ 号/群号（9-10 位连续数字）', pattern: '(?<![0-9a-fA-F])[1-9][0-9]{8,9}(?![0-9a-fA-F])', flags: '', numeric: true },
    // 真实凭据是**高熵**的；`dea3ce8c408a...` 这种 40 位全 hex 是 git commit SHA，
    // 报它属于纯粹的噪音（会让整个扫描被无视）。所以只报"含非 hex 字符的长串"。
    { name: '疑似令牌/密钥（高熵串）', pattern: '(?<![0-9a-zA-Z])[0-9a-zA-Z_-]{32,}(?![0-9a-zA-Z])', flags: '', requireNonHex: true },
    // 凭据赋值：**空值/占位符/表达式/中文说明不算**（`accessToken: ''`、`accessToken: disc.wsToken`、
    // `"你在 WebUI 里配置的 token"` 都是常态，报它们只会制造噪音）。只报 ASCII 字面量，
    // 或 24 位以上且**至少含一个数字**的未加引号 token。
    { name: '疑似凭据赋值（有实际值）', pattern: '(?:access[_-]?token|api[_-]?key|password|passwd|secret)["\']?\\s*[:=]\\s*(?:["\'][A-Za-z0-9_\\-./+=:@!#$%^&*?~]{8,}["\']|(?=[A-Za-z0-9_\\-./+=]*[0-9])[A-Za-z0-9_\\-./+=]{24,})', flags: 'i' },
    { name: '私钥头', pattern: '-----BEGIN [A-Z ]*PRIVATE KEY-----', flags: '' },
    { name: '带凭据的 URL', pattern: 'https?://[^/\\s:@]+:[^/\\s:@]+@', flags: 'i' },
  ],
  // 这些文件本来就不该进公开仓库；出现即失败（无论内容）。
  denyFiles: ['config.json', 'state/', 'audio/', '*.log', '*.bak', '*.bak-*', 'roles/*.md.bak*'],
  // 误报白名单：**按「文件 + 规则」粒度**放行，不再整文件豁免。
  // path 默认是**精确文件路径**；带 `*` 才是 glob/前缀。rules 为 null 表示该文件的全部规则都跳过
  // （只允许给扫描器自身/自测用）。加条目之前先把命中的那一行贴进 commit message/PR 说明它为什么是假数据。
  allowScoped: [
    // 扫描器自身：里面只有构造出来的假号/假路径；自测还会生成临时仓库再扫。
    { path: 'scripts/privacy-scan.mjs', rules: null },
    { path: 'scripts/test-privacy-scan.mjs', rules: null },
    // 配置示例里的路径是给人替换的占位符。
    { path: 'config.example.json', rules: ['本机绝对路径（Windows 用户目录）', '本机绝对路径（非系统盘的顶层目录）'] },
    // lockfile 的 integrity 是 base64 哈希，不是凭据。
    { path: 'package-lock.json', rules: ['疑似令牌/密钥（高熵串）'] },
    // PRIVACY.md 本身就在讲规则，示例里的路径/凭据都是占位符。
    { path: 'docs/guides/PRIVACY.md', rules: [
      '本机绝对路径（Windows 用户目录）', '本机绝对路径（非系统盘的顶层目录）',
      '疑似凭据赋值（有实际值）', '私钥头', '带凭据的 URL'
    ] },
    // bridge.js / dsh-client.js 里的凭据是**运行时从配置文件读取**的赋值，没有字面量；
    // 路径命中是注释里的示例。只放行这两条规则，QQ 号/其它路径照常检查。
    { path: 'src/bridge.js', rules: ['本机绝对路径（非系统盘的顶层目录）', '疑似凭据赋值（有实际值）'] },
    { path: 'src/dsh-client.js', rules: ['疑似凭据赋值（有实际值）'] },
    // 安全测试的「恶意输入」是故意写死的假路径/假密码/带凭据 URL；只放行这几条规则。
    { path: 'scripts/test-audit-security.mjs', rules: [
      '本机绝对路径（Windows 用户目录）', '本机绝对路径（非系统盘的顶层目录）',
      '疑似凭据赋值（有实际值）', '带凭据的 URL',
    ] },
    // 1×1 PNG 的 base64/hex 夹具：高熵但不是一个凭据。
    { path: 'scripts/audit-bridge-harness.mjs', rules: ['疑似令牌/密钥（高熵串）'] },
    // 搜索工具的单元测试用 `sk-test-only…` 这类假 key，并且含 PNG hex 夹具。
    { path: 'scripts/test-media-search.mjs', rules: ['疑似凭据赋值（有实际值）', 'QQ 号/群号（9-10 位连续数字）'] },
    // token 写回测试用 'old-token' / 'new-token' 这类假值。
    { path: 'scripts/test-snowluma-conn.mjs', rules: ['疑似凭据赋值（有实际值）'] },
  ],
};

function normalizeAllow(entries) {
  return (entries ?? []).map((entry) => {
    if (typeof entry === 'string') return { path: entry, rules: null }; // 兼容旧 privacy-rules.json
    if (!entry || typeof entry.path !== 'string') throw new TypeError('allowScoped 条目必须有 path');
    return { path: entry.path, rules: Array.isArray(entry.rules) ? entry.rules : null };
  });
}

function loadRules() {
  if (!fs.existsSync(RULES_FILE)) return { ...DEFAULT_RULES, fromFile: false };
  try {
    const raw = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return {
      ...DEFAULT_RULES,
      ...raw,
      deny: [...(raw.deny ?? []), ...DEFAULT_RULES.deny],
      denyFiles: [...(raw.denyFiles ?? []), ...DEFAULT_RULES.denyFiles],
      allowScoped: [
        ...normalizeAllow(DEFAULT_RULES.allowScoped),
        ...normalizeAllow(raw.allowScoped ?? raw.allowPaths),
      ],
      fromFile: true,
    };
  } catch (error) {
    console.error(`[privacy-scan] 无法解析 ${RULES_FILE}：${error?.message ?? error}`);
    process.exit(2);
  }
}

/** 收集候选文件：git 已跟踪 + 未跟踪但未被 ignore 的。git 不可用时退化为目录遍历。 */
function listFiles() {
  // -c core.quotepath=false + -z：默认 git 会把中文文件名输出成 "roles/\345..." 的引号转义，
  // 后面 path.join 找不到文件就直接 continue —— 角色卡这种中文文件名此前**从未被扫过**。
  const git = (a) => {
    const res = spawnSync('git', ['-c', 'core.quotepath=false', ...a], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    if (res.error || res.status !== 0) return null;
    return (res.stdout ?? '').split('\0').map((s) => s.trim()).filter(Boolean);
  };
  const tracked = git(['ls-files', '-z']);
  if (tracked) {
    if (trackedOnly) return { files: tracked, via: 'git ls-files' };
    const others = git(['ls-files', '--others', '--exclude-standard', '-z']) ?? [];
    return { files: [...new Set([...tracked, ...others])], via: 'git ls-files' };
  }
  // git 不可用（沙箱禁止 spawn / 没装 git / 不是仓库）：退化为目录遍历 + 读 .gitignore。
  // 这样脚本在任何环境下都能给出**有意义的**结果，而不是一句"拿不到文件列表"。
  const ignores = readGitignorePatterns();
  const out = [];
  const seen = new Set();
  const MAX_DEPTH = 24;
  const MAX_FILE_BYTES = 8 * 1024 * 1024;
  const walk = (dir, rel, depth) => {
    if (depth > MAX_DEPTH) return;
    // 真实存在的坑：本仓库里 `state/setup-dsh-test-home/plugins/qq-mode-console` 是一个
    // **junction**，指回仓库自身 ⇒ 朴素遍历会无限递归。所以必须显式跳过所有 reparse point
    // （junction / 符号链接）。Windows 上 Node 的 Dirent.isSymbolicLink() 对 junction 不可靠，
    // 因此这里直接看 lstat 的 ReparsePoint 属性，再用 realpath 去重兜底。
    let real;
    try { real = fs.realpathSync(dir); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (SKIP_DIRS.has(e.name) || SKIP_DIRS.has(childRel)) {
        // state/、audio/ 同时也在 denyFiles 里：不进去扫内容，但必须留下「不该入库」的命中，
        // 否则骨架遍历（没有 git 时）会把这两条 deny 规则变成死规则。
        if (denyFileRes.some(({ re }) => re.test(childRel) || re.test(`${childRel}/`))) out.push(`${childRel}/`);
        continue;
      }
      if (ignores.some((re) => re.test(childRel) || re.test(`${childRel}/`))) continue;
      const abs = path.join(dir, e.name);
      let st = null;
      try { st = fs.lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink() || (st.attributes !== undefined && (st.attributes & 0x400) !== 0)) {
        // 0x400 = FILE_ATTRIBUTE_REPARSE_POINT
        continue;
      }
      if (st.isDirectory()) walk(abs, childRel, depth + 1);
      else if (st.isFile()) {
        if (st.size > MAX_FILE_BYTES) continue;
        out.push(childRel);
      }
    }
  };
  walk(ROOT, '', 0);
  return { files: out, via: `目录遍历（git 不可用，已尽力套用 .gitignore；跳过 ${seen.size} 个真实目录）` };
}

// 永远跳过的目录：依赖、缓存、git 元数据、以及**用户数据**（后者的处理方式是"出现即报错"，
// 见 denyFiles，不需要进去扫内容）。少跳一个目录就可能让扫描去读几十万行依赖代码。
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.npm-cache', '.cache', 'dist', 'build', 'coverage',
  'state', 'audio', 'assets/vendor',
]);

/** 把 .gitignore 里"简单形态"的规则转成正则（够用即可：目录名、文件名、*.ext、/path）。 */
function readGitignorePatterns() {
  let text = '';
  try { text = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'); } catch { return []; }
  const out = [];
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const isDir = /\/$/.test(line);
    const p = line.replace(/^\//, '').replace(/\/$/, '');
    if (!p) continue;
    // 目录规则按前缀匹配；其它规则先去掉 globToRe 的锚点再拼路径边界，
    // 否则 `*.log` 只会匹配仓库根目录（旧版的 `(?:^|/)^…$` 基本是死规则）。
    try { out.push(pathPatternRe(p, { directoryPrefix: isDir })); } catch { /* 忽略无法解析的规则 */ }
  }
  return out;
}

const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.wav', '.mp3', '.ico', '.zip', '.tgz', '.exe', '.dll', '.node', '.woff', '.woff2', '.ttf', '.zstd']);

function looksBinary(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function mask(snippet) {
  // 只保留头尾，中间打码——报告本身不能成为泄漏源。
  const s = String(snippet).replace(/[\r\n]+/g, ' ').trim();
  if (s.length <= 12) return s.replace(/./g, '*');
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function globToRe(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${esc}$`);
}

/** 路径级匹配：目录前缀 / 任意层级 basename / 含路径的 glob；不依赖把 ^$ 锚点拼进外层正则。 */
function pathPatternRe(p, { directoryPrefix = false } = {}) {
  // 目录规则（state/、audio/）必须先去掉尾斜杠：`(?:^|/)state/(?:/|$)` 只匹配 "state/" 本身，
  // 匹配不到 "state/secret.json"（tracked 文件路径没有额外的尾斜杠）。
  const isDir = directoryPrefix || /\/$/.test(p);
  const raw = isDir ? String(p).replace(/\/+$/, '') : p;
  const escaped = raw.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  if (isDir) return new RegExp(`(?:^|/)${escaped}(?:/|$)`);
  const source = globToRe(raw).source.replace(/^\^/, '').replace(/\$$/, '');
  return raw.includes('/')
    ? new RegExp(`(?:^|/)${source}(?:/|$)`)
    : new RegExp(`(?:^|/)${source}$`);
}

const rules = loadRules();
// 必须在 listFiles() 之前初始化：目录遍历遇到 state/、audio/ 时要判断它们是否在 denyFiles 里。
const denyFileRes = rules.denyFiles.map((p) => ({ glob: p, re: pathPatternRe(p) }));
if (process.env.QQ_BRIDGE_PRIVACY_DEBUG) console.error('[privacy-scan:debug] rules loaded');
const listed = listFiles();
if (process.env.QQ_BRIDGE_PRIVACY_DEBUG) console.error(`[privacy-scan:debug] listed ${listed.files.length} files via ${listed.via}`);
const files = listed.files;
if (!files.length) {
  console.error('[privacy-scan] 没有拿到任何文件（目录遍历失败或仓库为空）');
  process.exit(2);
}

const allowScoped = rules.allowScoped.map((entry) => ({
  // 无通配符 = 精确文件；要前缀/目录必须显式写 `*`，避免 `scripts/privacy-` 顺手放行未来文件。
  re: entry.path.includes('*') ? globToRe(entry.path) : new RegExp(`^${entry.path.replace(/[.+^${}()|[\]\\]/g, '\\$&')}$`),
  rules: entry.rules,
}));

function allowRule(pathname, ruleName) {
  for (const entry of allowScoped) {
    if (!entry.re.test(pathname)) continue;
    if (entry.rules === null || entry.rules.includes(ruleName)) return true;
  }
  return false;
}

const findings = [];
let truncated = false;
for (const rel of files) {
  const normalized = rel.split(path.sep).join('/');
  // ① 文件级：本来就不该出现的文件
  for (const { glob, re } of denyFileRes) {
    if (re.test(normalized)) findings.push({ kind: 'file', rule: `不应入库的文件（${glob}）`, file: normalized, masked: '' });
  }
  if (allowRule(normalized, '*')) continue;
  if (BINARY_EXT.has(path.extname(normalized).toLowerCase())) continue;
  const abs = path.join(ROOT, rel);
  let buf;
  try { buf = fs.readFileSync(abs); } catch { continue; }
  if (looksBinary(buf)) continue;
  const text = buf.toString('utf8');
  // ② 内容级：一个文件里同一规则最多报 3 处（带行号），方便直接定位；不要把整文件刷屏。
  for (const rule of rules.deny) {
    if (allowRule(normalized, rule.name)) continue;
    let re;
    try {
      // 规则里的 flags 常常是空串（'' 不是 nullish）：旧版直接用它，导致正则没有 g 标志，
      // exec 永远返回第一个匹配、lastIndex 不前进 → 触发上限后“提前结束”，QQ 规则因此在
      // 所有文件上都报 0。这里统一补上 g。
      const flags = String(rule.flags ?? '').includes('g') ? String(rule.flags) : `${rule.flags ?? ''}g`;
      re = new RegExp(rule.pattern, flags);
    }
    catch (error) { console.error(`[privacy-scan] 规则「${rule.name}」正则非法：${error.message}`); continue; }
    re.lastIndex = 0;
    let m;
    let hits = 0;       // 已上报的命中数（上限 3）
    let attempts = 0;   // 正则**总迭代次数**（含被过滤掉的）
    const started = Date.now();
    // 迭代上限必须独立于 hits：被过滤掉的匹配也会让 lastIndex 每次只前进 1 个字符，
    // 在一个"全是 hex 串"的文档里会出现数十万次迭代而 hits 始终为 0。
    // 但与旧版不同：**截断不再静默放过**，而是记一条 findings 让整个扫描失败——否则
    // 「扫过了」和「扫到一半放过了」在输出上长得一模一样。
    while ((m = re.exec(text)) !== null && hits < 3 && attempts < MAX_ATTEMPTS && Date.now() - started < MAX_MS) {
      attempts += 1;
      const value = m[0];
      if (m.index === re.lastIndex) re.lastIndex += 1; // 空匹配保护
      if (isNoise(value, rule)) continue;
      hits += 1;
      const line = text.slice(0, m.index).split('\n').length;
      findings.push({ kind: 'content', rule: rule.name, file: normalized, line, masked: mask(value) });
    }
    if (attempts >= MAX_ATTEMPTS || Date.now() - started >= MAX_MS) {
      truncated = true;
      const why = attempts >= MAX_ATTEMPTS ? `${attempts} 次尝试` : `${MAX_MS}ms 超时`;
      findings.push({
        kind: 'scan', rule: `扫描提前结束（${rule.name}）：结果不完整`,
        file: normalized, masked: why,
      });
    }
  }
}

/**
 * 噪音过滤：把**明显不是秘密**的命中挡掉。
 *
 * 为什么必须做：一个"什么都报"的扫描器等于没有扫描器——用户看两眼就不看了。
 * 这里挡掉的三类是实测出来的主要噪音源：
 *   - 全 hex 的长串：git commit SHA（`dea3ce8c408a…`）而不是密钥；
 *   - 全大写下划线的长串：环境变量名 / 常量名（`PLAYWRIGHT_MODULE`）；
 *   - 连字符/点号分隔的小写长串：文件名/包名/路径片段（`bridge.js.bak-20260821-1722-currentRoleHint`）。
 * 真凭据是**混合大小写 + 数字**的高熵串，因此下面要求"同时含小写与大写与数字"。
 */
function isNoise(value, rule) {
  // 号码类规则（QQ/群号）命中的就是纯数字。旧版先跑「纯数字 = 文件名/版本号」的噪音判断，
  // 结果号码规则 100% 被吞掉、永远报 0 —— 等于没有这条规则。
  if (rule.numeric) return false;
  if (rule.requireNonHex && /^[0-9a-f]+$/i.test(value)) return true;
  if (/^[A-Z0-9_]+$/.test(value)) return true;                       // 环境变量名/常量
  if (/^[a-z0-9._-]+$/.test(value)) return true;                     // 文件名/包名/路径片段
  if (/^[A-Za-z0-9]+$/.test(value) && !(/[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value))) return true;
  return false;
}

if (asJson) {
  console.log(JSON.stringify({ rulesFromFile: rules.fromFile, source: listed.via, scanned: files.length, truncated, findings }, null, 2));
} else {
  console.log(`[privacy-scan] 规则来源：${rules.fromFile ? 'scripts/privacy-rules.json + 内置默认' : '仅内置默认（建议补 privacy-rules.json）'}`);
  console.log(`[privacy-scan] 扫描文件数：${files.length}（来源：${listed.via}）`);
  if (!findings.length) {
    console.log('[privacy-scan] ✅ 未发现敏感信息。');
  } else {
    console.log(`[privacy-scan] ❌ 发现 ${findings.length} 处问题：`);
    for (const f of findings) {
      console.log(`   - [${f.kind}] ${f.rule} → ${f.file}${f.masked ? `  （命中片段：${f.masked}）` : ''}`);
    }
    console.log('[privacy-scan] 处理方式：① 真实数据删掉/换占位符；② 该文件本就该忽略 → 加进 .gitignore；');
    console.log('[privacy-scan] ③ 是脱敏模板/测试夹具的误报 → 在 privacy-rules.json 的 allowScoped 里按「文件 + 规则」放行。');
    console.log('[privacy-scan] ⚠️ 已经提交过的内容光删文件没用：还要清历史（git filter-repo）或干脆新建仓库。');
  }
}
process.exitCode = findings.length ? 1 : 0;
