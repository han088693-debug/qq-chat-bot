// 一次性登录助手（可分发版）：用独立配置目录打开 DeepSeek 登录页，
// 人在窗口里登录，脚本轮询到登录成功就自己关窗。
//
// 分发场景下这一步无法省略：登录 = 身份验证（短信/密码/扫码），
// 每个使用者必须为自己的账号做一次。之后会话存在 profile/ 里，长期复用。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, sleep } from './cdp.mjs';
import { findBrowser, launchBrowser, closeChild, ensureBrowser } from './browser.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');

const argv = process.argv.slice(2);
const argOf = (name, dflt = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
// 持久模式：登录窗和出码共用同一个 Chrome 进程，登完浏览器不关，登录态直接给抓码用。
const PERSIST = argv.includes('--persist');

const profileDir = argOf('profile', path.join(SKILL_DIR, '.profile'));
const browserPath = argOf('browser', '');
const timeoutMs = Math.max(60000, (Number(argOf('timeout', '600')) || 600) * 1000);

let child = null;
let cdp = null;
let targetId = '';
let finished = false;
const done = (obj) => { if (finished) return; finished = true; console.log(JSON.stringify(obj)); };

try {
  const found = findBrowser(browserPath);
  if (!found) {
    done({ ok: false, reason: 'no-browser', detail: '本机没找到 Chrome / Edge' });
  } else {
    const launched = PERSIST
      ? await ensureBrowser({ executable: found.path, profileDir, headless: false, timeoutMs: 25000 })
      : await launchBrowser({
        executable: found.path,
        profileDir,
        headless: false,
        timeoutMs: 25000
      });
    child = launched.child;
    cdp = await CdpClient.connect(launched.wsUrl);

    const created = await cdp.send('Target.createTarget', { url: 'https://platform.deepseek.com/sign_in' });
    targetId = created.targetId;
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const sid = attached.sessionId;
    await cdp.send('Page.enable', {}, sid);
    await cdp.send('Runtime.enable', {}, sid);

    const deadline = Date.now() + timeoutMs;
    let logged = false;
    let lastUrl = '';
    while (Date.now() < deadline) {
      await sleep(2500);
      const info = await cdp.eval(`(() => ({ url: location.href, text: (document.body ? document.body.innerText : '').slice(0, 2000) }))()`, sid).catch(() => null);
      if (!info) continue;
      lastUrl = info.url;
      // 人机验证 / 反爬挑战：等它自己过（headed 下点一下就行）
      if (/确认您是人类|安全检查|Just a moment|Verify you are human|Checking your browser/i.test(String(info.text || ''))) continue;
      if (/sign_?in|login/i.test(info.url)) continue;
      if (/充值|余额|API keys|用量/.test(info.text || '')) { logged = true; break; }
    }

    if (logged) {
      done({ ok: true, url: lastUrl });
      await sleep(1200);
    } else {
      done({ ok: false, reason: 'timeout', detail: `等了 ${Math.round(timeoutMs / 1000)} 秒仍未检测到登录成功` });
    }
  }
} catch (error) {
  done({ ok: false, reason: 'launch-failed', detail: String(error?.message ?? error) });
} finally {
  try { if (cdp && targetId) await cdp.send('Target.closeTarget', { targetId }); } catch { /* 忽略 */ }
  try { cdp?.close(); } catch { /* 忽略 */ }
  if (!PERSIST) closeChild(child);
  await sleep(150);
}

