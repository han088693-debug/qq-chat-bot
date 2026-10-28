// “自己的表情品味”画像 + 收藏候选提示。
//
// 来源：qqagent 的 meme-taste skill。它不做硬编码的“好图/坏图”判断，
// 而是把管理员/模型收藏时写的一句理由慢慢积累成 likes/dislikes，
// 再把这些偏好注入提示词，让选图越来越像“这个人”。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_LIKES = ['软乎乎', '圆滚滚', '呆脸', '笨拙真诚', '丑萌', '小动物', '吃的', '动画', '一图说清'];
const DEFAULT_DISLIKES = ['恐怖血腥', '擦边', '骂人', '卖惨', '糊', '要配字'];

const POSITIVE_WORDS = [
  ['软', '软乎乎'], ['圆', '圆滚滚'], ['呆', '呆脸'], ['傻', '呆脸'], ['憨', '笨拙真诚'],
  ['可爱', '可爱'], ['丑萌', '丑萌'], ['怪', '怪'], ['沙雕', '沙雕'], ['真诚', '笨拙真诚'],
  ['好笑', '好笑'], ['开心', '开心'], ['委屈', '委屈'], ['猫', '猫'], ['狗', '狗'], ['兔', '兔'],
  ['吃', '吃的'], ['饭', '吃的'], ['动图', '动画'], ['动画', '动画'], ['简单', '一图说清'],
  ['清楚', '一图说清'], ['颜色', '颜色'], ['配色', '配色'], ['眼神', '眼神'], ['表情', '表情']
];
const NEGATIVE_WORDS = [
  ['恐怖', '恐怖血腥'], ['血腥', '恐怖血腥'], ['吓人', '恐怖血腥'], ['擦边', '擦边'], ['色情', '擦边'],
  ['骂', '骂人'], ['脏话', '骂人'], ['卖惨', '卖惨'], ['糊', '糊'], ['看不清', '糊'],
  ['配字', '要配字'], ['文字太多', '要配字'], ['太丑', '太丑'], ['恶心', '恶心'], ['不适', '不适']
];

function sanitizeLine(value, max = 160) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function emptyState() {
  return {
    version: 2,
    likes: [...DEFAULT_LIKES],
    dislikes: [...DEFAULT_DISLIKES],
    notes: [],
    stats: { liked: 0, disliked: 0, collected: 0 },
    reminded: {},
    // 偏好来源（R6）：每个标签由哪几句备注学来。旧文件没有这一栏，
    // 那些标签无法反推来源，加载时统一标成「历史值」保留，不静默丢弃。
    sources: { like: {}, dislike: {} },
    legacyTags: []
  };
}

function normalizeSources(raw) {
  const out = { like: {}, dislike: {} };
  for (const kind of ['like', 'dislike']) {
    const bucket = raw?.[kind];
    if (!bucket || typeof bucket !== 'object') continue;
    for (const [tag, texts] of Object.entries(bucket)) {
      const clean = sanitizeLine(tag, 24);
      if (!clean) continue;
      out[kind][clean] = (Array.isArray(texts) ? texts : [texts])
        .map((text) => sanitizeLine(text, 160)).filter(Boolean).slice(-3);
    }
  }
  return out;
}

function loadState(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyState();
    const likes = Array.isArray(parsed.likes) ? parsed.likes.map((x) => sanitizeLine(x, 24)).filter(Boolean) : [...DEFAULT_LIKES];
    const dislikes = Array.isArray(parsed.dislikes) ? parsed.dislikes.map((x) => sanitizeLine(x, 24)).filter(Boolean) : [...DEFAULT_DISLIKES];
    // 旧版文件没有 sources：已有标签没有来源可查，标成历史值（legacyTags 里存 `like:标签`）。
    // 能从备注重新推导出来的不算历史值——它们仍然有据可查。
    let legacyTags = Array.isArray(parsed.legacyTags) ? parsed.legacyTags.map((x) => sanitizeLine(x, 32)).filter(Boolean) : [];
    const sources = normalizeSources(parsed.sources);
    const notes = Array.isArray(parsed.notes) ? parsed.notes.slice(-40) : [];
    if (!parsed.sources) {
      for (const tag of likes) if (!DEFAULT_LIKES.includes(tag) && !legacyTags.includes(`like:${tag}`)) legacyTags.push(`like:${tag}`);
      for (const tag of dislikes) if (!DEFAULT_DISLIKES.includes(tag) && !legacyTags.includes(`dislike:${tag}`)) legacyTags.push(`dislike:${tag}`);
      const rederived = { like: new Set(), dislike: new Set() };
      for (const note of notes) {
        const learned = learnFromText(note?.text, note?.sentiment);
        learned.likes.forEach((tag) => rederived.like.add(tag));
        learned.dislikes.forEach((tag) => rederived.dislike.add(tag));
      }
      legacyTags = legacyTags.filter((mark) => {
        const [kind, tag] = String(mark).split(':');
        return !(rederived[kind] && rederived[kind].has(tag));
      });
    }
    return {
      version: 2,
      likes,
      dislikes,
      notes,
      stats: { liked: 0, disliked: 0, collected: 0, ...(parsed.stats || {}) },
      reminded: parsed.reminded && typeof parsed.reminded === 'object' ? parsed.reminded : {},
      sources,
      legacyTags
    };
  } catch (err) {
    if (err?.code === 'ENOENT') return emptyState();
    throw err;
  }
}

function uniq(list, max = 24) {
  return [...new Set((list || []).map((x) => sanitizeLine(x, 24)).filter(Boolean))].slice(-max);
}

// R6：原来整句扫一遍——出现「不喜欢」就把它提到的所有词都算成不喜欢
// （"喜欢猫，不喜欢狗" 会让猫和狗一起进不喜欢）。改为按分句判倾向：
// 否定只影响自己那一句；显式 like/dislike 在没有分句否定时兜底。
const NEGATION_RE = /(?:不要|不喜欢|不爱|讨厌|别发|别用|别给我|别这种|反感|雷|不想要|受不了|看不惯|拒绝|恶心|太丑)/;

function splitClauses(text) {
  return String(text ?? '')
    .split(/[，,。.；;！!？?、\n]+/)
    .map((part) => sanitizeLine(part, 160))
    .filter(Boolean);
}

function collectHits(clause, table) {
  const tags = [];
  const spans = [];
  for (const [word, tag] of table) {
    let at = clause.indexOf(word);
    while (at >= 0) {
      tags.push(tag);
      spans.push([at, at + word.length]);
      at = clause.indexOf(word, at + 1);
    }
  }
  return { tags, spans };
}

/**
 * 把一句备注解析成 likes/dislikes（纯函数，不碰 state）。
 * 注意「糊」这类负面词会命中「软乎乎」：负面词落在正面词区间里时跳过，避免自相矛盾。
 */
function learnFromText(note, sentiment = 'like') {
  const text = sanitizeLine(note, 160);
  const explicitDislike = sentiment === 'dislike';
  const picked = { like: [], dislike: [] };
  for (const clause of splitClauses(text)) {
    const negated = NEGATION_RE.test(clause);
    const positiveKind = negated || explicitDislike ? 'dislike' : 'like';
    const positive = collectHits(clause, POSITIVE_WORDS);
    for (const tag of positive.tags) picked[positiveKind].push(tag);
    const negative = collectHits(clause, NEGATIVE_WORDS);
    for (let index = 0; index < negative.tags.length; index += 1) {
      const [start, end] = negative.spans[index];
      const insidePositive = positive.spans.some(([s, e]) => start >= s && end <= e);
      if (!insidePositive) picked.dislike.push(negative.tags[index]);
    }
  }
  return { text, likes: uniq(picked.like), dislikes: uniq(picked.dislike) };
}

export function createStickerTasteStore(file, { maxNotes = 40 } = {}) {
  let state;
  let loadError = null;
  try {
    state = loadState(file);
  } catch (err) {
    loadError = err;
    state = emptyState();
  }
  let writable = !loadError;
  let dirty = false;

  function save() {
    if (!writable || !dirty) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      dirty = false;
      return true;
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  // 把一次解析结果并进画像：记来源，并清掉反面列表里的同名标签（用户能纠正自己）。
  function applyLearned(learned) {
    const remember = (kind, tag) => {
      const texts = state.sources[kind][tag] || [];
      if (!texts.includes(learned.text)) texts.push(learned.text);
      state.sources[kind][tag] = texts.slice(-3);
      state.legacyTags = state.legacyTags.filter((mark) => mark !== `${kind}:${tag}`);
    };
    for (const tag of learned.likes) {
      state.likes = uniq([...state.likes.filter((x) => x !== tag), tag]);
      state.dislikes = state.dislikes.filter((x) => x !== tag);
      remember('like', tag);
    }
    for (const tag of learned.dislikes) {
      state.dislikes = uniq([...state.dislikes.filter((x) => x !== tag), tag]);
      state.likes = state.likes.filter((x) => x !== tag);
      remember('dislike', tag);
    }
    if (learned.likes.length || learned.dislikes.length) dirty = true;
    return { likes: learned.likes, dislikes: learned.dislikes };
  }

  // 撤回一条备注后重算派生标签：默认项和历史值保留；来源只剩被撤回那条的派生标签删掉，
  // 其余从仍然在案的备注重新推导（R6：忘掉一条不能留下它的影子）。
  function recompute(forgotText = '') {
    const keep = { like: [...DEFAULT_LIKES], dislike: [...DEFAULT_DISLIKES] };
    for (const mark of state.legacyTags) {
      const [kind, tag] = String(mark).split(':');
      if ((kind === 'like' || kind === 'dislike') && tag) keep[kind].push(tag);
    }
    for (const kind of ['like', 'dislike']) {
      for (const [tag, texts] of Object.entries(state.sources[kind])) {
        const rest = (texts || []).filter((text) => !String(text).includes(forgotText));
        if (rest.length) keep[kind].push(tag); else delete state.sources[kind][tag];
      }
    }
    state.likes = uniq(keep.like);
    state.dislikes = uniq(keep.dislike);
    for (const note of state.notes) applyLearned(learnFromText(note.text, note.sentiment));
    dirty = true;
  }

  function learnFromNote(note, sentiment = 'like') {
    const parsed = learnFromText(note, sentiment);
    if (!parsed.text) return { likes: [], dislikes: [] };
    return applyLearned(parsed);
  }

  function addNote(note, sentiment = 'like') {
    const text = sanitizeLine(note, 160);
    if (!text) return false;
    state.notes.push({ text, sentiment, at: Date.now() });
    state.notes = state.notes.slice(-maxNotes);
    if (sentiment === 'like') state.stats.liked += 1;
    if (sentiment === 'dislike') state.stats.disliked += 1;
    return learnFromNote(text, sentiment);
  }

  function recordCollected(note = '') {
    state.stats.collected += 1;
    if (note) addNote(note, 'like');
    dirty = true;
  }

  function recordTaste(action, note = '') {
    const act = String(action || '').trim();
    if (act === 'like') return addNote(note || '喜欢', 'like');
    if (act === 'dislike') return addNote(note || '不喜欢', 'dislike');
    if (act === 'forget') {
      const text = sanitizeLine(note, 160);
      if (!text) return false;
      const before = state.notes.length;
      state.notes = state.notes.filter((n) => !String(n.text).includes(text));
      const removed = state.notes.length !== before;
      if (removed) recompute(text);
      return removed;
    }
    return false;
  }

  function promptSection() {
    if (!state.likes.length && !state.dislikes.length) return '';
    const lines = ['【我的表情品味】'];
    if (state.likes.length) lines.push(`喜欢：${state.likes.slice(-10).join('、')}。`);
    if (state.dislikes.length) lines.push(`不喜欢：${state.dislikes.slice(-10).join('、')}。`);
    lines.push('选图时优先合口味；没有合适的就不发，不要拿随机图凑数。');
    return lines.join('\n');
  }

  function profile() {
    return {
      likes: [...state.likes],
      dislikes: [...state.dislikes],
      notes: state.notes.slice(-10),
      stats: { ...state.stats },
      // 偏好来源：标签 → 学来它的备注（最近 3 条），以及没有来源可查的历史值。
      sources: { like: { ...state.sources.like }, dislike: { ...state.sources.dislike } },
      legacyTags: [...state.legacyTags]
    };
  }

  function markReminded(ids, now = Date.now()) {
    if (!ids?.length) return;
    for (const id of ids) state.reminded[String(id)] = now;
    // 只保留 24h 内，避免文件无限长
    for (const [id, at] of Object.entries(state.reminded)) {
      if (now - Number(at) > 24 * 60 * 60 * 1000) delete state.reminded[id];
    }
    dirty = true;
  }

  function collectCandidates(recentMessages, { max = 3, now = Date.now() } = {}) {
    const out = [];
    for (const msg of recentMessages || []) {
      if (!msg || msg.isSelf) continue;
      const media = Array.isArray(msg.media) ? msg.media : [];
      const image = media.find((m) => m && (m.kind === 'image' || m.kind === 'sticker' || m.kind === 'face'));
      if (!image) continue;
      const id = String(msg.messageId ?? msg.seq ?? '');
      if (!id || state.reminded[id]) continue;
      const age = now - (Number(msg.time) || now);
      if (age > 6 * 60 * 60 * 1000) continue;
      out.push({
        id,
        sender: sanitizeLine(msg.sender?.card || msg.sender?.nickname || msg.sender?.name || '群友', 20),
        kind: image.kind,
        preview: image.kind === 'face' ? '[小黄脸]' : '[图片]'
      });
      if (out.length >= max) break;
    }
    return out;
  }

  function collectHint(candidates, { hourCount = 0, dayCount = 0, hourLimit = 3, dayLimit = 10 } = {}) {
    if (!candidates?.length) return '';
    const lines = ['【表情品味·收藏机会】刚看到几张别人的图：'];
    candidates.forEach((c, i) => {
      lines.push(`- 候选${i + 1}: messageId=${c.id} 来自 ${c.sender} 类型=${c.kind === 'face' ? '小黄脸' : '图片'}`);
    });
    lines.push('想收就调 qq_collect_sticker(messageId=候选的 messageId, note="为什么想收/哪里好")；note 会进我的品味画像。');
    lines.push(`今天已收 ${dayCount}/${dayLimit}，本小时 ${hourCount}/${hourLimit}；不想收就不用管，别为了配额硬收。`);
    return lines.join('\n');
  }

  return {
    learnFromNote,
    addNote,
    recordCollected,
    recordTaste,
    promptSection,
    profile,
    markReminded,
    collectCandidates,
    collectHint,
    save,
    get writable() { return writable; },
    get loadError() { return loadError; },
    get state() { return state; }
  };
}

export { DEFAULT_LIKES, DEFAULT_DISLIKES };
