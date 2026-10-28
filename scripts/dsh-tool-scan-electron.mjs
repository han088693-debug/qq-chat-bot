// 内部入口：在 DSH 自带 Electron（ELECTRON_RUN_AS_NODE=1）里执行工具名扫描。
//
// 为什么需要它：0.2.1-rc.3 起 @deepseek-ai/* 只在 resources/app.asar 里，
// 普通 Node 的 fs 读不到虚拟目录；Electron 的 fs 打了 asar 补丁，可以正常
// readdir/readFile。入口由 scripts/dsh-tool-names.mjs 的 collectDshToolNames()
// 自动拉起，不供人工日常使用。
//
// 用法（由父进程调用）：electron <本文件> '{"packagesDir":"…","pluginDirs":[…]}"'
// 输出：一行 `__DSH_TOOL_SCAN__{json}`；失败时 ok:false 并以非 0 退出。
import { collectDshToolNames } from './dsh-tool-names.mjs';

const opts = JSON.parse(process.argv[2] ?? '{}');
try {
  const { names, packages, historicalPackages } = collectDshToolNames({ ...opts, forceLocal: true });
  const payload = {
    ok: true,
    packages,
    historicalPackages,
    names: [...names].map(([n, sources]) => [n, [...sources]]),
  };
  process.stdout.write(`__DSH_TOOL_SCAN__${JSON.stringify(payload)}\n`);
} catch (error) {
  process.stdout.write(`__DSH_TOOL_SCAN__${JSON.stringify({ ok: false, error: String(error?.message ?? error) })}\n`);
  process.exitCode = 1;
}
