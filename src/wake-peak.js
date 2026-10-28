// 群聊峰谷唤醒概率（从 qqagent 的 peakSchedule / 滑条档位逻辑迁移）。
// 纯函数，便于单测；不读取全局配置，调用方传入 socialV2.wake.peakSchedule。

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function clampProbability(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

export function parseHHMM(raw) {
  const m = TIME_RE.exec(String(raw ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function normalizeTime(raw, fallback) {
  const s = String(raw ?? '').trim();
  const m = TIME_RE.exec(s);
  if (!m) return fallback;
  return `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`;
}

/**
 * 当前时间是否落在高峰窗口内。
 * 支持跨零点；start === end 视为没有高峰（与旧 qqagent peakWindowActive 一致）。
 */
export function peakWindowActive(schedule, at = new Date()) {
  if (!schedule || schedule.enabled !== true) return false;
  const minutes = at.getHours() * 60 + at.getMinutes();
  const s = parseHHMM(schedule?.peak?.start);
  const e = parseHHMM(schedule?.peak?.end);
  if (s === null || e === null || s === e) return false;
  if (s < e) return minutes >= s && minutes < e;
  return minutes >= s || minutes < e;
}

/** 归一化控制台/API 传入的峰谷配置；src.groups 一旦提供就整体替换，支持删除群。 */
export function normalizePeakSchedule(raw, fallback = {}) {
  const base = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : {};
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const basePeak = base.peak && typeof base.peak === 'object' && !Array.isArray(base.peak) ? base.peak : {};
  const srcPeak = src.peak && typeof src.peak === 'object' && !Array.isArray(src.peak) ? src.peak : {};
  const peak = { ...basePeak, ...srcPeak };
  const baseGroups = base.groups && typeof base.groups === 'object' && !Array.isArray(base.groups) ? base.groups : {};
  const srcGroups = src.groups && typeof src.groups === 'object' && !Array.isArray(src.groups) ? src.groups : {};
  const groupSource = Object.prototype.hasOwnProperty.call(src, 'groups') ? srcGroups : baseGroups;
  const groups = {};
  for (const [rawKey, rawEntry] of Object.entries(groupSource)) {
    const id = String(rawKey).trim().replace(/^group:/i, '');
    if (!/^\d+$/.test(id)) continue;
    const entry = rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) ? rawEntry : {};
    const peakValue = Number(entry.peak);
    const valleyValue = Number(entry.valley);
    if (!Number.isFinite(peakValue) && !Number.isFinite(valleyValue)) continue;
    groups[id] = {
      peak: clampProbability(peakValue, 0),
      valley: clampProbability(valleyValue, 0)
    };
  }
  const enabled = src.enabled !== undefined ? src.enabled === true : base.enabled === true;
  return {
    enabled,
    peak: {
      start: normalizeTime(peak.start, normalizeTime(basePeak.start, '09:00')),
      end: normalizeTime(peak.end, normalizeTime(basePeak.end, '18:00'))
    },
    groups
  };
}

/** 取某个群在 schedule 里的峰谷配置；不是群/未启用/未配置返回 null。 */
export function scheduleEntryForGroup(schedule, key) {
  if (!schedule || schedule.enabled !== true) return null;
  const raw = String(key ?? '').trim();
  const match = /^group:(\d+)$/.exec(raw);
  const id = match ? match[1] : (/^\d+$/.test(raw) ? raw : '');
  if (!id) return null;
  const groups = schedule.groups;
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) return null;
  const entry = groups[id];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const peak = Number(entry.peak);
  const valley = Number(entry.valley);
  if (!Number.isFinite(peak) && !Number.isFinite(valley)) return null;
  return {
    peak: clampProbability(peak, 0),
    valley: clampProbability(valley, 0)
  };
}

/** 当前时段该群应该使用的普通消息随机唤醒概率；没有峰谷配置返回 null。 */
export function scheduleProbabilityForGroup(schedule, key, at = new Date()) {
  const entry = scheduleEntryForGroup(schedule, key);
  if (!entry) return null;
  return peakWindowActive(schedule, at) ? entry.peak : entry.valley;
}

/** 该群是否配置了非零的峰谷概率（用于防永眠判断，不依赖当前时段）。 */
export function hasScheduleProbabilityForGroup(schedule, key) {
  const entry = scheduleEntryForGroup(schedule, key);
  return !!(entry && (entry.peak > 0 || entry.valley > 0));
}
