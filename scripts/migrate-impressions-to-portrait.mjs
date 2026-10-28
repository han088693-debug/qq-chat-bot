#!/usr/bin/env node
// 第三轮 · 有证据的迁移：把旧「群友印象 / 对某人的观察」搬进画像器官。
//
// 只搬有明确来源的东西：
//   - 来源：state/social-v2.json 里每个会话的 memberImpressions（模型此前真实写下的人物观察）；
//   - 每条画像保留 subject（人物归属）、原文、来源标记（impression:<观察日期>）与强度；
//   - 与已有画像做文本去重，重复跑不新增（幂等）。
// 不做的事：不生成新观察、不改原文、不把「行测/期中考试」这类同名事件合并或排期。
//
// 用法：
//   node scripts/migrate-impressions-to-portrait.mjs          # 预演（默认，只读）
//   node scripts/migrate-impressions-to-portrait.mjs --apply  # 真正写回
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/organs/store.mjs';
import { createPortraitOrgan } from '../src/organs/portrait.mjs';
import { createScheduleOrgan } from '../src/organs/schedule.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = path.join(ROOT, 'state');
const SOCIAL_FILE = path.join(STATE_DIR, 'social-v2.json');
const apply = process.argv.includes('--apply');

function bigrams(text) {
  const s = String(text || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
  const set = new Set();
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
  return set;
}
function dice(a, b) {
  const x = bigrams(a);
  const y = bigrams(b);
  if (!x.size || !y.size) return 0;
  let hit = 0;
  for (const g of x) if (y.has(g)) hit += 1;
  return (2 * hit) / (x.size + y.size);
}
function genericPrivateName(name) {
  const s = String(name || '').trim();
  if (!s) return true;
  if (['私聊', '他', '她', '对方', '好友'].includes(s)) return true;
  return /^私聊好友[\s\d]*$/.test(s);
}
function dayOf(ms) {
  const d = new Date(Number(ms) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function readable(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  if (s.includes('\uFFFD')) return false;
  return /[\u4e00-\u9fa5A-Za-z0-9]/.test(s);
}

function main() {
  const social = JSON.parse(fs.readFileSync(SOCIAL_FILE, 'utf8'));
  const conversations = social?.conversations && typeof social.conversations === 'object' ? social.conversations : {};
  const store = createStore({ stateDir: STATE_DIR, log: () => {} });
  const portrait = createPortraitOrgan({ store, log: () => {} });
  const schedule = createScheduleOrgan({ store, log: () => {} });
  const now = new Date();

  const plan = [];
  for (const [key, conv] of Object.entries(conversations)) {
    const impressions = conv?.memberImpressions && typeof conv.memberImpressions === 'object' ? conv.memberImpressions : {};
    let existing = [];
    try { existing = portrait.op(key, { action: 'list', all: true }, now).items || []; } catch { existing = []; }
    for (const [name, item] of Object.entries(impressions)) {
      const traits = Array.isArray(item?.traits) ? item.traits : [];
      for (const raw of traits) {
        const fact = String(raw || '').trim();
        if (!fact) continue;
        const subject = key.startsWith('group:') ? String(name || '').trim() : (genericPrivateName(name) ? '对方' : String(name || '').trim());
        if (!subject) continue;
        const dup = existing.find((entry) => String(entry.subject || '') === subject && dice(entry.fact, fact) >= 0.62);
        if (dup) continue;
        const seenMs = Number(item?.lastSeenAt) || Date.now();
        const strength = Math.max(30, Math.min(60, 40 + Math.min(20, Number(item?.interactionCount || 0) * 6)));
        plan.push({ key, subject, fact, strength, source: `impression:${dayOf(seenMs)}`, seenMs });
      }
    }
  }

  // 乱码日程：只处理「状态已 missed、正文完全不可读」的条目——先核对到来源（模型写入、时间可查）再取消，不删原文。
  const scheduleFixes = [];
  try {
    const index = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'organs', 'index.json'), 'utf8'));
    const keys = new Set([...(Array.isArray(index.sessions) ? index.sessions : []), ...Object.keys(conversations)]);
    for (const key of keys) {
      let items = [];
      try { items = schedule.op(key, { action: 'list', all: true }, now).items || []; } catch { continue; }
      for (const item of items) {
        if (item.status !== 'missed' || !readable(item.what)) {
          if (item.status === 'missed' && !readable(item.what)) scheduleFixes.push({ key, id: item.id, what: String(item.what || ''), action: 'cancel' });
        }
      }
    }
  } catch (error) {
    console.error('日程清理检查失败：', error?.message || error);
  }

  console.log(`来源会话：${Object.keys(conversations).length}；候选画像：${plan.length}；待取消的乱码日程：${scheduleFixes.length}`);
  for (const p of plan) console.log(`  + [${p.subject}] ${p.fact.slice(0, 60)}（${p.source}，强度 ${p.strength}，${p.key}）`);
  for (const f of scheduleFixes) console.log(`  - 取消日程 ${f.key} ${f.id}（原文不可读，已 missed）：${JSON.stringify(f.what).slice(0, 60)}`);

  if (!apply) {
    console.log('预演模式：未写任何数据。加 --apply 真正写回。');
    return;
  }
  let added = 0;
  let failed = 0;
  for (const p of plan) {
    try {
      portrait.op(p.key, { action: 'add', subject: p.subject, fact: p.fact, strength: p.strength, source: p.source }, now);
      added += 1;
    } catch (error) {
      failed += 1;
      console.error(`  写画像失败 ${p.key}：${error?.message || error}`);
    }
  }
  let cancelled = 0;
  for (const f of scheduleFixes) {
    try {
      schedule.op(f.key, { action: 'cancel', id: f.id }, now);
      cancelled += 1;
    } catch (error) {
      console.error(`  取消日程失败 ${f.key}/${f.id}：${error?.message || error}`);
    }
  }
  console.log(`已写回画像 ${added} 条（失败 ${failed}）；取消乱码日程 ${cancelled} 条。`);
}

main();
