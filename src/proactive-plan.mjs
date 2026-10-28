// 主动起话的「按时段」计划（纯函数，便于单测）。
//
// 为什么要有它：全局 proactive 是「每 30–90 分钟掷一次骰子」，对只有周末才拿到手机的
// 联系人（高三住校）完全不对味 —— 工作日只会在没有人的时候白掷，晚上还可能在对方
// 上课/睡觉时去打扰。这里给单个会话加一层覆盖：windows 写明哪几天、几点到几点可以
// 主动开口，以及两次主动之间至少隔多久。
//
// windows: [{ days: [6, 0], start: '10:00', end: '12:30' }, ...]
//   days   0=周日 … 6=周六（Date#getDay 口径）；缺省 = 每天
//   start  开始时刻 HH:mm（本地时间）
//   end    结束时刻 HH:mm；end <= start 视为跨午夜（22:00–01:00 属于前一天的晚档）
// windows 为空/未配置 → 返回 []，调用方保持原行为（不限制时段）。

const MINUTE = 60 * 1000;
const MIN_DELAY = 60 * 1000;
// 距窗口结束不足「保护期」就不再排检查，直接把下一次排到下一个窗口，
// 免得在一次主动机会末尾几分钟才醒来、说也不是不说也不是。
const EDGE_GUARD = 5 * MINUTE;
// 窗口开始后的随机抖动上限：别每次都精准到整点醒，太像定时任务。
const START_JITTER = 20 * MINUTE;

export function parseClock(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function normalizeDays(value) {
  if (!Array.isArray(value) || !value.length) return [0, 1, 2, 3, 4, 5, 6];
  const days = [...new Set(value.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))];
  return days.length ? days : [0, 1, 2, 3, 4, 5, 6];
}

export function parseProactiveWindows(spec) {
  if (!Array.isArray(spec)) return [];
  const out = [];
  for (const item of spec) {
    if (!item || typeof item !== 'object') continue;
    const startMin = parseClock(item.start);
    const endMin = parseClock(item.end);
    if (startMin === null || endMin === null || startMin === endMin) continue;
    out.push({ days: normalizeDays(item.days), startMin, endMin });
  }
  return out.sort((a, b) => a.startMin - b.startMin);
}

function minutesOfDay(ts) {
  const d = new Date(ts);
  return d.getHours() * 60 + d.getMinutes();
}

function dayOfWeek(ts) {
  return new Date(ts).getDay();
}

// 当前时刻所在窗口的结束时间；不在任何窗口里返回 null。
export function currentWindowEnd(ts, windows) {
  const list = Array.isArray(windows) ? windows.filter(Boolean) : [];
  if (!list.length) return null;
  const day = dayOfWeek(ts);
  const prev = (day + 6) % 7;
  const min = minutesOfDay(ts);
  const midnight = new Date(ts);
  midnight.setHours(0, 0, 0, 0);
  const dayStart = midnight.getTime();
  let best = null;
  for (const w of list) {
    const overnight = w.endMin <= w.startMin;
    let end = null;
    if (!overnight) {
      if (w.days.includes(day) && min >= w.startMin && min < w.endMin) end = dayStart + w.endMin * MINUTE;
    } else if (w.days.includes(day) && min >= w.startMin) {
      // 跨午夜的窗口：今晚这一段到明天 end 点结束。
      end = dayStart + (24 * 60 + w.endMin) * MINUTE;
    } else if (w.days.includes(prev) && min < w.endMin) {
      // 跨午夜的窗口：0 点之后这一段算前一天晚上的。
      end = dayStart + w.endMin * MINUTE;
    }
    if (end !== null && (best === null || end > best)) best = end;
  }
  return best;
}

// 未配置窗口 = 不限制（返回 true，旧行为不变）。
export function isInProactiveWindow(ts, windows) {
  if (!Array.isArray(windows) || !windows.length) return true;
  return currentWindowEnd(ts, windows) !== null;
}

// 下一个窗口开始的时间戳（严格 >= ts）；没有可用窗口返回 null。
export function nextProactiveWindowStart(ts, windows) {
  const list = Array.isArray(windows) ? windows.filter(Boolean) : [];
  if (!list.length) return null;
  const now = new Date(ts);
  for (let offset = 0; offset <= 8; offset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const dow = day.getDay();
    const starts = list.filter((w) => w.days.includes(dow)).map((w) => w.startMin).sort((a, b) => a - b);
    for (const startMin of starts) {
      const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, startMin, 0, 0);
      if (at.getTime() >= ts) return at.getTime();
    }
  }
  return null;
}

// 下一次主动机会检查该等多久（毫秒）。
export function planProactiveDelay(ts, windows, { minMs = 30 * MINUTE, maxMs = 90 * MINUTE, random = Math.random } = {}) {
  const min = Math.max(MIN_DELAY, Number(minMs) || MIN_DELAY);
  const max = Math.max(min, Number(maxMs) || min);
  const rnd = typeof random === 'function' ? random : Math.random;
  const randDelay = () => Math.round(min + rnd() * (max - min));
  const list = Array.isArray(windows) ? windows.filter(Boolean) : [];
  if (!list.length) return randDelay();
  if (isInProactiveWindow(ts, list)) {
    const end = currentWindowEnd(ts, list);
    const allowed = end ? end - ts : 0;
    if (allowed >= min + EDGE_GUARD) return Math.min(randDelay(), allowed - EDGE_GUARD);
  }
  const next = nextProactiveWindowStart(ts, list);
  if (!next) return randDelay(); // 窗口全无效时退回普通间隔，至少不会把会话睡死
  const jitter = Math.round(rnd() * START_JITTER);
  return Math.max(MIN_DELAY, next - ts + jitter);
}
