// 器官系统 · 统一检索（retrieval）
//
// 把日记 / 日程 / 画像 / 心绪一起搜，按「字面相似度 + 来源权重 + 当前心情滤镜」排序。
// 目的：模型想回忆时**只调一次**工具，而不是先翻日记、再翻日程、再翻画像。
// 心情滤镜只影响排序（同一条内容在「被他冷落」的日子更容易被想起），不改内容。
import { clampText } from './store.mjs';

const KIND_WEIGHT = { schedule: 1.15, diary: 1, portrait: 0.95, heart: 0.9 };

function moodWord(moodLine) {
  const m = /【心情】([^（\n]+)/.exec(String(moodLine || ''));
  return m ? m[1].trim() : '';
}

export function createRetrievalOrgan({ diary, schedule, portrait, heart, log = () => {} }) {
  function search(key, args = {}, now = new Date()) {
    const query = clampText(args.query, 200);
    if (!query) throw new Error('要搜什么？（query）');
    const kinds = Array.isArray(args.kinds) && args.kinds.length ? new Set(args.kinds) : null;
    const limit = Math.max(1, Math.min(15, Number(args.limit) || 8));
    const nowMs = now.getTime();
    const hits = [];
    if (!kinds || kinds.has('diary')) hits.push(...diary.search(key, query, nowMs, limit));
    if (!kinds || kinds.has('schedule')) hits.push(...schedule.search(key, query, nowMs, limit));
    if (!kinds || kinds.has('portrait')) hits.push(...portrait.search(key, query, nowMs, limit));
    if (!kinds || kinds.has('heart')) hits.push(...heart.search(key, query, nowMs, limit));
    let mood = '';
    try { mood = moodWord(heart.status(key, now).mood); } catch { mood = ''; }
    const ranked = hits
      .map((hit) => {
        let score = hit.score * (KIND_WEIGHT[hit.kind] || 1);
        if (mood && String(hit.text || '').includes(mood)) score += 0.15;
        return { ...hit, score: Number(score.toFixed(3)) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    const labels = { diary: '日记', schedule: '日程', portrait: '画像', heart: '心绪' };
    const lines = ranked.map((hit) => `[${labels[hit.kind] || hit.kind}:${hit.id}] ${hit.when || ''} ${clampText(hit.text, 160)}`);
    return { query, count: lines.length, mood: mood || '', lines, items: ranked, hint: lines.length ? '' : '没搜到。换几个关键词，或去掉 kinds 限制再试。' };
  }

  return { id: 'retrieval', search };
}
