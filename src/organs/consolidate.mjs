// 器官系统 · 夜间沉淀（consolidate）
//
// 为什么有这个模块（2026-10-25 第二轮）：
//   器官本身能写、能注入，但没有任何流程把「当天真实发生的对话」整理成候选记忆；
//   4 点结算只能整理已有条目，没有新条目可整理（上线次日审计：13 条日记全是 legacy、0 条新写）。
//
// 流程按定稿顺序，不能反：固定输入 → 生成候选 → 校验去重写入 → 结算。
//   - 输入有界：目标日（默认昨天）的消息 + 短期话题/想法 + 人物印象 + 现有机官快照。
//   - 候选先落盘（state/organs/<scope>/consolidation.json），保留材料与来源 ref，可追溯。
//   - 写入前再校验：长度、时间在未来、与已有条目去重、候选内部去重。
//   - 幂等：同一 key + day 只应用一次；重复 apply 直接返回 already-applied。
//   - 失败：状态记 failed + error，材料保留，次日窗口或人工可重试；失败不阻塞结算。
//   - 隔离：材料只来自该 key 自己的 social 快照，写回也只写该 key 的器官文件。
import { clampText, dayKey, localDayOf, newId, shortLine } from './store.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_NAME = 'consolidation';
const KEEP_DAYS = 3;
const STALE_MS = 10 * 60 * 1000;
const MAX_MESSAGES = 80;
const MAX_TOPICS = 6;
const MAX_THOUGHTS = 4;
const MAX_IMPRESSIONS = 10;
const MAX_DIARY = 3;
const MAX_PORTRAIT = 4;
const MAX_RELATIONS = 2;
const MAX_NOTES = 3;
const MAX_SCHEDULE = 2;

function readState(store, key) {
  const state = store.read(key, STATE_NAME, null);
  if (state && typeof state === 'object' && state.days && typeof state.days === 'object') return state;
  return { version: 1, days: {} };
}

function saveState(store, key, state) {
  const days = Object.keys(state.days).sort().slice(-KEEP_DAYS);
  const kept = {};
  for (const day of days) kept[day] = state.days[day];
  state.days = kept;
  store.write(key, STATE_NAME, state);
}

function parseMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : 0;
}

// 归一化：去空白、标点、大小写，只留下「内容」。用于去重与相似度。
function normText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。，、！？；：""''「」『』（）()\[\]【】.,!?;:…—\-·~～]/g, '');
}

function bigrams(text) {
  const s = normText(text);
  const set = new Set();
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
  if (s.length === 1) set.add(s);
  return set;
}

function similarity(a, b) {
  const na = normText(a);
  const nb = normText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const item of A) if (B.has(item)) common += 1;
  return (2 * common) / (A.size + B.size);
}

function dedupeBySimilarity(items, textOf, threshold = 0.82) {
  const kept = [];
  for (const item of items) {
    const text = textOf(item);
    if (!text) continue;
    if (kept.some((prev) => similarity(textOf(prev), text) >= threshold)) continue;
    kept.push(item);
  }
  return kept;
}

function targetDay(now) {
  return localDayOf(new Date(now.getTime() - DAY_MS));
}

function dayWindow(day) {
  const start = parseMs(`${day}T00:00:00`);
  return { start, end: start + DAY_MS };
}

function trimList(list, max) {
  return Array.isArray(list) ? list.slice(0, max) : [];
}

export function createConsolidator({ store, organs, config = {}, log = () => {} }) {
  const diary = organs?.diary;
  const portrait = organs?.portrait;
  const heart = organs?.heart;
  const schedule = organs?.schedule;
  const enabled = config.enabled !== false;
  const autoApply = config.autoApply !== false;

  function record(key, day) {
    const state = readState(store, key);
    return state.days?.[day] || null;
  }

  function writeRecord(key, day, patch) {
    const state = readState(store, key);
    state.days[day] = { ...(state.days[day] || {}), ...patch };
    saveState(store, key, state);
    return state.days[day];
  }

  function existingSnapshot(key, now = new Date()) {
    const nowMs = now.getTime();
    const out = { diary: [], portrait: [], relations: [], heart: { cognition: '', mood: '', notes: [] }, schedule: [], superseded: { portrait: [], schedule: [] } };
    try {
      const dstate = store.read(key, 'diary2', null);
      const entries = Array.isArray(dstate?.entries) ? dstate.entries : [];
      out.diary = entries
        .filter((e) => e && !e.recycle && !e.expiredAt && (parseMs(e.expiresAt) > nowMs || e.tier === 'parked'))
        .sort((a, b) => parseMs(b.createdAt) - parseMs(a.createdAt))
        .slice(0, 12)
        .map((e) => ({ day: localDayOf(e.createdAt), text: shortLine(`${e.title ? `${e.title}：` : ''}${e.text}`, 120) }));
    } catch {}
    try {
      const pstate = store.read(key, 'portrait', null);
      const entries = Array.isArray(pstate?.entries) ? pstate.entries : [];
      out.portrait = entries
        .filter((e) => e && !e.fadedAt && !e.promoted)
        .sort((a, b) => (Number(b.strength) || 0) - (Number(a.strength) || 0))
        .slice(0, 12)
        .map((e) => ({ id: e.id, subject: String(e.subject || ''), fact: String(e.fact || ''), strength: Number(e.strength) || 0 }));
      // 称呼与边界（2026-10-25）：进 prompt 的「已有记忆」，以免夜里重复写。
      out.relations = Object.values(pstate?.relations || {})
        .filter((rel) => rel && rel.subject)
        .slice(0, 6)
        .map((rel) => ({
          subject: String(rel.subject || ''),
          address: String(rel.address || ''),
          nicknames: Array.isArray(rel.nicknames) ? rel.nicknames : [],
          avoid: Array.isArray(rel.avoid) ? rel.avoid : [],
          okay: Array.isArray(rel.okay) ? rel.okay : [],
        }));
      // 更正历史（2026-10-26 T0012）：只读旧值，用来拒绝晚到的旧候选；不写回、不注入。
      out.superseded.portrait = (Array.isArray(pstate?.superseded) ? pstate.superseded : [])
        .filter((old) => old && (old.kind === 'fact' || old.kind === 'address'))
        .slice(-30)
        .map((old) => ({ kind: String(old.kind || ''), subject: String(old.subject || ''), text: String(old.text || '') }));
    } catch {}
    try {
      const hstate = store.read(key, 'heart', null);
      out.heart.cognition = String(hstate?.cognition?.text || '');
      out.heart.mood = String(hstate?.mood?.dynamic?.word || hstate?.mood?.base?.word || '');
      out.heart.notes = (Array.isArray(hstate?.notes) ? hstate.notes : [])
        .filter((n) => parseMs(n?.expiresAt) > nowMs)
        .slice(-6)
        .map((n) => String(n?.text || ''));
    } catch {}
    try {
      const sstate = store.read(key, 'schedule', null);
      const entries = Array.isArray(sstate?.entries) ? sstate.entries : [];
      out.schedule = entries
        .filter((e) => e && e.status !== 'done' && e.status !== 'cancelled')
        .sort((a, b) => parseMs(a.at) - parseMs(b.at))
        .slice(0, 12)
        .map((e) => ({ at: String(e.at || ''), what: String(e.what || ''), status: String(e.status || '') }));
      out.superseded.schedule = (Array.isArray(sstate?.superseded) ? sstate.superseded : [])
        .filter((old) => old && (old.kind === 'reschedule' || old.kind === 'cancel'))
        .slice(-30)
        .map((old) => ({ kind: String(old.kind || ''), id: String(old.id || ''), at: String(old.at || ''), what: String(old.what || '') }));
    } catch {}
    return out;
  }

  function collect(key, { day, now = new Date(), social = null } = {}) {
    const socialObj = social && typeof social === 'object' ? social : {};
    const { start, end } = dayWindow(day);
    const messages = [];
    const rawMessages = Array.isArray(socialObj.recentMessages) ? socialObj.recentMessages : [];
    for (let i = 0; i < rawMessages.length; i += 1) {
      const m = rawMessages[i];
      if (!m || typeof m !== 'object') continue;
      const at = parseMs(m.time);
      if (!at || at < start || at >= end) continue;
      const text = shortLine(m.plain || m.text || (m.hasMedia ? '[媒体]' : ''), 160);
      if (!text) continue;
      messages.push({
        ref: `m:${m.seq ?? m.messageId ?? i}`,
        at,
        time: `${String(new Date(at).getHours()).padStart(2, '0')}:${String(new Date(at).getMinutes()).padStart(2, '0')}`,
        who: m.isSelf ? '我' : shortLine(m.sender || '对方', 20),
        self: Boolean(m.isSelf),
        text,
      });
    }
    messages.sort((a, b) => a.at - b.at);
    const keptMessages = messages.slice(-MAX_MESSAGES);

    const topics = trimList(socialObj.activeTopics, MAX_TOPICS)
      .filter((t) => t && String(t.text || '').trim())
      .map((t, i) => ({
        ref: `t:${i}`,
        text: shortLine(t.text, 160),
        pendingQuestion: shortLine(t.pendingQuestion, 80),
        participants: trimList(t.participants, 4).map((p) => shortLine(p, 20)),
        at: parseMs(t.lastMentionAt),
      }));

    const thoughts = trimList(socialObj.pendingThoughts, MAX_THOUGHTS)
      .filter((t) => t && String(t.text || '').trim())
      .map((t, i) => ({ ref: `w:${i}`, text: shortLine(t.text, 160), motivation: shortLine(t.motivation, 40) }));

    const impressions = [];
    const imp = socialObj.memberImpressions;
    if (imp && typeof imp === 'object' && !Array.isArray(imp)) {
      for (const [subject, value] of Object.entries(imp)) {
        if (impressions.length >= MAX_IMPRESSIONS) break;
        const traits = trimList(value?.traits, 6).map((x) => shortLine(x, 100)).filter(Boolean);
        if (!traits.length) continue;
        impressions.push({ ref: `i:${shortLine(subject, 24)}`, subject: shortLine(subject, 30), traits });
      }
    }

    return {
      day,
      counts: {
        messages: keptMessages.length,
        topics: topics.length,
        thoughts: thoughts.length,
        impressions: impressions.length,
        total: keptMessages.length + topics.length + thoughts.length + impressions.length,
      },
      truncated: messages.length > keptMessages.length,
      messages: keptMessages,
      topics,
      thoughts,
      impressions,
    };
  }

  function buildPrompt({ key, day, material, existing, displayName = '' }) {
    const who = shortLine(displayName, 30) || (String(key).startsWith('group:') ? '群里的人' : '对方');
    const lines = [];
    lines.push(`你是 QQ 聊天机器人的夜间整理环节。今天是 ${dayKey(new Date())}，只整理 ${day} 这一天的内容。`);
    lines.push(`聊天对象：${who}。只写有证据的内容，没发生的不要编；这是写回长期记忆，宁缺毋滥。`);
    lines.push('');
    lines.push('规则：');
    lines.push('1. 日记 0–3 条，每条 20–200 字，写清「谁、发生了什么、结果或情绪」，不要写成流水账。');
    lines.push('2. 画像 0–4 条：只写关于对方的稳定观察，subject 必填（对方称呼）；没有证据就不写。');
    lines.push('3. 称呼与边界 0–2 条：只在对方明确说过时写——希望你怎么称呼（address）、别叫什么或别碰什么话题（avoid）、明确说可以聊什么（okay）；subject 必填；没明确说过就不写，别自己猜。');
    lines.push('4. 心绪：cognition 是角色自己的状态（≤150 字）；notes 0–3 条，每条 ≤40 字，tag ≤12 字。');
    lines.push('5. 日程 0–2 条：只写双方明确约定的时间，或角色自己明确打算做的事；时间用 YYYY-MM-DD HH:mm，必须在未来；不确定不要写。');
    lines.push('6. 待追问不等于定时日程，不要把它排成时间。');
    lines.push('7. 只输出一个 JSON 对象，不要 markdown 代码块，不要解释。');
    lines.push('');
    lines.push('输出结构：');
    lines.push('{"diary":[{"text":"","title":"","mood":"","tags":[""]}],"portrait":[{"subject":"","fact":""}],"relations":[{"subject":"","address":"","nicknames":[],"avoid":[],"okay":[]}],"heart":{"cognition":"","notes":[{"text":"","tag":"","intensity":1}]},"schedule":[{"at":"YYYY-MM-DD HH:mm","what":""}]}');
    lines.push('没有内容的项给空数组或空字符串。');
    lines.push('');
    lines.push('【已有记忆，避免重复】');
    if (existing.diary.length) lines.push(...existing.diary.slice(0, 6).map((d) => `- 日记 ${d.day}：${d.text}`));
    if (existing.portrait.length) lines.push(...existing.portrait.slice(0, 6).map((p) => `- 印象 ${p.subject || '对方'}：${p.fact}`));
    if (existing.relations.length) lines.push(...existing.relations.slice(0, 6).map((r) => `- 称呼 ${r.subject}：${[r.address ? `叫「${r.address}」` : '', r.nicknames.length ? `也叫${r.nicknames.map((x) => `「${x}」`).join('')}` : '', r.avoid.length ? `别碰：${r.avoid.join('、')}` : '', r.okay.length ? `可以聊：${r.okay.join('、')}` : ''].filter(Boolean).join('；')}`));
    if (existing.heart.cognition) lines.push(`- 心绪：${existing.heart.cognition}`);
    if (existing.schedule.length) lines.push(...existing.schedule.slice(0, 6).map((s) => `- 日程 ${s.at}：${s.what}`));
    if (!existing.diary.length && !existing.portrait.length && !existing.relations.length && !existing.heart.cognition && !existing.schedule.length) lines.push('-（空）');
    lines.push('');
    lines.push(`【${day} 的对话】`);
    if (material.messages.length) {
      lines.push(...material.messages.map((m) => `[${m.time} ${m.who}] ${m.text}`));
    } else {
      lines.push('（这一天没有消息）');
    }
    lines.push('');
    lines.push('【短期记忆（可能跨天，只作背景）】');
    if (material.topics.length) lines.push(...material.topics.map((t) => `- 话题：${t.text}${t.pendingQuestion ? `；待追问：${t.pendingQuestion}` : ''}`));
    if (material.thoughts.length) lines.push(...material.thoughts.map((t) => `- 想说未说：${t.text}`));
    if (!material.topics.length && !material.thoughts.length) lines.push('-（空）');
    lines.push('');
    lines.push('【已有的人物印象】');
    if (material.impressions.length) {
      for (const item of material.impressions) lines.push(`- ${item.subject}：${item.traits.join(' / ')}`);
    } else {
      lines.push('-（空）');
    }
    return lines.join('\n');
  }

  function parse(rawText) {
    let raw = String(rawText ?? '').trim();
    if (!raw) throw new Error('整理模型返回为空');
    const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) raw = fence[1].trim();
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('整理模型没有返回 JSON 对象');
    let obj;
    try {
      obj = JSON.parse(raw.slice(start, end + 1));
    } catch (error) {
      throw new Error(`整理结果不是合法 JSON：${error?.message ?? error}`);
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('整理结果不是 JSON 对象');
    return obj;
  }

  function validate(parsed, { key, now = new Date(), material = null, displayName = '' } = {}) {
    const nowMs = now.getTime();
    const out = { diary: [], portrait: [], relations: [], heart: { cognition: '', notes: [] }, schedule: [] };
    const rejected = [];

    const diaryList = trimList(parsed?.diary, 8);
    for (const item of diaryList) {
      const text = clampText(item?.text, 300);
      if (text.length < 4) {
        rejected.push('日记内容太短');
        continue;
      }
      if (out.diary.length >= MAX_DIARY) break;
      out.diary.push({
        text,
        title: shortLine(item?.title, 40),
        mood: shortLine(item?.mood, 20),
        tags: Array.isArray(item?.tags) ? [...new Set(item.tags.map((t) => shortLine(t, 12)).filter(Boolean))].slice(0, 6) : [],
      });
    }
    out.diary = dedupeBySimilarity(out.diary, (x) => x.text, 0.8);

    const portraitList = trimList(parsed?.portrait, 8);
    for (const item of portraitList) {
      let subject = shortLine(item?.subject, 30);
      if (!subject && !String(key).startsWith('group:')) subject = shortLine(displayName, 30) || '对方';
      const fact = clampText(item?.fact, 120);
      if (!subject || fact.length < 4) {
        rejected.push('画像缺少 subject 或 fact 太短');
        continue;
      }
      if (out.portrait.length >= MAX_PORTRAIT) break;
      out.portrait.push({ subject, fact });
    }
    out.portrait = dedupeBySimilarity(out.portrait, (x) => `${x.subject}|${x.fact}`, 0.78);

    // 称呼与边界（2026-10-25）：只收有明确证据的，宁缺毋滥。
    const cleanRelList = (value, maxItems, maxLen) => {
      if (!Array.isArray(value)) return [];
      return [...new Set(value.map((x) => shortLine(x, maxLen)).filter(Boolean))].slice(0, maxItems);
    };
    const relationList = trimList(parsed?.relations, 6);
    for (const item of relationList) {
      let subject = shortLine(item?.subject, 30);
      if (!subject && !String(key).startsWith('group:')) subject = shortLine(displayName, 30) || '对方';
      const rel = {
        subject,
        address: shortLine(item?.address, 20),
        nicknames: cleanRelList(item?.nicknames, 3, 12),
        avoid: cleanRelList(item?.avoid, 5, 24),
        okay: cleanRelList(item?.okay, 5, 24),
      };
      if (!subject || (!rel.address && !rel.nicknames.length && !rel.avoid.length && !rel.okay.length)) {
        rejected.push('称呼记录缺少 subject 或内容');
        continue;
      }
      if (out.relations.length >= MAX_RELATIONS) break;
      out.relations.push(rel);
    }
    out.relations = dedupeBySimilarity(out.relations, (x) => `${x.subject}|${x.address}|${x.avoid.join(',')}|${x.okay.join(',')}`, 0.9);

    out.heart.cognition = clampText(parsed?.heart?.cognition, 150);
    const noteList = trimList(parsed?.heart?.notes, 6);
    for (const item of noteList) {
      const text = clampText(item?.text, 40);
      if (text.length < 4) {
        rejected.push('手札太短');
        continue;
      }
      if (out.heart.notes.length >= MAX_NOTES) break;
      out.heart.notes.push({
        text,
        tag: shortLine(item?.tag, 12) || '说不上来',
        intensity: Math.max(1, Math.min(3, Number(item?.intensity) || 1)),
      });
    }
    out.heart.notes = dedupeBySimilarity(out.heart.notes, (x) => x.text, 0.85);

    const scheduleList = trimList(parsed?.schedule, 6);
    for (const item of scheduleList) {
      const atRaw = String(item?.at ?? '').trim();
      const at = parseMs(atRaw.includes('T') ? atRaw : atRaw.replace(' ', 'T'));
      const what = clampText(item?.what, 80);
      if (!what || what.length < 4 || !at) {
        rejected.push(`日程无效：${shortLine(what || atRaw, 20)}`);
        continue;
      }
      if (at <= nowMs + 60 * 1000 || at > nowMs + 30 * DAY_MS) {
        rejected.push(`日程时间不在未来 30 天内：${shortLine(what, 20)}`);
        continue;
      }
      if (out.schedule.length >= MAX_SCHEDULE) break;
      out.schedule.push({ at: new Date(at).toISOString(), what });
    }
    out.schedule = dedupeBySimilarity(out.schedule, (x) => `${localDayOf(x.at)}|${x.what}`, 0.8);

    return { candidates: out, rejected, counts: { diary: out.diary.length, portrait: out.portrait.length, relations: out.relations.length, notes: out.heart.notes.length, schedule: out.schedule.length } };
  }

  function begin(key, { day, now = new Date(), force = false }) {
    const prev = record(key, day);
    if (!force && prev && prev.startedAt && now.getTime() - parseMs(prev.startedAt) < STALE_MS && (prev.status === 'running' || prev.status === 'queued')) {
      return { started: false, record: prev };
    }
    writeRecord(key, day, {
      day,
      status: 'running',
      startedAt: now.toISOString(),
      finishedAt: '',
      error: '',
      counts: null,
      material: null,
      candidates: null,
      applied: null,
      discarded: false,
    });
    return { started: true, record: record(key, day) };
  }

  function savePreview(key, { day, material, prompt, candidates, rejected = [], rawChars = 0 }) {
    writeRecord(key, day, {
      status: 'preview',
      finishedAt: new Date().toISOString(),
      counts: material?.counts || null,
      material,
      candidates,
      rejected,
      promptChars: String(prompt || '').length,
      rawChars,
    });
  }

  function markFailed(key, { day, now = new Date(), error }) {
    writeRecord(key, day, {
      status: 'failed',
      finishedAt: now.toISOString(),
      error: shortLine(error, 300),
    });
  }

  function markSkipped(key, { day, now = new Date(), reason }) {
    writeRecord(key, day, {
      status: 'skipped',
      finishedAt: now.toISOString(),
      skipReason: shortLine(reason, 80),
    });
  }

  // 主人丢弃这批候选（2026-10-25，后续三件事 ③）：保留记录与候选备查，
  // 但打上 discarded，之后自动 apply 与手动 apply 都拒绝；重跑沉淀会用新记录覆盖。
  function discard(key, { day, now = new Date() } = {}) {
    const rec = record(key, day);
    if (!rec) return { ok: false, error: `没有 ${day} 的整理记录` };
    if (rec.appliedAt) return { ok: false, error: `${day} 已经写回过了，不能丢弃` };
    writeRecord(key, day, {
      status: 'skipped',
      finishedAt: now.toISOString(),
      skipReason: '主人丢弃',
      discarded: true,
    });
    return { ok: true, day, discarded: true };
  }

  function apply(key, { day, now = new Date() } = {}) {
    const rec = record(key, day);
    if (!rec) return { ok: false, error: `没有 ${day} 的整理记录` };
    if (rec.appliedAt) return { ok: true, skipped: 'already-applied', applied: rec.applied || null };
    if (rec.discarded) return { ok: false, skipped: 'discarded', error: '这批候选已被丢弃' };
    const cand = rec.candidates;
    if (!cand) return { ok: false, error: `${day} 还没有候选` };
    const existing = existingSnapshot(key, now);
    const applied = { diary: 0, portrait: 0, relations: 0, heart: 0, schedule: 0 };
    const skipped = [];
    const errors = [];
    const writtenDiary = [];
    const writtenPortrait = [...existing.portrait];

    for (const item of cand.diary || []) {
      if (existing.diary.some((d) => similarity(d.text, item.text) >= 0.82) || writtenDiary.some((t) => similarity(t, item.text) >= 0.82)) {
        skipped.push(`日记重复：${shortLine(item.text, 20)}`);
        continue;
      }
      try {
        diary.write(key, { text: item.text, title: item.title, mood: item.mood, tags: item.tags, source: 'consolidated', day }, now);
        writtenDiary.push(item.text);
        applied.diary += 1;
      } catch (error) {
        errors.push(`日记写入失败：${error?.message ?? error}`);
      }
    }

    for (const item of cand.portrait || []) {
      // 更正历史优先：事实已被改写/删除的旧值，晚到也不能再写回（2026-10-26 T0012）。
      const staleFact = existing.superseded.portrait.find(
        (old) => old.kind === 'fact' && old.subject === item.subject && similarity(old.text, item.fact) >= 0.6,
      );
      if (staleFact) {
        skipped.push(`旧印象已更正：${shortLine(item.fact, 20)}`);
        continue;
      }
      const match = writtenPortrait.find((p) => p.subject === item.subject && similarity(p.fact, item.fact) >= 0.8);
      if (match) {
        try {
          portrait.op(key, { action: 'review', id: match.id, holds: true }, now);
          applied.portrait += 1;
        } catch (error) {
          errors.push(`画像验证失败：${error?.message ?? error}`);
        }
        continue;
      }
      try {
        portrait.op(key, { action: 'add', fact: item.fact, subject: item.subject, source: 'consolidated', strength: 55 }, now);
        writtenPortrait.push({ subject: item.subject, fact: item.fact });
        applied.portrait += 1;
      } catch (error) {
        errors.push(`画像写入失败：${error?.message ?? error}`);
      }
    }

    // 称呼与边界：与已有记录合并（不覆盖旧昵称/雷区），完全没变化就跳过。
    const uniqList = (list, max) => [...new Set((Array.isArray(list) ? list : []).filter(Boolean))].slice(0, max);
    for (const item of cand.relations || []) {
      const prev = existing.relations.find((r) => r.subject === item.subject) || {};
      // 旧称呼已被更正：候选里的旧称呼直接丢掉，保留当前新值（2026-10-26 T0012）。
      const staleAddress = item.address && existing.superseded.portrait.some(
        (old) => old.kind === 'address' && old.subject === item.subject && similarity(old.text, item.address) >= 0.8,
      );
      if (staleAddress) skipped.push(`旧称呼已更正：${shortLine(item.address, 12)}`);
      const merged = {
        subject: item.subject,
        address: staleAddress ? (prev.address || '') : (item.address || prev.address || ''),
        nicknames: uniqList([...(prev.nicknames || []), ...(item.nicknames || [])], 3),
        avoid: uniqList([...(prev.avoid || []), ...(item.avoid || [])], 5),
        okay: uniqList([...(prev.okay || []), ...(item.okay || [])], 5),
      };
      const same = prev.subject === merged.subject
        && (prev.address || '') === merged.address
        && JSON.stringify(prev.nicknames || []) === JSON.stringify(merged.nicknames)
        && JSON.stringify(prev.avoid || []) === JSON.stringify(merged.avoid)
        && JSON.stringify(prev.okay || []) === JSON.stringify(merged.okay);
      if (same) {
        skipped.push(`称呼重复：${shortLine(item.subject, 12)}`);
        continue;
      }
      try {
        portrait.op(key, { action: 'relation_set', ...merged, source: 'consolidated' }, now);
        applied.relations += 1;
      } catch (error) {
        errors.push(`称呼写入失败：${error?.message ?? error}`);
      }
    }

    const cognition = String(cand.heart?.cognition || '').trim();    if (cognition && similarity(cognition, existing.heart.cognition) < 0.9) {
      try {
        heart.op(key, { action: 'set_cognition', text: cognition }, now);
        applied.heart += 1;
      } catch (error) {
        errors.push(`心绪写入失败：${error?.message ?? error}`);
      }
    }
    for (const note of cand.heart?.notes || []) {
      if (existing.heart.notes.some((t) => similarity(t, note.text) >= 0.9)) {
        skipped.push(`手札重复：${shortLine(note.text, 16)}`);
        continue;
      }
      try {
        heart.op(key, { action: 'note', text: note.text, tag: note.tag, intensity: note.intensity }, now);
        applied.heart += 1;
      } catch (error) {
        errors.push(`手札写入失败：${error?.message ?? error}`);
      }
    }

    for (const item of cand.schedule || []) {
      // 被取消/改期的旧时点：晚到的旧候选不能复活取消项，也不能把时点改回去或复制一份旧时点。
      const staleSchedule = existing.superseded.schedule.find((old) => similarity(old.what, item.what) >= 0.8 && (
        old.kind === 'cancel'
        || (old.kind === 'reschedule' && localDayOf(item.at) <= localDayOf(old.at))
      ));
      if (staleSchedule) {
        skipped.push(`日程已更正：${shortLine(item.what, 16)}`);
        continue;
      }
      const dayOfAt = localDayOf(item.at);
      if (existing.schedule.some((s) => localDayOf(s.at) === dayOfAt && similarity(s.what, item.what) >= 0.8)) {
        skipped.push(`日程重复：${shortLine(item.what, 16)}`);
        continue;
      }
      try {
        schedule.op(key, { action: 'add', at: item.at, what: item.what }, now);
        applied.schedule += 1;
      } catch (error) {
        errors.push(`日程写入失败：${error?.message ?? error}`);
      }
    }

    const status = errors.length ? 'partial' : 'done';
    writeRecord(key, day, {
      status,
      appliedAt: now.toISOString(),
      applied,
      skipped,
      errors,
    });
    try {
      store.trace({
        ts: now.toISOString(),
        day: dayKey(now),
        type: 'consolidate',
        key,
        targetDay: day,
        status,
        applied,
        skipped: skipped.length,
        errors: errors.length,
      });
    } catch {}
    return { ok: true, status, applied, skipped, errors };
  }

  function gate(key, now = new Date()) {
    const day = targetDay(now);
    const rec = record(key, day);
    if (!rec) return { state: 'pending', day };
    if (rec.status === 'running') {
      const ageMs = now.getTime() - parseMs(rec.startedAt);
      if (ageMs > STALE_MS) return { state: 'stale', day, ageMs };
      return { state: 'running', day, ageMs };
    }
    return { state: 'settled', day, status: rec.status };
  }

  function status(key) {
    const state = readState(store, key);
    const days = Object.keys(state.days).sort().slice(-KEEP_DAYS).map((day) => {
      const rec = state.days[day];
      return {
        day,
        status: rec.status,
        startedAt: rec.startedAt || '',
        finishedAt: rec.finishedAt || '',
        error: rec.error || '',
        skipReason: rec.skipReason || '',
        counts: rec.counts || null,
        applied: rec.applied || null,
        appliedAt: rec.appliedAt || '',
        rejected: Array.isArray(rec.rejected) ? rec.rejected.length : 0,
      };
    });
    return { enabled, autoApply, staleMs: STALE_MS, days };
  }

  function preview(key, day) {
    const target = String(day || '').trim() || targetDay(new Date());
    const rec = record(key, target);
    if (!rec) return null;
    return {
      day: target,
      status: rec.status,
      startedAt: rec.startedAt || '',
      finishedAt: rec.finishedAt || '',
      error: rec.error || '',
      counts: rec.counts || null,
      material: rec.material || null,
      candidates: rec.candidates || null,
      rejected: rec.rejected || [],
      applied: rec.applied || null,
      appliedAt: rec.appliedAt || '',
      discarded: rec.discarded === true,
      skipReason: rec.skipReason || '',
      promptChars: rec.promptChars || 0,
    };
  }

  return {
    enabled,
    autoApply,
    staleMs: STALE_MS,
    targetDay,
    gate,
    begin,
    collect,
    existingSnapshot,
    buildPrompt,
    parse,
    validate,
    savePreview,
    apply,
    markFailed,
    markSkipped,
    discard,
    status,
    preview,
  };
}
