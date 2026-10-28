// 器官系统 · 画像（portrait）
//
// 「我眼里的他」：不是字段表，是几条会自己变化的印象。
//   - 每条印象有强度（0-100）；被验证一次 +12，被推翻一次 -30
//   - 长时间没被验证会自动衰减（每天结算掉一点），掉到 10 以下就淡出
//   - 强度 ≥85 的印象会「升入日记」，变成长期记忆的一部分
// 注入时只给最靠前的 2-3 条，总共不超过 80 字 —— 画像贵在准，不在多。
import { clampText, newId, localDayOf, shortLine } from './store.mjs';

const DAY = 24 * 60 * 60 * 1000;
const STATE_NAME = 'portrait';
const MAX_ENTRIES = 30;

function readState(store, key) {
  const state = store.read(key, STATE_NAME, null);
  if (state && Array.isArray(state.entries)) {
    state.meta = state.meta && typeof state.meta === 'object' ? state.meta : {};
    // 称呼与边界（2026-10-25）：跟着画像一起存，不单开文件；旧文件没有就补空表。
    if (!state.relations || typeof state.relations !== 'object' || Array.isArray(state.relations)) state.relations = {};
    // 更正历史（2026-10-26 T0012）：只记旧值文本，用来拒绝晚到的旧候选；不参与注入。
    if (!Array.isArray(state.superseded)) state.superseded = [];
    return state;
  }
  return { version: 1, meta: {}, entries: [], relations: {}, superseded: [] };
}

function parseIso(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : 0;
}

export function createPortraitOrgan({ store, log = () => {} }) {
  function load(key) {
    const state = readState(store, key);
    const changed = decay(state, Date.now());
    if (changed) store.write(key, STATE_NAME, state);
    return state;
  }
  function save(key, state) {
    store.write(key, STATE_NAME, state);
  }
  function active(state) {
    return state.entries.filter((entry) => entry && !entry.fadedAt && !entry.promoted);
  }
  function find(state, id) {
    return state.entries.find((entry) => entry && entry.id === String(id || ''));
  }

  // 更正历史：记下被替换/删除的旧事实与旧称呼，供夜间沉淀拒绝晚到的旧候选。
  // 只做「哪些旧说法已经过时」这一件事，不参与注入，也不当当前事实检索。
  function pushSuperseded(state, item) {
    if (!Array.isArray(state.superseded)) state.superseded = [];
    const text = shortLine(item.text, 120);
    if (!text) return;
    if (state.superseded.some((old) => old.kind === item.kind && old.subject === item.subject && old.text === text)) return;
    state.superseded.push({ ...item, text });
    if (state.superseded.length > 100) state.superseded.splice(0, state.superseded.length - 100);
  }

  // 称呼与边界：一个 subject 一条，patch 语义（只改传进来的字段，空串/空数组=清掉）。
  // 只收对方明确表达过的：怎么叫、让叫什么、别叫什么、什么话题别碰、什么可以聊。
  function cleanList(value, maxItems, maxLen) {
    if (value == null) return null;
    const raw = Array.isArray(value) ? value : String(value).split(/[、,，;；\s]+/);
    const out = [];
    for (const item of raw) {
      const text = shortLine(item, maxLen);
      if (!text || out.includes(text)) continue;
      out.push(text);
      if (out.length >= maxItems) break;
    }
    return out;
  }

  function relationList(state) {
    return Object.values(state.relations || {})
      .filter(Boolean)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  function relationLine(rel) {
    const parts = [];
    if (rel.address) parts.push(`叫「${rel.address}」`);
    if (Array.isArray(rel.nicknames) && rel.nicknames.length) parts.push(`也叫${rel.nicknames.map((x) => `「${x}」`).join('')}`);
    if (Array.isArray(rel.avoid) && rel.avoid.length) parts.push(`别叫/别碰：${rel.avoid.join('、')}`);
    if (Array.isArray(rel.okay) && rel.okay.length) parts.push(`可以聊：${rel.okay.join('、')}`);
    return parts.length ? `${rel.subject}：${parts.join('；')}` : '';
  }

  function decay(state, nowMs) {
    let changed = 0;
    for (const entry of state.entries) {
      if (!entry || entry.fadedAt || entry.promoted) continue;
      const since = parseIso(entry.lastValidatedAt || entry.createdAt);
      const days = Math.floor((nowMs - since) / DAY);
      if (days >= 3) {
        entry.strength = Math.max(0, (Number(entry.strength) || 0) - days);
        entry.lastValidatedAt = new Date(nowMs).toISOString();
        if (entry.strength < 10) entry.fadedAt = new Date(nowMs).toISOString();
        changed += 1;
      }
    }
    return changed;
  }

  function op(key, args = {}, now = new Date()) {
    const nowMs = now.getTime();
    const state = load(key);
    const action = String(args.action || '').trim();
    const result = { action };
    switch (action) {
      case 'add': {
        const fact = clampText(args.fact, 120);
        if (!fact) throw new Error('印象内容不能为空（fact）');
        if (active(state).length >= MAX_ENTRIES) {
          const weakest = active(state).sort((a, b) => (a.strength || 0) - (b.strength || 0))[0];
          if (weakest) weakest.fadedAt = now.toISOString();
        }
        const entry = {
          id: newId('p'),
          // 人物归属（2026-10-25 第二轮）：私聊默认「对方」，群聊必须写具体 member；
          // 旧条目没有这个字段，按空串处理，第三轮迁移时补。
          subject: shortLine(args.subject, 30),
          fact,
          strength: Math.max(20, Math.min(100, Number(args.strength) || 50)),
          source: shortLine(args.source, 80),
          createdAt: now.toISOString(),
          lastValidatedAt: now.toISOString(),
          promoted: false,
          fadedAt: null,
        };
        state.entries.push(entry);
        save(key, state);
        result.id = entry.id;
        result.fact = entry.fact;
        break;
      }
      case 'review': {
        const entry = find(state, args.id);
        if (!entry) throw new Error(`找不到印象 ${args.id}`);
        if (entry.fadedAt) throw new Error('这条已经淡出了，不再更新');
        const holds = args.holds !== false;
        entry.strength = Math.max(0, Math.min(100, (Number(entry.strength) || 0) + (holds ? 12 : -30)));
        entry.lastValidatedAt = now.toISOString();
        if (entry.strength < 10) entry.fadedAt = now.toISOString();
        save(key, state);
        result.holds = holds;
        result.strength = entry.strength;
        result.faded = !!entry.fadedAt;
        result.promotable = entry.strength >= 85 && !entry.fadedAt;
        break;
      }
      // 控制台人工修订（第三轮）：只改归属/原文/强度，不重置衰减时间。
      case 'update': {
        const entry = find(state, args.id);
        if (!entry) throw new Error(`找不到印象 ${args.id}`);
        const oldFact = entry.fact;
        if (args.subject != null) entry.subject = shortLine(args.subject, 30);
        if (args.fact != null) {
          const fact = clampText(args.fact, 120);
          if (!fact) throw new Error('印象内容不能为空（fact）');
          entry.fact = fact;
        }
        if (args.strength != null) entry.strength = Math.max(0, Math.min(100, Number(args.strength) || 0));
        // 事实被改写：旧说法进更正历史，晚到的旧候选不能再把它当当前事实写回来。
        if (String(oldFact) !== String(entry.fact)) {
          pushSuperseded(state, { kind: 'fact', subject: entry.subject || '', text: oldFact, at: now.toISOString() });
        }
        save(key, state);
        result.updated = true;
        break;
      }
      // 称呼与边界（2026-10-25，后续三件事 ②）：不是印象，是「怎么称呼、什么别碰」。
      case 'relation_set': {
        const subject = shortLine(args.subject || '', 30);
        if (!subject) throw new Error('要写清是谁（subject）');
        const prev = state.relations[subject] || {};
        const next = {
          subject,
          address: args.address != null ? shortLine(args.address, 20) : (prev.address || ''),
          nicknames: (cleanList(args.nicknames, 3, 12) ?? prev.nicknames) || [],
          avoid: (cleanList(args.avoid, 5, 24) ?? prev.avoid) || [],
          okay: (cleanList(args.okay, 5, 24) ?? prev.okay) || [],
          source: shortLine(args.source || prev.source, 80),
          updatedAt: now.toISOString(),
        };
        state.relations[subject] = next;
        // 旧称呼被替换：记下来，晚到的旧候选不能把「小林」再写回来。
        if (prev.address && next.address && String(prev.address) !== String(next.address)) {
          pushSuperseded(state, { kind: 'address', subject, text: prev.address, at: now.toISOString() });
        }
        save(key, state);
        result.subject = subject;
        result.address = next.address;
        result.nicknames = next.nicknames;
        result.avoid = next.avoid;
        result.okay = next.okay;
        break;
      }
      case 'relation_list': {
        result.items = relationList(state).slice(0, 20).map((rel) => ({
          subject: rel.subject,
          address: rel.address || '',
          nicknames: rel.nicknames || [],
          avoid: rel.avoid || [],
          okay: rel.okay || [],
          source: rel.source || '',
          updatedAt: rel.updatedAt || '',
        }));
        break;
      }
      case 'relation_delete': {
        const subject = shortLine(args.subject || '', 30);
        if (!subject || !state.relations[subject]) throw new Error(`没有 ${subject || '（空）'} 的称呼记录`);
        const prevRel = state.relations[subject];
        if (prevRel?.address) {
          pushSuperseded(state, { kind: 'address', subject, text: prevRel.address, at: now.toISOString() });
        }
        delete state.relations[subject];
        save(key, state);
        result.subject = subject;
        result.deleted = true;
        break;
      }
      case 'list': {
        const list = state.entries
          .filter((entry) => args.all === true || (!entry.fadedAt))
          .sort((a, b) => (Number(b.strength) || 0) - (Number(a.strength) || 0));
        result.items = list.slice(0, 40).map((entry) => ({
          id: entry.id,
          subject: entry.subject || '',
          fact: entry.fact,
          strength: entry.strength,
          faded: !!entry.fadedAt,
          promoted: !!entry.promoted,
          since: localDayOf(entry.createdAt),
        }));
        break;
      }
      case 'delete': {
        const idx = state.entries.findIndex((entry) => entry && entry.id === String(args.id || ''));
        if (idx < 0) throw new Error(`找不到印象 ${args.id}`);
        const [removed] = state.entries.splice(idx, 1);
        pushSuperseded(state, { kind: 'fact', subject: removed?.subject || '', text: removed?.fact || '', at: now.toISOString() });
        save(key, state);
        result.deleted = true;
        break;
      }
      case 'promote': {
        const entry = find(state, args.id);
        if (!entry) throw new Error(`找不到印象 ${args.id}`);
        if (entry.promoted) throw new Error('这条已经升进日记了');
        if (entry.strength < 85) throw new Error(`强度只有 ${entry.strength}，到 85 才能升进日记`);
        entry.promoted = true;
        entry.promotedAt = now.toISOString();
        save(key, state);
        result.fact = entry.fact;
        break;
      }
      default:
        throw new Error(`不认识的画像动作：${action || '（空）'}`);
    }
    return result;
  }

  function injection(key, budget, opts = {}) {
    const state = load(key);
    const list = active(state)
      .filter((entry) => (Number(entry.strength) || 0) >= 30)
      .sort((a, b) => (Number(b.strength) || 0) - (Number(a.strength) || 0))
      .slice(0, 3);
    // 一行「；」串起来读着像人事档案（2026-10-27 改）：owner 私聊改成列点，像自己随手记下的几句。
    // 其余会话仍走原来的「；」串，格式保持不变（范围收窄，避免共享改动外溢）。
    const facts = list.length
      ? (opts.ownerStyle
        ? `【你眼里的他】\n${list.map((entry) => `- ${shortLine(entry.fact, 30)}`).join('\n')}`
        : `【你眼里的他】${list.map((entry) => shortLine(entry.fact, 30)).join('；')}`)
      : '';
    // 称呼与边界只放 1–2 个人，免得把预算吃光；没有内容的人不占位。
    const rels = relationList(state).map(relationLine).filter(Boolean).slice(0, 2);
    const relations = rels.length ? `【称呼与边界】${rels.join('；')}` : '';
    const text = [facts, relations].filter(Boolean).join('\n');
    if (!text) return '';
    return text.length > budget ? `${text.slice(0, Math.max(0, budget - 1))}…` : text;
  }

  function settle(key, now = new Date()) {
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const state = readState(store, key);
    if (state.meta?.lastSettleDay === day) return { skipped: true };
    const changed = decay(state, now.getTime());
    state.meta = { ...state.meta, lastSettleDay: day };
    save(key, state);
    return { decayed: changed };
  }

  function search(key, query, nowMs, limit = 4) {
    const state = readState(store, key);
    const bigrams = (s) => {
      const clean = String(s || '').replace(/[\s\p{P}]/gu, '');
      const out = new Set();
      for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2));
      return out;
    };
    const q = bigrams(query);
    if (!q.size) return [];
    const scoreOf = (text) => {
      const t = bigrams(text);
      let hit = 0;
      for (const gram of q) if (t.has(gram)) hit += 1;
      return hit / Math.sqrt(q.size * Math.max(1, t.size));
    };
    const facts = active(state).map((entry) => ({
      kind: 'portrait',
      id: entry.id,
      when: localDayOf(entry.createdAt),
      text: entry.fact,
      score: scoreOf(entry.fact),
    }));
    // 称呼与边界也是「当前有效事实」：召回要能查到新称呼（旧称呼只在更正历史里）。
    const rels = relationList(state)
      .map((rel) => ({ rel, text: relationLine(rel) }))
      .filter((item) => item.text)
      .map(({ rel, text }) => ({
        kind: 'portrait',
        id: `rel:${rel.subject}`,
        when: localDayOf(rel.updatedAt || ''),
        text,
        score: scoreOf(text),
      }));
    return [...facts, ...rels]
      .filter((item) => item.score > 0.01)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  function status(key) {
    const state = readState(store, key);
    return {
      active: active(state).length,
      faded: state.entries.filter((entry) => entry.fadedAt).length,
      promoted: state.entries.filter((entry) => entry.promoted).length,
      relations: relationList(state).length,
      lastSettleDay: state.meta?.lastSettleDay || '',
    };
  }

  return { id: 'portrait', injection, op, settle, search, status };
}
