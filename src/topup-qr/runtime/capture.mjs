// 抓码主流程（零第三方依赖）：CDP 驱动系统 Chrome，充值页下单、截二维码、解码验证。
//
// 只下单、不付款。产出 JSON（stdout 最后一行）。
//
// 2026-10-27 适配：DeepSeek 充值页改版成「金额 → 下一步 → 支付方式 → 下一步 → 二维码」的
// 分步流程（旧版是单页一个「去支付」按钮）；金额单位默认 USD，微信/支付宝只在 CNY 下出现。
// 所以这里先切 CNY，再点「自定义」填金额，选微信，然后连点「下一步/去支付」直到 canvas 出现。
// 页面结构再变时，加 TOPUP_QR_DEBUG=1 跑一遍，stderr 会打出每一步的按钮/输入框/页面文本。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// jsQR 是 UMD 包，但项目和它所在的 package.json 声明了 type=module，
// 所以必须用 .cjs 后缀才会被当成 CommonJS 加载（否则 ESM 解析会报"没有 default 导出"）。
import jsQR from '../vendor/jsQR.cjs';
import { CdpClient, sleep } from './cdp.mjs';
import { findBrowser, launchBrowser, closeChild, ensureBrowser } from './browser.mjs';
import { decodePng } from './png.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');

const argv = process.argv.slice(2);
const argOf = (name, dflt = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const hasFlag = (name) => argv.includes(`--${name}`);

const amount = String(argOf('amount', '6')).replace(/[^\d.]/g, '') || '6';
const method = String(argOf('method', 'wechat')).toLowerCase() === 'alipay' ? 'alipay' : 'wechat';
const profileDir = argOf('profile', path.join(SKILL_DIR, '.profile'));
const browserPath = argOf('browser', '');
const timeoutMs = Math.max(20000, Number(argOf('timeout', '90000')) || 90000);
const outPath = argOf('out', path.join(SKILL_DIR, `qr-${Date.now()}.png`));
// 允许覆盖入口 URL：页面改版/带参数（如 ?currency=CNY）时方便单独验证。
const targetUrl = argOf('url', 'https://platform.deepseek.com/top_up');
const DEBUG = process.env.TOPUP_QR_DEBUG === '1';
// 持久浏览器：复用同一个 Chrome 进程（登录态不会因为反复开关而掉）。
const PERSIST = hasFlag('persist');

let finished = false;
const done = (obj) => {
  if (finished) return;
  finished = true;
  console.log(JSON.stringify(obj));
};

const hardStop = setTimeout(() => done({ ok: false, reason: 'page-error', detail: `整体超时 ${Math.round(timeoutMs / 1000)} 秒` }), timeoutMs + 5000);

let child = null;
let cdp = null;
let sessionId = '';
let targetId = '';

/** 页面快照（排障用）：按钮文本、单选框、可见输入框、页面文本前 900 字。 */
async function snapshot(label) {
  if (!DEBUG || !cdp || !sessionId) return null;
  const info = await cdp.eval(`(() => {
    const rectOk = (r) => r.width >= 2 && r.height >= 2;
    const btns = [...document.querySelectorAll('button, [role="button"], .ds-button, [class*="btn"], [role="tab"], [role="radio"]')]
      .filter((el) => rectOk(el.getBoundingClientRect()))
      .map((el) => ({ tag: el.tagName, cls: String(el.className || '').slice(0, 46), txt: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 24) }))
      .slice(0, 24);
    const radios = [...document.querySelectorAll('input[type=radio]')].map((r) => ({ name: r.name, value: r.value, checked: r.checked, label: (r.closest('label')?.innerText || r.parentElement?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 20) }));
    const inputs = [...document.querySelectorAll('input')].filter((el) => el.type !== 'radio' && el.type !== 'checkbox' && rectOk(el.getBoundingClientRect())).map((el) => ({ type: el.type, name: el.name, ph: String(el.placeholder || '').slice(0, 20), value: el.value }));
    const canvases = [...document.querySelectorAll('canvas')].map((c) => { const r = c.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; }).filter((o) => o.w > 40);
    const body = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ');
    return { href: location.href, btns, radios, inputs, canvases, body: body.slice(0, 900) };
  })()`, sessionId).catch((e) => ({ error: String(e?.message ?? e) }));
  console.error(`[dbg:${label}] ${JSON.stringify(info)}`);
  return info;
}

async function clickRect(rect) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y }, sessionId).catch(() => {});
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, sessionId).catch(() => {});
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, sessionId).catch(() => {});
}

/** 找可见的可点元素：优先精确/包含匹配文本。 */
async function findByText(pattern, selector = 'button, [role="button"], .ds-button, [class*="btn"], [role="tab"], [role="radio"], label, div, span') {
  return cdp.eval(`(() => {
    const re = ${pattern};
    const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const el = els.find((e) => {
      const t = (e.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!t || t.length > 24) return false;
      const r = e.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      return re.test(t);
    });
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, txt: (el.textContent || '').trim().slice(0, 24) };
  })()`, sessionId).catch(() => null);
}

try {
  const found = findBrowser(browserPath);
  if (!found) {
    done({ ok: false, reason: 'no-browser', detail: '本机没找到 Chrome / Edge（可设置 chromePath 指定）' });
  } else {
    const launched = PERSIST
      ? await ensureBrowser({ executable: found.path, profileDir, headless: !hasFlag('headed'), timeoutMs: 25000 })
      : await launchBrowser({
        executable: found.path,
        profileDir,
        headless: !hasFlag('headed'),
        timeoutMs: 25000
      });
    child = launched.child;
    cdp = await CdpClient.connect(launched.wsUrl);

    const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
    targetId = created.targetId;
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    sessionId = attached.sessionId;

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.navigate', { url: targetUrl }, sessionId);

    // 等页面加载完（readyState + 一点余量给前端渲染）
    const navDeadline = Date.now() + 35000;
    while (Date.now() < navDeadline) {
      const ready = await cdp.eval('document.readyState', sessionId, 5000).catch(() => '');
      if (ready === 'complete') break;
      await sleep(300);
    }
    await sleep(2200);

    // 反爬/人机验证页（Cloudflare / AWS WAF）：headed 下通常自动通过，等一会儿再看。
    // 一直不过就放弃，让主人手动点一下（另外弹登录窗）。
    let challengeMs = 0;
    let challenged = false;
    while (challengeMs < 70000) {
      const text = await cdp.eval(`(() => (document.body ? document.body.innerText : '').slice(0, 500))()`, sessionId).catch(() => '');
      if (!/确认您是人类|安全检查|Just a moment|Verify you are human|Checking your browser|人机验证/i.test(String(text || ''))) break;
      challenged = true;
      if (!challengeMs) snapshot('challenge').catch(() => {});
      await sleep(1500);
      challengeMs += 1500;
    }
    if (challenged) await sleep(1000);

    const href = await cdp.eval('location.href', sessionId).catch(() => '');
    if (/sign_?in|login/i.test(String(href))) {
      done({ ok: false, reason: 'need-login', detail: '被重定向到登录页' });
    } else if (challenged) {
      const remain = await cdp.eval(`(() => (document.body ? document.body.innerText : '').slice(0, 200))()`, sessionId).catch(() => '');
      done({ ok: false, reason: 'challenge', detail: '人机验证没过：' + String(remain || '').slice(0, 160) });
    } else {
      let methodNote = '';

      // ① 金额币种：微信/支付宝只在 CNY 下出现（页面默认可能是 USD）
      let currencyNote = '';
      const curBefore = await cdp.eval(`(() => ({
        seg: [...document.querySelectorAll('[class*="segmented"]')].map((e) => ({ t: (e.textContent || '').trim(), sel: String(e.className || '').includes('selec') })),
        methods: [...document.querySelectorAll('input[name=paymentMethod]')].map((r) => r.value)
      }))()`, sessionId).catch(() => null);
      const cnyRect = await cdp.eval(`(() => {
        const el = [...document.querySelectorAll('[class*="segmented"], div, button, span')].find((e) => {
          const t = (e.textContent || '').trim();
          const r = e.getBoundingClientRect();
          return t === 'CNY' && r.width >= 2 && r.height >= 2;
        });
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`, sessionId).catch(() => null);
      if (cnyRect) {
        await clickRect(cnyRect);
        await cdp.eval(`(() => { const el = [...document.querySelectorAll('[class*="segmented"], div, span')].find((e) => (e.textContent || '').trim() === 'CNY'); if (el) el.click(); })()`, sessionId).catch(() => {});
        await sleep(2500);
        const curAfter = await cdp.eval(`(() => ({
          seg: [...document.querySelectorAll('[class*="segmented"]')].map((e) => ({ t: (e.textContent || '').trim(), sel: String(e.className || '').includes('selec') })),
          methods: [...document.querySelectorAll('input[name=paymentMethod]')].map((r) => r.value),
          body: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 120)
        }))()`, sessionId).catch(() => null);
        if (DEBUG) console.error(`[dbg:currency-before] ${JSON.stringify(curBefore)}\n[dbg:currency-after] ${JSON.stringify(curAfter)}`);
        const methods = curAfter?.methods ?? [];
        if (!methods.some((m) => /wechat|alipay|wxpay/i.test(m))) {
          currencyNote = `切到 CNY 后仍没有微信/支付宝支付方式（当前：${methods.join('/') || '无'}）`;
        }
      } else {
        currencyNote = '页面上找不到 CNY 币种切换';
      }
      await snapshot('currency');

      // ② 自定义金额
      const custom = await findByText('/^自定义$/');
      if (custom) {
        await clickRect(custom);
        await sleep(500);
      } else {
        const radio = await cdp.eval(`(() => {
          const el = document.querySelector('input[name="topUpAmount"][value="-1"]');
          if (!el) return null;
          const t = el.closest('label') || el.parentElement || el;
          const r = t.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) return null;
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`, sessionId).catch(() => null);
        if (radio) {
          await clickRect(radio);
          await sleep(400);
        }
      }

      // ③ 找金额输入框：优先 placeholder 带「金额」的可见输入框
      const inputRect = await cdp.eval(`(() => {
        const ok = (el) => {
          const r = el.getBoundingClientRect();
          return el.type !== 'radio' && el.type !== 'checkbox' && r.width > 10 && r.height > 10;
        };
        const els = [...document.querySelectorAll('input')].filter(ok);
        const el = els.find((e) => /金额|amount/i.test(String(e.placeholder || '') + ' ' + String(e.name || ''))) || els[els.length - 1];
        if (!el) return null;
        el.setAttribute('data-qqa-amount', '1');
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`, sessionId).catch(() => null);

      if (!inputRect) {
        const info = await snapshot('no-amount-input');
        done({ ok: false, reason: 'amount-failed', detail: `自定义金额输入框没出现；页面：${info?.body ?? ''}` });
      } else {
        await clickRect(inputRect);
        await sleep(150);
        // 用原生 setter + input 事件（React 受控输入直接改 value 不生效）
        let value = await cdp.eval(`(() => {
          const el = document.querySelector('[data-qqa-amount="1"]');
          if (!el) return '';
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, ${JSON.stringify(amount)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return el.value;
        })()`, sessionId).catch(() => '');

        if (String(value) !== amount) {
          // 兜底：全选后模拟真实输入
          await cdp.eval(`(() => { const el = document.querySelector('[data-qqa-amount="1"]'); if (el) { el.focus(); el.select(); } })()`, sessionId).catch(() => {});
          await cdp.send('Input.insertText', { text: amount }, sessionId).catch(() => {});
          await sleep(200);
          value = await cdp.eval(`(() => { const el = document.querySelector('[data-qqa-amount="1"]'); return el ? el.value : ''; })()`, sessionId).catch(() => '');
        }

        if (String(value) !== amount) {
          done({ ok: false, reason: 'amount-failed', detail: `金额没填进去（当前 ${value}）` });
        } else {
          await snapshot('amount-filled');

          // ④ 支付方式：微信/支付宝（找不到就继续，页面可能默认已选或只有一种）
          const methodRadio = await cdp.eval(`(() => {
            const el = document.querySelector('input[name="paymentMethod"][value="${method}"]');
            if (el) {
              const t = el.closest('label') || el.parentElement || el;
              const r = t.getBoundingClientRect();
              if (r.width >= 2 && r.height >= 2) return { x: r.x + r.width / 2, y: r.y + r.height / 2, how: 'radio' };
            }
            const alt = [...document.querySelectorAll('label, [role="radio"], div, span')].find((e) => {
              const t = (e.textContent || '').replace(/\\s+/g, ' ').trim();
              const r = e.getBoundingClientRect();
              return t.length <= 12 && (t === '微信支付' || t === '支付宝' || t === '微信' || t === 'WeChat Pay') && r.width >= 2 && r.height >= 2;
            });
            if (!alt) return null;
            const r = alt.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, how: 'text' };
          })()`, sessionId).catch(() => null);
          if (methodRadio) {
            await clickRect(methodRadio);
            await sleep(600);
          } else {
            methodNote = '页面上没找到微信支付选项';
          }
          await snapshot('method');

          // ⑤ 连点「下一步 / 去支付」，每步等二维码 canvas（最多 3 步、每步 25 秒）
          const advanceRes = await (async () => {
            for (let step = 1; step <= 3; step += 1) {
              const btn = await findByText('/^(下一步|去支付|确认支付|立即支付|继续)$/');
              if (!btn) return { error: 'no-advance-button', step };
              await clickRect(btn);
              const qrDeadline = Date.now() + 25000;
              let qr = null;
              let limitHit = '';
              while (Date.now() < qrDeadline && !qr && !limitHit) {
                await sleep(700);
                qr = await cdp.eval(`(() => {
                  const c = [...document.querySelectorAll('canvas')].map((el) => {
                    const r = el.getBoundingClientRect();
                    return { x: r.x, y: r.y, w: r.width, h: r.height };
                  }).filter((o) => o.w >= 120 && o.h >= 120 && Math.abs(o.w - o.h) <= 12);
                  return c[0] || null;
                })()`, sessionId).catch(() => null);
                if (qr) break;
                const tail = await cdp.eval(`(() => (document.body ? document.body.innerText : '').slice(-500))()`, sessionId).catch(() => '');
                if (/今日上限|次数已达|24\s*小时后再试|请明日再试|已达.{0,6}上限/.test(String(tail))) {
                  limitHit = String(tail).replace(/\s+/g, ' ').slice(-140);
                }
              }
              if (qr) return { qr };
              if (limitHit) return { limitHit };
              await snapshot(`after-step-${step}`);
            }
            return { error: 'no-qr-after-steps' };
          })();

          if (advanceRes.qr) {
            const qrRect = advanceRes.qr;
            const orderText = await cdp.eval(`(() => {
              const t = document.body ? document.body.innerText : '';
              const m = t.match(/扫一扫付款[\\s\\S]{0,80}/);
              return m ? m[0].replace(/\\n+/g, ' / ').slice(0, 120) : '';
            })()`, sessionId).catch(() => '');

            fs.mkdirSync(path.dirname(outPath), { recursive: true });

            // ⑥ 截图 → 解码，最多重试 3 次。
            // ⚠️ canvas 元素出现 ≠ 二维码已经画完：紧接着截图会截到空白/半张 canvas，
            //    线上表现就是偶发 invalid-qr（明明订单独出来了，却报"取不到码"）。
            //    所以这里失败了再等 700ms 重截，而不是一次定生死。
            let payload = '';
            let lastError = '';
            let lastKb = 0;
            for (let attempt = 1; attempt <= 3 && !payload; attempt += 1) {
              try {
                const shot = await cdp.send('Page.captureScreenshot', {
                  format: 'png',
                  fromSurface: true,
                  captureBeyondViewport: false,
                  clip: { x: qrRect.x, y: qrRect.y, width: qrRect.w, height: qrRect.h, scale: 2 }
                }, sessionId, 30000);
                fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
                lastKb = Math.round(fs.statSync(outPath).size / 1024);
                const png = decodePng(fs.readFileSync(outPath));
                const res = jsQR(png.data, png.width, png.height);
                payload = res?.data || '';
                if (!payload) lastError = `第 ${attempt} 次截图解不出二维码`;
              } catch (error) {
                lastError = `第 ${attempt} 次截图/解码异常：${String(error?.message ?? error)}`;
              }
              if (!payload) await sleep(700);
            }

            if (!payload) {
              done({ ok: false, reason: 'invalid-qr', detail: lastError || '截图解不出二维码' });
            } else {
              let host = '';
              try { host = new URL(payload).host; } catch { host = payload.slice(0, 30); }
              done({
                ok: true,
                file: outPath,
                amount,
                method,
                qrW: Math.round(qrRect.w),
                qrH: Math.round(qrRect.h),
                orderText,
                kb: lastKb,
                decoded: true,
                payloadHost: host,
                payloadLength: payload.length,
                browser: path.basename(found.path),
                note: methodNote || undefined
              });
            }
          } else if (advanceRes.limitHit) {
            done({ ok: false, reason: 'daily-limit', detail: '平台拒绝创建订单：' + advanceRes.limitHit });
          } else if (advanceRes.error === 'no-advance-button') {
            const info = await snapshot('no-advance-button');
            done({ ok: false, reason: 'pay-failed', detail: `第 ${advanceRes.step} 步找不到「下一步/去支付」按钮；页面：${info?.body ?? ''}；按钮：${JSON.stringify(info?.btns ?? [])}` });
          } else {
            const hint = await cdp.eval(`(() => {
              const t = document.body ? document.body.innerText : '';
              return t.replace(/\\s+/g, ' ').slice(0, 300);
            })()`, sessionId).catch(() => '');
            done({ ok: false, reason: 'qr-timeout', detail: '连点下一步后 25 秒内没等到二维码；页面：' + (hint || '(空)') + (methodNote ? `；${methodNote}` : '') });
          }
        }
      }
    }
  }
} catch (error) {
  done({ ok: false, reason: 'page-error', detail: String(error?.message ?? error) });
} finally {
  clearTimeout(hardStop);
  try { if (cdp && targetId) cdp.send('Target.closeTarget', { targetId }, '').catch(() => {}); } catch { /* 忽略 */ }
  try { cdp?.close(); } catch { /* 忽略 */ }
  // 持久模式：浏览器留着（下次直接 attach），只关标签页。
  if (!PERSIST) closeChild(child);
  // 给 taskkill / socket 收尾一点时间，避免 stdout 被提前截断
  await sleep(120);
}
