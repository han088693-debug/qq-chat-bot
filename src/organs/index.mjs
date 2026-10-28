// 器官系统 · 总装
//
// 一个会话 = 一套器官。这里只做三件事：
//   1) 把各器官的提示词片段按预算拼成一段（buildInjection）；
//   2) 把模型调的工具分发到对应器官（handleTool）；
//   3) 每天 4-8 点跑一次结算（tick），并写 trace（traceTurn）。
//
// 设计约束：
//   - 任何器官抛错都不能影响聊天：全部 try/catch，失败返回空串/错误文本。
//   - 关掉只需要 config.organs.enabled=false（或 环境变量 ORGANS_OFF=1），不用改代码。
//   - 影子模式 config.organs.shadow=true：工具照常可用，但不往提示词里注入。
import { createStore, dayKey, localDayOf, shortLine } from './store.mjs';
import { createDiaryOrgan } from './diary.mjs';
import { createScheduleOrgan } from './schedule.mjs';
import { createPortraitOrgan } from './portrait.mjs';
import { createHeartOrgan } from './heart.mjs';
import { createRetrievalOrgan } from './retrieval.mjs';
import { createConsolidator } from './consolidate.mjs';
import { normalizeOrganConfig } from './config.mjs';

export function createOrganSystem({ stateDir, cfg = {}, log = () => {} }) {
  // 配置值 → 运行值（类型纠正、范围夹取都记进 issues，启动日志与控制台各取一份）。
  const normalized = normalizeOrganConfig(cfg?.organs);
  const envOff = String(process.env.ORGANS_OFF || '') === '1';
  const enabled = !envOff && normalized.enabled;
  const shadow = normalized.shadow;
  const budget = { ...normalized.budget };
  // owner 专属预算（2026-10-27）：只有配了 organs.injectOwner 且 key 是 owner 私聊时才用。
  const budgetOwner = normalized.budgetOwner ? { ...normalized.budgetOwner } : null;
  const ownerKey = cfg?.ownerQQ ? `private:${cfg.ownerQQ}` : '';
  for (const issue of normalized.issues) log(`[organs] 配置提示：${issue}`);
  if (envOff) log('[organs] 环境变量 ORGANS_OFF=1：器官系统已强制关闭（配置里的 enabled 被忽略）');
  const store = createStore({ stateDir, log });
  const diary = createDiaryOrgan({ store, stateDir, log });
  const schedule = createScheduleOrgan({ store, log });
  const portrait = createPortraitOrgan({ store, log });
  const heart = createHeartOrgan({ store, log });
  const retrieval = createRetrievalOrgan({ diary, schedule, portrait, heart, log });
  const organs = { diary, schedule, portrait, heart, retrieval };
  // 夜间沉淀（2026-10-25 第二轮）：桥接侧注入「材料从哪来、LLM 怎么调」，
  // 器官侧只负责有界收集、校验、去重、写回。没有 hooks 时保持旧行为（只结算）。
  const consolidator = createConsolidator({ store, organs, config: normalized.consolidate || {}, log });
  let consolidationHooks = null;
  const sessionKeys = new Set();
  let lastTickNoticeDay = '';
  if (enabled) log(`[organs] 已启用${shadow ? '（影子模式：只记录不注入）' : ''}，提示词预算 ${budget.total} 字`);

  function buildInjection(key, ctx = {}) {
    if (!enabled || !key) return '';
    // preview=true：控制台的「提示词长什么样」预演。只读，不登记会话、不写 trace、
    // 不触发旧日记迁移与过期落盘（这些都会改变 state，之后每看一次就多一份历史）。
    const previewOnly = ctx.preview === true;
    const limits = budgetOwner && String(key) === ownerKey ? budgetOwner : budget;
    // 呈现风格（列点/去括号批注）也只对 owner 私聊生效，其余会话保持原格式。
    const style = { ownerStyle: !!(ownerKey && String(key) === ownerKey) };
    const compute = () => {
      let remaining = limits.total;
      const parts = [];
      const push = (text) => {
        const trimmed = String(text || '').trim();
        if (!trimmed || remaining <= 0) return;
        const cut = trimmed.length > remaining ? `${trimmed.slice(0, Math.max(0, remaining - 1))}…` : trimmed;
        parts.push(cut);
        remaining -= cut.length + 1;
      };
      const now = ctx.now instanceof Date ? ctx.now : new Date();
      push(heart.injection(key, limits.heart, now, style));
      push(portrait.injection(key, limits.portrait, style));
      push(diary.injection(key, limits.diary, now, style));
      push(schedule.injection(key, limits.schedule, now));
      return parts.join('\n');
    };
    try {
      if (!previewOnly) {
        sessionKeys.add(key);
        store.touch(key);
      }
      const text = previewOnly ? store.withPreview(compute) : compute();
      // 影子模式：照常算注入、照常留痕（供验收对照），但不塞进提示词。
      if (shadow) {
        if (text && ctx.trace !== false && !previewOnly) {
          try {
            store.trace({ ts: new Date().toISOString(), type: 'inject', shadow: true, key, reason: String(ctx.reason || ''), chars: text.length, preview: text.slice(0, 80) });
          } catch {}
        }
        return '';
      }
      if (text && ctx.trace !== false && !previewOnly) {
        try { store.trace({ ts: new Date().toISOString(), type: 'inject', key, reason: String(ctx.reason || ''), chars: text.length }); } catch {}
      }
      return text;
    } catch (error) {
      log(`[organs] 注入失败（${key}）：${error?.message ?? error}`);
      return '';
    }
  }

  /**
   * 结算预演（只读）：算出「下一次凌晨结算会发生什么」，不改任何状态。
   * 用途：睡前/白天核对今晚会不会误删日记、哪几件日程会转 missed、画像会掉到多少。
   */
  function previewSettle(key, at = nextSettleTime()) {
    // 关闭时不假装还能预演：返回明确语义，避免控制台把「关着」显示成「今晚什么都不改」。
    if (!enabled) return { enabled: false, disabled: true, reason: '器官系统已关闭（config.organs.enabled=false 或 ORGANS_OFF=1）' };
    if (!key) return { enabled: false, disabled: false, reason: '缺少 key' };
    // 预演全程只读：读不到的会话不建目录，也不会因为「第一次读取」而把旧日记迁移落盘。
    return store.withPreview(() => {
      const now = at instanceof Date ? at : new Date(at);
      const nowMs = now.getTime();
      const day = dayKey(now);
      const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
      const iso = (value) => { const ms = Date.parse(String(value ?? '')); return Number.isFinite(ms) ? ms : 0; };
      const out = { enabled: true, at: now.toISOString(), day, organs: {} };

      const diaryState = store.read(key, 'diary2', null) || { entries: [], meta: {} };
      const diaryEntries = Array.isArray(diaryState.entries) ? diaryState.entries : [];
      const maybeExpire = diaryEntries.filter((entry) => entry && !entry.recycle && !entry.expiredAt && entry.tier !== 'parked' && iso(entry.expiresAt) <= nowMs);
      out.organs.diary = {
        alreadySettled: diaryState.meta?.lastSettleDay === day,
        active: diaryEntries.filter((entry) => entry && !entry.recycle && !entry.expiredAt && (entry.tier === 'parked' || iso(entry.expiresAt) > nowMs)).length,
        willExpire: maybeExpire.map((entry) => ({ id: entry.id, tier: entry.tier, title: String(entry.title || '').slice(0, 24), text: String(entry.text || '').slice(0, 28), expiresAt: entry.expiresAt })),
        willExpireCount: maybeExpire.length,
      };

      const scheduleState = store.read(key, 'schedule', null) || { entries: [], days: {}, meta: {} };
      const scheduleEntries = Array.isArray(scheduleState.entries) ? scheduleState.entries : [];
      const willMiss = scheduleEntries.filter((entry) => entry && entry.status === 'open' && iso(entry.at) < nowMs);
      const yKey = dayKey(new Date(nowMs - 24 * 60 * 60 * 1000));
      const yEntries = scheduleEntries.filter((entry) => entry && dayKey(new Date(iso(entry.at))) === yKey);
      out.organs.schedule = {
        alreadySettled: scheduleState.meta?.lastSettleDay === day,
        willMiss: willMiss.map((entry) => ({ id: entry.id, at: entry.at, what: String(entry.what || '').slice(0, 30), source: entry.source || 'manual' })),
        willMissCount: willMiss.length,
        yesterday: yEntries.length ? { total: yEntries.length, done: yEntries.filter((entry) => entry.status === 'done').length } : null,
      };

      const portraitState = store.read(key, 'portrait', null) || { entries: [] };
      const portraitEntries = Array.isArray(portraitState.entries) ? portraitState.entries : [];
      const wouldDecay = portraitEntries.filter((entry) => entry && !entry.fadedAt && !entry.promoted)
        .map((entry) => {
          const days = Math.floor((nowMs - iso(entry.lastValidatedAt || entry.createdAt)) / (24 * 60 * 60 * 1000));
          if (days < 3) return null;
          const strength = Math.max(0, num(entry.strength) - days);
          return { id: entry.id, fact: String(entry.fact || entry.text || '').slice(0, 26), days, strengthBefore: num(entry.strength), strengthAfter: strength, willFade: strength < 10 };
        })
        .filter(Boolean);
      out.organs.portrait = {
        alreadySettled: portraitState.meta?.lastSettleDay === day,
        willDecay: wouldDecay,
        willDecayCount: wouldDecay.length,
        willFadeCount: wouldDecay.filter((item) => item.willFade).length,
      };

      const heartState = store.read(key, 'heart', null) || { notes: [], mood: {} };
      const notes = Array.isArray(heartState.notes) ? heartState.notes : [];
      const noteTtl = 3 * 24 * 60 * 60 * 1000;
      const recentNotes = notes.filter((note) => note && nowMs - iso(note.at) <= noteTtl);
      const counts = new Map();
      for (const note of recentNotes) counts.set(note.tag || '说不上来', (counts.get(note.tag || '说不上来') || 0) + 1);
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      out.organs.heart = {
        alreadySettled: heartState.meta?.lastSettleDay === day,
        notesToPrune: notes.length - recentNotes.length,
        baseWouldBe: top ? { word: top[0], count: top[1] } : null,
        dynamicCleared: Boolean(heartState.mood?.dynamic && iso(heartState.mood.dynamic.until) <= nowMs),
      };
      return out;
    });
  }

  /** 下一次凌晨结算时间：今天 4:00（已过则明天 4:00），按本地时区。 */
  function nextSettleTime(now = new Date()) {
    const at = new Date(now);
    at.setHours(4, 5, 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
    return at;
  }

  function handleTool(key, tool, args = {}) {
    // 总开关在统一入口把关（2026-10-24 R2）：关闭时明确拒绝，且**不写**会话索引、记忆与工具事件。
    // 旧实现只在留 trace 时看 enabled，工具本身照常执行 —— 关掉开关仍能写 heart.json / diary2.json。
    if (!enabled) {
      return {
        error: '器官系统已关闭（config.organs.enabled=false 或环境变量 ORGANS_OFF=1），本次工具调用没有执行，也没有写入任何记忆。',
        disabled: true,
      };
    }
    if (!key) return { error: '缺少会话 key，器官工具按会话隔离', disabled: false };
    const started = Date.now();
    let result;
    try {
      result = handleToolInner(key, tool, args);
    } catch (error) {
      result = { error: String(error?.message ?? error) };
    }
    // 工具调用留一条 trace，方便第二天回看「它今天记了/查了些什么」。
    try {
      store.trace({ ts: new Date().toISOString(), type: 'tool', key, name: String(tool || ''), action: String(args?.action || ''), ok: !result?.error, ms: Date.now() - started });
    } catch {}
    return result;
  }

  function handleToolInner(key, tool, args = {}) {
    try {
      sessionKeys.add(key);
      store.touch(key);
      const name = String(tool || '').trim();
      const a = args && typeof args === 'object' ? args : {};
      const now = new Date();
      switch (name) {
        case 'diary.write': {
          const res = diary.write(key, a, now);
          return { reply: `日记写下了（${res.day}），这本今天第 ${res.entriesToday} 条；档位「普通」，${res.expiresDay} 前还记得清楚。`, data: res };
        }
        case 'diary.read': {
          const res = diary.read(key, a, now);
          const head = res.lines.length ? res.lines.join('\n') : '（这几天没有能翻的日记）';
          return { reply: `${head}${res.hint ? `\n${res.hint}` : ''}`, data: res };
        }
        case 'diary.act': {
          const res = diary.act(key, a, now);
          return { reply: summarize('日记', res), data: res };
        }
        case 'schedule.op': {
          const res = schedule.op(key, a, now);
          if (String(a.action) === 'plan' && Array.isArray(res.items)) {
            const bumped = res.items.filter((item) => item.bumpedFrom).map((item) => `${item.bumpedFrom} 已经过了，挪到 ${item.at}`);
            const text = `今天排了 ${res.planned} 件：${res.items.map((item) => `${item.at} ${item.what}`).join('；')}`;
            return { reply: bumped.length ? `${text}\n（${bumped.join('；')}）` : text, data: res };
          }
          if (String(a.action) === 'review') return { reply: '复盘记下了。', data: res };
          return { reply: summarize('日程', res), data: res };
        }
        case 'portrait.op': {
          const res = portrait.op(key, a, now);
          if (String(a.action) === 'promote' && res.fact) {
            const saved = diary.write(key, { text: res.fact, title: '画像', tags: ['画像'] }, now);
            diary.act(key, { action: 'promote', id: saved.id }, now);
            return { reply: `这条印象升进日记了：「${res.fact}」`, data: { ...res, diaryId: saved.id } };
          }
          return { reply: summarize('画像', res), data: res };
        }
        case 'heart.op': {
          const res = heart.op(key, a, now);
          return { reply: summarize('心绪', res), data: res };
        }
        case 'memory.search': {
          const res = retrieval.search(key, a, now);
          return { reply: `${res.lines.length ? res.lines.join('\n') : res.hint}${res.mood ? `\n（当前心情：${res.mood}，排序已按它偏了一点）` : ''}`, data: res };
        }
        case 'organ.status': {
          const res = {
            key,
            diary: diary.status(key, now),
            schedule: schedule.status(key, now),
            portrait: portrait.status(key),
            heart: heart.status(key, now),
            budget,
          };
          return { reply: JSON.stringify(res, null, 2), data: res };
        }
        default:
          throw new Error(`不认识的工具：${name}`);
      }
    } catch (error) {
      return { error: error?.message ?? String(error) };
    }
  }

  // 桥接启动后注册：socialFor(key) 给该会话的只读快照；complete(prompt) 走内部会话拿 JSON。
  // 不注册 = 夜间沉淀关闭（测试和旧环境不受影响）。
  function setConsolidationHooks(hooks) {
    consolidationHooks = hooks && typeof hooks === 'object' ? hooks : null;
  }

  // 一次沉淀 = 收集材料 → 让内部模型产出候选 → 校验 → 落盘预览 → （可选）写回。
  // 失败只记状态，不影响聊天；同一会话 + 目标日只跑一次，正在跑时后续 tick 跳过。
  async function runConsolidation(key, now = new Date(), opts = {}) {
    const hooks = consolidationHooks;
    if (!hooks || !consolidator.enabled) return { skipped: 'no-hooks-or-disabled' };
    const day = String(opts.day || '').trim() || consolidator.targetDay(now);
    try {
      const started = consolidator.begin(key, { day, now, force: opts.force === true });
      if (!started.started && opts.force !== true) return { skipped: 'already-running', day };
      const social = typeof hooks.socialFor === 'function' ? hooks.socialFor(key) : null;
      const material = consolidator.collect(key, { day, now, social });
      if (!material.counts.total) {
        consolidator.markSkipped(key, { day, now, reason: '当天没有可整理的材料' });
        return { skipped: 'no-material', day };
      }
      // 2026-10-26 修：只凭旧印象/旧话题不算「今天有活动」。当天没有任何新消息时，
      // 不写心绪/画像/日记（之前空会话会硬写 cognition + 手札），只记一条 skipped。
      if (!material.counts.messages) {
        consolidator.markSkipped(key, { day, now, reason: '当天没有新消息' });
        return { skipped: 'no-messages', day };
      }
      const existing = consolidator.existingSnapshot(key, now);
      const prompt = consolidator.buildPrompt({ key, day, material, existing, displayName: social?.displayName || '' });
      const raw = await hooks.complete(prompt, { key, day });
      const parsed = consolidator.parse(raw);
      const checked = consolidator.validate(parsed, { key, now, material, displayName: social?.displayName || '' });
      consolidator.savePreview(key, { day, material, prompt, candidates: checked.candidates, rejected: checked.rejected, rawChars: String(raw ?? '').length });
      const auto = opts.autoApply !== undefined ? opts.autoApply !== false : (hooks.autoApply !== false && consolidator.autoApply);
      const applied = auto ? consolidator.apply(key, { day, now }) : null;
      const totalWritten = applied?.applied ? applied.applied.diary + applied.applied.portrait + (applied.applied.relations || 0) + applied.applied.heart + applied.applied.schedule : 0;
      log(`[organs] 夜间沉淀 ${key}（${day}）：材料 ${material.counts.total} 条，候选 日记${checked.counts.diary}/画像${checked.counts.portrait}/称呼${checked.counts.relations || 0}/手札${checked.counts.notes}/日程${checked.counts.schedule}${auto ? `，写入 ${totalWritten} 条` : '（仅预览）'}`);
      return { day, counts: material.counts, candidates: checked.counts, rejected: checked.rejected, applied };
    } catch (error) {
      consolidator.markFailed(key, { day, now, error: String(error?.message ?? error) });
      log(`[organs] 夜间沉淀失败（${key} · ${day}）：${error?.message ?? error}`);
      return { error: String(error?.message ?? error), day };
    }
  }

  // 每天 4:00-8:00 结算一次；按「会话 + 当天」幂等，错过窗口会在下次窗口补。
  function tick(now = new Date()) {
    if (!enabled) return { disabled: true };
    const hour = now.getHours();
    if (hour < 4 || hour >= 8) return { window: false, hour };
    const keys = new Set([...sessionKeys, ...store.sessions(45).map((item) => item.key)]);
    const settled = [];
    const day = dayKey(now);
    for (const key of keys) {
      // 沉淀先于结算（2026-10-25 用户定稿顺序，不能反）：候选还没生成/正在跑时，
      // 这一分钟跳过该会话的结算；超过 10 分钟仍卡在 running 视为失败（材料保留），
      // 放行结算，避免一个会话卡住整晚。没有 hooks 时行为与旧版一致。
      if (consolidationHooks && consolidator.enabled) {
        const gate = consolidator.gate(key, now);
        if (gate.state === 'pending') {
          void runConsolidation(key, now, {}).catch((error) => log(`[organs] 夜间沉淀异常（${key}）：${error?.message ?? error}`));
          try { store.trace({ ts: now.toISOString(), day, type: 'consolidate', key, status: 'queued', targetDay: gate.day }); } catch {}
          continue;
        }
        if (gate.state === 'running') continue;
        if (gate.state === 'stale') {
          consolidator.markFailed(key, { day: gate.day, now, error: `整理超时（>${Math.round(consolidator.staleMs / 60000)} 分钟）` });
          log(`[organs] 夜间沉淀超时（${key} · ${gate.day}）：本轮放行结算`);
        }
      }
      // 四个器官各自结算、各自兜错（2026-10-24 R4）：原来一个器官抛错就跳过其余三个，
      // 而且当天再也没有记录说明「跑到哪一步」，验收时只能靠猜。现在逐项隔离，
      // 失败的写进结构化记录（partial/error），其余照常结算。
      const out = {};
      const errors = [];
      const steps = [
        ['diary', () => diary.settle(key, now)],
        ['schedule', () => schedule.settle(key, now)],
        ['heart', () => heart.settle(key, now)],
        ['portrait', () => portrait.settle(key, now)],
      ];
      for (const [name, run] of steps) {
        try {
          out[name] = run();
        } catch (error) {
          errors.push(`${name}: ${error?.message ?? error}`);
          log(`[organs] 结算失败（${key} · ${name}）：${error?.message ?? error}`);
        }
      }
      try {
        // 「有变化」才记日志/trace：各 settle 首次运行当天返回非 skipped（会写 lastSettleDay），但计数可能全 0。
        const expired = Number(out.diary?.expired) || 0;
        const missed = Number(out.schedule?.missed) || 0;
        const done = Number(out.schedule?.done) || 0;
        const decayed = Number(out.portrait?.decayed) || 0;
        const notesPruned = Number(out.heart?.notesPruned) || 0;
        const meaningful = expired > 0 || missed > 0 || done > 0 || decayed > 0 || notesPruned > 0 || Boolean(out.heart?.baseChanged) || Boolean(out.heart?.dynamicCleared);
        // 每个「会话 + 业务日」留一条结构化结算记录：done 有改动 / empty 跑了但没改动 /
        // partial 部分器官失败 / error 全失败。验收器只认这条，不再靠日志文案猜。
        const status = errors.length === 0 ? (meaningful ? 'done' : 'empty') : (Object.keys(out).length ? 'partial' : 'error');
        let firstTime = false;
        try {
          const book = store.read(key, 'settle', null) || { days: {} };
          if (!book.days || typeof book.days !== 'object') book.days = {};
          const prev = book.days[day];
          // 不把当天已有的改动记录降级：4:05 真结算完，4:06 的 tick 只会看到 skipped，
          // 若照抄就会把 done 覆盖成 empty，第二天验收看到的全是「跑了但没改动」。
          if (prev && status === 'empty' && (prev.status === 'done' || prev.status === 'partial')) {
            book.days[day] = { ...prev, lastSeenAt: now.toISOString() };
          } else {
            firstTime = !prev || prev.status !== status;
            book.days[day] = {
              status,
              at: now.toISOString(),
              expired, missed, done, decayed, notesPruned,
              heartBase: String(out.heart?.base || ''),
              errors,
            };
          }
          // 只留最近 7 天：验收要的是「昨晚到底跑没跑」，不是长期账本。
          const keep = Object.keys(book.days).sort().slice(-7);
          const pruned = {};
          for (const d of keep) pruned[d] = book.days[d];
          book.days = pruned;
          store.write(key, 'settle', book);
        } catch (error) {
          log(`[organs] 结算记录写入失败（${key}）：${error?.message ?? error}`);
        }
        if (status === 'done' || status === 'partial') {
          settled.push({ key, status, ...out, errors });
          // 窗口内每分钟都会 tick，只在状态第一次变成 done/partial 时打日志和 trace，避免刷屏。
          if (!firstTime) continue;
          // 凌晨结算的现场日志：会话名 + 各项计数，方便第二天在 bridge.log 里核对。
          try {
            const parts = [`日记过期 ${expired}`, `日程错过 ${missed}/完成 ${done}`, `画像衰减 ${decayed}`];
            const baseWord = String(out.heart?.base || '');
            parts.push(baseWord ? `底色「${baseWord}」` : '底色「无」');
            if (notesPruned > 0) parts.push(`手札清理 ${notesPruned}`);
            if (errors.length) parts.push(`失败 ${errors.length} 项`);
            log(`[organs] 凌晨结算 ${key}：${parts.join('、')}`);
          } catch {}
          // 结算也留一条 trace，第二天在控制台能看见「昨晚结算干了什么」。
          try {
            store.trace({
              ts: now.toISOString(), day, type: 'settle', key, status,
              diaryExpired: expired,
              scheduleMissed: missed,
              scheduleDone: done,
              portraitDecayed: decayed,
              heartBase: String(out.heart?.base || ''),
              heartNotes: Number(out.heart?.notes) || 0,
              heartNotesPruned: notesPruned,
              heartBaseChanged: Boolean(out.heart?.baseChanged),
              errors,
            });
          } catch {}
        } else if (errors.length) {
          // 全失败也得留下 trace，否则「那天没结算」和「根本没跑」分不出来。
          try {
            store.trace({ ts: now.toISOString(), day, type: 'settle', key, status, errors });
          } catch {}
        }
      } catch (error) {
        log(`[organs] 结算失败（${key}）：${error?.message ?? error}`);
      }
    }
    if (settled.length) {
      lastTickNoticeDay = dayKey(now);
      log(`[organs] 今日结算完成：${settled.length} 个会话（${dayKey(now)}）`);
    } else if (lastTickNoticeDay !== dayKey(now)) {
      // 无变化也留一句：证明 4–8 点的结算确实跑过（补跑/重启后已结算过时常见）。
      lastTickNoticeDay = dayKey(now);
      log(`[organs] 凌晨结算检查完成（${dayKey(now)}）：没有需要改动的条目（已结算过或无内容）`);
    }
    return { window: true, settled: settled.length };
  }

  function traceTurn(key, event = {}) {
    if (!enabled || !key) return;
    try {
      store.touch(key);
      store.trace({ ts: new Date().toISOString(), type: 'turn', key, ...event });
    } catch {}
  }

  function status(key) {
    const now = new Date();
    // 控制台只是「看状态」，不该因为查询而建目录/迁移旧日记。
    const detail = store.withPreview(() => ({
      diary: key ? diary.status(key, now) : null,
      schedule: key ? schedule.status(key, now) : null,
      portrait: key ? portrait.status(key) : null,
      heart: key ? heart.status(key, now) : null,
    }));
    return {
      enabled,
      shadow,
      envOff,
      budget: { ...budget },
      configIssues: [...normalized.issues],
      configGiven: normalized.given,
      ...detail,
    };
  }

  /** 到点扫描（只读）：bridge 每分钟查一次，白天才叫。不落盘，所以可以放心高频调用。 */
  function dueScan(key, now = new Date()) {
    const empty = { due: [], pending: [], late: [] };
    if (!enabled || !key) return empty;
    try {
      return schedule.dueScan(key, now);
    } catch (error) {
      log(`[organs] 日程到点检查失败（${key}）：${error?.message ?? error}`);
      return empty;
    }
  }

  // 到点状态写入统一切口：关闭时不写、异常只记日志不炸定时器。
  function organDueMark(name) {
    return (key, ids, now, why) => {
      if (!enabled || !key) return 0;
      try {
        return schedule[name](key, ids, now, why);
      } catch (error) {
        log(`[organs] 日程到点状态写入失败（${name} / ${key}）：${error?.message ?? error}`);
        return 0;
      }
    };
  }

  function keys() {
    const all = new Set(sessionKeys);
    for (const item of store.sessions(45)) all.add(item.key);
    return [...all];
  }

  // ── 控制台人工修订（第三轮） ────────────────────────────────
  // 只提供「列出来 / 改一条 / 删一条」三个动作，字段白名单在各自器官里。
  // 用途：沉淀或模型写错了，主人能在控制台直接修，不用等下一次夜间整理。
  function adminEntries(key) {
    if (!enabled) return { enabled: false, key, reason: '器官系统已关闭（config.organs.enabled=false 或 ORGANS_OFF=1）' };
    const diaryState = store.read(key, 'diary2', null) || {};
    const scheduleState = store.read(key, 'schedule', null) || {};
    const portraitState = store.read(key, 'portrait', null) || {};
    const heartState = store.read(key, 'heart', null) || {};
    return {
      enabled: true,
      key,
      diary: (Array.isArray(diaryState.entries) ? diaryState.entries : [])
        .filter((entry) => entry && !entry.recycle)
        .slice(-60).reverse()
        .map((entry) => ({
          id: entry.id, day: entry.day || localDayOf(entry.createdAt), text: String(entry.text || ''),
          title: entry.title || '', mood: entry.mood || '',
          tags: Array.isArray(entry.tags) ? entry.tags : [], tier: entry.tier || 'normal', source: entry.source || '',
          createdAt: entry.createdAt, expiresAt: entry.expiresAt, updatedAt: entry.updatedAt || '',
        })),
      portrait: (Array.isArray(portraitState.entries) ? portraitState.entries : [])
        .slice(-60).reverse()
        .map((entry) => ({
          id: entry.id, subject: entry.subject || '', fact: entry.fact || '', strength: entry.strength || 0,
          source: entry.source || '', faded: !!entry.fadedAt, promoted: !!entry.promoted, createdAt: entry.createdAt,
        })),
      // 称呼与边界（只读展示；改/删走 qq_portrait 的 relation_set / relation_delete）。
      relations: Object.values(portraitState.relations || {})
        .filter(Boolean)
        .map((rel) => ({
          subject: rel.subject || '', address: rel.address || '',
          nicknames: Array.isArray(rel.nicknames) ? rel.nicknames : [],
          avoid: Array.isArray(rel.avoid) ? rel.avoid : [],
          okay: Array.isArray(rel.okay) ? rel.okay : [],
          source: rel.source || '', updatedAt: rel.updatedAt || '',
        })),
      schedule: (Array.isArray(scheduleState.entries) ? scheduleState.entries : [])
        .slice(-60).reverse()
        .map((entry) => ({
          id: entry.id, at: entry.at, what: entry.what || '', where: entry.where || '', withWho: entry.withWho || '',
          status: entry.status || 'open', dueState: entry.dueState || '', createdAt: entry.createdAt,
        })),
      heart: {
        cognition: String(heartState.cognition?.text || ''),
        cognitionUpdatedAt: heartState.cognition?.updatedAt || '',
        noteCount: Array.isArray(heartState.notes) ? heartState.notes.length : 0,
        baseMood: heartState.mood?.base || null,
        dynamicMood: heartState.mood?.dynamic || null,
      },
    };
  }

  function adminUpdate(key, args = {}, now = new Date()) {
    if (!enabled) throw new Error('器官系统已关闭');
    const kind = String(args.kind || '').trim();
    const id = String(args.id || '').trim();
    const patch = args.patch && typeof args.patch === 'object' ? args.patch : {};
    if (!id) throw new Error('缺少 id');
    if (kind === 'diary') return { kind, ...diary.act(key, { action: 'update', id, text: patch.text, title: patch.title, mood: patch.mood, tags: patch.tags }, now) };
    if (kind === 'portrait') return { kind, ...portrait.op(key, { action: 'update', id, subject: patch.subject, fact: patch.fact, strength: patch.strength }, now) };
    if (kind === 'schedule') return { kind, ...schedule.op(key, { action: 'update', id, what: patch.what, at: patch.at, where: patch.where }, now) };
    if (kind === 'heart') return { kind, ...heart.op(key, { action: 'set_cognition', text: String(patch.text || '') }, now) };
    // 称呼与边界（2026-10-26）：id 就是 subject（控制台按人改），字段白名单在 portrait.mjs。
    if (kind === 'relation') {
      return { kind, ...portrait.op(key, {
        action: 'relation_set', subject: id,
        address: patch.address, nicknames: patch.nicknames, avoid: patch.avoid, okay: patch.okay,
        source: 'console',
      }, now) };
    }
    throw new Error(`不支持编辑的类型：${kind}`);
  }

  function adminDelete(key, args = {}, now = new Date()) {
    if (!enabled) throw new Error('器官系统已关闭');
    const kind = String(args.kind || '').trim();
    const id = String(args.id || '').trim();
    if (!id) throw new Error('缺少 id');
    if (kind === 'diary') return { kind, ...diary.act(key, { action: 'delete', id }, now) };
    if (kind === 'portrait') return { kind, ...portrait.op(key, { action: 'delete', id }, now) };
    if (kind === 'schedule') return { kind, ...schedule.op(key, { action: 'delete', id }, now) };
    if (kind === 'relation') return { kind, ...portrait.op(key, { action: 'relation_delete', subject: id }, now) };
    throw new Error(`不支持删除的类型：${kind}`);
  }

  // 自动召回留痕（2026-10-25 第三轮后续）：只记「哪句话召回了哪几条」，供回看阈值。
  // 不记整段提示词，也不写注入事件；控制台 trace 里按 type=recall 看。
  function recordRecall(key, info = {}) {
    if (!enabled || !key) return;
    try {
      const picked = Array.isArray(info.picked) ? info.picked.slice(0, 3).map((it) => ({
        kind: String(it?.kind || ''), id: String(it?.id || ''),
        score: Number(it?.score) || 0, when: String(it?.when || ''), text: shortLine(it?.text, 40),
      })) : [];
      store.trace({
        ts: new Date().toISOString(), type: 'recall', key,
        query: shortLine(info.query, 80), count: picked.length, picked,
      });
    } catch {}
  }

  return {
    enabled,
    shadow,
    envOff,
    budget,
    configIssues: [...normalized.issues],
    configGiven: normalized.given,
    buildInjection,
    handleTool,
    // 自动召回（第三轮）：桥接按「对方最后一句」查 0–2 条，只读；留痕用 recordRecall。
    recordRecall,
    search: (key, args = {}, now = new Date()) => {
      if (!enabled || !key) return { query: '', count: 0, mood: '', lines: [], hint: '未启用' };
      return retrieval.search(key, args, now);
    },
    // 控制台人工修订（第三轮）：列/改/删。
    adminEntries,
    adminUpdate,
    adminDelete,
    tick,
    traceTurn,
    status,
    // 夜间沉淀（第二轮）：hooks 由桥接在启动后注入；status/preview/apply 供控制台与验收。
    setConsolidationHooks,
    runConsolidation,
    consolidationStatus: (key) => consolidator.status(key),
    consolidationPreview: (key, day) => consolidator.preview(key, day),
    consolidationApply: (key, day, now = new Date()) => consolidator.apply(key, { day: String(day || '').trim() || consolidator.targetDay(now), now }),
    consolidationDiscard: (key, day, now = new Date()) => consolidator.discard(key, { day: String(day || '').trim() || consolidator.targetDay(now), now }),
    consolidationEnabled: consolidator.enabled,
    consolidationAutoApply: consolidator.autoApply,
    dueScan,
    markDueAttempt: organDueMark('markDueAttempt'),
    markDueDelivered: organDueMark('markDueDelivered'),
    markDueUnknown: organDueMark('markDueUnknown'),
    markDueFailed: organDueMark('markDueFailed'),
    markDueMissed: organDueMark('markDueMissed'),
    markDueRetry: organDueMark('markDueRetry'),
    keys,
    previewSettle,
    nextSettleTime,
  };
}

function summarize(organName, res) {
  const { action, ...rest } = res || {};
  const detail = Object.entries(rest)
    .map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
    .join('；');
  return `${organName}：${action || '操作'} 完成${detail ? `（${detail}）` : ''}`;
}
