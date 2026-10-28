// 定位**运行中的 DSH 服务进程**实际使用的 DSH_HOME。
//
// 为什么需要它（2026-10-26，DSH 0.2.1-rc.3 实测）
// ------------------------------------------------
// 本机有两个 DSH 家目录：
//   · 3080（桥接的大脑，`dsh web`）由 `<kit>/start-dsh.cmd`
//     用 `DSH_HOME=<kit>/dsh-data` 启动；
//   · 桌面 / headless 实例才是 `~/.dsh`。
// 两家的 `client-connection/browser-session` 签名密钥不同 ⇒ 拿 ~/.dsh 的密钥离线铸造
// 的 Cookie 对 3080 一律 401（旧 verify 脚本就崩在这里，而且把 profile patch 也读到了
// 错误的家里）。DSH 与桥接进程各自带着自己的 DSH_HOME，所以「本文件所在仓库 →
// decide 用哪个 home」不能靠猜路径。
//
// 做法：候选 home 逐个设为 DSH_HOME、各铸一次 Cookie，谁能过 /api/settings/describe
// 就用谁。返回空 home 表示一个都没过（调用方应据此明确报「无法核验」）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverDshSessionCookie } from '../src/dsh-client.js';

const ROOT = process.cwd();

/**
 * @param {string} baseUrl - DSH 基址（http://127.0.0.1:3080）。
 * @param {{extra?: string[], timeoutMs?: number}} [options] - extra 供测试注入候选。
 * @returns {Promise<{home: string, tried: string[]}>}
 */
export async function resolveDshHomeForServer(baseUrl, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const originalHome = process.env.DSH_HOME;
  // <仓库>/../dsh-data：当前这套装机（kit 目录 = qq-bridge 的上一级）的实际布局。
  const candidates = [...new Set([
    process.env.DSH_HOME,
    path.join(os.homedir(), '.dsh'),
    path.join(ROOT, '..', 'dsh-data'),
    ...(options.extra ?? []),
  ].filter(Boolean).map((p) => path.resolve(p)))];

  const tried = [];
  for (const home of candidates) {
    if (!fs.existsSync(path.join(home, '.credentials.yaml'))) {
      tried.push(`${home}（没有 .credentials.yaml）`);
      continue;
    }
    process.env.DSH_HOME = home;
    const cookie = discoverDshSessionCookie(baseUrl);
    if (!cookie) {
      tried.push(`${home}（密钥格式不符）`);
      continue;
    }
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      const response = await fetch(`${baseUrl}/api/settings/describe`, {
        method: 'POST',
        signal: ac.signal,
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'home-probe',
          method: 'settings/describe',
          payload: { args: {} },
        }),
      });
      clearTimeout(timer);
      if (response.ok) return { home, tried };
      tried.push(`${home}（HTTP ${response.status}）`);
    } catch (error) {
      tried.push(`${home}（${error?.message ?? error}）`);
    }
  }
  // 都不通时把 DSH_HOME 还原成调用前的值，避免把「候选里最后一个」当成事实。
  if (originalHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = originalHome;
  return { home: '', tried };
}
