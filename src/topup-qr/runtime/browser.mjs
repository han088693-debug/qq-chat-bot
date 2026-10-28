// 找到本机浏览器、带独立配置目录启动、等 DevTools 端口就绪。
//
// 不下载 Chromium：直接用系统已有的 Chrome / Edge（几乎所有 Windows 都有），
// 这样技能包才能压在 8MB 以内。找不到浏览器时给出明确原因，让机器人照实说。

import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const IS_WIN = process.platform === 'win32';

/** 按常见安装位置找浏览器。返回 { path, name } 或 null。 */
export function findBrowser(explicitPath = '') {
  const explicit = String(explicitPath || '').trim().replace(/^["']|["']$/g, '');
  if (explicit) {
    try { if (fs.existsSync(explicit)) return { path: explicit, name: path.basename(explicit) }; } catch { /* 继续找 */ }
  }
  if (process.env.QQ_AGENT_CHROME_PATH && fs.existsSync(process.env.QQ_AGENT_CHROME_PATH)) {
    return { path: process.env.QQ_AGENT_CHROME_PATH, name: path.basename(process.env.QQ_AGENT_CHROME_PATH) };
  }

  const roots = [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
    process.env.PROGRAMW6432
  ].filter(Boolean);

  const candidates = [];
  if (IS_WIN) {
    for (const r of roots) {
      candidates.push(path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge'
    );
  }

  for (const c of candidates) {
    try { if (fs.existsSync(c)) return { path: c, name: path.basename(c) }; } catch { /* 下一个 */ }
  }
  return null;
}

/** 让系统分配一个空闲端口（避免和别的调试实例撞车）。 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function httpJson(port, pathname) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 1500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function waitDevtools(port, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null && child.exitCode !== undefined) return null;
    const info = await httpJson(port, '/json/version');
    if (info?.webSocketDebuggerUrl) return info;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/**
 * 启动浏览器。
 * @returns {Promise<{child, port, wsUrl, executable, headless}>}
 */
export async function launchBrowser({ executable, profileDir, headless = true, extraArgs = [], timeoutMs = 25000 } = {}) {
  fs.mkdirSync(profileDir, { recursive: true });
  const port = await freePort();
  const baseArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--window-size=1280,1000',
    ...extraArgs
  ];

  const modes = headless ? [['--headless=new'], ['--headless']] : [[]];
  let lastError = null;

  for (const modeArgs of modes) {
    const args = [...modeArgs, ...baseArgs, 'about:blank'];
    let child;
    try {
      child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: headless });
    } catch (error) {
      lastError = error;
      continue;
    }
    child.on('error', (e) => { lastError = e; });
    const info = await waitDevtools(port, child, timeoutMs);
    if (info?.webSocketDebuggerUrl) {
      return { child, port, wsUrl: info.webSocketDebuggerUrl, executable, headless };
    }
    closeChild(child);
    lastError = new Error('DevTools 端口没起来（浏览器可能启动失败或版本过旧）');
  }
  throw lastError || new Error('浏览器启动失败');
}

/** 读 Chrome 写在配置目录里的 DevToolsActivePort（运行中才有，两行：端口、ws 路径）。 */
export function readPortFile(profileDir) {
  try {
    const file = path.join(profileDir, 'DevToolsActivePort');
    const text = fs.readFileSync(file, 'utf8');
    const [portStr, wsPath] = String(text).split(/\r?\n/);
    const port = Number(portStr);
    if (!port || !wsPath) return null;
    return { port, wsPath: String(wsPath).trim(), mtime: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * 持久浏览器：同一个 profile 复用同一个进程，进程活着就不重开。
 * DeepSeek 的登录态在反复开关浏览器时会掉，所以出码/登录都走这个入口。
 * 已经有一个实例（DevToolsActivePort 还连得上）就直接复用，返回的 child 为 null。
 */
export async function ensureBrowser({ executable, profileDir, headless = false, extraArgs = [], timeoutMs = 25000 } = {}) {
  fs.mkdirSync(profileDir, { recursive: true });
  const before = readPortFile(profileDir);
  if (before) {
    const info = await httpJson(before.port, '/json/version');
    if (info?.webSocketDebuggerUrl) {
      return { child: null, port: before.port, wsUrl: info.webSocketDebuggerUrl, executable, headless, reused: true };
    }
  }

  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--restore-last-session',
    '--window-size=1280,1000',
    ...extraArgs,
    'about:blank'
  ];
  if (headless) args.unshift('--headless=new');

  const child = spawn(executable, args, { stdio: 'ignore', windowsHide: headless, detached: true });
  child.unref();
  child.on('error', () => { /* 等下面的循环报错 */ });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null && child.exitCode !== undefined) break;
    const cur = readPortFile(profileDir);
    if (cur && (!before || cur.mtime !== before.mtime || cur.port !== before.port)) {
      const info = await httpJson(cur.port, '/json/version');
      if (info?.webSocketDebuggerUrl) {
        return { child, port: cur.port, wsUrl: info.webSocketDebuggerUrl, executable, headless, reused: false };
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  closeChild(child);
  throw new Error('DevTools 端口没起来（浏览器可能启动失败，或同一配置目录已有实例）');
}

/** 关掉我们启动的那个浏览器（Windows 上要连子进程一起收）。 */
export function closeChild(child) {
  if (!child || child.killed) return;
  try {
    if (IS_WIN && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch { /* 忽略 */ }
}
