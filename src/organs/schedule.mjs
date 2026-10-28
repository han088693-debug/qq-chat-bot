// 器官系统 · 日程（schedule）
//
// 给「有今天」的感觉：写下来 / 到点回看 / 做没做都留痕。
//   - 写入：哪天、几点、做什么、和谁、在哪
//   - 结算：每天凌晨 4-8 点把过期没做的标成「错过了」，并把细节**模糊化留底**
//     （原文保留在 original，只在提示词里显示模糊版 —— 这就是「记忆会变糊」）
//   - 加固：给一条日程绑一个触发条件（比如「他提到考试时」「每天出门前」）
//   - 检索优先级：时间近的、没做的排在日记前面
// 所有时间都用本地时区；at 统一存 ISO。
import { clampText, dayKey, localDayOf, newId, shortLine } from './store.mjs';

const DAY = 24 * 60 * 60 * 1000;
const STATE_NAME = 'schedule';
const HOUR_LABEL = ['凌晨', '凌晨', '凌晨', '凌晨', '凌晨', '凌晨', '早上', '早上', '上午', '上午', '上午', '中午', '中午', '下午', '下午', '下午', '下午', '下午', '傍晚', '晚上', '晚上', '晚上', '晚上', '深夜'];

function readState(store, key) {
  const state = store.read(key, STATE_NAME, null);
  if (state && Array.isArray(state.entries)) {
    state.meta = state.meta && typeof state.meta === 'object' ? state.meta : {};
    state.days = state.days && typeof state.days === 'object' ? state.days : {};
    // 更正历史（2026-10-26 T0012）：记被改期/取消的旧时点，供沉淀拒绝晚到旧候选。
    if (!Array.isArray(state.superseded)) state.superseded = [];
    return state;
  }
  return { version: 1, meta: {}, entries: [], days: {}, superseded: [] };
}

function parseWhen(args = {}) {
  const day = String(args.day ?? '').trim();
  const time = String(args.time ?? '').trim();
  const at = String(args.at ?? '').trim();
  if (at) {
    const normalized = at.includes('T') ? at : at.replace(' ', 'T');
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms)) return new Date(ms);
    throw new Error('at 格式不对，请用 2026-10-25 15:30 或 ISO 时间');
  }
  if (day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('day 格式应为 YYYY-MM-DD');
    const hhmm = /^\d{1,2}:\d{2}$/.test(time) ? time : '09:00';
    const ms = Date.parse(`${day}T${hhmm.padStart(5, '0')}:00`);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  throw new Error('需要 at（2026-10-25 15:30）或 day + time');
}

function fuzzyWhen(atMs, nowMs) {
  const d = new Date(atMs);
  const dayDiff = Math.floor((new Date(nowMs).setHours(0, 0, 0, 0) - new Date(atMs).setHours(0, 0, 0, 0)) / DAY);
  const dayLabel = dayDiff === 0 ? '今天' : dayDiff === 1 ? '昨天' : dayDiff === 2 ? '前天' : `${d.getMonth() + 1}-${d.getDate()}`;
  return `${dayLabel}${HOUR_LABEL[d.getHours()]}`;
}

function fuzzyWhat(what) {
  const text = String(what || '').trim();
  const first = text.split(/[。！？；\n]/)[0] || text;
  return shortLine(first, 18) + (text.length > 18 ? '…' : '');
}

export function createScheduleOrgan({ store, log = () => {} }) {
  function load(key) {
    return readState(store, key);
  }
  function save(key, state) {
    store.write(key, STATE_NAME, state);
  }
  function find(state, id) {
    return state.entries.find((entry) => entry && entry.id === String(id || ''));
  }

  // 更正历史：旧时点/被取消的日程只留文本证据，用来拒绝晚到的旧候选；不参与注入。
  function pushSuperseded(state, item) {
    if (!Array.isArray(state.superseded)) state.superseded = [];
    const what = shortLine(item.what, 120);
    if (!what) return;
    if (state.superseded.some((old) => old.kind === item.kind && old.id === item.id && old.at === item.at)) return;
    state.superseded.push({ ...item, what });
    if (state.superseded.length > 100) state.superseded.splice(0, state.superseded.length - 100);
  }

  function op(key, args = {}, now = new Date()) {
    const nowMs = now.getTime();
    const state = load(key);
    const action = String(args.action || '').trim();
    const result = { action };
    switch (action) {
      case 'add': {
        const at = parseWhen(args);
        const what = clampText(args.what, 200);
        if (!what) throw new Error('要写清楚做什么（what）');
        const entry = {
          id: newId('s'),
          at: at.toISOString(),
          what,
          where: shortLine(args.where, 60),
          withWho: shortLine(args.withWho || args.with, 40),
          status: 'open',
          harden: null,
          // 到点投递状态机（2026-10-24 R3）：'' 待投 / pending 投递中 / delivered 已提醒 /
          // unknown 结果未知 / failed 明确失败 / missed 待评估。新建就带上，读的时候不必猜。
          dueState: '',
          dueAttempts: 0,
          dueAttemptAt: 0,
          createdAt: now.toISOString(),
          settledAt: null,
          original: null,
          fuzz: null,
        };
        state.entries.push(entry);
        save(key, state);
        result.id = entry.id;
        result.at = entry.at;
        result.what = entry.what;
        break;
      }
      case 'list': {
        const days = Math.max(1, Math.min(90, Number(args.days) || 7));
        const since = nowMs - days * DAY;
        const all = args.all === true;
        const list = state.entries
          .filter((entry) => (all || parseIso(entry.at) >= since))
          .sort((a, b) => parseIso(a.at) - parseIso(b.at));
        result.items = list.map((entry) => ({
          id: entry.id,
          at: String(entry.at).slice(0, 16).replace('T', ' '),
          what: entry.what,
          where: entry.where || '',
          withWho: entry.withWho || '',
          status: entry.status,
          harden: entry.harden?.trigger || '',
        }));
        result.count = result.items.length;
        break;
      }
      case 'update': {
        const entry = find(state, args.id);
        if (!entry) throw new Error(`找不到日程 ${args.id}`);
        const timeChanged = Boolean(args.at || args.day || args.time);
        const wasMissed = entry.status === 'missed';
        const oldAt = entry.at;
        const oldWhat = entry.what;
        if (timeChanged) entry.at = parseWhen(args).toISOString();
        if (args.what != null) entry.what = clampText(args.what, 200);
        if (args.where != null) entry.where = shortLine(args.where, 60);
        if (args.withWho != null || args.with != null) entry.withWho = shortLine(args.withWho ?? args.with, 40);
        // 改期后旧时点进更正历史：晚到的旧候选不能把时间改回去，也不能再复制一条旧时点。
        if (timeChanged && String(oldAt) !== String(entry.at)) {
          pushSuperseded(state, { kind: 'reschedule', id: entry.id, at: oldAt, what: oldWhat, recordedAt: now.toISOString() });
        }
        // 改期后必须把投递状态机归零：否则 dueState=delivered 会让 dueScan 直接跳过，
        // 新时间到了也不会再提醒；重开「错过」的条目同样按重新排处理（2026-10-25 修）。
        if (timeChanged || wasMissed) {
          entry.status = 'open';
          entry.dueState = '';
          entry.dueAttempts = 0;
          entry.dueAttemptAt = 0;
          entry.notifiedAt = null;
          entry.dueDeliveredAt = null;
          entry.settledAt = null;
        }
        save(key, state);
        result.updated = true;
        result.at = entry.at;
        break;
      }
      case 'done': {
        const entry = find(state, args.id);
        if (!entry) throw new Error(`找不到日程 ${args.id}`);
        entry.status = 'done';
        entry.doneAt = now.toISOString();
        entry.settledAt = now.toISOString();
        save(key, state);
        result.done = true;
        break;
      }
      case 'cancel': {
        const entry = find(state, args.id);
        if (!entry) throw new Error(`找不到日程 ${args.id}`);
        pushSuperseded(state, { kind: 'cancel', id: entry.id, at: entry.at, what: entry.what, recordedAt: now.toISOString() });
        entry.status = 'cancelled';
        entry.settledAt = now.toISOString();
        save(key, state);
        result.cancelled = true;
        break;
      }
      case 'delete': {
        const idx = state.entries.findIndex((entry) => entry && entry.id === String(args.id || ''));
        if (idx < 0) throw new Error(`找不到日程 ${args.id}`);
        const [removed] = state.entries.splice(idx, 1);
        pushSuperseded(state, { kind: 'cancel', id: removed?.id, at: removed?.at, what: removed?.what, recordedAt: now.toISOString() });
        save(key, state);
        result.deleted = true;
        break;
      }
      case 'harden': {
        const entry = find(state, args.id);
        if (!entry) throw new Error(`找不到日程 ${args.id}`);
        entry.harden = { trigger: shortLine(args.trigger, 60), note: shortLine(args.note, 120) };
        save(key, state);
        result.harden = entry.harden;
        break;
      }
      case 'plan': {
        // 一天的计划：一次把今天要做的 2–4 件事排进来（替换今天之前排的、还没开始的计划条目）。
        const today = dayKey(now);
        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) throw new Error('plan 需要 items：[{time:"15:00", what:"写作业"}]');
        const items = rawItems.slice(0, 6).map((item, idx) => {
          const time = String(item?.time ?? item?.at ?? '').trim();
          const what = clampText(item?.what ?? item?.text ?? item, 200);
          if (!what) throw new Error(`第 ${idx + 1} 件事没写 what`);
          const hhmmText = /^\d{1,2}:\d{2}$/.test(time) ? time.padStart(5, '0') : '09:00';
          let at = parseWhen({ day: today, time: hhmmText });
          let bumpedFrom = '';
          if (at.getTime() <= nowMs) {
            // 写了个已经过去的时间：挪到下一个整半点，别把今天的事排到过去。
            bumpedFrom = hhmm(at);
            at = new Date(Math.ceil((nowMs + 60_000) / (30 * 60_000)) * 30 * 60_000);
          }
          return { at, what, where: shortLine(item?.where, 60), withWho: shortLine(item?.withWho ?? item?.with, 40), bumpedFrom };
        });
        // 只清掉今天还没开始/没完成的「计划」条目，手动加的日程不碰。
        state.entries = state.entries.filter((entry) => {
          if (!entry || entry.source !== 'plan' || entry.status !== 'open') return true;
          return dayKey(new Date(parseIso(entry.at))) !== today;
        });
        const created = [];
        for (const item of items) {
          const entry = {
            id: newId('s'),
            at: item.at.toISOString(),
            what: item.what,
            where: item.where,
            withWho: item.withWho,
            status: 'open',
            harden: null,
            source: 'plan',
            dueState: '',
            dueAttempts: 0,
            dueAttemptAt: 0,
            createdAt: now.toISOString(),
            settledAt: null,
            original: null,
            fuzz: null,
          };
          state.entries.push(entry);
          created.push({ id: entry.id, at: hhmm(new Date(parseIso(entry.at))), what: entry.what, bumpedFrom: item.bumpedFrom || '' });
        }
        state.days[today] = { ...(state.days[today] || {}), plannedAt: now.toISOString(), planned: created.length };
        pruneDays(state, now);
        save(key, state);
        result.planned = created.length;
        result.items = created;
        break;
      }
      case 'review': {
        // 一天结束时的一句话复盘：只记下来，不强迫。
        const today = dayKey(now);
        state.days[today] = {
          ...(state.days[today] || {}),
          reviewedAt: now.toISOString(),
          reviewNote: shortLine(args.note ?? args.text, 120),
        };
        pruneDays(state, now);
        save(key, state);
        result.reviewed = true;
        break;
      }
      default:
        throw new Error(`不认识的日程动作：${action || '（空）'}`);
    }
    return result;
  }

  // 凌晨结算：过期没做的标 missed；把细节糊掉、原文留底。
  function settle(key, now = new Date()) {
    const nowMs = now.getTime();
    const day = dayKey(now);
    const state = load(key);
    if (state.meta?.lastSettleDay === day) return { skipped: true };
    let missed = 0;
    let done = 0;
    for (const entry of state.entries) {
      if (entry.status !== 'open') continue;
      if (parseIso(entry.at) >= nowMs) continue;
      if (entry.dueNotified && parseIso(entry.at) < nowMs - 2 * DAY) continue;
      entry.status = 'missed';
      entry.original = entry.original || entry.what;
      entry.fuzz = fuzzyWhat(entry.what);
      entry.settledAt = now.toISOString();
      entry.fuzzyWhen = fuzzyWhen(parseIso(entry.at), nowMs);
      missed += 1;
    }
    for (const entry of state.entries) {
      if (entry.status === 'done' && !entry.settledAt) {
        entry.settledAt = now.toISOString();
        done += 1;
      }
    }
    // 白天计划的闭环：把「昨天」的完成情况记进 days，供今天早上的一句话回顾。
    const yKey = dayKey(new Date(nowMs - DAY));
    const yEntries = state.entries.filter((entry) => entry && dayKey(new Date(parseIso(entry.at))) === yKey);
    if (yEntries.length) {
      const doneY = yEntries.filter((entry) => entry.status === 'done').length;
      state.days[yKey] = { ...(state.days[yKey] || {}), closedAt: now.toISOString(), total: yEntries.length, done: doneY };
    }
    pruneDays(state, now);
    state.meta = { ...state.meta, lastSettleDay: day, lastSettleAt: now.toISOString() };
    save(key, state);
    if (missed) log(`[organs] 日程结算 ${key}：${missed} 件错过了`);
    return { missed, done };
  }

  function injection(key, budget, now = new Date()) {
    const nowMs = now.getTime();
    const hour = now.getHours();
    const state = load(key);
    const today = dayKey(now);
    const yKey = dayKey(new Date(nowMs - DAY));
    const openToday = state.entries
      .filter((entry) => entry.status === 'open' && dayKey(new Date(parseIso(entry.at))) === today)
      .sort((a, b) => parseIso(a.at) - parseIso(b.at));
    const missed = state.entries
      .filter((entry) => entry.status === 'missed')
      .sort((a, b) => parseIso(b.at) - parseIso(a.at))
      .slice(0, 1);
    const parts = [];
    // 2026-10-24：安排得近的先露出来，到点/快到的打标记（软执行，不强制）。
    const HOUR = 60 * 60 * 1000;
    const openLike = openToday.map((entry) => {
      const atMs = parseIso(entry.at);
      const minutes = Math.round((atMs - nowMs) / 60000);
      const mark = minutes <= 0 && minutes > -180 ? '（到点了，做没做？）' : minutes > 0 && minutes <= 30 ? '（快到了）' : '';
      return { entry, atMs, mark };
    });
    const near = openLike.filter((item) => item.atMs >= nowMs - 3 * HOUR && item.atMs <= nowMs + 6 * HOUR);
    for (const { entry, mark } of (near.length ? near : openLike).slice(0, 3)) {
      const t = new Date(parseIso(entry.at));
      parts.push(`- ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')} ${shortLine(entry.what, 30)}${mark}`);
    }
    for (const entry of missed) {
      parts.push(`- ${entry.fuzzyWhen || '之前'}本来要${entry.fuzz || fuzzyWhat(entry.what)}（后来没做，细节有点糊了）`);
    }
    // 白天计划的闭环（2026-10-24）：早上提示排、白天看着做、晚上一句话复盘、凌晨自动结算。
    const todayPlan = state.days[today] || {};
    const yPlan = state.days[yKey] || {};
    const plannedToday = openToday.filter((entry) => entry.source === 'plan').length;
    const hints = [];
    if (hour <= 12 && yPlan.closedAt) {
      hints.push(`【昨天】排了 ${Number(yPlan.total) || 0} 件、做了 ${Number(yPlan.done) || 0} 件。`);
    }
    if (hour >= 7 && hour <= 12 && !todayPlan.plannedAt && !plannedToday) {
      hints.push('【今天】还没排计划——qq_schedule plan 排 2–4 件。');
    }
    if (hour >= 20 && (todayPlan.plannedAt || plannedToday) && !todayPlan.reviewedAt) {
      hints.push('【收尾】今天的事怎么样了？一句话复盘就行（qq_schedule review），不写也行。');
    }
    if (!parts.length && !hints.length) return '';
    let text = parts.length ? `【日程】\n${parts.join('\n')}` : '【日程】';
    if (hints.length) text += `\n${hints.join('\n')}`;
    return text.length > budget ? `${text.slice(0, Math.max(0, budget - 1))}…` : text;
  }

  function search(key, query, nowMs, limit = 4) {
    const state = load(key);
    return state.entries
      // 已取消的日程不是「当前还在计划里的事」，不能出现在召回里（2026-10-26 T0012）。
      .filter((entry) => entry && entry.status !== 'cancelled')
      .map((entry) => ({
        kind: 'schedule',
        id: entry.id,
        when: localDayOf(entry.at),
        text: `${entry.what}${entry.where ? '（' + entry.where + '）' : ''}${entry.status === 'missed' ? ' [没做]' : entry.status === 'done' ? ' [做了]' : ''}`,
        score: similarity(query, `${entry.what} ${entry.where} ${entry.withWho} ${entry.original || ''}`),
      }))
      .filter((item) => item.score > 0.01)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  function status(key, now = new Date()) {
    const state = load(key);
    const counts = { open: 0, done: 0, missed: 0, cancelled: 0 };
    for (const entry of state.entries) if (counts[entry.status] !== undefined) counts[entry.status] += 1;
    const today = dayKey(now);
    return { counts, lastSettleDay: state.meta?.lastSettleDay || '', todayPlan: state.days[today] || null };
  }

  // ── 到点提醒的状态机（R3）────────────────────────────────────────────
  // 旧实现只有一个 notifiedAt：先写盘再投递，投递失败也回滚不了 → 该响的日程被永久吞掉。
  // 现在把「发现到点」和「确认可靠入队」拆开，用两个字段各管一件事：
  //   · dueState='pending' + dueAttempts/dueAttemptAt：发现到点了、正在尝试投递（可跨重启续上）
  //   · notifiedAt + dueState='delivered'：下游明确收下之后才算「已提醒」，此前一律可重试
  // dueState 取值：''（还没扫到）/ pending / unknown / delivered / failed / missed
  const DUE_CAPTURE_MS = 2 * 60 * 1000;          // 到点后 2 分钟内算「准时」
  const DUE_PENDING_MAX_MS = 30 * 60 * 1000;      // 排队/补投最多等 30 分钟，再晚就别按「现在该做」叫
  const DUE_MAX_ATTEMPTS = 3;                     // 明确失败最多试 3 次，避免陈旧日程反复吵人

  function dueItem(entry, atMs, nowMs) {
    return {
      id: entry.id,
      at: hhmm(new Date(atMs)),
      atMs,
      what: shortLine(entry.what, 40),
      source: entry.source || '',
      state: String(entry.dueState || ''),
      attempts: Number(entry.dueAttempts) || 0,
      attemptAt: Number(entry.dueAttemptAt) || 0,
      ageMs: nowMs - atMs,
    };
  }

  /**
   * 只读扫描（不写盘）：due=准时窗口内该提醒的；pending=已登记到点、还在补投窗口里的；
   * late=该转「待评估/已错过」的（超窗、超补投窗口、连续失败）。
   */
  function dueScan(key, now = new Date()) {
    const state = load(key);
    const nowMs = now.getTime();
    const out = { due: [], pending: [], late: [] };
    for (const entry of state.entries) {
      if (!entry || entry.id == null || entry.status !== 'open') continue;
      const atMs = parseIso(entry.at);
      if (!atMs || atMs > nowMs) continue;
      const ds = String(entry.dueState || '');
      if (ds === 'delivered' || ds === 'missed') continue;
      // 老数据只有 notifiedAt：当作已提醒过，别在升级后又补叫一遍。
      if (entry.notifiedAt && ds !== 'pending' && ds !== 'unknown') continue;
      const item = dueItem(entry, atMs, nowMs);
      if (ds === 'pending' || ds === 'unknown') {
        if (item.ageMs <= DUE_PENDING_MAX_MS) out.pending.push(item);
        else out.late.push({ ...item, why: '超过补投窗口' });
        continue;
      }
      if (ds === 'failed') {
        if (item.ageMs <= DUE_PENDING_MAX_MS && item.attempts < DUE_MAX_ATTEMPTS) out.pending.push(item);
        else out.late.push({ ...item, why: '投递连续失败' });
        continue;
      }
      if (item.ageMs <= DUE_CAPTURE_MS) out.due.push(item);
      else out.late.push({ ...item, why: '超过准时窗口' });
    }
    return out;
  }

  function idsOf(ids) {
    return new Set((Array.isArray(ids) ? ids : []).map(String));
  }

  function patchEntries(key, ids, patch) {
    const wanted = idsOf(ids);
    if (!wanted.size) return 0;
    const state = load(key);
    let changed = 0;
    for (const entry of state.entries) {
      if (!entry || !wanted.has(String(entry.id))) continue;
      Object.assign(entry, patch);
      changed += 1;
    }
    if (changed) save(key, state);
    return changed;
  }

  /** 发现到点：记 attempt，不写 notifiedAt（投递还没被确认）。 */
  function markDueAttempt(key, ids, now = new Date()) {
    const wanted = idsOf(ids);
    if (!wanted.size) return 0;
    const state = load(key);
    let changed = 0;
    for (const entry of state.entries) {
      if (!entry || !wanted.has(String(entry.id)) || entry.status !== 'open') continue;
      entry.dueState = 'pending';
      entry.dueAttempts = (Number(entry.dueAttempts) || 0) + 1;
      entry.dueAttemptAt = now.getTime();
      changed += 1;
    }
    if (changed) save(key, state);
    return changed;
  }

  /** 下游明确收下：这时才写 notifiedAt（老字段继续表示「已提醒」）。 */
  function markDueDelivered(key, ids, now = new Date()) {
    return patchEntries(key, ids, {
      dueState: 'delivered',
      notifiedAt: now.toISOString(),
      dueDeliveredAt: now.getTime(),
    });
  }

  /** 结果未知（入队了但不确定会不会真投）：不写 notifiedAt，下一轮先找证据再决定补不补。 */
  function markDueUnknown(key, ids, now = new Date()) {
    return patchEntries(key, ids, { dueState: 'unknown', dueAttemptAt: now.getTime() });
  }

  /** 这次「尝试」根本没送出去（会话忙 / 限频 / 模式不让）：撤回 attempt，保持可投状态。
   *  否则忙几轮就把 attempts 烧到上限，长会话一忙完日程直接变「待评估」。 */
  function markDueRetry(key, ids) {
    const wanted = idsOf(ids);
    if (!wanted.size) return 0;
    const state = load(key);
    let changed = 0;
    for (const entry of state.entries) {
      if (!entry || !wanted.has(String(entry.id)) || entry.status !== 'open') continue;
      entry.dueState = '';
      entry.dueAttempts = Math.max(0, (Number(entry.dueAttempts) || 0) - 1);
      entry.dueAttemptAt = 0;
      changed += 1;
    }
    if (changed) save(key, state);
    return changed;
  }

  /** 明确失败：保留 attempts，补投窗口内还能再试。 */
  function markDueFailed(key, ids, now = new Date(), why = '') {
    return patchEntries(key, ids, {
      dueState: 'failed',
      dueFailedAt: now.getTime(),
      dueFailReason: shortLine(why, 80),
    });
  }

  /** 转「待评估/已错过」：不叫醒，留给下次注入时由模型自己看；不补发历史行动。 */
  function markDueMissed(key, ids, now = new Date(), why = '') {
    return patchEntries(key, ids, {
      dueState: 'missed',
      dueMissedAt: now.getTime(),
      dueMissedReason: shortLine(why, 80),
    });
  }

  return {
    id: 'schedule',
    injection,
    op,
    settle,
    search,
    status,
    dueScan,
    markDueAttempt,
    markDueDelivered,
    markDueUnknown,
    markDueFailed,
    markDueMissed,
    markDueRetry,
  };
}

function parseIso(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : 0;
}

/** ISO/Date → 本地 HH:MM（不要用 toISOString 切，那是 UTC）。 */
function hhmm(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 只保留最近 7 天的计划记录（days 表是给「昨天/前天做了什么」用的，不需要长期）。 */
function pruneDays(state, now) {
  const keys = Object.keys(state.days || {}).sort();
  const keep = 7;
  if (keys.length <= keep) return;
  for (const key of keys.slice(0, keys.length - keep)) delete state.days[key];
}

function similarity(query, text) {
  const bigrams = (s) => {
    const clean = String(s || '').replace(/[\s\p{P}]/gu, '');
    const out = new Set();
    for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2));
    return out;
  };
  const q = bigrams(query);
  if (!q.size) return 0;
  const t = bigrams(text);
  if (!t.size) return 0;
  let hit = 0;
  for (const gram of q) if (t.has(gram)) hit += 1;
  return hit / Math.sqrt(q.size * t.size);
}
