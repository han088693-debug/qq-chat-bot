// 器官系统 · 存储与时间工具
//
// 每个会话一套独立目录：state/organs/<scope>/*.json
// scope 由会话 key 得到（private:123 → private_123），与 diary-lib 的目录规则一致。
// 写入一律「临时文件 + rename」，避免半截 JSON 把整个器官读崩。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function dayKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * ISO 时间戳/毫秒数 → **本地业务日**（YYYY-MM-DD）。
 *
 * 器官里的时间都存 UTC ISO，但「今天」是给人看的本地日期。直接 `String(iso).slice(0, 10)`
 * 拿到的是 UTC 日期：东八区凌晨 0–8 点会算成前一天 —— 日记日额度因此可以写超上限，
 * 结算验收器也会把「昨天」认错。凡是「这是哪一天」的判断一律走这里，别再手写 slice。
 */
export function localDayOf(value, fallback = new Date()) {
  const ms = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return dayKey(Number.isFinite(ms) ? new Date(ms) : fallback);
}

export function nowIso(now = new Date()) {
  return now.toISOString();
}

export function scopeOf(key) {
  return String(key ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 80) || '_unkeyed';
}

export function newId(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
}

export function clampText(value, max) {
  const text = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  return text.length > max ? text.slice(0, max) : text;
}

export function shortLine(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function createStore({ stateDir, log = () => {} }) {
  const base = path.join(stateDir, 'organs');
  const INDEX = path.join(base, 'index.json');
  // 只读预演闸门（2026-10-24 R2）：buildInjection / previewSettle / status 在控制台里是
  // 「看一眼会发生什么」，不该顺手建目录、写索引、迁移旧日记。期间所有写入变成空操作，
  // 目录也不再按读路径懒建。用同步 try/finally 包住一次调用即可（写入全是同步的，
  // 不存在跨调用的并发窗口）。
  let preview = false;

  function ensureDir(dir) {
    if (preview) return;
    fs.mkdirSync(dir, { recursive: true });
  }

  function scopeDir(key) {
    const dir = path.join(base, scopeOf(key));
    ensureDir(dir);
    return dir;
  }

  function readJson(file, fallback) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      if (!text.trim()) return fallback;
      return JSON.parse(text);
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`[organs] 读取 ${path.basename(file)} 失败：${error?.message ?? error}`);
      return fallback;
    }
  }

  function writeJson(file, data) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  function read(key, name, fallback) {
    return readJson(path.join(scopeDir(key), `${name}.json`), fallback);
  }

  function write(key, name, data) {
    if (preview) return;
    writeJson(path.join(scopeDir(key), `${name}.json`), data);
  }

  function readIndex() {
    const data = readJson(INDEX, { sessions: {} });
    if (!data || typeof data !== 'object' || typeof data.sessions !== 'object' || !data.sessions) return { sessions: {} };
    return data;
  }

  // 记下这个会话还在用，结算调度靠它遍历（不依赖 DSH 会话表）。
  function touch(key) {
    if (!key || preview) return;
    try {
      const index = readIndex();
      const now = Date.now();
      const entry = index.sessions[key] || {};
      index.sessions[key] = { firstSeen: entry.firstSeen || now, lastSeen: now };
      writeJson(INDEX, index);
    } catch (error) {
      log(`[organs] 写会话索引失败：${error?.message ?? error}`);
    }
  }

  // 兼容记成数字时间戳、ISO 字符串或缺失的索引（历史数据/手改都可能出现）。
  function toMs(value) {
    if (value === null || value === undefined || value === '') return 0;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
    const t = Date.parse(String(value));
    return Number.isFinite(t) ? t : 0;
  }

  function sessions(maxAgeDays = 60) {
    try {
      const index = readIndex();
      const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
      return Object.entries(index.sessions)
        .filter(([, info]) => toMs(info?.lastSeen) >= cutoff)
        .sort((a, b) => toMs(b[1].lastSeen) - toMs(a[1].lastSeen))
        .map(([key, info]) => ({ key, ...info }));
    } catch {
      return [];
    }
  }

  function trace(entry) {
    if (preview) return;
    try {
      const dir = path.join(base, 'trace');
      fs.mkdirSync(dir, { recursive: true });
      // 允许调用方带上 day（结算可能在「现在」之前发生，例如补跑），默认按今天的本地日期。
      const file = path.join(dir, `${entry?.day || dayKey()}.jsonl`);
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch { /* trace 是旁路，写失败不能影响聊天 */ }
  }

  /**
   * 在一次只读预演里执行 fn：期间的 write/touch/trace 全部丢弃，读路径也不再建目录。
   * 返回值原样透传；fn 抛错照常抛（finally 保证闸门复位）。
   */
  function withPreview(fn) {
    const previous = preview;
    preview = true;
    try {
      return fn();
    } finally {
      preview = previous;
    }
  }

  function isPreview() {
    return preview;
  }

  return { base, scopeDir, read, write, readJson, writeJson, touch, sessions, trace, withPreview, isPreview };
}
