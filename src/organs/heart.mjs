// 器官系统 · 心（heart）
//
// 三个东西，各管一件事：
//   1) 主观认知（≤150 字）：一段「我是谁 / 怎么看他」的自述，只在关系变化时改；
//   2) 心绪手札：攒下来的情绪碎片（≤40 字/条，3 天寿命，同类只计数不引爆）；
//   3) 心情底色 + 动态心情：底色由凌晨结算从近三天手札里挑一个词，不做平均；
//      动态心情可以覆盖它，过期自动失效。
// 注入时只给：认知 + 当前心情 + 情绪计数（只摆事实，不催发作）。
import { clampText, newId, dayKey, localDayOf, shortLine } from './store.mjs';

const DAY = 24 * 60 * 60 * 1000;
const STATE_NAME = 'heart';
const NOTE_TTL_MS = 3 * DAY;

function readState(store, key) {
  const state = store.read(key, STATE_NAME, null);
  if (state && typeof state === 'object') {
    state.notes = Array.isArray(state.notes) ? state.notes : [];
    state.mood = state.mood && typeof state.mood === 'object' ? state.mood : { base: null, dynamic: null };
    state.meta = state.meta && typeof state.meta === 'object' ? state.meta : {};
    return state;
  }
  return { version: 1, cognition: { text: '', updatedAt: null }, notes: [], mood: { base: null, dynamic: null }, meta: {} };
}

function parseIso(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : 0;
}

function pruneNotes(state, nowMs) {
  const before = state.notes.length;
  state.notes = state.notes.filter((note) => note && parseIso(note.expiresAt) > nowMs);
  return before - state.notes.length;
}

function moodText(mood, nowMs) {
  if (!mood) return '';
  const dyn = mood.dynamic && parseIso(mood.dynamic.until) > nowMs ? mood.dynamic : null;
  const active = dyn || mood.base;
  if (!active) return '';
  const reason = active.reason ? `（${active.reason}）` : '';
  return `【心情】${active.word}${reason}`;
}

export function createHeartOrgan({ store, log = () => {} }) {
  function load(key, nowMs = Date.now()) {
    const state = readState(store, key);
    const pruned = pruneNotes(state, nowMs);
    if (pruned) store.write(key, STATE_NAME, state);
    return state;
  }
  function save(key, state) {
    store.write(key, STATE_NAME, state);
  }

  function op(key, args = {}, now = new Date()) {
    const nowMs = now.getTime();
    const state = load(key, nowMs);
    const action = String(args.action || '').trim();
    const result = { action };
    switch (action) {
      case 'set_cognition': {
        const text = clampText(args.text, 150);
        if (!text) throw new Error('自我认知不能为空（text）');
        state.cognition = { text, updatedAt: now.toISOString() };
        result.text = text;
        break;
      }
      case 'note': {
        const text = clampText(args.text, 40);
        if (!text) throw new Error('情绪碎片不能为空（text）');
        const note = {
          id: newId('h'),
          text,
          tag: shortLine(args.tag, 12) || '说不上来',
          intensity: Math.max(1, Math.min(3, Number(args.intensity) || 1)),
          at: now.toISOString(),
          expiresAt: new Date(nowMs + NOTE_TTL_MS).toISOString(),
        };
        state.notes.push(note);
        if (state.notes.length > 60) state.notes = state.notes.slice(-60);
        result.id = note.id;
        result.expiresDay = localDayOf(note.expiresAt);
        break;
      }
      case 'set_mood': {
        const kind = String(args.kind || 'dynamic');
        const word = shortLine(args.word, 12);
        if (!word) throw new Error('心情得有个词（word）');
        const entry = { word, reason: shortLine(args.reason, 40), at: now.toISOString() };
        if (kind === 'base') {
          entry.since = now.toISOString();
          state.mood.base = entry;
        } else {
          const until = parseIso(args.until) || nowMs + 6 * 60 * 60 * 1000;
          entry.until = new Date(until).toISOString();
          state.mood.dynamic = entry;
        }
        result.kind = kind;
        result.word = word;
        break;
      }
      case 'clear_mood': {
        const kind = String(args.kind || 'dynamic');
        if (kind === 'base') state.mood.base = null;
        else state.mood.dynamic = null;
        result.cleared = kind;
        break;
      }
      case 'list_notes': {
        const notes = state.notes
          .sort((a, b) => parseIso(b.at) - parseIso(a.at))
          .slice(0, 20)
          .map((note) => ({ id: note.id, text: note.text, tag: note.tag, intensity: note.intensity, at: note.at, expiresDay: localDayOf(note.expiresAt) }));
        result.notes = notes;
        result.count = notes.length;
        break;
      }
      case 'status': {
        result.cognition = state.cognition.text || '';
        result.mood = { base: state.mood.base, dynamic: state.mood.dynamic };
        result.notes = state.notes.length;
        break;
      }
      default:
        throw new Error(`不认识的心绪动作：${action || '（空）'}`);
    }
    save(key, state);
    return result;
  }

  // 凌晨结算：清过期手札；从近三天手札里挑一个词做底色（只挑频率最高的，不做平均）。
  function settle(key, now = new Date()) {
    const nowMs = now.getTime();
    const day = dayKey(now);
    const state = load(key, nowMs);
    if (state.meta?.lastSettleDay === day) return { skipped: true };
    const beforeNotes = state.notes.length;
    pruneNotes(state, nowMs);
    const dynamicCleared = Boolean(state.mood?.dynamic && parseIso(state.mood.dynamic.until) <= nowMs);
    if (dynamicCleared) state.mood.dynamic = null;
    const recent = state.notes.filter((note) => note && nowMs - parseIso(note.at) <= NOTE_TTL_MS);
    const prevBase = state.mood?.base?.word || '';
    if (recent.length) {
      const counts = new Map();
      for (const note of recent) counts.set(note.tag || '说不上来', (counts.get(note.tag || '说不上来') || 0) + 1);
      const [word, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      state.mood.base = {
        word,
        reason: n >= 2 ? `这几天${word}攒了 ${n} 次` : `大概因为${word}`,
        since: now.toISOString(),
      };
    }
    state.meta = { ...state.meta, lastSettleDay: day };
    save(key, state);
    return {
      base: state.mood.base?.word || '',
      notes: recent.length,
      notesPruned: Math.max(0, beforeNotes - recent.length),
      baseChanged: (state.mood.base?.word || '') !== prevBase,
      dynamicCleared,
    };
  }

  function tagCounts(key, now = new Date()) {
    const nowMs = now.getTime();
    const state = load(key, nowMs);
    const counts = new Map();
    for (const note of state.notes) {
      if (!note || nowMs - parseIso(note.at) > NOTE_TTL_MS) continue;
      const tag = note.tag || '说不上来';
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
    return [...counts.entries()]
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4);
  }

  function injection(key, budget, now = new Date(), opts = {}) {
    const nowMs = now.getTime();
    const state = load(key, nowMs);
    const parts = [];
    const cognition = String(state.cognition?.text || '').trim();
    if (cognition) parts.push(`【你怎么看自己】${cognition}`);
    const mood = moodText(state.mood, nowMs);
    if (mood) parts.push(mood);
    const counts = tagCounts(key, now);
    // 去掉「（只记着，不催你发作）」这类括号批注（2026-10-27）：批注本身会变成模型嘴里的元话语。
    // 只对 owner 私聊生效，其余会话保留原批注（范围收窄，避免共享改动外溢）。
    const tagLine = counts.map(([tag, n]) => `${tag}×${n}`).join('、');
    if (counts.length) parts.push(opts.ownerStyle ? `【攒着的情绪】${tagLine}` : `【攒着的情绪】${tagLine}（只记着，不催你发作）`);
    if (!parts.length) return '';
    let text = parts.join('\n');
    return text.length > budget ? `${text.slice(0, Math.max(0, budget - 1))}…` : text;
  }

  function search(key, query, nowMs, limit = 4) {
    const state = load(key, nowMs);
    const bigrams = (s) => {
      const clean = String(s || '').replace(/[\s\p{P}]/gu, '');
      const out = new Set();
      for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2));
      return out;
    };
    const q = bigrams(query);
    if (!q.size) return [];
    const items = [];
    if (state.cognition?.text) {
      const t = bigrams(state.cognition.text);
      let hit = 0;
      for (const gram of q) if (t.has(gram)) hit += 1;
      if (hit > 0) items.push({ kind: 'heart', id: 'cognition', when: localDayOf(state.cognition.updatedAt), text: state.cognition.text, score: hit / Math.sqrt(q.size * Math.max(1, t.size)) });
    }
    for (const note of state.notes) {
      const t = bigrams(note.text);
      let hit = 0;
      for (const gram of q) if (t.has(gram)) hit += 1;
      if (hit > 0) items.push({ kind: 'heart', id: note.id, when: localDayOf(note.at), text: `${note.tag}：${note.text}`, score: hit / Math.sqrt(q.size * Math.max(1, t.size)) });
    }
    return items.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  function status(key, now = new Date()) {
    const nowMs = now.getTime();
    const state = load(key, nowMs);
    return {
      cognitionChars: String(state.cognition?.text || '').length,
      mood: moodText(state.mood, nowMs) || '',
      notes: state.notes.length,
      base: state.mood.base?.word || '',
      dynamic: state.mood.dynamic?.word || '',
      lastSettleDay: state.meta?.lastSettleDay || '',
    };
  }

  return { id: 'heart', injection, op, settle, search, status };
}
