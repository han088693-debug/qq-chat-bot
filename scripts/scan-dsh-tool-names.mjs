// DSH 工具名清单扫描器：从**已安装的 DSH 包/插件**里抽取真实注册的工具名，
// 与 QQ 守卫的 restrict 名单对账。
//
// 为什么要有这个脚本（而不是把清单抄死在注释里）
// ----------------------------------------------
// `tools.restrict({ deny: [name] })` 对**不存在的工具名会抛错**，而守卫是逐个
// try/catch 的 ⇒ 拼错/过期的名字 = 静默 no-op，安全边界无声地少一层。
// 反过来，DSH 每个版本都会新增工具，守卫漏掉新名字 = 该隐藏的能力留在
// 仿真会话的 schema 里。两类漂移都只能靠「拿安装包重新对账」发现。
//
// 抽取逻辑在 scripts/dsh-tool-names.mjs（唯一实现，测试与扫描器共用；
// rc.3 起会自动改用 DSH 自带 Electron 读 app.asar）；
// 本文件只是 CLI：打印、分类、给退出码。
//
// 本脚本是**只读**的：不改任何文件。
//
// 用法：
//   node scripts/scan-dsh-tool-names.mjs            # 对账并打印全部候选
//   node scripts/scan-dsh-tool-names.mjs --missing  # 只打印值得补进守卫的名字
//
// 退出码：0 = 无假名、无漏报；1 = 有问题（或无法核验——缺包/读不到会直接抛错）。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectDshToolNames, dshPackagesDir, hasCurrentEvidence,
  DANGER_TOOL_RE, SAFE_MODEL_TOOLS, TOOL_NAME_RE,
} from './dsh-tool-names.mjs';
import { dshModulesDir, findDshInstall } from './dsh-modules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const install = findDshInstall();
const modulesDir = dshModulesDir();
const { names, packages, historicalPackages } = collectDshToolNames();
const guardPath = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');
const guard = await import(pathToFileURL(guardPath).href);
const guarded = new Set(guard.RESTRICTED_TOOL_NAMES);
/** 历史兼容项：当前安装里可以不存在，但一旦出现必须继续拦。 */
const legacyOptional = new Set(guard.LEGACY_OPTIONAL_TOOL_NAMES ?? []);

const sorted = [...names.keys()].sort();
const onlyFlag = process.argv.includes('--missing');

console.log(`DSH 安装：${install ?? '(未识别)'}`);
console.log(`模块目录：${modulesDir}`);
console.log(`包目录  ：${dshPackagesDir()}`);
console.log(`扫描包数：${packages.length}（另有 ${historicalPackages.length} 个历史备份包，仅作参考）`);
console.log(`抽到工具名候选：${sorted.length}\n`);

/** ① 守卫名单里的名字必须真实存在，否则 restrict 抛错被吞、限制静默失效。 */
const fabricated = [...guarded].filter((n) => TOOL_NAME_RE.test(n)
  && !n.startsWith('dev_')
  && !names.has(n)
  && !legacyOptional.has(n));
console.log('=== ① 守卫名单里、但安装包中找不到的名字（restrict 会抛错并静默失效） ===');
console.log(fabricated.length ? fabricated.map((n) => `  ${n}`).join('\n') : '  (无)');

// 历史兼容项：当前安装没有、但明确保留 → 单独列出，不算失败。
const legacyAbsent = [...guarded].filter((n) => legacyOptional.has(n) && !names.has(n));
if (legacyAbsent.length > 0) {
  console.log(`\n   ↳ 其中 ${legacyAbsent.length} 个是**历史兼容项**（当前安装没有，保留给旧版本/可选插件）：`);
  console.log(`     ${legacyAbsent.join(', ')}`);
}

/** ② 安装包里有、守卫没覆盖的危险语义名字（可能是新版本新增的能力）。 */
const missing = sorted.filter((n) => DANGER_TOOL_RE.test(n)
  && !guarded.has(n)
  && !SAFE_MODEL_TOOLS.has(n)
  && hasCurrentEvidence(names.get(n)));
console.log('\n=== ② 安装包里有、守卫名单里没有的「危险语义」名字（可能漏隐藏） ===');
console.log(missing.length ? missing.map((n) => `  ${n}  ← ${[...names.get(n)].join(', ')}`).join('\n') : '  (无)');

if (!onlyFlag) {
  console.log('\n=== ③ 全部候选名字（含来源包；⏳ = 只出现在历史备份里） ===');
  for (const n of sorted) {
    const current = hasCurrentEvidence(names.get(n));
    console.log(`  ${guarded.has(n) ? '[在名单]' : '[      ]'} ${current ? '  ' : '⏳'} ${n}  ← ${[...names.get(n)].join(', ')}`);
  }
}

console.log(`\n守卫名单 ${guarded.size} 个名字；其中悬空（假名）${fabricated.length} 个；`
  + `历史兼容项 ${legacyOptional.size} 个（本次缺 ${legacyAbsent.length}）；候选里未覆盖的危险名 ${missing.length} 个。`);
process.exitCode = (fabricated.length === 0 && missing.length === 0) ? 0 : 1;
