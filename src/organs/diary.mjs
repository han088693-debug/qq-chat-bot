// 器官系统 · 日记（diary2）
//
// 与旧 diary-lib 的区别：旧版只有「日期 + 正文」，看多了就是一本流水账；
// 这里每条日记带**档位 / 强度 / 绝对寿命**：
//   普通 7 天 + 每次翻看最多续 3 天；重要 21 天 + 7；刻骨铭心 90 天 + 30
//   强度 >60 升档，重要 <10 降回普通，刻骨 <30 降回重要
// 翻看只按「天」计一次；寿命是绝对的，只有显式「延长」能加时间。
// 导出到提示词时按剩余寿命**自动变模糊**（不是删掉），
// 「搁着 / 划掉 / 记糊 / 补写心情 / 按天翻心情」都是模型可调用的动作。
import fs from 'node:fs';
import path from 'node:path';
import { clampText, dayKey, localDayOf, newId, shortLine } from './store.mjs';

const TIERS = {
  normal: { label: '普通', days: 7, bump: 3, reviewStrength: 3, up: 60, down: 0 },
  important: { label: '重要', days: 21, bump: 7, reviewStrength: 5, up: 60, down: 10 },
  etched: { label: '刻骨', days: 90, bump: 30, reviewStrength: 7, up: 101, down: 30 },
  parked: { label: '搁着', days: null, bump: 0, reviewStrength: 0, up: 101, down: 0 },
};
const TIER_ORDER = { etched: 3, important: 2, normal: 1, parked: 0 };
const DAY = 24 * 60 * 60 * 1000;
const MAX_TEXT = 2000;
const MAX_ENTRIES_PER_DAY = 20;
const MAX_EXTENSION_DAYS = 90;
const STATE_NAME = 'diary2';

function readState(store, key) {
  const state = store.read(key, STATE_NAME, null);
  if (state && Array.isArray(state.entries)) {
    state.meta = state.meta && typeof state.meta === 'object' ? state.meta : {};
    return state;
  }
  return { version: 1, meta: {}, entries: [] };
}

function saveState(store, key, state) {
  store.write(key, STATE_NAME, state);
}

function parseIso(value) {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? t : 0;
}

// 事件日 vs 生成日（2026-10-26 修）：夜间沉淀在凌晨写「昨天」的日记，
// createdAt 是生成时间；展示/召回要用内容所属的那一天，否则 10-25 的事会显示成 10-26。
function entryDay(entry) {
  const day = String(entry?.day || '');
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : localDayOf(entry?.createdAt);
}

function hasActiveTime(entry, nowMs) {
  if (!entry || entry.recycle || entry.expiredAt) return false;
  if (entry.tier === 'parked') return true;
  return parseIso(entry.expiresAt) > nowMs;
}

function expireEntries(state, nowMs) {
  let changed = 0;
  for (const entry of state.entries) {
    if (!entry || entry.recycle || entry.expiredAt) continue;
    if (entry.tier === 'parked') continue;
    if (parseIso(entry.expiresAt) <= nowMs) {
      entry.expiredAt = new Date(nowMs).toISOString();
      changed += 1;
    }
  }
  return changed;
}

function expiryFor(tier, nowMs) {
  const def = TIERS[tier] || TIERS.normal;
  if (def.days == null) return null;
  return new Date(nowMs + def.days * DAY).toISOString();
}

function extensionCap(entry) {
  const def = TIERS[entry.tier] || TIERS.normal;
  if (def.days == null) return 0;
  return parseIso(entry.createdAt) + (def.days + def.bump * 3) * DAY;
}

function applyReview(entry, nowMs) {
  const day = dayKey(new Date(nowMs));
  if (entry.lastReviewDay === day) return false;
  const def = TIERS[entry.tier] || TIERS.normal;
  if (entry.tier === 'parked') return false;
  entry.lastReviewDay = day;
  entry.reviewCount = (entry.reviewCount || 0) + 1;
  entry.strength = Math.min(100, (Number(entry.strength) || 0) + def.reviewStrength);
  const cap = extensionCap(entry);
  const extended = Math.min(nowMs + def.bump * DAY, cap);
  entry.expiresAt = new Date(Math.max(parseIso(entry.expiresAt), extended)).toISOString();
  // 强度到了就升档；跌下去就降档。升档按新档重算，降档不高于现行寿命。
  if ((entry.tier === 'normal' && entry.strength > 60) || (entry.tier === 'important' && entry.strength > 60)) {
    const next = entry.tier === 'normal' ? 'important' : 'etched';
    entry.tier = next;
    entry.expiresAt = new Date(Math.max(parseIso(entry.expiresAt), nowMs + TIERS[next].days * DAY)).toISOString();
  } else if (entry.tier === 'etched' && entry.strength < 30) {
    entry.tier = 'important';
    entry.expiresAt = new Date(Math.min(parseIso(entry.expiresAt), nowMs + TIERS.important.days * DAY)).toISOString();
  } else if (entry.tier === 'important' && entry.strength < 10) {
    entry.tier = 'normal';
    entry.expiresAt = new Date(Math.min(parseIso(entry.expiresAt), nowMs + TIERS.normal.days * DAY)).toISOString();
  }
  return true;
}

// 提示词里按「剩余寿命比例」自动变模糊：越接近遗忘，细节掉得越多。
function blurByRemaining(entry, nowMs) {
  const created = parseIso(entry.createdAt);
  const expires = parseIso(entry.expiresAt);
  const span = Math.max(1, expires - created);
  const ratio = Math.max(0, Math.min(1, (expires - nowMs) / span));
  const text = String(entry.text || '').trim();
  const title = String(entry.title || '').trim();
  let keep;
  if (ratio >= 0.6) keep = text.slice(0, 46);
  else if (ratio >= 0.3) keep = text.slice(0, 24);
  else keep = text.slice(0, 12);
  const head = title || text.slice(0, 14) || '（一条日记）';
  return ratio >= 0.6 ? `${head}：${keep}` : ratio >= 0.3 ? `${head}（记不太清了）` : `${head}（快忘了）`;
}

function formatEntryForRead(entry) {
  const when = entryDay(entry);
  const tier = TIERS[entry.tier]?.label || entry.tier;
  const title = entry.title ? `${entry.title}｜` : '';
  const mood = entry.mood ? `（${entry.mood}）` : '';
  return `[${entry.id}] ${when} ${tier}${mood} ${title}${String(entry.text || '').slice(0, 200)}`;
}

function bigrams(text) {
  const s = String(text || '').replace(/[\s\p{P}]/gu, '');
  const out = new Set();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

function similarity(query, text) {
  const q = bigrams(query);
  if (!q.size) return 0;
  const t = bigrams(text);
  if (!t.size) return 0;
  let hit = 0;
  for (const gram of q) if (t.has(gram)) hit += 1;
  return hit / Math.sqrt(q.size * t.size);
}

// 从旧 diary-lib 迁移最近的内容（只做一次，之后忽略旧目录）。
function migrateLegacy({ store, key, state, stateDir, nowMs }) {
  if (state.meta?.seeded) return 0;
  let imported = 0;
  try {
    const scope = String(key ?? '').replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 80) || '_unkeyed';
    const dir = path.join(stateDir, 'diary', 'sessions', scope);
    if (!fs.existsSync(dir)) return 0;
    const files = fs.readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name)).sort().slice(-10);
    for (const name of files) {
      const day = name.slice(0, -3);
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      const sections = raw.split(/^## /m).slice(1);
      for (const section of sections) {
        const nl = section.indexOf('\n');
        if (nl < 0) continue;
        const heading = section.slice(0, nl).trim();
        let body = section.slice(nl + 1);
        let mood = '';
        body = body.replace(/^-\s*心情：(.+)$/gm, (_, m) => { mood = m.trim(); return ''; });
        body = body.replace(/^-\s*标签：(.+)$/gm, '').trim();
        if (!body) continue;
        const time = (heading.match(/^(\d{2}:\d{2})/) || [])[1] || '00:00';
        const title = heading.replace(/^\d{2}:\d{2}\s*/, '').trim();
        const createdAt = new Date(`${day}T${time}:00`).toISOString();
        const expiresAt = new Date(Math.max(nowMs, Date.parse(createdAt)) + 7 * DAY).toISOString();
        state.entries.push({
          id: newId('d'),
          day,
          text: clampText(body, MAX_TEXT),
          title: shortLine(title, 60),
          mood: shortLine(mood, 40),
          tags: ['迁移'],
          createdAt,
          updatedAt: createdAt,
          tier: 'normal',
          strength: 50,
          expiresAt,
          reviewCount: 0,
          lastReviewDay: null,
          moodHistory: mood ? [{ day, mood }] : [],
          recycle: null,
          expiredAt: null,
          source: 'legacy',
        });
        imported += 1;
        if (imported >= 60) break;
      }
      if (imported >= 60) break;
    }
  } catch { /* 迁移失败不影响新日记 */ }
  return imported;
}

export function createDiaryOrgan({ store, stateDir, log = () => {} }) {
  function load(key, nowMs = Date.now()) {
    const state = readState(store, key);
    const imported = migrateLegacy({ store, key, state, stateDir, nowMs });
    if (imported) log(`[organs] 日记迁移 ${key}：导入旧日记 ${imported} 条`);
    const changed = expireEntries(state, nowMs);
    if (imported || changed || !state.meta.seeded) {
      state.meta = { ...state.meta, seeded: true };
      saveState(store, key, state);
    }
    return state;
  }

  function activeEntries(state, nowMs) {
    return state.entries.filter((entry) => entry && hasActiveTime(entry, nowMs));
  }

  function findEntry(state, id) {
    return state.entries.find((entry) => entry && entry.id === String(id || ''));
  }

  function write(key, args = {}, now = new Date()) {
    const nowMs = now.getTime();
    const text = clampText(args.text, MAX_TEXT);
    if (!text) throw new Error('日记内容不能为空');
    const allowedSource = new Set(['agent', 'consolidated', 'manual']);
    const source = allowedSource.has(String(args.source || '')) ? String(args.source) : 'agent';
    const state = load(key, nowMs);
    const day = dayKey(now);
    // 日记内容所属的「事件日」：夜间沉淀写昨天的日记时由调用方传入；普通写入默认就是今天。
    const eventDay = /^\d{4}-\d{2}-\d{2}$/.test(String(args.day || '')) ? String(args.day) : day;
    // 额度按**本地**业务日算：createdAt 是 UTC ISO，slice(0,10) 在东八区凌晨会算成前一天，
    // 于是深夜能一直写、超过上限也不拦（2026-10-24 R4）。
    const todayCount = state.entries.filter((entry) => !entry.recycle && localDayOf(entry.createdAt) === day).length;
    if (todayCount >= MAX_ENTRIES_PER_DAY) throw new Error(`今天已经写了 ${todayCount} 条，超过上限 ${MAX_ENTRIES_PER_DAY} 条；明天再写吧`);
    const entry = {
      id: newId('d'),
      day: eventDay,
      text,
      title: shortLine(args.title, 60),
      mood: shortLine(args.mood, 40),
      tags: Array.isArray(args.tags) ? [...new Set(args.tags.map((tag) => shortLine(tag, 20)).filter(Boolean))].slice(0, 8) : [],
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      tier: 'normal',
      strength: 50,
      expiresAt: expiryFor('normal', nowMs),
      reviewCount: 0,
      lastReviewDay: null,
      moodHistory: args.mood ? [{ day: eventDay, mood: shortLine(args.mood, 40) }] : [],
      recycle: null,
      expiredAt: null,
      source,
    };
    state.entries.push(entry);
    saveState(store, key, state);
    return { id: entry.id, day, time: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`, entriesToday: todayCount + 1, tier: TIERS.normal.label, expiresDay: localDayOf(entry.expiresAt) };
  }

  function read(key, args = {}, now = new Date()) {
    const nowMs = now.getTime();
    const state = load(key, nowMs);
    const days = Math.max(1, Math.min(90, Number(args.days) || 7));
    const since = nowMs - days * DAY;
    let list = activeEntries(state, nowMs);
    if (args.query) {
      const q = String(args.query);
      list = list.filter((entry) => similarity(q, `${entry.title} ${entry.text} ${entry.mood}`) > 0.01)
        .sort((a, b) => similarity(q, `${b.title} ${b.text}`) - similarity(q, `${a.title} ${a.text}`));
    }
    list = list
      .filter((entry) => parseIso(entry.createdAt) >= since || args.all === true)
      .sort((a, b) => parseIso(b.createdAt) - parseIso(a.createdAt))
      .slice(0, Math.max(1, Math.min(40, Number(args.limit) || 20)));
    const lines = list.map(formatEntryForRead);
    for (const entry of list) applyReview(entry, nowMs);
    if (list.length) saveState(store, key, state);
    const total = activeEntries(state, nowMs).length;
    return {
      count: lines.length,
      total,
      lines,
      hint: total > lines.length ? `还有 ${total - lines.length} 条记着的，可以用 query 模糊找，或调大 days。` : '',
    };
  }

  function act(key, args = {}, now = new Date()) {
    const nowMs = now.getTime();
    const state = load(key, nowMs);
    const action = String(args.action || '').trim();
    const entry = findEntry(state, args.id);
    const need = () => {
      if (!entry) throw new Error(`找不到日记 ${args.id}`);
      return entry;
    };
    const result = { action };
    switch (action) {
      case 'detail': {
        const e = need();
        applyReview(e, nowMs);
        result.entry = { ...e };
        result.life = e.tier === 'parked' ? '搁着，不计时' : `剩 ${Math.max(0, Math.ceil((parseIso(e.expiresAt) - nowMs) / DAY))} 天 / ${TIERS[e.tier]?.label || e.tier}`;
        break;
      }
      // 控制台人工修订（第三轮）：只改用户明确想改正的字段，不动档位/寿命/强度。
      case 'update': {
        const e = need();
        if (args.text != null) e.text = clampText(args.text, MAX_TEXT);
        if (args.title != null) e.title = shortLine(args.title, 80);
        if (args.mood != null) e.mood = shortLine(args.mood, 20);
        if (args.tags != null) {
          e.tags = (Array.isArray(args.tags) ? args.tags : []).map((tag) => shortLine(tag, 20)).filter(Boolean).slice(0, 8);
        }
        e.updatedAt = new Date(nowMs).toISOString();
        saveState(store, key, state);
        result.updated = true;
        break;
      }
      case 'delete': {
        const idx = state.entries.findIndex((item) => item && item.id === String(args.id || ''));
        if (idx < 0) throw new Error(`找不到日记 ${args.id}`);
        state.entries.splice(idx, 1);
        saveState(store, key, state);
        result.deleted = true;
        break;
      }
      case 'review': {
        const e = need();
        const updated = applyReview(e, nowMs);
        result.reviewed = updated;
        result.strength = e.strength;
        result.tier = TIERS[e.tier]?.label || e.tier;
        result.life = `剩 ${Math.max(0, Math.ceil((parseIso(e.expiresAt) - nowMs) / DAY))} 天`;
        break;
      }
      case 'extend': {
        const e = need();
        const days = Math.max(1, Math.min(MAX_EXTENSION_DAYS, Number(args.days) || 7));
        const currentDays = Math.max(0, Math.round((parseIso(e.expiresAt) - nowMs) / DAY));
        if (currentDays + days > MAX_EXTENSION_DAYS + 120) throw new Error('延长太多了，够久了');
        e.expiresAt = new Date(parseIso(e.expiresAt) + days * DAY).toISOString();
        e.updatedAt = now.toISOString();
        result.expiresDay = localDayOf(e.expiresAt);
        result.days = days;
        break;
      }
      case 'promote': {
        const e = need();
        const chain = e.tier === 'normal' ? 'important' : e.tier === 'important' ? 'etched' : '';
        if (!chain) throw new Error('已经是最高档了');
        e.tier = chain;
        e.strength = Math.max(Number(e.strength) || 0, 61);
        e.expiresAt = new Date(Math.max(parseIso(e.expiresAt), nowMs + TIERS[chain].days * DAY)).toISOString();
        e.updatedAt = now.toISOString();
        result.tier = TIERS[chain].label;
        result.expiresDay = localDayOf(e.expiresAt);
        break;
      }
      case 'demote': {
        const e = need();
        const chain = e.tier === 'etched' ? 'important' : e.tier === 'important' ? 'normal' : '';
        if (!chain) throw new Error('已经是最低档了（搁着请用 park）');
        e.tier = chain;
        e.strength = Math.min(Number(e.strength) || 0, 60);
        e.expiresAt = new Date(Math.min(parseIso(e.expiresAt), nowMs + TIERS[chain].days * DAY)).toISOString();
        e.updatedAt = now.toISOString();
        result.tier = TIERS[chain].label;
        result.expiresDay = localDayOf(e.expiresAt);
        break;
      }
      case 'park': {
        const e = need();
        if (e.tier === 'parked') throw new Error('这条已经搁着了');
        e.prevTier = e.tier;
        e.tier = 'parked';
        e.parkedAt = now.toISOString();
        e.parkReason = shortLine(args.reason, 80);
        result.tier = '搁着';
        break;
      }
      case 'unpark': {
        const e = need();
        if (e.tier !== 'parked') throw new Error('这条没搁着');
        const back = e.prevTier || 'normal';
        e.tier = back;
        e.prevTier = null;
        e.parkedAt = null;
        e.expiresAt = expiryFor(back, nowMs);
        result.tier = TIERS[back].label;
        break;
      }
      case 'blur': {
        const e = need();
        e.text = clampText(args.text || String(e.text || '').slice(0, 60), 120);
        e.blurred = true;
        e.updatedAt = now.toISOString();
        result.text = e.text;
        break;
      }
      case 'crossout': {
        const e = need();
        e.recycle = { at: now.toISOString(), reason: shortLine(args.reason, 80) };
        e.updatedAt = now.toISOString();
        result.recycled = true;
        break;
      }
      case 'restore': {
        const e = need();
        if (!e.recycle) throw new Error('这条没被划掉');
        e.recycle = null;
        e.updatedAt = now.toISOString();
        result.restored = true;
        break;
      }
      case 'note_mood': {
        const e = need();
        const mood = shortLine(args.mood, 40);
        if (!mood) throw new Error('心情不能为空');
        e.mood = mood;
        e.moodHistory = Array.isArray(e.moodHistory) ? e.moodHistory : [];
        const day = shortLine(args.day, 10) || dayKey(now);
        const found = e.moodHistory.find((item) => item.day === day);
        if (found) found.mood = mood;
        else e.moodHistory.push({ day, mood });
        e.updatedAt = now.toISOString();
        result.mood = mood;
        break;
      }
      case 'mood_history': {
        const days = Math.max(1, Math.min(90, Number(args.days) || 14));
        const since = nowMs - days * DAY;
        const byDay = new Map();
        for (const e of state.entries) {
          if (e.recycle) continue;
          for (const item of Array.isArray(e.moodHistory) ? e.moodHistory : []) {
            if (parseIso(`${item.day}T00:00:00`) < since) continue;
            if (!byDay.has(item.day)) byDay.set(item.day, []);
            byDay.get(item.day).push(item.mood);
          }
        }
        result.days = [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([day, moods]) => ({ day, moods }));
        break;
      }
      case 'recycle_list': {
        result.items = state.entries
          .filter((e) => e.recycle)
          .sort((a, b) => parseIso(b.recycle.at) - parseIso(a.recycle.at))
          .slice(0, 30)
          .map((e) => ({ id: e.id, day: entryDay(e), title: e.title || String(e.text).slice(0, 20), reason: e.recycle.reason || '' }));
        break;
      }
      default:
        throw new Error(`不认识的日记动作：${action || '（空）'}`);
    }
    saveState(store, key, state);
    return result;
  }

  function injection(key, budget, now = new Date(), opts = {}) {
    const nowMs = now.getTime();
    const state = load(key, nowMs);
    const list = activeEntries(state, nowMs)
      .sort((a, b) => (TIER_ORDER[b.tier] - TIER_ORDER[a.tier]) || (Number(b.strength) - Number(a.strength)) || (parseIso(b.createdAt) - parseIso(a.createdAt)));
    if (!list.length) return '';
    const parts = [];
    for (const entry of list.slice(0, 2)) {
      const line = blurByRemaining(entry, nowMs);
      if (line) parts.push(`- ${line}`);
    }
    if (!parts.length) return '';
    let text = `【记着的】\n${parts.join('\n')}`;
    // owner 私聊不再附「（还有 N 条半记着…）」（2026-10-27）：这是在提示模型表演「记不全」，真人不会报数。
    // 其余会话保留原样（范围收窄，避免共享改动外溢）。
    if (!opts.ownerStyle) {
      const more = list.length - parts.length;
      if (more > 0) text += `\n（还有 ${more} 条半记着，细节想不起来就用 qq_memory_search）`;
    }
    return text.length > budget ? `${text.slice(0, Math.max(0, budget - 1))}…` : text;
  }

  function settle(key, now = new Date()) {
    const nowMs = now.getTime();
    const state = load(key, nowMs);
    const day = dayKey(now);
    if (state.meta?.lastSettleDay === day) return { skipped: true };
    const expiredNow = expireEntries(state, nowMs);
    // 注：load() 每次读也会懒过期，所以这里按「expiredAt 落在今天」统计凌晨能看到的那批，
    // 而不是只看本次 pass 新过期了几条（否则日志永远是 0）。
    const expiredToday = state.entries.filter((entry) => entry && entry.expiredAt && dayKey(new Date(parseIso(entry.expiredAt))) === day).length;
    state.meta = { ...state.meta, lastSettleDay: day };
    saveState(store, key, state);
    return { expired: expiredToday, expiredNow };
  }

  function search(key, query, nowMs, limit = 6) {
    const state = load(key, nowMs);
    return activeEntries(state, nowMs)
      .map((entry) => ({ kind: 'diary', id: entry.id, when: entryDay(entry), text: `${entry.title ? entry.title + '：' : ''}${entry.text}`, score: similarity(query, `${entry.title} ${entry.text} ${entry.mood} ${(entry.tags || []).join(' ')}`) }))
      .filter((item) => item.score > 0.01)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  function status(key, now = new Date()) {
    const state = load(key, now.getTime());
    const active = activeEntries(state, now.getTime());
    const counts = { normal: 0, important: 0, etched: 0, parked: 0, expired: 0, recycled: 0 };
    for (const entry of state.entries) {
      if (entry.recycle) counts.recycled += 1;
      else if (entry.expiredAt) counts.expired += 1;
      else if (counts[entry.tier] !== undefined) counts[entry.tier] += 1;
    }
    return { active: active.length, counts, lastSettleDay: state.meta?.lastSettleDay || '' };
  }

  return { id: 'diary', injection, write, read, act, settle, search, status };
}
