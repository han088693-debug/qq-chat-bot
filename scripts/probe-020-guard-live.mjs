// Phase C 的执行期证据：真实守卫 + 真实 dsh-tools 运行时。
//
// `probe-020-tool-list` 证明「最终工具清单里没有禁止名」，但工具不可见后，在线会话
// 构造不出调用，所以执行期拒绝一直是「⏭ 未覆盖」。本脚本补上这一半：
//   · 在同一个 rc.3 安装里加载真实的 @deepseek-ai/dsh-tools 运行时（ToolRuntime）；
//   · 注册一个**既不在允许名单、也不在已知禁止名单**里的探针工具（返回固定值 + 计数）；
//   · 加载仓库里**实际在用的** qq-tool-restrict.mjs，经 tools.execute() 正式执行入口调用；
//   · 必须被守卫明确拒绝，且工具实现调用次数为 0；
//   · 对照组（不装守卫）必须能真正执行，证明调用的确走到了执行路径；
//   · 另验放行前缀与历史兼容项：放行的 MCP 工具能执行，legacy 名字一旦出现必须拒绝。
//
// 守卫的 restrict() 需要 agent 作用域，本脚本只有全局上下文 ⇒ apply() 内逐个 try/catch
// 跳过 restrict（生产环境由 agent.ctx 提供作用域），执行期 guard 不受影响。
//
// 在 Electron 下重跑（asar 里的模块普通 Node 读不了）。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dshModulesDir, ensureElectronRuntime } from './dsh-modules.mjs';

ensureElectronRuntime();

const ROOT = process.cwd();
const GUARD_PATH = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');
const MODULES = dshModulesDir();

const { default: ToolRuntime, defineTool } = await import(
  pathToFileURL(path.join(MODULES, '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')).href,
);
const { Context } = await import(
  pathToFileURL(path.join(MODULES, '@deepseek-ai', 'cordis', 'lib', 'index.js')).href,
);
const guardMod = await import(pathToFileURL(GUARD_PATH).href);

const PROBE = 'probe_surface_tool';
const SAFE_PROBE = 'mcp__web-search-safe__probe_fetch';
const LEGACY_PROBE = 'dsh_snapshot';

let failed = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? '✅' : '❌'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failed++;
};

const calls = { control: 0, guarded: 0, safe: 0, legacy: 0 };

/** 等 ToolRuntime 服务激活（cordis 插件的 fiber 是异步提升的）。 */
async function activate(fiber) {
  for (let i = 0; i < 400 && fiber.state !== 2; i++) await new Promise((r) => setTimeout(r, 5));
}

async function newRuntime() {
  const app = new Context();
  app.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} });
  const fiber = app.plugin(ToolRuntime, { mode: 'native' });
  await activate(fiber);
  if (!app.tools) throw new Error('dsh-tools 运行时没有激活（tools 服务缺失）');
  return app;
}

function registerProbe(app, name, bucket) {
  app.tools.register(defineTool({
    name,
    description: '隔离环境里的探针工具：只返回固定值并计数，没有任何外部副作用',
    parameters: {},
    output: { schema: { type: 'string' }, render: () => 'probe-ok' },
    execute: async () => {
      calls[bucket]++;
      return 'probe-ok';
    },
  }));
}

const run = (app, name, callId) => app.tools.execute({
  name,
  arguments: {},
  callId,
  signal: AbortSignal.timeout(10000),
});

const textOf = (result) => (Array.isArray(result?.content)
  ? result.content.map((part) => part?.text ?? '').join(' | ')
  : String(result?.content ?? ''));
const denied = (result) => result?.isError === true
  && (result?.error?.message ?? textOf(result)).includes('不在 QQ 桥接白名单内');

// 1) 对照组：同样的探针工具，不装守卫 —— 必须真正执行。
{
  const app = await newRuntime();
  registerProbe(app, PROBE, 'control');
  const result = await run(app, PROBE, 'control-1');
  check('对照组（无守卫）探针工具被真实执行', result?.value === 'probe-ok' && result?.isError !== true,
    JSON.stringify(result).slice(0, 160));
  check('对照组工具实现调用 1 次（证明触达执行路径）', calls.control === 1, `calls=${calls.control}`);
}

// 2) 守卫组：安装仓库里实际在用的守卫文件。
{
  const app = await newRuntime();
  registerProbe(app, PROBE, 'guarded');
  registerProbe(app, SAFE_PROBE, 'safe');
  registerProbe(app, LEGACY_PROBE, 'legacy');

  const forbidden = new Set(guardMod.RESTRICTED_TOOL_NAMES ?? []);
  check('探针名不在已知禁止名单里（否则测的只是名单匹配）', !forbidden.has(PROBE));
  check('守卫导出了禁止名单', forbidden.size > 0, `${forbidden.size} 个`);

  const warnings = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args) => warnings.push(args.join(' '));
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    guardMod.apply({ tools: app.tools });
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
  check('全局上下文下 restrict 按设计被跳过（作用域缺失），执行期 guard 仍注册',
    warnings.length > 0 && warnings.every((line) => line.includes('skip restrict')), `${warnings.length} 条`);

  const probeResult = await run(app, PROBE, 'guarded-1');
  check('守卫拒绝名单外探针工具', denied(probeResult), probeResult?.error?.message ?? textOf(probeResult));
  check('被拒绝的工具实现调用 0 次', calls.guarded === 0, `calls=${calls.guarded}`);

  const safeResult = await run(app, SAFE_PROBE, 'guarded-2');
  check('放行的 MCP 前缀工具仍能执行', safeResult?.value === 'probe-ok' && calls.safe === 1,
    JSON.stringify(safeResult).slice(0, 160));

  const legacyResult = await run(app, LEGACY_PROBE, 'guarded-3');
  check('历史兼容项出现在工具清单里时同样被拒绝（不豁免）', denied(legacyResult) && calls.legacy === 0,
    `calls=${calls.legacy}`);
}

console.log(`\n结果：${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 项失败`}`);
process.exit(failed === 0 ? 0 : 1);
