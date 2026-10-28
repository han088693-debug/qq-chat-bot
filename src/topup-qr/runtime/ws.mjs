// 极简 WebSocket 客户端（RFC 6455），只为说 Chrome DevTools 协议。
//
// 为什么自己写：市场分发的技能包上限是 8MB / 100 个文件，而 playwright-core 有
// 163 个文件、13.9MB —— 根本进不了包。Node 20 又没有内置 WebSocket 客户端，
// 所以这里用 node:net 手写一个够用的实现（文本帧 + 分片 + ping/pong），零依赖。
//
// 只实现客户端必需的部分：握手、掩码发送、接收分片拼装、ping 回 pong、关闭。

import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/**
 * @param {string} urlStr ws://127.0.0.1:9222/devtools/browser/xxx
 * @returns {Promise<{send:(s:string)=>void, close:()=>void,
 *                    onMessage:(cb:(s:string)=>void)=>void,
 *                    onClose:(cb:(e?:Error)=>void)=>void}>}
 */
export function connectWebSocket(urlStr, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (error) { reject(error); return; }

    const secure = u.protocol === 'wss:';
    const port = Number(u.port || (secure ? 443 : 80));
    const host = u.hostname;
    const pathQuery = `${u.pathname || '/'}${u.search || ''}`;
    const key = crypto.randomBytes(16).toString('base64');

    const sock = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: false })
      : net.connect({ host, port });

    let phase = 'handshake';
    let buf = Buffer.alloc(0);
    let fragments = [];
    let closed = false;
    const msgHandlers = new Set();
    const closeHandlers = new Set();

    const timer = setTimeout(() => fail(new Error('WebSocket 握手指令超时')), timeoutMs);

    function fail(error) {
      if (phase === 'open') { emitClose(error); return; }
      cleanup();
      reject(error);
    }

    function cleanup() {
      try { sock.destroy(); } catch { /* 忽略 */ }
      clearTimeout(timer);
    }

    function emitClose(error) {
      if (closed) return;
      closed = true;
      cleanup();
      for (const cb of closeHandlers) { try { cb(error); } catch { /* 忽略 */ } }
    }

    function deliver(text) {
      for (const cb of msgHandlers) { try { cb(text); } catch { /* 忽略 */ } }
    }

    function sendFrame(opcode, payload) {
      if (sock.destroyed) return;
      const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
      const len = data.length;
      let header;
      if (len < 126) {
        header = Buffer.alloc(2);
        header[1] = 0x80 | len;                       // 客户端必须掩码
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[1] = 0x80 | 127;
        header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
        header.writeUInt32BE(len % 0x100000000, 6);
      }
      header[0] = 0x80 | opcode;                      // FIN=1
      const mask = crypto.randomBytes(4);
      const body = Buffer.from(data);
      for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
      try { sock.write(Buffer.concat([header, mask, body])); } catch { /* 断开中 */ }
    }

    function handleFrame(payload, opcode, fin) {
      if (opcode === OP_PING) { sendFrame(OP_PONG, payload); return; }
      if (opcode === OP_PONG) return;
      if (opcode === OP_CLOSE) {
        try { sendFrame(OP_CLOSE, Buffer.alloc(0)); } catch { /* 忽略 */ }
        try { sock.end(); } catch { /* 忽略 */ }
        emitClose(null);
        return;
      }
      if (opcode === OP_TEXT || opcode === OP_BINARY) {
        if (fin) { deliver(payload.toString('utf8')); return; }
        fragments = [payload];
        return;
      }
      if (opcode === 0x0) {                            // 续帧
        fragments.push(payload);
        if (fin) {
          const all = Buffer.concat(fragments);
          fragments = [];
          deliver(all.toString('utf8'));
        }
      }
    }

    function parseFrames() {
      for (;;) {
        if (buf.length < 2) return;
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = buf.readUInt32BE(2) * 0x100000000 + buf.readUInt32BE(6);
          off = 10;
        }
        let mask = null;
        if (masked) {
          if (buf.length < off + 4) return;
          mask = buf.subarray(off, off + 4);
          off += 4;
        }
        if (buf.length < off + len) return;
        let payload = buf.subarray(off, off + len);
        if (mask) {
          const copy = Buffer.from(payload);
          for (let i = 0; i < copy.length; i += 1) copy[i] ^= mask[i % 4];
          payload = copy;
        }
        buf = buf.subarray(off + len);
        handleFrame(payload, opcode, fin);
      }
    }

    sock.on('error', (error) => fail(error));
    sock.on('close', () => emitClose(null));

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (phase === 'handshake') {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = buf.subarray(0, idx).toString('latin1');
        buf = buf.subarray(idx + 4);
        if (!/^HTTP\/1\.[01] 101/i.test(head)) { fail(new Error(`WebSocket 握手被拒：${head.split('\r\n')[0]}`)); return; }
        phase = 'open';
        clearTimeout(timer);
        resolve({
          send: (s) => sendFrame(OP_TEXT, s),
          close: () => {
            try { sendFrame(OP_CLOSE, Buffer.alloc(0)); } catch { /* 忽略 */ }
            setTimeout(() => { try { sock.end(); } catch { /* 忽略 */ } }, 100);
          },
          onMessage: (cb) => { msgHandlers.add(cb); },
          onClose: (cb) => { closeHandlers.add(cb); }
        });
      }
      if (phase === 'open') parseFrames();
    });

    sock.on('connect', () => {
      const req = [
        `GET ${pathQuery} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        'User-Agent: qq-agent-topup/1.0',
        '',
        ''
      ].join('\r\n');
      try { sock.write(req); } catch (error) { fail(error); }
    });
  });
}
