// 极简 CDP（Chrome DevTools Protocol）客户端：发命令、收事件，够抓码用。

import { connectWebSocket } from './ws.mjs';

export class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();   // `${sessionId}|${method}` -> Set(fn)

    ws.onMessage((text) => {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method} 失败：${msg.error.message || JSON.stringify(msg.error)}`));
        else p.resolve(msg.result || {});
        return;
      }
      if (!msg.method) return;
      const key = `${msg.sessionId || ''}|${msg.method}`;
      const set = this.handlers.get(key);
      if (set) for (const fn of set) { try { fn(msg.params, msg); } catch { /* 忽略 */ } }
      const any = this.handlers.get(`*|${msg.method}`);
      if (any) for (const fn of any) { try { fn(msg.params, msg); } catch { /* 忽略 */ } }
    });

    ws.onClose((error) => {
      for (const p of this.pending.values()) p.reject(error || new Error('CDP 连接已断开'));
      this.pending.clear();
    });
  }

  static async connect(wsUrl) {
    const ws = await connectWebSocket(wsUrl);
    return new CdpClient(ws);
  }

  send(method, params = {}, sessionId = '', timeoutMs = 30000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      this.ws.send(JSON.stringify(msg));
    });
  }

  on(method, fn, sessionId = '') {
    const key = `${sessionId}|${method}`;
    if (!this.handlers.has(key)) this.handlers.set(key, new Set());
    this.handlers.get(key).add(fn);
    return () => { this.handlers.get(key)?.delete(fn); };
  }

  /** 求值表达式，返回 JS 值（结构化克隆）。 */
  async eval(expression, sessionId, timeoutMs = 20000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true
    }, sessionId, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面求值失败：${d.text || d.exception?.description || '未知'}`);
    }
    return r.result?.value;
  }

  close() {
    try { this.ws.close(); } catch { /* 忽略 */ }
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
