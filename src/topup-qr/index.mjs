// 打赏出码引擎 —— 从 qqagent 的 topup-qr 技能移植（v3.0.3）。
//
// 职责很窄：调用本目录 runtime/capture.mjs 现场打开浏览器，去 DeepSeek 充值页下单、
// 截下二维码、本地解码验证，把 PNG 字节交给调用方；需要人工登录时另起 login.mjs 弹窗。
// 不认识 QQ、不直接发送消息，「发不发、发给谁」由 bridge 的 HTTP 端点决定。
//
// 原技能的 ctx.sender 发送逻辑和 hooks 注入已删，抓码/解码代码原样保留，
// 所以运行时行为（金额、支付方式、登录态目录、只下单不付款）和 qqagent 时代一致。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_TIMEOUT_MS = 90 * 1000;
const LOGIN_WINDOW_THROTTLE_MS = 120 * 1000;
const DEFAULT_KEYWORDS = ['打赏', '赞助', '赏你白饭吃', '赏白饭', '赏你饭'];

export const TOPUP_QR_KEYWORDS = DEFAULT_KEYWORDS;

export function normalizeTopupQrConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const keywords = Array.isArray(c.keywords) && c.keywords.length
    ? c.keywords.map((w) => String(w ?? '').trim()).filter(Boolean)
    : DEFAULT_KEYWORDS.slice();
  return {
    enabled: c.enabled !== false,
    amount: String(c.amount ?? '6').replace(/[^\d.]/g, '') || '6',
    method: String(c.method || '').toLowerCase() === 'alipay' ? 'alipay' : 'wechat',
    keywords,
    cooldownSeconds: c.cooldownSeconds === undefined || c.cooldownSeconds === null ? 30 : Math.max(0, Number(c.cooldownSeconds) || 0),
    dailyLimit: Math.max(0, Number(c.dailyLimit) || 0),
    timeoutMs: Math.max(20000, Number(c.timeoutMs) || DEFAULT_TIMEOUT_MS),
    chromePath: String(c.chromePath || '').trim(),
    caption: String(c.caption || '').trim(),
    openLoginWindow: c.openLoginWindow !== false,
    headed: c.headed !== false,
    // 复用同一个 Chrome 进程（登录态跨出码稳定；DeepSeek 会踢掉反复冷启动的会话）
    persistBrowser: c.persistBrowser !== false
  };
}

function resolveNodeBinary() {
  const exe = String(process.execPath || '');
  const base = path.basename(exe).toLowerCase();
  if (base === 'node' || base === 'node.exe') return exe;
  return 'node';
}

function findBrowser(cfgPath) {
  const explicit = String(cfgPath || process.env.CHROME_PATH || '').trim();
  if (explicit) return explicit;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch { /* ignore */ }
  }
  return '';
}

function parseLastJson(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      return JSON.parse(line);
    } catch { /* 继续往上找 */ }
  }
  return null;
}

function dayKey(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function stampFor(now) {
  const d = new Date(now);
  return `${dayKey(now).replace(/-/g, '')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
}

const FAIL_TEXT = {
  'no-browser': { replyText: '这台电脑上没找到能用的浏览器，先出不了码，等主人处理一下～', hint: '浏览器缺失，已通知主人；别重试。' },
  'need-login': { replyText: '充值后台需要主人先登录一次，登录窗已经弹出来了，登完再让我出码～', hint: '登录窗已自动弹出（若被节流，请主人手动运行登录脚本）；稍后让主人再试。' },
  'challenge': { replyText: '平台弹了个人机验证，得主人在那个窗口里点一下，然后我再出码～', hint: '反爬挑战没自动过；让主人处理窗口后再试，别连续重试。' },
  'amount-failed': { replyText: '金额没被充值页接受，出不了码，换个金额再试试？', hint: '可能是平台对金额有限制；让对方换 6 元之类常见金额。' },
  'pay-failed': { replyText: '支付方式那一步没点下去，等一两分钟再试一次。', hint: '平台页面结构可能变了或网络抖了；别连续重试。' },
  'daily-limit': { replyText: '今天出码次数已经用完了，明天再来吧～', hint: '配置里的 dailyLimit 到了；不需要重试。' },
  'qr-timeout': { replyText: '这次充值页出码太慢，超时了，等一两分钟再试一次。', hint: '超时；别马上重试，至少隔 30 秒。' },
  'invalid-qr': { replyText: '截到的二维码本地解不出来，这张不敢发，等一两分钟再试一次。', hint: '解码失败，图已丢弃；别把这张发出去。' },
  'page-error': { replyText: '充值页这轮没打开成功，等一两分钟再试一次。', hint: '页面出错；稍后重试。' },
  'exec-failed': { replyText: '出码程序没跑起来，等一两分钟再试一次。', hint: '本地执行失败；若持续出现让主人看 bridge 日志。' },
  'no-output': { replyText: '出码程序没有返回结果，等一两分钟再试一次。', hint: '脚本无输出；稍后重试。' },
  'capture-failed': { replyText: '这轮没抓到二维码，等一两分钟再试一次。', hint: '抓码失败；稍后重试。' },
  'send-failed': { replyText: '码出来了但发送没成功，等一两分钟再试一次。', hint: '发送通道失败；别重发同一张（可能已占用冷却）。' },
  'not-triggered': { replyText: '打赏出码现在是关着的。', hint: '功能被关闭；不要重试。' },
  'cooldown': { replyText: '刚出过码，先别急，等一会儿再说～', hint: '冷却中，别再调。' },
  'busy': { replyText: '上一张码还在出，稍等一下～', hint: '上一单还没跑完，别并行重试。' }
};

export function createTopupQrEngine({ rootDir, profileDir, workDir = '', captureScript, loginScript, getConfig, log = () => {} }) {
  const baseDir = path.resolve(String(rootDir || path.join(process.cwd(), 'state', 'topup-qr')));
  const capturePath = path.resolve(String(captureScript || path.join(baseDir, 'runtime', 'capture.mjs')));
  const loginPath = path.resolve(String(loginScript || path.join(baseDir, 'runtime', 'login.mjs')));
  const profilePath = path.resolve(String(profileDir || path.join(baseDir, 'profile')));
  const workPath = path.resolve(String(workDir || path.join(baseDir, 'out')));
  const readCfg = typeof getConfig === 'function' ? getConfig : () => ({});
  let queue = Promise.resolve();
  let busy = false;
  let loginSpawnedAt = 0;

  function cfgNow() {
    return normalizeTopupQrConfig(readCfg());
  }

  function ensureDirs() {
    for (const dir of [baseDir, profilePath, workPath]) fs.mkdirSync(dir, { recursive: true });
  }

  function runNode(scriptPath, args, timeoutMs) {
    return new Promise((resolve) => {
      ensureDirs();
      execFile(
        resolveNodeBinary(),
        [scriptPath, ...args],
        {
          cwd: baseDir,
          timeout: Math.max(20000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS) + 20000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          env: { ...process.env }
        },
        (error, stdout, stderr) => {
          const parsed = parseLastJson(stdout) || parseLastJson(stderr);
          if (parsed) return resolve(parsed);
          if (error) {
            const reason = error.killed ? 'qr-timeout' : (error.code === 'ENOENT' ? 'no-browser' : 'exec-failed');
            return resolve({ ok: false, reason, detail: String(error.message || error).slice(0, 300) });
          }
          resolve({ ok: false, reason: 'no-output', detail: String(stderr || stdout || '').slice(0, 300) });
        }
      );
    });
  }

  async function capture(amount) {
    const previous = queue;
    let release;
    queue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      const cfg = cfgNow();
      const now = Date.now();
      const out = path.join(workPath, `qr-${stampFor(now)}-${Math.random().toString(36).slice(2, 7)}.png`);
      const args = [
        '--amount', String(amount || cfg.amount),
        '--method', cfg.method,
        '--profile', profilePath,
        '--out', out,
        '--timeout', String(cfg.timeoutMs)
      ];
      const browser = findBrowser(cfg.chromePath);
      if (cfg.headed) args.push('--headed');
      if (cfg.persistBrowser) args.push('--persist');
      if (browser) args.push('--browser', browser);
      log(`topup-qr 开始抓码：amount=${amount || cfg.amount} method=${cfg.method} browser=${browser || '(auto)'}`);
      const result = await runNode(capturePath, args, cfg.timeoutMs);
      if (!result?.ok) {
        log(`topup-qr 抓码失败：${result?.reason || 'capture-failed'} ${String(result?.detail || '').slice(0, 200)}`);
        return { ok: false, reason: String(result?.reason || 'capture-failed'), detail: String(result?.detail || '') };
      }
      if (result.decoded !== true) return { ok: false, reason: 'invalid-qr', detail: '二维码本地解码失败' };
      const filePath = String(result.file || out);
      if (!fs.existsSync(filePath)) return { ok: false, reason: 'invalid-qr', detail: `截图文件不存在：${filePath}` };
      const buffer = fs.readFileSync(filePath);
      if (!buffer.length) return { ok: false, reason: 'invalid-qr', detail: '截图文件为空' };
      log(`topup-qr 抓码成功：${result.qrW || '?'}x${result.qrH || '?'} ${Math.round(buffer.length / 1024)}KB host=${result.payloadHost || '?'}`);
      return {
        ok: true,
        file: filePath,
        buffer,
        mimeType: 'image/png',
        amount: String(result.amount || amount || cfg.amount),
        method: String(result.method || cfg.method),
        orderText: String(result.orderText || ''),
        payloadHost: String(result.payloadHost || ''),
        browser: String(result.browser || browser || '')
      };
    } finally {
      release();
    }
  }

  function openLoginWindow() {
    const now = Date.now();
    if (now - loginSpawnedAt < LOGIN_WINDOW_THROTTLE_MS) return { ok: false, reason: 'login-throttled' };
    loginSpawnedAt = now;
    try {
      ensureDirs();
      const cfg = cfgNow();
      const args = ['--profile', profilePath, '--timeout', '600'];
      if (cfg.persistBrowser) args.push('--persist');
      const browser = findBrowser(cfg.chromePath);
      if (browser) args.push('--browser', browser);
      const child = execFile(resolveNodeBinary(), [loginPath, ...args], {
        cwd: baseDir,
        windowsHide: false,
        detached: true,
        stdio: 'ignore',
        env: { ...process.env }
      });
      child.unref?.();
      log('topup-qr 已弹出 DeepSeek 登录窗');
      return { ok: true, reason: 'login-window-opened' };
    } catch (error) {
      log(`topup-qr 登录窗打开失败：${error?.message || error}`);
      return { ok: false, reason: 'login-failed', detail: String(error?.message || error) };
    }
  }

  function buildCaption(cfg, amount) {
    const template = cfg.caption || '扫这个码付 ${amount} 块，帮我充下 DeepSeek 的 API，15 分钟内有效～';
    return template.replace(/\$\{amount\}/g, String(amount)).slice(0, 200);
  }

  function fail(reason, extra = {}) {
    const text = FAIL_TEXT[reason] || FAIL_TEXT['exec-failed'];
    return {
      ok: true,
      result: reason,
      imageSent: false,
      replyText: text.replyText,
      hint: text.hint,
      ...extra
    };
  }

  // 完整一轮：冷却/额度检查 → 抓码 → need-login 时弹窗 → 发图（调用方注入）→ 记状态。
  // 调用方必须提供 getState()/saveState()/sendImage({buffer,caption})。
  async function generate({ key = '', amount = '', reason = '', getState, saveState, sendImage } = {}) {
    const cfg = cfgNow();
    if (!cfg.enabled) return fail('not-triggered');
    if (typeof sendImage !== 'function') return fail('send-failed', { detail: '缺少发送通道' });
    if (busy) return fail('busy');
    const st = (typeof getState === 'function' ? getState() : null) || {};
    const now = Date.now();
    const lastAt = Number(st.topupQrLastAt) || 0;
    if (lastAt && now - lastAt < cfg.cooldownSeconds * 1000) return fail('cooldown');
    const today = dayKey(now);
    let count = Number(st.topupQrCount) || 0;
    if (String(st.topupQrDay || '') !== today) count = 0;
    if (cfg.dailyLimit > 0 && count >= cfg.dailyLimit) return fail('daily-limit');
    busy = true;
    try {
      st.topupQrLastAt = now;
      if (String(st.topupQrDay || '') !== today) {
        st.topupQrDay = today;
        st.topupQrCount = 0;
      }
      const cap = await capture(amount);
      if (!cap.ok) {
        if ((cap.reason === 'need-login' || cap.reason === 'challenge') && cfg.openLoginWindow) openLoginWindow();
        const out = fail(cap.reason, { detail: cap.detail || '' });
        typeof saveState === 'function' && saveState();
        return out;
      }
      const caption = buildCaption(cfg, cap.amount);
      try {
        const sent = await sendImage({ buffer: cap.buffer, caption, amount: cap.amount });
        st.topupQrSentAt = Date.now();
        st.topupQrCount = (Number(st.topupQrCount) || 0) + 1;
        typeof saveState === 'function' && saveState();
        return {
          ok: true,
          result: 'ok',
          imageSent: true,
          amount: cap.amount,
          mode: 'fresh',
          decoded: true,
          payloadHost: cap.payloadHost,
          orderText: cap.orderText,
          bytes: cap.buffer.length,
          caption,
          messageId: sent?.messageId ?? null,
          replyText: '',
          hint: '码已经和图一起发出去了；这轮不要再补文字或表情，直接收尾。'
        };
      } catch (error) {
        log(`topup-qr 发图失败：${error?.message || error}`);
        const out = fail('send-failed', { detail: String(error?.message || error) });
        typeof saveState === 'function' && saveState();
        return out;
      }
    } finally {
      busy = false;
    }
  }

  return { baseDir, capture, openLoginWindow, generate };
}
