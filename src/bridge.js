// QQ ↔ DeepSeek Harness 桥接主程序。
//
// 链路：
//   QQ 消息 → SnowLuma (OneBot v11 WS) → 本进程 → DSH Web API session.prompt
//   DSH agent 回复/提问/审批 → events.mux 事件流 → 本进程 → send_msg → QQ
//
// 用法：node src/bridge.js （先编辑 ../config.json）
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import yaml from 'js-yaml';
import { extractPresetPrefix, presetPromptBlockers, presetPromptWarnings, renderPresetPromptYaml } from './preset-prompt.js';
import { GEN1_ROLE_LINE_RE, parseRoleSections, roleCharStats, roleSectionReport, selectRoleText } from './role-card.js';
import { composeRoleLine, PERSONA_CORE_SECTIONS, personaCoreExcerpt, roleCardRecordMatches, shouldInjectRoleCard } from './wake-role-card.mjs';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient, text } from '@snowluma/sdk';
import { NodeApiClient, unwrap, createTurnCollector, discoverDshLaunchToken } from './dsh-client.js';
import { mdToPlain, splitForQQ, truncateText, truncateTextTail } from './md-to-plain.js';
import { SENSITIVE_RE } from './sensitive.js';
import { sanitizeOutgoingMessages, sanitizeOutgoingText } from './outgoing-filter.mjs';
import { buildSessionRouterFromOverrides, sessionPolicyFingerprint } from './core/session-policies.mjs';
import { collectPersonaMetrics, formatAuditReport } from './persona-audit.mjs';
import { privateSkipLine, skipProbabilityForSession } from './wake-extras.mjs';
import { isInProactiveWindow, parseProactiveWindows, planProactiveDelay } from './proactive-plan.mjs';
import { looksLikeUnfinished } from './v2-wait.js';
import {
  hasScheduleProbabilityForGroup as hasPeakScheduleProbabilityV2,
  normalizePeakSchedule as normalizePeakScheduleV2,
  scheduleProbabilityForGroup as peakScheduleProbabilityV2
} from './wake-peak.js';
import { compactModelMessage } from './qq-model-view.js';
import { safeFetchBuffer, looksLikeImageBuffer } from './safe-fetch.js';
import { resolveImageFile, listImageFiles } from './image-send-lib.js';
import { AUDIO_EXTS, cleanupTemp, describeAudio, formatBytes, formatDuration, inspectAudio, listAudioFiles, parseTargetKey, processAudioVolume, resolveAudioProcessing, resolveAudioSource, safeJoinLibrary } from './send-voice-lib.js';
import { discoverSnowLumaConnection, persistSnowLumaEndpoint, persistToken } from './snowluma-conn.js';
import { createRecordAsr } from './voice-asr.js';
import { hardenDir, manualDirCommand } from './state-acl.mjs';
import { extractForwardIds, forwardIdFromData, sanitizeForwardId, formatForwardResponse, cardTextFromData } from './forward.js';
import { resolvePriceTable } from './model-prices.js';
import { createTokenLedger } from './token-ledger.js';
import { readDiary, writeDiary, dayKey as formatDayKeyLocal, isValidDay as isValidDayKey } from './diary-lib.js';
import { createOrganSystem } from './organs/index.mjs';
import { normalizeOrganConfig } from './organs/config.mjs';
import { readCrossMemory, writeCrossMemory, upsertCrossPerson, addCrossNote, readPeople, writePeople, displayName as crossDisplayName, renderCrossBlock } from './cross-memory-lib.js';
import { describeDay } from './holidays.js';
import { createReminderStore } from './reminders.js';
import {
  loadSlang,
  saveSlang,
  upsertSlangEntry,
  buildSlangContext,
  buildExtractionPrompt,
  buildResearchPrompt,
  parseExtractionJson,
  parseResearchJson,
  createSlangEntry,
  mergeEvidence,
  SLANG_STATUS,
  SLANG_MAX_ENTRIES
} from './slang-learner.js';
import {
  buildStyleLearningPrompt,
  parseStyleLearningJson,
  applyStyleLearning,
  formatStyleInjection,
  extractJsonObject,
  STYLE_MAX,
  AVOID_MAX,
  FEWSHOT_MAX,
  AFFECTION_MAX
} from './style-learner.js';
import {
  loadStickerStore,
  saveStickerStore,
  mergeStickerLibrary,
  findSticker,
  formatStickerList,
  buildStickerContext,
  buildStickerPrefilter,
  buildStickerStrategyHint,
  applyStickerNote,
  markStickerUsed
} from './sticker-lib.js';
import { createStickerMemoryStore, stickerMemoryHash } from './sticker-memory.js';
import { createStickerUsageStore } from './sticker-usage.js';
import { createStickerTasteStore } from './sticker-taste.js';
import { createStickerCatalog } from './sticker-catalog.js';
import { validateImageBuffer, cacheImage, toFileUrl } from './sticker-media.js';
import { createHotTrendCache, startHotTrendScheduler } from './hot-trends.js';
import { createTopupQrEngine } from './topup-qr/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// 健康面板要显示桥接版本；启动时读一次，避免每个 /api/health 都碰磁盘。
const BRIDGE_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || 'unknown'; }
  catch { return 'unknown'; }
})();
const STATE_DIR = path.join(ROOT, 'state');
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');
const SLANG_FILE = path.join(STATE_DIR, 'slang.json');
const SLANG_SESSION_FILE = path.join(STATE_DIR, 'slang-session.json');
const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
// 操作者为每个会话预写的「初始提示词」（见 main() 里的 initialPrompts）。
// 单独一个文件：它属于操作者配置，不能随 social-v2.json 的会话状态一起被重置清掉。
const INITIAL_PROMPTS_FILE = path.join(STATE_DIR, 'initial-prompts.json');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
// 图片/表情记忆：图片内容哈希 → 模型记下的含义（命中就不再送图，见 src/sticker-memory.js）。
const STICKER_MEMORY_FILE = path.join(STATE_DIR, 'sticker-memory.json');
// 表情去重/额度（按会话，独立文件；不塞进 social-v2.json，避免旧状态白名单丢字段）。
const STICKER_USAGE_FILE = path.join(STATE_DIR, 'sticker-usage.json');
// 表情品味画像 + 收藏候选状态（meme-taste 移植）。
const STICKER_TASTE_FILE = path.join(STATE_DIR, 'sticker-taste.json');
// 外部梗图索引缓存（aigengtu gallery-index.json）。
const STICKER_CATALOG_FILE = path.join(STATE_DIR, 'sticker-catalog.json');
// 外部梗图下载缓存（按 sha256 落盘，48 小时清理）。
const STICKER_CACHE_DIR = path.join(STATE_DIR, 'sticker-cache');
// 热榜缓存：后台定时抓取，唤醒提示里注入一行（见 src/hot-trends.js）。
const HOT_TRENDS_FILE = path.join(STATE_DIR, 'hot-trends.json');
const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
// 到点提醒：独立文件（见 src/reminders.js），重启不丢。
const reminderStore = createReminderStore(ROOT);
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.jsonl');
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');

/**
 * 模式拼写的**唯一**归一入口（输入边界）。
 *
 * `simulation` 是规范名（QSH_PLAN.md §2.1：对用户只暴露 `closed-agent` / `simulation`），
 * `chat` / `reserved` / `reserved2` 是历史拼写 —— 必须继续被**接受**（线上桥接持久化的全局值
 * 就是 `reserved2`），但进程内部一律用历史拼写存储与比较：`currentMode === 'reserved2'` 这类
 * 判断遍布发送闸门、定时器与 preset 解析，把规范名直接塞进 `currentMode` 会让它们全部变成假。
 *
 * 旧写法是 `VALID_MODES = ['chat','closed-agent','reserved','reserved2']`，控制台那处还抄了
 * 一份同样的字面量数组。后果是：在 DSH 设置或 `state/mode.json` 里写 `simulation` 会被**静默
 * 忽略**，`currentMode` 保持上一次的值（进程刚起来时是 `chat`，即一代仿真 —— preset 与工具面
 * 都和二代不同，`v2ToolEnabled` 之类的闸门也不生效）。用户以为切到了仿真，实际跑的是另一套，
 * 而且没有任何日志。规范名与历史名必须在这里收敛成同一个内部值。
 */
const MODE_INPUT_ALIASES = Object.freeze({
  chat: 'chat',
  reserved: 'reserved',
  reserved2: 'reserved2',
  simulation: 'reserved2',
  'closed-agent': 'closed-agent'
});
/** 内部合法模式集合（由别名表派生，避免"两份名单各自漂移"）。 */
const VALID_MODES = Object.freeze([...new Set(Object.values(MODE_INPUT_ALIASES))]);

/** 输入侧归一：返回内部拼写；无法识别返回 null，由调用方 fail-closed。 */
function normalizeModeInput(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return Object.prototype.hasOwnProperty.call(MODE_INPUT_ALIASES, key) ? MODE_INPUT_ALIASES[key] : null;
}

/**
 * 从 DSH `settings.describe` 的一个命名空间里读某个键，**user 层优先、value 回退**。
 *
 * 为什么不能只读 `value`：DSH 0.2.0-rc.2 的 `settings/update` 写入的是 user 层
 * （profile patch 的显式 config），当次进程内 `describe().value`（取自插件 fiber 的
 * 运行配置）**不会更新**，要重启 DSH 才变。控制台切模式后 5 秒一次的 `refreshMode()`
 * 会读回旧 `value`，把刚选的模式改回去（issue #22，实测复现）。
 * 写哪读哪：`user` 里有显式值就用它，否则回退 `value`（从没写过时 `user` 是空对象，
 * 老行为不变；DSH 以后修好热更新也继续正确）。
 */
function settingFromDshNamespace(ns, key) {
  if (!ns || typeof ns !== 'object') return undefined;
  for (const layer of [ns.user, ns.value]) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
    if (Object.prototype.hasOwnProperty.call(layer, key) && layer[key] !== undefined) return layer[key];
  }
  return undefined;
}

// 读取 JSON 文件并容错：Windows 下常见 UTF-8 BOM（\uFEFF）会令 JSON.parse 失败。
// required=true 时文件缺失或解析失败直接抛错（用于启动必需配置，fail-fast）。
function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

/**
 * 读取 config.json，并保证拿到一个**可安全改写的普通对象**。
 *
 * 为什么不是 `readJsonSafe(file, null, true) ?? {}`：控制台这些端点都是
 * 「读整份 config → 改一个字段 → 原子写回」。JSON.parse 对字面量 `null` 是**成功**的，
 * 于是 `file` 可能是 null：`file.socialV2` 直接 TypeError（保存接口 500，且错误信息
 * 完全指不出"配置文件顶层是 null"）；而用 `?? {}` 兜底更糟 —— 回写会把整份配置替换成
 * 只含本次提交字段的新对象，用户的白名单、令牌、模式全被抹掉。
 * 所以：不是普通对象就抛错，让调用方的 try/catch 返回 500（与各端点注释里
 * "配置文件损坏时直接 500，绝不回写" 的既有约定一致）。
 */
function readConfigObject(file) {
  const parsed = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return parsed;
}

/**
 * 原子替换：`fs.renameSync` 覆盖一个「正被别人打开」的目标，在 Windows 上会抛 EPERM
 * （Defender / 编辑器 / 资源管理器预览 / 云同步都可能在这个窗口里碰它）。
 * 实测本机可复现。这里退避重试几次；实在不行才抛，让调用方决定怎么提示。
 */
function renameWithRetry(from, to, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      // 同步忙等一小会儿：调用点大多在启动/收尾路径，不值得为它改成异步。
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

// 原子写 JSON 文件：先写唯一临时文件再 rename，避免进程中断写坏配置，也避免固定临时名被并发/符号链接攻击利用。
function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    // 失败时别把随机名临时文件留在 state/ 里当垃圾。
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 原子写文本文件。
function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 控制台鉴权 token：未配置时自动生成并持久化到 state/console-token，避免默认无鉴权。
function loadOrCreateConsoleToken() {
  const tokenFile = path.join(STATE_DIR, 'console-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteText(tokenFile, token);
  return token;
}

/**
 * 收紧 state/ 的访问权限。
 *
 * **Windows 上 `mode: 0o600` 是空操作**（实测：chmod 之后 ACL 不变），文件继承父目录 ACL ——
 * 本机 state/console-token 实测为 `NT AUTHORITY\Authenticated Users:(M)`，也就是任何能登录
 * 这台机器的用户都能读走控制台令牌、Snowluma accessToken、各会话 agentToken 和全部 QQ 聊天记录。
 * 这里用 icacls 切断 state/ 的继承链，只保留「当前用户 + SYSTEM + Administrators」。
 *
 * ⚠️ 具体实现已抽到 `src/state-acl.mjs`（与 scripts/harden-state-acl.mjs 共用同一份）。
 * 这里原本自带一份**会破坏数据**的实现：
 *   · `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` —— (OI)(CI) 是目录专用标志，
 *     套到 /T 展开的文件上会失败，而 /inheritance:r 已摘掉文件的继承 ACE，净结果是
 *     **子文件 DACL 被清空、连属主都读不了**（实测 state/ 下 50 个文件变空，桥接读不到
 *     自己的控制台令牌）；启动日志只报「未能收紧」，看不出已经造成破坏。
 *   · 回读自检用 `/\(I\)/` 扫全文，而 DSH 沙箱的 Low 完整性标签行永远带 (I) ——
 *     于是「已收紧」被误判成「未收紧」，**每次启动都重跑一遍那个破坏性命令**。
 * 两处逻辑各写一份正是漂移的根源，故合并。失败时不能只说"可能可读"就完事，
 * 要给出一条**安全**的可复制命令，并把结果回报到控制台（/api/security 的 stateDirHardened）。
 * 宁可明确报"没做成"，也不要假装已经安全。
 */
function hardenStateDirAcl() {
  const result = hardenDir(STATE_DIR);
  if (result.ok) {
    stateDirHardened = true;
    return;
  }
  stateDirHardened = false;
  if (process.platform !== 'win32') {
    log(`⚠️ 收紧 state/ 权限失败（chmod 700）：${result.detail}`);
    return;
  }
  log('⚠️ 未能收紧 state/ 目录权限：本机任何已登录用户都可能读到控制台令牌与 QQ 聊天记录。');
  log(`   原因：${String(result.detail).slice(0, 300)}`);
  log('   改 ACL 需要管理员权限。请用**管理员身份**打开终端后执行下面这几条命令（或在控制台「访问与安全」页点按钮）：');
  log(`   ${manualDirCommand(STATE_DIR)}`);
}

function readActivityTail(n) {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

function listRoles() {
  try {
    return fs.readdirSync(path.join(ROOT, 'roles'))
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .map((f) => f.slice(0, -3))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch {
    return [];
  }
}

// ── 人格文件读写 ────────────────────────────────────────────────────────────
// 人格提示词 = roles/<名称>.md，由桥接在每条消息前注入（热生效，无需重启 DSH）。
const ROLES_DIR = path.join(ROOT, 'roles');
const ROLE_NAME_MAX = 40;
const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
// 注入上限：**按模式筛完小节之后**再截断，避免另一模式的专属内容白白占掉预算。
// 默认 6000（沿用历史值，是每条约 4~6k token 的成本护栏），可用 config.json 的
// role.maxInjectChars 调整（1000~20000）；启动时由 applyRoleInjectLimit() 写入。
const ROLE_INJECT_MAX_CHARS_DEFAULT = 6000;
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}
const ROLE_RESERVED_NAMES = new Set(['README']);
// Windows 保留设备名：roles/CON.md 这类路径会被系统当成设备而不是文件，
// 写入会失败甚至挂起，因此在人格名层面直接拒绝。
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function roleFilePath(name) {
  return path.join(ROLES_DIR, name + '.md');
}

function firstMeaningfulLine(content) {
  for (const line of String(content ?? '').split('\n')) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

function roleWarnings(content, mode = 'v2') {
  const text = String(content ?? '');
  const warnings = [];
  const stats = roleCharStats(text);
  const injected = mode === 'v1' ? stats.v1 : stats.v2;
  if (injected > roleInjectMaxChars) {
    warnings.push(`超出注入上限：当前模式实际注入 ${injected} 字符，只有前 ${roleInjectMaxChars} 字符会进入提示词（可在配置里调 role.maxInjectChars）`);
  }
  // 只在「没有用模式标记分开」的小节上提示兜底过滤，避免对已正确标记的卡片误报。
  const untagged = parseRoleSections(text)
    .filter((section) => section.mode === 'all')
    .map((section) => section.lines.join('\n'))
    .join('\n');
  if (GEN1_ROLE_LINE_RE.test(untagged)) {
    warnings.push('未标记的小节里含一代仿真专用指令（[SILENT] / 空格分句 / 自动转发…），二代下这些行会被兜底过滤——建议把它们移到带 〔一代〕 标记的小节里');
  }
  if (/回复示例/.test(untagged) && /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(untagged)) {
    warnings.push('“回复示例”节里的中文空格会被自动改写成逗号（二代不用空格分条），建议直接写逗号，或把该节标记为 〔一代〕');
  }
  return warnings;
}

function roleSummaries() {
  return listRoles().map((name) => {
    const file = roleFilePath(name);
    try {
      const stat = fs.statSync(file);
      const content = fs.readFileSync(file, 'utf8');
      const stats = roleCharStats(content);
      return {
        name,
        bytes: stat.size,
        chars: content.length,
        lines: content.split('\n').length,
        mtime: stat.mtimeMs,
        excerpt: firstMeaningfulLine(content),
        // 两种模式各自实际会注入多少（已按 〔一代〕/〔二代〕 标记筛过）
        injectedV1: Math.min(stats.v1, roleInjectMaxChars),
        injectedV2: Math.min(stats.v2, roleInjectMaxChars),
        charsV1: stats.v1,
        charsV2: stats.v2,
        hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
        truncated: stats.v1 > roleInjectMaxChars || stats.v2 > roleInjectMaxChars,
        warnings: roleWarnings(content).length,
      };
    } catch {
      return { name, bytes: 0, chars: 0, lines: 0, mtime: 0, excerpt: '', injectedV1: 0, injectedV2: 0, charsV1: 0, charsV2: 0, hasModeTags: false, truncated: false, warnings: 0 };
    }
  });
}

function validateRoleName(raw) {
  const name = sanitizeRoleName(raw);
  if (!name) throw new Error('人格名不能为空（仅限中文 / 字母 / 数字 / 横线）');
  if (name.length > ROLE_NAME_MAX) throw new Error(`人格名过长（最多 ${ROLE_NAME_MAX} 字）`);
  if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名称`);
  if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) throw new Error(`「${name}」是系统保留名称（Windows 设备名），请换一个`);
  return name;
}

function validateRoleContent(raw) {
  const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!content) throw new Error('人格内容不能为空');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > ROLE_CONTENT_MAX_BYTES) {
    throw new Error(`人格内容过长（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
  }
  return content;
}

function readRoleContent(name) {
  return fs.readFileSync(roleFilePath(name), 'utf8');
}

function writeRoleContent(name, content) {
  fs.mkdirSync(ROLES_DIR, { recursive: true });
  atomicWriteText(roleFilePath(name), content + (content.endsWith('\n') ? '' : '\n'));
}

// ── 二代仿真预设提示词（「仿真」层）────────────────────────────────────────
// 与「人格」层的边界：
//   仿真提示词 = 预设内置，规定 AI 怎么调工具、怎么参与群聊（行为与协议）
//   人格提示词 = roles/<名称>.md，规定 AI 是谁、什么性格（人设与语气）
// 仿真层改完需要重启 DSH 才生效（preset 由 DSH 在会话创建时装配）；
// 人格层由桥接每条消息注入，保存即生效。
// 两代仿真各自有独立的预设提示词：一代 qq-chat（空格分条 / [SILENT]），
// 二代 qq-chat-v2（一切皆工具）。控制台可分别查看与修改。
const PRESET_NAMES = { v1: 'qq-chat', v2: 'qq-chat-v2' };
const PRESET_BACKUP_DIR = path.join(STATE_DIR, 'preset-backups');
const PRESET_BACKUP_KEEP = 10;

/**
 * 控制台的 preset 参数校验：只接受本项目这两个预置名（缺省 = 二代）。
 *
 * 为什么必须在拼路径**之前**校验：main() 里的 resolvePresetName() 在「DSH preset 清单为空」
 * （DSH 还没连上 / 正在启动）时会把调用方给的字符串**原样返回**。那四个 preset 控制台路由
 * 都拿它去 path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml')，
 * 于是 `preset=..\..\..\x` 会读写/备份 <x>/agent.cordis.yml，越出仓库。
 * 返回 null 由调用方回 400。
 */
function knownPresetName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return PRESET_NAMES.v2;
  return Object.values(PRESET_NAMES).includes(name) ? name : null;
}

function presetSourceYaml(name) {
  return path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
}

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function installedPresetYaml(name) {
  return path.join(dshHomeDir(), '.agent-presets', name, 'agent.cordis.yml');
}

// 这里**没有**模块级的 resolvePresetName —— 曾经有一个，但它被 main() 内部同名函数完全遮蔽
// （函数声明提升到 main 作用域，main 里所有调用点都落到内部那个），是纯死代码。
// 而且它的语义是错的：未知名字静默回退到 qq-chat-v2，等于 fail-OPEN —— 一旦哪天有人把它
// "复活"成真正生效的实现，群聊会话就会在 preset 清单校验失败时照样建起来。
// 真正在用的那个（main() 内，带 strict 开关）在名字不可用时返回 '' 让调用方拒绝建会话。
// 同理不再保留 PRESET_NAME_SET：它只服务于那个死函数，留着只会诱惑下一个人去用它。

function readPresetPromptText(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) throw new Error(`找不到预设文件 ${path.relative(ROOT, file)}`);
  const text = fs.readFileSync(file, 'utf8');
  const prefix = extractPresetPrefix(text);
  if (prefix === null) throw new Error('预设里找不到 persona.prefix（结构可能已变化）');
  return { text, prefix };
}

// 备份文件名带上预设名：两个预设的主文件名都叫 agent.cordis.yml，
// 不加前缀会让「还原」列到另一个预设的备份。
function presetBackupPrefix(name) {
  return `${name}.${path.basename(presetSourceYaml(name))}`;
}

function backupPresetFile(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(PRESET_BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(PRESET_BACKUP_DIR, `${presetBackupPrefix(name)}.${stamp}`);
  fs.copyFileSync(file, dest);
  const prefix = presetBackupPrefix(name) + '.';
  const backups = fs.readdirSync(PRESET_BACKUP_DIR).filter((f) => f.startsWith(prefix)).sort();
  for (const stale of backups.slice(0, Math.max(0, backups.length - PRESET_BACKUP_KEEP))) {
    try { fs.rmSync(path.join(PRESET_BACKUP_DIR, stale)); } catch {}
  }
  return dest;
}

function listPresetBackups(name) {
  try {
    const prefix = presetBackupPrefix(name) + '.';
    return fs.readdirSync(PRESET_BACKUP_DIR)
      .filter((f) => f.startsWith(prefix))
      .sort().reverse()
      .map((f) => ({ file: f, mtime: fs.statSync(path.join(PRESET_BACKUP_DIR, f)).mtimeMs }));
  } catch {
    return [];
  }
}

function presetStatus(name) {
  // 只回传控制台需要的信息：不回传 DSH_HOME / 安装副本的绝对路径，减少无谓的信息暴露
  // （路径已经写在服务端日志里，排查时看日志即可）。
  return {
    preset: name,
    label: name === PRESET_NAMES.v1 ? '一代仿真（reserved）' : '二代仿真（reserved2）',
    sourceFile: path.relative(ROOT, presetSourceYaml(name)),
    installed: fs.existsSync(installedPresetYaml(name)),
    requiresRestart: true,
  };
}

// 回复审计：agent 回复若命中以下特征（本机路径/凭据），硬性拦截不发送。
// 宁可误拦，不可泄露。
// 社交模式“静默标记”：模型输出该标记时，桥接不把内容发到 QQ。
// 用于让 AI 在“不想接话/潜水”时有合法沉默出口，而不是写“（内心戏）”被当成消息发出去。
const SILENT_MARKER = '[SILENT]';
function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

// DSH MCP 发送类工具：一旦 AI 在回合里调用过这些工具，说明消息已经由工具发出，
// 桥接应跳过该回合的自动转发，避免“工具发一条 + 自动转发一条”的重复。
const SEND_TOOL_RE = /^mcp__snowluma__qq_(send_group_message|send_private_message|reply|send_burst|send_message)$/;
function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

// 分句规则提示：真人聊天不会主动用空格，因此空格被桥接当作“分条信号”。
// 中英文/数字之间的空格同样会分条，所以不想分条就不要加空格。
const SPACE_SPLIT_HINT = '想分多条消息时用空格分隔；不想分条就不要加空格，用标点连接。注意：中英文/数字之间的空格也会被当作分条信号。';
// 群聊指向性提示：引用/回复段表示“这句话是在对被引用的人说”，避免 AI 把群友之间的对话误当成指向自己。
const DIRECTION_HINT = '注意：消息里的 [引用 某人：...] 表示这句话是在回应被引用的人；引用的是你的消息才是在找你，引用别人时别默认是在找你。';

// 已知的二代 agent token 集合：日志/活动/出站文本统一脱敏，防止令牌被模型泄露到 QQ。
const KNOWN_AGENT_TOKENS = new Set();

// 会话 → 该会话「当前代 + 上一代」agentToken 的索引（见 rememberAgentToken）。
//
// 为什么必须有这份索引：retireSession() 每次轮换 token 都会把**新** token 塞进
// KNOWN_AGENT_TOKENS，而 reconcileSessionPolicies() 在**任何**策略变化（切模式、改白名单、
// preset 清单变动）时都会退役全部会话 —— 于是每切一次模式，每个会话就在集合里永久多留一个
// token，且只有 /reset、/api/session/reset、/api/socialV2/reset 会删。集合只增不减，而
// redactSensitiveText()（每写一行日志）和 redactKnownTokensOnly()/onebotSend()（每条出站消息）
// 都要先复制整个集合再线性扫，长期运行后这两条热路径会被拖垮。
//
// 选择「按会话替换」而不是硬性 LRU 上限：硬上限在会话多的时候会淘汰掉**仍然有效**的 token，
// 那等于把活令牌漏到 QQ，属于削弱安全边界。按会话记账时集合大小 ≈ 会话数 × 2，且每个会话
// 一定保留当前代（活令牌必然可脱敏）与上一代（模型上下文里最可能残留的那一个）；会话被删除
// 时用 forgetAgentToken() 整体摘除。第三代已经在两次轮换之前，不可能还在上下文里，直接丢弃。
const CONVERSATION_TOKENS = new Map();
const MAX_KNOWN_AGENT_TOKENS = 512;

/**
 * 记录某会话的当前 agentToken：丢掉它两代之前的旧 token，避免集合无界增长。
 * 另加一层上限兜底（防止异常路径下会话 key 无界增多），淘汰顺序是「先扔非活代」。
 */
function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  const prev = CONVERSATION_TOKENS.get(key);
  if (prev && prev[0] === tk) return;
  const next = prev ? [tk, prev[0]] : [tk];
  if (prev && prev[1]) KNOWN_AGENT_TOKENS.delete(prev[1]);
  CONVERSATION_TOKENS.set(key, next);
  KNOWN_AGENT_TOKENS.add(tk);
  if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
    // 只淘汰已经不属于任何会话**当前代**的 token（即更早的旧代）。
    // 当前代一个都不能丢：脱敏漏掉活令牌就是把令牌发到 QQ，比内存占用严重得多。
    const live = new Set([...CONVERSATION_TOKENS.values()].map((pair) => pair[0]));
    for (const old of [...KNOWN_AGENT_TOKENS]) {
      if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
      if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
    }
  }
}

/** 会话被彻底移除（重置/清空工作区/退订）时，连同它的 token 一起从脱敏集合摘掉。 */
function forgetAgentToken(key) {
  const prev = CONVERSATION_TOKENS.get(key);
  if (!prev) return;
  for (const tk of prev) KNOWN_AGENT_TOKENS.delete(tk);
  CONVERSATION_TOKENS.delete(key);
}

// 读取 DSH 模型能力的在途 Promise：withTimeout 只做 Promise.race，不会取消底层 RPC，
// 因此并发刷新会各自留下一个不可取消的请求。这里做去重，同一时刻只发一个。
let modelCatalogInFlight = null;
// P1-4：模型目录 10 分钟内复用，避免控制台每刷新一次就打一次 DSH；失败时优先用过期缓存。
let modelCatalogCache = null;
const MODEL_CATALOG_TTL_MS = 10 * 60 * 1000;
// DSH 思考强度（reasoningEffort）热切换代号。
// 控制台改强度后递增它，让已在运行的会话在下一条消息重新 selectModel；
// 放在模块级是为了不依赖 main() 内部声明的执行顺序（避免 TDZ）。
let modelSelectionEpoch = 0;
// DeepSeek provider 明确支持的取值（见 dsh-llm-deepseek：其它值会抛 UNSUPPORTED_REASONING_EFFORT）。
// 'off' 虽然合法（关闭思考），但 QQ 聊天助手依赖思考，控制台不提供该档。
const REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'];
const REASONING_EFFORT_DEFAULT = 'max';
function normalizeReasoningEffort(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!REASONING_EFFORT_OPTIONS.includes(v)) {
    throw new Error(`思考强度只能是 ${REASONING_EFFORT_OPTIONS.join(' / ')}`);
  }
  return v;
}

// 敏感文本脱敏：把 SENSITIVE_RE 命中的片段替换为 ***，供日志/反馈/活动记录写入前使用。
// SENSITIVE_RE 未带 g 标志，这里动态补 g 以替换所有命中片段。
function redactSensitiveText(text) {
  let raw = String(text ?? '');
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
    raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
  } catch {}
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && raw.includes(token)) raw = raw.split(token).join('***');
  }
  return raw;
}

// 防止底层网关把文本中的 [CQ: 当作 CQ 码解析：替换为全角冒号。
function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// QQ 活动日志：每次收发都追加一行，供 WebUI 侧 agent 汇报 QQ 动态。
const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);
function appendActivity(line) {
  // 本地时间：此前用 toISOString() 写的是 UTC，日志时间与本地时间差 8 小时，排查时对不上。
  appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
}

// 读取角色/模式状态：{"role": "傲娇助手", "mode": "active"|"silent"}
function readRoleState() {
  return readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
}
function writeRoleState(role, mode) {
  atomicWriteJson(ROLE_STATE_FILE, { role: role ?? null, mode: mode ?? 'active' });
}
function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

// 管理员 QQ（ownerQQ）规范化：空值=未设置；必须是正整数 QQ 号。
function normalizeOwnerQQ(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  return n;
}

// 白名单/黑名单值规范化：只接受字符串或数字数组，非数组按空列表处理（fail-closed 语义由调用方决定）。
function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

// ── 配置 ────────────────────────────────────────────────────────────────────
function loadConfig() {
  const p = path.join(ROOT, 'config.json');
  const file = readJsonSafe(p, null, true);
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error(`配置格式错误：${p}`);
  const cfg = {
    dsh: {
      baseUrl: 'http://127.0.0.1:3080',
      provider: 'deepseek-official',
      // 多模态模型：DeepSeek-V41-Flash（DSH 模型目录里 inputModalities 含 image）。
      // 旧默认 deepseek-v4-flash-vision-exp 已被取代；config.json 未配置时用此兜底。
      model: 'deepseek-flash',
      reasoningEffort: 'max',
      // 兼容新版 DSH 的 API 鉴权：如果 DSH 升级后要求非浏览器客户端带 token，
      // 在这里配置 token；默认走 Authorization: Bearer <token>。
      authToken: '',
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      // 是否允许把 DSH launch token 发往非回环地址（默认 false：那是进程启动凭据）
      allowRemote: false,
      ...(file.dsh ?? {})
    },
    snowluma: { wsUrl: 'ws://127.0.0.1:3001', accessToken: '', ...(file.snowluma ?? {}) },
    // 空 => 每个会话在 state/agents/<key> 下建独立工作目录
    sessionCwd: file.sessionCwd ?? '',
    agentPreset: file.agentPreset ?? 'qq-chat',
    workspaceTitle: file.workspaceTitle ?? 'QQ 聊天',
    ownerQQ: normalizeOwnerQQ(file.ownerQQ),
    allow: {
      private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
      groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? [])
    },
    deny: {
      private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
      groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? [])
    },
    // 私聊/群聊均未配置白名单时是否放行所有（true 时启动会打警告）
    allowAllWhenEmpty: file.allowAllWhenEmpty === true,
    ackMessage: file.ackMessage ?? '🤔 收到，正在思考…',
    sendDelayMs: file.sendDelayMs ?? 300,
    questionTimeoutMs: file.questionTimeoutMs ?? 5 * 60 * 1000,
    consolePort: file.consolePort ?? 3100,
    consoleToken: file.consoleToken ?? '',
    // 开发指令通道：owner 私聊里以 prefix 开头的消息不走聊天人格，直接投给一个带完整
    // 本地工具（bash/文件读写）的 DSH 会话去执行。非 owner / 群聊永远不会命中这条分支。
    devAgent: {
      enabled: false,
      prefix: '!!',
      // 开发会话必须用完整工具面的 preset（standard 是 DSH 默认）；换掉它等于让 dev 通道失效。
      preset: 'standard',
      // 工作目录：DSH 的文件沙箱按会话 workspace 划界，写到这里之外会触发审批。
      cwd: ROOT,
      workspaceTitle: 'QQ 开发',
      ...(file.devAgent ?? {})
    },
    // 价目表覆盖项（可选）。留空即用 src/model-prices.js 的官方默认价。
    pricing: file.pricing ?? null,
    security: {
      interceptNotify: true,
      ...(file.security ?? {})
    },
    slang: {
      enabled: true,
      extractMinMessages: 10,
      extractCooldownMs: 5 * 60 * 1000,
      inferenceThresholds: [2, 4, 8],
      injectMax: 8,
      learnerPreset: 'qq-chat',
      workspaceTitle: 'QQ 黑话学习',
      autoResearch: true,
      ...(file.slang ?? {})
    },
    social: {
      enabled: true,
      // 启动阶段（观望）
      triggerProbability: 0.1,        // 普通消息触发进入活跃的概率
      contextWindow: 20,              // 触发/活跃回复时附带的上下文条数
      // 活跃阶段（对话进行中）
      activeCheckMinMs: 10 * 1000,    // 活跃期检测间隔范围（当前控制台保存值）
      activeCheckMaxMs: 30 * 1000,
      activeReplyDelayMinMs: 2 * 1000, // 活跃期回复延迟范围（当前控制台保存值）
      activeReplyDelayMaxMs: 8 * 1000,
      // 活跃超时主动退出（防止活跃群中一直保持活跃）
      activeDurationEnabled: true,     // 总开关：是否启用“活跃超过时长后主动收尾退场”
      activeDurationMinMs: 15 * 60 * 1000, // 活跃状态最长持续时间下限（进入活跃那一刻起算，分钟）
      activeDurationMaxMs: 30 * 60 * 1000, // 活跃状态最长持续时间上限（分钟）
      // 冷场处理
      idleWindowMs: 6 * 60 * 1000,    // 活跃期多久没人说话算冷场
      idleRetryProbability: 0.25,     // 冷场时 AI 继续说一句（试探群友意愿）的概率
      idleRetryWaitMs: 2 * 60 * 1000, // 试探后等待回应的窗口，仍无人说话则 100% 回观望
      // 二期：观望阶段主动开话题（第三种触发）
      proactiveEnabled: true,         // 总开关
      proactiveIdleThresholdMs: 30 * 60 * 1000, // 群安静多久才进入可判定状态
      proactiveCheckMinMs: 45 * 60 * 1000,      // 判定间隔范围
      proactiveCheckMaxMs: 90 * 60 * 1000,
      proactiveProbability: 0.2,      // 每次判定的成功概率（小概率开口）
      // 选择性沉默/退让
      skipProbability: 0.15,          // 普通闲聊沉默概率（当前控制台保存值）
      surrenderProbability: 0,        // 已弃用：桥接不再直接生成退让短句（避免割裂），保留字段兼容旧配置
      // 摘要与展示
      maxReplyChars: 500,             // 单条 QQ 消息安全长度上限（防 AI 出 bug；分句交给 AI 用空格控制）
      mustReplyKeywords: ['deepseek', '小鲸鱼', '大肥鱼', '鲸鱼', 'd指导', '在吗'],
      // 真人式多消息分条发送：按空格分句，AI 用空格表示“这里要分成下一条”
      burstEnabled: true,             // 总开关：是否允许按空格拆成多条 QQ 消息
      burstIntervalMinMs: 1000,       // 条间随机间隔下限（毫秒）
      burstIntervalMaxMs: 3000,       // 条间随机间隔上限（毫秒）
      longGapProbability: 0.1,        // 长间隔概率（当前控制台保存值）
      longGapMinMs: 2500,             // 长间隔下限（当前控制台保存值）
      longGapMaxMs: 5000,             // 长间隔上限（当前控制台保存值）
      ...(file.social ?? {})
    },
    socialV2: {
      enabled: true,
      autoReplyCheckMs: 30000,
      agentPreset: 'qq-chat-v2',
      provideRecommendations: true,
      // 自我学习 v1：定期从群聊里提炼说话风格/例句/群友好感，注入到该会话的唤醒提示词。
      learning: {
        enabled: true,
        minMessages: 40,           // 每个会话每累计多少条新消息触发一次
        cooldownMs: 10 * 60 * 1000,
        maxInjectChars: 1200
      },
      // 跨会话「人」维度记忆：需管理员显式启用，才会将其他私聊的近况
      // 注入当前私聊。默认不使用 owner 私聊作为来源；群聊不注入也不当来源。
      crossMemory: {
        enabled: false,
        ttlHours: 48,             // 超过这么久没聊过的人不再提
        maxPeople: 3,             // 一次最多提几个人
        includeOwnerSource: false, // 管理员私聊的内容不搬给别人
        recordOnly: true,         // 只提 state/cross-memory.json 里登记过的人（默认最小暴露）
        autoRegister: false,      // 只在明确启用时将会话印象登记为跨会话来源
        includeRecentMessages: false, // 默认只注摘要/关系，不搬别的私聊原文
        maxCharsPerPerson: 220,   // 单人行最长多少字
        maxBlockChars: 800        // 整段上限
      },
      tools: {
        getPrompt: true,
        getUnread: true,
        getRecent: true,
        socialState: true,
        sendGroup: true,
        sendPrivate: true,
        reply: true,
        sendBurst: true,
        sendMessage: true,
        waitMessages: true,
        feedback: true,
        getMyRecent: true,
        getMessageDetail: true,
        getActiveMembers: true,
        setWakeConfig: true,
        markRead: true,
        memory: true,
        reminder: true,
        getImages: true,
        getForwardMsg: true,
        sendPoke: true,
        listStickers: true,
        getStickerImage: true,
        sendSticker: true,
        setStickerRemark: false,
        stickerNote: true,
        collectSticker: true,
        getSelfImage: true
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: true,      // 沉睡前安静窗口开关：防止 AI 聊两句就潜水
        preSleepWaitMs: 120000,          // 服务端安静窗口：2 分钟内有人说话就取消潜水（后台可调）
        recommendedDefaultInfinite: true, // 默认下一次唤醒是否无限期（true=永久潜水等条件；false=有限时长）
        sleepMinMs: 60000,
        sleepMaxMs: 0,
        recommendedSleepMinMs: 300000,
        recommendedSleepMaxMs: 7200000,
        recommendedProbability: 0.05,
        recommendedKeywords: ['小鲸鱼', 'DeepSeek', 'deepseek', 'DS', 'D老师', 'd老师', 'D指导', 'd指导', 'D师傅', 'd师傅', '深度求索', '大肥鱼', '鲸鱼', 'DeepSeek V3', 'DeepSeek R1', 'R1'],
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: true,
        recommendedPoke: true,
        // 群聊被 @ 时的回复概率：正常 @ 93%；同一人短时间重复 @ 降到 75%。
        // 管理员与私聊不受影响，始终回复。
        atReplyProbability: 0.93,
        repeatAtReplyProbability: 0.75,
        atMentionRepeatWindowMs: 120000,
        // 群聊峰谷调度：高峰窗口内用 groups[id].peak，窗口外用 groups[id].valley；
        // 只覆盖普通消息的随机唤醒概率，@/名字/关键词/提问/拍一拍不受影响。
        // 未列出的群仍用各自 wakeConfig.triggers.probability。
        peakSchedule: {
          enabled: false,
          peak: { start: '09:00', end: '18:00' },
          groups: {}
        },
        recommendedHint: '如果你要潜水，直接设置下一次唤醒并结束回合即可：桥接会在服务端等 2 分钟安静窗口，期间有人发消息会自动取消潜水并叫醒你；不要再用 qq_wait_for_messages 做 5 分钟长观察。潜水时长推荐 5~120 分钟，普通消息概率 0.05；@/名字/关键词/提问唤醒建议保持开启。需要等特定某人/某几人时，可额外设置 triggers.speakerIds。',
        batchWindowMs: 8000,
        maxWakePerMinute: 1,
        maxWakePerHour: 12,
        noActionLimit: 3,
        maxWakeConfigReminders: 2,
        // 会话级「这轮可以不回」概率覆盖：{ "private:10001": 0 } = 该人永远回；
        // 没列出的会话仍按 privateSkipProbability（默认 0.15）掷骰子。
        sessionSkipProbability: {}
      },
      send: {
        minIntervalMs: 0,
        burstEnabled: true,
        burstMaxMessages: 3,
        burstIntervalMinMs: 1000,
        burstIntervalMaxMs: 3000,
        longGapProbability: 0.2,
        longGapMinMs: 5000,
        longGapMaxMs: 10000,
        maxSendPerMinute: 8,
        maxSendPerHour: 60,
        maxMessageChars: 500,
        maxGapMs: 10000,
        gapBaseMs: 800,
        gapPerCharMs: 20,
        recommendedHint: '一次回复可以包含 1~3 条气泡（多条文字，或文字+一张收藏表情），用一次 qq_send_message 传完；桥接按真人节奏逐条发出，全部发完才统一进入冷却，冷却时长与单条发送相同。不要为了补一句或配表情拆成多次工具调用。条间 1~3 秒；讲故事/回忆可以 5~10 秒间隔；不要连续刷屏。'
      },
      wait: {
        defaultMs: 30000,
        minMs: 5000,
        maxMs: 600000,
        defaultQuietMs: 8000,
        minQuietAfterNewMs: 10000   // 收到新消息后至少再等这么久（默认 10 秒），防止抢话
      },
      // P0-1：上下文生命周期。旧行为是等 DSH 到 80%（800k）才自动压缩；
      // 这里按会话类型设更低的预算，只在空闲回合结束后主动压，避免把等待塞进回合。
      context: {
        enabled: true,
        idleMs: 5 * 60 * 1000,          // 至少安静 5 分钟才自动压
        cooldownMs: 10 * 60 * 1000,     // 同一会话两次压缩至少间隔 10 分钟
        postCompactionCooldownMs: 30 * 60 * 1000, // 压缩后投影可能要到下一轮才刷新，自动压缩再等 30 分钟
        ownerBudget: 600000,            // 主人私聊：先按拍板的 600k
        privateBudget: 400000,          // 其他私聊
        groupBudget: 300000,            // 群聊
        timeoutMs: 120000               // /compact 命令等待上限
      },
      sticker: {
        enabled: true,             // 表情包体系总开关
        syncTtlMs: 60000,          // QQ 收藏表情刷新缓存 TTL（毫秒）
        maxListCount: 100,         // qq_list_stickers 单次最大返回数
        includeInPrompt: true,     // 是否在 qq_get_prompt / 唤醒提示里附带表情摘要与策略
        promptMaxStickers: 8,      // 提示里最多列出的常用表情数
        collect: {
          enabled: true,           // AI 收藏他人表情总开关
          maxPerMinute: 2,         // 每分钟最多收藏次数
          maxPerHour: 10,          // 每小时最多收藏次数
          maxRemarkChars: 20       // 收藏时备注最大长度
        },
        memory: {
          enabled: true,           // 图片/表情记忆：命中过就把图换成一行的文字摘要
          applyToImages: true,     // 是否也记忆普通图片（false 只记表情包）
          maxEntries: 800,         // 最多记多少张（超出按最近使用淘汰）
          maxNoteChars: 160        // 单条含义最大长度
        }
      },
      proactive: {
        enabled: true,
        checkIntervalMinMs: 30 * 60 * 1000,
        checkIntervalMaxMs: 90 * 60 * 1000,
        idleThresholdMs: 15 * 60 * 1000,
        probability: 0.3,
        maxPerDay: 3,
        ownerMaxPerDay: 5
      },
      feedback: {
        maxLength: 500,
        notifyOwnerOnError: false
      },
      context: {
        recentLimit: 100,
        unreadLimit: 30,
        contextWindow: 20,
        inlineWakeMessages: true,
        wakeMessageLimit: 12,
        wakeRecentLimit: 4,
        wakeMaxChars: 6000
      },
      // 操作者在控制台为单个会话预写的「初始提示词」的字数上限（只在首次唤醒时注入一次）。
      // 它不是安全边界，只是防止误粘贴一篇长文把首次唤醒的 prompt 撑爆。
      initialPromptMaxChars: 2000,
      // 图片/表情（含动图）的数量与体积上限。QQ 的动图表情常见 1~4MB，
      // 旧的 4MB 单条总上限会误伤；这里默认 8MB，仍受 DSH 的 20MB/64MP 限制约束。
      media: {
        maxBytes: 8 * 1024 * 1024,
        maxPixels: 64_000_000,
        maxCount: 5
      },
      // 热榜简报：后台抓 贴吧热议 + B站热门，只在唤醒提示里注入一行（见 src/hot-trends.js）。
      hotTrends: {
        enabled: true,
        intervalMs: 6 * 60 * 60 * 1000,       // 抓取间隔（代码里最短 10 分钟）
        perSourceLimit: 20,                   // 每个源最多存多少条
        timeoutMs: 12000,                     // 单个源请求超时
        injectMaxChars: 480,                  // 注入唤醒提示的最大长度
        injectMaxAgeMs: 24 * 60 * 60 * 1000,  // 超过这个年龄的缓存不再注入
        briefTopPerSource: 3                  // 简报里每个源列几条
      },
      // 打赏出码（topup-qr 移植）：有人 @ 机器人说要打赏时，现场开浏览器去 DeepSeek
      // 充值页下单、截二维码，再经 qq_topup_qr 把图和说明一条发出（只下单不付款）。
      // 只写一部分时缺的键由 src/topup-qr/index.mjs 的 normalizeTopupQrConfig 补默认值。
      topupQr: {
        enabled: true,
        amount: '6',
        method: 'wechat',          // wechat | alipay
        keywords: ['打赏', '赞助', '赏你白饭吃', '赏白饭', '赏你饭'],
        cooldownSeconds: 30,       // 同一会话两次出码的最小间隔
        dailyLimit: 0,             // 0 = 不限；>0 时每会话每天最多出几张
        timeoutMs: 90000,          // 单次抓码超时（浏览器整轮）
        chromePath: '',            // 留空自动找 Chrome / Edge
        caption: '',               // 留空用默认说明文字
        openLoginWindow: true      // 首次/失效时自动弹登录窗（要本人登录）
      },
      ...(file.socialV2 ?? {})
    }
  };

  // socialV2.tools 需要与默认值深度合并：旧 config.json 若缺少新增工具开关，
  // 不能因为外层 spread 覆盖而丢失默认开关。
  cfg.socialV2.tools = {
    getPrompt: true,
    getUnread: true,
    getRecent: true,
    socialState: true,
    sendGroup: true,
    sendPrivate: true,
    reply: true,
    sendBurst: true,
    sendMessage: true,
    waitMessages: true,
    feedback: true,
    getMyRecent: true,
    getMessageDetail: true,
    getActiveMembers: true,
    setWakeConfig: true,
    markRead: true,
    memory: true,
    slangQuery: true,
    slangSubmit: true,
    getImages: true,
    getForwardMsg: true,
    sendPoke: true,
    listStickers: true,
    getStickerImage: true,
    sendSticker: true,
    sendImage: true,
    listImages: true,
    setStickerRemark: false,
    stickerNote: true,
    collectSticker: true,
    stickerTaste: true,
    stickerRemember: true,
    getSelfImage: true,
    reminder: true,
    sendVoice: false,
    topupQr: true,
    ...(cfg.socialV2.tools ?? {})
  };

  // socialV2.image：发图工具（qq_send_image / qq_list_images）。
  // 默认只允许 sessionCwd/images 下的文件；allowDirs 可显式配置多个目录。
  // 绝对路径也必须落在 allowDirs 内（realpath 后比较），不接受任意本地文件。
  cfg.socialV2.image = {
    enabled: true,
    allowDirs: cfg.sessionCwd ? [path.join(String(cfg.sessionCwd), 'images')] : [],
    maxBytes: 8 * 1024 * 1024,
    maxFiles: 100,
    ...(cfg.socialV2?.image ?? {})
  };

  // socialV2.voice：语音发送（把准备好的音频文件当 QQ 语音发出去）。
  // dir 为相对仓库根目录的语音库路径；AI 的 qq_send_voice 默认只能从这个目录取文件，
  // 绝对路径需要显式开 allowAbsolutePath（默认关，避免 prompt injection 读到任意本地文件）。
  //
  // 默认**关闭**（enabled/sendVoice 均为 false）：语音是"开口说话"的强表达，且需要你先准备好
  // 语音库内容。没放音频就让 AI 发语音只会得到一串错误。把音频放进 audio/ 后，
  // 在控制台「二代仿真 → 语音库与语音发送」里打开开关即可。
  cfg.socialV2.voice = {
    enabled: false,
    dir: 'audio',
    maxSeconds: 300,
    maxBytes: 20 * 1024 * 1024,
    maxPerMinute: 2,
    maxPerHour: 10,
    allowAbsolutePath: false,
    // 音量：默认倍数（1 = 原样）+ 智能音量档位 + ffmpeg 位置（空 = 走 PATH）。
    // SnowLuma 的 record 段没有增益字段，所以音量必须在本地先调好再发。
    defaultVolume: 1,
    loudness: 'normal',
    ffmpegPath: '',
    autoReadback: true,
    ...(cfg.socialV2?.voice ?? {})
  };

  // socialV2.sticker.collect / sticker.memory 也需要深度合并，避免旧配置缺失子项时丢默认值。
  const stickerCfgRaw = cfg.socialV2?.sticker && typeof cfg.socialV2.sticker === 'object' ? cfg.socialV2.sticker : {};
  cfg.socialV2.sticker = {
    enabled: true,
    syncTtlMs: 60000,
    maxListCount: 100,
    includeInPrompt: true,
    promptMaxStickers: 8,
    ...stickerCfgRaw,
    collect: {
      enabled: true,
      maxPerMinute: 2,
      maxPerHour: 10,
      maxPerDay: 10,
      maxRemarkChars: 20,
      ...((cfg.socialV2?.sticker?.collect && typeof cfg.socialV2.sticker.collect === 'object') ? cfg.socialV2.sticker.collect : {})
    },
    memory: {
      enabled: true,
      applyToImages: true,
      maxEntries: 800,
      maxNoteChars: 160,
      ...((cfg.socialV2?.sticker?.memory && typeof cfg.socialV2.sticker.memory === 'object') ? cfg.socialV2.sticker.memory : {})
    },
    // 外部梗图（aigengtu）：只在私聊启用；索引/图片都缓存到 state，运行时不依赖控制台配置。
    external: {
      enabled: true,
      indexUrl: 'https://aigengtu.com/gallery-index.json',
      cacheHours: 12,
      staleHours: 24,
      maxPerHourPerChat: 6,
      maxPerDayPerChat: 30,
      proactiveCooldownMs: 60000,
      dedupePerChat: true,
      minShortSide: 200,
      maxBytes: 12 * 1024 * 1024,
      // base64 最稳；灰度一个私聊确认 file:// 可用后再改 auto。
      transport: 'base64',
      promptMax: 3,
      rolePreference: ['DeepSeek娘', 'AI娘化'],
      ...((cfg.socialV2?.sticker?.external && typeof cfg.socialV2.sticker.external === 'object') ? cfg.socialV2.sticker.external : {})
    },
    // 品味画像与被动收藏候选：由 QQ Agent 的 meme-taste skill 移植。
    taste: {
      enabled: true,
      maxCandidates: 3,
      hourLimit: 3,
      dayLimit: 10,
      ...((cfg.socialV2?.sticker?.taste && typeof cfg.socialV2.sticker.taste === 'object') ? cfg.socialV2.sticker.taste : {})
    },
    // 协议实验：只对 owner 私聊生效，默认全关。
    native: {
      qqCustomFace: 'off',      // off | owner | all
      externalSubType1: 'off',  // off | owner | all
      ...((cfg.socialV2?.sticker?.native && typeof cfg.socialV2.sticker.native === 'object') ? cfg.socialV2.sticker.native : {})
    }
  };

  // socialV2.media：图片/表情的数量与体积上限。旧配置没有这一段，必须深度合并出默认值，
  // 否则 `{...defaults, ...file.socialV2}` 里缺失的 media 会取到 undefined（等于无上限判断）。
  cfg.socialV2.media = {
    maxBytes: 8 * 1024 * 1024,
    maxPixels: 64_000_000,
    maxCount: 5,
    ...((cfg.socialV2?.media && typeof cfg.socialV2.media === 'object' && !Array.isArray(cfg.socialV2.media)) ? cfg.socialV2.media : {})
  };

  // socialV2.hotTrends：热榜简报的开关与额度。同样深度合并，旧配置缺这段时取默认值。
  {
    const raw = cfg.socialV2?.hotTrends && typeof cfg.socialV2.hotTrends === 'object' ? cfg.socialV2.hotTrends : {};
    const num = (value, fallback, min, max) => {
      const n = Number(value);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(max, Math.max(min, Math.round(n)));
    };
    cfg.socialV2.hotTrends = {
      enabled: raw.enabled !== false,
      intervalMs: num(raw.intervalMs, 6 * 60 * 60 * 1000, 10 * 60 * 1000, 7 * 24 * 60 * 60 * 1000),
      perSourceLimit: num(raw.perSourceLimit, 20, 1, 30),
      timeoutMs: num(raw.timeoutMs, 12000, 3000, 60000),
      injectMaxChars: num(raw.injectMaxChars, 480, 80, 2000),
      injectMaxAgeMs: num(raw.injectMaxAgeMs, 24 * 60 * 60 * 1000, 60 * 1000, 7 * 24 * 60 * 60 * 1000),
      briefTopPerSource: num(raw.briefTopPerSource, 3, 1, 10)
    };
  }

  // socialV2.initialPromptMaxChars：会话「初始提示词」的字数上限。config.json 是用户可编辑的，
  // 手工写进字符串/负数/超大值时要收敛到安全区间，否则要么保存接口永远报"过长"，要么等于没上限。
  {
    const raw = Number(cfg.socialV2?.initialPromptMaxChars);
    cfg.socialV2.initialPromptMaxChars = Number.isFinite(raw) && raw > 0
      ? Math.min(8000, Math.max(100, Math.round(raw)))
      : 2000;
  }

  // DSH 0.1.7 起 launch token 是**每进程现生成的 32 字节随机数，只存在内存里**，
  // 不落盘、不可推导；只有启动器把 `dsh web` 的 stdout 重定向到文件时才能从日志读到。
  // 所以这里发现的 token 只是兜底，主路径是客户端用 ~/.dsh 里持久化的签名密钥
  // 离线铸造会话 Cookie（见 dsh-client 的 mintBrowserSessionCookie）。
  // authTokenExplicit 记录「token 是用户填的还是这里猜的」，客户端据此排优先级。
  cfg.dsh.authTokenExplicit = Boolean(cfg.dsh.authToken);
  if (!cfg.dsh.authToken) cfg.dsh.authToken = discoverDshLaunchToken();

  // 思考强度可能被手工改成非法值（config.json 是用户可编辑的）。DeepSeek 适配器对非法值
  // 会硬拒绝，若直接透传会让每个会话的 selectModel 每次都失败；这里统一规范化并告警。
  try {
    cfg.dsh.reasoningEffort = normalizeReasoningEffort(cfg.dsh.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
  } catch (error) {
    log(`⚠️ config.json 的 dsh.reasoningEffort「${cfg.dsh.reasoningEffort}」非法，已回退 ${REASONING_EFFORT_DEFAULT}（${error?.message ?? error}）`);
    cfg.dsh.reasoningEffort = REASONING_EFFORT_DEFAULT;
  }

  // 人格卡注入上限（字符）。历史硬编码 6000，现在可配：每条约 4~6k token 的成本护栏。
  cfg.role = { maxInjectChars: ROLE_INJECT_MAX_CHARS_DEFAULT, ...(file.role ?? {}) };
  // 器官系统开关/预算（2026-10-24 修：之前 loadConfig 没透传，改 config.json 不生效）。
  cfg.organs = file.organs && typeof file.organs === 'object' && !Array.isArray(file.organs) ? file.organs : {};
  roleInjectMaxChars = applyRoleInjectLimit(cfg.role.maxInjectChars);
  if (roleInjectMaxChars !== cfg.role.maxInjectChars) {
    log(`人格注入上限已按范围校正为 ${roleInjectMaxChars} 字符（配置值 ${cfg.role.maxInjectChars}，允许 1000~20000）`);
  }

  return cfg;
}

// ── 状态持久化（QQ 会话 ↔ DSH 会话映射） ─────────────────────────────────────
let state = { sessions: {} };
// sessions.json 读不动/读坏时必须**大声失败**，不能静默回落成空映射：
// 那会让每个 QQ 会话都拿到一个全新的 DSH 会话（上下文全丢），而紧接着的
// saveState() 会把这份空映射原子写回磁盘 —— 一次截断/占用/写满就变成永久丢失。
// 与表情库、黑话库一样走「只读不写」降级：保留原文件，等人来处理。
let stateWritable = true;
function loadState() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (error) {
    state = { sessions: {}, sessionPolicies: {} };
    if (error?.code !== 'ENOENT') {
      stateWritable = false;
      log(`⚠️ sessions.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
    }
    return;
  }
  let loaded = null;
  if (raw.trim() !== '') {
    try {
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      loaded = JSON.parse(text);
    } catch (error) {
      state = { sessions: {}, sessionPolicies: {} };
      stateWritable = false;
      log(`⚠️ sessions.json 内容损坏，已降级为「只读不写」（不会覆盖原文件，请先备份再修复）：${error?.message ?? error}`);
      return;
    }
  }
  if (loaded && loaded.sessions && typeof loaded.sessions === 'object') state = loaded;
  else state = { sessions: {} };
  if (!state.sessionPolicies || typeof state.sessionPolicies !== 'object' || Array.isArray(state.sessionPolicies)) state.sessionPolicies = {};
  // 兼容修复：有一版 sessionPolicy() 无条件追加第 4 项（无覆盖时是空串），
  // 把历史三元组指纹全部顶掉，升级后的第一轮就会退役健康会话、丢掉 DSH 上下文。
  // 读盘时把「4 元素且末项为空串」折回三元组，让这种指纹重新对得上。
  let fingerprintNormalized = false;
  for (const [key, value] of Object.entries(state.sessionPolicies)) {
    try {
      const parsed = JSON.parse(String(value));
      if (Array.isArray(parsed) && parsed.length === 4 && parsed[3] === '') {
        state.sessionPolicies[key] = JSON.stringify(parsed.slice(0, 3));
        fingerprintNormalized = true;
      }
    } catch { /* 非 JSON 的历史指纹原样保留，交给 isCurrentSession 自然退役 */ }
  }
  if (fingerprintNormalized) {
    log('已把 4 元素空尾指纹折回三元组，避免健康会话被误退役');
    saveState();
  }
}
function saveState() {
  // 统一走原子写：固定 `.tmp` 名 + 无 mode 的手写版本会在外部进程（杀软/备份）
  // 占住 sessions.json.tmp 时抛 EPERM，且写出的文件权限与其它 state 文件不一致。
  if (!stateWritable) return; // 见 loadState：读失败/损坏时绝不回写，避免把丢失变成永久
  atomicWriteJson(STATE_FILE, state);
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────────
// 防止多个桥接进程同时运行（双实例会抢消息、互相覆盖映射）。
// 锁文件存 PID；启动时若该 PID 仍存活则退出（exit 2 = 已有实例），
// 否则接管。进程退出/崩溃后锁自动失效（PID 校验）。
const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');

/**
 * 控制台端口是否已被占用 —— 用来判断「是不是真的还有一个桥接在跑」。
 *
 * 为什么需要它：锁文件只存了 PID，而 Windows 会回收 PID。`process.kill(pid, 0)` 成功
 * 只能证明「有进程占着这个号」，EPERM 更是连这一点都证明不了（受保护进程）。
 * 但桥接一定绑定控制台端口（绑不上会自己 exit 2），所以端口占用是一个可靠的判据。
 * 同步探测一次，只在启动期的可疑分支里跑，不影响正常运行。
 */
function consolePortInUse() {
  try {
    const cfg = readJsonSafe(path.join(ROOT, 'config.json'), {});
    const port = Number(cfg?.consolePort) || 3100;
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探测不出来时保守认为「有人在跑」，宁可让用户手动删锁，也不要冒双实例的风险。
    return true;
  }
}

function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 原子创建锁文件：把 PID 一次性写入（flag 'wx'），避免“先建空文件再写 PID”的窗口被第二个进程当作过期锁偷走。
  const tryCreate = () => {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return;
  // 锁文件已存在：检查 PID 是否仍存活；内容为空视为过期锁（仅兼容旧版本遗留），删除后重试一次。
  let stale = false;
  try {
    const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (!content) {
      stale = true;
    } else {
      const pid = Number(content);
      if (!Number.isInteger(pid) || pid <= 0) {
        stale = true;
      } else {
        try {
          process.kill(pid, 0);
          // 没抛异常只说明「存在某个持有该 PID 的进程」，不能证明那就是桥接
          // （PID 被回收给别的程序时会误判），所以再加一道端口探测。
          if (!consolePortInUse()) stale = true;
        } catch (error) {
          if (error.code === 'ESRCH') {
            stale = true;
          } else if (error.code === 'EPERM') {
            // EPERM = 该 PID 属于受保护/系统进程（权限不足，无法发信号）。
            // 这**不能**证明桥接还在跑，但旧逻辑把它当成「已有实例」直接 exit(2)：
            // 一旦锁文件里的 PID 被系统回收给一个受保护进程，桥接就永久起不来，
            // 而且提示信息把人引向「已有实例在运行」这个错误方向。
            // 这里改成按「疑似过期」处理，但要先确认控制台端口没有被占用。
            if (consolePortInUse()) {
              console.error(`[bridge] 控制台端口已被占用，判定已有实例在运行（锁文件 PID ${pid} 无权限探测）。`);
              process.exit(2);
            }
            console.error(`[bridge] 锁文件 PID ${pid} 无权限探测（EPERM）且控制台端口空闲，按过期锁处理。`);
            stale = true;
          } else {
            console.error(`[bridge] 已有实例在运行（PID ${pid}，锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
            process.exit(2);
          }
        }
      }
    }
  } catch (readError) {
    console.error(`[bridge] 无法读取锁文件 ${LOCK_FILE}：${readError?.message ?? readError}`);
    process.exit(1);
  }
  if (stale) {
    console.error(`[bridge] 检测到过期锁文件（PID 不存在或为空），删除后重试…`);
    try { fs.unlinkSync(LOCK_FILE); } catch {}
    if (tryCreate()) return;
  }
  console.error(`[bridge] 已有实例在运行（锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
  process.exit(2);
}
function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {}
}

// ── 工具 ────────────────────────────────────────────────────────────────────
// 日志同时输出到 stdout 与 state/bridge.log（守护窗口不可见时也能排查）

/** 单条日志的最大长度：一条异常巨大的错误对象不能把整个日志文件变成 5MB。 */
const LOG_LINE_MAX = 1000;

/**
 * 把任意错误压成一行可读文本。
 *
 * SDK 的 WebSocket error 经常是「看起来空」的对象：关键字段在原型/不可枚举属性上，
 * 直接 JSON.stringify 得到 `{}`，日志里就只剩 `SnowLuma 错误：{}`，等于没记。
 * 优先取 code/message/reason/type，其次枚举自有字段，最后才退回 String()。
 */
function formatError(error, depth = 0) {
  if (error === null || error === undefined) return '(无详情)';
  if (typeof error === 'string') return error;
  if (typeof error !== 'object') return String(error);
  const bits = [];
  for (const key of ['code', 'name', 'message', 'reason', 'type', 'errno', 'syscall']) {
    const value = error[key];
    if (value !== undefined && value !== null && value !== '') {
      bits.push(key === 'message' ? String(value) : `${key}=${String(value)}`);
    }
  }
  if (!bits.length) {
    try {
      const keys = Object.keys(error);
      if (keys.length) {
        const json = JSON.stringify(error);
        if (json && json !== '{}') bits.push(json);
      }
    } catch {}
  }
  if (depth < 2 && error.cause) bits.push(`cause=${formatError(error.cause, depth + 1)}`);
  if (!bits.length) {
    try {
      const text = String(error);
      if (text && text !== '[object Object]') bits.push(text);
    } catch {}
  }
  return bits.join(' | ') || '(无详情)';
}

/**
 * 带行数上限的追加写日志。
 *
 * 为什么不能「append 之后再读回整个文件数行数」：那样每写一行都要同步读一遍整个文件，
 * 到上限后还要整文件重写一次。实测 bridge.log 到了 2000 行（约 200KB）时，
 * 单次 log() 要 17ms 左右，而每条 QQ 消息会打 2~4 条日志 —— 每条消息白扔几十毫秒的
 * 事件循环。这里改成**内存计数器**：只在启动时数一次，之后 O(1) 追加，
 * 到上限才轮转，轮转用 rename 到 `.1`（不是整文件重写，也不会写坏）。
 */
function createCappedLogger(file, maxLines) {
  let lines = -1; // -1 = 还没数过
  return function append(text) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.appendFileSync(file, text, 'utf8');
      lines += 1;
      if (lines > maxLines) {
        // 轮转：当前文件改名为 .1（覆盖上一个备份），新文件从零开始。
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          // 改名失败（被占用等）就退化成截断，保证文件不会无限增长。
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {}
  };
}

/** 本地时间 HH:MM:SS。此前用的是 toISOString()，写进日志的是 UTC，和本地时间差 8 小时。 */
function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const appendBridgeLog = createCappedLogger(BRIDGE_LOG, 2000);

// ── 控制台「运行日志」读接口 ──────────────────────────────────────────────
// 只允许读 state/bridge.log 与它的轮转文件；按「尾部字节」截断读取，
// 不整份读进内存（轮转文件可能有几 MB）。跨平台、无额外依赖。
const CONSOLE_LOG_FILES = { current: BRIDGE_LOG, previous: `${BRIDGE_LOG}.1` };
const CONSOLE_LOG_BYTES = 512 * 1024;

function readLogTail(filePath, maxLines, query) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { ok: false, error: '日志文件不存在（可能还没写过日志）' };
  }
  const start = Math.max(0, stat.size - CONSOLE_LOG_BYTES);
  const length = stat.size - start;
  let body = '';
  if (length > 0) {
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }
    body = buffer.toString('utf8');
    // 从文件中间开始读时，第一行大概率是半行：丢掉它。
    if (start > 0) {
      const firstBreak = body.indexOf('\n');
      body = firstBreak >= 0 ? body.slice(firstBreak + 1) : '';
    }
  }
  let items = body.split(/\r?\n/);
  if (items.length && items[items.length - 1] === '') items = items.slice(0, -1);
  if (query) {
    const needle = query.toLowerCase();
    items = items.filter((line) => line.toLowerCase().includes(needle));
  }
  const matched = items.length;
  const truncated = items.length > maxLines;
  if (truncated) items = items.slice(-maxLines);
  return {
    ok: true,
    size: stat.size,
    mtime: stat.mtimeMs,
    matched,
    truncated,
    items,
  };
}

// ── 链路探测：从桥接这台机器看每一跳的监听端口是否活着 ──────────────────
function probeTcpPort(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, ms: Date.now() - startedAt, ...(error ? { error } : {}) });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', (error) => finish(false, error?.code || 'error'));
  });
}

function log(...args) {
  let line;
  try {
    const body = args
      .map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')
      .replace(/[\r\n]+/g, ' ');
    line = `${localClock()} [bridge] ${body.length > LOG_LINE_MAX ? `${body.slice(0, LOG_LINE_MAX)}…[截断]` : body}`;
  } catch {
    line = `${localClock()} [bridge] (日志参数无法序列化)`;
  }
  // console.log 必须自成一个 try：stdout 的读者（守护窗口）消失时会抛 EPIPE，
  // 而 log() 是从 socket 事件回调里被调用的 —— 一旦抛出就会变成未捕获异常把进程带走。
  try { console.log(line); } catch {}
  appendBridgeLog(`${line}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const convKey = (kind, id) => `${kind}:${id}`;
const SEND_TIMEOUT_MS = 15000;
// DSH 控制类调用（停任务/归档会话）的超时。这些 await 以前是裸的：DSH 接受了连接但
// 不返回响应时，HTTP handler 永不返回，控制台与群消息一起失去响应（issue #32）。
// 超时后走各自的 catch 记日志，最坏情况只是「这一次重置没做成」，而不是整体挂死。
const DSH_CONTROL_TIMEOUT_MS = 15000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── 收到的语音：本地转写（whisper.cpp）─────────────────────────────
// 实现见 voice-asr.js：record 段 → get_record 转码 → whisper 转写 → 繁转简。
// 为什么用 asrRuntime 中转：main() 里的 cfg 是局部常量，模块级函数看不到它。
let asrRuntime = { snowluma: {}, asr: {} };
const recordAsr = createRecordAsr({
  getSnowluma: () => asrRuntime.snowluma,
  getAsrConfig: () => asrRuntime.asr,
  log,
  truncate: truncateText
});

async function segmentsToText(segments, options = {}) {
  const { resolveAtName, resolveReply, includeReply = true } = options ?? {};
  // 有些 OneBot 实现直接把纯文本消息放在 message 字段里（string）
  if (typeof segments === 'string') return segments.trim();
  const out = [];
  for (const seg of segments ?? []) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push(d.text ?? ''); break;
      case 'at': {
        if (d.qq === 'all') {
          out.push('@全体成员');
        } else {
          // 优先把 @ 对象解析成群名片/昵称，解析不到再回退成 QQ 号
          let name = null;
          try { name = resolveAtName ? await resolveAtName(String(d.qq)) : null; } catch { name = null; }
          out.push(name ? `@${name}` : `@${d.qq}`);
        }
        break;
      }
      case 'face': out.push(`[表情${d.id ?? ''}]`); break;
      // 市场表情（mface）在部分网关实现里出现：有 summary 就用它，别让模型只看到 "[mface]"。
      case 'mface': out.push(`[表情${d.summary ? `:${d.summary}` : ''}]`); break;
      case 'image': out.push('[图片]'); break;
      // 语音：能本地转写就带上原话，让模型知道对方「说了什么」，而不是只看到「[语音]」。
      // 转写在 transcribeRecordSegment 里做超时/缓存/尺寸保护，失败一律退回纯标注。
      case 'record': {
        const said = await recordAsr.transcribeRecordSegment(d).catch(() => '');
        // 转写文本限长：一条长语音不该把上下文撑爆（完整原文还在 bridge.log 里）
        out.push(said ? `[语音] 说的是：「${truncateText(said, 300)}」` : '[语音]');
        break;
      }
      case 'video': out.push('[视频]'); break;
      case 'file': out.push(`[文件${d.name ?? ''}]`); break;
      case 'reply': {
        // 引用/回复段：默认解析成「被引用人 + 原文」，让 AI 能判断这句话是对谁说的；
        // includeReply=false 时跳过该段，得到“当前消息自己的文字”（用于指令/指向性判断）。
        if (!includeReply) break;
        let replyText = '';
        if (resolveReply) {
          try {
            const info = await resolveReply(String(d.id));
            if (info?.sender || info?.text) {
              const parts = [];
              if (info.sender) parts.push(info.sender);
              if (info.text) parts.push(info.text);
              replyText = `[引用 ${parts.join('：')}]`;
            }
          } catch {}
        }
        out.push(replyText || '[引用消息]');
        break;
      }
      // 卡片消息：把标题/描述/跳转链接抠出来（小黑盒、B站等 App 分享都走 json 段）。
      // 只回「[卡片消息]」的话模型看不到 URL，也就无法打开原帖（2026-10-24 小黑盒实测）。
      case 'json': out.push(cardTextFromData(d) || '[卡片消息]'); break;
      // markdown：SnowLuma 1.14.9 的线上段落是 `{type:'markdown',data:{content}}`。
      // 上游 1.14.17+（commit 1934e4e7「include text alongside received markdown」）
      // 起还会带上 `data.text`。两个形状都读，这样将来升级 SnowLuma 运行时不会退化成
      // 字面量 `[markdown]` 被喂给模型。SDK 的 KnownMessageSegment 联合里没有 markdown，
      // 所以段类型是运行时多出来的 —— 这正是 default 分支原来会命中的情况。
      case 'markdown': out.push(String(d.text ?? d.content ?? '[Markdown]')); break;
      case 'forward': {
        const fid = forwardIdFromData(d);
        out.push(fid ? `[转发消息 id=${fid}]` : '[转发消息]');
        break;
      }
      default: out.push(`[${seg?.type ?? '未知'}]`); break;
    }
  }
  return out.join('').trim();
}

/**
 * 媒体摘要（QQ 表情的 `summary`）会进入模型上下文、也会被拼进「[表情:…]」这类单行标注。
 * 压掉换行/控制字符并限长：否则一条群消息可以用摘要里的换行伪造出新的提示词段落。
 */
function sanitizeMediaSummary(value, max = 60) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return s ? truncateText(s, max) : '';
}

// 从 OneBot 消息段中提取图片/表情元数据（不下载字节，仅记录定位信息）。
// 供一代自动内联、二代按需工具、控制台/日志使用。
//
// 字段必须尽量保留：SnowLuma 收到的 QQ 表情包（收藏/市场表情）是 **image 段 +
// emoji_id/emoji_package_id/key/url**（实测：sub_type 可能是 0，靠 emoji_id 区分），
// 部分网关实现则用 mface 段。以前只留 file/url/subType/summary，emoji 字段被丢掉，
// 一旦 get_image 取不到（市场表情不在网关缓存里），就再也没有其它可用的兜底地址。
function extractMediaFromSegments(segments) {
  const media = [];
  for (const seg of segments ?? []) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data ?? {};
    const emojiFields = {
      emojiId: String(d.emoji_id ?? d.emojiId ?? ''),
      emojiPackageId: String(d.emoji_package_id ?? d.emojiPackageId ?? ''),
      emojiKey: String(d.key ?? '')
    };
    if (seg.type === 'image') {
      media.push({
        kind: 'image',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        // 线上段落字段是 snake_case 的 `sub_type`（SnowLuma 运行时源码里就这么发）；
        // 而 SDK 的类型描述的是**内部元素**、拼作 `subType`。两个都读，别只认一个
        // —— 只读 camelCase 的话这里会永远是空串，而且不会有任何报错。
        subType: (d.sub_type ?? d.subType) != null ? String(d.sub_type ?? d.subType) : '',
        summary: sanitizeMediaSummary(d.summary),
        ...emojiFields
      });
    } else if (seg.type === 'mface') {
      // 市场表情（mface）：没有 image 段可用，emoji_id/url 是唯一来源。
      media.push({
        kind: 'sticker',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        subType: '1',
        summary: sanitizeMediaSummary(d.summary),
        ...emojiFields
      });
    } else if (seg.type === 'face') {
      media.push({
        kind: 'face',
        faceId: String(d.id ?? ''),
        url: String(d.url ?? ''),
        summary: sanitizeMediaSummary(d.summary)
      });
    }
  }
  return media;
}

function allowed(kind, id, cfg) {
  // OneBot 事件里的 id 可能是数字也可能是字符串（int64 序列化差异），统一转字符串比较。
  // 配置字段兼容单数（group/private）与复数（groups/privates）两种写法。
  const s = String(id);
  const denyList = cfg.deny[kind] ?? cfg.deny[kind + 's'] ?? [];
  if (denyList.map(String).includes(s)) return false;
  const allowList = cfg.allow[kind] ?? cfg.allow[kind + 's'] ?? [];
  if (allowList.length > 0) return allowList.map(String).includes(s);
  return cfg.allowAllWhenEmpty;
}

// 二代会话 key 规范化：只接受 group:正整数 / private:正整数，并去掉前导零，避免同一会话出现多个别名。
function canonicalV2Key(key) {
  const m = /^(group|private):(\d+)$/.exec(String(key ?? '').trim());
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return `${m[1]}:${id}`;
}

// 发送冷却：按「会话」计时，而不是按消息类型计时。
// 一次回复可以包含多条文字/一张表情，整批发完后只记一次冷却；文字、表情、图片共用同一个冷却。

const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'yes', 'y', 'approve', 'ok']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'no', 'n', 'reject', 'deny']);

// state/ 的 ACL 是否已收紧（hardenStateDirAcl 的结果；控制台「访问与安全」页会显示，
// 未收紧时给出可复制的提权命令）。null = 还没跑/平台不适用。
let stateDirHardened = null;

// ── 主流程 ──────────────────────────────────────────────────────────────────
async function main() {
  const cfg = loadConfig();
  // 语音转写（模块级函数）要用到的两段配置：网关地址/令牌 + asr 开关
  asrRuntime = { snowluma: cfg.snowluma ?? {}, asr: cfg.socialV2?.asr ?? {} };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  hardenStateDirAcl();
  acquireLock();
  loadState();
  // 器官系统（2026-10-24）：心绪 / 画像 / 日记 / 日程 / 统一检索。
  // 改 config.organs.enabled=false 或用环境变量 ORGANS_OFF=1 可整体关掉；shadow=true 时只记不注入。
  const organs = createOrganSystem({ stateDir: STATE_DIR, cfg, log: (msg) => log(String(msg)) });

  // 夜间沉淀（2026-10-25 第二轮）：器官侧负责收集/校验/去重/写回，桥接只提供两件事——
  // 该会话的只读记忆快照，以及一个独立的内部会话 JSON 调用。
  // 用单独的串行链，避免和黑话学习抢同一个内部会话的等待队列。
  let consolidationChain = Promise.resolve();
  function queueConsolidationTask(fn) {
    const run = consolidationChain.then(fn);
    consolidationChain = run.catch(() => {});
    return run;
  }
  async function completeOrganConsolidation(prompt) {
    if (!dshReady) throw new Error('DSH 未就绪，无法夜间沉淀');
    // 会话创建也放进串行链：夜间 tick 会对多个会话同时发起沉淀，避免并发建出多份内部会话。
    return queueConsolidationTask(async () => {
      const sessionId = await ensureSlangLearnerSession();
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] });
      if (!accepted?.result?.ok) {
        const err = accepted?.result?.error;
        throw new Error(`整理提示被拒绝：${err?.code ?? 'unknown'}: ${err?.message ?? ''}`);
      }
      return waitLearnerTurn(sessionId, 240000);
    });
  }
  organs.setConsolidationHooks({
    autoApply: cfg.organs?.consolidate?.autoApply !== false,
    socialFor: (key) => {
      const st = socialV2.conversations.get(key);
      if (!st) return null;
      const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
      const firstImpression = String(key).startsWith('group:') ? '' : String(Object.keys(impressions)[0] || '').trim();
      return {
        displayName: firstImpression,
        recentMessages: st.recentMessages,
        activeTopics: st.activeTopics,
        pendingThoughts: st.pendingThoughts,
        memberImpressions: st.memberImpressions,
      };
    },
    complete: completeOrganConsolidation,
  });

  // 独立保存发送冷却，重启或重置会话不能绕过；只在二代且明确配置时生效。
  // 记账粒度是「会话」：一次回复（可能含多条文字/一张表情）全部发完后，只更新这一个冷却点。
  const replySendTimesFile = path.join(STATE_DIR, 'reply-send-times.json');
  const replySendTimes = new Map();
  let replySendTimesError = null;
  try {
    const saved = JSON.parse(fs.readFileSync(replySendTimesFile, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('发送冷却记录格式无效');
    for (const [rawKey, times] of Object.entries(saved)) {
      // 旧版文件里有 #sticker / #image 闸门；现在统一按会话合并成一条冷却记录，
      // 取最晚的 attempt/completed，避免升级后旧记录被忽略而立刻放行。
      const m = /^(group|private):(\d+)(?:#(?:sticker|image))?$/.exec(rawKey);
      if (!m) throw new Error('发送冷却记录格式无效');
      const canonical = canonicalV2Key(`${m[1]}:${m[2]}`);
      if (!canonical) throw new Error('发送冷却记录格式无效');
      if (!times || !Number.isFinite(times.attemptAt) || !Number.isFinite(times.completedAt)
        || times.attemptAt < 0 || times.completedAt < 0) throw new Error('发送冷却记录格式无效');
      const previous = replySendTimes.get(canonical);
      replySendTimes.set(canonical, {
        attemptAt: Math.max(previous?.attemptAt || 0, times.attemptAt),
        completedAt: Math.max(previous?.completedAt || 0, times.completedAt)
      });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') replySendTimesError = error;
  }
  // 每个会话可以在 socialV2.send.intervalOverrides 里单独覆盖冷却间隔
  // （键是 group:群号 / private:QQ号，值是毫秒）；没有覆盖的会话用 minIntervalMs。
  // 更细的会话级覆盖：socialV2.send.sessionOverrides["private:QQ号"] = { cooldownMs, maxMessageChars, maxSendPerMinute, maxSendPerHour }
  // 值 0 = 该会话不限；缺省或非法值回落到上面的全局配置。
  function sessionSendOverride(canonicalKey) {
    const send = cfg.socialV2?.send ?? {};
    const map = (send.sessionOverrides && typeof send.sessionOverrides === 'object' && !Array.isArray(send.sessionOverrides))
      ? send.sessionOverrides
      : {};
    const raw = map[canonicalKey];
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  }
  // 取会话级限制；null = 没配（用全局）。
  function sessionLimit(canonicalKey, field) {
    const raw = sessionSendOverride(canonicalKey)[field];
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  // 单条消息字数上限：会话覆盖优先，0 = 不限（Infinity）。
  function maxMessageCharsFor(canonicalKey, sendCfg) {
    const override = sessionLimit(canonicalKey, 'maxMessageChars');
    if (override === 0) return Infinity;
    if (override !== null) return Math.max(1, Math.floor(override));
    return Math.max(1, Number(sendCfg?.maxMessageChars) || 500);
  }
  // 每分钟 / 每小时回复次数上限：会话覆盖优先，0 = 不限。
  function rateLimitFor(canonicalKey, sendCfg) {
    const minute = sessionLimit(canonicalKey, 'maxSendPerMinute');
    const hour = sessionLimit(canonicalKey, 'maxSendPerHour');
    return {
      maxPerMinute: minute !== null ? minute : (Number(sendCfg?.maxSendPerMinute) || 0),
      maxPerHour: hour !== null ? hour : (Number(sendCfg?.maxSendPerHour) || 0)
    };
  }
  // 提示词里给 agent 看的 send 建议：把本会话的覆盖值算进去，免得提示词写 2 分钟/500 字、
  // 实际却是宽松额度，模型按旧提示词自我限流（反向也一样）。
  function sendAdviceFor(canonicalKey) {
    const send = cfg.socialV2?.send ?? {};
    const cooldown = sessionLimit(canonicalKey, 'cooldownMs');
    const chars = sessionLimit(canonicalKey, 'maxMessageChars');
    const perMin = sessionLimit(canonicalKey, 'maxSendPerMinute');
    const perHour = sessionLimit(canonicalKey, 'maxSendPerHour');
    if (cooldown === null && chars === null && perMin === null && perHour === null) return send;
    const out = { ...send };
    const facts = [];
    if (cooldown !== null) {
      out.minIntervalMs = cooldown;
      out.intervalOverrides = { ...(out.intervalOverrides && typeof out.intervalOverrides === 'object' ? out.intervalOverrides : {}), [canonicalKey]: cooldown };
      facts.push(cooldown === 0 ? '没有冷却，发完可以马上再发' : `两次回复之间冷却 ${Math.round(cooldown / 1000)} 秒`);
    }
    if (chars !== null) {
      out.maxMessageChars = chars;
      facts.push(chars === 0 ? '单条不限字数' : `单条最多 ${chars} 字`);
    }
    if (perMin !== null) {
      out.maxSendPerMinute = perMin;
      facts.push(perMin === 0 ? '每分钟不限次数' : `每分钟最多 ${perMin} 次回复`);
    }
    if (perHour !== null) {
      out.maxSendPerHour = perHour;
      facts.push(perHour === 0 ? '每小时不限次数' : `每小时最多 ${perHour} 次回复`);
    }
    const extra = `【本会话单独放宽，以下数值覆盖上文任何默认冷却/字数描述，实际以发送接口返回为准】${facts.join('；')}。放开的只是频率和字数上限；说话风格一点没变：照旧像真人随手打字，短句、口语、一条说一件事，该拆条就拆条。不要因为能写长就写成 AI 式长文，不列点、不总结、不升华、不加粗、不写「首先/其次/总之/希望对你有帮助」这类腔调；能一句说完就别两句。`;
    const base = String(send.recommendedHint ?? '').trim();
    out.recommendedHint = base ? `${base}\n\n${extra}` : extra;
    return out;
  }
  function replyIntervalFor(canonicalKey) {
    const send = cfg.socialV2?.send ?? {};
    const override = sessionLimit(canonicalKey, 'cooldownMs');
    if (override !== null) return Math.round(override); // 0 = 不限
    const overrides = (send.intervalOverrides && typeof send.intervalOverrides === 'object' && !Array.isArray(send.intervalOverrides))
      ? send.intervalOverrides
      : {};
    const candidate = Number(overrides[canonicalKey]);
    if (Number.isFinite(candidate) && candidate > 0) return Math.round(candidate);
    const base = Number(send.minIntervalMs);
    return Number.isFinite(base) && base > 0 ? Math.round(base) : 0;
  }
  // 一次回复（一次调用里的多条消息/一张表情）只在这里预占一次；整批发完再 complete。
  function reserveReplyInterval(key) {
    if (currentMode !== 'reserved2') return null;
    if (replySendTimesError) throw new Error(`发送冷却记录无法读取，请修复后重启：${replySendTimesError.message}`);
    const canonicalKey = canonicalV2Key(key);
    if (!canonicalKey) throw new Error('发送会话无效');
    const interval = replyIntervalFor(canonicalKey);
    if (interval <= 0) return null;
    const previous = replySendTimes.get(canonicalKey);
    const last = Math.max(previous?.attemptAt || 0, previous?.completedAt || 0);
    const now = Date.now();
    const retryAfterMs = last > 0 ? Math.max(0, Math.ceil(last + interval - now)) : 0;
    if (retryAfterMs > 0) {
      const error = new Error(`回复冷却未到，还需等待 ${Math.ceil(retryAfterMs / 1000)} 秒；同一会话每 ${Math.round(interval / 1000)} 秒最多发一次回复（一次回复可以包含多条消息或一张表情），不要把一次回复拆成多次工具调用，也不要立即重试。`);
      error.statusCode = 429;
      error.retryAfterMs = retryAfterMs;
      throw error;
    }
    replySendTimes.set(canonicalKey, { attemptAt: now, completedAt: previous?.completedAt || 0 });
    atomicWriteJson(replySendTimesFile, Object.fromEntries(replySendTimes));
    return canonicalKey;
  }
  function completeReplyInterval(key) {
    if (!key) return;
    const times = replySendTimes.get(key);
    if (!times) return;
    times.completedAt = Math.max(times.completedAt, Date.now());
    try { atomicWriteJson(replySendTimesFile, Object.fromEntries(replySendTimes)); }
    catch (error) {
      // 消息已经发出，不能把保存失败伪装成发送失败；内存冷却仍然保留。
      replySendTimesError = error;
      log('发送冷却记录保存失败，暂停后续发送：', error?.message ?? error);
    }
  }

  // ── 群聊黑话/网络用语学习（slang） ──────────────────────────────────────
  let slangEntries = [];
  // 读失败时（被占用 / 权限 / JSON 损坏）必须**暂停写入**：否则内存里的空数组
  // 会在下一次 saveSlangStore() 时覆盖掉磁盘上那份数据，学到的词条全丢。
  let slangStoreWritable = true;
  try {
    slangEntries = loadSlang(SLANG_FILE, { onCorrupt: (message) => log(`⚠️ ${message}`) });
  } catch (error) {
    slangStoreWritable = false;
    log(`⚠️ 黑话库加载失败，已暂停写入以免覆盖磁盘数据（修好后重启即可恢复）：${error?.message ?? error}`);
  }
  const slangWindows = new Map();       // key -> [{sender,text,time}]：待学习消息窗口
  const slangExtractionCooldowns = new Map(); // key -> timestamp
  const slangSubmitTimes = new Map();   // key -> [timestamp]：AI 提交黑话候选限频（内存态）
  const feedbackTimes = new Map();      // key -> [timestamp]：AI 反馈限频（内存态）
  const slangResearchingIds = new Set(); // 正在研究中的候选 id，防止重复排队
  const learnerSessions = new Set();    // sessionId -> 学习会话（不映射 QQ，不发送）
  const learnerCollectors = new Map();  // sessionId -> turn collector
  const learnerWaiters = new Map();     // sessionId -> [{resolve,reject,timer}]
  let slangLearnerSessionId = null;
  let slangTaskChain = Promise.resolve();

  // ── 表情包体系（二代仿真）本地知识库 ────────────────────────────────────
  // 库文件损坏/读不动时**不能当成空库继续**：下面任何一次 saveStickerStoreSafe 都会把
  // 「空库」写回去，把 AI 学到的 localNote/tags/usage 永久清零。读失败就显式降级为
  // 「只读不写」，并留下醒目日志（与 loadSlang 的 slangStoreWritable 同一套路）。
  let stickerEntries = [];
  let stickerStoreWritable = true;
  try {
    stickerEntries = loadStickerStore(STICKER_FILE);
  } catch (error) {
    stickerStoreWritable = false;
    log(`⚠️ 表情库读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
  }
  let stickerSyncedAt = 0; // 上次从 SnowLuma 拉取收藏表情的时间戳（毫秒）
  let lastForcedAgentStickerSync = 0; // AI 强制刷新表情库的最小间隔保护

  function stickerEnabled() {
    return cfg.socialV2?.sticker?.enabled !== false;
  }

  function saveStickerStoreSafe() {
    if (!stickerStoreWritable) return; // 读失败时绝不回写，避免把「损坏」当成「空库」落盘
    try { saveStickerStore(STICKER_FILE, stickerEntries); } catch (error) { log('保存表情库失败:', error?.message ?? error); }
  }

  // ── 图片/表情记忆（从 QQ Agent 的 sticker-memory 插件移植）─────────────────
  // 同一张图模型看过一次、把含义记下来之后，再出现就只注入一行文字，不再把图送进视觉上下文。
  // 与表情库同一套路：库读坏了就整套不启用（宁可多花 token，也不能拿空库覆盖人家记得的东西）。
  let stickerMemoryStore = null;
  try {
    stickerMemoryStore = createStickerMemoryStore(STICKER_MEMORY_FILE, {
      maxEntries: Number(cfg.socialV2?.sticker?.memory?.maxEntries) || 800,
      maxNoteChars: Number(cfg.socialV2?.sticker?.memory?.maxNoteChars) || 160,
      log
    });
    stickerMemoryStore.stats(); // 立刻读一次：文件坏了要在这里就失败，而不是等第一条消息进来
  } catch (error) {
    log(`⚠️ 图片记忆库读取失败，本次运行不启用图片记忆：${error?.message ?? error}`);
  }

  // 表情去重/额度：每个会话只存 sha256(key)，不把 QQ 号写进新文件。
  let stickerUsageStore = null;
  try {
    stickerUsageStore = createStickerUsageStore(STICKER_USAGE_FILE);
  } catch (error) {
    log(`⚠️ 表情使用记录读取失败，本次运行不做去重/额度：${error?.message ?? error}`);
  }

  // 品味画像 + 收藏候选（meme-taste）；读坏了只影响提示词，不影响发图。
  let stickerTasteStore = null;
  try {
    stickerTasteStore = createStickerTasteStore(STICKER_TASTE_FILE);
  } catch (error) {
    log(`⚠️ 表情品味库读取失败，本次运行不启用品味画像：${error?.message ?? error}`);
  }

  // 外部梗图目录：构造时只读磁盘缓存，刷新在后台/首次发送时做，不阻塞启动。
  let stickerCatalog = null;
  try {
    const ec = cfg.socialV2?.sticker?.external ?? {};
    stickerCatalog = createStickerCatalog({
      file: STICKER_CATALOG_FILE,
      cacheDir: STICKER_CACHE_DIR,
      indexUrl: String(ec.indexUrl || 'https://aigengtu.com/gallery-index.json'),
      ttlMs: Math.max(1, Number(ec.cacheHours) || 12) * 60 * 60 * 1000,
      maxBytes: Math.max(1, Number(ec.maxBytes) || 12 * 1024 * 1024),
      minSide: Math.max(1, Number(ec.minShortSide) || 200),
      logger: log
    });
  } catch (error) {
    log(`⚠️ 外部梗图目录初始化失败，本次运行只发 QQ 收藏：${error?.message ?? error}`);
  }

  function stickerExternalCfg() {
    return cfg.socialV2?.sticker?.external ?? {};
  }

  function stickerTasteCfg() {
    return cfg.socialV2?.sticker?.taste ?? {};
  }

  function stickerExternalEnabledFor(key) {
    if (stickerExternalCfg().enabled === false) return false;
    if (!stickerCatalog) return false;
    // 用户拍板：外部梗图只开全私聊，群聊一律不发。
    return /^private:\d+$/.test(String(key || ''));
  }

  // 提示词里的外部图只读当前缓存，不 await：首轮没缓存就先不列，下一轮索引到了自然出现。
  function externalStickersForPrompt(key) {
    if (!stickerExternalEnabledFor(key)) return [];
    try {
      void stickerCatalog.ensureIndex().catch(() => {});
      const items = stickerCatalog.pickForPrompt({ max: Math.max(1, Number(stickerExternalCfg().promptMax) || 3) });
      return items.map((item) => ({ ...item, source: 'ext' }));
    } catch {
      return [];
    }
  }

  function stickerTastePromptSection() {
    if (!stickerTasteStore || stickerTasteCfg().enabled === false) return '';
    try { return stickerTasteStore.promptSection(); } catch { return ''; }
  }

  // 表情库列表：QQ 收藏 + 外部梗图合并。外部只在私聊出现；群聊即使传 source=ext 也返回空，
  // 免得模型误以为群聊能用、反复重试。
  async function stickerListForV2(key, { query = '', count = 48, force = false, source = 'all', emotion = '', character = '' } = {}) {
    const synced = await syncStickerLibrary(force);
    const entries = synced?.entries ?? stickerEntries;
    const wantQq = source !== 'ext';
    const wantExt = source !== 'qq' && stickerExternalEnabledFor(key);
    let external = [];
    let externalWarning = '';
    if (wantExt) {
      try {
        await stickerCatalog.ensureIndex();
        external = stickerCatalog.list({ query, emotion, character, limit: count });
      } catch (error) {
        externalWarning = `外部梗图索引暂不可用：${error?.message ?? error}`;
      }
    }
    const qq = wantQq ? formatStickerList(entries, query, count) : { stickers: [], total: 0, matched: 0 };
    const ext = external.length ? formatStickerList([], '', count, { external }).stickers : [];
    const matchedTotal = (qq.matched || 0) + external.length;
    const externalPool = wantExt ? (stickerCatalog?.size || external.length) : 0;
    const stickers = [...qq.stickers, ...ext].slice(0, Math.max(1, count));
    return {
      stickers,
      total: (wantQq ? entries.length : 0) + externalPool,
      matched: matchedTotal,
      truncated: stickers.length < matchedTotal,
      externalEnabled: stickerExternalEnabledFor(key),
      externalCount: externalPool,
      externalMatched: external.length,
      ...(externalWarning ? { externalWarning } : {}),
      syncedAt: synced?.syncedAt ?? stickerSyncedAt,
      fromCache: synced?.fromCache ?? false,
      hint: wantExt
        ? `QQ 收藏 ${entries.length} 张；外部梗图库里共 ${externalPool} 张（仅私聊），本次按情绪/关键词匹配列出 ${external.length} 张。QQ 按“最近没用过”轮换；外部按匹配度排序。一次只发一张，发完不要描述图片。`
        : `共 ${entries.length} 张 QQ 收藏表情；按“最近没用过”轮换，一次只发一张。`
    };
  }

  function stickerMemorySettings() {
    return cfg.socialV2?.sticker?.memory ?? {};
  }

  function stickerMemoryEnabled() {
    if (!stickerMemoryStore) return false;
    if (!stickerEnabled()) return false;
    return stickerMemorySettings().enabled !== false;
  }

  // 唤醒提示里的用法说明：告诉模型 id= 从哪来、什么时候值得记。
  function stickerMemoryPromptLine() {
    if (!stickerMemoryEnabled()) return '';
    return [
      '【图片记忆】收到的图片/表情后面会带 id=xxx。如果你一眼看懂它是什么（梗图、常用反应、要表达的情绪），',
      '并且觉得以后还会遇到，就调 qq_sticker_remember 记一句含义。下次同一张图只显示「id=xxx（已记忆：…）」文字，不再给图；',
      '记忆里没有的就别装看过。\n\n'
    ].join('');
  }

  // ── 热榜简报（从 QQ Agent 的 hot-trend-tracker 插件移植：只搬抓取半）─────────
  // 后台定时抓 贴吧热议 + B站热门 存 state/hot-trends.json，唤醒提示里注入一行；
  // 抓取本身不进对话上下文、不花 token，失败也只是少一行。
  let hotTrendCache = null;

  function hotTrendsSettings() {
    return cfg.socialV2?.hotTrends ?? {};
  }

  function formatHotTrendsLineV2() {
    const hc = hotTrendsSettings();
    if (hc.enabled === false || !hotTrendCache) return '';
    try {
      const line = hotTrendCache.brief({
        maxChars: Number(hc.injectMaxChars) || 480,
        maxAgeMs: Number(hc.injectMaxAgeMs) || 24 * 60 * 60 * 1000,
        topPerSource: Number(hc.briefTopPerSource) || 3
      });
      return line ? `${line}\n\n` : '';
    } catch {
      return '';
    }
  }

  // 从 SnowLuma OneBot 拉取 QQ 账号收藏表情（fetch_custom_face_detail），并合并进本地库。
  // force=true 时忽略 TTL 强制刷新；失败时返回 null（调用方决定是否使用缓存）。
  async function syncStickerLibrary(force = false) {
    if (cfg.socialV2?.sticker?.enabled === false) return null;
    const rawTtl = Number(cfg.socialV2?.sticker?.syncTtlMs);
    const ttl = Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : 60000;
    const now = Date.now();
    if (!force && stickerSyncedAt && now - stickerSyncedAt < ttl) {
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: true };
    }
    try {
      const count = Math.min(500, Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100));
      const response = await bot.request('fetch_custom_face_detail', { count });
      if (!response || response.status !== 'ok' || response.retcode !== 0) {
        throw new Error(`fetch_custom_face_detail 失败: ${response?.wording || response?.retcode || 'unknown'}`);
      }
      // 只有拿到合法数组才允许合并；data 缺失/异常时不能拿空数组清空本地 QQ 表情库。
      if (!Array.isArray(response.data)) {
        throw new Error('fetch_custom_face_detail 返回 data 不是数组，已放弃同步');
      }
      const fetched = response.data;
      stickerEntries = mergeStickerLibrary(stickerEntries, fetched, { complete: fetched.length < count });
      stickerSyncedAt = Date.now();
      saveStickerStoreSafe();
      log(`[sticker] 已同步 QQ 收藏表情 ${fetched.length} 个（本地库 ${stickerEntries.length} 条）`);
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: false };
    } catch (error) {
      log(`[sticker] 同步收藏表情失败: ${error?.message ?? error}`);
      return null;
    }
  }

  // 返回给 AI 的表情列表（带本地认知）。
  async function listStickersForV2(query = '', count = 48, force = false) {
    const synced = await syncStickerLibrary(force);
    const entries = synced?.entries ?? stickerEntries;
    return formatStickerList(entries, query, count);
  }

  // 取单个表情的图片字节（多模态用）。
  async function getStickerImageData(stickerId) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) {
      // 本地没有时，尝试强制刷新一次再找（收藏可能在会话过程中新增）
      const forced = await syncStickerLibrary(true);
      const entry2 = findSticker(forced?.entries ?? stickerEntries, stickerId);
      if (!entry2) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
      return entry2;
    }
    return entry;
  }

  // ── 语音发送（把准备好的音频当 QQ 语音条发出） ──────────────────────────────
  //
  // 链路：本地音频文件 → SnowLuma 的 record 段 → 网关自带 SILK 编码 → QQ 语音条。
  // 网关侧事实（v1.14.9 源码确认）：record 段的 file 接受本地路径 / file:// / http(s):// / base64://，
  // 非 SILK 的音频由网关的 native ffmpeg addon 自动转成 NT SILK，所以这里不做预转码。
  //
  // 两条通道，闸门不同（与 /api/send/* 的既有分层一致）：
  //   - agent=true ：QQ 群里的 AI 调用。必须带有效 agent token，且只能发它自己那个会话。
  //   - agent=false：操作者（CLI / 控制台，凭 consoleToken）。跳过会话/模式闸门，
  //                  但仍强制白名单 + 语音限流 + 敏感词审计。
  // 语音发送时间戳（scopeKey → number[]）：与文本发送分开计数，语音额度独立。
  const voiceSendTimes = new Map();

  /**
   * 出站语音的内容审计：与文本一致，凡是「疑似敏感信息 / 含会话令牌」的**文件名**
   * 都不允许外发（语音的音频内容本身无法审计，但文件名同样会泄露路径与项目信息）。
   */
  function assertOutboundAuditOk(key, subject) {
    const text = String(subject ?? '');
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && text.includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 语音发送被安全策略拦截 (${key})：${hasKnownToken ? '文件名含会话令牌' : '文件名疑似含敏感信息'}`);
      appendActivity(`${key} [voice] 发送被拦截（文件名疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      throw new Error('音频文件名疑似包含敏感信息（路径/凭据/会话令牌），已阻止发送；请重命名后再发');
    }
  }

  function voiceCfg() {
    const v = cfg.socialV2?.voice ?? {};
    return {
      enabled: v.enabled !== false,
      dir: path.resolve(ROOT, String(v.dir ?? 'audio')),
      maxSeconds: Number(v.maxSeconds) > 0 ? Number(v.maxSeconds) : 300,
      maxBytes: Number(v.maxBytes) > 0 ? Number(v.maxBytes) : 20 * 1024 * 1024,
      maxPerMinute: Number(v.maxPerMinute) >= 0 ? Number(v.maxPerMinute) : 2,
      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 10,
      allowAbsolutePath: v.allowAbsolutePath === true,
      defaultVolume: Number(v.defaultVolume) > 0 ? Number(v.defaultVolume) : 1,
      loudness: v.loudness || 'normal',
      ffmpegPath: process.env.FFMPEG_PATH || v.ffmpegPath || null,
      autoReadback: v.autoReadback !== false
    };
  }

  function voiceLibrary() {
    const dir = voiceCfg().dir;
    const files = listAudioFiles(dir);
    return files.map((f) => {
      let stat = null;
      try { stat = fs.statSync(f); } catch {}
      return { name: path.relative(dir, f).split(path.sep).join('/'), bytes: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0 };
    });
  }

  /**
   * 把「AI 给的语音引用」解析成可发送的本地绝对路径。
   *
   * 安全边界：**AI 只能从语音库目录里取文件**（防 prompt injection 拿任意本地文件当语音外发）。
   *
   * 历史坑（已修）：这里曾经在 `socialV2.voice.allowAbsolutePath: true` 时直接把 AI 给的
   * 绝对路径交给 resolveAudioSource 解析，于是「AI 传 C:\Users\x\Music\任意.mp3」
   * 就能把本机任意音频（< 20 MB）发到群里 —— 而 inspectAudio 对「没有音频流」或
   * ffprobe 不可用的情况是放行的，等于把开关变成了任意文件外发通道。
   * 现在即使开了这个开关，也要求绝对路径**必须落在语音库目录之内**；
   * 真要从库外发文件请走操作者通道（resolveVoicePathForOperator / CLI）。
   */
  function voicePathInsideLibrary(vc, absPath) {
    const rel = path.relative(vc.dir, absPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return safeJoinLibrary(vc.dir, rel);
  }

  function resolveVoicePathForV2(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频：给语音库里的文件名（可用 qq_list_voices 查看）');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受语音库里的本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const isAbs = path.isAbsolute(raw) || /^file:\/\//i.test(raw) || raw.startsWith('~');

    let resolved = null;
    if (isAbs) {
      const r = resolveAudioSource(raw, {});
      const confined = r.path ? voicePathInsideLibrary(vc, r.path) : null;
      if (confined) {
        resolved = { path: confined, via: `${r.via}+library-confined` };
      } else {
        // 只报目录名，不报绝对路径：这条消息会经 MCP 工具错误回给模型，
        // 而模型面对的是不可信的群聊内容（prompt injection 可能诱导它复述本机路径）。
        throw new Error(`语音只能从语音库取文件（语音库目录：${path.basename(vc.dir)}）；即使是绝对路径也必须位于语音库之内（socialV2.voice.allowAbsolutePath 已不再放宽 AI 通道）。请把音频放进语音库，或用操作者通道（CLI / 控制台）发送库外文件。`);
      }
    } else {
      // ⚠️ 安全关键：相对路径**只能**在语音库内解析。
      //
      // 不能直接丢给 resolveAudioSource —— 它会**先用 process.cwd() 解析相对路径**
      // （voice-core.js 的 cwd 分支），于是 AI 传 `..\..\某个\本机文件.mp3` 就能读库外文件，
      // 把 allowAbsolutePath=false 这个闸门整个绕过去（实测可复现）。
      // 相对路径一律先过 safeJoinLibrary（含 realpath 复核，挡 symlink 逃逸）。
      const joined = safeJoinLibrary(vc.dir, raw);
      if (joined && fs.existsSync(joined) && fs.statSync(joined).isFile()) {
        resolved = { path: joined, via: 'voice-dir-safe' };
      } else {
        // 允许省略扩展名：逐个补常见扩展名再在库内试一次（仍然不越出语音库）
        if (!path.extname(raw)) {
          for (const ext of AUDIO_EXTS) {
            const cand = safeJoinLibrary(vc.dir, `${raw}${ext}`);
            if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              resolved = { path: cand, via: 'voice-dir-safe+ext' };
              break;
            }
          }
        }
        if (!resolved) {
          // 库内没找到：检查是不是"想读库外文件"（这条错误要说清楚，避免误以为是名字写错）
          const looksLikeEscape = /(^|[\\/])\.\.([\\/]|$)/.test(raw) || path.isAbsolute(raw);
          if (looksLikeEscape) {
            throw new Error('语音只能从语音库取文件：路径里出现了「..」或绝对路径，已拒绝（防止读到库外的本机文件）');
          }
        }
      }
    }

    if (resolved) return { path: resolved.path, via: resolved.via, resolvedFrom: raw };

    // 模糊提示：只列库内文件（绝不回显库外路径）
    const library = voiceLibrary();
    const hint = library.length
      ? `语音库里现有：${library.slice(0, 12).map((x) => x.name).join('、')}${library.length > 12 ? ` 等 ${library.length} 个` : ''}`
      : `语音库（${path.basename(vc.dir)}）目前是空的，先把音频文件放进去`;
    // 按 basename 去扩展名做近似匹配（只用于提示）
    const want = path.basename(raw).toLowerCase();
    const wantNoExt = want.replace(/\.[^.]+$/, '');
    const fuzzyHits = library
      .filter((x) => {
        const base = path.basename(x.name).toLowerCase();
        return base === want || base.replace(/\.[^.]+$/, '') === wantNoExt;
      })
      .map((x) => x.name);
    const fuzzy = fuzzyHits.length ? `；近似匹配：${fuzzyHits.join('、')}` : '';
    throw new Error(`语音库里找不到「${raw}」${fuzzy}。${hint}`);
  }

  /**
   * 操作者通道（CLI）的路径解析：允许绝对路径（操作者本来就能读本机文件），
   * 相对路径先按「语音库」解析，再按当前工作目录解析 —— 这样两种直觉写法都成立。
   * base64/http 来源仍然禁止：语音应来自本地文件，别让 CLI 变成任意 URL 的外发口子。
   */
  function resolveVoicePathForOperator(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频路径');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const r = resolveAudioSource(raw, { voiceDir: vc.dir });
    if (r.path) return { path: r.path, via: r.via, resolvedFrom: raw };
    const fuzzy = r.candidates?.length ? `；语音库近似匹配：${r.candidates.map((c) => path.basename(c.path)).join('、')}` : '';
    throw new Error(`找不到音频「${raw}」${fuzzy}`);
  }

  /**
   * 语音发送限流：与文本发送分开计数，避免语音吃掉聊天额度（也避免聊天把语音额度耗光）。
   *
   * 只**检查**不占额度：额度在真正发出去之后才由 voiceBudgetCommit 记账 ——
   * 这样参数错、被审计拦截、网关失败都不会白白吃掉配额（否则连失败几次就被假 429 卡住）。
   */
  function voiceBudgetCheck(scopeKey, cfgV) {
    const now = Date.now();
    const bucket = voiceSendTimes.get(scopeKey) ?? [];
    const inMinute = bucket.filter((t) => now - t < 60000);
    const inHour = bucket.filter((t) => now - t < 3600000);
    if (cfgV.maxPerMinute > 0 && inMinute.length + 1 > cfgV.maxPerMinute) {
      throw new Error(`语音发送频率超限（每分钟最多 ${cfgV.maxPerMinute} 条），请稍后再试`);
    }
    if (cfgV.maxPerHour > 0 && inHour.length + 1 > cfgV.maxPerHour) {
      throw new Error(`语音发送频率超限（每小时最多 ${cfgV.maxPerHour} 条），请稍后再试`);
    }
  }

  /** 语音真正发出后记账（顺带裁掉超过 1 小时的旧时间戳，避免数组无界增长）。 */
  function voiceBudgetCommit(scopeKey, at = Date.now()) {
    const bucket = (voiceSendTimes.get(scopeKey) ?? []).filter((t) => at - t < 3600000);
    bucket.push(at);
    voiceSendTimes.set(scopeKey, bucket);
  }

  /**
   * 底层发送：把音频作为 record 段交给 SnowLuma。
   * guard=true（agent 通道）时，发送前必须通过 captureSendGuard —— 会话/模式/白名单任一变
   * 就放弃发送；guard=false（操作者通道）时不套会话闸门（操作者可能不在任何会话里）。
   *
   * audio 可传音量设置 { volume, normalize, loudness }：SnowLuma 的 record 段没有增益字段，
   * 所以音量必须在本地用 ffmpeg 调好再发（临时文件发完即删）。
   */
  async function sendVoiceV2(key, filePath, { guard = false, audit = true, audio = null } = {}) {
    const vc = voiceCfg();
    // 注意：这里**不检查** vc.enabled —— 那是「AI 能不能发语音」的开关，判定放在
    // AI 路由（/api/socialV2/send-voice）与 sendVoiceForV2 里。底层只管发，
    // 否则"默认不启用"会连操作者通道（CLI / 控制台面板 / 图形界面）一起封死。
    if (audit) assertOutboundAuditOk(key, `[语音:${path.basename(filePath)}]`);
    let info;
    try {
      info = await inspectAudio(filePath, { maxBytes: vc.maxBytes, maxSeconds: vc.maxSeconds });
    } catch (error) {
      throw new Error(`音频检查失败：${error?.message ?? error}`);
    }
    if (!info.ok) throw new Error(`音频不可发送：${info.error}`);

    // 音量处理（默认原样 → 不产生临时文件）
    let processed;
    try {
      processed = await processAudioVolume(filePath, {
        volume: audio?.volume ?? vc.defaultVolume,
        normalize: audio?.normalize === true,
        loudness: audio?.loudness ?? vc.loudness,
        ffmpegPath: vc.ffmpegPath
      });
    } catch (error) {
      throw new Error(`音量处理失败：${error?.message ?? error}`);
    }
    const sendPath = processed.path;

    const assertSendAllowed = guard ? captureSendGuard(key) : null;
    const [kind, id] = key.split(':');
    const recordSegment = { type: 'record', data: { file: sendPath } };
    let resolveSend;
    let rejectSend;
    const sendPromise = new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
    sendChain = sendChain.then(async () => {
      try {
        if (assertSendAllowed) assertSendAllowed();
        // 语音条比图片大、要过一次 SILK 转码，给 60s 预算（文本/图片共用同一 sendChain，
        // 所以这条语音发完之前后面的文本会自然排队，不会插队到语音前面）。
        const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
        const params = kind === 'private'
          ? { user_id: Number(id), message: [recordSegment] }
          : { group_id: Number(id), message: [recordSegment] };
        const replyReservation = guard ? reserveReplyInterval(key) : null;
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(60000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口）' : '';
          throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
        }
        completeReplyInterval(replyReservation);
        resolveSend(body.data);
      } catch (error) {
        rejectSend(error);
      }
    });
    try {
      const data = await sendPromise;
      return {
        messageId: data?.message_id ?? null,
        bytes: info.size,
        duration: info.duration ?? null,
        codec: info.codec ?? '',
        warnings: info.warnings ?? [],
        detail: describeAudio(info),
        // 音量处理信息：mode='original' 表示没动过（没产生临时文件）
        audioProcessing: processed.detail,
        volume: processed.volume,
        loudness: processed.loudness,
        audioMode: processed.mode
      };
    } finally {
      // 音量处理产物是一次性的：发完（或失败）就删，别把 temp 撑大
      cleanupTemp(sendPath, processed.converted);
    }
  }

  /** 把「我发了条语音」写进二代会话的 recentMessages，让 AI 自己知道刚发过什么。 */
  function recordVoiceSentV2(key, sent, label) {
    const st = getSocialV2State(key);
    const display = label || `[语音 ${sent.detail}]`;
    const entry = {
      messageId: sent.messageId ? String(sent.messageId) : null,
      sender: '我',
      text: truncateText(display, 200),
      plain: truncateText(display, 200),
      quoteTargetIsSelf: false,
      isOwner: true,
      ownerLabel: '我',
      isSelf: true,
      at: Date.now()
    };
    st.recentMessages.push(entry);
    if (st.recentMessages.length > 200) st.recentMessages = st.recentMessages.slice(-200);
    st.lastAiReplyAt = entry.at;
    st.lastActionAt = entry.at;
    st.wakeConfig.noActionCount = 0;
    noteProactiveSpeakV2(st, entry.at);
    saveSocialV2State();
  }

  /**
   * 发完语音后的**落地验证**：把这条消息从网关读回来，确认它真的带着 record 段。
   *
   * 为什么不用 fetch_ptt_text 做这件事：那个动作依赖 QQ 侧的语音转写结果，
   * 而**自己发出去的**语音根本不会产生转写（实测 retcode=100「消息中不包含语音」）。
   * 想让 AI 确认「语音真的发出去了」，唯一可靠的证据是 get_msg 回读到的 record 段。
   * 返回 { confirmed, file, duration } 或 null（读不回来不影响"已发送"这个事实）。
   */
  async function verifyVoiceMessageSent(messageId) {
    if (!messageId) return null;
    try {
      const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
      const res = await fetch(`${httpUrl}/get_msg`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
        },
        body: JSON.stringify({ message_id: Number(messageId) }),
        signal: AbortSignal.timeout(30000)
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok' || body.retcode !== 0) return null;
      const segments = Array.isArray(body.data?.message) ? body.data.message : [];
      const record = segments.find((s) => s?.type === 'record');
      if (!record) return null;
      // 注意：只回报「确认成功 + 时长」，**不回传 file/url**。
      // 私聊消息里 get_msg 会把源文件路径塞进 url（如 D:\...\audio\xxx.mp3），
      // 回给 AI 就等于把本机路径写进模型上下文（也会被敏感信息审计拦）。
      return {
        confirmed: true,
        duration: record.data?.duration != null ? Number(record.data.duration) : null
      };
    } catch (error) {
      log(`[voice] 发送后回读校验失败（不影响已发送）：${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * AI 通道入口：解析引用 → 限流 → 发送 → 记账 → 回读校验。
   * 返回 { messageId, detail, verified, readback }。
   */
  async function sendVoiceForV2(key, voiceRef, { label = '', verify = null, readback = false, audio = null } = {}) {
    const vc = voiceCfg();
    if (!vc.enabled) throw new Error('语音功能已关闭（socialV2.voice.enabled=false）');
    const resolved = resolveVoicePathForV2(voiceRef);
    // 音量参数校验前置（AI 传错时给出可读错误，而不是让 ffmpeg 报奇怪的错）
    if (audio) resolveAudioProcessing({ volume: audio.volume ?? vc.defaultVolume, normalize: audio.normalize === true, loudness: audio.loudness ?? vc.loudness });
    voiceBudgetCheck(key, vc);
    const sent = await sendVoiceV2(key, resolved.path, { guard: true, audit: true, audio });
    voiceBudgetCommit(key);
    recordVoiceSentV2(key, sent, label);
    log(`[voice] ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
    appendActivity(`${key} [voice] 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
    let readbackText = null;
    const wantReadback = readback === true;
    if (wantReadback && sent.messageId) {
      try {
        const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify({ message_id: String(sent.messageId) }),
          signal: AbortSignal.timeout(30000)
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok && body.status === 'ok' && body.retcode === 0) readbackText = body.data?.text ?? '';
      } catch (error) {
        log(`[voice] 语音转写回读失败（不影响已发送）：${error?.message ?? error}`);
      }
    }
    // 默认做「回读到 record 段」的落地校验；转写按需（自己发的语音通常没有转写）。
    const wantVerify = verify === true || (verify !== false && vc.autoReadback);
    const verification = wantVerify ? await verifyVoiceMessageSent(sent.messageId) : null;
    return { ...sent, key, file: resolved.path, via: resolved.via, verification, readback: readbackText };
  }

  function stickerOwnerKey() {
    return `private:${String(cfg.ownerQQ ?? '')}`;
  }

  function stickerNativeMode(name) {
    const raw = String(cfg.socialV2?.sticker?.native?.[name] || 'off').toLowerCase();
    return ['off', 'owner', 'all'].includes(raw) ? raw : 'off';
  }

  // 原生收藏表情只对「确实是 QQ 收藏、且 URL 是腾讯图床」的条目开放，
  // 防止有人往 stickers.json 里手写任意 URL 后借 send_custom_face 让网关去抓。
  function canUseNativeCustomFace(key, entry) {
    const mode = stickerNativeMode('qqCustomFace');
    if (mode === 'off') return false;
    if (mode === 'owner' && key !== stickerOwnerKey()) return false;
    if (!entry || (entry.source && entry.source !== 'qq')) return false;
    try {
      const host = new URL(String(entry.url || '')).hostname.toLowerCase();
      return host === 'qpic.cn' || host.endsWith('.qpic.cn') || host === 'qq.com' || host.endsWith('.qq.com');
    } catch {
      return false;
    }
  }

  async function prepareExternalStickerPart(key, stickerRef, { auto = false } = {}) {
    const ec = stickerExternalCfg();
    if (!stickerExternalEnabledFor(key)) {
      throw new Error('外部梗图只在私聊启用；群聊请用 QQ 收藏表情（md5 / 数字 id）');
    }
    if (!stickerCatalog) throw new Error('外部梗图目录未初始化');
    // 主动配图才查额度/去重；用户明确点名要某张时允许重复（由模型判断）。
    if (auto && stickerUsageStore) {
      const check = stickerUsageStore.check(key, {
        source: 'ext',
        maxPerHour: Math.max(0, Number(ec.maxPerHourPerChat) || 0),
        maxPerDay: Math.max(0, Number(ec.maxPerDayPerChat) || 0),
        proactiveCooldownMs: 0
      });
      if (!check.ok) {
        const error = new Error(check.reason === 'hour'
          ? `这个会话本小时的外部梗图额度用完了（${ec.maxPerHourPerChat}/小时），换 QQ 收藏表情或直接说话。`
          : `这个会话今天的外部梗图额度用完了（${ec.maxPerDayPerChat}/天），明天再来。`);
        error.statusCode = 429;
        error.retryAfterMs = check.retryAfterMs;
        error.stickerQuota = check.reason;
        throw error;
      }
    }
    await stickerCatalog.ensureIndex();
    const item = stickerCatalog.find(stickerRef);
    if (!item) throw new Error(`找不到外部梗图 ${stickerRef}，请先用 qq_list_stickers(source="ext") 获取有效 id`);
    if (auto && ec.dedupePerChat !== false && stickerUsageStore?.hasRecent(key, item.id, 7 * 24 * 60 * 60 * 1000)) {
      throw new Error(`这张外部梗图 ${item.id} 最近在这个会话发过了，换一张；不要重复发同一张。`);
    }
    let fetched;
    try {
      fetched = await stickerCatalog.downloadToCache(item);
    } catch (error) {
      throw new Error(`外部梗图 ${item.id} 下载失败（图床网络异常或图片已失效）：${error?.message ?? error}`);
    }
    const maxBytes = Math.max(1, Number(ec.maxBytes) || 12 * 1024 * 1024);
    const maxPixels = Math.max(1, Number(cfg.socialV2?.image?.maxPixels) || 64_000_000);
    validateImageBuffer(fetched.buffer, { maxBytes, maxPixels, minSide: Math.max(1, Number(ec.minShortSide) || 200), label: '外部梗图' });
    const transport = String(ec.transport || 'base64');
    const useFile = transport === 'file' || (transport === 'auto' && fetched.buffer.length > 256 * 1024);
    const file = useFile ? toFileUrl(fetched.path) : `base64://${fetched.buffer.toString('base64')}`;
    return {
      type: 'sticker',
      source: 'ext',
      stickerId: item.id,
      entry: { ...item, desc: item.caption || item.title || '', localNote: '', tags: item.category ? [item.category] : [] },
      buffer: fetched.buffer,
      file,
      mime: fetched.mime,
      auto: Boolean(auto),
      caption: item.caption || '',
      character: item.category || '',
      hash: fetched.hash || ''
    };
  }

  // 发送前解析收藏表情并下载图片字节：解析/下载失败不占用冷却。
  async function prepareStickerPart(key, stickerRef, { auto = false } = {}) {
    const ref = String(stickerRef ?? '').trim();
    if (!ref) throw new Error('stickerId 不能为空');
    // 外部梗图统一用 ext: 前缀，避免和 QQ 的 md5/数字 id 撞车。
    if (ref.startsWith('ext:')) return prepareExternalStickerPart(key, ref, { auto });
    // 发送前强制同步一次，确保“刚新增的表情能立即用、刚删除的表情不会继续发”。
    const synced = await syncStickerLibrary(true);
    const entry = findSticker(synced?.entries ?? stickerEntries, ref);
    if (!entry) throw new Error(`找不到表情 ${ref}，请先用 qq_list_stickers 获取有效 id`);
    // P3 实验：QQ 收藏走原生 send_custom_face，保留收藏表情样式（只对 owner 开放）。
    if (canUseNativeCustomFace(key, entry)) {
      return {
        type: 'sticker',
        source: 'qq',
        mode: 'native',
        stickerId: entry.id,
        emojiId: entry.id,
        entry,
        auto: Boolean(auto)
      };
    }
    const url = entry.url;
    if (!url) throw new Error(`表情 ${entry.id} 没有可发送的图片地址`);
    // 在桥接内完成带 DNS 固定、逐跳校验和大小限制的下载；不能把 URL 交给网关重新抓取。
    let image;
    try {
      image = await safeFetchBuffer(url, MAX_MEDIA_BYTES);
    } catch (error) {
      throw new Error(`表情 ${entry.id} 的图片下载失败（QQ CDN 网络异常或地址已失效）：${error?.message ?? error}`);
    }
    return { type: 'sticker', source: 'qq', stickerId: entry.id, entry, buffer: image.buffer, auto: Boolean(auto) };
  }

  function recordStickerUsage(key, part) {
    if (!stickerUsageStore) return;
    try {
      stickerUsageStore.record(key, {
        id: part.stickerId,
        source: part.source || 'qq',
        hash: part.hash || ''
      }, { auto: part.auto === true });
      stickerUsageStore.save();
    } catch (error) {
      log(`[sticker] 表情使用记录保存失败（不影响已发送）：${error?.message ?? error}`);
    }
  }

  // 单张表情也是一次回复：走同一个整批冷却，不再单独计时。
  async function sendStickerV2(key, stickerRef, options = {}) {
    const part = await prepareStickerPart(key, stickerRef, { auto: options.auto === true });
    const items = await sendPartsV2(key, [part], [], options.replyToMessageId, options.atUserId);
    const sent = items[0] || part;
    return {
      entry: sent?.entry || part.entry,
      messageId: sent?.messageId ?? null,
      stickerId: sent?.stickerId || part.stickerId,
      source: sent?.source || part.source || 'qq',
      caption: sent?.caption || part.caption || '',
      character: sent?.character || part.character || '',
      native: sent?.mode === 'native',
      auto: Boolean(options.auto)
    };
  }

  // 发送一张图片（本地允许目录 / 转发聊天图片）。与文字/表情共用发送链和整次回复冷却：
  // 先占位再发，失败也保守保留冷却；图片与配文在同一条消息段里（QQ 支持 text+image）。
  async function sendImageV2(key, { buffer, mimeType = '', caption = '', replyToMessageId, atUserId, label = '' } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('图片内容为空');
    const maxBytes = Math.max(1, Number(cfg.socialV2?.image?.maxBytes) || 8 * 1024 * 1024);
    if (buffer.length > maxBytes) throw new Error(`图片过大（${buffer.length} > ${maxBytes} 字节）`);
    const assertSendAllowed = captureSendGuard(key);
    const [kind, id] = key.split(':');
    const segments = [];
    const cleanCaption = String(caption ?? '')
      .replace(/\[CQ:[^\]]*\]/gi, ' ')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    if (cleanCaption) segments.push({ type: 'text', data: { text: cleanCaption } });
    segments.push({ type: 'image', data: { file: 'base64://' + buffer.toString('base64') } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    let sendResolve;
    let sendReject;
    const sendResult = new Promise((resolve, reject) => {
      sendResolve = resolve;
      sendReject = reject;
    });
    sendChain = sendChain.then(async () => {
      try {
        // 真人发图前通常有短暂停顿，避免和上一句文字粘在一起。
        await sleep(randInt(800, 2000));
        assertSendAllowed();
        const replyReservation = reserveReplyInterval(key);
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(30000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
          throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
        }
        completeReplyInterval(replyReservation);
        sendResolve(body.data);
      } catch (error) {
        sendReject(error);
      }
    });
    const data = await sendResult;
    return { messageId: data?.message_id ?? null, bytes: buffer.length, mimeType, caption: cleanCaption, label };
  }

  // 打赏出码（topup-qr 移植）：引擎在 ./topup-qr/index.mjs，懒加载一次。
  // 配置走 cfg.socialV2.topupQr，只写一部分时缺的键由引擎 normalizeTopupQrConfig 补默认值。
  let topupQrEngine = null;

  function topupQrConfigV2() {
    const raw = cfg.socialV2?.topupQr;
    return raw && typeof raw === 'object' ? raw : {};
  }

  async function getTopupQrEngineV2() {
    if (!topupQrEngine) {
      const mod = await import('./topup-qr/index.mjs');
      topupQrEngine = mod.createTopupQrEngine({
        rootDir: path.join(STATE_DIR, 'topup-qr'),
        profileDir: path.join(STATE_DIR, 'topup-qr', 'profile'),
        workDir: path.join(STATE_DIR, 'topup-qr', 'out'),
        getConfig: () => topupQrConfigV2(),
        log: (msg) => log(String(msg))
      });
    }
    return topupQrEngine;
  }

  // 出码 + 发图一条龙。sendImageV2 内部已有 sendChain 串行、真人停顿、回复冷却占用，
  // 所以图和「扫这个码…」必须同一条发出，模型不能再补文字。
  async function runTopupQrV2(key, { amount = '', reason = '' } = {}) {
    const engine = await getTopupQrEngineV2();
    const st = getSocialV2State(key);
    return engine.generate({
      key,
      amount,
      reason,
      getState: () => st,
      saveState: () => saveSocialV2State(),
      sendImage: async ({ buffer, caption }) => {
        const sent = await sendImageV2(key, { buffer, mimeType: 'image/png', caption, label: 'topup-qr.png' });
        const now = Date.now();
        const selfText = sent.caption ? `[图片] ${sent.caption}` : '[图片]';
        st.recentMessages.push({
          messageId: sent.messageId ? String(sent.messageId) : null,
          sender: '我',
          text: truncateText(selfText, 200),
          plain: truncateText(selfText, 200),
          quoteTargetIsSelf: false,
          isOwner: true,
          ownerLabel: '我',
          isSelf: true,
          media: [],
          hasMedia: false,
          forwardIds: [],
          hasForward: false,
          time: now
        });
        const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
        if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
        st.lastAiReplyAt = now;
        st.lastActionAt = now;
        st.wakeConfig.noActionCount = 0;
        st.preSleepWaitSatisfiedAt = 0;
        st.preSleepWaitObservedAt = 0;
        st.preSleepWaitAccumMs = 0;
        st.topupHintFor = '';
        saveSocialV2State();
        scheduleReplyCheckV2(key);
        appendActivity(`${key} [topup-qr] 已发出充值码：${String(caption || '').slice(0, 60)}`.slice(0, 180));
        return sent;
      }
    });
  }



  // 更新本地 AI 认知（含义/标签/用法）。
  function applyStickerNoteV2(stickerId, note, tags, usage) {
    const patch = {};
    if (note !== undefined && note !== null) patch.note = String(note);
    if (tags !== undefined && tags !== null) patch.tags = Array.isArray(tags) ? tags.map(String) : String(tags).split(/[,，\s]+/);
    if (usage !== undefined && usage !== null) patch.usage = String(usage);
    const updated = applyStickerNote(stickerEntries, stickerId, patch);
    if (!updated.entry) return null;
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return updated.entry;
  }

  // 修改 QQ 账号里的收藏表情备注（modify_custom_face），并同步本地 desc。
  async function setStickerRemarkV2(stickerId, remark) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
    const cleanRemark = String(remark ?? '').trim().slice(0, 50);
    const response = await bot.request('modify_custom_face', { emoji_id: entry.id, desc: cleanRemark });
    if (!response || response.status !== 'ok' || response.retcode !== 0) {
      throw new Error(`modify_custom_face 失败: ${response?.wording || response?.retcode || 'unknown'}`);
    }
    const updated = applyStickerNote(stickerEntries, entry.id, {});
    // 直接改 desc（保留本地认知）
    const idx = (updated.entries || []).findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      updated.entries[idx] = { ...updated.entries[idx], desc: cleanRemark, updatedAt: new Date().toISOString() };
    }
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return stickerEntries.find((e) => e.id === entry.id) || null;
  }

  // 收藏聊天里的一张表情（add_custom_face），并按 AI 看到的含义写简短备注（modify_custom_face）。
  async function collectStickerV2(key, messageRef, remark, note = '') {
    const assertSendAllowed = captureSendGuard(key);
    const st = getSocialV2State(key);
    const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === String(messageRef) || (m.messageId && String(m.messageId) === String(messageRef))));
    if (!found) throw new Error('找不到这条消息，请确认 messageId/seq 有效且属于当前会话');
    if (found.isSelf) throw new Error('不能收藏自己发的表情，只能收藏群友发的');
    const mediaList = Array.isArray(found.media) ? found.media : [];
    if (!mediaList.length) throw new Error('这条消息没有可收藏的图片/表情');
    const media = mediaList[0];
    let file = '';
    if (media?.kind === 'image') {
      // 优先取图片字节转 base64，避免 SnowLuma 直接下载聊天图片 URL 失败（带签名/防盗链）。
      // 严禁把消息里的原始 media.url / media.file 直接交给 OneBot 去下载：那会绕过 SSRF/本地文件防护。
      const img = await fetchOneBotImage(media);
      if (img?.buffer) {
        file = 'base64://' + img.buffer.toString('base64');
      } else {
        throw new Error('无法安全获取该图片字节，已拒绝收藏');
      }
    } else if (media?.kind === 'face') {
      const face = await fetchFaceMedia(media);
      if (face?.buffer) file = 'base64://' + face.buffer.toString('base64');
    }
    if (!file) throw new Error('无法获取该表情的图片源');
    assertSendAllowed();
    const addRes = await bot.request('add_custom_face', { file });
    if (!addRes || addRes.status !== 'ok' || addRes.retcode !== 0) {
      throw new Error(`add_custom_face 失败: ${addRes?.wording || addRes?.retcode || 'unknown'}`);
    }
    const emojiId = String(addRes.data?.emoji_id || '');
    if (!emojiId) throw new Error('add_custom_face 未返回 emoji_id');
    const maxRemarkChars = Math.max(1, Number(cfg.socialV2?.sticker?.collect?.maxRemarkChars) || 20);
    const cleanRemark = String(remark ?? '').trim().slice(0, maxRemarkChars);
    if (cleanRemark) {
      assertSendAllowed();
      const modRes = await bot.request('modify_custom_face', { emoji_id: emojiId, desc: cleanRemark });
      if (!modRes || modRes.status !== 'ok' || modRes.retcode !== 0) {
        log(`[sticker] 收藏成功但备注失败 ${emojiId}: ${modRes?.wording || modRes?.retcode || 'unknown'}`);
      }
    }
    // 强制刷新本地库，让刚收藏的表情立即可用。
    const synced = await syncStickerLibrary(true);
    const entry = findSticker(synced?.entries ?? stickerEntries, emojiId);
    // 收藏理由进“我的表情品味”画像；note 比 20 字备注长，单独存。
    let tasteLearned = null;
    try {
      if (stickerTasteStore && stickerTasteCfg().enabled !== false) {
        tasteLearned = stickerTasteStore.recordCollected(String(note ?? '').trim().slice(0, 160) || cleanRemark);
        stickerTasteStore.save();
      }
    } catch (error) {
      log(`[sticker] 表情品味记录失败（不影响收藏）：${error?.message ?? error}`);
    }
    return { emojiId, entry: entry || null, remark: cleanRemark, note: String(note ?? '').trim().slice(0, 160), tasteLearned };
  }

  function saveSlangStore() {
    if (!slangStoreWritable) {
      log('⚠️ 黑话库处于只读降级状态（启动时加载失败），本次改动不落盘');
      return;
    }
    try {
      const result = saveSlang(SLANG_FILE, slangEntries);
      if (result?.dropped > 0) {
        slangEntries = result.entries;
        log(`黑话库超过 ${SLANG_MAX_ENTRIES} 条上限，已按「已确认优先」丢弃 ${result.dropped} 条最不活跃的词条`);
      }
    } catch (error) { log('保存黑话库失败:', error?.message ?? error); }
  }

  function queueSlangTask(fn) {
    slangTaskChain = slangTaskChain.then(fn).catch((error) => log('黑话学习任务异常:', error?.message ?? error));
    return slangTaskChain;
  }

  async function ensureSlangLearnerSession() {
    const preset = resolvePresetName(cfg.slang?.learnerPreset || cfg.agentPreset, { strict: true });
    if (!preset) throw new Error('黑话学习缺少已验证的安全 preset，拒绝创建或复用会话');
    const saved = readJsonSafe(SLANG_SESSION_FILE, null);
    // 旧记录没有 preset 元数据，无法证明其权限，必须重新创建。
    if (saved?.preset !== preset) invalidateSlangLearnerSession();
    if (slangLearnerSessionId) {
      learnerSessions.add(slangLearnerSessionId);
      api.events.follow(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    if (saved?.sessionId && saved.preset === preset) {
      slangLearnerSessionId = String(saved.sessionId);
      learnerSessions.add(slangLearnerSessionId);
      api.events.follow(slangLearnerSessionId);
      await ensureChatModel(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    const dir = path.join(STATE_DIR, 'slang-agent');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'slang workspace.create');
    const workspaceTitle = cfg.slang?.workspaceTitle || 'QQ 黑话学习';
    if (wsValue.created && workspaceTitle) {
      try { await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: workspaceTitle }); } catch {}
    }
    const params = { workspaceId: wsValue.workspace.workspaceId };
    params.agentPreset = preset;
    const value = unwrap(await api.sessions.create(params), 'slang session.create');
    slangLearnerSessionId = value.sessionId;
    learnerSessions.add(slangLearnerSessionId);
    api.events.follow(slangLearnerSessionId);
    await ensureChatModel(slangLearnerSessionId);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    atomicWriteJson(SLANG_SESSION_FILE, { sessionId: slangLearnerSessionId, preset });
    log(`黑话学习会话已创建：${slangLearnerSessionId}`);
    return slangLearnerSessionId;
  }

  function invalidateSlangLearnerSession() {
    // 如果在途任务仍在使用旧会话，先保留 learnerSessions 以便事件继续被消费；
    // 没有等待/收集中的旧会话才从集合移除。
    const oldId = slangLearnerSessionId;
    slangLearnerSessionId = null;
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) {
      learnerSessions.delete(oldId);
    }
    try { fs.unlinkSync(SLANG_SESSION_FILE); } catch {}
  }

  function waitLearnerTurn(sessionId, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const arr = learnerWaiters.get(sessionId) ?? [];
        const idx = arr.findIndex((w) => w.timer === timer);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) learnerWaiters.delete(sessionId);
        reject(new Error(`等待学习会话 turn 超时(${timeoutMs}ms)`));
      }, timeoutMs);
      const waiter = { resolve, reject, timer };
      const arr = learnerWaiters.get(sessionId) ?? [];
      arr.push(waiter);
      learnerWaiters.set(sessionId, arr);
    });
  }

  async function runSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;

    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      log(`黑话学习会话创建失败 (${key}):`, error?.message ?? error);
      return;
    }

    const promptText = buildExtractionPrompt(messages);
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        log(`黑话提取被拒 (${key}): ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const items = parseExtractionJson(output);
      if (!items.length) {
        log(`黑话提取：${key} 未发现候选`);
        const win = slangWindows.get(key) ?? [];
        slangWindows.set(key, win.slice(messages.length));
        return;
      }
      let added = 0;
      let updated = 0;
      const researchCandidates = [];
      const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
      const seenContents = new Set();
      for (const item of items) {
        if (seenContents.has(item.content)) continue;
        seenContents.add(item.content);
        const idx = Number(item.source_id) - 1;
        const src = Number.isInteger(idx) && idx >= 0 && idx < messages.length ? messages[idx] : null;
        const evidence = src ? [{ key, sender: src.sender, text: src.text, time: src.time }] : [];
        const result = upsertSlangEntry(slangEntries, item.content, { evidence, countIncrement: 1 });
        if (result.created) added += 1; else updated += 1;
        if (result.entry && result.entry.status === SLANG_STATUS.CANDIDATE && thresholds.includes(result.entry.count) && result.entry.count > result.entry.lastInferenceCount) {
          researchCandidates.push(result.entry);
        }
      }
      const win = slangWindows.get(key) ?? [];
      slangWindows.set(key, win.slice(messages.length));
      saveSlangStore();
      log(`黑话提取：${key} 新增 ${added} 条，更新 ${updated} 条`);
      if (researchCandidates.length && cfg.slang?.autoResearch !== false) {
        queueSlangTask(() => runSlangResearch(researchCandidates));
      }
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log(`黑话提取失败 (${key}):`, error?.message ?? error);
    }
  }

  async function runSlangResearch(candidates) {
    if (!candidates || !candidates.length) return;
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    // 过滤掉已经在研究队列里的候选，避免同一批被重复排队研究。
    const targets = candidates.filter((e) => e && !slangResearchingIds.has(e.id));
    if (!targets.length) return;
    for (const e of targets) slangResearchingIds.add(e.id);
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      for (const e of targets) slangResearchingIds.delete(e.id);
      log('黑话研究会话创建失败:', error?.message ?? error);
      return;
    }
    const promptText = buildResearchPrompt(targets);
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        log(`黑话研究被拒: ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const results = parseResearchJson(output);
      for (const r of results) {
        const entry = slangEntries.find((e) => e.content === r.content);
        if (!entry) continue;
        // 只有明确确认（confirmed: true）的结果才写入解释字段；
        // 不确定/未确认的结果保留原状，允许后续再次研究。
        if (r.confirmed !== true) {
          log(`黑话研究：${r.content} 未确认，保留候选待后续研究`);
          continue;
        }
        if (r.meaning) entry.meaning = r.meaning;
        if (r.usage) entry.usage = r.usage;
        if (r.example) entry.example = r.example;
        if (r.risk) entry.risk = r.risk;
        if (Array.isArray(r.sources) && r.sources.length) entry.sources = r.sources.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 10);
        entry.lastInferenceCount = entry.count;
        entry.updatedAt = new Date().toISOString();
      }
      saveSlangStore();
      log(`黑话研究：已更新 ${results.length} 条候选解释`);
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log('黑话研究失败:', error?.message ?? error);
    } finally {
      for (const e of targets) slangResearchingIds.delete(e.id);
    }
  }

  function maybeQueueSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    const cooldown = Number(cfg.slang?.extractCooldownMs ?? 300000);
    const last = slangExtractionCooldowns.get(key) ?? 0;
    if (Date.now() - last < cooldown) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;
    slangExtractionCooldowns.set(key, Date.now());
    queueSlangTask(() => runSlangExtraction(key));
  }

  // ── 自我学习 v1：从群聊提炼说话风格 / 参考例句 / 群友好感 ────────────────
  // 复用黑话学习的安全会话（qq-chat preset，无本地工具）与串行队列，避免并发挤占。
  function styleLearningConfig() {
    const lc = cfg.socialV2?.learning ?? {};
    return {
      enabled: lc.enabled !== false,
      minMessages: Math.max(10, Number(lc.minMessages) || 40),
      cooldownMs: Math.max(60 * 1000, Number(lc.cooldownMs) || 10 * 60 * 1000),
      maxInjectChars: Math.max(200, Number(lc.maxInjectChars) || 1200)
    };
  }

  /** 每个会话累计够 minMessages 条新对话、且过了冷却，就排队一次风格学习。 */
  function maybeQueueStyleLearning(key) {
    const lc = styleLearningConfig();
    if (!lc.enabled || !dshReady || socialV2.paused || currentMode !== 'reserved2') return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const delta = recent.length - (Number(st.lastLearnedCount) || 0);
    if (delta < lc.minMessages) return;
    if (st.lastLearnedAt && Date.now() - Number(st.lastLearnedAt) < lc.cooldownMs) return;
    st.lastLearnedAt = Date.now();
    st.lastLearnedCount = recent.length;
    saveSocialV2State();
    queueSlangTask(() => runStyleLearning(key));
    log(`风格学习：已排队 ${key}（新增 ${delta} 条对话）`);
  }

  async function runStyleLearning(key) {
    const lc = styleLearningConfig();
    if (!lc.enabled || !dshReady) return;
    const st = getSocialV2State(key);
    const messages = (Array.isArray(st.recentMessages) ? st.recentMessages : []).slice(-60);
    if (messages.length < Math.min(lc.minMessages, 20)) return;
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      log(`风格学习会话创建失败 (${key}):`, error?.message ?? error);
      return;
    }
    const knownNames = [...new Set([
      ...Object.keys(st.affection || {}),
      ...Object.keys(st.memberImpressions || {})
    ])];
    const promptText = buildStyleLearningPrompt({
      messages,
      knownStyle: st.styleNotes || [],
      knownAvoid: st.styleAvoid || [],
      knownNames
    });
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        log(`风格学习被拒 (${key}): ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const parsed = parseStyleLearningJson(output);
      const counts = applyStyleLearning(st, parsed);
      st.lastLearnedAt = Date.now();
      st.lastLearnedCount = (st.recentMessages || []).length;
      saveSocialV2State();
      log(`风格学习：${key} 新增 风格 ${counts.style} / 避免 ${counts.avoid} / 例句 ${counts.fewshot} / 关系 ${counts.affection} / 印象 ${counts.impressions}`);
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) invalidateSlangLearnerSession();
      log(`风格学习失败 (${key}):`, error?.message ?? error);
    }
  }

  // ── 记忆整理（consolidation）──────────────────────────────────────────────
  // 问题：memberImpressions[某人].traits 只增不减，涨到 10 条后 appendMemoryV2 直接不写，
  // 而注入进 prompt 的永远是那 10 条 —— 早期印象被永久占位，新印象进不来。
  // 做法：某人的标签攒够 minTraits 条，就丢给学习会话合并成 ≤maxTraits 条（只归纳、不新增事实）。
  // 复用黑话/风格学习的串行队列与无本地工具的学习会话，不挤占正常对话。
  function memoryConsolidationConfig() {
    const mc = cfg.socialV2?.memory ?? {};
    return {
      enabled: mc.consolidateEnabled !== false,
      minTraits: Math.max(4, Number(mc.consolidateMinTraits) || 7),
      maxTraits: Math.max(2, Math.min(8, Number(mc.consolidateMaxTraits) || 5)),
      cooldownMs: Math.max(30 * 60 * 1000, Number(mc.consolidateCooldownMs) || 6 * 60 * 60 * 1000),
      maxPerRun: Math.max(1, Math.min(5, Number(mc.consolidateMaxPerRun) || 2))
    };
  }

  function buildMemoryConsolidationPrompt({ target, traits, maxTraits }) {
    return [
      '你在整理一份「聊天记忆」：把同一个人身上重复、零碎的多条印象标签，合并成更少更准的几条。',
      '规则：',
      '1) 只做合并/去重/归纳，不能编造任何新信息，也不要加评价性或说教式结论。',
      '2) 尽量保留具体细节（在玩什么、在做什么、说话习惯、和你的关系、约定过的事）。',
      `3) 输出 ${maxTraits} 条以内，每条是短中文短语（不超过 30 字），彼此不重复。`,
      '4) 只输出 JSON，不要解释、不要代码块围栏：{"traits":["...","..."]}',
      '',
      `对象：${target}`,
      '原始标签：',
      ...traits.map((t) => `- ${t}`)
    ].join('\n');
  }

  function parseMemoryConsolidationJson(text, maxTraits) {
    const data = extractJsonObject(text);
    const list = Array.isArray(data?.traits) ? data.traits : [];
    const out = [];
    for (const raw of list) {
      const line = String(raw ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 50);
      if (!line) continue;
      if (!out.includes(line)) out.push(line);
      if (out.length >= maxTraits) break;
    }
    return out;
  }

  /** 攒够标签的人排队做一次整理；同一会话默认 6 小时最多一次。 */
  function maybeQueueMemoryConsolidation(key) {
    const mc = memoryConsolidationConfig();
    if (!mc.enabled || !dshReady || socialV2.paused || currentMode !== 'reserved2') return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
    const names = Object.entries(impressions)
      .filter(([name, value]) => name && Array.isArray(value?.traits) && value.traits.length >= mc.minTraits)
      .map(([name]) => name)
      .slice(0, mc.maxPerRun);
    if (!names.length) return;
    if (st.lastMemoryConsolidatedAt && Date.now() - Number(st.lastMemoryConsolidatedAt) < mc.cooldownMs) return;
    st.lastMemoryConsolidatedAt = Date.now();
    saveSocialV2State();
    queueSlangTask(() => runMemoryConsolidation(key, names));
    log(`记忆整理：已排队 ${key}（${names.join('、')}）`);
  }

  async function runMemoryConsolidation(key, names) {
    const mc = memoryConsolidationConfig();
    if (!mc.enabled || !dshReady) return;
    const st = getSocialV2State(key);
    const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : null;
    if (!impressions || !Array.isArray(names) || !names.length) return;
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      log(`记忆整理会话创建失败 (${key}):`, error?.message ?? error);
      return;
    }
    let changed = 0;
    for (const name of names) {
      const entry = Object.prototype.hasOwnProperty.call(impressions, name) ? impressions[name] : null;
      if (!entry || !Array.isArray(entry.traits) || entry.traits.length < mc.minTraits) continue;
      try {
        const accepted = await api.sessions.prompt({
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: buildMemoryConsolidationPrompt({ target: name, traits: entry.traits.slice(0, 20), maxTraits: mc.maxTraits }) }]
        });
        if (!accepted.result.ok) {
          log(`记忆整理被拒 (${key}/${name}): ${accepted.result.error.code}: ${accepted.result.error.message}`);
          continue;
        }
        const output = await waitLearnerTurn(sessionId);
        const merged = parseMemoryConsolidationJson(output, mc.maxTraits);
        // 只有真的变少了才写回：模型偶尔会原样返回或只删一条，那就别动。
        if (!merged.length || merged.length >= entry.traits.length) continue;
        entry.traits = merged;
        entry.consolidatedAt = Date.now();
        changed += 1;
      } catch (error) {
        if (/会话|session|not found|404/i.test(String(error?.message ?? error))) invalidateSlangLearnerSession();
        log(`记忆整理失败 (${key}/${name}):`, error?.message ?? error);
        break;
      }
    }
    if (changed) {
      saveSocialV2State();
      log(`记忆整理：${key} 合并 ${changed} 人的印象标签`);
    }
  }

  // 黑话学习素材入口：群聊普通消息进入滚动窗口（命令/角色控制语不学；
  // 只学当前消息自己的文字，不学引用原文）。一代/二代共用。
  function feedSlangWindow(key, sender, plainContent) {
    if (cfg.slang?.enabled === false) return;
    if (!key || !plainContent || typeof plainContent !== 'string') return;
    const text = plainContent.trim();
    if (!text || text.startsWith('/')) return;
    if (/进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(text)) return;
    if (!slangWindows.has(key)) slangWindows.set(key, []);
    const win = slangWindows.get(key);
    win.push({ sender: String(sender || '未知'), text: truncateText(text, 200), time: Date.now() });
    if (win.length > 80) win.splice(0, win.length - 80);
    maybeQueueSlangExtraction(key);
  }

  // AI 提交黑话候选的限频：防止单个会话在短时间内刷大量候选。
  function allowSlangSubmit(key) {
    const now = Date.now();
    const arr = (slangSubmitTimes.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    const recentMinute = arr.filter((t) => now - t < 60 * 1000).length;
    const MAX_PER_MINUTE = 2;
    const MAX_PER_HOUR = 10;
    if (recentMinute >= MAX_PER_MINUTE || arr.length >= MAX_PER_HOUR) return false;
    arr.push(now);
    slangSubmitTimes.set(key, arr);
    return true;
  }

  // 返回给 AI 的“公开黑话条目”（只含安全展示字段，不泄露内部字段）。
  //
  // 刻意**不含 evidence**：证据行的形状是 `{ key, sender, text, time }`，
  // 其中 text 是提交该词条的那个会话里的消息片段、key 是那个会话的名字。
  // 黑话库是全群共享的，带上 evidence 就等于让 A 群的 AI 读到 B 群的会话名和原话。
  // 控制台要证据走 `GET /api/slang`（原始条目，含 evidence，仅控制台可达）。
  function publicSlangEntry(e) {
    return {
      id: e?.id ?? '',
      content: e?.content ?? '',
      meaning: e?.meaning ?? '',
      usage: e?.usage ?? '',
      example: e?.example ?? '',
      risk: e?.risk ?? '',
      status: e?.status ?? SLANG_STATUS.CANDIDATE,
      source: e?.source ?? 'ai',
      count: Number(e?.count) || 0,
      updatedAt: e?.updatedAt ?? ''
    };
  }

  // 已确认黑话的公开列表（按出现次数排序，最多 injectMax 条）。
  function confirmedSlangListV2() {
    const max = Math.max(1, Math.min(30, Number(cfg.slang?.injectMax) || 8));
    return slangEntries
      .filter((e) => e.status === SLANG_STATUS.CONFIRMED && e.content && e.meaning)
      .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
      .slice(0, max)
      .map(publicSlangEntry);
  }

  function withSlangContext(promptText) {
    const now = new Date();
    const timeLine = `【当前时间】${now.toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
    const parts = [timeLine];
    if (cfg.slang?.enabled !== false) {
      const block = buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8);
      if (block) parts.push(block);
    }
    return parts.join('\n\n') + '\n\n' + promptText;
  }

  // ── 黑话库 API 实现（内置控制台路由与宿主插件共用） ─────────────────────────────
  // 返回 { status, body }：内置路由直接 sendJson(body, status)，插件层
  // （src/plugins/slang/plugin.mjs）原样转发。逻辑与原路由体逐行等价；唯一的改动是
  // 「先算结果、后发响应」，这样两套入口改的永远是同一份内存 slangEntries。
  const SLANG_ALL_STATUSES = [SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED];

  function slangApiList(rawStatus) {
    const status = String(rawStatus ?? '').trim();
    const list = status ? slangEntries.filter((e) => e.status === status) : slangEntries;
    return { status: 200, body: { entries: list, config: cfg.slang, writable: slangStoreWritable } };
  }

  // 黑话库只读降级（启动时加载失败）：写操作一律 503，而不是「内存改了但没落盘」。
  // 旧实现靠路由层的 readonlyStore 白名单兜底，但 PATCH/DELETE 与插件层会绕过它。
  function slangReadonlyBlock() {
    if (slangStoreWritable) return null;
    return { status: 503, body: { ok: false, error: '黑话库当前只读（启动时加载失败），改动不会保存', writable: false } };
  }

  function slangApiAdd(body = {}) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const content = String(body.content ?? '').trim();
    if (!content) return { status: 400, body: { ok: false, error: '黑话内容不能为空' } };
    if (slangEntries.some((e) => e.content === content)) {
      return { status: 400, body: { ok: false, error: `黑话「${content}」已存在` } };
    }
    const entry = createSlangEntry({
      content,
      meaning: String(body.meaning ?? '').trim(),
      usage: String(body.usage ?? '').trim(),
      example: String(body.example ?? '').trim(),
      risk: String(body.risk ?? '').trim(),
      sources: Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean) : [],
      status: body.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
      source: 'manual',
      evidence: Array.isArray(body.evidence) ? body.evidence : []
    });
    slangEntries.push(entry);
    saveSlangStore();
    log(`控制台：新增黑话「${content}」`);
    return { status: 200, body: { ok: true, entry } };
  }

  function slangApiUpdate(id, body = {}) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const idx = slangEntries.findIndex((e) => e.id === id);
    if (idx < 0) return { status: 404, body: { ok: false, error: '黑话不存在' } };
    const entry = { ...slangEntries[idx] };
    if (body.content !== undefined) entry.content = String(body.content ?? '').trim();
    if (body.content !== undefined && slangEntries.some((e) => e.id !== id && e.content === entry.content)) {
      return { status: 400, body: { ok: false, error: `黑话「${entry.content}」已存在` } };
    }
    if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
    if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
    if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
    if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
    if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
    if (body.status !== undefined && SLANG_ALL_STATUSES.includes(body.status)) entry.status = body.status;
    if (!entry.content) return { status: 400, body: { ok: false, error: '黑话内容不能为空' } };
    entry.updatedAt = new Date().toISOString();
    slangEntries[idx] = entry;
    saveSlangStore();
    log(`控制台：更新黑话「${entry.content}」`);
    return { status: 200, body: { ok: true, entry } };
  }

  function slangApiConfirm(id, body = {}) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const idx = slangEntries.findIndex((e) => e.id === id);
    if (idx < 0) return { status: 404, body: { ok: false, error: '黑话不存在' } };
    const entry = slangEntries[idx];
    if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
    if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
    if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
    if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
    if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
    if (!entry.meaning) {
      return { status: 400, body: { ok: false, error: '请先填写含义再确认，否则不会注入 AI 上下文' } };
    }
    entry.status = SLANG_STATUS.CONFIRMED;
    entry.updatedAt = new Date().toISOString();
    saveSlangStore();
    log(`控制台：确认黑话「${entry.content}」`);
    return { status: 200, body: { ok: true, entry } };
  }

  function slangApiReject(id) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const idx = slangEntries.findIndex((e) => e.id === id);
    if (idx < 0) return { status: 404, body: { ok: false, error: '黑话不存在' } };
    const entry = slangEntries[idx];
    entry.status = SLANG_STATUS.REJECTED;
    entry.updatedAt = new Date().toISOString();
    saveSlangStore();
    log(`控制台：拒绝黑话「${entry.content}」`);
    return { status: 200, body: { ok: true, entry } };
  }

  function slangApiRemove(id) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const idx = slangEntries.findIndex((e) => e.id === id);
    if (idx < 0) return { status: 404, body: { ok: false, error: '黑话不存在' } };
    const [removed] = slangEntries.splice(idx, 1);
    saveSlangStore();
    log(`控制台：删除黑话「${removed.content}」`);
    return { status: 200, body: { ok: true, removed } };
  }

  function slangApiBatchDelete(body = {}) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    const status = String(body.status ?? '').trim();
    if (ids.length) {
      const idSet = new Set(ids);
      const before = slangEntries.length;
      slangEntries = slangEntries.filter((e) => !idSet.has(e.id));
      const removedCount = before - slangEntries.length;
      if (!removedCount) return { status: 404, body: { ok: false, error: '没有匹配到要删除的黑话' } };
      saveSlangStore();
      log(`控制台：批量删除黑话 ${removedCount} 条`);
      return { status: 200, body: { ok: true, removedCount } };
    }
    if (status && !SLANG_ALL_STATUSES.includes(status)) {
      return { status: 400, body: { ok: false, error: `无效的 status：${status}` } };
    }
    if (!status) return { status: 400, body: { ok: false, error: '请提供 ids 或 status' } };
    const removedCount = slangEntries.filter((e) => e.status === status).length;
    slangEntries = slangEntries.filter((e) => e.status !== status);
    saveSlangStore();
    log(`控制台：批量删除黑话 ${removedCount} 条（${status}）`);
    return { status: 200, body: { ok: true, removedCount } };
  }

  function slangApiBatchConfirm(body = {}) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) return { status: 400, body: { ok: false, error: '请选择要确认的黑话' } };
    let confirmedCount = 0;
    let skippedCount = 0;
    const skipped = [];
    for (const id of ids) {
      const idx = slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { skippedCount++; skipped.push({ id, reason: '不存在' }); continue; }
      const entry = slangEntries[idx];
      if (entry.status !== SLANG_STATUS.CANDIDATE) { skippedCount++; skipped.push({ id, content: entry.content, reason: '不是候选' }); continue; }
      if (!entry.meaning || !String(entry.meaning).trim()) { skippedCount++; skipped.push({ id, content: entry.content, reason: '缺少含义' }); continue; }
      entry.status = SLANG_STATUS.CONFIRMED;
      entry.updatedAt = new Date().toISOString();
      confirmedCount++;
    }
    if (confirmedCount) saveSlangStore();
    log(`控制台：批量确认黑话 ${confirmedCount} 条，跳过 ${skippedCount} 条`);
    return { status: 200, body: { ok: true, confirmedCount, skippedCount, skipped: skipped.slice(0, 20) } };
  }

  function slangApiBatchReject(body = {}) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) return { status: 400, body: { ok: false, error: '请选择要拒绝的黑话' } };
    let rejectedCount = 0;
    for (const id of ids) {
      const idx = slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) continue;
      const entry = slangEntries[idx];
      if (entry.status === SLANG_STATUS.REJECTED) continue;
      entry.status = SLANG_STATUS.REJECTED;
      entry.updatedAt = new Date().toISOString();
      rejectedCount++;
    }
    if (rejectedCount) saveSlangStore();
    log(`控制台：批量拒绝黑话 ${rejectedCount} 条`);
    return { status: 200, body: { ok: true, rejectedCount } };
  }

  function slangApiClear(body = {}) {
    const readonly = slangReadonlyBlock();
    if (readonly) return readonly;
    const status = String(body.status ?? '').trim();
    if (status && !SLANG_ALL_STATUSES.includes(status)) {
      return { status: 400, body: { ok: false, error: `无效的 status：${status}，仅支持 candidate/confirmed/rejected 或留空全部删除` } };
    }
    let removedCount = 0;
    if (status) {
      removedCount = slangEntries.filter((e) => e.status === status).length;
      slangEntries = slangEntries.filter((e) => e.status !== status);
    } else {
      removedCount = slangEntries.length;
      slangEntries = [];
      // 清空所有时同步清掉待提取窗口和冷却，避免“删了又回来”
      slangWindows.clear();
      slangExtractionCooldowns.clear();
      slangSubmitTimes.clear();
      slangResearchingIds.clear();
    }
    saveSlangStore();
    log(`控制台：清空黑话 ${removedCount} 条${status ? `（${status}）` : ''}`);
    return { status: 200, body: { ok: true, removedCount } };
  }

  function slangApiExtract(body = {}) {
    if (cfg.slang?.enabled === false) return { status: 400, body: { ok: false, error: '黑话学习已关闭（slang.enabled=false）' } };
    const key = String(body.key ?? '').trim();
    if (key && slangWindows.has(key)) {
      queueSlangTask(() => runSlangExtraction(key));
      return { status: 200, body: { ok: true, key } };
    }
    const firstKey = slangWindows.keys().next().value;
    if (!firstKey) return { status: 400, body: { ok: false, error: '当前没有可学习消息窗口' } };
    queueSlangTask(() => runSlangExtraction(firstKey));
    return { status: 200, body: { ok: true, key: firstKey } };
  }

  function slangApiResearch(body = {}) {
    if (cfg.slang?.enabled === false) return { status: 400, body: { ok: false, error: '黑话学习已关闭（slang.enabled=false）' } };
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    const candidates = ids.length
      ? slangEntries.filter((e) => ids.includes(e.id) && e.status === SLANG_STATUS.CANDIDATE)
      : slangEntries.filter((e) => e.status === SLANG_STATUS.CANDIDATE);
    if (!candidates.length) return { status: 400, body: { ok: false, error: '没有可研究的候选黑话' } };
    queueSlangTask(() => runSlangResearch(candidates));
    return { status: 200, body: { ok: true, count: candidates.length } };
  }

  function slangApiConfig(body = {}) {
    const oldPreset = cfg.slang?.learnerPreset;
    const oldWorkspaceTitle = cfg.slang?.workspaceTitle;
    const configFile = path.join(ROOT, 'config.json');
    const file = readConfigObject(configFile);
    const merged = { ...(file.slang ?? {}), ...body };
    if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
    else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
    if (merged.extractMinMessages !== undefined) merged.extractMinMessages = Math.max(1, Math.round(Number(merged.extractMinMessages) || 1));
    if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
    if (merged.injectMax !== undefined) merged.injectMax = Math.min(30, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
    if (merged.autoResearch !== undefined) merged.autoResearch = merged.autoResearch === true;
    if (merged.learnerPreset !== undefined) merged.learnerPreset = String(merged.learnerPreset ?? '').trim();
    if (merged.workspaceTitle !== undefined) merged.workspaceTitle = String(merged.workspaceTitle ?? '').trim() || 'QQ 黑话学习';
    if (body.inferenceThresholds !== undefined) {
      const raw = Array.isArray(body.inferenceThresholds)
        ? body.inferenceThresholds
        : String(body.inferenceThresholds).split(/[,，\s]+/);
      merged.inferenceThresholds = [...new Set(raw.map((n) => Math.max(1, Math.round(Number(n) || 1))))].sort((a, b) => a - b);
      if (!merged.inferenceThresholds.length) merged.inferenceThresholds = [2, 4, 8];
    }
    file.slang = merged;
    atomicWriteJson(configFile, file);
    cfg.slang = { ...cfg.slang, ...merged };
    if (body.learnerPreset !== undefined && String(body.learnerPreset ?? '').trim() !== String(oldPreset ?? '')) {
      invalidateSlangLearnerSession();
      log('黑话学习 preset 已变更，已重置学习会话');
    } else if (body.workspaceTitle !== undefined && String(body.workspaceTitle ?? '').trim() !== String(oldWorkspaceTitle ?? '')) {
      invalidateSlangLearnerSession();
      log('黑话学习工作区名已变更，已重置学习会话');
    }
    log('控制台：黑话系统配置已更新');
    return { status: 200, body: { ok: true, config: cfg.slang } };
  }

  if (!cfg.allow.private.length && !cfg.allow.groups.length && cfg.allowAllWhenEmpty) {
    log('⚠️  白名单为空且 allowAllWhenEmpty=true：将转发所有私聊/群聊消息给 agent');
  } else if (!cfg.allow.private.length && !cfg.allow.groups.length) {
    // 否则这是一个「静默无响应」陷阱：消息全被丢弃，用户只看到 QQ 上毫无反应。
    log(`⚠️  白名单为空且 allowAllWhenEmpty=false：不会响应任何 QQ 消息。请在 config.json 填 allow.private / allow.groups，或在控制台 http://127.0.0.1:${cfg.consolePort} 填写白名单`);
  }
  // 未配置管理员 QQ 时，一串功能会「静默失灵」：审批永远无法被回答（agent 一直等到超时）、
  // 管理命令全部被拒、封闭 agent 模式实际不可达。这里在启动日志里说清楚，避免排查时误判。
  if (!cfg.ownerQQ) {
    log('⚠️  未配置 ownerQQ：审批/管理命令/封闭 agent 模式将全部不可用。请在 config.json 或控制台「访问与安全」页填写管理员 QQ');
  }
  if (cfg.socialV2?.voice?.allowAbsolutePath === true) {
    // 该开关曾经允许 AI 发送语音库之外的任意本机音频文件（prompt injection 可用来外发文件）。
    // 现在无论开关如何，AI 通道都只接受语音库内的文件；这里提示它已经不再放宽边界。
    log('ℹ️  socialV2.voice.allowAbsolutePath=true 已不再放宽 AI 通道：AI 发的语音始终只允许来自语音库（库外文件请用语音工具/CLI 发送）');
  }

  // DSH 侧
  const api = new NodeApiClient(cfg.dsh.baseUrl, undefined, {
    token: cfg.dsh.authToken,
    // true=用户在 config.json 里显式填的；false=从日志猜的。猜来的不优先于离线铸造。
    tokenExplicit: cfg.dsh.authTokenExplicit === true,
    header: cfg.dsh.authHeader,
    prefix: cfg.dsh.authPrefix,
    // 默认只允许把 launch token 交给回环地址；远程 DSH 需要显式 opt-in（见 dsh-client.ensureAuth）。
    allowRemote: cfg.dsh.allowRemote === true
  });
  // DSH 的模型目录 RPC：0.1.5 是 `session/modelCatalog`。**不能走基类门面**
  // `api.sessions.modelCatalog` —— 桥接钉住的 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2`
  // 的 sessions 门面里根本没有这个方法（只有 `models` → 已下线的 `session/models`），
  // 调用会抛 “api.sessions.modelCatalog is not a function”，让思考强度档位静默退回内置清单。
  // 这里直接用桥接自己覆写的 callUnary（它本来就是为「不依赖旧版客户端域方法」而存在的），
  // 并保留一次 `session/models` 回落以兼容更老的 DSH。
  const modelCatalogErrorLogged = new Set();
  async function fetchModelCatalog() {
    try {
      return await api.callUnary('session.modelCatalog', {});
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!/not.?found|unknown|unsupported|404|invalid server-response/i.test(message)) throw error;
      return api.callUnary('session.models', {});
    }
  }
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // sessionId：当前 turn 内 MCP 发送类工具至少成功一次
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：reserved2 turn 开始时间，用于判断是否“无行动”
  const toolCallNames = new Map(); // sessionId -> Map<callId, toolName>：用于结果日志关联工具名
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的发送类调用
  // reserved2 防“忘记设置唤醒条件”：key -> 当前是否等待 AI 处理唤醒回合 / 本回合已更新唤醒配置 / 连续未设置次数
  const pendingWakeKeys = new Set();
  // ── 模型传输层失败自动重试 ────────────────────────────────────────────
  // DSH 调模型时网络/代理抖一下，整回合会以 TRANSPORT 失败收场（实测 5~11 秒就断）。
  // 旧逻辑：记日志 + 往 QQ 发一条「agent 处理出错」，然后什么都不做 —— 用户等不到回复，
  // 只能靠下一次主动机会（可能半小时后）补上。这里对有未读、且是传输类失败的情况做
  // 有界重唤醒：30s、120s 各补一次；都失败才把错误告诉用户。
  const TRANSPORT_RETRY_DELAYS_MS = [30000, 120000];
  const transportRetryState = new Map(); // key -> { attempt, timer }

  function isTransportFailure(message) {
    return /transport failed|TRANSPORT/i.test(String(message ?? ''));
  }

  /** 当前模式是否支持补唤醒（只有 reserved2 有唤醒机制）。 */
  function canAutoRetryTransport() {
    return cfg.socialV2?.enabled !== false && !socialV2.paused && currentMode === 'reserved2';
  }

  function clearTransportRetry(key) {
    const st = transportRetryState.get(key);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    transportRetryState.delete(key);
  }

  /** 安排一次补唤醒；返回 true 表示已接管（调用方不要再发错误提示）。 */
  function scheduleTransportRetry(key) {
    const st = transportRetryState.get(key) ?? { attempt: 0, timer: null };
    const delay = TRANSPORT_RETRY_DELAYS_MS[st.attempt];
    if (delay == null) { transportRetryState.delete(key); return false; }
    st.attempt += 1;
    if (st.timer) clearTimeout(st.timer);
    const attempt = st.attempt;
    st.timer = setTimeout(() => {
      st.timer = null;
      // 等待期间消息可能已被别的回合处理掉，没必要再补一枪。
      const social = getSocialV2State(key);
      if (!Array.isArray(social.unread) || social.unread.length === 0) {
        log(`[reserved2] 传输失败重试前发现未读已清空，取消 ${key}`);
        transportRetryState.delete(key);
        return;
      }
      log(`[reserved2] 传输失败自动重试 ${key}（第 ${attempt} 次）`);
      appendActivity(`${key} 传输失败自动重试（第 ${attempt} 次）`);
      void sendWakePromptV2(key, 'transportRetry').catch((error) => log(`[reserved2] 传输失败重试唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.timer.unref?.();
    transportRetryState.set(key, st);
    log(`[reserved2] 传输失败，${Math.round(delay / 1000)}s 后自动重试 ${key}（第 ${attempt} 次）`);
    appendActivity(`${key} 传输失败，${Math.round(delay / 1000)}s 后自动重试（第 ${attempt} 次）`);
    return true;
  }
  // key -> 开始等待的时间戳（带租约）：正在执行 qq_wait_for_messages 长轮询的会话，防止同一会话并发挂起。
  // 存时间戳而不是单纯放进 Set，是因为 handler 中间任何异常都会跳过 finishWait ——
  // 那样这个 key 会被永远 429 掉（DSH 的 fetch 不会主动断开连接，req 'close' 也不会触发）。
  const activeWaits = new Map();
  /**
   * 单次等待的租约上限：正常等待最长 = timeout 预算 + 静默窗口 + 5s 余量，
   * 这里给足余量；超过就认为上一次是异常退出留下的残留，允许新的等待接管。
   */
  const ACTIVE_WAIT_LEASE_MS = 15 * 60 * 1000;
  /**
   * 回合判忙租约：只要 `turn/start` 的结束信号（turn/end）丢了，会话就会**永久**判忙，
   * 之后所有唤醒只进 pendingWakeReasons、QQ 上表现为「它不理我了」，只能重启（issue #11/#23/#26/#19）。
   * 正常回合 1~3 分钟，最长工具调用（DSH 的 toolCallTimeoutMs）≈12 分钟，15 分钟足以覆盖任何
   * **还活着**的回合。过期只是不再判忙：collector 本身保留，真回复照常 flush，只是允许新唤醒排队。
   */
  const TURN_BUSY_LEASE_MS = 15 * 60 * 1000;
  const turnLeaseNoted = new Set(); // 租约过期的日志去重（每个 session 只记一次）
  const pendingWakeLeaseTimers = new Map(); // key -> timeout：防止 accepted 但无 turn/end 的唤醒把 key 永久标记为 busy
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const wakeConfigMissCount = new Map();
  // key -> { at, manual }：上下文被压缩后待注入的中文记忆卡（每次压缩只提示一次）。
  // DSH 的自动压缩会把旧历史换成英文摘要并保留近期原文；这段提示只负责让模型
  // 别对群友暴露“摘要/压缩/记忆”，并优先依赖每轮重新注入的长期记忆接话。
  const compactionNotices = new Map();
  // key -> { at }：上一回合漏设唤醒配置的提醒。不单独开提醒回合，
  // 而是挂到下一次真实唤醒的 prompt 里；这样少一次“只提醒不聊天”的完整 turn。
  const wakeReminderNotices = new Map();
  // key -> { startedAt, lastAt, result }：P0-1 主动压缩的状态。
  // startedAt 非 0 表示 /compact 已发出但尚未收到 compaction/end；lastAt 用于冷却与健康面板。
  const contextCompaction = new Map();
  const reverse = new Map(); // sessionId -> conv key
  for (const [key, sessionId] of Object.entries(state.sessions)) reverse.set(sessionId, key);
  // 开发指令通道（`!!`）的会话挂在同一个 conv key 上但存在 state.devSessions 里；
  // 重启后必须把映射补回来，否则 dev 会话的 turn 事件会因为「没有 reverse 映射」被
  // pumpMux 当成陌生会话直接丢掉（用户看到的就是「指令发了没反应」）。
  for (const [key, entry] of Object.entries(state.devSessions ?? {})) {
    if (entry?.sessionId) reverse.set(entry.sessionId, key);
  }
  // 新版 DSH 事件流需要显式 follow；启动时为已持久化的 QQ 会话补上。
  for (const sessionId of Object.values(state.sessions)) api.events.follow(sessionId);
  for (const entry of Object.values(state.devSessions ?? {})) {
    if (entry?.sessionId) api.events.follow(entry.sessionId);
  }
  const sessionPromises = new Map(); // key -> create promise（防并发重复创建）
  const promptQueues = new Map(); // key -> { queue: [], running: false }：每个 QQ 会话串行投递 DSH prompt，保证 turn 顺序

  // ── Token 用量账本（控制台「令牌与花费」） ───────────────────────────────
  // 权威总量取 DSH 的 tokenUsage 投影（整条会话日志累计，含桥接启动前的历史），
  // 逐轮明细由 assistant/message 的 usage 折叠而来；花费在读取时按价目表折算。
  const priceTable = resolvePriceTable(cfg.pricing);
  const tokenLedger = createTokenLedger({
    file: TOKEN_USAGE_FILE,
    log: (...args) => log(...args),
    priceTable,
    // 会话 → QQ 会话归属：学习会话单独记账，其余未知会话归入「未归属」。
    resolveKey: (sessionId) => reverse.get(sessionId)
      ?? (learnerSessions.has(sessionId) || (slangLearnerSessionId && sessionId === slangLearnerSessionId)
        ? 'internal:黑话学习'
        : undefined)
  });

  /** sessionId -> 最近一次已知的实际模型。切换模型会让单价差好几倍，所以按会话记。 */
  const sessionModels = new Map();
  const nominalModel = () => cfg.dsh?.model || 'deepseek-flash';

  function rememberModel(sessionId, selection) {
    const model = selection?.model;
    if (typeof model === 'string' && model) {
      sessionModels.set(sessionId, { model, provider: selection?.provider });
    }
  }

  /** 摄入一条会话事件到 token 账本；任何异常都不能影响 QQ 主链路。 */
  function recordSessionUsage(sessionId, event) {
    try {
      if (event?.type === 'model/selection') rememberModel(sessionId, event.data);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestEvent({
        sessionId,
        event,
        model: event?.data?.usage?.model ?? known?.model,
        provider: event?.data?.provider ?? known?.provider
      });
    } catch (error) {
      log('token 账本：摄入事件失败', error?.message ?? error);
    }
  }

  /**
   * 处理会话开场快照：
   * 1. `projections.tokenUsage` 是**整条会话日志**的权威累计桶（含桥接启动前的历史）；
   * 2. `records` 是最近若干条历史事件，用来回填「逐轮花费」。
   * 重连时该帧会重新下发，账本内部按 (turn, step, retry) + seq 做幂等折叠，不会翻倍。
   */
  function recordSessionSnapshot(sessionId, snapshot) {
    try {
      if (!snapshot) return;
      const selection = snapshot.projections?.values?.modelSelection;
      rememberModel(sessionId, selection?.lastUsed ?? selection?.pending ?? null);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestBaseline({
        sessionId,
        projection: snapshot.projections,
        at: Date.now(),
        model: known?.model ?? nominalModel(),
        provider: known?.provider ?? cfg.dsh?.provider
      });
      tokenLedger.ingestSnapshotRecords({ sessionId, records: snapshot.records });
      rebuildInFlightCollector(sessionId, snapshot.records);
    } catch (error) {
      log('token 账本：处理会话快照失败', error?.message ?? error);
    }
  }

  /**
   * 重连后重建「断线时正在跑的那个回合」的 collector。
   *
   * 为什么必须有这一步：`pumpMux` 的 finally 会在断线时清空 `collectors`（否则重连后
   * 旧状态会让回复重复累加）。而重连时 DSH **只**通过开场快照重放历史 —— 快照被刻意
   * 排除在事件通道之外（否则历史回合会被当成新回合重复发送）。于是断线前发出的
   * `turn/start` 再也补不回来：重连后到达的 live `turn/end` 找不到对应回合，
   * `createTurnCollector.push()` 返回 null ⇒ **这一轮的回复被静默丢弃**（QQ 上没消息、
   * 日志里没记录、token 却照付）。
   *
   * 修法：只把「有 turn/start 但没有 turn/end」的回合重放进 collector ——
   * 这些正是断线那一刻仍在进行的回合。已结束的回合一律不喂，所以不会重复回复。
   */
  function rebuildInFlightCollector(sessionId, records) {
    if (!Array.isArray(records) || !records.length) return;
    const eventOf = (entry) => (entry?.type === 'event' ? entry.event : entry);
    const open = new Set();
    for (const entry of records) {
      const event = eventOf(entry);
      if (event?.type === 'turn/start') open.add(event.data?.turn);
      else if (event?.type === 'turn/end') open.delete(event.data?.turn);
    }
    if (!open.size) return;
    const collector = createTurnCollector();
    let restored = 0;
    for (const entry of records) {
      const event = eventOf(entry);
      // 只回放未结束回合的文本来源：turn/start 建立回合，assistant/message 累积文本。
      if (event?.type !== 'turn/start' && event?.type !== 'assistant/message') continue;
      if (!open.has(event.data?.turn)) continue;
      collector.push(event);
      restored += 1;
    }
    if (!restored) return;
    collectors.set(sessionId, collector);
    // 恢复出来的回合也必须带起始时间，否则租约对它无从生效 —— 这正是
    // 「DSH 重启后忙标记永不复位」的那条路径（issue #19）。不知道真实起点时按现在算：
    // 活着的回合会在 turn/end 清掉；真丢了的回合最多再忙一个租约期就自动解除。
    if (!v2TurnStartAt.has(sessionId)) v2TurnStartAt.set(sessionId, Date.now());
    log(`重连后恢复了进行中的回合（${sessionId}，turn ${[...open].join(',')}）`);
  }

  // 唤醒“防卡死”租约：正常应在 turn/end 时删除 pendingWakeKeys；若 DSH 接受了但一直没回合结束，
  // 30 分钟后强制解除 busy 标记，避免该会话永久无法被唤醒。
  function armPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      pendingWakeKeys.delete(key);
      pendingWakeLeaseTimers.delete(key);
    }, 30 * 60 * 1000);
    timer.unref?.();
    pendingWakeLeaseTimers.set(key, timer);
  }
  function disarmPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    pendingWakeLeaseTimers.delete(key);
  }
  function clearAllPendingWakeLeases() {
    for (const t of pendingWakeLeaseTimers.values()) clearTimeout(t);
    pendingWakeLeaseTimers.clear();
  }

  // DSH 可用性探活 + 重启容错队列：
  // DSH 重启期间收到的 QQ 消息先入队（不丢），DSH 恢复后按序补投。
  let dshReady = false;
  let dshCheckStarted = false;
  let snowlumaWatchStarted = false; // SnowLuma 上游健康探测只启动一次（见 startSnowlumaWatch）
  let stickerWarmupStarted = false; // 表情库预热等首次 SnowLuma open 后再跑，避免启动即撞 WebSocket 未就绪
  let stickerWarmupDone = false;
  // 初值先取磁盘：DSH 握手期间（首次 refreshMode 之前）就有会话回放/定时器恢复会读
  // currentMode。硬编码 'chat' 会让那几秒的按会话策略拿 chat 的 preset 去校验
  // simulation，必然失败并「退回全局默认」（启动日志里一次刷 4 条告警）。
  let currentMode = (() => {
    try {
      return normalizeModeInput(readJsonSafe(path.join(STATE_DIR, 'mode.json'), null)?.mode) ?? 'chat';
    } catch {
      return 'chat';
    }
  })(); // chat | closed-agent | reserved（仿真模式，由 DSH settings / state/mode.json 驱动）
  let lastMode = currentMode;
  // closed-agent 模式使用的 DSH agent preset：留空表示「用 DSH 自己声明的默认 preset」。
  // 旧版本这里硬编码 'router-standard'，但 DSH 0.1.5 已移除该 preset，硬编码会导致
  // 创建出的会话挂不上 preset，进而被 DSH 套上 standard（含本地工具）。
  let closedAgentPreset = '';
  // DSH 侧真实的 preset 清单与默认 preset：旧版本这里是硬编码的 'router-standard'，
  // 但 DSH 0.1.5 已不存在该 preset，硬编码会让 closed-agent 模式永远挂不上 preset。
  let dshPresetIds = [];        // 当前 DSH 可用的 preset id 列表（agentPresets/list）
  let dshDefaultPreset = '';    // DSH settings `agent-presets.default`，取不到时用列表里的 isDefault
  const queued = new Map(); // key -> { promptText }[]
  const queuedHintAt = new Map(); // key -> timestamp（冷却提示）
  const QUEUE_MAX = 50;
  const QUEUE_HINT_COOLDOWN_MS = 30_000;
  const queueRetries = new Map(); // key -> 连续补投失败次数（用于退避/暂停恢复）

  // reset 竞态导致 ensureSession 抛「会话创建期间已重置」时，把消息放回队列稍后重试。
  // 已在队列中的相同文本不重复入队。
  const enqueueForRetry = (key, promptText, opts = {}) => {
    const items = queued.get(key) ?? [];
    if (!items.some((it) => it.promptText === promptText)) {
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
    }
    queueRetries.delete(key); // 新消息入队视为新的机会，重置退避计数
    setTimeout(() => { flushQueue(); }, 3000);
  };

  // 从 DSH settings 读取桥接模式；命名空间未注册时回退本地 state/mode.json
  async function refreshMode() {
    try {
      const s = unwrap(await api.settings.describe({}), 'settings.describe');
      // DSH 的默认 preset（`agent-presets` 命名空间的 default）——closed-agent 的兜底值来源
      const presetNs = s.namespaces.find((n) => n.ns === 'agent-presets');
      const defaultPreset = settingFromDshNamespace(presetNs, 'default');
      if (typeof defaultPreset === 'string' && defaultPreset) {
        dshDefaultPreset = defaultPreset;
      }
      const ns = s.namespaces.find((n) => n.ns === 'qq-mode');
      // 规范化后再比较：`simulation` 也走这里（见 MODE_INPUT_ALIASES）。
      // 读取必须 user 层优先：DSH 0.2.0-rc.2 写完 settings 后同进程内 value 不更新，
      // 只读 value 会让控制台切的模式被 5 秒轮询改回去（issue #22）。
      const fromDsh = normalizeModeInput(settingFromDshNamespace(ns, 'mode'));
      if (fromDsh) {
        currentMode = fromDsh;
        // DSH 设置页也可配置管理员 QQ；**留空表示不覆盖 config.json**
        // （见 plugins/qq-mode-console 的 schema 描述）。这里必须显式判断空串：
        // normalizeOwnerQQ('') 返回 null，若照旧 `!== undefined` 就直接赋值，
        // 设置页每次轮询都会把 config.json 里的 ownerQQ 抹成 null —— 而 5 秒一次的
        // refreshMode 会让它「几秒后必然发生」，后果是 closed-agent 谁都不放行、
        // 审批/提问永远等不到管理员回答。
        const rawOwnerValue = settingFromDshNamespace(ns, 'ownerQQ');
        if (rawOwnerValue !== undefined) {
          const rawOwner = String(rawOwnerValue ?? '').trim();
          if (rawOwner) {
            try {
              cfg.ownerQQ = normalizeOwnerQQ(rawOwner);
            } catch (error) {
              log(`DSH settings ownerQQ 无效，已忽略: ${error?.message ?? error}`);
            }
          }
        }
        // DSH 的 qq-mode schema 只有 mode / ownerQQ 两个字段，没有 closedAgentPreset；
        // 该值仍以本地 state/mode.json 为准（用 typeof 判断，允许用空串显式清空），
        // 否则这里提前 return 会让控制台的 preset 下拉变成永远不生效的死设置。
        const localPreset = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
        if (typeof localPreset?.closedAgentPreset === 'string') {
          closedAgentPreset = localPreset.closedAgentPreset;
        }
        return;
      }
    } catch {}
    const local = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
    const fromLocal = local ? normalizeModeInput(local.mode) : null;
    if (fromLocal) currentMode = fromLocal;
    if (typeof local?.closedAgentPreset === 'string' && local.closedAgentPreset) {
      closedAgentPreset = local.closedAgentPreset;
    }
  }

  /** 拉取 DSH 当前可用的 agent preset 清单（供控制台下拉与 closed-agent 兜底使用）。 */
  async function refreshPresetList() {
    try {
      const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPresets.list');
      dshPresetIds = list.map((p) => String(p.id));
      if (!dshDefaultPreset) {
        const marked = list.find((p) => p.isDefault === true);
        if (marked) dshDefaultPreset = String(marked.id);
      }
    } catch (error) {
      log(`获取 DSH preset 列表失败：${error?.message ?? error}（会话将按配置的 preset 尝试创建）`);
    }
  }

  /** 当前模式是否允许该会话进入 */
  function modeAllowed(key, kind, id, cfg, mode) {
    if (mode === 'closed-agent') {
      // 封闭 agent 模式：仅 owner 私聊
      return key === `private:${String(cfg.ownerQQ ?? '')}`;
    }
    // chat / reserved / reserved2（仿真模式，暂同 chat 白名单）
    return allowed(kind, id, cfg);
  }

  /**
   * 解析一个 preset 名。
   *
   * strict=false（closed-agent，仅 owner 私聊）：名字不可用时回退到 DSH 默认 preset ——
   *   那里本来就用完整工具面，回退不构成提权。
   * strict=true（chat / reserved / reserved2，会话可能属于 QQ 群）：名字不可用时返回 ''，
   *   表示「没有可安全使用的 preset」，由调用方拒绝建会话（fail-closed）。
   *   **绝不能回退到 DSH 默认 preset（standard）**：standard 含 bash/文件读写等本地工具，
   *   一旦套在群聊会话上，群友即可驱动一个能操作本机的 agent（见 RULES.md「无本地工具」）。
   */
  function resolvePresetName(name, { strict = false } = {}) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return strict ? '' : (dshDefaultPreset || '');
    // DSH 可能接受未知 preset 并套用默认值；清单未知时也必须 fail-closed。
    if (dshPresetIds.length === 0) return strict ? '' : wanted;
    if (dshPresetIds.includes(wanted)) return wanted;
    log(`⚠️ preset "${wanted}" 不在 DSH 可用清单（${dshPresetIds.join(', ')}）中`);
    if (strict) {
      log(`⛔ 群聊/仿真会话缺少 preset "${wanted}"，拒绝回退到 DSH 默认 preset（会把本地工具暴露给 QQ 群）；请运行 node scripts/setup-dsh.mjs 并重启 DSH`);
      return '';
    }
    return dshDefaultPreset || '';
  }

  /** 当前模式下的会话预设；返回 undefined 表示「该模式下没有可安全使用的 preset」 */
  function modePreset(key, mode, cfg) {
    if (mode === 'closed-agent') {
      const chosen = resolvePresetName(closedAgentPreset);
      if (!chosen) log('⚠️ 无法确定 closed-agent 的 preset（DSH preset 清单未知），将按 DSH 默认 preset 建会话');
      return chosen || undefined;
    }
    // 二代仿真模式优先使用 socialV2.agentPreset；未配置时回退到默认聊天预设。
    // 非 closed-agent 一律 strict：宁可建不出会话，也不给群聊套上带本地工具的默认 preset。
    const wanted = mode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
    return resolvePresetName(wanted, { strict: true }) || undefined;
  }

  /** 判断一个会话 key 是否仍被当前模式/白名单允许（供唤醒调度与 HTTP 路由共用）。 */
  function isSessionAllowedInCurrentMode(key) {
    const m = /^(group|private):(\d+)$/.exec(key);
    if (!m) return false;
    return modeAllowed(key, m[1], Number(m[2]), cfg, currentMode);
  }

  function sessionPolicy(key) {
    // 指纹格式的兼容性由 sessionPolicyFingerprint() 独占负责（有单测）：
    // 没有会话级覆盖时必须是三元组，和历史 state/sessions.json 逐字节相同，
    // 否则下一条消息就会退役一个健康的 DSH 会话、把上下文全部丢掉。
    //
    // 会话级 model / reasoningEffort 不放进指纹：它们由 ensureChatModel() 在每回合
    // 直接 selectModel，不需要重建 DSH 会话。若把 override 塞进指纹，控制台里只改一下
    // effort 就会退役健康会话、清空上下文 —— 这是不可接受的副作用。
    // mode / preset 目前也还没有接入建会话（仍由进程级 currentMode 决定），
    // 等真正接线时再单独加指纹，别把「只改语气/模型」和「换 preset」混为一谈。
    return sessionPolicyFingerprint({
      mode: currentMode,
      preset: modePreset(key, currentMode, cfg),
      ownerQQ: cfg.ownerQQ ?? null,
      override: null,
    });
  }

  function isCurrentSession(key, sessionId) {
    return isSessionAllowedInCurrentMode(key) && state.sessions[key] === sessionId
      && state.sessionPolicies[key] === sessionPolicy(key);
  }
  /**
   * 把 state.sessions / state.devSessions 里映射的会话逐个「确保未归档」。
   *
   * 为什么需要：DSH 的 ArchivedSessionGate 会在 `agent/pre-step` 阶段直接 reject 已归档
   * 会话发起的步骤，整个回合以 `{kind:"blocked"}` 收口，模型一次都不会被调用 —— 既没有
   * 报错也没有文本，QQ 上就是「它不理我」。桥接的 sessions.json 一旦回滚到某个早就归档
   * 的会话，从这个 QQ 会话发来的每条消息都会被这样吞掉。
   *
   * `workspace/unarchiveSession` 对未归档会话是幂等 no-op（只返回当前归档列表），所以
   * 不需要先读归档清单，直接对每个映射会话调一次即可。
   */
  async function ensureMappedSessionsUnarchived(label = '启动自检') {
    const targets = [];
    for (const [key, sessionId] of Object.entries(state.sessions)) {
      if (typeof sessionId === 'string' && sessionId) targets.push([key, sessionId]);
    }
    for (const [key, entry] of Object.entries(state.devSessions ?? {})) {
      if (entry?.sessionId) targets.push([`${key}#dev`, entry.sessionId]);
    }
    if (targets.length === 0) return;
    let failures = 0;
    for (const [key, sessionId] of targets) {
      try {
        await withTimeout(
          api.callUnary('workspace.unarchiveSession', { sessionId }),
          DSH_CONTROL_TIMEOUT_MS,
          'unarchiveSession'
        );
      } catch (error) {
        failures += 1;
        log(`⚠️ ${label}：${key} 会话 ${sessionId} 解除归档失败：${error?.message ?? error}`);
      }
    }
    log(`${label}：已核对 ${targets.length} 个映射会话的归档状态（失败 ${failures} 个）`);
  }

  /** key -> 上次 blocked 自愈时间：同一会话连续 blocked 时避免反复补唤醒/刷屏。 */
  const blockedHealAt = new Map();
  const BLOCKED_HEAL_COOLDOWN_MS = 90 * 1000;

  /**
   * blocked 回合（DSH `agent/pre-step` 拒绝）的自愈。
   *
   * 最常见的原因是会话被归档：模型没被调用，那条消息也就永远等不到回复。
   * 处理顺序：①幂等解除归档，成功就补一次唤醒把这条消息答掉；②解不开就放弃这个上下文
   * （下一条消息自动开新会话）并明确告知管理员 —— 绝不能再静默。
   */
  async function healBlockedSession(key, sessionId, isFarewell) {
    if (isFarewell) {
      const st = socialState(key);
      if (st.phase === 'exiting') {
        st.phase = 'idle';
        st.activeDeadlineAt = 0;
        st.activeExitAt = 0;
        log(`社交模式：${key} 退场回合被拒，回到观望`);
      }
    }
    const now = Date.now();
    const last = blockedHealAt.get(key) ?? 0;
    if (now - last < BLOCKED_HEAL_COOLDOWN_MS) {
      log(`[自愈] ${key} 刚刚自愈过，跳过（${Math.ceil((BLOCKED_HEAL_COOLDOWN_MS - (now - last)) / 1000)}s 后可再试）`);
      return;
    }
    blockedHealAt.set(key, now);
    const sid = sessionId || state.sessions[key] || '';
    let healed = false;
    if (sid) {
      try {
        await withTimeout(api.callUnary('workspace.unarchiveSession', { sessionId: sid }), DSH_CONTROL_TIMEOUT_MS, 'unarchiveSession');
        healed = true;
      } catch (error) {
        log(`⚠️ [自愈] ${key} 解除归档失败：${error?.message ?? error}`);
      }
    }
    if (healed) {
      log(`[自愈] ${key} 会话 ${sid} 已解除归档，补一次唤醒把这条消息答掉`);
      appendActivity(`${key} 回合被归档门禁拒绝，已自动解除归档并补唤醒`);
      try {
        await sendWakePromptV2(key, 'blocked-heal');
      } catch (error) {
        log(`⚠️ [自愈] ${key} 补唤醒失败：${error?.message ?? error}`);
      }
      return;
    }
    // 解不开就只能换上下文：留着旧会话，之后的每条消息都会继续被门禁吞掉。
    log(`⚠️ [自愈] ${key} 会话 ${sid || '(无)'} 无法解除归档，改为重建上下文`);
    appendActivity(`${key} 会话归档无法解除，已重置上下文`);
    try {
      await sendToQQ(key, '⚠️ 我这边上下文卡住了（会话被归档且自动恢复失败），已自动重置。你再发一次就行。');
    } catch (error) {
      log(`⚠️ [自愈] ${key} 重置通知发送失败：${error?.message ?? error}`);
    }
    retireSession(key);
    saveState();
    if (sid) stopRetiredSessionWork(sid, key);
  }


  /**
   * 让 DSH 停下一个已经不再属于桥接的会话：先清队列再取消在途 turn，最后归档。
   * 拆出来是因为所有「撤销映射」的路径都必须做同样的事（retireSession / session-reset /
   * workspace-reset / reset，以及控制台的二代状态重置）—— 少一处就会留下
   * 「DSH 还在烧 token、桥接已经收不到也发不出」的静默黑洞。
   */
  function stopRetiredSessionWork(sessionId, key = '') {
    void (async () => {
      try { await withTimeout(api.stopSessionWork(sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
      catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；本地映射已撤销，请在 DSH 检查旧任务`); }
      try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); }
      catch (error) { log(`归档失效会话失败 ${key}: ${error?.message ?? error}`); }
    })();
  }

  /**
   * 清掉「按会话 key 记账」的内存态。
   *
   * 为什么单独抽出来：这些 Map/Set 分散在文件各处，退役路径（retireSession）、
   * 手动重置（/api/session/reset、/reset、workspace reset）、二代状态重置
   * 各自只清了其中一部分 —— 于是「哪个 key 清哪个不清」完全靠人记。
   * 结果是有界但真实的慢性泄漏：被移出白名单的会话，其 lastSendFailed、
   * 限流时间戳会一直留在内存里。所有撤销会话映射的路径都必须调用这里。
   */
  function forgetConversationCaches(key) {
    lastSendFailed.delete(key);
    activeWaits.delete(key);
    queuedHintAt.delete(key);
    slangSubmitTimes.delete(key);
    feedbackTimes.delete(key);
    wakeConfigMissCount.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
  }

  // 空闲压缩的「等真正闲下来再检查」定时器（R5）。按 key 记账：同一会话只留一个待检查；
  // 新来信不改定时器本身，到点时按 lastIncomingAt 重算是否真的够空闲，不够就顺延。
  const idleCompactRetryTimers = new Map();

  function retireSession(key) {
    const sessionId = state.sessions[key];
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    // 按 key 记账的内存态在**有映射和无映射时都要清**：一条被移出白名单、
    // 但从未成功建过会话的 key 同样会留下限流时间戳与失败标记。
    forgetConversationCaches(key);
    if (!sessionId) return;
    reverse.delete(sessionId);
    collectors.delete(sessionId);
    sessionModels.delete(sessionId);
    modelAppliedSessions.delete(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    v2TurnStartAt.delete(sessionId);
    turnLeaseNoted.delete(sessionId);
    toolCallNames.delete(sessionId);
    social.silentTurns.delete(sessionId);
    social.exitingSessions.delete(sessionId);
    // 退役的会话要退订：否则 _desiredFollows 只增不减，每次重连都会为它重开一条
    // follow 流并重发一整份历史快照（内存与重连延迟都随会话数线性增长）。
    api.events.forget?.(sessionId);
    const entry = pending.get(key);
    if (entry) { clearTimeout(entry.timer); void cancelPendingEntry(entry).catch(() => {}); }
    pending.delete(key);
    clearSocialV2Timers(key);
    cancelSocialTimers(key);
    const idleTimer = idleCompactRetryTimers.get(key);
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleCompactRetryTimers.delete(key);
    }
    disarmPendingWakeLease(key);
    pendingWakeKeys.delete(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      // 保留旧 token 在脱敏集合中，但撤销它的调用权限。
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      st.bootstrapSent = false;
      st.modelSeenSeqs = new Set();
    }
    saveState();
    saveSocialV2State();
    stopRetiredSessionWork(sessionId, key);
    log(`会话权限已变化，停用旧映射 ${key} -> ${sessionId}`);
  }

  function reconcileSessionPolicies() {
    // DSH preset 清单未知时**绝不能**做退役判定。
    //
    // 为什么：`sessionPolicy()` 包含 `modePreset()` 的结果，而 `modePreset()` 依赖
    // `dshPresetIds`（来自 DSH 的 `agentPresets/list`）。启动瞬间或一次瞬时失败时
    // 这个清单可能是空的，`resolvePresetName(strict)` 于是返回 ''，算出来的策略就变成
    // `["reserved2","",null]` —— 与已存的 `["reserved2","qq-chat-v2",null]` 不等，
    // 于是**所有** QQ 会话在这一个 tick 里被集体退役：DSH 会话被停掉归档、agentToken 轮换、
    // 映射删除，每个群的上下文全丢，日志里只有一句「会话权限已变化」。
    // 一次网络抖动换来全体失忆，代价完全不成比例。清单为空时宁可不判定，等下一轮。
    if (dshPresetIds.length === 0) return;
    for (const [key, sessionId] of Object.entries(state.sessions)) {
      if (!isCurrentSession(key, sessionId)) retireSession(key);
    }
  }

  let flushingQueue = false;
  let flushQueueAgain = false;
  const flushQueue = async () => {
    // 尾沿重跑：单飞锁只是「别并发跑」，不能把后来的请求直接丢掉。
    // 旧写法在 flush 正在 await 时（一次失败可能卡上 60 秒）把重试定时器的调用直接 return，
    // 于是**再也没有人重新排一次 flush**，队列里的消息会一直躺到下次收到新消息为止。
    if (flushingQueue) { flushQueueAgain = true; return; }
    flushingQueue = true;
    try {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [key, items] of entries) {
        let sent = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          try {
            const [kind, idStr] = key.split(':');
            const id = Number(idStr);
            if (!modeAllowed(key, kind, id, cfg, currentMode)) {
              log(`补投跳过未授权会话 ${key}（当前模式 ${currentMode}）`);
              continue;
            }
            const result = await deliverPrompt(key, item.promptText, { farewell: item.farewell, silent: item.silent, media: item.media ?? [], wakeReason: item.wakeReason });
            if (!result.ok) {
              log(`补投失败 ${key}: ${result.error || '未知错误'}`);
              failed += 1;
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              break;
            }
            queueRetries.delete(key);
            sent += 1;
          } catch (error) {
            log(`补投异常 ${key}: ${error?.message ?? error}`);
            failed += 1;
            // 当前项 + 剩余项整体放回，避免丢失；旧消息优先
            const rest = items.slice(i);
            const existing = queued.get(key) ?? [];
            queued.set(key, rest.concat(existing));
            break;
          }
        }
        log(`已补投 ${key}: 成功 ${sent} 条，失败 ${failed} 条`);
        if (failed > 0) {
          const retries = (queueRetries.get(key) ?? 0) + 1;
          queueRetries.set(key, retries);
          if (retries > 5) {
            log(`补投持续失败，暂停快速重试，队列保留 (${key})，60 秒后恢复一次`);
            setTimeout(() => {
              queueRetries.delete(key);
              flushQueue();
            }, 60000);
          } else {
            const delay = Math.min(3000 * Math.pow(2, retries - 1), 60000);
            setTimeout(() => { flushQueue(); }, delay);
          }
        }
      }
    } finally {
      flushingQueue = false;
      if (flushQueueAgain) {
        flushQueueAgain = false;
        // 队列里还有东西才继续；用 setTimeout 让出一次事件循环，避免同步递归。
        if (queued.size > 0) setTimeout(() => { flushQueue(); }, 200);
      }
    }
  };
  const checkDsh = async () => {
    let ok = false;
    try {
      await api.settings.describe({});
      ok = true;
    } catch {}
    if (ok) {
      await refreshMode();
      // DSH 起来后拉一次 preset 清单；DSH 重启（dshReady 由 false 变 true）时再拉一次。
      if (!dshReady || dshPresetIds.length === 0) {
        try { await refreshPresetList(); } catch {}
      }
      reconcileSessionPolicies();
      if (!dshReady) {
        dshReady = true;
        lastMode = currentMode;
        log(`DSH 已就绪（模式: ${currentMode}）`);
        if (currentMode === 'reserved2') {
          // 首次确定模式为 reserved2 后再恢复持久化的有限睡眠定时器，
          // 避免在 initial chat 模式下设置定时器导致 timeout 唤醒被模式守卫吞掉。
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          log('桥接模式已确定为 reserved2，恢复有限睡眠定时器');
        }
        // 启动自检：映射会话可能在 DSH 侧已被归档（sessions.json 回滚过就会这样）。
        // 归档会话会被 agent/pre-step 门禁直接拒绝，表现是「AI 不理人」却没有任何报错；
        // 必须在 flushQueue 补投之前做，否则补投的第一枪也会被门禁吃掉。
        try { await ensureMappedSessionsUnarchived(); } catch (error) { log(`⚠️ 启动自检异常：${error?.message ?? error}`); }
        try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }
        // DSH 恢复后，把离线期间攒下的黑话学习窗口补触发
        for (const key of [...slangWindows.keys()]) maybeQueueSlangExtraction(key);
      } else if (currentMode !== lastMode) {
        if (lastMode === 'reserved' && currentMode !== 'reserved') {
          cleanupSocialForModeChange();
          log('桥接模式已离开一代仿真模式，清理社交状态');
        }
        if (lastMode === 'reserved2' && currentMode !== 'reserved2') {
          clearAllSocialV2Timers();
          drainAllPromptQueues('模式切换，已取消排队中的投递');
          log('桥接模式已离开二代仿真模式，清理 reserved2 定时器与排队投递');
        }
        if (currentMode === 'reserved2' && lastMode !== 'reserved2') {
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          log('桥接模式已进入二代仿真模式，重建有限睡眠定时器');
        }
        log(`桥接模式已切换为: ${currentMode}`);
        lastMode = currentMode;
      }
    } else if (dshReady) {
      dshReady = false;
      log('⚠️ DSH 不可用（重启中？），QQ 消息将入队等待');
    }
  };
  function startDshWatch() {
    if (dshCheckStarted) return;
    dshCheckStarted = true;
    checkDsh();
    setInterval(checkDsh, 5000);
  }

  // ── SnowLuma 上游健康：**连上了 ≠ 收得到** ──────────────────────────────────
  //
  // 为什么必须有这一段（这是一个真实存在的、被误诊过的失败形态）：
  // SnowLuma 用原生组件（`native/snowluma-win32-x64.{dll,node}`）挂进 QQ 客户端进程
  // 才能拿到消息，它自己的日志里管这层叫 `[Hook]`。这层会退化：
  //     WARN [Hook] receive path stale: ... silentFor=136193ms; reporting good=false
  // 而 **SnowLuma 进程与它的 OneBot WebSocket 都还活着**。于是桥接这边一切正常：
  // WebSocket 是通的、`bot.on('open')` 打过「SnowLuma 已连接」，控制台没有任何异常，
  // 但群里一条消息都不来 —— 运维看到的现象是「接了但没反应」，而**没有任何证据指向
  // SnowLuma 的 hook**，于是被报成「qq-bridge 注入失败」。
  //
  // 桥接本身**不可能**造成这种失败：它没有任何原生/注入面（依赖全纯 JS，源码里
  // 没有 .dll/.node/FFI/进程注入），也不启动、不控制 SnowLuma 与 QQ。它能做、也应该做的
  // 是**把这个失败变得可诊断**。
  //
  // 信号从哪来（**两处都实测核对过 SnowLuma 1.14.9 的运行时源码，别凭直觉改**）：
  //
  //   ① **心跳载荷里的 `status.good`** —— 权威信号，且是免费的。
  //      SnowLuma 每 30s 由**自己的定时器无条件**发一个 heartbeat
  //      （`index.mjs` 的 `HEARTBEAT_INTERVAL = 3e4` / `startHeartbeat()`），
  //      载荷里带 `status: { online, good: online && bridge.receiveHealthy }`。
  //      `receiveHealthy` 是它**对「QQ → hook → 我」这条接收链路**的自评，
  //      静默约 105s 就翻 false。所以：读心跳里的 good 就等于拿到了 hook 的健康度。
  //      ⚠️ 注意它**不经过** QQ 事件流水线 —— 心跳是本地生成的，所以"没有事件包"
  //      **不能**用来判断 hook 死活（见下方 ② 的措辞）。
  //
  //   ② `get_status` 的 `good`/`online` —— 与 ① 同源，用于①长期收不到时的兜底轮询。
  //      ⚠️ **不要用 `get_login_info` 取 good**：它只返回 `{ user_id, nickname }`。
  //      取错字段不会报错（SDK 只校验 status/retcode 信封，不校验 data 载荷），
  //      good 会永远停在 null —— 本文件第一版就是这么写的，等于权威信号整条是死代码。
  //      `src/mcp-snowluma-safe.js` 的 snowluma_status 工具是对的取法（get_login_info
  //      拿昵称 + get_status 拿 online/good），可对照。
  //
  //   ③ `bot_status`（账号会话上下线）—— SnowLuma 1.14.17 起才有，老运行时永不触发，
  //      所以只是加分项，不能作为唯一依据。
  //
  //   ④ 「距最近一个事件包的时长」—— 只能证明**SnowLuma 进程与 WS 链路还活着**，
  //      **不能**证明 hook 收得到 QQ 数据（心跳会一直来）。所以它只作为兜底提示，
  //      阈值取很宽，措辞必须留余地。
  const SNOWLUMA_STATUS_POLL_MS = 60_000;
  const SNOWLUMA_SILENCE_WARN_MS = Math.max(60_000, Number(cfg.snowluma?.silenceWarnMs) || 10 * 60_000);
  const snowlumaHealth = {
    lastPacketAt: 0,      // 最近一个来自 SnowLuma 的事件包（含 meta/心跳）
    lastPacketKind: '',
    accountOnline: null,  // bot_status 的 online/offline（需要较新的 SnowLuma 运行时）
    good: null,           // 接收链路健康度：来自心跳 status.good / get_status.good
    goodSource: '',       // 'heartbeat' | 'get_status' —— 便于诊断"这条判断从哪来"
    goodError: '',
    goodCheckedAt: 0,
    degraded: false,      // 当前是否处于"已告警"状态（边沿触发，避免刷屏）
    reason: '',
  };

  /** 记录一次"上游还活着"的证据。任何来自 SnowLuma 的事件包都算（含心跳）。 */
  function noteUpstreamPacket(kind) {
    snowlumaHealth.lastPacketAt = Date.now();
    snowlumaHealth.lastPacketKind = String(kind ?? '');
  }

  /** 记下一次接收链路健康度。@param good - boolean；非布尔值忽略。 */
  function noteReceiveHealth(good, source) {
    if (typeof good !== 'boolean') return;
    snowlumaHealth.good = good;
    snowlumaHealth.goodSource = source;
    snowlumaHealth.goodError = '';
    snowlumaHealth.goodCheckedAt = Date.now();
  }

  /** 供 /api/status 与控制台使用的只读快照。 */
  function snowlumaHealthSnapshot() {
    const now = Date.now();
    const agoMs = snowlumaHealth.lastPacketAt ? now - snowlumaHealth.lastPacketAt : null;
    const silent = snowlumaHealth.lastPacketAt > 0 && agoMs > SNOWLUMA_SILENCE_WARN_MS;
    // 只有 SnowLuma **明确自报** good=false 才算"确认坏了"（接收链路）。
    // 「静默」只能说明连它的进程/WS 都没动静了 —— 那是**另一个**故障面，措辞必须分开。
    const confirmed = snowlumaHealth.good === false;
    let hint = null;
    if (confirmed) {
      hint = 'SnowLuma 自报接收链路异常（good=false）：它的 [Hook] 收不到 QQ 客户端的数据，'
        + '消息进不来。这不是桥接的问题。请查看 SnowLuma 的 logs/snowluma-*.log 里的 [Hook] 行'
        + '（receive path stale / process enumeration timed out），并考虑升级 SnowLuma。';
    } else if (silent) {
      hint = `已连接但 ${Math.round(agoMs / 60000)} 分钟没有收到任何事件包（连 30 秒一次的心跳都没有）。`
        + '这说明 SnowLuma 的 OneBot 服务/进程本身可能已经卡住或不在了，而不只是收不到 QQ 数据；'
        + '请直接查看 SnowLuma 的 logs/snowluma-*.log。';
    }
    return {
      // 只读 snowlumaHealth.connected（由 bot 的 open/close 维护），**不要**在这里引用
      // `bot`：它在本闭包里声明得晚得多（`const`，TDZ），一旦有人把本函数提前调用就会
      // 抛 "Cannot access 'bot' before initialization"。
      connected: snowlumaHealth.connected,
      accountOnline: snowlumaHealth.accountOnline,
      good: snowlumaHealth.good,
      goodSource: snowlumaHealth.goodSource || null,
      goodError: snowlumaHealth.goodError || null,
      lastPacketAgoMs: agoMs,
      lastPacketKind: snowlumaHealth.lastPacketKind || null,
      silent,
      degraded: confirmed || silent,
      hint,
    };
  }

  /** 边沿触发地告警/恢复，避免每轮探测都刷一行日志。 */
  function reportSnowlumaHealth() {
    const snap = snowlumaHealthSnapshot();
    if (snap.degraded && !snowlumaHealth.degraded) {
      snowlumaHealth.degraded = true;
      snowlumaHealth.reason = snap.hint ?? '';
      log(`⚠️ SnowLuma 上游不健康：${snap.hint}`);
      log('   这不是桥接的问题：桥接没有任何原生/注入面，也不控制 SnowLuma 或 QQ。');
      log('   排查：SnowLuma 的 logs/snowluma-*.log 里搜 [Hook]（看是否有 "receive path stale" 或 "process enumeration timed out"）。');
    } else if (!snap.degraded && snowlumaHealth.degraded) {
      snowlumaHealth.degraded = false;
      snowlumaHealth.reason = '';
      log('✅ SnowLuma 上游已恢复正常（good≠false 且事件包在流动）');
    }
  }

  /**
   * 问一次 SnowLuma 的 `get_status`：账号在不在线、它自评的接收链路是否健康。
   *
   * ⚠️ 必须用 `get_status` —— `get_login_info` 只返回 `{ user_id, nickname }`，
   *    从它身上取 good 会永远拿到 undefined（而且不会报错，见上方长注释）。
   *    这里只是**兜底轮询**：主路径是每 30 秒一次的心跳（免费，见 onEvent）。
   */
  async function pollSnowlumaStatus() {
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    try {
      const res = await fetch(`${httpUrl}/get_status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {}),
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok') {
        snowlumaHealth.goodError = `HTTP ${res.status}${body?.wording ? ` ${body.wording}` : ''}`;
      } else {
        noteReceiveHealth(body.data?.good, 'get_status');
        if (typeof body.data?.online === 'boolean') snowlumaHealth.accountOnline = body.data.online;
      }
    } catch (error) {
      snowlumaHealth.goodError = error?.message ?? String(error);
    }
    snowlumaHealth.goodCheckedAt = Date.now();
    reportSnowlumaHealth();
  }

  function startSnowlumaWatch() {
    if (snowlumaWatchStarted) return;
    snowlumaWatchStarted = true;
    // 首次延后一点，避免与启动时的连接/自愈抢时序
    setTimeout(() => { void pollSnowlumaStatus(); }, 5000);
    setInterval(() => { void pollSnowlumaStatus(); }, SNOWLUMA_STATUS_POLL_MS);
    // 边沿告警的兜底心跳：主信号（心跳 status.good）到达时会立刻评估，这里只防"心跳也没了"
    setInterval(reportSnowlumaHealth, 30_000);
  }

  // ── 本地控制台（独立 Web 面板，不依赖 DSH WebUI） ───────────────────────────
  // 模式/角色/静默状态都存 state/*.json，桥接即时感知；此服务只读写这些文件。
  function v2ToolEnabled(flag) {
    return cfg.socialV2?.tools?.[flag] !== false;
  }

  const healthErrorText = (error) => redactSensitiveText(String(error?.message ?? error ?? 'unknown')).slice(0, 240);
  // P0-1：空闲上下文压缩的入口定义在控制台闭包里（要用 compactContextV2 与上下文预算读数），
  // 而 pumpMux 的 turn/end 回调在另一个闭包里拿不到它；这里挂一个前向引用做转接，
  // 未装控制台时保持 null，调用处用可选链兜底（2026-10-24 修复 ReferenceError）。
  let compactIdleContextForTurnEnd = null;
  // R5：同一个闭包问题——「登记到期检查」和「立即按空闲语义检查一次」也在控制台闭包里，
  // turn/end 与测试都只能经这两个前向引用调用（未装控制台时保持 null）。
  let scheduleIdleContextCheckRef = null;
  let compactIdleContextCheckNowRef = null;

  function startConsoleServer() {
    // 插件层（可选）：异步装配，任何失败都只记日志，绝不影响控制台启动。
    // 契约见 src/plugin-host/CONTRACT.md。services 是宿主唯一能拿到桥接内部能力的通道：
    // 宿主不 import bridge.js，所以这里没列进去的东西，插件就拿不到。
    let pluginHost = null;
    const pluginHostReady = (async () => {
      try {
        const mod = await import('./plugin-host/index.mjs');
        pluginHost = await mod.createPluginHost({
          root: ROOT,
          stateDir: STATE_DIR,
          log,
          services: {
            reminderStore,
            tokenLedger,
            priceTable,
            // 黑话库：插件不直接碰 state/slang.json，只经这一层调 slangApi*（定义在
            // withSlangContext 之后）。提取/研究仍在主进程里跑，插件崩了只是管理面 503。
            slang: {
              list: slangApiList,
              add: slangApiAdd,
              update: slangApiUpdate,
              confirm: slangApiConfirm,
              reject: slangApiReject,
              remove: slangApiRemove,
              batchConfirm: slangApiBatchConfirm,
              batchReject: slangApiBatchReject,
              batchDelete: slangApiBatchDelete,
              clear: slangApiClear,
              extract: slangApiExtract,
              research: slangApiResearch,
              config: slangApiConfig
            },
            log
          },
        });
        const running = pluginHost.list().filter((p) => p.status === 'running').map((p) => p.id);
        log(`插件层已加载：${running.length ? running.join(', ') : '(无可运行插件)'}`);
      } catch (error) {
        // 测试环境会把 bridge.js 拷进临时目录跑 VM，这时插件目录不存在 —— 属于预期，只记一行。
        log('插件层未启用（不影响控制台）:', error?.stack ?? error?.message ?? error);
      }
    })();
    const port = cfg.consolePort ?? 3100;
    // 控制台鉴权：优先用 config.consoleToken，未配置则自动生成并持久化，不再默认无鉴权。
    // 使用 let 以便控制台内手动修改令牌后热更新。
    const configuredToken = String(cfg.consoleToken ?? '').trim();
    const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
    let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
    // 令牌必须非空才继续。下面鉴权处原来的写法是「令牌为空 ⇒ return true（放行）」，
    // 注释写着"启动时已自动生成并持久化"—— 等于承认那一行不可达，可它是一条**失败开放**的分支：
    // 一旦真的空了（写盘异常被吞、以后新增"关闭鉴权"之类的配置），控制台上那些
    // 改配置 / 发消息 / 读聊天记录的接口会变成完全免鉴权，而 Host 白名单只挡跨机访问、
    // 挡不住本机进程。这里改成失败关闭：宁可启动时报错，也不要静默开着一个无鉴权的管理 API。
    if (!consoleToken) throw new Error('控制台令牌为空：拒绝以无鉴权方式启动控制台 API');
    if (!tokenValid && configuredToken) log(`控制台 config.consoleToken 长度/字符不合法，已忽略并回退到自动生成令牌`);
    if (!configuredToken) log(`控制台未配置 consoleToken，已自动生成：${String(consoleToken).slice(0, 6)}…（完整值保存在 state/console-token）`);
    // 二代会话级隔离：MCP 工具调用时若带 x-agent-token，则必须匹配该会话的 agentToken。
    // 控制台/管理端请求不带此头，仍走 consoleToken 管理通道。
    //
    // 定长比较：会话令牌同样是凭据，`===` 会在首个不同字符处短路，本机进程理论上
    // 可用响应时延逐字节试探。与控制台令牌（见下方 timingSafeEqual）保持一致。
    const tokenEq = (a, b) => {
      if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
      const x = Buffer.from(a, 'utf8');
      const y = Buffer.from(b, 'utf8');
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    };
    const agentTokenOk = (key, token) => {
      const canonical = canonicalV2Key(key);
      const st = socialV2.conversations.get(canonical ?? key);
      return !!st && !!st.agentToken && tokenEq(token, st.agentToken);
    };
    /**
     * 令牌是否匹配**任意**一个活跃二代会话。
     *
     * 用途是集中式纵深防御（见下方 x-agent-call 关卡）：各端点自己那套
     * `if (x-agent-token && !agentTokenOk(key, token))` 把关的是「这个令牌能不能动这个
     * 会话」；这里把关的是「这到底是不是一次智能体调用」。两层都需要，因为前者在
     * 端点漏写时会整个失效。
     */
    const isLiveAgentToken = (token) => {
      if (typeof token !== 'string' || !token) return false;
      for (const st of socialV2.conversations.values()) {
        if (st?.agentToken && tokenEq(token, st.agentToken)) return true;
      }
      return false;
    };
    /**
     * 反向解析 agentToken → 会话 key（日记这类「不带 key 的会话级工具」用）。
     * 只返回第一个命中的 key：令牌本身是随机会话凭据，正常不会重复绑定。
     */
    const keyForAgentToken = (token) => {
      if (typeof token !== 'string' || !token) return '';
      for (const [key, st] of socialV2.conversations.entries()) {
        if (st?.agentToken && tokenEq(token, st.agentToken)) return key;
      }
      return '';
    };
    // 二代会话工具必须仍命中当前模式的白名单/准入；避免白名单移除后旧 agentToken 继续读状态。
    const v2SessionAllowed = isSessionAllowedInCurrentMode;

    // ── 健康快照：给控制台「概览」页一个能直接判断「现在卡在哪」的聚合视图 ──
    // 只读、只对本机控制台开放；不新增任何会改变会话状态的调用。
    // session/projections 是 DSH 的只读一元 RPC，返回 contextPressure/sessionStats；
    // 每个会话约 48KB，因此按 15 秒缓存，避免控制台轮询把 DSH 打满。
    const HEALTH_CONTEXT_TTL_MS = 15000;
    const HEALTH_LOG_TTL_MS = 30000;
    const healthContextCache = new Map();
    let healthLogCache = { at: 0, warnings: [], restarts: 0 };
    const healthNumber = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);

    async function readSessionContextHealth(sessionId) {
      const cached = healthContextCache.get(sessionId);
      if (cached && Date.now() - cached.at < HEALTH_CONTEXT_TTL_MS) return cached.data;
      if (!dshReady) return { error: 'DSH 未就绪' };
      let data;
      try {
        const response = await withTimeout(
          api.callUnary('session/projections', { sessionId }),
          2500,
          'session/projections'
        );
        if (!response.result?.ok) {
          const err = response.result?.error;
          throw new Error(err?.message || err?.code || 'session/projections 失败');
        }
        const value = response.result.value;
        if (!value) {
          data = { archived: true };
        } else {
          const values = value.values ?? {};
          const pressure = values.contextPressure ?? {};
          const breakdown = values.contextBreakdown ?? {};
          const stats = values.sessionStats ?? {};
          const pressureTokens = healthNumber(pressure.pressureTokens);
          const projectedTokens = healthNumber(pressure.projectedTokens) ?? pressureTokens;
          const contextWindow = healthNumber(pressure.contextWindow);
          data = {
            pressureTokens,
            projectedTokens,
            contextWindow,
            pct: pressureTokens != null && contextWindow
              ? Math.round((pressureTokens / contextWindow) * 1000) / 10
              : null,
            breakdown: {
              systemTokens: healthNumber(breakdown.systemTokens),
              toolsTokens: healthNumber(breakdown.toolsTokens),
              messageTokens: healthNumber(breakdown.messageTokens)
            },
            sessionStats: {
              turns: healthNumber(stats.turns),
              steps: healthNumber(stats.steps),
              llmMs: healthNumber(stats.llmMs),
              toolMs: healthNumber(stats.toolMs),
              ttftMs: healthNumber(stats.ttftMs)
            }
          };
        }
      } catch (error) {
        data = { error: healthErrorText(error) };
      }
      healthContextCache.set(sessionId, { at: Date.now(), data });
      return data;
    }

    // P0-1：按会话类型给上下文预算。主人私聊单独放宽到 600k（拍板值），
    // 其他私聊 400k、群 300k；预算低于 DSH 的 800k 自动压缩线，目的是提前压。
    function contextBudgetForV2(key) {
      const ctx = cfg.socialV2?.context ?? {};
      if (String(key) === `private:${String(cfg.ownerQQ ?? '')}`) {
        return Math.max(100000, Number(ctx.ownerBudget) || 600000);
      }
      if (String(key).startsWith('group:')) {
        return Math.max(100000, Number(ctx.groupBudget) || 300000);
      }
      return Math.max(100000, Number(ctx.privateBudget) || 400000);
    }

    function contextCompactionViewV2(key) {
      const rec = contextCompaction.get(key) ?? {};
      return {
        compacting: !!rec.startedAt,
        lastCompactionAt: Number(rec.lastAt) || null,
        lastCompactionResult: rec.result ?? null
      };
    }

    // 主动压缩：只发 DSH 的 /compact 命令，不直接改会话历史。
    // manual=true 允许绕过预算/冷却，但仍要求会话不忙；auto 只在空闲回合结束后调用。
    async function compactContextV2(key, opts = {}) {
      const manual = opts.manual === true;
      const ctxCfg = cfg.socialV2?.context ?? {};
      if (cfg.socialV2?.context?.enabled === false) return { ok: false, skipped: 'disabled' };
      if (currentMode !== 'reserved2' || socialV2.paused) return { ok: false, skipped: 'not-reserved2' };
      const sessionId = state.sessions?.[key];
      if (!sessionId) return { ok: false, status: 404, error: '该会话没有 DSH 会话映射' };
      const st = socialV2.conversations.get(key);
      if (isConversationBusyV2(key, st)) {
        return { ok: false, status: 409, error: '会话正忙，等这一轮结束再压缩' };
      }
      const now = Date.now();
      const prev = contextCompaction.get(key) ?? {};
      const timeoutMs = Math.max(10000, Number(ctxCfg.timeoutMs) || 120000);
      if (prev.startedAt && now - Number(prev.startedAt) < timeoutMs) {
        return { ok: false, status: 409, error: '上一次压缩还没结束' };
      }
      const cooldownMs = Math.max(60000, Number(ctxCfg.cooldownMs) || 10 * 60 * 1000);
      const autoCooldownMs = Math.max(cooldownMs, Number(ctxCfg.postCompactionCooldownMs) || 30 * 60 * 1000);
      if (!manual && now - Number(prev.lastAt || 0) < autoCooldownMs) {
        return { ok: false, skipped: 'cooldown' };
      }
      const idleMs = Math.max(60000, Number(ctxCfg.idleMs) || 5 * 60 * 1000);
      if (!manual && now - Number(st?.lastIncomingAt || 0) < idleMs) {
        return { ok: false, skipped: 'not-idle' };
      }
      const ctx = await readSessionContextHealth(sessionId);
      if (ctx?.error) return { ok: false, status: 503, error: ctx.error };
      if (ctx?.archived) return { ok: false, skipped: 'archived' };
      // 读取压力期间可能开始新回合、切换会话或有另一条压缩请求先行；发送前重新检查。
      if (cfg.socialV2?.context?.enabled === false) return { ok: false, skipped: 'disabled' };
      if (currentMode !== 'reserved2' || socialV2.paused) return { ok: false, skipped: 'not-reserved2' };
      if (state.sessions?.[key] !== sessionId) return { ok: false, skipped: 'session-changed' };
      if (!dshReady) {
        return { ok: false, status: 409, error: '会话状态已变化，请重新检查' };
      }
      if (isConversationBusyV2(key, socialV2.conversations.get(key))) {
        return { ok: false, status: 409, error: '会话正忙，等这一轮结束再压缩' };
      }
      const dispatchAt = Date.now();
      const latest = contextCompaction.get(key) ?? {};
      if (latest.startedAt && dispatchAt - Number(latest.startedAt) < timeoutMs) {
        return { ok: false, status: 409, error: '上一次压缩还没结束' };
      }
      if (!manual && dispatchAt - Number(latest.lastAt || 0) < autoCooldownMs) return { ok: false, skipped: 'cooldown' };
      if (!manual && dispatchAt - Number(socialV2.conversations.get(key)?.lastIncomingAt || 0) < idleMs) return { ok: false, skipped: 'not-idle' };
      const pressureTokens = Number(ctx?.pressureTokens);
      if (!Number.isFinite(pressureTokens)) return { ok: false, skipped: 'no-pressure' };
      const budgetTokens = contextBudgetForV2(key);
      if (!manual && pressureTokens < budgetTokens) return { ok: false, skipped: 'under-budget' };
      const reservation = { ...latest, startedAt: dispatchAt, result: 'running', commandId: null, completionUnverified: false };
      contextCompaction.set(key, reservation);
      log(`[上下文] ${key} 触发${manual ? '手动' : '空闲'}压缩：${pressureTokens}/${budgetTokens} tokens`);
      try {
        const response = await withTimeout(
          api.callUnary('commands.execute', {
            agentId: sessionId,
            line: '/compact',
            submittedAttachments: []
          }),
          timeoutMs,
          'commands.execute /compact'
        );
        if (!response.result?.ok) {
          const err = response.result?.error;
          throw new Error(err?.message || err?.code || 'commands.execute 失败');
        }
        const command = response.result.value;
        if (command?.result?.kind === 'error') {
          throw new Error(command.result.text || 'commands.execute 拒绝压缩');
        }
        // 命令受理不等于压缩完成；仅更新本次预占，不能覆盖先到的完成事件或超时后的新请求。
        if (contextCompaction.get(key) === reservation) {
          // 已知协议可返回 commandId；兼容无 ID 的返回，但不猜测完成事件属于哪次请求。
          reservation.commandId = typeof command?.commandId === 'string' && command.commandId ? command.commandId : null;
          reservation.lastAt = dispatchAt;
          reservation.result = reservation.commandId && !reservation.completionUnverified ? 'queued' : 'queued-unverified';
        }
        log(`[上下文] ${key} 已请求压缩，${reservation.result === 'queued-unverified' ? '完成事件无法关联，保留预占至超时' : '等待匹配的 compaction/end'}`);
        return { ok: true, queued: true, pressureTokens, budgetTokens };
      } catch (error) {
        const message = healthErrorText(error);
        if (contextCompaction.get(key) === reservation) {
          contextCompaction.set(key, { startedAt: 0, lastAt: dispatchAt, result: `error: ${message}` });
        }
        log(`[上下文] ${key} 压缩失败：${message}`);
        return { ok: false, status: 500, error: message };
      }
    }

    // R5（2026-10-24）：空闲压缩原来只在 turn/end 看一眼，而那时离上一条来信通常不到 5 分钟，
    // 直接 skipped: not-idle，之后就再也没有触发点 —— 于是「等会话真的冷下来再压缩」永远等不到。
    // 现在把「到达空闲门槛后的检查」登记成一次性定时器：到点重算是否够空闲（新来信会顺延），
    // 再核对会话映射/忙/排队，全都通过才真正压。忙的情况不排队，交给这一轮的 turn/end 重新登记。
    function idleCompactIdleMs() {
      return Math.max(60000, Number(cfg.socialV2?.context?.idleMs) || 5 * 60 * 1000);
    }

    function idleCompactReadyAt(key) {
      const st = socialV2.conversations.get(key);
      return Number(st?.lastIncomingAt || 0) + idleCompactIdleMs();
    }

    function scheduleIdleContextCheck(key, delayMs, why = '') {
      if (!key) return;
      if (cfg.socialV2?.context?.enabled === false) return;
      if (idleCompactRetryTimers.has(key)) return;
      const wait = Math.max(1000, Math.min(Number(delayMs) || 0, 30 * 60 * 1000));
      const timer = setTimeout(() => {
        idleCompactRetryTimers.delete(key);
        void (async () => {
          try {
            if (currentMode !== 'reserved2' || socialV2.paused) return;
            if (!socialV2.conversations.get(key)) return;
            const readyAt = idleCompactReadyAt(key);
            if (Date.now() < readyAt) {
              scheduleIdleContextCheck(key, readyAt - Date.now(), '期间又有来信，顺延');
              return;
            }
            // 到点也不要立刻压：可能刚开新回合、还在排队，或会话映射已经换了。
            if (isConversationBusyV2(key, socialV2.conversations.get(key))) return;
            const out = await compactContextV2(key, { manual: false });
            if (out?.skipped === 'not-idle') {
              const late = idleCompactReadyAt(key) - Date.now();
              if (late > 0) scheduleIdleContextCheck(key, late, '检查期间来信，再顺延');
            } else if (out?.status === 409) {
              // 「上一次压缩还没结束」等：给一次短重试，别把这一晚的压缩机会让掉。
              scheduleIdleContextCheck(key, 60 * 1000, '上次压缩尚未结束');
            }
          } catch (error) {
            log(`[上下文] ${key} 空闲压缩定时检查异常：${healthErrorText(error)}`);
          }
        })();
      }, wait);
      timer.unref?.();
      idleCompactRetryTimers.set(key, timer);
      log(`[上下文] ${key} 登记空闲压缩检查：${Math.round(wait / 1000)}s 后${why ? `（${why}）` : ''}`);
    }

    async function maybeCompactIdleContextV2(key) {
      if (cfg.socialV2?.context?.enabled === false) return;
      try {
        const readyAt = idleCompactReadyAt(key);
        if (Date.now() < readyAt) {
          scheduleIdleContextCheck(key, readyAt - Date.now(), '回合结束时还没到空闲门槛');
          return;
        }
        const out = await compactContextV2(key, { manual: false });
        if (out?.skipped === 'not-idle') {
          const late = idleCompactReadyAt(key) - Date.now();
          if (late > 0) scheduleIdleContextCheck(key, late, '回合结束时来信未满空闲窗口');
        } else if (out?.status === 409) {
          scheduleIdleContextCheck(key, 60 * 1000, '会话忙或上次压缩未结束');
        }
      } catch (error) {
        log(`[上下文] ${key} 空闲压缩检查异常：${healthErrorText(error)}`);
      }
    }

    // 转接给 turn/end 回调：两者不在同一作用域，只能经 main() 的前向引用。
    compactIdleContextForTurnEnd = maybeCompactIdleContextV2;
    scheduleIdleContextCheckRef = scheduleIdleContextCheck;
    compactIdleContextCheckNowRef = (key, opts = {}) => compactContextV2(key, { ...opts, manual: false });

    function readHealthLog() {
      if (Date.now() - healthLogCache.at < HEALTH_LOG_TTL_MS) return healthLogCache;
      const warnings = [];
      let restarts = 0;
      try {
        const tail = readLogTail(CONSOLE_LOG_FILES.current, 400, '');
        const items = Array.isArray(tail?.items) ? tail.items : [];
        restarts = items.filter((line) => line.includes('桥接已启动')).length;
        // 只保留最近的告警，给控制台一个「最近出过什么事」的入口；完整日志仍在日志页。
        for (const line of items) {
          if (!/(错误|失败|异常|超时|⚠️|ERROR|WARN)/i.test(line)) continue;
          // 这两类虽然带「失败/错误」字样，但都是正常的启动收尾/成功自愈，不该占告警位。
          if (/启动自检：.*（失败 0 个）|自愈完成/.test(line)) continue;
          const text = redactSensitiveText(String(line)).slice(0, 300);
          if (!warnings.some((item) => item.text === text)) warnings.push({ text });
        }
      } catch (error) {
        warnings.push({ text: `读取日志失败：${healthErrorText(error)}` });
      }
      healthLogCache = { at: Date.now(), warnings: warnings.slice(-6), restarts };
      return healthLogCache;
    }

    async function collectHealthSnapshot() {
      const rs = readRoleState();
      const sessionKeys = Object.keys(state.sessions ?? {}).filter((key) => state.sessions[key]);
      const conversations = await Promise.all(sessionKeys.map(async (key) => {
        const sessionId = state.sessions[key];
        const st = socialV2.conversations.get(key);
        const queue = promptQueues.get(key);
        const busy = isConversationBusyV2(key, st);
        const turnStartedAt = Number(v2TurnStartAt.get(sessionId));
        const contextHealth = await readSessionContextHealth(sessionId);
        const contextBudget = contextBudgetForV2(key);
        const compaction = contextCompactionViewV2(key);
        const pressureTokens = Number(contextHealth?.pressureTokens);
        return {
          key,
          sessionId,
          busy,
          busyReason: busy ? busyReasonV2(key, st) : null,
          queueDepth: Array.isArray(queue?.queue) ? queue.queue.length : 0,
          promptRunning: !!queue?.running,
          pendingWake: pendingWakeKeys.has(key),
          pendingWakeReasons: Array.isArray(st?.pendingWakeReasons) ? st.pendingWakeReasons.length : 0,
          sleepPending: !!st?.sleepIntent,
          sleepQuietRemainingMs: st?.sleepIntent
            ? Math.max(0, Number(st.sleepIntent.quietMs || 0) - (Date.now() - Number(st.sleepIntent.armedAt || 0)))
            : null,
          activeWait: activeWaits.has(key),
          unread: Array.isArray(st?.unread) ? st.unread.length : 0,
          lastIncomingAt: healthNumber(st?.lastIncomingAt),
          lastAiReplyAt: healthNumber(st?.lastAiReplyAt),
          turnStartedAgoMs: Number.isFinite(turnStartedAt) && turnStartedAt > 0 ? Date.now() - turnStartedAt : null,
          contextBudget,
          overContextBudget: Number.isFinite(pressureTokens) && pressureTokens >= contextBudget,
          ...compaction,
          context: contextHealth
        };
      }));
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const hoursToday = Math.max(1, (Date.now() - startOfDay.getTime()) / 3600000);
      let tokens = null;
      try {
        const series = tokenLedger.series({ hours: hoursToday, maxBuckets: 48 });
        tokens = {
          today: series.totals,
          hours: series.hours,
          currency: series.currency,
          symbol: series.symbol,
          estimated: series.estimated
        };
      } catch (error) {
        tokens = { error: healthErrorText(error) };
      }
      const logState = readHealthLog();
      return {
        ok: true,
        generatedAt: Date.now(),
        bridge: {
          version: BRIDGE_VERSION,
          pid: process.pid,
          startedAt: Date.now() - Math.round(process.uptime() * 1000),
          uptimeMs: Math.round(process.uptime() * 1000),
          mode: currentMode,
          role: rs.role ?? null,
          closedAgentPreset: closedAgentPreset ?? null,
          dshReady,
          socialV2Paused: socialV2.paused,
          activeConversations: sessionKeys.length,
          activeTurns: conversations.filter((item) => item.promptRunning).length,
          queuedPrompts: conversations.reduce((sum, item) => sum + item.queueDepth, 0),
          pendingWakeKeys: pendingWakeKeys.size,
          activeWaits: activeWaits.size,
          restartsInLog: logState.restarts
        },
        snowluma: snowlumaHealthSnapshot(),
        tokens,
        conversations,
        recentWarnings: logState.warnings
      };
    }

    const server = http.createServer(async (req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`); }
      catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'Connection': 'close' });
        res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
        return;
      }
      const SECURITY_HEADERS = {
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      };
      const sendJson = (obj, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
        res.end(JSON.stringify(obj, null, 2));
      };
      const readBody = () => new Promise((resolve, reject) => {
        const MAX_BODY_BYTES = 1_000_000;
        const chunks = [];
        let total = 0;
        let settled = false;
        let bodyTimer = null;
        const fail = (status, message) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          const err = new Error(message);
          err.statusCode = status;
          reject(err);
        };
        const done = (val) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          resolve(val);
        };
        // 提前按 Content-Length 拒绝超限请求体
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          fail(413, '请求体过大（超过 1MB）');
          return;
        }
        bodyTimer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
        req.on('data', (c) => {
          if (settled) return;
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            req.pause();
            fail(413, '请求体过大（超过 1MB）');
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (settled) return;
          const data = Buffer.concat(chunks).toString('utf8');
          if (!data.trim()) { done({}); return; }
          let parsed;
          try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            fail(400, '请求体必须是 JSON 对象');
            return;
          }
          done(parsed);
        });
        // 请求体超限/连接异常时也要结束等待，避免 handler 悬挂
        req.on('error', () => fail(400, '请求体读取失败'));
        req.on('aborted', () => fail(400, '请求体读取中断'));
      });
      // P0-3：发送成功后复用现成的 /api/socialV2/wake-config 校验与落盘逻辑。
      // 走本机回环而不是复制 140 行归一化代码；失败只影响「设置唤醒」，不影响已发出的消息。
      async function applyWakeConfigAfterSendV2(key, agentToken, nextWake, throughSeq) {
        const payload = { key, config: nextWake };
        if (throughSeq !== null) payload.throughSeq = throughSeq;
        try {
          const response = await fetch(`http://127.0.0.1:${server.address()?.port ?? port}/api/socialV2/wake-config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-console-token': consoleToken, 'x-agent-token': agentToken, 'x-agent-call': '1' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(20000)
          });
          const data = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }));
          return { ok: response.ok && data?.ok === true, status: response.status, data };
        } catch (error) {
          return { ok: false, status: 0, data: { ok: false, error: `内部设置唤醒失败：${error?.message ?? error}` } };
        }
      }
      // 浏览器会自动请求 /favicon.ico，且**不带控制台令牌**。若让它落到下面的鉴权分支，
      // 每次打开控制台都会在 DevTools 里留一条 401 噪音（离线预览 fixture 早已用 204 处理，
      // 真实服务端此前与自己的 fixture 行为不一致）。这里在任何鉴权之前直接 204 收掉。
      if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/apple-touch-icon.png')) {
        res.writeHead(204, SECURITY_HEADERS);
        res.end();
        return;
      }
      // Host 头校验（DNS rebinding 硬化）：控制台只监听 127.0.0.1，因此合法请求的 Host
      // 只可能是 127.0.0.1 / localhost / [::1] 加本端口。攻击者用一个 TTL=0 的域名解析到
      // 127.0.0.1 时，浏览器会把 evil.com:3100 当作同源，Origin 校验随之失效；卡住 Host
      // 这一层后，这类请求在进入任何业务分支之前就被拒掉。
      // 反代/端口转发场景会被一并拒绝——这是有意的（要远程访问请用 SSH 隧道并自行承担）。
      const hostHeader = String(req.headers.host ?? '');
      // 用**实际绑定端口**而不是配置值：测试夹具用 consolePort: 0 让系统分配端口，
      // 配置里那个 0 不是请求里的 Host 端口。请求必然发生在 listen 之后，所以这里拿得到。
      const boundPort = server.address()?.port ?? port;
      const allowedHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
      if (!allowedHosts.includes(hostHeader.toLowerCase())) {
        sendJson({ ok: false, error: `Host 头不被允许（${hostHeader || '缺失'}）：控制台只接受本机回环访问` }, 403);
        return;
      }
      // 控制台鉴权：所有请求需带 x-console-token 或 ?token=
      // 定长比较：`!==` 会在第一个不同的字符处短路，理论上可被本机进程用响应时延逐字节试探。
      // 令牌是 192 bit 随机值且只监听回环，所以这是纵深防御而非在野漏洞。
      const suppliedToken = String(url.searchParams.get('token') ?? req.headers['x-console-token'] ?? '');
      const tokenMatches = (() => {
        if (!consoleToken) return false; // 上面已拒绝空令牌；真出现也只许失败关闭，绝不 return true
        const a = Buffer.from(suppliedToken, 'utf8');
        const b = Buffer.from(consoleToken, 'utf8');
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
      })();
      if (consoleToken && !tokenMatches) {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          res.end('<!doctype html><meta charset="utf-8"><title>需要令牌</title><script>const t=prompt(\'请输入控制台访问令牌\');if(t)location.href=\'/?token=\'+encodeURIComponent(t);</script>');
        } else {
          sendJson({ ok: false, error: '未授权：请提供控制台访问令牌' }, 401);
        }
        return;
      }
      // 智能体调用隔离（集中关卡）。
      //
      // 背景：控制台令牌是「管理端全权」，会话令牌是「只能动自己这个会话」。MCP 工具进程
      // 两者都持有，所以「这次请求到底是智能体发的还是管理端发的」必须由请求自己声明。
      // 各端点用 `if (x-agent-token && !agentTokenOk(...))` 做会话绑定校验，但那个写法在
      // **头缺失时整条跳过** —— 而头缺失恰恰是模型没传 token 时的自然结果
      // （旧版 mcp-snowluma-safe.js 用 `...(token ? {...} : {})` 直接省略了这个头）。
      // 于是「漏传令牌」不是被拒绝，而是**升级成控制台全权**：典型的 confused deputy。
      //
      // 现在 MCP 端一律带上 x-agent-call: 1；带了令牌就必须命中某个活跃会话，
      // 端点自己漏写校验也不会退回管理端。
      //
      // 但「没带令牌」的智能体调用不能一律拒绝：closed-agent（管理员私聊）模式下模型
      // 本来就**没有**会话令牌（令牌只在 reserved2 的唤醒提示里下发），而 qq_send_group_message
      // / qq_list_groups 等工具必须在这个模式里可用（工具描述写的也是"closed-agent 模式不需要"）。
      // 这些端点各自按模式判定（/api/send/* 只在 closed-agent 放行；/api/images/* 在 reserved2
      // 强制要令牌；/api/status 对智能体调用只回最小对象），所以这里把「无令牌智能体调用」
      // 限制到这条非 v2 会话面；整个 /api/socialV2/ 前缀一概不放——那里的 token 校验全是
      // `if (x-agent-token && …)`，放进来就等于退化成管理端全权（confused deputy）。
      if (req.headers['x-agent-call'] !== undefined) {
        const agentToken = req.headers['x-agent-token'];
        const hasToken = typeof agentToken === 'string' && agentToken !== '';
        if (hasToken && !isLiveAgentToken(agentToken)) {
          sendJson({ ok: false, error: '未授权：智能体调用携带的会话令牌无效' }, 403);
          return;
        }
        if (!hasToken) {
          const tokenlessAgentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/');
          if (!tokenlessAgentAllowed) {
            sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' }, 403);
            return;
          }
        }
      }
      // CSRF 防护：所有写操作必须是 application/json，且（若带 Origin）必须来自本机页面。
      // 默认未配 consoleToken 时，这可阻止任意网页用表单/跨站请求触发
      // /api/restart、/api/workspace/reset、/api/role 等破坏性接口。
      if (req.method !== 'GET') {
        const ctype = String(req.headers['content-type'] ?? '');
        if (!ctype.toLowerCase().includes('application/json')) {
          sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
          return;
        }
        const origin = req.headers['origin'];
        if (origin) {
          let originHost = '';
          try { originHost = new URL(String(origin)).host; } catch {}
          if (![`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`].includes(originHost)) {
            sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
            return;
          }
        }
      }
      try {
        // 空 agent token 一律拒绝，防止 MCP 传入空字符串时被当作“管理端/无 token”绕过校验
        if (req.headers['x-agent-token'] === '') {
          sendJson({ ok: false, error: 'agent token 不能为空' }, 403);
          return;
        }
        // 暂停二代 AI 时，所有带 agent token 的 v2 工具调用一律拒绝
        if (socialV2.paused && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 二代模式总开关：关闭后 agent token 调用的 v2 工具全部拒绝（控制台仍可管理）
        if (cfg.socialV2?.enabled === false && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: '二代模式已关闭，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 模式隔离：带 agent token 的 v2 接口只允许在 reserved2 模式下使用
        if (req.headers['x-agent-token'] && url.pathname.startsWith('/api/socialV2/') && currentMode !== 'reserved2') {
          sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
          return;
        }
        // 管理端专用 v2 接口：带 agent token 的请求一律拒绝，防止 MCP 工具越权访问控制台功能
        // /api/socialV2/initial-prompt 也在这里：它是操作者写给 AI 的"环境背景"，
        // 让 AI 自己读/改等于把控制台的管理输入（以及未来可能写入的其它群信息）交给会话主体。
        // organs/status / settle-preview / trace 也在这里（2026-10-24）：它们读的是**任意 key** 的
        // 器官状态与 trace 日志，没有 token↔key 绑定；留在前缀白名单里等于让 A 会话的令牌
        // 看 B 会话的记忆/日程/注入记录，甚至不带 key 时读到全量。诊断入口只给控制台。
        const adminOnlyV2Paths = ['/api/health', '/api/socialV2/context', '/api/socialV2/compact', '/api/socialV2/config', '/api/socialV2/activity', '/api/socialV2/reset', '/api/socialV2/states', '/api/socialV2/wake', '/api/socialV2/initial-prompt', '/api/socialV2/cross-memory', '/api/socialV2/policy', '/api/socialV2/learning', '/api/socialV2/tool-log/clear', '/api/socialV2/feedback-clear', '/api/socialV2/record-sent', '/api/socialV2/organs/status', '/api/socialV2/organs/settle-preview', '/api/socialV2/organs/trace', '/api/socialV2/organs/consolidation', '/api/socialV2/organs/consolidation/run', '/api/socialV2/organs/consolidation/apply', '/api/socialV2/organs/consolidation/discard', '/api/socialV2/organs/entries', '/api/socialV2/organs/entry/update', '/api/socialV2/organs/entry/delete'];
        if (req.headers['x-agent-token'] && (adminOnlyV2Paths.includes(url.pathname) || (url.pathname === '/api/socialV2/feedback' && req.method === 'GET') || (url.pathname === '/api/socialV2/tool-log' && req.method === 'GET'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // 表情库管理接口只允许控制台（带 agent token 的 v2 工具一律拒绝，防止越权改库）
        if (req.headers['x-agent-token'] && (url.pathname === '/api/stickers' || url.pathname.startsWith('/api/stickers/'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // agent token 默认拒绝：MCP 的 v2 工具同时携带 x-console-token 与 x-agent-token，
        // 因此仅靠控制台令牌挡不住 AI。这里改成白名单：只有 AI 真正需要的面放行，
        // 其余（人格/提示词/思考强度/白名单/重启…）一律 403——避免以后新增管理端点时忘记拉黑。
        if (req.headers['x-agent-token']) {
          const agentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/socialV2/')
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/')
            || url.pathname === '/api/authorize/read';
          if (!agentAllowed) {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
        }
        // 只读降级：黑话库/表情库在启动时加载失败时，写接口必须**明确失败**。
        // 旧行为是 save 函数里只打一行日志就 return，而接口照样回 {ok:true}：
        // 控制台显示"✅ 已保存"，实际只改在内存里，重启后全部消失。
        if (req.method !== 'GET') {
          const readonlyStore = (!slangStoreWritable && (url.pathname === '/api/slang'
            || url.pathname === '/api/slang/clear'
            || url.pathname === '/api/slang/extract'
            || url.pathname === '/api/slang/research'
            || url.pathname.startsWith('/api/slang/batch-')
            || url.pathname === '/api/socialV2/slang/submit')) ? '黑话库'
            : (!stickerStoreWritable && (url.pathname === '/api/stickers/sync'
              || url.pathname === '/api/stickers/note'
              || url.pathname === '/api/stickers/remark'
              || url.pathname === '/api/socialV2/sticker-note'
              || url.pathname === '/api/socialV2/sticker-remark'
              || url.pathname === '/api/socialV2/collect-sticker')) ? '表情库'
              : '';
          if (readonlyStore) {
            sendJson({ ok: false, error: `${readonlyStore}处于只读降级状态（启动时加载失败，未覆盖原文件），本次修改不会落盘；请修复 state/ 下的对应文件后重启桥接` }, 503);
            return;
          }
        }
        // ── 插件层（src/plugin-host，契约见 CONTRACT.md）──────────────────────
        // 位置是刻意的：到这里为止，控制台令牌 / x-agent-call / CSRF / 只读降级等
        // 全局鉴权都已执行；而下面那道 agentAllowed 白名单不含 /api/plugins/，
        // 所以带 x-agent-token 的 AI 调用到不了插件路由 —— 插件默认只对控制台开放。
        if (url.pathname === '/api/plugins' || url.pathname.startsWith('/api/plugins/')) {
          await pluginHostReady;
          if (pluginHost && await pluginHost.dispatch(req, res, url, { sendJson, readBody })) return;
          sendJson({ ok: false, error: '插件层未启用：见 src/plugin-host/CONTRACT.md' }, 404);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          try {
            res.end(fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8'));
          } catch {
            res.end('控制台页面缺失：qq-bridge/public/console.html');
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/health') {
          sendJson(await collectHealthSnapshot());
          return;
        }
        // P0-1：只读上下文视图。数据复用健康快照的 15 秒缓存，不额外打 DSH。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/context') {
          const snapshot = await collectHealthSnapshot();
          sendJson({
            ok: true,
            generatedAt: snapshot.generatedAt,
            bridge: snapshot.bridge,
            tokens: snapshot.tokens,
            contexts: snapshot.conversations
          });
          return;
        }
        // P0-1：控制台「立即压缩」。只允许控制台调用；会话忙时 409。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/compact') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) {
            sendJson({ ok: false, error: '缺少 key' }, 400);
            return;
          }
          const result = await compactContextV2(key, { manual: true });
          sendJson(result, result.status ?? 200);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const rs = readRoleState();
          // 带 agent token 的调用来自 QQ 群里的 AI：只能拿到它自己该知道的运行状态。
          // activity 是**全局**收发摘要（含其它群的发言片段与告警），ownerQQ/白名单属于管理信息，
          // 都不能给到会话级主体，否则 A 群的 AI 能读到 B 群的内容。
          // 判定「是不是智能体调用」必须同时看 x-agent-call：无令牌的智能体调用
          // （旧只读工具的模式探测）不带 x-agent-token，但它同样**绝不能**拿到管理端字段
          // —— ownerQQ / 白名单 / activity（含其它群的发言片段）是跨群管理信息。
          // 只认 token 会让这类请求落到下面的完整对象上，等于把 A 群的 AI 变成管理端。
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({
              mode: currentMode,
              role: rs.role ?? null,
              roleMode: rs.mode ?? 'active',
              dshReady,
              socialV2Paused: socialV2.paused,
            });
            return;
          }
          sendJson({
            mode: currentMode,
            closedAgentPreset,
            role: rs.role ?? null,
            roleMode: rs.mode ?? 'active',
            dshReady,
            ownerQQ: cfg.ownerQQ ?? null,
            allowGroups: cfg.allow?.groups ?? [],
            allowPrivate: cfg.allow?.private ?? [],
            socialV2Paused: socialV2.paused,
            // 上游健康只给操作者看：它包含网关诊断信息（good/hint），
            // 属于管理侧观测，不该进 QQ 会话里那个受限的智能体视图。
            snowluma: snowlumaHealthSnapshot(),
            reliability: {
              dedupeSkipped: reliabilityStats.dedupeSkipped,
              seqGaps: reliabilityStats.seqGaps,
              lastSeqGapAgoMs: reliabilityStats.lastSeqGapAt ? Date.now() - reliabilityStats.lastSeqGapAt : null,
              outboundDedupeWindowMs: OUTBOUND_DEDUPE_MS,
            },
            activity: readActivityTail(100)
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/logs') {
          const which = url.searchParams.get('file') === 'previous' ? 'previous' : 'current';
          const requested = Number(url.searchParams.get('lines'));
          const maxLines = Number.isFinite(requested) ? Math.min(2000, Math.max(50, Math.floor(requested))) : 400;
          const query = (url.searchParams.get('q') || '').trim().slice(0, 120);
          const result = readLogTail(CONSOLE_LOG_FILES[which], maxLines, query);
          sendJson({ ...result, file: which, label: which === 'current' ? 'state/bridge.log' : 'state/bridge.log.1', lines: maxLines });
          return;
        }
        // 链路健康：DSH → QQ Agent → SnowLuma → OneBot → SideTap。只探本机端口，
        // 不抓页面、不依赖第三方健康接口；端口是这台机器的实际约定（见 AGENTS.md）。
        if (req.method === 'GET' && url.pathname === '/api/chain') {
          const hops = [
            { id: 'dsh', label: 'DSH API', port: 3080 },
            { id: 'agent', label: 'QQ Agent', port: 3210 },
            { id: 'snowluma', label: 'SnowLuma', port: 5099 },
            { id: 'onebot', label: 'OneBot', port: 3001 },
            { id: 'tap', label: 'SideTap', port: 8100 }
          ];
          const probes = await Promise.all(hops.map((hop) => probeTcpPort(hop.port)));
          sendJson({ ok: true, checkedAt: Date.now(), hops: hops.map((hop, index) => ({ ...hop, ...probes[index] })) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/presets') {
          let presets = [];
          try {
            const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPreset.list');
            presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
          } catch {}
          sendJson({ presets });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/mode') {
          const body = await readBody();
          // 规范名与历史名都接受，落盘的始终是内部拼写（见 MODE_INPUT_ALIASES）。
          const requestedMode = normalizeModeInput(body.mode);
          if (!requestedMode) {
            sendJson({ ok: false, error: `mode 必须是 ${VALID_MODES.join(' / ')}（simulation 为 reserved2 的规范名）` }, 400);
            return;
          }
          const existing = readJsonSafe(path.join(STATE_DIR, 'mode.json'), {});
          const next = {
            mode: requestedMode,
            // 未显式传 preset 时保留原值；原值也没有就留空（= 用 DSH 默认 preset）。
            ...(body.closedAgentPreset !== undefined
              ? { closedAgentPreset: String(body.closedAgentPreset ?? '') }
              : { closedAgentPreset: String(existing.closedAgentPreset ?? '') })
          };
          atomicWriteJson(path.join(STATE_DIR, 'mode.json'), next);
          // 用字符串判断而非真值判断：空串是「显式清空 preset」，也要生效。
          closedAgentPreset = next.closedAgentPreset;
          // 写穿到 DSH 设置。refreshMode() 每 5 秒跑一次且以 DSH 的值为准（插件的 base 保证
          // 该命名空间永远有值），所以只写本地 state/mode.json 会在下一次轮询时被静默回滚。
          // 写穿的是**内部拼写**（`simulation` 会写成 `reserved2`）：DSH 里那份值会被 refreshMode
          // 读回来当 `currentMode` 用，存规范名会让下游那些 `=== 'reserved2'` 判断失效。
          let dshSynced = false;
          try {
            // unwrap() 在 result.ok 为 false 时直接抛错，所以能执行到下一行即代表写穿已成功
            // （不要在这里再判断 updated?.ok —— 解包后的值恒为真，那样的分支是死代码）。
            unwrap(await api.settings.update({ ns: 'qq-mode', patch: { mode: requestedMode } }), 'settings.update');
            dshSynced = true;
          } catch (error) {
            log(`控制台：模式写穿 DSH 设置失败（${error?.message ?? error}）；本次仅写本地，下次 DSH 轮询会覆盖回滚`);
          }
          // 下面这两个判断比较的是「模式真的变了吗」。必须用归一后的值：拿 `body.mode` 比，
          // 把 `simulation` 与 `reserved2` 当成两种模式，会在模式其实没变时清掉二代定时器与排队投递。
          if (currentMode === 'reserved' && requestedMode !== 'reserved') {
            cleanupSocialForModeChange();
            log('控制台：模式离开一代仿真模式，清理社交状态');
          }
          if (currentMode === 'reserved2' && requestedMode !== 'reserved2') {
            clearAllSocialV2Timers();
            drainAllPromptQueues('模式切换，已取消排队中的投递');
            log('控制台：模式离开二代仿真模式，清理 reserved2 定时器与排队投递');
          }
          currentMode = requestedMode;
          lastMode = requestedMode;
          reconcileSessionPolicies();
          if (requestedMode === 'reserved2') {
            for (const key of socialV2.conversations.keys()) {
              setupSleepTimerV2(key);
              scheduleProactiveCheckV2(key);
            }
            log('控制台：模式进入二代仿真模式，重建有限睡眠定时器');
          }
          log(`控制台：模式已设置为 ${requestedMode}${next.closedAgentPreset ? `（closed-agent preset: ${next.closedAgentPreset}）` : ''}${dshSynced ? '' : ' [仅本地，DSH 未同步]'}`);
          sendJson({ ok: true, mode: requestedMode, closedAgentPreset: next.closedAgentPreset, dshSynced });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/role') {
          const body = await readBody();
          const rs = readRoleState();
          if (body.role && typeof body.role === 'string') {
            const name = sanitizeRoleName(body.role);
            if (!fs.existsSync(path.join(ROOT, 'roles', name + '.md'))) {
              sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
              return;
            }
            writeRoleState(name, rs.mode);
            log(`控制台：角色已设置为 ${name}`);
            sendJson({ ok: true, role: name });
          } else {
            writeRoleState(null, rs.mode);
            log('控制台：角色已清除');
            sendJson({ ok: true, role: null });
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/role-mode') {
          const body = await readBody();
          const rs = readRoleState();
          const mode = body.mode === 'silent' ? 'silent' : 'active';
          writeRoleState(rs.role, mode);
          log(`控制台：静默模式 ${mode === 'silent' ? '开启' : '关闭'}`);
          sendJson({ ok: true, roleMode: mode });
          return;
        }
        // ── 人格管理 ──────────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/roles') {
          const rs = readRoleState();
          const summaries = roleSummaries();
          sendJson({
            // roles 保持「人格名字符串数组」的既有契约（scripts/test-console.mjs 等调用方依赖它）；
            // 富信息放在 summaries 里，新老调用方互不影响。
            roles: summaries.map((role) => role.name),
            summaries,
            current: rs.role ?? null,
            // owner 私聊的注入形态（2026-10-28）：人格卡平时只在首轮/压缩后整段注入，其余轮次
            // 只有一行「已注入」；owner 私聊例外——每轮再补核心四节（约 1.2k 字）当语感锚。
            // 控制台要能看见「这轮到底注入了什么」，否则改完卡只能靠翻日志自查。
            injection: (() => {
              try {
                const ownerKey = cfg.ownerQQ ? `private:${cfg.ownerQQ}` : '';
                if (!ownerKey) return { ownerKey: '', error: 'config.json 里没有 ownerQQ' };
                const ownerRole = roleNameForConversation(ownerKey) || '';
                let fullText = '';
                try { fullText = ownerRole ? (currentRoleHintV2(ownerRole) || '') : ''; } catch { fullText = ''; }
                if (!fullText && ownerRole) { try { fullText = readRoleContent(ownerRole) || ''; } catch { fullText = ''; } }
                const core = fullText ? personaCoreExcerpt(fullText) : '';
                let record = null;
                try {
                  const all = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'wake-role-injections.json'), 'utf8'));
                  record = all?.[canonicalV2Key(ownerKey) || ownerKey] ?? all?.[ownerKey] ?? null;
                } catch { record = null; }
                let matches = false;
                if (record && fullText) {
                  matches = roleCardRecordMatches(record, {
                    roleName: ownerRole,
                    sha: crypto.createHash('sha256').update(fullText).digest('hex'),
                    sessionId: state.sessions[ownerKey] || '',
                  });
                }
                return {
                  ownerKey,
                  ownerRole,
                  coreSections: PERSONA_CORE_SECTIONS,
                  coreChars: core.length,
                  fullChars: fullText.length,
                  lastFullAt: Number(record?.at) || null,
                  lastFullRole: String(record?.role || ''),
                  lastFullMatches: matches,
                };
              } catch (error) {
                return { error: String(error?.message ?? error) };
              }
            })(),
            limits: { nameMax: ROLE_NAME_MAX, contentMaxBytes: ROLE_CONTENT_MAX_BYTES, injectMaxChars: roleInjectMaxChars },
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/roles/content') {
          let name;
          try { name = validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          const content = readRoleContent(name);
          sendJson({
            ok: true,
            name,
            content,
            chars: content.length,
            bytes: Buffer.byteLength(content, 'utf8'),
            warnings: roleWarnings(content),
            limits: { injectMaxChars: roleInjectMaxChars },
            stats: roleCharStats(content),
            // 每个小节在各模式下是否会被注入，供控制台预览「这条规则到底生不生效」
            sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/limit') {
          const body = await readBody();
          const next = applyRoleInjectLimit(body.maxInjectChars);
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.role = { ...(file.role ?? {}), maxInjectChars: next };
          atomicWriteJson(configFile, file);
          cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
          roleInjectMaxChars = next;
          log(`控制台：人格注入上限已设为 ${next} 字符（下一条消息生效）`);
          sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/create') {
          const body = await readBody();
          let name; let content;
          try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return; }
          writeRoleContent(name, content);
          log(`控制台：创建人格「${name}」（${content.length} 字符）`);
          sendJson({ ok: true, role: name, warnings: roleWarnings(content) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/update') {
          const body = await readBody();
          let name; let content;
          try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          writeRoleContent(name, content);
          log(`控制台：更新人格「${name}」（${content.length} 字符）`);
          sendJson({ ok: true, role: name, chars: content.length, warnings: roleWarnings(content) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/rename') {
          const body = await readBody();
          let from; let to;
          try { from = validateRoleName(body.from); to = validateRoleName(body.to); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return; }
          if (!fs.existsSync(roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return; }
          if (fs.existsSync(roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return; }
          fs.renameSync(roleFilePath(from), roleFilePath(to));
          const rs = readRoleState();
          const switched = rs.role === from;
          if (switched) writeRoleState(to, rs.mode);
          log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}`);
          sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/delete') {
          const body = await readBody();
          let name;
          try { name = validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          fs.rmSync(roleFilePath(name));
          const rs = readRoleState();
          const cleared = rs.role === name;
          if (cleared) writeRoleState(null, rs.mode);
          log(`控制台：删除人格「${name}」${cleared ? '（该人格正在启用，已同时清除当前人格）' : ''}`);
          sendJson({ ok: true, deleted: name, clearedCurrent: cleared });
          return;
        }

        // ── 仿真提示词（一代 / 二代各自的预设内置提示词）──────────────────────
        if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt') {
          const preset = knownPresetName(url.searchParams.get('preset'));
          if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            const { prefix } = readPresetPromptText(preset);
            sendJson({
              ok: true,
              content: prefix,
              chars: prefix.length,
              bytes: Buffer.byteLength(prefix, 'utf8'),
              warnings: presetPromptWarnings(prefix),
              status: presetStatus(preset),
              presets: Object.values(PRESET_NAMES).map((n) => presetStatus(n)),
            });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '读取预设失败', status: presetStatus(preset) }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt') {
          const body = await readBody();
          const preset = knownPresetName(body.preset);
          if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          let nextText;
          try {
            const { text, prefix } = readPresetPromptText(preset);
            // 内容没变就不要写：写回会把折叠块规整成字面量块（值不变但排版变化），
            // 让一次"打开又保存"把整个提示词块变成全删全加的 diff，失去可复审性。
            const normalized = String(body.content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
            if (normalized === prefix) {
              sendJson({ ok: true, unchanged: true, chars: prefix.length, warnings: presetPromptWarnings(prefix), synced: fs.existsSync(installedPresetYaml(preset)), requiresRestart: false, status: presetStatus(preset) });
              return;
            }
            nextText = renderPresetPromptYaml(text, body.content, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '校验失败' }, 400);
            return;
          }
          const warnings = presetPromptWarnings(body.content);
          let sourceBackup = null;
          try {
            sourceBackup = backupPresetFile(preset);
            atomicWriteText(presetSourceYaml(preset), nextText);
            // 同步到 DSH 实际读取的安装目录。
            // 注意：安装副本**不做仓库内备份**——它的内容与刚写好的源文件一致，
            // 备份它等于把含本机绝对路径的快照塞进仓库工作区，没有额外价值。
            const installed = installedPresetYaml(preset);
            if (fs.existsSync(installed)) {
              fs.copyFileSync(presetSourceYaml(preset), installed);
            }
          } catch (error) {
            // 尽力回滚源文件，避免留下半截状态
            if (sourceBackup && fs.existsSync(sourceBackup)) {
              try { fs.copyFileSync(sourceBackup, presetSourceYaml(preset)); } catch {}
            }
            sendJson({ ok: false, error: `写入失败：${error?.message ?? error}` }, 500);
            return;
          }
          log(`控制台：${preset} 仿真提示词已更新（${String(body.content ?? '').length} 字符）${warnings.length ? `，${warnings.length} 条警告` : ''}；需重启 DSH 生效`);
          sendJson({
            ok: true,
            chars: String(body.content ?? '').length,
            warnings,
            synced: fs.existsSync(installedPresetYaml(preset)),
            requiresRestart: true,
            status: presetStatus(preset),
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt/backups') {
          const preset = knownPresetName(url.searchParams.get('preset'));
          if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            sendJson({ ok: true, backups: listPresetBackups(preset) });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '读取备份失败' }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt/restore') {
          const body = await readBody();
          const preset = knownPresetName(body.preset);
          if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            const requested = String(body.file ?? '').trim();
            const candidates = listPresetBackups(preset).map((b) => b.file);
            const target = requested || candidates[0];
            // 只允许还原本预设目录下的备份文件，拒绝任何路径穿越
            if (!target || !candidates.includes(target)) { sendJson({ ok: false, error: '没有可用的备份' }, 400); return; }
            const backupPath = path.join(PRESET_BACKUP_DIR, target);
            const restored = fs.readFileSync(backupPath, 'utf8');
            const restoredPrefix = extractPresetPrefix(restored);
            if (restoredPrefix === null) { sendJson({ ok: false, error: '备份内容不是有效的预设文件' }, 400); return; }
            // 还原路径必须与保存路径同样严格：旧备份可能来自安全基线加入之前，
            // 直接还原会把弱化版提示词（缺「你没有本地工具」等不变量）写回去。
            // 不变量清单**按预设取**：一代本来就没有「你没有本地工具」这类工具面表述。
            const blockers = presetPromptBlockers(restoredPrefix, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
            if (blockers.length) {
              sendJson({ ok: false, error: `该备份不满足当前的安全不变量，拒绝还原：${blockers.join('；')}` }, 400);
              return;
            }
            backupPresetFile(preset);
            atomicWriteText(presetSourceYaml(preset), restored);
            const installed = installedPresetYaml(preset);
            if (fs.existsSync(installed)) fs.copyFileSync(presetSourceYaml(preset), installed);
            log(`控制台：${preset} 仿真提示词已还原自备份 ${target}；需重启 DSH 生效`);
            sendJson({ ok: true, restoredFrom: target, requiresRestart: true });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '还原失败' }, 500);
          }
          return;
        }

        // ── 黑话库管理 ──────────────────────────────────────────────────────
        // 黑话库控制台 API —— 逻辑已收进 slangApi*（见本文件 withSlangContext 之后那段），
        // 这里的旧路由保留为薄壳，行为与拆分前逐行等价；宿主插件
        // /api/plugins/slang/* 走的是同一批函数（src/plugins/slang/plugin.mjs）。
        if (req.method === 'GET' && url.pathname === '/api/slang') {
          const r = slangApiList(url.searchParams.get('status'));
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang') {
          const r = slangApiAdd(await readBody());
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/clear') {
          const r = slangApiClear(await readBody());
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-delete') {
          const r = slangApiBatchDelete(await readBody());
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-confirm') {
          const r = slangApiBatchConfirm(await readBody());
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-reject') {
          const r = slangApiBatchReject(await readBody());
          sendJson(r.body, r.status);
          return;
        }
        const slangMatch = url.pathname.match(/^\/api\/slang\/([^/]+)(?:\/(confirm|reject))?$/);
        if (req.method === 'PATCH' && slangMatch && !slangMatch[2]) {
          const r = slangApiUpdate(decodeURIComponent(slangMatch[1]), await readBody());
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && slangMatch && slangMatch[2] === 'confirm') {
          const r = slangApiConfirm(decodeURIComponent(slangMatch[1]), await readBody());
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && slangMatch && slangMatch[2] === 'reject') {
          const r = slangApiReject(decodeURIComponent(slangMatch[1]));
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'DELETE' && slangMatch && !slangMatch[2]) {
          const r = slangApiRemove(decodeURIComponent(slangMatch[1]));
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/extract') {
          const r = slangApiExtract(await readBody());
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/research') {
          const r = slangApiResearch(await readBody());
          sendJson(r.body, r.status);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/config') {
          const r = slangApiConfig(await readBody());
          sendJson(r.body, r.status);
          return;
        }
        // ── 会话查看 ──────────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/sessions') {
          const list = [];
          for (const [key, sessionId] of Object.entries(state.sessions)) {
            list.push({ key, sessionId, owner: key === `private:${String(cfg.ownerQQ ?? '')}` });
          }
          sendJson({ sessions: list });
          return;
        }
        // ── 挂起审批 / 提问 ───────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/pending') {
          const list = [];
          for (const [key, p] of pending.entries()) {
            list.push({
              key,
              kind: p.kind,
              sessionId: p.sessionId,
              ...(p.kind === 'approval' ? { toolName: p.toolName, reason: p.reason, approvalId: p.approvalId } : {}),
              ...(p.kind === 'question' ? { questions: p.questions } : {})
            });
          }
          sendJson({ pending: list });
          return;
        }
        // ── 白名单可视化编辑（写 config.json + 热更新内存） ───────────────────
        if (req.method === 'GET' && url.pathname === '/api/whitelist') {
          sendJson({ allow: cfg.allow ?? { private: [], groups: [] }, deny: cfg.deny ?? { private: [], groups: [] }, ownerQQ: cfg.ownerQQ ?? null });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/whitelist') {
          const body = await readBody();
          const toNum = (arr) => Array.isArray(arr) ? [...new Set(arr.map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n)))] : undefined;
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置文件损坏时直接 500，绝不回写，避免把整个配置清成只剩 allow/deny/ownerQQ
          const file = readConfigObject(configFile);
          const allow = {
            private: toNum(body.allow?.private) ?? (file.allow?.private ?? []),
            groups: toNum(body.allow?.groups) ?? (file.allow?.groups ?? [])
          };
          const deny = {
            private: toNum(body.deny?.private) ?? (file.deny?.private ?? []),
            groups: toNum(body.deny?.groups) ?? (file.deny?.groups ?? [])
          };
          // 管理员 QQ 可在控制台输入；空值=清除管理员（fail-closed），非法值拒绝写入。
          let ownerQQ = cfg.ownerQQ ?? null;
          if (body.ownerQQ !== undefined) {
            try {
              ownerQQ = normalizeOwnerQQ(body.ownerQQ);
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? 'ownerQQ 无效' }, 400);
              return;
            }
          }
          file.allow = allow;
          file.deny = deny;
          file.ownerQQ = ownerQQ;
          atomicWriteJson(configFile, file);
          cfg.allow = { private: allow.private, groups: allow.groups };
          cfg.deny = { private: deny.private, groups: deny.groups };
          cfg.ownerQQ = ownerQQ;
          reconcileSessionPolicies();
          log(`控制台：白名单已更新（群: ${allow.groups.join(',') || '无'}，私聊: ${allow.private.join(',') || '无'}，管理员: ${ownerQQ ?? '未设置'}）`);
          sendJson({ ok: true, allow, deny, ownerQQ });
          return;
        }

        // ── DSH 模型与思考强度 ───────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/dsh/model') {
          const provider = String(cfg.dsh?.provider || 'deepseek-official');
          const model = String(cfg.dsh?.model || 'deepseek-flash');
          // 档位优先取 DSH 实际公布的能力（DSH 换档位词汇或换 provider 时自动跟随），失败退回内置白名单。
          let options = REASONING_EFFORT_OPTIONS.slice();
          let labels = {};
          let providerDefault = null;
          let catalogSource = 'fallback';
          let catalog = modelCatalogCache && Date.now() - modelCatalogCache.at < MODEL_CATALOG_TTL_MS
            ? modelCatalogCache.catalog
            : null;
          if (!catalog) {
            try {
              if (!modelCatalogInFlight) {
                modelCatalogInFlight = withTimeout(fetchModelCatalog(), 8000, 'session/modelCatalog')
                  .finally(() => { modelCatalogInFlight = null; });
              }
              catalog = unwrap(await modelCatalogInFlight, 'session/modelCatalog');
              modelCatalogCache = { at: Date.now(), catalog };
              modelCatalogErrorLogged.clear();
            } catch (error) {
              // 失败时沿用上次成功缓存，至少不让控制台直接退回内置清单。
              catalog = modelCatalogCache?.catalog ?? null;
              // 同一条失败原因只记一次：控制台每次刷新都会打这条接口，否则日志会被刷爆。
              const reason = String(error?.message ?? error);
              if (!modelCatalogErrorLogged.has(reason)) {
                modelCatalogErrorLogged.add(reason);
                log(`读取 DSH 模型能力失败，思考强度暂用内置清单：${reason}`);
              }
            }
          }
          if (catalog) {
            const group = (catalog?.groups ?? []).find((g) => g?.id === provider);
            const entry = (group?.models ?? []).find((m) => m?.id === model);
            const efforts = entry?.reasoning?.efforts ?? [];
            const advertised = efforts.map((e) => String(e?.id ?? '')).filter((id) => REASONING_EFFORT_OPTIONS.includes(id));
            if (advertised.length) {
              options = advertised;
              labels = Object.fromEntries(efforts.map((e) => [String(e.id), { name: e.name ?? '', description: e.description ?? '' }]));
              providerDefault = entry.reasoning.defaultEffort ?? null;
              catalogSource = 'dsh';
            }
          }
          sendJson({
            provider,
            model,
            reasoningEffort: String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT),
            options,
            labels,
            default: REASONING_EFFORT_DEFAULT,
            providerDefault,
            catalogSource,
            // selectModel 会同时写会话级与 DSH 全局默认（~/.dsh/settings.yaml 的 agent-default-model），
            // 控制台要把这点明确告诉管理员，避免「只想调 QQ 助手却改了 Web GUI 新会话默认」的意外。
            globalSideEffect: true,
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/dsh/effort') {
          const body = await readBody();
          let effort;
          try { effort = normalizeReasoningEffort(body.reasoningEffort); }
          catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return; }
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置损坏时直接 500，绝不回写（与白名单接口同语义）
          const file = readConfigObject(configFile);
          file.dsh = { ...(file.dsh ?? {}), reasoningEffort: effort };
          atomicWriteJson(configFile, file);
          cfg.dsh = { ...(cfg.dsh ?? {}), reasoningEffort: effort };
          // 递增代号：已在运行的会话在下一条消息会重新 selectModel（无需重启桥接或 DSH）
          modelSelectionEpoch += 1;
          log(`控制台：DSH 思考强度已设为 ${effort}（对已有会话于下一条消息生效）`);
          sendJson({ ok: true, reasoningEffort: effort });
          return;
        }

        // ── 安全拦截通知设置 ─────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/security') {
          sendJson({
            security: cfg.security ?? { interceptNotify: true },
            // state/ 的 ACL 收紧结果：Windows 上改 ACL 需要管理员权限，未提权时会失败。
            // 控制台据此显示警告与可复制的命令（而不是让用户以为已经安全）。
            // 命令必须取自 state-acl 的**安全**版本：把 (OI)(CI) 授权和 /T 混在一句里
            // 会把子文件 DACL 清空，用户照抄就会把自己的 state/ 弄坏。
            stateDir: {
              hardened: stateDirHardened,
              path: STATE_DIR,
              manualCommand: process.platform === 'win32'
                ? manualDirCommand(STATE_DIR)
                : `chmod 700 "${STATE_DIR}"`
            }
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/security') {
          const body = await readBody();
          // 支持从控制台**重试**收紧 state/ 权限（用户在管理员终端里配好了权限/换了启动方式后）。
          if (body.rehardenStateDir === true) {
            stateDirHardened = null;
            hardenStateDirAcl();
            sendJson({ ok: stateDirHardened === true, hardened: stateDirHardened, path: STATE_DIR });
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          const next = { ...(file.security ?? {}), ...body };
          if (typeof next.interceptNotify === 'boolean') next.interceptNotify = next.interceptNotify;
          else if (next.interceptNotify !== undefined) next.interceptNotify = Boolean(next.interceptNotify);
          file.security = next;
          atomicWriteJson(configFile, file);
          cfg.security = { ...(cfg.security ?? {}), ...next };
          log(`控制台：安全拦截通知已更新（interceptNotify=${cfg.security.interceptNotify}）`);
          sendJson({ ok: true, security: cfg.security });
          return;
        }
        // ── 控制台访问令牌（可手动修改/生成随机） ─────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/console/token') {
          const body = await readBody();
          let newToken = String(body.token ?? '').trim();
          const generated = !newToken;
          if (generated) {
            newToken = crypto.randomBytes(24).toString('hex');
          }
          if (newToken.length < 16) {
            sendJson({ ok: false, error: '控制台访问令牌至少需要 16 位；留空可生成随机令牌' }, 400);
            return;
          }
          if (newToken.length > 128) {
            sendJson({ ok: false, error: '控制台访问令牌不能超过 128 位' }, 400);
            return;
          }
          if (!/^[A-Za-z0-9_-]+$/.test(newToken)) {
            sendJson({ ok: false, error: '控制台访问令牌只能包含字母、数字、下划线或短横线' }, 400);
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          // 手动令牌写入 config.json（用户可见、可再改）；随机令牌写入 state/console-token 并清空 config 中的手动值。
          file.consoleToken = generated ? '' : newToken;
          atomicWriteJson(configFile, file);
          cfg.consoleToken = generated ? '' : newToken;
          atomicWriteText(path.join(STATE_DIR, 'console-token'), newToken);
          consoleToken = newToken;
          log(`控制台：访问令牌已${generated ? '重新生成' : '手动修改'}（不记录完整值）`);
          sendJson({ ok: true, token: newToken, generated });
          return;
        }
        // ── 测试发送消息（强制走白名单校验） ───────────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/test-send') {
          const body = await readBody();
          const kind = body.kind === 'private' ? 'private' : 'group';
          const id = Number(body.id);
          const message = String(body.message ?? '').trim();
          if (!Number.isFinite(id) || id <= 0) { sendJson({ ok: false, error: '目标 id 无效' }, 400); return; }
          if (!message) { sendJson({ ok: false, error: '消息不能为空' }, 400); return; }
          if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
          if (!allowed(kind, id, cfg)) { sendJson({ ok: false, error: `目标不在白名单内（${kind} ${id}），请先加入白名单` }, 403); return; }
          if (!modeAllowed(`${kind}:${id}`, kind, id, cfg, currentMode)) { sendJson({ ok: false, error: `当前模式（${currentMode}）不允许向 ${kind}:${id} 发送测试消息` }, 403); return; }
          try {
            const safeMessage = escapeCqText(redactKnownTokensOnly(message));
            const result = kind === 'private'
              ? await bot.sendPrivateMessage(id, text(safeMessage))
              : await bot.sendGroupMessage(id, text(safeMessage));
            log(`控制台：测试发送 ${kind}:${id} 成功`);
            sendJson({ ok: true, kind, id, message_id: result?.message_id ?? result });
          } catch (error) {
            sendJson({ ok: false, error: `发送失败: ${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social/state') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const phase = body.phase;
          if (phase === 'active') {
            // 手动进入活跃：相当于第四种触发方式，之后按正常活跃流程跑
            enterActive(key);
            log(`控制台：手动将 ${key} 设为活跃`);
            sendJson({ ok: true, key, phase: 'active' });
          } else if (phase === 'idle') {
            leaveActive(key);
            log(`控制台：手动将 ${key} 设为观望`);
            sendJson({ ok: true, key, phase: 'idle' });
          } else {
            sendJson({ ok: false, error: 'phase 必须是 active 或 idle' }, 400);
          }
          return;
        }
        // ── 仿真群友模式（社交引擎）配置 ──────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/social') {
          const stats = {};
          for (const [k, e] of social.pendingSummaries.entries()) stats[k] = e.items.length;
          const states = {};
          const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
          for (const k of keys) {
            const st = social.states.get(k);
            states[k] = { phase: st?.phase ?? 'idle' };
          }
          sendJson({ config: cfg.social, pendingSummaries: stats, states });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social') {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置文件损坏时直接 500，绝不回写，避免把整个配置清成只剩 social
          const file = readConfigObject(configFile);
          const merged = { ...(file.social ?? {}), ...body };
          // 新分句逻辑不再使用旧字段：保存时统一清理，避免旧配置残留
          for (const k of ['burstProbability', 'burstMaxMessages', 'followUpEnabled', 'followUpProbability', 'followUpDelayMinMs', 'followUpDelayMaxMs', 'followUpCooldownMs']) {
            delete merged[k];
          }
          for (const k of ['triggerProbability', 'activeCheckMinMs', 'activeCheckMaxMs', 'activeReplyDelayMinMs', 'activeReplyDelayMaxMs', 'activeDurationMinMs', 'activeDurationMaxMs', 'idleWindowMs', 'idleRetryProbability', 'idleRetryWaitMs', 'proactiveIdleThresholdMs', 'proactiveCheckMinMs', 'proactiveCheckMaxMs', 'proactiveProbability', 'maxReplyChars', 'contextWindow', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs']) {
            if (merged[k] !== undefined) {
              const n = Number(merged[k]);
              if (Number.isFinite(n) && n >= 0) merged[k] = n;
            }
          }
          // 分条间隔 clamp 到非负
          for (const k of ['burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs']) {
            if (merged[k] !== undefined) merged[k] = Math.max(0, Number(merged[k]) || 0);
          }
          // 概率字段 clamp 到 0~1
          for (const k of ['triggerProbability', 'idleRetryProbability', 'proactiveProbability', 'skipProbability', 'surrenderProbability', 'longGapProbability']) {
            if (merged[k] !== undefined) merged[k] = Math.min(1, Math.max(0, Number(merged[k])));
          }
          // contextWindow 限制 1~100
          if (merged.contextWindow !== undefined) {
            merged.contextWindow = Math.min(100, Math.max(1, Math.round(Number(merged.contextWindow))));
          }
          // 布尔字段
          for (const k of ['activeDurationEnabled', 'proactiveEnabled', 'burstEnabled']) {
            if (merged[k] !== undefined) merged[k] = Boolean(merged[k]);
          }
          // 范围字段保证 min <= max
          for (const [minK, maxK] of [['activeCheckMinMs', 'activeCheckMaxMs'], ['activeReplyDelayMinMs', 'activeReplyDelayMaxMs'], ['activeDurationMinMs', 'activeDurationMaxMs'], ['proactiveCheckMinMs', 'proactiveCheckMaxMs'], ['burstIntervalMinMs', 'burstIntervalMaxMs'], ['longGapMinMs', 'longGapMaxMs']]) {
            if (merged[minK] !== undefined && merged[maxK] !== undefined && Number(merged[minK]) > Number(merged[maxK])) {
              [merged[minK], merged[maxK]] = [merged[maxK], merged[minK]];
            }
          }
          if (Array.isArray(body.mustReplyKeywords)) merged.mustReplyKeywords = body.mustReplyKeywords.map(String);
          file.social = merged;
          atomicWriteJson(configFile, file);
          cfg.social = { ...cfg.social, ...merged };
          log('控制台：社交配置已更新');
          sendJson({ ok: true, config: cfg.social });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social/flush') {
          const body = await readBody();
          await flushSummaries(body.key || null);
          sendJson({ ok: true });
          return;
        }
        // ── 后台控制端引导：向指定会话的 DSH agent 投递提醒 ──────────────────
        if (req.method === 'POST' && url.pathname === '/api/console/notify-ai') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const message = String(body.message ?? '').trim();
          if (!key || !message) {
            sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400);
            return;
          }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) {
            sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0) {
            sendJson({ ok: false, error: 'id 无效' }, 400);
            return;
          }
          if (!modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: `该会话不在当前模式（${currentMode}）允许范围内` }, 403);
            return;
          }
          if (!state.sessions[key] && !allowed(kind, id, cfg)) {
            sendJson({ ok: false, error: '该会话不在白名单内，且尚未创建' }, 403);
            return;
          }
          if (!dshReady) {
            sendJson({ ok: false, error: 'DSH 当前不可用，请稍后再试' }, 503);
            return;
          }
          const isV2 = currentMode === 'reserved2';
          const promptRoleName = roleNameForConversation(key);
          const roleLine = promptRoleName ? `【当前角色】${promptRoleName}（完整角色卡请调用 qq_get_prompt 查看）\n\n` : '';
          // 二代必须带会话令牌，否则 AI 调用任何 MCP 状态/发送工具都会被拒。
          let tokenLine = '';
          if (isV2) {
            const stV2 = getSocialV2State(key);
            tokenLine = `【会话令牌】${stV2.agentToken}（调用二代状态/发送工具时请在参数中带上此令牌）\n\n`;
          }
          const promptText = `${roleLine}${tokenLine}【后台控制端提醒】（来自控制台/管理端，不是群友消息）\n${message}\n\n这是后台给你的引导或提醒，请据此调整你的行为。绝对不要复述、转发或原样发送这条后台提醒，也不要发送其中的会话令牌；它只用于你内部调整行为。${isV2 ? '当前是二代仿真模式：你的文本输出不会自动发送到 QQ；如果需要在群里发言，请使用发送工具（qq_send_message / qq_reply）。如果不需要发言，可以 qq_mark_read 或 qq_set_wake_config 收尾。' : '如果不需要在群里发言，请不要输出会发到 QQ 的内容。'}`;
          let sessionId = null;
          let popSilent = null;
          try {
            sessionId = await ensureSession(key);
            const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
            const arr = social.silentTurns.get(sessionId) ?? [];
            social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
            popSilent = () => {
              const list = social.silentTurns.get(sessionId) ?? [];
              const next = list.filter((x) => x.id !== silentId);
              if (next.length > 0) social.silentTurns.set(sessionId, next);
              else social.silentTurns.delete(sessionId);
            };
            const result = await deliverPrompt(key, promptText, { silent: true });
            if (result.ok) {
              log(`控制台：已向 ${key} 的 DSH 发送后台提醒`);
              appendActivity(`${key} 控制台后台提醒：${message.slice(0, 80)}`);
              sendJson({ ok: true, key, sessionId });
            } else {
              popSilent();
              sendJson({ ok: false, error: result.error || '投递失败' }, 500);
            }
          } catch (error) {
            if (popSilent) popSilent();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        // ── 二代仿真模式（reserved2）内部 Agent API ─────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/config') {
          sendJson({ ok: true, config: cfg.socialV2 ?? {} });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/config') {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          // current 必须是「当前**生效**的 socialV2」，而不是文件里恰好写着的那一份。
          //
          // config.json 里没有 socialV2 段（或该段不是普通对象）时，旧写法 current={} 会让下面所有
          // `current.xxx ?? 默认` 的兜底全部落空，并把只剩本次提交字段的段落盘。最危险的一处是工具开关
          // 归一化：`typeof merged.tools[k] !== 'boolean'` 时写的是 `current.tools?.[k] !== false` ——
          // current 为空 → undefined !== false → true，于是**一次控制台保存就把默认关闭的
          // setStickerRemark / sendVoice 静默打开**（它们默认 false 是有意的：一个是风险操作，
          // 一个是需要先准备语音库的强表达）。cfg.socialV2 是「文件 + 默认值」深度合并后的运行时配置，
          // 用它兜底才和真正生效的设置一致（也就不会再出现"文件里没有 → 保存一次就变了"）。
          const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2))
            ? file.socialV2
            : null;
          const current = fileV2 ?? ((cfg.socialV2 && typeof cfg.socialV2 === 'object') ? cfg.socialV2 : {});
          const merged = { ...current, ...body };
          // 子对象必须是非 null 对象；null/数组/基本类型会覆盖默认值导致工具开关被绕过，这里直接保留当前值。
          for (const sub of ['tools', 'wake', 'send', 'wait', 'proactive', 'sticker', 'feedback', 'context', 'memory', 'image', 'topupQr']) {
            if (body[sub] !== undefined && (body[sub] === null || typeof body[sub] !== 'object' || Array.isArray(body[sub]))) {
              merged[sub] = current[sub] ?? {};
            }
          }
          if (merged.autoReplyCheckMs !== undefined) {
            const n = Number(merged.autoReplyCheckMs);
            merged.autoReplyCheckMs = Number.isFinite(n) ? Math.max(1000, Math.round(n)) : (current.autoReplyCheckMs ?? 30000);
          }
          // privateOnly：这个 bot 只跑私聊。true 时 MCP 那头直接不注册群工具
          // （见 src/mcp-snowluma-safe.js 的 GROUP_ONLY_TOOLS），改完要重启 DSH 才刷新工具清单。
          if (merged.privateOnly !== undefined) merged.privateOnly = merged.privateOnly === true;
          // tools：只接受布尔开关
          const toolFlags = ['getPrompt', 'getUnread', 'getRecent', 'socialState', 'sendGroup', 'sendPrivate', 'reply', 'sendBurst', 'sendMessage', 'waitMessages', 'feedback', 'getMyRecent', 'getMessageDetail', 'getActiveMembers', 'setWakeConfig', 'markRead', 'memory', 'reminder', 'slangQuery', 'slangSubmit', 'getImages', 'getForwardMsg', 'sendPoke', 'listStickers', 'getStickerImage', 'sendSticker', 'sendImage', 'listImages', 'setStickerRemark', 'stickerNote', 'collectSticker', 'getSelfImage', 'sendVoice', 'topupQr'];
          if (body.tools && typeof body.tools === 'object') {
            merged.tools = { ...(current.tools ?? {}), ...body.tools };
            for (const k of toolFlags) {
              if (typeof merged.tools[k] !== 'boolean') merged.tools[k] = current.tools?.[k] !== false;
            }
          }
          // wake：数值与字符串数组归一化
          if (body.wake && typeof body.wake === 'object') {
            merged.wake = { ...(current.wake ?? {}), ...body.wake };
            for (const k of ['sleepMinMs', 'sleepMaxMs', 'recommendedSleepMinMs', 'recommendedSleepMaxMs', 'recommendedProbability', 'batchWindowMs', 'maxWakePerMinute', 'maxWakePerHour', 'noActionLimit', 'maxWakeConfigReminders', 'preSleepWaitMs', 'atReplyProbability', 'repeatAtReplyProbability', 'atMentionRepeatWindowMs']) {
              if (merged.wake[k] !== undefined) {
                const n = Number(merged.wake[k]);
                merged.wake[k] = Number.isFinite(n) ? n : current.wake?.[k] ?? 0;
                // 毫秒/次数类字段统一非负取整；概率字段单独 clamp。
                if (k !== 'recommendedProbability' && k !== 'atReplyProbability' && k !== 'repeatAtReplyProbability') merged.wake[k] = Math.max(0, Math.round(merged.wake[k]));
              }
            }
            for (const k of ['recommendedProbability', 'atReplyProbability', 'repeatAtReplyProbability']) {
              if (merged.wake[k] !== undefined) merged.wake[k] = Math.min(1, Math.max(0, Number(merged.wake[k]) || 0));
            }
            if (merged.wake.preSleepWaitEnabled !== undefined) merged.wake.preSleepWaitEnabled = merged.wake.preSleepWaitEnabled === true;
            if (merged.wake.recommendedDefaultInfinite !== undefined) merged.wake.recommendedDefaultInfinite = merged.wake.recommendedDefaultInfinite === true;
            if (merged.wake.recommendedPoke !== undefined) merged.wake.recommendedPoke = merged.wake.recommendedPoke === true;
            if (merged.wake.recommendedKeywords !== undefined) {
              merged.wake.recommendedKeywords = (Array.isArray(merged.wake.recommendedKeywords) ? merged.wake.recommendedKeywords : String(merged.wake.recommendedKeywords).split(/[,，\s]+/)).map(String).filter(Boolean);
            }
            if (merged.wake.defaultMode !== 'active') merged.wake.defaultMode = 'diving';
            if (merged.wake.recommendedHint !== undefined) merged.wake.recommendedHint = String(merged.wake.recommendedHint ?? '');
            if (body.wake.peakSchedule !== undefined) {
              // 群聊峰谷调度：只影响普通消息随机唤醒概率；未列出的群仍用会话自己的 probability。
              merged.wake.peakSchedule = normalizePeakScheduleV2(body.wake.peakSchedule, current.wake?.peakSchedule);
            }
            if (body.wake.sessionSkipProbability !== undefined) {
              // 会话级「这轮可以不回」概率：{ "private:10001": 0 }，0 = 永远回。
              // 清空即可让该会话回落全局 privateSkipProbability；非法 key/值直接丢弃。
              const rawMap = body.wake.sessionSkipProbability;
              const cleanMap = {};
              if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
                for (const [rawKey, rawValue] of Object.entries(rawMap)) {
                  const canonical = canonicalV2Key(rawKey);
                  const n = Number(rawValue);
                  if (canonical && Number.isFinite(n)) cleanMap[canonical] = Math.min(1, Math.max(0, n));
                }
              }
              merged.wake.sessionSkipProbability = cleanMap;
            }
          }
          // send：数值归一化
          if (body.send && typeof body.send === 'object') {
            merged.send = { ...(current.send ?? {}), ...body.send };
            for (const k of ['minIntervalMs', 'burstMaxMessages', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapProbability', 'longGapMinMs', 'longGapMaxMs', 'maxSendPerMinute', 'maxSendPerHour', 'maxMessageChars', 'maxGapMs', 'gapBaseMs', 'gapPerCharMs']) {
              if (merged.send[k] !== undefined) {
                const n = Number(merged.send[k]);
                merged.send[k] = Number.isFinite(n) ? n : current.send?.[k] ?? 0;
                // 次数/毫秒/字符数统一非负取整；概率字段单独 clamp。
                if (k !== 'longGapProbability') merged.send[k] = Math.max(0, Math.round(merged.send[k]));
              }
            }
            if (merged.send.longGapProbability !== undefined) merged.send.longGapProbability = Math.min(1, Math.max(0, Number(merged.send.longGapProbability) || 0));
            if (merged.send.burstEnabled !== undefined) merged.send.burstEnabled = merged.send.burstEnabled === true;
            if (merged.send.recommendedHint !== undefined) merged.send.recommendedHint = String(merged.send.recommendedHint ?? '');
            if (body.send.intervalOverrides !== undefined) {
              // 按会话覆盖冷却间隔：{ "group:10001": 60000 }；键不合法/值非正数的条目直接丢弃。
              const rawOverrides = body.send.intervalOverrides;
              const cleanOverrides = {};
              if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
                for (const [rawKey, rawValue] of Object.entries(rawOverrides)) {
                  const canonical = canonicalV2Key(rawKey);
                  const n = Number(rawValue);
                  if (canonical && Number.isFinite(n) && n > 0) cleanOverrides[canonical] = Math.min(24 * 60 * 60 * 1000, Math.round(n));
                }
              }
              merged.send.intervalOverrides = cleanOverrides;
            }
          }
          // wait：数值归一化
          if (body.wait && typeof body.wait === 'object') {
            merged.wait = { ...(current.wait ?? {}), ...body.wait };
            for (const k of ['defaultMs', 'minMs', 'maxMs', 'defaultQuietMs', 'minQuietAfterNewMs']) {
              if (merged.wait[k] !== undefined) {
                const n = Number(merged.wait[k]);
                merged.wait[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.wait?.[k] ?? 5000;
              }
            }
          }
          // proactive：主动机会参数
          if (body.proactive && typeof body.proactive === 'object') {
            merged.proactive = { ...(current.proactive ?? {}), ...body.proactive };
            for (const k of ['checkIntervalMinMs', 'checkIntervalMaxMs', 'idleThresholdMs', 'probability', 'maxPerDay', 'ownerMaxPerDay']) {
              if (merged.proactive[k] !== undefined) {
                const n = Number(merged.proactive[k]);
                merged.proactive[k] = Number.isFinite(n) ? n : current.proactive?.[k] ?? 0;
                // 毫秒类字段统一非负取整；概率字段单独 clamp。
                if (k !== 'probability') merged.proactive[k] = Math.max(0, Math.round(merged.proactive[k]));
              }
            }
            if (merged.proactive.enabled !== undefined) merged.proactive.enabled = merged.proactive.enabled === true;
            if (merged.proactive.probability !== undefined) merged.proactive.probability = Math.min(1, Math.max(0, Number(merged.proactive.probability) || 0));
          }
          // sticker：表情包体系参数归一化
          if (body.sticker && typeof body.sticker === 'object') {
            merged.sticker = { ...(current.sticker ?? {}), ...body.sticker };
            if (merged.sticker.enabled !== undefined) merged.sticker.enabled = merged.sticker.enabled === true;
            for (const k of ['syncTtlMs', 'maxListCount', 'promptMaxStickers']) {
              if (merged.sticker[k] !== undefined) {
                const n = Number(merged.sticker[k]);
                merged.sticker[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.[k] ?? 0;
              }
            }
            if (merged.sticker.maxListCount !== undefined) merged.sticker.maxListCount = Math.min(500, Math.max(1, merged.sticker.maxListCount));
            if (merged.sticker.promptMaxStickers !== undefined) merged.sticker.promptMaxStickers = Math.min(30, Math.max(1, merged.sticker.promptMaxStickers));
            if (merged.sticker.includeInPrompt !== undefined) merged.sticker.includeInPrompt = merged.sticker.includeInPrompt === true;
            if (body.sticker.collect && typeof body.sticker.collect === 'object') {
              merged.sticker.collect = { ...(current.sticker?.collect ?? {}), ...body.sticker.collect };
              if (merged.sticker.collect.enabled !== undefined) merged.sticker.collect.enabled = merged.sticker.collect.enabled === true;
              for (const k of ['maxPerMinute', 'maxPerHour', 'maxRemarkChars']) {
                if (merged.sticker.collect[k] !== undefined) {
                  const n = Number(merged.sticker.collect[k]);
                  merged.sticker.collect[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.collect?.[k] ?? 0;
                }
              }
            }
          }
          // feedback：数值/布尔归一化
          if (body.feedback && typeof body.feedback === 'object') {
            merged.feedback = { ...(current.feedback ?? {}), ...body.feedback };
            if (merged.feedback.maxLength !== undefined) {
              const n = Number(merged.feedback.maxLength);
              merged.feedback.maxLength = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.feedback?.maxLength ?? 500;
            }
            if (merged.feedback.notifyOwnerOnError !== undefined) merged.feedback.notifyOwnerOnError = merged.feedback.notifyOwnerOnError === true;
          }
          // context：数值归一化
          if (body.context && typeof body.context === 'object') {
            merged.context = { ...(current.context ?? {}), ...body.context };
            for (const k of ['recentLimit', 'unreadLimit', 'contextWindow']) {
              if (merged.context[k] !== undefined) {
                const n = Number(merged.context[k]);
                merged.context[k] = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.context?.[k] ?? 20;
              }
            }
            for (const [name, fallback, min, max] of [['wakeMessageLimit', 12, 1, 100], ['wakeRecentLimit', 4, 0, 20], ['wakeMaxChars', 6000, 500, 20000]]) {
              const n = Number(merged.context[name] ?? fallback);
              merged.context[name] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
            }
            if (merged.context.inlineWakeMessages !== undefined) merged.context.inlineWakeMessages = merged.context.inlineWakeMessages === true;
          }
          if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
          if (merged.provideRecommendations !== undefined) merged.provideRecommendations = merged.provideRecommendations === true;
          if (merged.agentPreset !== undefined) merged.agentPreset = String(merged.agentPreset ?? '');
          if (body.roleOverrides !== undefined) {
            // 按会话指定人设：{ "group:10001": "角色名" }；角色名必须是 roles/ 下真实存在的文件。
            const rawRoleOverrides = body.roleOverrides;
            const cleanRoleOverrides = {};
            if (rawRoleOverrides && typeof rawRoleOverrides === 'object' && !Array.isArray(rawRoleOverrides)) {
              for (const [rawKey, rawValue] of Object.entries(rawRoleOverrides)) {
                const canonical = canonicalV2Key(rawKey);
                const name = sanitizeRoleName(String(rawValue ?? ''));
                if (canonical && name && !name.includes('..') && fs.existsSync(roleFilePath(name))) cleanRoleOverrides[canonical] = name;
              }
            }
            merged.roleOverrides = cleanRoleOverrides;
          }
          file.socialV2 = merged;
          atomicWriteJson(configFile, file);
          cfg.socialV2 = { ...(cfg.socialV2 ?? {}), ...merged };
          // 仅当“会影响默认唤醒配置”的字段变化时，才同步到仍使用默认配置的现有会话。
          // 避免只改发送/等待/工具开关时，意外重置正在等待的潜水/唤醒计划。
          const WAKE_DEFAULT_KEYS = [
            'defaultMode', 'recommendedDefaultInfinite',
            'recommendedSleepMinMs', 'recommendedSleepMaxMs',
            'recommendedProbability', 'recommendedKeywords',
            'recommendedAtMention', 'recommendedNameMention', 'recommendedQuestion', 'recommendedPoke',
            'sleepMinMs', 'sleepMaxMs', 'batchWindowMs'
          ];
          const wakeDefaultChanged = body.wake && typeof body.wake === 'object' &&
            WAKE_DEFAULT_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body.wake, k));
          if (wakeDefaultChanged) refreshAllDefaultWakeConfigsV2();
          log('控制台：二代仿真配置已更新');
          sendJson({ ok: true, config: cfg.socialV2 });
          return;
        }
        // ── 跨会话记忆（谁记得谁）：查看/手写「人」维度信息 ───────────────────
        // 只给控制台用（已在上面的 adminOnlyV2Paths 里挡掉 agent token）。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/cross-memory') {
          const rawKey = String(url.searchParams.get('key') ?? '').trim();
          const canonical = rawKey ? canonicalV2Key(rawKey) : '';
          const mem = readCrossMemory(ROOT);
          const people = readPeople(ROOT);
          const cm = crossMemoryConfig();
          const sources = canonical ? crossMemorySources(canonical, cm, Date.now(), mem) : [];
          // 顺手刷新昵称缓存，不阻塞回包。
          refreshFriendNamesOnce().catch(() => {});
          sendJson({
            ok: true,
            config: cm,
            key: canonical || null,
            sourceKeys: sources.map((item) => item.key),
            block: canonical ? formatCrossMemoryV2(canonical) : '',
            people: Object.entries(mem.people).map(([id, person]) => ({
              id,
              name: crossDisplayName(id, person, people),
              relation: person.relation,
              digest: person.digest,
              notes: person.notes,
              updatedAt: person.updatedAt
            })),
            names: people
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/cross-memory') {
          const body = await readBody();
          const id = String(body.id ?? '').trim();
          if (!/^\d{5,12}$/.test(id)) { sendJson({ ok: false, error: 'id 必须是 QQ 号' }, 400); return; }
          const mem = readCrossMemory(ROOT);
          upsertCrossPerson(mem, id, {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.relation !== undefined ? { relation: body.relation } : {}),
            ...(body.digest !== undefined ? { digest: body.digest } : {})
          });
          if (body.note !== undefined) addCrossNote(mem, id, { from: 'console', text: body.note });
          writeCrossMemory(ROOT, mem);
          const people = readPeople(ROOT);
          const person = mem.people[id] ?? {};
          sendJson({ ok: true, person: { id, ...person, name: crossDisplayName(id, person, people) } });
          return;
        }
        // ── 自我学习（风格/例句/好感）：查看、手动触发、清空 ─────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/learning') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const canonical = canonicalV2Key(key);
          if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!socialV2.conversations.has(canonical)) { sendJson({ ok: false, error: '会话不存在（还没有聊过天）' }, 404); return; }
          const st = getSocialV2State(canonical);
          sendJson({
            ok: true,
            key: canonical,
            config: cfg.socialV2?.learning ?? {},
            styleNotes: Array.isArray(st.styleNotes) ? st.styleNotes : [],
            styleAvoid: Array.isArray(st.styleAvoid) ? st.styleAvoid : [],
            fewshots: Array.isArray(st.fewshots) ? st.fewshots : [],
            affection: st.affection && typeof st.affection === 'object' ? st.affection : {},
            lastLearnedAt: Number(st.lastLearnedAt) || 0,
            lastLearnedCount: Number(st.lastLearnedCount) || 0,
            recentCount: Array.isArray(st.recentMessages) ? st.recentMessages.length : 0
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/learning') {
          const body = await readBody();
          const canonical = canonicalV2Key(String(body.key ?? '').trim());
          if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const st = getSocialV2State(canonical);
          if (body.action === 'learn') {
            if (!dshReady) { sendJson({ ok: false, error: 'DSH 当前不可用' }, 503); return; }
            if ((Array.isArray(st.recentMessages) ? st.recentMessages.length : 0) < 10) {
              sendJson({ ok: false, error: '这个会话的消息太少（至少 10 条）' }, 400);
              return;
            }
            st.lastLearnedAt = 0; // 手动触发不受冷却限制
            queueSlangTask(() => runStyleLearning(canonical));
            log(`控制台：手动触发风格学习 ${canonical}`);
            sendJson({ ok: true, key: canonical, queued: true });
            return;
          }
          if (body.action === 'set') {
            // 手动修正学习条目（不改学习机制，只覆盖已有内容）：用于纠正跑偏的风格/例句。
            const cleanList = (value, max, limit) => (Array.isArray(value) ? value : [])
              .map((x) => String(x ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max))
              .filter(Boolean)
              .slice(-limit);
            if (Array.isArray(body.styleNotes)) st.styleNotes = cleanList(body.styleNotes, 80, STYLE_MAX);
            if (Array.isArray(body.styleAvoid)) st.styleAvoid = cleanList(body.styleAvoid, 80, AVOID_MAX);
            if (Array.isArray(body.fewshots)) {
              st.fewshots = body.fewshots
                .map((x) => ({ user: String(x?.user ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120), bot: String(x?.bot ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120) }))
                .filter((x) => x.user && x.bot)
                .slice(-FEWSHOT_MAX);
            }
            saveSocialV2State();
            log(`控制台：已手动更新 ${canonical} 的学习条目`);
            sendJson({ ok: true, key: canonical, styleNotes: st.styleNotes, styleAvoid: st.styleAvoid, fewshots: st.fewshots });
            return;
          }
          if (body.action === 'clear') {
            st.styleNotes = [];
            st.styleAvoid = [];
            st.fewshots = [];
            st.affection = {};
            st.lastLearnedAt = 0;
            st.lastLearnedCount = 0;
            saveSocialV2State();
            log(`控制台：已清空 ${canonical} 的学习结果`);
            sendJson({ ok: true, key: canonical, cleared: true });
            return;
          }
          sendJson({ ok: false, error: '未知 action（支持 learn / clear）' }, 400);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/activity') {
          sendJson({ ok: true, paused: socialV2.paused });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/activity') {
          const body = await readBody();
          const paused = body.paused === true;
          socialV2.paused = paused;
          if (paused) {
            clearAllSocialV2Timers();
            log('控制台：二代 AI 已暂停（唤醒/等待任务已停止）');
          } else {
            log('控制台：二代 AI 已恢复');
            for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          }
          saveSocialV2State();
          sendJson({ ok: true, paused: socialV2.paused });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/reset') {
          sessionEpoch++;
          sessionPromises.clear();
          clearAllSocialV2Timers();
          drainAllPromptQueues('二代状态已重置');
          for (const key of [...socialV2.conversations.keys()]) {
            const sid = state.sessions[key];
            if (sid) {
              delete state.sessions[key];
              // 与 retireSession / session-reset / workspace-reset 一致：先让 DSH 停下这个会话的活。
              // 少了这一步，DSH 会继续跑完在途/排队的 turn（token 照烧、副作用照做），
              // 而桥接这边已经把所有映射删掉 —— 输出被静默丢弃，agentToken 也已轮换（它的 MCP 发送全部 403）。
              stopRetiredSessionWork(sid, key);
              sessionModels.delete(sid);
              modelAppliedSessions.delete(sid);
              reverse.delete(sid);
              collectors.delete(sid);
              v2TurnStartAt.delete(sid);
              turnLeaseNoted.delete(sid);
              toolCallNames.delete(sid);
              pendingSendToolCalls.delete(sid);
              sendToolSucceededSessions.delete(sid);
              // 订阅也要退掉，否则它会在每次重连时被重新 follow 并重发整份快照。
              api.events.forget?.(sid);
            }
            delete state.sessionPolicies[key];
            forgetAgentToken(key);
            socialV2.conversations.delete(key);
            seenForwardIds.delete(key);
          }
          saveState();
          pendingWakeKeys.clear();
          clearAllPendingWakeLeases();
          wakeConfigUpdatedKeys.clear();
          markReadCalledKeys.clear();
          wakeConfigMissCount.clear();
          socialV2.paused = false;
          try { atomicWriteJson(SOCIAL_V2_FILE, { conversations: {} }); } catch (error) { log('重置二代状态：写空状态文件失败:', error?.message ?? error); }
          log('控制台：二代 AI 状态已重置（会话、定时器、唤醒配置已清空，工具日志保留）');
          sendJson({ ok: true });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/state') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('socialState')) { sendJson({ ok: false, error: '工具未启用：qq_social_state' }, 403); return; }
          const st = getSocialV2State(key);
          // R8：「叫醒次数」和「真的开口次数」分开给，别把检查次数说成发言次数。
          const plan = proactivePlanV2(key);
          const quota = proactiveQuotaV2(key, st, plan);
          sendJson({
            ok: true,
            key,
            wakeConfig: st.wakeConfig,
            wakeSafety: computeWakeSafetyV2(st.wakeConfig, key),
            unreadCount: st.unread.length,
            recentCount: st.recentMessages.length,
            lastWakeReason: st.lastWakeReason,
            lastAiReplyAt: st.lastAiReplyAt,
            proactive: {
              checksToday: quota.used,
              speaksToday: proactiveSpeakCountV2(st),
              maxPerDay: quota.max,
              remaining: Math.max(0, quota.max - quota.used),
              minGapMs: plan.minGapMs,
              windows: plan.windows,
              pendingWakeAt: Number(st.proactivePendingWakeAt) || 0
            }
          });
          return;
        }
        // ── 日记（按会话隔离，2026-10-21）────────────────────────────────
        // 写/读都靠 x-agent-token 反查会话 key：MCP 工具不再依赖模型自己传 key，
        // 也不会被引导写进别人的日记本。旧全局日记不会自动分配给会话。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/diary/write') {
          const agentToken = req.headers['x-agent-token'];
          const key = keyForAgentToken(agentToken);
          if (!key) { sendJson({ ok: false, error: 'agent token 无效：日记按会话隔离，必须带该会话的令牌' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          let body;
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? '请求体无效' }, error?.statusCode ?? 400); return; }
          try {
            if (organs.enabled) {
              const res = organs.handleTool(key, 'diary.write', { text: body?.text, title: body?.title, mood: body?.mood, tags: body?.tags });
              if (res?.error) throw new Error(res.error);
              const data = res?.data ?? {};
              log(`[reserved2] 日记写入 ${key}：${data.day} ${data.time}${data.title ? '（' + data.title + '）' : ''} [${data.tier ?? 'normal'}]`);
              sendJson({ ok: true, key, ...data });
              return;
            }
            const saved = writeDiary(ROOT, { text: body?.text, title: body?.title, mood: body?.mood, tags: body?.tags }, new Date(), key);
            log(`[reserved2] 日记写入 ${key}：${saved.day} ${saved.time}${saved.title ? '（' + saved.title + '）' : ''}`);
            sendJson({ ok: true, key, day: saved.day, time: saved.time, title: saved.title, entriesToday: saved.entriesToday });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '写日记失败' }, 400);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/diary/read') {
          const agentToken = req.headers['x-agent-token'];
          const key = keyForAgentToken(agentToken);
          if (!key) { sendJson({ ok: false, error: 'agent token 无效：日记按会话隔离，必须带该会话的令牌' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          const n = Math.max(1, Math.min(7, Number(url.searchParams.get('n') ?? 2) || 2));
          const day = String(url.searchParams.get('day') ?? '').trim();
          try {
            if (organs.enabled) {
              const query = String(url.searchParams.get('query') ?? '').trim();
              const all = String(url.searchParams.get('all') ?? '') === '1';
              const res = organs.handleTool(key, 'diary.read', { days: n, query, all, limit: 20 });
              if (res?.error) throw new Error(res.error);
              sendJson({ ok: true, key, ...(res?.data ?? {}) });
              return;
            }
            const data = readDiary(ROOT, { n, day: day || undefined, key });
            sendJson({ ok: true, key, days: data.days, entries: data.entries, truncated: data.truncated });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '读日记失败' }, 400);
          }
          return;
        }
        // ── 器官工具入口（2026-10-24）：MCP 用 x-agent-token 反查会话，再分发给各器官 ──
        if (req.method === 'POST' && url.pathname === '/api/socialV2/organs/tool') {
          const agentToken = req.headers['x-agent-token'];
          const key = keyForAgentToken(agentToken);
          if (!key) { sendJson({ ok: false, error: 'agent token 无效：器官工具按会话隔离' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          let body;
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? '请求体无效' }, error?.statusCode ?? 400); return; }
          const result = organs.handleTool(key, body?.tool, body?.args ?? {});
          if (result?.error) { sendJson({ ok: false, error: result.error }, 400); return; }
          sendJson({ ok: true, key, reply: result?.reply ?? '', data: result?.data ?? null });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/organs/status') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          // 控制台要能看出「配置值 / 运行值 / 需重启」（2026-10-24 R2）：
          // 器官系统在进程启动时定型（ORGANS_OFF 环境变量也在那时生效），改完 config.json
          // 不重启是**不会**生效的。旧版只回运行值，容易让人以为保存即生效。
          const runtime = {
            enabled: organs.enabled,
            shadow: organs.shadow,
            budget: organs.budget,
            envOff: Boolean(organs.envOff),
          };
          let config = null;
          let configError = '';
          try {
            const file = readJsonSafe(path.join(ROOT, 'config.json'), {});
            if (file && typeof file === 'object' && !Array.isArray(file)) {
              const normalized = normalizeOrganConfig(file.organs);
              // budgetOwner（2026-10-28）：owner 私聊专用的注入预算；控制台要能看见它，
              // 否则在这页把 budget 调大，owner 私聊其实纹丝不动，容易误判「改了没生效」。
              config = { enabled: normalized.enabled, shadow: normalized.shadow, budget: normalized.budget, budgetOwner: normalized.budgetOwner, issues: normalized.issues };
            } else {
              configError = 'config.json 顶层不是对象，无法核对配置值';
            }
          } catch (error) {
            configError = String(error?.message ?? error);
          }
          const mismatch = Boolean(config) && (
            config.enabled !== runtime.enabled
            || config.shadow !== runtime.shadow
            || JSON.stringify(config.budget) !== JSON.stringify(runtime.budget)
          );
          // 环境变量压着的时候，重启也换不来配置里的开关，别误导人。
          const restartRequired = mismatch && !runtime.envOff;
          const hint = runtime.envOff
            ? '本进程被环境变量 ORGANS_OFF=1 强制关闭；它优先于 config.json，去掉环境变量并重启才会打开。'
            : restartRequired
              ? 'config.json 与运行值不一致：需要重启桥接进程才生效。'
              : mismatch ? '配置值与运行值不一致，但本进程被环境变量锁定，重启也不会改变。' : '运行值与 config.json 一致。';
          sendJson({
            ok: true,
            enabled: organs.enabled,
            shadow: organs.shadow,
            envOff: Boolean(organs.envOff),
            status: organs.status(key || null),
            config,
            runtime,
            restart: { required: restartRequired, mismatch, error: configError, hint },
          });
          return;
        }
        // 结算预演（只读）：下一次凌晨结算会发生什么，不改任何状态。
        // GET ?key=private:123&at=2026-10-25T04:05:00+08:00（at 可省略，默认下一次 4:05）
        if (req.method === 'GET' && url.pathname === '/api/socialV2/organs/settle-preview') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: '缺少 key' }, 400); return; }
          const atRaw = String(url.searchParams.get('at') ?? '').trim();
          const at = atRaw ? new Date(atRaw) : organs.nextSettleTime();
          if (Number.isNaN(at.getTime())) { sendJson({ ok: false, error: 'at 不是合法时间' }, 400); return; }
          sendJson({ ok: true, key, preview: organs.previewSettle(key, at) });
          return;
        }
        // 夜间沉淀（2026-10-25 第二轮）：GET 看状态/候选；POST run 触发一次（可只预览）；POST apply 应用已存候选。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/organs/consolidation') {
          const keyRaw = String(url.searchParams.get('key') ?? '').trim();
          const day = String(url.searchParams.get('day') ?? '').trim();
          const key = canonicalV2Key(keyRaw);
          if (!key) { sendJson({ ok: false, error: 'key 无效' }, 400); return; }
          sendJson({
            ok: true,
            key,
            enabled: organs.consolidationEnabled,
            autoApply: organs.consolidationAutoApply,
            status: organs.consolidationStatus(key),
            // 不带 day 时按默认目标日（昨天）返回候选，控制台不用自己算日期。
            preview: organs.consolidationPreview(key, day),
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/organs/consolidation/run') {
          let body;
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? '请求体无效' }, error?.statusCode ?? 400); return; }
          const key = canonicalV2Key(body?.key);
          if (!key) { sendJson({ ok: false, error: 'key 无效' }, 400); return; }
          const day = String(body?.day ?? '').trim();
          void organs.runConsolidation(key, new Date(), { day, autoApply: body?.autoApply !== false, force: body?.force === true })
            .catch((error) => log('[organs] 控制台触发沉淀失败：', error?.message ?? error));
          sendJson({ ok: true, key, started: true, autoApply: body?.autoApply !== false });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/organs/consolidation/apply') {
          let body;
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? '请求体无效' }, error?.statusCode ?? 400); return; }
          const key = canonicalV2Key(body?.key);
          if (!key) { sendJson({ ok: false, error: 'key 无效' }, 400); return; }
          const result = organs.consolidationApply(key, body?.day);
          sendJson({ ok: result.ok !== false, key, ...result });
          return;
        }
        // 丢弃这批候选（2026-10-25，后续三件事 ③）：保留记录备查，之后 apply 会拒绝。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/organs/consolidation/discard') {
          let body;
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? '请求体无效' }, error?.statusCode ?? 400); return; }
          const key = canonicalV2Key(body?.key);
          if (!key) { sendJson({ ok: false, error: 'key 无效' }, 400); return; }
          const result = organs.consolidationDiscard(key, body?.day);
          sendJson({ ok: result.ok !== false, key, ...result });
          return;
        }
        // 控制台人工修订（第三轮）：列 / 改 / 删。只给控制台用（adminOnlyV2Paths 已挡 agent token）。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/organs/entries') {
          const key = canonicalV2Key(String(url.searchParams.get('key') ?? '').trim());
          if (!key) { sendJson({ ok: false, error: 'key 无效' }, 400); return; }
          sendJson({ ok: true, ...organs.adminEntries(key) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/organs/entry/update') {
          let body;
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? '请求体无效' }, error?.statusCode ?? 400); return; }
          const key = canonicalV2Key(body?.key);
          if (!key) { sendJson({ ok: false, error: 'key 无效' }, 400); return; }
          try {
            const result = organs.adminUpdate(key, body);
            log(`[organs] 控制台修订 ${key} ${body?.kind}/${body?.id}`);
            sendJson({ ok: true, key, result });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '修订失败' }, 400);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/organs/entry/delete') {
          let body;
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? '请求体无效' }, error?.statusCode ?? 400); return; }
          const key = canonicalV2Key(body?.key);
          if (!key) { sendJson({ ok: false, error: 'key 无效' }, 400); return; }
          try {
            const result = organs.adminDelete(key, body);
            log(`[organs] 控制台删除 ${key} ${body?.kind}/${body?.id}`);
            sendJson({ ok: true, key, result });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '删除失败' }, 400);
          }
          return;
        }
        // 器官事件（trace）：给控制台「器官与记忆」页看它今天醒来/注入/结算了什么。
        // GET ?key=private:123&day=2026-10-24&limit=80
        // day 只接受真实存在的 YYYY-MM-DD：旧实现直接拼进 path.join，
        // day=../../sessions 可以读到 organs/trace 以外的任何 .jsonl。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/organs/trace') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const day = String(url.searchParams.get('day') ?? '').trim();
          const limit = Math.max(1, Math.min(300, Number(url.searchParams.get('limit') || 80) || 80));
          const dayKey = day || formatDayKeyLocal(new Date());
          if (!isValidDayKey(dayKey)) {
            sendJson({ ok: false, error: 'day 必须是合法的 YYYY-MM-DD 日期' }, 400);
            return;
          }
          const traceDir = path.resolve(STATE_DIR, 'organs', 'trace');
          const file = path.resolve(traceDir, `${dayKey}.jsonl`);
          if (file !== path.join(traceDir, `${dayKey}.jsonl`) || !file.startsWith(traceDir + path.sep)) {
            sendJson({ ok: false, error: 'day 解析后的路径越界' }, 400);
            return;
          }
          let lines = [];
          try {
            const raw = fs.readFileSync(file, 'utf8');
            lines = raw.split(/\r?\n/).filter(Boolean);
          } catch {
            lines = [];
          }
          const picked = key ? lines.filter((line) => line.includes(`"key":"${key}"`)) : lines;
          const entries = [];
          for (const line of picked.slice(-limit).reverse()) {
            try {
              const obj = JSON.parse(line);
              if (key && obj.key !== key) continue;
              entries.push(obj);
            } catch {
              entries.push({ ts: '', type: 'raw', text: line });
            }
          }
          sendJson({ ok: true, day: dayKey, key: key || null, count: entries.length, entries });
          return;
        }
        // ── 人味仪表盘（P2-9）：采集指标 + 判断，返回 JSON 或文本报告 ─────────
        // GET ?key=private:123&days=1&format=text
        if (req.method === 'GET' && url.pathname === '/api/persona/audit') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!/^(private|group):[1-9]\d*$/.test(key)) { sendJson({ ok: false, error: '请提供有效的会话 key（private:账号 或 group:群号）' }, 400); return; }
          const days = Math.max(1, Math.min(30, Number(url.searchParams.get('days') ?? 1) || 1));
          const format = String(url.searchParams.get('format') ?? 'json');
          try {
            const metrics = collectPersonaMetrics({ stateDir: STATE_DIR, key, days });
            if (format === 'text') {
              res.writeHead(metrics.ok ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8' });
              res.end(formatAuditReport(metrics));
              return;
            }
            sendJson(metrics);
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '采集失败' }, 500);
          }
          return;
        }


        // GET  ?key=private:123              → 该会话解析后的 mode/preset/model/effort
        // POST {key, mode?, preset?, model?, reasoningEffort?, clear?} → 写覆盖并落盘
        // 只有 model / effort 会影响正在跑的链路；mode / preset 仍以进程级 currentMode 为准，
        // 这里先把它们读出来，是为了让切换策略时只改一个调用点。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/policy') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          let policy;
          try { policy = sessionRouterFor().policyFor(key); }
          catch (error) { sendJson({ ok: false, error: error?.message ?? '会话 key 无效' }, 400); return; }
          // R8-A：控制台要看「实际生效值」，而不只是覆盖项本身。
          const plan = proactivePlanV2(key);
          const override = (cfg.socialV2?.proactive?.sessionOverrides ?? {})[canonicalV2Key(key) || key];
          const overrideKeys = override && typeof override === 'object' ? Object.keys(override) : [];
          const sourceOf = (name) => (overrideKeys.includes(name) ? 'session' : 'global');
          sendJson({
            ok: true,
            key,
            policy,
            modeAllowed: (() => { try { return sessionRouterFor().modeAllowsKey(key); } catch { return false; } })(),
            effective: {
              model: modelForConversation(key) || String(cfg.dsh?.model || 'deepseek-flash'),
              reasoningEffort: effortForConversation(key),
              modelSource: policy?.model ? 'session' : 'global',
              effortSource: policy?.reasoningEffort ? 'session' : 'global',
              role: (() => { try { return roleNameForConversation(key) || ''; } catch { return ''; } })(),
              proactive: {
                enabled: plan.enabled,
                windows: plan.windows,
                maxPerDay: plan.maxPerDay,
                ownerMaxPerDay: plan.ownerMaxPerDay,
                minGapMs: plan.minGapMs,
                checkIntervalMinMs: plan.checkIntervalMinMs,
                checkIntervalMaxMs: plan.checkIntervalMaxMs,
                idleThresholdMs: plan.idleThresholdMs,
                sources: {
                  enabled: sourceOf('enabled'),
                  windows: sourceOf('windows'),
                  maxPerDay: sourceOf('maxPerDay'),
                  minGapMs: sourceOf('minGapMs'),
                  idleThresholdMs: sourceOf('idleThresholdMs'),
                  checkIntervalMinMs: sourceOf('checkIntervalMinMs'),
                  checkIntervalMaxMs: sourceOf('checkIntervalMaxMs')
                }
              }
            },
            presetIds: dshPresetIds,
            globalMode: currentMode
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/policy') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          const overrides = { ...sessionPolicyOverrides() };
          const existing = overrides[key] && typeof overrides[key] === 'object' ? overrides[key] : {};
          try {
            if (body.clear === true) {
              delete overrides[key];
            } else {
              const mode = String(body.mode ?? existing.mode ?? (currentMode === 'closed-agent' ? 'closed-agent' : currentMode)).trim();
              const presetTable = sessionRouterFor().modePresets;
              const presets = presetTable[mode] ?? [];
              const preset = String(body.preset ?? existing.preset ?? presets[0] ?? '').trim();
              let effort = null;
              if (body.reasoningEffort !== undefined && body.reasoningEffort !== null && String(body.reasoningEffort).trim() !== '') {
                effort = normalizeReasoningEffort(body.reasoningEffort);
              } else if (existing.reasoningEffort) {
                effort = existing.reasoningEffort;
              }
              let model = null;
              if (body.model !== undefined && body.model !== null && String(body.model).trim() !== '') {
                model = String(body.model).trim();
                if (model.length > 64) throw new TypeError('model 过长');
              } else if (existing.model) {
                model = existing.model;
              }
              // 先让 router 校验（preset 必须属于 mode、closed-agent 只能给 owner 私聊），
              // 校验通过才落盘 —— 写坏的策略绝不进 config.json。
              sessionRouterFor().setConversation(key, { mode, preset, model, reasoningEffort: effort, updatedBy: 'console' });
              overrides[key] = { mode, preset, model, reasoningEffort: effort };
            }
            const configFile = path.join(ROOT, 'config.json');
            const file = readConfigObject(configFile);
            file.socialV2 = { ...(file.socialV2 ?? {}), sessionPolicies: overrides };
            atomicWriteJson(configFile, file);
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '策略写入失败' }, 400);
            return;
          }
          cfg.socialV2 = { ...(cfg.socialV2 ?? {}), sessionPolicies: overrides };
          // 让已有会话在下一条消息重新 selectModel
          modelSelectionEpoch += 1;
          let policy = null;
          try { policy = sessionRouterFor().policyFor(key); } catch {}
          log(`控制台：会话策略已更新 ${key} -> ${JSON.stringify(overrides[key] ?? '默认')}`);
          sendJson({ ok: true, key, policy, cleared: body.clear === true });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/socialV2/prompt') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getPrompt')) { sendJson({ ok: false, error: '工具未启用：qq_get_prompt' }, 403); return; }
          const st = getSocialV2State(key);
          // 让 prompt 里的表情摘要尽量新鲜：按 TTL 同步一次 QQ 收藏表情（失败不阻塞）。
          if (cfg.socialV2?.sticker?.enabled !== false) {
            try { await syncStickerLibrary(false); } catch {}
          }
          const conversationRoleName = roleNameForConversation(key);
          const toolMap = {
            getPrompt: 'qq_get_prompt',
            getUnread: 'qq_get_unread_messages',
            getRecent: 'qq_get_recent_messages',
            socialState: 'qq_social_state',
            sendGroup: 'qq_send_group_message',
            sendPrivate: 'qq_send_private_message',
            reply: 'qq_reply',
            sendBurst: 'qq_send_burst',
            sendMessage: 'qq_send_message',
            waitMessages: 'qq_wait_for_messages',
            feedback: 'qq_report_feedback',
            getMyRecent: 'qq_get_my_recent_messages',
            getMessageDetail: 'qq_get_message_detail',
            getActiveMembers: 'qq_get_active_members',
            setWakeConfig: 'qq_set_wake_config',
            markRead: 'qq_mark_read',
            memory: 'qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear',
            slangQuery: 'qq_slang_query',
            slangSubmit: 'qq_slang_submit',
            getImages: 'qq_get_message_images',
            getForwardMsg: 'qq_get_forward_msg',
            sendPoke: 'qq_send_poke',
            listStickers: 'qq_list_stickers',
            getStickerImage: 'qq_get_sticker_image',
            sendSticker: 'qq_send_sticker',
            setStickerRemark: 'qq_set_sticker_remark',
            stickerNote: 'qq_sticker_note',
            stickerRemember: 'qq_sticker_remember',
            stickerTaste: 'qq_sticker_taste',
            collectSticker: 'qq_collect_sticker',
            getSelfImage: 'qq_get_self_image',
            sendVoice: 'qq_send_voice / qq_list_voices',
            topupQr: 'qq_topup_qr'
          };
          const tools = cfg.socialV2?.tools ?? {};
          const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker', 'stickerRemember', 'stickerTaste']);
          const enabledTools = [];
          for (const [flag, name] of Object.entries(toolMap)) {
            if (tools[flag] !== false && !(stickerToolFlags.has(flag) && !stickerEnabled())) enabledTools.push(name);
          }
          // 器官工具不受 socialV2.tools 开关控制（一直注册），只随器官总开关出现。
          // 这里必须如实列出，否则 qq_get_prompt 会让模型以为只能写短期记忆（2026-10-25）。
          if (organs.enabled) {
            enabledTools.push('qq_write_diary / qq_read_diary / qq_diary_act', 'qq_schedule', 'qq_portrait', 'qq_heart', 'qq_memory_search');
          }
          sendJson({
            ok: true,
            key,
            time: new Date().toISOString(),
            // 机器人自己的身份：agent 需要它才能把「@樰」对到自己身上（issue #29）。
            self: {
              nickname: selfDisplayName || null,
              userId: selfUserId || null,
              line: selfIdentityTextV2().trim() || null
            },
            role: { name: conversationRoleName || null, hint: currentMode === 'reserved2' ? currentRoleHintV2(conversationRoleName) : currentRoleHint(conversationRoleName) },
            recommended: cfg.socialV2?.provideRecommendations === false ? null : {
              wake: cfg.socialV2?.wake ?? {},
              send: sendAdviceFor(key),
              wait: cfg.socialV2?.wait ?? {},
              proactive: cfg.socialV2?.proactive ?? {}
            },
            // 本次唤醒提示里实际会注入的两行（图片记忆 / 热榜），方便控制台核对。
            injectLines: {
              stickerMemory: stickerMemoryPromptLine(),
              hotTrends: formatHotTrendsLineV2()
            },
            enabledTools,
            replyTiming: replyTimingV2(st, key),
            unreadCount: st.unread.length,
            recentCount: st.recentMessages.length,
            currentWakeConfig: st.wakeConfig,
            wakeSafety: computeWakeSafetyV2(st.wakeConfig, key),
            memory: formatMemoryV2(st),
            // 跨会话记忆（别的私聊里那个人的近况）；没有内容时为空字符串。
            crossMemory: formatCrossMemoryV2(key),
            learning: {
              style: Array.isArray(st.styleNotes) ? st.styleNotes : [],
              avoid: Array.isArray(st.styleAvoid) ? st.styleAvoid : [],
              fewshots: Array.isArray(st.fewshots) ? st.fewshots : [],
              affection: st.affection && typeof st.affection === 'object' ? st.affection : {}
            },
            // 完整唤醒提示词预览（只读；reason 用 preview，不代表真实唤醒原因）。
            // 控制台用它核对「这轮可以不回」这类随机注入行是否真的会进提示词。
            wakePromptPreview: buildWakePromptV2(key, 'preview', { consumeCompactionNotice: false, consumeWakeReminderNotice: false, traceOrgans: false, previewOrgans: true }),
            participation: formatParticipationV2(st),
            slang: {
              enabled: cfg.slang?.enabled !== false,
              entries: confirmedSlangListV2(),
              block: buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8)
            },
            stickers: {
              enabled: cfg.socialV2?.sticker?.enabled !== false,
              total: stickerEntries.length,
              externalEnabled: stickerExternalEnabledFor(key),
              externalTotal: stickerCatalog?.size || 0,
              context: cfg.socialV2?.sticker?.includeInPrompt !== false
                ? buildStickerContext(stickerEntries, cfg.socialV2?.sticker?.promptMaxStickers ?? 8, { external: externalStickersForPrompt(key) })
                : '',
              strategy: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerStrategyHint() : '',
              taste: cfg.socialV2?.sticker?.includeInPrompt !== false ? stickerTastePromptSection() : ''
            },
            // 语音库摘要：让 AI 一开始就知道有哪些语音可发（真发之前用 qq_list_voices 看详情）。
            voices: cfg.socialV2?.voice?.enabled === false ? { enabled: false } : {
              enabled: true,
              total: voiceLibrary().length,
              names: voiceLibrary().slice(0, 12).map((v) => v.name),
              maxSeconds: voiceCfg().maxSeconds,
              hint: '可用 qq_list_voices 查看语音库，再用 qq_send_voice 把其中一个当语音发出去'
            }
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/unread') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getUnread')) { sendJson({ ok: false, error: '工具未启用：qq_get_unread_messages' }, 403); return; }
          const afterRaw = url.searchParams.get('afterSeq');
          const afterSeq = afterRaw === null ? null : Number(afterRaw);
          if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
            sendJson({ ok: false, error: 'afterSeq 必须是非负安全整数；从最早未读开始请传 0' }, 400);
            return;
          }
          const st = getSocialV2State(key);
          // Preserve the old tail read by default; cursor paging lets a backlog
          // larger than one response be read completely, even outside recent.
          const messages = afterSeq === null ? st.unread.slice(-limit)
            : st.unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
          sendJson({ ok: true, key, unreadCount: st.unread.length, messages, readThroughSeq });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/recent') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return; }
          const st = getSocialV2State(key);
          const start = Math.max(0, st.recentMessages.length - offset - limit);
          const end = Math.max(0, st.recentMessages.length - offset);
          const messages = st.recentMessages.slice(start, end);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
          sendJson({ ok: true, key, messages, readThroughSeq });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/mark-read') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('markRead')) { sendJson({ ok: false, error: '工具未启用：qq_mark_read' }, 403); return; }
          const st = getSocialV2State(key);
          // 注意：不带 throughSeq 的调用会清空全部未读，这是**有意保留的兼容语义**
          // （旧 preset 与「没有水位」的收尾调用；见 acknowledgeMessagesV2 的注释与
          // test-token-economy 的 legacy 用例）。当前 preset 会明确要求带上 readThroughSeq 水位。
          const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
          const markedCount = acknowledgeMessagesV2(st, throughSeq);
          st.lastActionAt = Date.now();
          st.wakeConfig.noActionCount = 0;
          // 防止“有限潜水被 timeout 唤醒后 sleepUntil 被清空、又 mark_read 收尾”导致无定时器无触发条件的静默态。
          if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) {
            st.wakeConfig.infinite = true;
          }
          ensureWakeableV2(st, { key });
          st.wakeConfig.confirmedAt = Date.now();
          st.wakeConfig.confirmedBy = 'mark_read';
          // P0-2：不再用 400 拦住收尾；如果当前是潜水配置且刚聊过，改成服务端 2 分钟安静窗口。
          const sleepPending = isSleepingConfigV2(st.wakeConfig) && needsSleepQuietWindowV2(st)
            ? armSleepIntentV2(key, st, st.wakeConfig, 'mark_read')
            : false;
          markReadCalledKeys.add(key);
          saveSocialV2State();
          log(`[reserved2] 控制台/工具标记 ${key} 未读已读：${markedCount} 条，已确认下一次唤醒配置`);
          sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), sleepPending, sleepQuietMs: sleepPending ? preSleepQuietMsV2() : 0, sleepQuietRemainingMs: sleepQuietRemainingMsV2(st), wakeGuaranteed: computeWakeSafetyV2(st.wakeConfig, key).guaranteed, wakeSafety: computeWakeSafetyV2(st.wakeConfig, key), wakeConfig: st.wakeConfig });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wake-config') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('setWakeConfig')) { sendJson({ ok: false, error: '工具未启用：qq_set_wake_config' }, 403); return; }
          const st = getSocialV2State(key);
          const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
          // Preserve the deployed behavior: with markRead disabled, update wake configuration only.
          const acknowledgeOnClose = throughSeq !== null && v2ToolEnabled('markRead');
          const input = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {};
          const current = st.wakeConfig;
          const inputTriggers = input.triggers && typeof input.triggers === 'object' && !Array.isArray(input.triggers) ? input.triggers : {};
          const normalizeTriggerBool = (name, fallback) => {
            if (name in inputTriggers) return inputTriggers[name] === true;
            return fallback;
          };
          const rawKeywords = inputTriggers.keywords;
          const nextKeywords = rawKeywords !== undefined
            ? (Array.isArray(rawKeywords)
                ? rawKeywords.map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 50).map((k) => k.slice(0, 100))
                : [])
            : (Array.isArray(current.triggers.keywords) ? current.triggers.keywords.slice(0, 50).map((k) => String(k).slice(0, 100)) : []);
          const next = {
            ...current,
            mode: input.mode === 'active' ? 'active' : input.mode === 'diving' ? 'diving' : current.mode,
            infinite: typeof input.infinite === 'boolean' ? input.infinite : current.infinite,
            sleepUntil: current.sleepUntil,
            triggers: {
              // 只带已知字段（见 WAKE_TRIGGER_KEYS 的说明）；未知键一律丢弃。
              ...pickWakeTriggersV2(inputTriggers, current.triggers),
              atMention: normalizeTriggerBool('atMention', current.triggers.atMention === true),
              nameMention: normalizeTriggerBool('nameMention', current.triggers.nameMention === true),
              question: normalizeTriggerBool('question', current.triggers.question === true),
              anyMessage: normalizeTriggerBool('anyMessage', current.triggers.anyMessage === true),
              poke: normalizeTriggerBool('poke', current.triggers.poke === true),
              keywords: nextKeywords
            },
            batchWindowMs: Number.isFinite(Number(input.batchWindowMs)) && Number(input.batchWindowMs) >= 1000
              ? Math.min(3600000, Math.round(Number(input.batchWindowMs)))
              : current.batchWindowMs
          };
          // 从 active 切回 diving 时，若 AI 没显式保留 anyMessage，则清除，避免“潜水=每条都唤醒”的语义矛盾。
          if (next.mode === 'diving' && !('anyMessage' in inputTriggers)) {
            next.triggers.anyMessage = false;
          }
          if (next.mode === 'active') {
            next.infinite = true;
            next.sleepUntil = null;
            next.triggers.anyMessage = true;
          }
          if (typeof input.infinite === 'boolean' && next.mode !== 'active') next.infinite = input.infinite;
          if (next.infinite) {
            next.sleepUntil = null;
          } else if (input.sleepUntil) {
            const d = new Date(String(input.sleepUntil));
            if (!Number.isNaN(d.getTime())) next.sleepUntil = d.toISOString();
          } else if (Number.isFinite(Number(input.sleepMs))) {
            let ms = Math.max(0, Math.round(Number(input.sleepMs)));
            const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
            const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
            if (ms < minMs) ms = minMs;
            if (maxMs > 0 && ms > maxMs) ms = maxMs;
            next.sleepUntil = new Date(Date.now() + ms).toISOString();
          } else if (!next.sleepUntil && !next.infinite) {
            // 既没有无限也没有时间：使用推荐默认有限时长
            const recMin = Number(cfg.socialV2?.wake?.recommendedSleepMinMs) || 300000;
            const recMax = Number(cfg.socialV2?.wake?.recommendedSleepMaxMs) || 7200000;
            const ms = recMin + Math.random() * Math.max(0, recMax - recMin);
            next.sleepUntil = new Date(Date.now() + Math.round(ms)).toISOString();
          }
          // 对有限 sleepUntil 也做 min/max clamp，防止绕过 sleepMaxMs
          if (!next.infinite && next.sleepUntil) {
            const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
            const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
            let until = Date.parse(next.sleepUntil);
            if (Number.isFinite(until)) {
              if (minMs > 0 && until < Date.now() + minMs) until = Date.now() + minMs;
              if (maxMs > 0 && until > Date.now() + maxMs) until = Date.now() + maxMs;
              next.sleepUntil = new Date(until).toISOString();
            }
          }
          // 归一化概率
          if (next.triggers.probability !== undefined) {
            next.triggers.probability = Math.min(1, Math.max(0, Number(next.triggers.probability) || 0));
          }
          // 归一化拍一拍触发（只接受布尔，防脏字符串被当成 true）
          if (input.triggers && typeof input.triggers === 'object' && 'poke' in input.triggers) {
            next.triggers.poke = input.triggers.poke === true;
          }
          // 归一化“指定成员”触发：只保留正整数 QQ 号，去重，限制数量；
          // null/undefined/非法值统一清空，避免“null”被当成有效唤醒条件绕过防永眠。
          next.triggers.speakerIds = normalizeSpeakerIdsV2(next.triggers.speakerIds);
          // 私聊不适用“指定成员发言醒来”：清除以免误导/脏数据（私聊仍按原有逻辑每次消息都唤醒）。
          if (key.startsWith('private:')) {
            next.triggers.speakerIds = [];
          }
          // 防止 AI 永眠：无限期潜水必须至少有一个可触发条件
          if (next.infinite) {
            const tr = next.triggers ?? {};
            const hasTrigger = tr.atMention || tr.nameMention || tr.poke || (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || tr.anyMessage || (Number(tr.probability) > 0) || hasPeakScheduleProbabilityV2(cfg.socialV2?.wake?.peakSchedule, key) || (Array.isArray(tr.speakerIds) && tr.speakerIds.length > 0);
            if (!hasTrigger) {
              sendJson({ ok: false, error: '无限期潜水必须至少保留一个唤醒条件（@/名字/拍一拍/关键词/提问/anyMessage/概率>0），否则 AI 可能永眠' }, 400);
              return;
            }
          }
          // P0-2：不再用 400 拦住收尾。设置潜水后由服务端起 2 分钟安静窗口；
          // 窗口内有人说话会取消潜水，没人说话才确认。
          const needsSleepWindow = isSleepingConfigV2(next) && needsSleepQuietWindowV2(st);
          if (needsSleepWindow && !next.infinite) {
            const minUntil = Date.now() + preSleepQuietMsV2();
            const until = Date.parse(next.sleepUntil);
            if (!Number.isFinite(until) || until < minUntil) next.sleepUntil = new Date(minUntil).toISOString();
          }
          const markedCount = acknowledgeOnClose ? acknowledgeMessagesV2(st, throughSeq) : 0;
          st.wakeConfig = next;
          st.wakeConfig.lastWakeAt = st.wakeConfig.lastWakeAt || 0;
          st.wakeConfig.wakeCount = st.wakeConfig.wakeCount || 0;
          st.wakeConfig.noActionCount = 0;
          st.wakeConfig.confirmedAt = Date.now();
          st.wakeConfig.confirmedBy = 'set_wake_config';
          const sleepPending = needsSleepWindow ? armSleepIntentV2(key, st, next, 'set_wake_config') : false;
          st.lastActionAt = Date.now();
          // 已成功设置下一次唤醒：本轮沉睡前观察标记作废，下次想再睡需重新走 2 分钟安静窗口。
          st.preSleepWaitSatisfiedAt = 0;
          st.preSleepWaitObservedAt = 0;
          st.preSleepWaitAccumMs = 0;
          saveSocialV2State();
          wakeConfigUpdatedKeys.add(key);
          wakeConfigMissCount.delete(key);
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          cancelReplyCheckV2(key); // AI 已主动设置新的唤醒配置，取消回复检查
          setupSleepTimerV2(key);
          log(`[reserved2] 更新唤醒配置 ${key}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
          sendJson({ ok: true, key, acked: acknowledgeOnClose, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), sleepPending, sleepQuietMs: sleepPending ? preSleepQuietMsV2() : 0, sleepQuietRemainingMs: sleepQuietRemainingMsV2(st), wakeConfig: next, wakeSafety: computeWakeSafetyV2(next, key) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/states') {
          const list = [];
          for (const [key, st] of socialV2.conversations) {
            list.push({
              key,
              wakeConfig: st.wakeConfig,
              unreadCount: st.unread.length,
              recentCount: st.recentMessages.length,
              lastWakeReason: st.lastWakeReason,
              lastAiReplyAt: st.lastAiReplyAt,
              noActionCount: st.wakeConfig.noActionCount || 0
            });
          }
          sendJson({ ok: true, conversations: list });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wake') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const reason = String(body.reason ?? 'admin').trim() || 'admin';
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          const st = getSocialV2State(key);
          // 第一次唤醒必须走 bootstrap：那条 prompt 里带着「二代协议说明 + 操作者为这个会话
          // 预写的初始提示词（群环境/氛围）」。若用手动唤醒的 admin 文案顶掉它，这个会话就
          // 永远拿不到引导 —— 而 bootstrapSent 一旦置真，后续再也不会补发。
          const firstWake = !st.bootstrapSent;
          const effectiveReason = firstWake ? 'bootstrap' : reason;
          // dryRun：只返回这一轮会投递的 prompt 文本，不改状态、不唤醒（控制台调试用）。
          if (body.dryRun === true) {
            sendJson({
              ok: true,
              key,
              reason: effectiveReason,
              dryRun: true,
              prompt: buildWakePromptV2(key, effectiveReason, {
                consumeCompactionNotice: false,
                consumeWakeReminderNotice: false,
                traceOrgans: false,
                // 只读预览：不得写会话索引、迁移旧日记或推进过期。
                previewOrgans: true,
              }),
            });
            return;
          }
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          if (firstWake) st.bootstrapSent = true;
          saveSocialV2State();
          // 和其它唤醒入口保持一致：sendWakePromptV2 是异步的，这里不 await（不能让 HTTP 回复
          // 等一个可能卡几十秒的模型回合），但必须挂 catch。裸调用一旦 reject 就是
          // unhandledRejection：Node 会打警告甚至按配置退出进程，而 HTTP 那边已经回了 {ok:true}，
          // 表面上"唤醒成功"，实际上谁也不知道它失败了。
          void sendWakePromptV2(key, effectiveReason).catch((error) => log(`[reserved2] 手动唤醒异常 ${key}:`, error?.message ?? error));
          log(`控制台：手动唤醒 ${key}（${effectiveReason}${firstWake && reason !== effectiveReason ? `，首次唤醒，请求原因 ${reason} 已升级为 bootstrap` : ''}）`);
          sendJson({ ok: true, key, reason: effectiveReason, requestedReason: reason, firstWake });
          return;
        }
        // 操作者预写的「会话初始提示词」：控制台专用（AI 既读不到也改不了 —— adminOnlyV2Paths）。
        // 内容只在该会话**首次唤醒**（bootstrap）时注入一次，见 buildWakePromptV2。
        if (url.pathname === '/api/socialV2/initial-prompt' && (req.method === 'GET' || req.method === 'POST')) {
          if (req.method === 'GET') {
            const key = String(url.searchParams.get('key') ?? '').trim();
            if (!key) {
              const entries = [...initialPrompts.entries()]
                .map(([entryKey, entry]) => ({
                  key: entryKey,
                  chars: entry.text.length,
                  createdAt: entry.createdAt || 0,
                  updatedAt: entry.updatedAt || 0,
                  preview: entry.text.replace(/\s+/g, ' ').slice(0, 80)
                }))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
              sendJson({ ok: true, entries, maxChars: initialPromptMaxChars(), writable: initialPromptsWritable });
              return;
            }
            const canonical = canonicalV2Key(key);
            if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const entry = initialPrompts.get(canonical) ?? null;
            sendJson({
              ok: true,
              key: canonical,
              exists: !!entry,
              text: entry?.text ?? '',
              createdAt: entry?.createdAt || 0,
              updatedAt: entry?.updatedAt || 0,
              maxChars: initialPromptMaxChars(),
              writable: initialPromptsWritable
            });
            return;
          }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const explicitDelete = body.delete === true;
          // 只接受 { key, text: string } 或 { key, delete: true }：
          // 缺 text 时不当作"清空"（否则一次漏字段的调用就把操作者写的内容删了）。
          if (!explicitDelete && typeof body.text !== 'string') {
            sendJson({ ok: false, error: 'text 必须是字符串（留空表示删除），或用 delete:true 显式删除' }, 400);
            return;
          }
          const result = setInitialPrompt(key, explicitDelete ? '' : body.text);
          if (!result.ok) { sendJson({ ok: false, error: result.error }, result.statusCode ?? 400); return; }
          log(`控制台：${result.deleted ? '已删除' : '已保存'}会话初始提示词 ${result.key}${result.deleted ? '' : `（${result.chars} 字符，仅首次唤醒注入）`}`);
          sendJson({
            ok: true,
            key: result.key,
            deleted: result.deleted,
            chars: result.chars,
            exists: !!result.entry,
            updatedAt: result.entry?.updatedAt || 0,
            maxChars: initialPromptMaxChars()
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-burst') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          let rawMessages = body.messages;
          if (typeof rawMessages === 'string') {
            const trimmed = rawMessages.trim();
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            } else if (trimmed.startsWith('"')) {
              // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
              try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') rawMessages = parsed;
                else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            }
          }
          const rawList = Array.isArray(rawMessages)
            ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
            : (typeof rawMessages === 'string' ? [String(rawMessages).trim()].filter(Boolean) : []);
          const filterOut = applyOutgoingFilter(key, rawList);
          const messages = filterOut.messages;
          const replyToMessageId = body.replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            sendJson({ ok: false, error: 'qq_send_burst 暂不支持引用，请使用 qq_reply' }, 400);
            return;
          }
          if (key && !messages.length && filterOut.dropped.length) {
            sendJson({
              ok: false,
              filtered: true,
              error: '这几条整条只剩工具名/链接，已经拦掉了；用真人会说的话重发',
              reasons: filterOut.reasons
            }, 400);
            return;
          }
          if (!key || !messages.length) {
            sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
            return;
          }
          const sendCfgBurst = cfg.socialV2?.send ?? {};
          if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
            sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendBurst')) { sendJson({ ok: false, error: '工具未启用：qq_send_burst' }, 403); return; }
          if (currentMode !== 'reserved2') {
            sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
            return;
          }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) {
            sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
            return;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
          const maxChars = maxMessageCharsFor(key, sendCfg);
          if (messages.length > maxMsgs) {
            sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
            return;
          }
          for (const msg of messages) {
            if (msg.length > maxChars) {
              sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
              return;
            }
            if (SENSITIVE_RE.test(msg)) {
              sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
              return;
            }
          }
          const st = getSocialV2State(key);
          const now = Date.now();
          try {
            const { maxPerMinute, maxPerHour } = rateLimitFor(key, sendCfg);
            const sendTimes = Array.isArray(st.sendTimes) ? st.sendTimes : (st.sendTimes = []);
            const recentMinute = sendTimes.filter((t) => now - t < 60000).length;
            const recentHour = sendTimes.filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            // 分条发送也是一次回复，只预占一个额度。
            sendTimes.push(now);
            if (sendTimes.length > 500) sendTimes.splice(0, sendTimes.length - 500);
            const delays = computeGapsV2(messages, 'auto', undefined, undefined, sendCfg);
            const sentMessages = await sendMessagesV2(key, messages, delays);
            recordSentMessagesV2(key, sentMessages);
            const finishedAt = Date.now();
            st.lastAiReplyAt = finishedAt;
            st.lastActionAt = finishedAt;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[reserved2] 工具分条发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条`);
            appendActivity(`${key} [reserved2] 工具分条发送：成功 ${sentMessages.length}/${messages.length} 条`);
            if (sentMessages.length > 0) scheduleReplyCheckV2(key);
            const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
            const spaceWarn = findCjkSpaceWarning(messages);
            const splitWarn = findSplitBoundaryWarning(messages);
            sendJson({ ok: true, key, sent: sentMessages.length, failed: messages.length - sentMessages.length, ...(filterOut.reasons.length ? { filtered: true, filterReasons: filterOut.reasons } : {}), ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[reserved2] 工具分条发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
            }
            // 一次回复只占一个额度：只有一条都没发出才回滚。
            if (!Array.isArray(error?.sent) || error.sent.length === 0) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes.splice(0, st.sendTimes.length - 500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error), ...(error?.statusCode === 429 ? { retryAfterMs: error.retryAfterMs } : {}) }, error?.statusCode ?? 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-message') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          let rawMessages = body.messages;
          if (typeof rawMessages === 'string') {
            const trimmed = rawMessages.trim();
            // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            } else if (trimmed.startsWith('"')) {
              // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
              try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') rawMessages = parsed;
                else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            }
          }
          const isRawString = typeof rawMessages === 'string';
          const rawList = Array.isArray(rawMessages)
            ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
            : (isRawString ? [String(rawMessages).trim()].filter(Boolean) : []);
          const filterOut = applyOutgoingFilter(key, rawList);
          const messages = filterOut.messages;
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          const stickerId = String(body.stickerId ?? '').trim();
          // 主动配图（模型自己决定发）才走每会话额度/去重；用户点名要图时由调用方传 false。
          const stickerAuto = body.stickerAuto === true || body.auto === true;
          const totalParts = messages.length + (stickerId ? 1 : 0);
          // 二代不再按空格自动分条：字符串就是一条消息，数组模式原样使用调用方间隔。
          // 旧写法是 `(isRawString && messages.length > 1) ? 'auto' : ...` —— 上面 messages 的构造
          // 保证 isRawString 为真时 length 恒为 1，这个分支永远不可达，留着只会让人以为
          // "字符串多段时有特殊间隔策略"。
          const gapMode = (body.gapMode === 'fixed' || body.gapMode === 'byLength') ? body.gapMode : 'auto';
          const gapMs = Number(body.gapMs);
          const gaps = Array.isArray(body.gaps) ? body.gaps.map(Number) : [];
          if (key && !messages.length && filterOut.dropped.length) {
            sendJson({
              ok: false,
              filtered: true,
              error: '这条整条只剩工具名/链接，已经拦掉了；用真人会说的话重发',
              reasons: filterOut.reasons
            }, 400);
            return;
          }
          if (!key || !messages.length) {
            sendJson({ ok: false, error: 'key 和 messages 不能为空（表情请用 stickerId 追加在文字后）' }, 400);
            return;
          }
          if (stickerId && !stickerEnabled()) {
            sendJson({ ok: false, error: '表情包体系已关闭' }, 403);
            return;
          }
          const sendCfgBurst = cfg.socialV2?.send ?? {};
          if (sendCfgBurst.burstEnabled === false && totalParts > 1) {
            sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendMessage')) { sendJson({ ok: false, error: '工具未启用：qq_send_message' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (kind === 'private' && atUserId) {
            sendJson({ ok: false, error: '私聊不需要 @' }, 400);
            return;
          }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
            return;
          }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
          const maxChars = maxMessageCharsFor(key, sendCfg);
          if (totalParts > maxMsgs) {
            sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条（文字+表情合计）` }, 400);
            return;
          }
          for (const msg of messages) {
            if (msg.length > maxChars) {
              sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
              return;
            }
            if (SENSITIVE_RE.test(msg)) {
              sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
              return;
            }
          }
          // 表情作为整批的最后一条；空字符串只用于让 computeGapsV2 多算一个条间间隔。
          const gapParts = stickerId ? [...messages, ''] : messages;
          const delays = computeGapsV2(gapParts, gapMode, gapMs, gaps, sendCfg);
          // 一次回复（无论几条气泡）只占一个发送额度；否则 maxSendPerMinute=2 会把 2 条文字误判成超频。
          const st = getSocialV2State(key);
          const now = Date.now();
          // P0-3：可选在发送成功后顺手提交已读水位 / 下一次唤醒配置。
          let ackThroughSeq = null;
          if (Object.prototype.hasOwnProperty.call(body, 'throughSeq')) {
            try {
              ackThroughSeq = requestedReadThroughSeqV2(st, body, true);
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, error?.statusCode ?? 400);
              return;
            }
          }
          const hasNextWake = Object.prototype.hasOwnProperty.call(body, 'nextWake');
          if (hasNextWake && (!body.nextWake || typeof body.nextWake !== 'object' || Array.isArray(body.nextWake))) {
            sendJson({ ok: false, error: 'nextWake 必须是对象（字段同 qq_set_wake_config 的 config）' }, 400);
            return;
          }
          const nextWakeInput = hasNextWake ? body.nextWake : null;
          const { maxPerMinute, maxPerHour } = rateLimitFor(key, sendCfg);
          const sendTimes = Array.isArray(st.sendTimes) ? st.sendTimes : (st.sendTimes = []);
          const recentMinute = sendTimes.filter((t) => now - t < 60000).length;
          const recentHour = sendTimes.filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
            sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
            return;
          }
          sendTimes.push(now);
          if (sendTimes.length > 500) sendTimes.splice(0, sendTimes.length - 500);
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const resolved = await resolveReplyTargetV2(st, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              // 引用解析失败：回滚预占的发送额度（一次回复只占一个额度）。
              const idx = sendTimes.indexOf(now);
              if (idx >= 0) sendTimes.splice(idx, 1);
              saveSocialV2State();
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          let stickerPart = null;
          let stickerWarning = '';
          if (stickerId) {
            try {
              stickerPart = await prepareStickerPart(key, stickerId, { auto: stickerAuto });
            } catch (error) {
              // 配图失败不该拖累已经写好的文字：只有“整条只有表情”才中止。
              if (!messages.length) {
                const idx = sendTimes.indexOf(now);
                if (idx >= 0) sendTimes.splice(idx, 1);
                saveSocialV2State();
                sendJson({ ok: false, error: `表情不可发送：${error?.message ?? error}` }, 400);
                return;
              }
              stickerWarning = `表情没发出去（文字已保留）：${error?.message ?? error}`;
              log(`[sticker] ${key} 配图准备失败，继续发文字：${error?.message ?? error}`);
            }
          }
          const parts = messages.map((text) => ({ type: 'text', text }));
          if (stickerPart) parts.push(stickerPart);
          let postAck = null;
          let postWake = null;
          const runPostSendActions = async (sentCount) => {
            if (!sentCount || (ackThroughSeq === null && !hasNextWake)) return;
            if (hasNextWake) {
              const wakeResult = await applyWakeConfigAfterSendV2(key, req.headers['x-agent-token'], nextWakeInput, ackThroughSeq);
              postWake = { ...wakeResult.data, ok: wakeResult.ok, status: wakeResult.status };
              if (ackThroughSeq !== null) {
                postAck = {
                  ok: wakeResult.ok && wakeResult.data?.acked === true,
                  markedCount: Number(wakeResult.data?.markedCount) || 0,
                  unreadCount: wakeResult.data?.unreadCount ?? st.unread.length,
                  readThroughSeq: wakeResult.data?.readThroughSeq ?? readThroughSeqV2(st)
                };
                if (!wakeResult.ok) postAck.error = wakeResult.data?.error ?? `HTTP ${wakeResult.status}`;
              }
              if (!wakeResult.ok) log(`[reserved2] 发送后设置唤醒失败 ${key}: ${wakeResult.data?.error ?? wakeResult.status}`);
              return;
            }
            try {
              if (!v2ToolEnabled('markRead')) throw new Error('工具未启用：qq_mark_read');
              if (!agentTokenOk(key, req.headers['x-agent-token'])) throw new Error('agent token 无效');
              if (cfg.socialV2?.enabled === false) throw new Error('二代模式已禁用');
              if (currentMode !== 'reserved2' || socialV2.paused || !v2SessionAllowed(key)) {
                throw new Error('会话已不在当前模式允许范围内或已暂停');
              }
              const markedCount = acknowledgeMessagesV2(st, ackThroughSeq);
              st.lastActionAt = Date.now();
              st.wakeConfig.noActionCount = 0;
              if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
              ensureWakeableV2(st, { key });
              st.wakeConfig.confirmedAt = Date.now();
              st.wakeConfig.confirmedBy = 'send_message';
              const sleepPending = isSleepingConfigV2(st.wakeConfig) && needsSleepQuietWindowV2(st)
                ? armSleepIntentV2(key, st, st.wakeConfig, 'send_message')
                : false;
              markReadCalledKeys.add(key);
              saveSocialV2State();
              postAck = { ok: true, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), sleepPending };
              log(`[reserved2] 发送后标记 ${key} 未读已读：${markedCount} 条`);
            } catch (error) {
              postAck = { ok: false, error: error?.message ?? String(error) };
            }
          };
          try {
            const sentParts = await sendPartsV2(key, parts, delays, actualReplyToMessageId, atUserId);
            recordSentMessagesV2(key, sentParts);
            const finishedAt = Date.now();
            st.lastAiReplyAt = finishedAt;
            st.lastActionAt = finishedAt;
            st.wakeConfig.noActionCount = 0;
            const stickerHint = (stickerPart || stickerWarning) ? '' : stickerFollowUpHintV2(st);
            saveSocialV2State();
            log(`[reserved2] 工具统一发送 ${key}: 成功 ${sentParts.length}/${parts.length} 条`);
            appendActivity(`${key} [reserved2] 工具统一发送：成功 ${sentParts.length}/${parts.length} 条`);
            if (sentParts.length > 0) scheduleReplyCheckV2(key);
            await runPostSendActions(sentParts.length);
            const stickerMeta = stickerPart ? {
              id: stickerPart.stickerId || stickerPart.entry?.id || stickerId,
              source: stickerPart.source || 'qq',
              desc: stickerPart.entry?.desc || '',
              caption: stickerPart.caption || '',
              character: stickerPart.character || '',
              native: stickerPart.mode === 'native'
            } : undefined;
            const partial = sentParts.length < parts.length;
            const burstHint = parts.length >= 4 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
            const spaceWarn = findCjkSpaceWarning(messages);
            const splitWarn = findSplitBoundaryWarning(messages);
            sendJson({
              ok: true,
              key,
              sent: sentParts.length,
              failed: parts.length - sentParts.length,
              ...(partial ? { partial: true } : {}),
              delays,
              quoted: quotedInfo,
              ...(stickerMeta ? { sticker: stickerMeta } : {}),
              ...(stickerWarning ? { stickerSkipped: true, stickerWarning } : {}),
              ...(stickerHint ? { stickerHint } : {}),
              ...(filterOut.reasons.length ? { filtered: true, filterReasons: filterOut.reasons } : {}),
              ...(burstHint ? { hint: burstHint } : {}),
              ...(spaceWarn ? { warn: spaceWarn } : {}),
              ...(splitWarn ? { splitWarn } : {}),
              ...(postAck ? { acked: postAck.ok === true, ack: postAck } : {}),
              ...(postWake ? { wakeSet: postWake.ok === true, wake: postWake } : {})
            });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[reserved2] 工具统一发送部分成功 ${error.sent.length}/${parts.length} 条，已记录已发消息`);
            }
            // 一次回复只占一个额度：只有一条都没发出才回滚；部分成功要保留额度。
            if (!Array.isArray(error?.sent) || error.sent.length === 0) {
              const idx = sendTimes.indexOf(now);
              if (idx >= 0) sendTimes.splice(idx, 1);
            }
            if (sendTimes.length > 500) sendTimes.splice(0, sendTimes.length - 500);
            saveSocialV2State();
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            await runPostSendActions(sentCount);
            sendJson({
              ok: false,
              error: error?.message ?? String(error),
              sent: sentCount,
              ...(sentCount > 0 ? { partial: true, sentMessages: error.sent.map((p) => p.type) } : {}),
              ...(stickerPart ? { sticker: { id: stickerPart.stickerId, source: stickerPart.source || 'qq', desc: stickerPart.entry?.desc || '' } } : {}),
              ...(stickerWarning ? { stickerSkipped: true, stickerWarning } : {}),
              ...(postAck ? { acked: postAck.ok === true, ack: postAck } : {}),
              ...(postWake ? { wakeSet: postWake.ok === true, wake: postWake } : {}),
              ...(error?.statusCode === 429 ? { retryAfterMs: error.retryAfterMs } : {})
            }, error?.statusCode ?? 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-poke') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const targetUserId = String(body.targetUserId ?? body.userId ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送拍一拍必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('sendPoke')) { sendJson({ ok: false, error: '工具未启用：qq_send_poke' }, 403); return; }
          if (socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能发送拍一拍' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
            return;
          }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许拍一拍' }, 403); return; }
          if (kind === 'group' && !targetUserId) {
            sendJson({ ok: false, error: '群聊拍一拍必须指定 targetUserId（要拍的群友 QQ 号）' }, 400);
            return;
          }
          if (targetUserId && !/^[1-9]\d*$/.test(targetUserId)) {
            sendJson({ ok: false, error: 'targetUserId 必须是正整数 QQ 号' }, 400);
            return;
          }
          // 群聊必须确认目标确实是本群成员（私聊天然只有双方，无需校验）。
          if (kind === 'group') {
            const memberError = await assertGroupMember(id, targetUserId);
            if (memberError) { sendJson({ ok: false, error: memberError }, 403); return; }
          }
          const st = getSocialV2State(key);
          const sendCfg = cfg.socialV2?.send ?? {};
          const now = Date.now();
          const { maxPerMinute, maxPerHour } = rateLimitFor(key, sendCfg);
          const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
            sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
            return;
          }
          st.sendTimes.push(now);
          if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
          // 成员校验是异步的（要问 OneBot）；期间操作者可能切模式/改白名单/开静默。
          // 拍一拍此前完全没有发送守卫，这里补上：真正发之前再确认一次。
          const sendGuard = captureSendGuard(key);
          try {
            sendGuard();
            if (shouldBlockSilentReply(key)) {
              const blocked = new Error('静默模式已开启，当前不允许拍一拍');
              blocked.statusCode = 403;
              throw blocked;
            }
            const replyReservation = reserveReplyInterval(key);
            if (kind === 'group') {
              await bot.raw('group_poke', { group_id: id, user_id: Number(targetUserId) });
            } else {
              // 私聊拍一拍：send_poke 自动路由到当前私聊对象
              await bot.raw('send_poke', { user_id: id });
            }
            completeReplyInterval(replyReservation);
            st.lastActionAt = now;
            st.lastAiReplyAt = now;
            st.wakeConfig.noActionCount = 0;
            const pokeText = kind === 'group'
              ? `[拍一拍] 我拍了拍 ${targetUserId}`
              : '[拍一拍] 我拍了拍你';
            st.recentMessages.push({
              messageId: null,
              sender: '我',
              text: pokeText,
              plain: pokeText,
              tail: pokeText,
              kind: 'poke',
              quoteTargetIsSelf: false,
              isOwner: true,
              ownerLabel: '我',
              isSelf: true,
              media: [],
              hasMedia: false,
              forwardIds: [],
              hasForward: false,
              poke: { targetId: targetUserId || String(id), targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
              time: Date.now()
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            st.preSleepWaitSatisfiedAt = 0;
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
            saveSocialV2State();
            log(`[reserved2] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetUserId : ''}`);
            appendActivity(`${key} [reserved2] 工具拍一拍${kind === 'group' ? ' -> ' + targetUserId : ''}`);
            sendJson({ ok: true, key, kind, targetUserId: targetUserId || String(id) });
          } catch (error) {
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            log(`[reserved2] 工具拍一拍失败 ${key}:`, error?.message ?? error);
            sendJson({ ok: false, error: `拍一拍失败：${error?.message ?? error}`, ...(error?.statusCode === 429 ? { retryAfterMs: error.retryAfterMs } : {}) }, error?.statusCode ?? 500);
          }
          return;
        }
        // ── 表情包体系（reserved2） ──────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-image') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const key = String(url.searchParams.get('key') ?? '').trim();
          const stickerId = String(url.searchParams.get('stickerId') ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getStickerImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_sticker_image' }, 403); return; }
          try {
            if (stickerId.startsWith('ext:')) {
              if (!stickerExternalEnabledFor(key)) {
                sendJson({ ok: false, error: '外部梗图只在私聊启用' }, 403);
                return;
              }
              await stickerCatalog.ensureIndex();
              const item = stickerCatalog.find(stickerId);
              if (!item) { sendJson({ ok: false, error: `找不到外部梗图 ${stickerId}` }, 404); return; }
              const fetched = await stickerCatalog.fetchImage(item);
              sendJson({
                ok: true,
                key,
                sticker: {
                  id: item.id,
                  source: 'ext',
                  desc: item.caption || item.title || '',
                  localNote: '',
                  tags: item.category ? [item.category] : [],
                  character: item.category || '',
                  url: item.original || ''
                },
                image: { mimeType: fetched.mime, data: fetched.buffer.toString('base64') }
              });
              return;
            }
            const entry = await getStickerImageData(stickerId);
            const fetched = await safeFetchBuffer(entry.url, MAX_MEDIA_BYTES);
            const dims = getImageDimensions(fetched.buffer);
            if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
              sendJson({ ok: false, error: `表情图片像素超限（${dims.width}x${dims.height}），已拒绝` }, 400);
              return;
            }
            const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url);
            sendJson({
              ok: true,
              key,
              sticker: {
                id: entry.id,
                desc: entry.desc || '',
                localNote: entry.localNote || '',
                tags: entry.tags || [],
                url: entry.url,
                md5: entry.md5
              },
              image: { mimeType, data: fetched.buffer.toString('base64') }
            });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情图片失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/self-image') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getSelfImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_self_image' }, 403); return; }
          const selfPath = path.join(ROOT, 'assets', 'deepseek娘.png');
          try {
            if (!fs.existsSync(selfPath)) { sendJson({ ok: false, error: '未找到 AI 形象图片 assets/deepseek娘.png' }, 404); return; }
            const buf = fs.readFileSync(selfPath);
            const mimeType = mimeFromBuffer(buf) || 'image/png';
            sendJson({ ok: true, key, image: { mimeType, data: buf.toString('base64') } });
          } catch (error) {
            sendJson({ ok: false, error: `读取 AI 形象图片失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-note') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('stickerNote')) { sendJson({ ok: false, error: '工具未启用：qq_sticker_note' }, 403); return; }
          const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
          const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
          const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
          const entry = applyStickerNoteV2(stickerId, note, tags, usage);
          if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
          log(`[sticker] 更新表情本地认知 ${key}: ${entry.id}`);
          sendJson({ ok: true, key, sticker: entry });
          return;
        }
        // 图片/表情记忆：模型看图后把「这张图是什么」记下来，下次同一张图只给一行文字。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-remember') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          if (!stickerMemoryEnabled()) { sendJson({ ok: false, error: '图片记忆未启用（socialV2.sticker.memory.enabled）' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const hash = String(body.hash ?? '').trim().toLowerCase();
          const note = String(body.note ?? '').trim();
          if (!key || !hash || !note) { sendJson({ ok: false, error: 'key、hash、note 不能为空' }, 400); return; }
          if (!/^[0-9a-f]{8,32}$/.test(hash)) { sendJson({ ok: false, error: 'hash 不合法（应为消息里 id= 后面的十六进制串）' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('stickerRemember')) { sendJson({ ok: false, error: '工具未启用：qq_sticker_remember' }, 403); return; }
          try {
            const entry = stickerMemoryStore.remember({
              hash,
              note,
              source: body.source === 'user' ? 'user' : 'model',
              chatKey: key
            });
            log(`[sticker-memory] 记录图片含义 ${key}: ${entry.hash}`);
            sendJson({ ok: true, key, entry });
          } catch (error) {
            sendJson({ ok: false, error: `记忆失败：${error?.message ?? error}` }, 400);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-remark') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('setStickerRemark')) { sendJson({ ok: false, error: '工具未启用：qq_set_sticker_remark' }, 403); return; }
          try {
            const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
            log(`[sticker] 修改 QQ 收藏表情备注 ${key}: ${entry.id} -> ${entry.desc}`);
            sendJson({ ok: true, key, sticker: entry });
          } catch (error) {
            sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 语音发送（操作者通道：CLI / 控制台，凭 consoleToken） ──────────────
        //
        // 与 /api/send/* 的 agent 通道分开：操作者可能不在任何 QQ 会话里，
        // 所以不套「会话/模式」闸门，但白名单 + 语音限流 + 文件名审计一个都不少。
        if (req.method === 'POST' && (url.pathname === '/api/voice/send' || url.pathname === '/api/send/voice')) {
          const body = await readBody();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const voice = voiceCfg();
          // 注意：这里是**操作者通道**（CLI / 控制台面板 / 图形界面），由控制台令牌鉴权。
          // socialV2.voice.enabled 是「AI 能不能发语音」的总闸，不该连你手动试发一起关掉——
          // 否则"默认不启用"会变成"谁都发不了"，连放音频试一下都做不到。
          // AI 通道的开关在 /api/socialV2/send-voice 里单独判定。
          // /api/send/voice 是 AI 工具入口：带 agent token 时一律按 agent 规则走，
          // 避免 AI 借用操作者通道绕过「只能发自己会话」的限制。
          if (url.pathname === '/api/send/voice' && agentToken) {
            sendJson({
              ok: false,
              error: 'AI 请改用 /api/socialV2/send-voice（带 key + token）'
            }, 403);
            return;
          }
          const key = String(body.target ?? body.key ?? '').trim();
          const parsedTarget = parseTargetKey(key);
          if (!parsedTarget) { sendJson({ ok: false, error: 'target 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!modeAllowed(key, parsedTarget.kind, Number(parsedTarget.id), cfg, currentMode)) {
            const a = cfg.allow ?? {};
            sendJson({
              ok: false,
              error: `目标 ${key} 不在白名单内（config.json allow.groups / allow.private：群 ${(a.groups ?? []).join(', ') || '空'}；私聊 ${(a.private ?? []).join(', ') || '空'}）`
            }, 403);
            return;
          }
          let resolved;
          try {
            resolved = resolveVoicePathForOperator(body.file ?? body.path ?? '');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          // 音量参数先校验（写错了当场告诉你，不要等到发的时候才炸）
          try {
            resolveAudioProcessing({
              volume: body.volume ?? voice.defaultVolume,
              normalize: body.normalize === true,
              loudness: body.loudness ?? voice.loudness
            });
          } catch (error) {
            sendJson({ ok: false, error: error.message }, 400);
            return;
          }
          const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
          if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
          const preview = {
            key,
            file: resolved.path,
            via: resolved.via,
            bytes: probe.size,
            duration: probe.duration,
            codec: probe.codec,
            detail: describeAudio(probe),
            warnings: probe.warnings ?? [],
            limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour }
          };
          if (body.dryRun === true) { sendJson({ ok: true, dryRun: true, ...preview }); return; }
          const now = Date.now();
          try {
            voiceBudgetCheck('operator:cli', voice);
            const sent = await sendVoiceV2(key, resolved.path, {
              guard: false,
              audit: true,
              audio: {
                volume: body.volume ?? voice.defaultVolume,
                normalize: body.normalize === true,
                loudness: body.loudness ?? voice.loudness
              }
            });
            voiceBudgetCommit('operator:cli', now);
            log(`[voice] (操作者) ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}${sent.audioMode === 'original' ? '' : '，' + sent.audioProcessing}, messageId=${sent.messageId ?? '?'})`);
            appendActivity(`${key} [voice] (操作者) 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
            // CLI 默认要落地校验（--verify 之外也能给出可信证据）；readback 仅在做"收到的语音"实验时用。
            const verification = body.verify === false ? null : await verifyVoiceMessageSent(sent.messageId);
            let readbackText = null;
            if (body.readback === true && sent.messageId) {
              try {
                const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
                const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
                  },
                  body: JSON.stringify({ message_id: String(sent.messageId) }),
                  signal: AbortSignal.timeout(30000)
                });
                const rb = await res.json().catch(() => ({}));
                if (res.ok && rb.status === 'ok' && rb.retcode === 0) readbackText = rb.data?.text ?? '';
              } catch (error) {
                log(`[voice] 转写回读失败：${error?.message ?? error}`);
              }
            }
            sendJson({
              ok: true,
              ...preview,
              messageId: sent.messageId,
              verified: verification?.confirmed === true,
              readback: readbackText,
              audioProcessing: sent.audioProcessing,
              volume: sent.volume,
              loudness: sent.loudness
            });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }

        // ── 语音发送（AI 通道：reserved2 + agent token，只能发自己那个会话） ────
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-voice') {
          const body = await readBody();
          const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
          const key = String(body.key ?? body.target ?? '').trim();
          const voice = voiceCfg();
          if (!voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
          if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (!v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          // 只要名字（解析）不要内容（预览）：dry-run 也必须经过与真发相同的解析与校验。
          let resolved;
          try {
            resolved = resolveVoicePathForV2(body.voice ?? body.file ?? '');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          try {
            voiceBudgetCheck(key, voice);
            if (body.dryRun === true) {
              const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
              if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
              sendJson({ ok: true, dryRun: true, key, file: resolved.path, detail: describeAudio(probe) });
              return;
            }
            const sent = await sendVoiceForV2(key, body.voice ?? body.file, {
              label: body.label ? String(body.label).slice(0, 100) : '',
              verify: body.verify,
              readback: body.readback === true,
              // AI 也可以调音量（默认走 config 的 defaultVolume）
              audio: (body.volume !== undefined || body.normalize === true || body.loudness !== undefined)
                ? { volume: body.volume, normalize: body.normalize === true, loudness: body.loudness }
                : null
            });
            sendJson({
              ok: true,
              key,
              messageId: sent.messageId,
              file: path.basename(sent.file),
              detail: sent.detail,
              audioProcessing: sent.audioProcessing,
              // verified=true 表示已用 get_msg 回读到这条消息的 record 段（"真的发出去了"的硬证据）
              verified: sent.verification?.confirmed === true,
              readback: sent.readback,
              warnings: sent.warnings
            });
          } catch (error) {
            // 额度只在真正发出后才记账（voiceBudgetCommit），所以失败路径无需回滚。
            sendJson({ ok: false, error: error?.message ?? String(error), ...(error?.statusCode === 429 ? { retryAfterMs: error.retryAfterMs } : {}) }, error?.statusCode ?? 500);
          }
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-sticker') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const stickerId = String(body.stickerId ?? '').trim();
          const caption = String(body.message ?? body.caption ?? '').trim();
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          // 主动配图（模型自己决定发）才走每会话额度/去重；用户点名要图时保持 false。
          const stickerAuto = body.stickerAuto === true || body.auto === true;
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          // 仿真常识：表情消息只能是一张表情，不能在同一气泡里附带文字说明。
          if (caption) {
            sendJson({ ok: false, error: '表情消息不能附带文字；请先用 qq_send_message / qq_reply 把想说的话作为单独气泡发送，再单独 qq_send_sticker 发表情' }, 400);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendSticker')) { sendJson({ ok: false, error: '工具未启用：qq_send_sticker' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const stForReply = getSocialV2State(key);
            const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const now = Date.now();
          try {
            const st = getSocialV2State(key);
            // 表情也占用整次回复的冷却；频率额度按「次回复」计，一次只记一条。
            const sendTimes = Array.isArray(st.sendTimes) ? st.sendTimes : (st.sendTimes = []);
            const { maxPerMinute, maxPerHour } = rateLimitFor(key, sendCfg);
            const recentMinute = sendTimes.filter((t) => now - t < 60000).length;
            const recentHour = sendTimes.filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            sendTimes.push(now);
            if (sendTimes.length > 500) sendTimes.splice(0, sendTimes.length - 500);
            const sent = await sendStickerV2(key, stickerId, {
              replyToMessageId: actualReplyToMessageId,
              atUserId,
              auto: stickerAuto
            });
            // 记录到二代会话的 recentMessages，让 AI 知道自己发过这个表情
            const label = sent.entry?.desc || sent.caption || sent.entry?.localNote || '表情包';
            const text = `[表情包:${label}]`;
            st.recentMessages.push({
              messageId: sent.messageId ? String(sent.messageId) : null,
              sender: '我',
              text: truncateText(text, 200),
              plain: truncateText(text, 200),
              quoteTargetIsSelf: false,
              isOwner: true,
              ownerLabel: '我',
              isSelf: true,
              media: [],
              hasMedia: false,
              forwardIds: [],
              hasForward: false,
              sticker: {
                id: sent.stickerId || sent.entry?.id || stickerId,
                source: sent.source || 'qq',
                desc: sent.entry?.desc || '',
                caption: sent.caption || '',
                character: sent.character || '',
                localNote: sent.entry?.localNote || ''
              },
              time: Date.now()
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            st.preSleepWaitSatisfiedAt = 0;
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
            saveSocialV2State();
            scheduleReplyCheckV2(key);
            log(`[sticker] 工具发送表情 ${key}: ${sent.stickerId || stickerId} (${sent.source || 'qq'}${sent.native ? ',native' : ''})`);
            appendActivity(`${key} [sticker] 工具发送表情：${label}`);
            sendJson({
              ok: true,
              key,
              sticker: {
                id: sent.stickerId || sent.entry?.id || stickerId,
                source: sent.source || 'qq',
                desc: sent.entry?.desc || '',
                caption: sent.caption || '',
                character: sent.character || '',
                native: sent.native === true
              },
              sent: 1,
              failed: 0,
              quoted: quotedInfo
            });
          } catch (error) {
            const st = getSocialV2State(key);
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            if (sentCount === 0) {
              const sendTimes = Array.isArray(st.sendTimes) ? st.sendTimes : [];
              const idx = sendTimes.indexOf(now);
              if (idx >= 0) sendTimes.splice(idx, 1);
              if (sendTimes.length > 500) sendTimes.splice(0, sendTimes.length - 500);
              saveSocialV2State();
            }
            log(`[sticker] 工具发送表情失败 ${key}: ${error?.message ?? error}`);
            sendJson({
              ok: false,
              error: `发送表情失败：${error?.message ?? error}`,
              sent: sentCount,
              ...(sentCount > 0 ? { partial: true } : {}),
              ...(error?.statusCode === 429 ? { retryAfterMs: error.retryAfterMs } : {})
            }, error?.statusCode ?? 500);
          }
          return;
        }
        // 打赏出码（topup-qr 移植）：现场开浏览器给 DeepSeek 充值页下单、截二维码，
        // 再经 sendImageV2 把「图 + 一句说明」一条消息发出（图和文字共用同一次冷却）。
        // 业务失败（需要登录/冷却/平台没出码）一律 200 + ok:true + result：模型要读到原因才能解释，
        // 而不是拿到一个异常再自己编。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/topup-qr') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const token = String(req.headers['x-agent-token'] ?? '').trim();
          if (cfg.socialV2?.topupQr?.enabled === false) { sendJson({ ok: false, error: '打赏出码功能已关闭' }, 403); return; }
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (!token) { sendJson({ ok: false, error: '该接口必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('topupQr')) { sendJson({ ok: false, error: '工具未启用：qq_topup_qr' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          const amount = String(body.amount ?? '').trim();
          const reason = String(body.reason ?? '').trim().slice(0, 120);
          try {
            const outcome = await runTopupQrV2(key, { amount, reason });
            sendJson({ ok: true, key, ...outcome });
          } catch (error) {
            log(`topup-qr ${key} 异常：${error?.message ?? error}`);
            sendJson({
              ok: true,
              key,
              result: 'capture-failed',
              imageSent: false,
              detail: String(error?.message ?? error),
              replyText: '出码的时候出了点状况，等一两分钟再试一次。',
              hint: '流程异常，别重试同一张；跟对方解释一下。'
            });
          }
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/socialV2/list-images') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (cfg.socialV2?.image?.enabled === false) { sendJson({ ok: false, error: '发图功能已关闭' }, 403); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listImages')) { sendJson({ ok: false, error: '工具未启用：qq_list_images' }, 403); return; }
          const maxFiles = Math.min(200, Math.max(1, Math.round(Number(url.searchParams.get('limit')) || Number(cfg.socialV2?.image?.maxFiles) || 100)));
          const listing = listImageFiles(cfg.socialV2?.image?.allowDirs, { maxFiles });
          sendJson({ ok: true, key, ...listing, maxBytes: Number(cfg.socialV2?.image?.maxBytes) || 8 * 1024 * 1024 });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-image') {
          if (cfg.socialV2?.image?.enabled === false) { sendJson({ ok: false, error: '发图功能已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const pathRef = String(body.path ?? body.image ?? '').trim();
          const messageRef = String(body.messageId ?? body.seq ?? '').trim();
          const caption = String(body.caption ?? body.message ?? '').trim();
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (!pathRef && !messageRef) { sendJson({ ok: false, error: 'path 和 messageId 至少提供一个' }, 400); return; }
          if (pathRef && messageRef) { sendJson({ ok: false, error: 'path 和 messageId 只能选一个' }, 400); return; }
          if (caption.length > 500) { sendJson({ ok: false, error: 'caption 过长（最多 500 字）' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendImage')) { sendJson({ ok: false, error: '工具未启用：qq_send_image' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const stForReply = getSocialV2State(key);
            const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const now = Date.now();
          try {
            const st = getSocialV2State(key);
            // 图片也占用整次回复的冷却；频率额度按「次回复」计，一次只记一条。
            const sendTimes = Array.isArray(st.sendTimes) ? st.sendTimes : (st.sendTimes = []);
            const { maxPerMinute, maxPerHour } = rateLimitFor(key, sendCfg);
            const recentMinute = sendTimes.filter((t) => now - t < 60000).length;
            const recentHour = sendTimes.filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            sendTimes.push(now);
            if (sendTimes.length > 500) sendTimes.splice(0, sendTimes.length - 500);
            let buffer;
            let mimeType = '';
            let label = '';
            if (pathRef) {
              const resolved = resolveImageFile(cfg.socialV2?.image?.allowDirs, pathRef, {
                maxBytes: Number(cfg.socialV2?.image?.maxBytes) || 8 * 1024 * 1024
              });
              buffer = resolved.buffer;
              mimeType = resolved.mimeType;
              label = resolved.name;
            } else {
              const pool = [...(st.recentMessages || []), ...(st.unread || [])];
              const found = pool.find((m) => m && (String(m.seq) === messageRef || (m.messageId && String(m.messageId) === messageRef)));
              if (!found) throw new Error('找不到这条消息，请确认 messageId/seq 有效且属于当前会话');
              const media = (Array.isArray(found.media) ? found.media : []).find((m) => m && (m.kind === 'image' || m.kind === 'sticker'));
              if (!media) throw new Error('这条消息没有可转发的图片/表情');
              const img = await fetchOneBotImage(media);
              if (!img?.buffer) throw new Error('无法安全获取这条消息的图片字节');
              buffer = img.buffer;
              mimeType = img.mimeType || '';
              label = '聊天图片';
            }
            const sent = await sendImageV2(key, {
              buffer,
              mimeType,
              caption,
              replyToMessageId: actualReplyToMessageId,
              atUserId,
              label
            });
            const selfText = sent.caption ? `[图片] ${sent.caption}` : '[图片]';
            st.recentMessages.push({
              messageId: sent.messageId ? String(sent.messageId) : null,
              sender: '我',
              text: truncateText(selfText, 200),
              plain: truncateText(selfText, 200),
              quoteTargetIsSelf: false,
              isOwner: true,
              ownerLabel: '我',
              isSelf: true,
              media: [],
              hasMedia: false,
              forwardIds: [],
              hasForward: false,
              time: Date.now()
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            st.preSleepWaitSatisfiedAt = 0;
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
            saveSocialV2State();
            scheduleReplyCheckV2(key);
            log(`[image] 工具发送图片 ${key}: ${label} (${sent.bytes} 字节)`);
            appendActivity(`${key} [image] 工具发送图片：${label}`);
            sendJson({ ok: true, key, sent: 1, messageId: sent.messageId, bytes: sent.bytes, mimeType: sent.mimeType, caption: sent.caption, quoted: quotedInfo });
          } catch (error) {
            const st = getSocialV2State(key);
            const sendTimes = Array.isArray(st.sendTimes) ? st.sendTimes : [];
            const idx = sendTimes.indexOf(now);
            if (idx >= 0) sendTimes.splice(idx, 1);
            if (sendTimes.length > 500) sendTimes.splice(0, sendTimes.length - 500);
            saveSocialV2State();
            log(`[image] 工具发送图片失败 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `发送图片失败：${error?.message ?? error}`, ...(error?.statusCode === 429 ? { retryAfterMs: error.retryAfterMs } : {}) }, error?.statusCode ?? 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/collect-sticker') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const messageRef = String(body.messageId ?? body.seq ?? '').trim();
          const remark = String(body.remark ?? '').trim();
          const note = String(body.note ?? '').trim();
          if (!key || !messageRef) { sendJson({ ok: false, error: 'key 和 messageId/seq 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('collectSticker')) { sendJson({ ok: false, error: '工具未启用：qq_collect_sticker' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const st = getSocialV2State(key);
          const collectCfg = cfg.socialV2?.sticker?.collect ?? {};
          if (collectCfg.enabled === false) { sendJson({ ok: false, error: 'AI 收藏表情功能已关闭' }, 403); return; }
          const now = Date.now();
          const maxPerMinute = Math.max(0, Number(collectCfg.maxPerMinute) || 0);
          const maxPerHour = Math.max(0, Number(collectCfg.maxPerHour) || 0);
          const maxPerDay = Math.max(0, Number(collectCfg.maxPerDay) || 0);
          const recentMinute = (st.stickerCollectTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.stickerCollectTimes || []).filter((t) => now - t < 3600000).length;
          const recentDay = (st.stickerCollectTimes || []).filter((t) => now - t < 86400000).length;
          if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute)
            || (maxPerHour > 0 && recentHour + 1 > maxPerHour)
            || (maxPerDay > 0 && recentDay + 1 > maxPerDay)) {
            sendJson({
              ok: false,
              error: maxPerDay > 0 && recentDay + 1 > maxPerDay
                ? `今天已经收藏 ${recentDay}/${maxPerDay} 张了，明天再收`
                : '收藏表情太频繁了，请过一会儿再偷图',
              sent: 0
            }, 429);
            return;
          }
          // 先预占收藏次数，避免并发调用绕过限频；失败时回滚。
          st.stickerCollectTimes = st.stickerCollectTimes || [];
          st.stickerCollectTimes.push(now);
          if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
          try {
            const result = await collectStickerV2(key, messageRef, remark, note);
            saveSocialV2State();
            log(`[sticker] AI 收藏表情 ${key}: ${result.emojiId}${result.remark ? '（备注：' + result.remark + '）' : ''}`);
            appendActivity(`${key} [sticker] AI 收藏表情：${result.remark || result.emojiId}`);
            sendJson({ ok: true, key, sticker: result.entry, emojiId: result.emojiId, remark: result.remark, note: result.note, tasteLearned: result.tasteLearned });
          } catch (error) {
            const idx = st.stickerCollectTimes.indexOf(now);
            if (idx >= 0) st.stickerCollectTimes.splice(idx, 1);
            if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
            saveSocialV2State();
            log(`[sticker] AI 收藏表情失败 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `收藏表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // 语音库列表。两条通道共用：
        //   - 带 agent token（AI 的 qq_list_voices）→ 必须带 key，校验会话白名单/工具开关；
        //   - 不带 agent token（控制台调试面板 / CLI）→ 只需控制台令牌，不需要 key。
        // 返回一律只有文件名/大小/时长，**不含绝对路径**（AI 侧防路径外泄，控制台侧由试发接口解析）。
        if (req.method === 'GET' && (url.pathname === '/api/socialV2/voices' || url.pathname === '/api/voice/list')) {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const voice = voiceCfg();
          const agentCall = Boolean(req.headers['x-agent-token']);
          // 与发送接口同样的分层：voice.enabled 只关 AI 通道；操作者（控制台面板）仍可列语音库。
          if (agentCall && !voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
          if (agentCall && !key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (agentCall && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (agentCall && !v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return; }
          const wantProbe = url.searchParams.get('probe') !== '0';
          try {
            const files = listAudioFiles(voice.dir);
            const items = [];
            for (const f of files.slice(0, 100)) {
              const entry = { name: path.relative(voice.dir, f).split(path.sep).join('/') };
              if (wantProbe) {
                const info = await inspectAudio(f, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
                entry.ok = info.ok;
                entry.bytes = info.size;
                entry.detail = info.ok ? describeAudio(info) : null;
                entry.seconds = info.duration ?? null;
                if (!info.ok) entry.error = info.error;
              }
              items.push(entry);
            }
            sendJson({
              ok: true,
              key: key || null,
              dir: agentCall ? undefined : voice.dir,
              count: items.length,
              voices: items,
              limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour },
              // ⚠️ 提示语里也不能出现绝对路径：AI 通道下同样要脱敏（dir 字段已经抑制了，
              // 但这里的模板字符串曾无条件插值 voice.dir —— 等于从旁边的字段又漏出去一次）。
              hint: items.length
                ? '用 qq_send_voice 传 name 即可把其中一个当语音发出去'
                : (agentCall ? '语音库为空：请让管理员先把音频放进语音库' : `语音库为空：把音频文件放进 ${voice.dir} 后重试`)
            });
          } catch (error) {
            sendJson({ ok: false, error: `读取语音库失败：${error?.message ?? error}` }, 500);
          }
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-list') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const key = String(url.searchParams.get('key') ?? '').trim();
          const query = String(url.searchParams.get('query') ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
          const source = ['qq', 'ext', 'all'].includes(String(url.searchParams.get('source') || '').toLowerCase())
            ? String(url.searchParams.get('source') || '').toLowerCase()
            : 'all';
          const emotion = String(url.searchParams.get('emotion') || '').trim();
          const character = String(url.searchParams.get('character') || '').trim();
          // GET 上**不再支持** refresh：强制同步是有副作用的写操作（拉 OneBot 收藏表情并落盘），
          // 挂在 GET 上会绕开「非 GET 必须 application/json + 同源 Origin」的 CSRF 防护。
          // 需要强制同步时请用同一路径的 POST，或控制台的 POST /api/stickers/sync。
          const force = false;
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return; }
          try {
            const list = await stickerListForV2(key, { query, count, force, source, emotion, character });
            sendJson({ ok: true, key, source, ...list });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-list') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const query = String(body.query ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(body.count) || 48, maxCount)));
          const source = ['qq', 'ext', 'all'].includes(String(body.source || '').toLowerCase())
            ? String(body.source || '').toLowerCase()
            : 'all';
          const emotion = String(body.emotion || '').trim();
          const character = String(body.character || '').trim();
          let force = body.refresh === true;
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return; }
          // AI 强制刷新加最小间隔，避免反复调用 OneBot 表情接口造成限频/负载。
          if (req.headers['x-agent-token'] && force) {
            const now = Date.now();
            if (now - lastForcedAgentStickerSync < 10000) force = false;
            else lastForcedAgentStickerSync = now;
          }
          try {
            const list = await stickerListForV2(key, { query, count, force, source, emotion, character });
            sendJson({ ok: true, key, source, ...list });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-taste') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('stickerTaste')) { sendJson({ ok: false, error: '工具未启用：qq_sticker_taste' }, 403); return; }
          if (!stickerTasteStore || stickerTasteCfg().enabled === false) {
            sendJson({ ok: false, error: '表情品味功能未启用' }, 404);
            return;
          }
          const now = Date.now();
          const st = getSocialV2State(key);
          const times = Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes : [];
          const collectCfg = cfg.socialV2?.sticker?.collect ?? {};
          sendJson({
            ok: true,
            key,
            enabled: true,
            profile: stickerTasteStore.profile(),
            collect: {
              hour: times.filter((t) => now - t < 3600000).length,
              day: times.filter((t) => now - t < 86400000).length,
              maxPerHour: Math.max(0, Number(collectCfg.maxPerHour) || 0),
              maxPerDay: Math.max(0, Number(collectCfg.maxPerDay) || 0)
            },
            hint: '收藏时写 note（为什么想收/哪里好）会进这份品味画像；喜欢/不喜欢只影响选图，不会限制你说话。'
          });
          return;
        }
        // 管理端表情库接口（控制台）
        if (req.method === 'GET' && url.pathname === '/api/stickers') {
          const query = String(url.searchParams.get('query') ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
          // GET 不再触发强制同步（写副作用不能挂在读接口上）：请用 POST /api/stickers/sync。
          try {
            const synced = await syncStickerLibrary(false);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count);
            sendJson({ ok: true, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false, writable: stickerStoreWritable });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/sync') {
          try {
            const synced = await syncStickerLibrary(true);
            sendJson({ ok: true, total: synced?.entries?.length ?? stickerEntries.length, syncedAt: synced?.syncedAt ?? stickerSyncedAt });
          } catch (error) {
            sendJson({ ok: false, error: `同步表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/note') {
          const body = await readBody();
          const stickerId = String(body.stickerId ?? '').trim();
          const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
          const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
          const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
          if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
          const entry = applyStickerNoteV2(stickerId, note, tags, usage);
          if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
          sendJson({ ok: true, sticker: entry });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/remark') {
          const body = await readBody();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
          try {
            const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
            sendJson({ ok: true, sticker: entry });
          } catch (error) {
            sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wait') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (body.purpose !== undefined && !['messages', 'reply'].includes(body.purpose)) {
            sendJson({ ok: false, error: 'purpose 必须是 messages（等后续消息）或 reply（回复前短静默）' }, 400);
            return;
          }
          const replyWait = body.purpose === 'reply';
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('waitMessages')) { sendJson({ ok: false, error: '工具未启用：qq_wait_for_messages' }, 403); return; }
          if (socialV2.paused) {
            const st = getSocialV2State(key);
            sendJson({ ok: true, key, paused: true, arrived: false, timeout: false, waitedMs: 0, newMessages: [], readThroughSeq: readThroughSeqV2(st), unreadCount: st.unread.length });
            return;
          }
          const waitCfg = cfg.socialV2?.wait ?? {};
          const minNew = Math.max(1, Math.round(Number(body.minNewMessages) || 1));
          const defaultMs = Number(waitCfg.defaultMs) || 30000;
          const minMs = Math.max(100, Number(waitCfg.minMs) || 5000);
          const maxMs = Math.max(minMs, Number(waitCfg.maxMs) || 600000);
          const timeoutMs = Math.min(maxMs, Math.max(minMs, Math.round(Number(body.timeoutMs) || defaultMs)));
          const st = getSocialV2State(key);
          // 同一会话只允许一个长轮询等待，避免并发挂起耗尽 HTTP handler。
          // 租约按**归一后的** key 记账：`group:0123` 与 `group:123` 是同一个会话，
          // 用原始 key 会给出两个租约槽（同一会话并发多个 5~10 分钟等待、互相踩水位）。
          // 租约过期则视为残留（handler 异常退出没清干净），允许接管而不是永久 429。
          const leaseKey = canonicalV2Key(key) ?? key;
          if (activeWaits.has(leaseKey) && Date.now() - activeWaits.get(leaseKey) < ACTIVE_WAIT_LEASE_MS) {
            sendJson({ ok: false, error: '该会话已有一个等待中的 qq_wait_for_messages，请等待它结束' }, 429);
            return;
          }
          const leaseStamp = Date.now();
          activeWaits.set(leaseKey, leaseStamp);
          // 只由「自己那一份租约」负责删除：超时接管后，旧等待结束时不能把新租约删掉。
          const finishWait = () => { if (activeWaits.get(leaseKey) === leaseStamp) activeWaits.delete(leaseKey); };
          req.on('close', finishWait);
          // 响应关闭也兜底清租约：handler 中途抛错时由外层 catch 回一个 JSON，
          // 那条路径不会经过下面的 finishWait()，会留下 15 分钟的假 429。
          res.on('close', finishWait);
          const isPrivateWait = String(canonicalV2Key(key) ?? key).startsWith('private:');
          const minQuietAfterNewMs = Number.isFinite(Number(waitCfg.minQuietAfterNewMs)) ? Math.max(0, Number(waitCfg.minQuietAfterNewMs)) : 10000;
          // 私聊不吃 10 秒下限：延迟由 privateLatency 分档决定，下限只防止完全不等。
          const waitFloorMs = isPrivateWait ? 800 : minQuietAfterNewMs;
          const suggestedQuietMs = isPrivateWait
            ? Math.max(suggestQuietMsV2(st, key), waitFloorMs)
            : Math.max(suggestQuietMsV2(st, key), minQuietAfterNewMs);
          const rawQuietMs = body.quietMs != null ? Number(body.quietMs) : suggestedQuietMs;
          // 收到新消息后至少再等 minQuietAfterNewMs（默认 10 秒），防止抢话；
          // 即使 AI 传了 quietMs=0，也会被抬升到最小静默窗口。
          // 同时给 quietMs 加上限，避免被模型/群友诱导导致 HTTP handler 长时间挂起。
          const maxQuietMs = Math.max(waitFloorMs, Math.min(120000, Number(waitCfg.maxMs) || 600000));
          const quietMs = Math.min(maxQuietMs, Math.max(waitFloorMs, Math.round(rawQuietMs) || 0));
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          cancelReplyCheckV2(key); // AI 正在主动等待，取消回复检查定时器避免重复唤醒
          // A reply wait must also include messages received while the model
          // was reading/thinking after its snapshot, before this HTTP request.
          const requestSeq = st.lastUnreadSeq || 0;
          const baseline = replyWait && (v2ToolEnabled('getUnread') || v2ToolEnabled('getRecent')) ? readThroughSeqV2(st) : requestSeq;
          const start = Date.now();
          let arrived = false;
          let lastNewAt = 0;
          let aborted = false;
          req.on('close', () => { aborted = true; });
          if (replyWait) {
            const incomingAt = () => {
              const value = Number(st.lastIncomingAt);
              return Number.isFinite(value) && value > 0 ? Math.min(value, Date.now()) : start;
            };
            lastNewAt = incomingAt();
            let observedSeq = st.lastUnreadSeq || 0;
            // Batch delay and model reading time already count towards quiet.
            // New arrivals restart quiet, but timeoutMs remains a hard budget.
            while (!aborted && Date.now() - start < timeoutMs) {
              if ((st.lastUnreadSeq || 0) !== observedSeq) {
                observedSeq = st.lastUnreadSeq || 0;
                lastNewAt = incomingAt();
              }
              const remaining = quietMs - (Date.now() - lastNewAt);
              if (remaining <= 0) break;
              await sleep(Math.max(1, Math.min(100, remaining, timeoutMs - (Date.now() - start))));
            }
            // A message may arrive during the final sleep, exactly at timeout.
            // Its timestamp must still invalidate the previous quiet window.
            lastNewAt = incomingAt();
            arrived = (st.lastUnreadSeq || 0) > baseline;
          } else while (Date.now() - start < timeoutMs && !aborted) {
            let nowSeq = st.lastUnreadSeq || 0;
            if (nowSeq - baseline >= minNew) {
              arrived = true;
              lastNewAt = Date.now();
              // 已等到新消息：继续等到“最后一条新消息之后 quietMs 内不再有新消息”再返回。
              // 这里不再受原始 timeoutMs 限制，确保对方可能连续发消息时不会抢话。
              while (Date.now() - lastNewAt < quietMs && Date.now() - start < timeoutMs + maxQuietMs + 5000 && !aborted) {
                if ((st.lastUnreadSeq || 0) > nowSeq) {
                  nowSeq = st.lastUnreadSeq || 0;
                  lastNewAt = Date.now();
                }
                await sleep(200);
              }
              break;
            }
            await sleep(300);
          }
          const waitedMs = Date.now() - start;
          if (socialV2.conversations.get(canonicalV2Key(key)) !== st ||
              (req.headers['x-agent-token'] && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false
                || !agentTokenOk(key, req.headers['x-agent-token']) || !v2SessionAllowed(key) || !v2ToolEnabled('waitMessages')))) {
            finishWait();
            sendJson({ ok: false, error: '等待期间会话已重置或权限已变化，请重新读取会话' }, 403);
            return;
          }
          const preSleepWaitMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 120000);
          const preSleepRemainingMs = preSleepWaitBlockedV2(st)
            ? Math.max(0, preSleepWaitMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0))
            : 0;
          const quiet = (replyWait || (arrived && quietMs > 0)) && (Date.now() - lastNewAt >= quietMs);
          // 判断这次等待是否是“沉睡前观察尝试”：AI 明确请求等满观察窗口（默认 5 分钟）。
          // 只有这种尝试里等到新消息，才会把“已观察并看到新消息”标记下来，允许 AI 看过新消息后直接决定不参与并沉睡。
          const preSleepAttempt = !replyWait && timeoutMs >= preSleepWaitMs;
          // 只有“没等到新消息且总时长达到观察窗口”或“最后一条新消息之后安静满了观察窗口”才算满足沉睡前等待；
          // 不能因为总时长到了但最后一条消息才刚过 10 秒就误判满足。
          const preSleepSatisfiedNow = !replyWait && (!arrived
            ? waitedMs >= preSleepWaitMs
            : (quiet && (Date.now() - lastNewAt) >= preSleepWaitMs));
          if (preSleepSatisfiedNow) {
            st.preSleepWaitSatisfiedAt = Date.now();
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
          } else if (!replyWait && !arrived) {
            // 短等待不累计：必须单次等满观察窗口（或实际安静时间已足够时由 preSleepWaitBlockedV2 放行）
            st.preSleepWaitAccumMs = 0;
          } else if (!replyWait) {
            // 等待期间有新消息：
            // - 如果这是一次 5 分钟沉睡前观察尝试，则标记“已观察”，AI 看过 newMessages 后可自行决定是否参与；
            // - 否则只清空累计，不算完成沉睡前观察。
            if (preSleepAttempt) {
              st.preSleepWaitObservedAt = Date.now();
            }
            st.preSleepWaitAccumMs = 0;
          }
          if (!replyWait) saveSocialV2State();
          // Each buffer is governed by its own tool switch: the unread buffer by
          // getUnread, the recent buffer by getRecent. A disabled switch must not leak
          // through either newMessages or the watermark, so the buffer is dropped
          // before arrival is judged -- not filtered afterwards.
          const history = replyWait
            ? [...(v2ToolEnabled('getUnread') ? st.unread : []),
              ...(v2ToolEnabled('getRecent') ? st.recentMessages : [])]
            : (Array.isArray(st.recentMessages) ? st.recentMessages : []);
          const pending = [...new Map(history
            .filter((m) => m && !m.isSelf && (m.seq || 0) > baseline)
            .map((m) => [m.seq, m])).values()].sort((a, b) => a.seq - b.seq);
          // `arrived` is recomputed against what this request may actually hand over,
          // so a suppressed buffer cannot report an arrival it is not allowed to show.
          const newMessages = replyWait ? pending : (arrived ? pending : []);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, newMessages) : readThroughSeqV2(st);
          const lastNew = newMessages.length ? newMessages[newMessages.length - 1]
            : replyWait ? [...st.recentMessages].reverse().find((m) => m && !m.isSelf) : null;
          const lastMessageUnfinished = lastNew ? looksLikeUnfinished(String(lastNew.tail || lastNew.plain || lastNew.text || '')) : false;
          finishWait();
          sendJson({
            ok: true,
            key,
            purpose: replyWait ? 'reply' : 'messages',
            arrived,
            quiet,
            quietMs,
            suggestedQuietMs,
            speakerLikelyDone: quiet,
            lastMessageUnfinished,
            timeout: replyWait ? !quiet : !arrived || (quietMs > 0 && !quiet && Date.now() - start >= timeoutMs),
            waitedMs,
            preSleepWaitSatisfied: preSleepSatisfiedNow,
            preSleepWaitObserved: !replyWait && !!st.preSleepWaitObservedAt,
            // A reply check has no sleep countdown; showing one here suggests
            // the model should complete sleep observation before its first reply.
            ...(!replyWait ? { preSleepWaitMs, preSleepWaitRemainingMs: preSleepRemainingMs } : {}),
            newMessages,
            readThroughSeq,
            unreadCount: st.unread.length
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/check-send') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const tool = String(body.tool ?? '').trim();
          const token = String(body.token ?? '').trim();
          if (!key || !tool || !token) {
            sendJson({ ok: false, error: 'key/tool/token 不能为空' }, 400);
            return;
          }
          if (!agentTokenOk(key, token)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          if (!v2SessionAllowed(key)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          const flagMap = { sendGroup: 'sendGroup', sendPrivate: 'sendPrivate', reply: 'reply' };
          const flag = flagMap[tool];
          if (!flag) {
            sendJson({ ok: false, error: 'tool 必须是 sendGroup/sendPrivate/reply' }, 400);
            return;
          }
          if (!v2ToolEnabled(flag)) {
            sendJson({ ok: false, error: `工具未启用：qq_${tool === 'sendGroup' ? 'send_group_message' : tool === 'sendPrivate' ? 'send_private_message' : 'reply'}` }, 403);
            return;
          }
          sendJson({ ok: true, key, tool });
          return;
        }
        // ── Token 用量 / 花费（控制台专用） ──────────────────────────────────
        // 路径刻意不放在 /api/socialV2/ 下：那一整个前缀对持有 x-agent-token 的
        // QQ 侧 AI 是放行的（见上方 agentAllowed 白名单），而跨群花费属于管理信息，
        // 不应让某个群里的 AI 读到别的群烧了多少钱。这里再显式拒绝一次做双保险。
        if (url.pathname === '/api/tokens/summary' || url.pathname.startsWith('/api/tokens/')) {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (req.method === 'GET' && url.pathname === '/api/tokens/summary') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            sendJson({ ...tokenLedger.summary({ limit }), ledger: tokenLedger.stats() });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/series') {
            const hours = Math.min(24 * 90, Math.max(1, Number(url.searchParams.get('hours')) || 24));
            const maxBuckets = Math.min(120, Math.max(6, Number(url.searchParams.get('buckets')) || 48));
            sendJson(tokenLedger.series({ hours, maxBuckets }));
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/turns') {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            const detail = tokenLedger.conversation(key, { turnLimit: limit });
            if (!detail) { sendJson({ ok: false, error: '未找到该会话的用量记录' }, 404); return; }
            sendJson(detail);
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/recent') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
            sendJson({ ok: true, symbol: priceTable.symbol, entries: tokenLedger.recent(limit) });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/tokens/reset') {
            tokenLedger.reset();
            log('控制台：token 用量账本已重置');
            sendJson({ ok: true });
            return;
          }
          sendJson({ ok: false, error: 'not found' }, 404);
          return;
        }
        // ── 工具调用日志 ─────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/tool-log') {
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
          sendJson({ ok: true, entries: readToolLog(limit) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/tool-log/clear') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          try { fs.writeFileSync(TOOL_LOG_FILE, '', 'utf8'); } catch {}
          log('控制台：工具调用日志已清空');
          sendJson({ ok: true });
          return;
        }
        // ── 反馈 / 自己消息 / 消息详情 / 活跃成员 ────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/feedback') {
          sendJson({ ok: true, entries: readFeedbackEntries() });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback-clear') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          atomicWriteJson(FEEDBACK_FILE, []);
          log('控制台：清空 AI 反馈');
          sendJson({ ok: true });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const level = body.level === 'warning' || body.level === 'error' ? body.level : 'info';
          const rawMessage = String(body.message ?? '').trim();
          if (!key || !rawMessage) { sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('feedback')) { sendJson({ ok: false, error: '工具未启用：qq_report_feedback' }, 403); return; }
          // 反馈限频：防止持有会话 token 的调用方刷磁盘/日志。
          const fNow = Date.now();
          const fTimes = feedbackTimes.get(key) || [];
          const fRecentMinute = fTimes.filter((t) => fNow - t < 60000).length;
          const fRecentHour = fTimes.filter((t) => fNow - t < 3600000).length;
          if (fRecentMinute >= 5 || fRecentHour >= 20) {
            sendJson({ ok: false, error: '反馈过于频繁，请稍后再试' }, 429);
            return;
          }
          fTimes.push(fNow);
          feedbackTimes.set(key, fTimes.slice(-100));
          const maxLength = Math.max(1, Number(cfg.socialV2?.feedback?.maxLength) || 500);
          const message = truncateText(rawMessage, maxLength);
          appendFeedbackEntry({ id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), key, level, message, time: new Date().toISOString() });
          log(`[reserved2] AI 反馈 (${key}) [${level}]: ${message.slice(0, 80)}`);
          appendActivity(`${key} [reserved2] AI 反馈 [${level}]：${message.slice(0, 80)}`);
          if (cfg.socialV2?.feedback?.notifyOwnerOnError && level === 'error' && cfg.ownerQQ) {
            log(`[reserved2] 错误级反馈，可通知 owner ${cfg.ownerQQ}（当前仅记录日志）`);
          }
          sendJson({ ok: true, key, level, message });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/my-recent') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getMyRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_my_recent_messages' }, 403); return; }
          const st = getSocialV2State(key);
          const mine = st.recentMessages.filter((m) => m.isSelf).slice(-limit);
          sendJson({ ok: true, key, messages: mine, readThroughSeq: readThroughSeqV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/record-sent') {
          // 内部接口不对外开放：防止持有会话 token 的调用方伪造“我说过…”的历史记录。
          sendJson({ ok: false, error: '该接口仅桥接内部使用，不接受外部调用' }, 403);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/message-detail') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const messageId = String(url.searchParams.get('messageId') ?? '').trim();
          if (!key || !messageId) { sendJson({ ok: false, error: 'key 和 messageId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getMessageDetail')) { sendJson({ ok: false, error: '工具未启用：qq_get_message_detail' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          try {
            const st = getSocialV2State(key);
            const wantFull = url.searchParams.get('full') === '1';
            const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === messageId || (m.messageId && String(m.messageId) === messageId)));
            const stored = found && st.fullTexts && typeof st.fullTexts === 'object' ? st.fullTexts[String(found.seq)] : null;
            const hasStored = !!(stored && typeof stored.text === 'string');
            const forwardFields = found ? {
              forwardIds: Array.isArray(found.forwardIds) ? found.forwardIds : [],
              hasForward: !!found.hasForward
            } : {};
            let info = null;
            if (found && hasStored) {
              // 长文优先从本地原文取回：稳定 seq / 真实 messageId 都能命中，不依赖 OneBot 是否还能查。
              const fullText = stored.text;
              info = {
                sender: String(found.sender || ''),
                text: wantFull ? fullText : fullText.slice(0, 200),
                plain: wantFull ? String(stored.plain || fullText) : String(stored.plain || fullText).slice(0, 200),
                tail: fullText.slice(-200),
                userId: found.userId ? String(found.userId) : null,
                messageId: found.messageId ? String(found.messageId) : null,
                seq: found.seq,
                textChars: fullText.length,
                storedChars: Math.min(fullText.length, 8000),
                storageTruncated: stored.truncatedByStorage === true,
                fullTextRecoverable: !stored.truncatedByStorage
              };
            } else if (found && found.messageId && String(found.messageId) !== messageId) {
              // 如果入参命中本地 seq 且本地存有真实 messageId，优先按 seq 展示，避免与真实 id 冲突。
              info = {
                sender: String(found.sender || ''),
                text: String(found.text || found.plain || '').slice(0, 200),
                tail: String(found.tail || ''),
                userId: found.userId ? String(found.userId) : null,
                messageId: String(found.messageId),
                seq: found.seq,
                textChars: String(found.text || found.plain || '').length,
                fullTextRecoverable: false
              };
            } else {
              info = await resolveReplyInfo(kind, id, messageId);
              if (!info && found) {
                info = {
                  sender: String(found.sender || ''),
                  text: String(found.text || found.plain || '').slice(0, 200),
                  tail: String(found.tail || ''),
                  userId: found.userId ? String(found.userId) : null,
                  messageId: found.messageId ? String(found.messageId) : null,
                  seq: found.seq,
                  textChars: String(found.text || found.plain || '').length,
                  fullTextRecoverable: false
                };
              } else if (info && wantFull) {
                // OneBot 返回的正文通常就是全文；只有明确 >=200 时才标可能截断。
                info.fullTextRecoverable = String(info.text ?? '').length > 200;
              }
            }
            // 无论 info 来自本地还是 OneBot，只要本地有 found 就补充转发字段，避免提示词与实现不一致。
            if (info && found) Object.assign(info, forwardFields);
            if (info) {
              const text = String(info.text ?? '');
              if (info.textChars == null) info.textChars = text.length;
              if (info.fullTextRecoverable == null) info.fullTextRecoverable = hasStored ? !stored.truncatedByStorage : false;
              info.preview = text.slice(0, 200);
              info.textTruncated = wantFull
                ? (hasStored ? !!stored.truncatedByStorage : (info.fullTextRecoverable ? false : text.length >= 200))
                : (hasStored ? stored.chars > text.length : text.length >= 200);
              info.fullRequested = wantFull;
            }
            sendJson({ ok: true, key, messageId, full: wantFull, info });
          } catch (error) {
            sendJson({ ok: false, error: `获取消息详情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 合并转发消息查询端点（MCP qq_get_forward_msg 走这里） ────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/forward-message') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const id = String(url.searchParams.get('id') ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!id) { sendJson({ ok: false, error: 'id 不能为空' }, 400); return; }
          if (currentMode !== 'reserved2') {
            sendJson({ ok: false, error: '合并转发查看仅 reserved2 模式可用' }, 403);
            return;
          }
          if (!agentToken) {
            sendJson({ ok: false, error: 'reserved2 模式读取合并转发必须携带 agent token' }, 403);
            return;
          }
          if (!agentTokenOk(key, agentToken)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const num = Number(keyMatch[2]);
          if (!Number.isFinite(num) || num <= 0 || !modeAllowed(key, kind, num, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
            return;
          }
          if (!v2ToolEnabled('getForwardMsg')) {
            sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403);
            return;
          }
          // 安全边界：只允许读取本会话确实收到过的 forward id，防止 AI 任意探测/跨会话读取
          const st = getSocialV2State(key);
          const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
          const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
          const seenInMemory = seenForwardIds.get(key)?.has(id) === true;
          if (!seenInRecent && !seenInUnread && !seenInMemory) {
            sendJson({ ok: false, error: '该转发消息 id 不在当前会话可见范围内，拒绝读取' }, 404);
            return;
          }
          try {
            const data = await bot.raw('get_forward_msg', { id });
            const formatted = formatForwardResponse(data);
            const remember = (fid) => {
              if (!fid) return;
              let set = seenForwardIds.get(key);
              if (!set) {
                set = new Set();
                seenForwardIds.set(key, set);
              }
              set.add(fid);
              if (set.size > 1000) {
                for (const old of set) {
                  set.delete(old);
                  if (set.size <= 1000) break;
                }
              }
            };
            // 把本层出现的嵌套 forward id 登记为“本会话已见过”，AI 后续可直接再次读取。
            for (const m of formatted.messages || []) {
              for (const fid of m.nestedForwardIds || []) remember(fid);
            }
            // 抓取嵌套转发的前几条作为预览，让 AI 不需要二次调用也能先看到内容。
            const nestedPreviews = [];
            const nestedIds = [];
            const seenNested = new Set();
            for (const m of formatted.messages || []) {
              for (const fid of m.nestedForwardIds || []) {
                if (!seenNested.has(fid) && nestedIds.length < 5) {
                  seenNested.add(fid);
                  nestedIds.push(fid);
                }
              }
            }
            for (const fid of nestedIds) {
              try {
                const ndata = await bot.raw('get_forward_msg', { id: fid });
                const nfmt = formatForwardResponse(ndata, { maxMessages: 3, maxCharsPerMessage: 120 });
                for (const nm of nfmt.messages || []) {
                  for (const nfid of nm.nestedForwardIds || []) remember(nfid);
                }
                nestedPreviews.push({ id: fid, ...nfmt });
              } catch (error) {
                log(`嵌套转发预览失败 ${key} ${fid}:`, error?.message ?? error);
                nestedPreviews.push({ id: fid, error: error?.message ?? '嵌套转发读取失败' });
              }
            }
            sendJson({ ok: true, key, id, ...formatted, nestedPreviews });
          } catch (error) {
            log(`合并转发查询失败 ${key} ${id}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `合并转发查询失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/forward-media') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const media = Array.isArray(body.media) ? body.media : [];
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getForwardMsg')) { sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '转发媒体读取仅 reserved2 模式可用' }, 403); return; }
          if (!media.length) { sendJson({ ok: true, key, media: [], images: [] }); return; }
          try {
            const images = await fetchMediaData(media);
            sendJson({ ok: true, key, media, images });
          } catch (error) {
            log(`转发媒体读取失败 ${key}:`, error?.message ?? error);
            sendJson({ ok: false, error: `转发媒体读取失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/active-members') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getActiveMembers')) { sendJson({ ok: false, error: '工具未启用：qq_get_active_members' }, 403); return; }
          const st = getSocialV2State(key);
          const map = new Map();
          for (const m of st.recentMessages) {
            if (!m || m.isSelf) continue;
            const uid = m.userId ? String(m.userId) : '';
            const key2 = uid || String(m.sender || '未知');
            const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
            if (!cur.userId && uid) cur.userId = uid;
            cur.count += 1;
            if (m.time > cur.lastTime) cur.lastTime = m.time;
            if (m.isOwner) cur.isOwner = true;
            map.set(key2, cur);
          }
          const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, limit);
          sendJson({ ok: true, key, members });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-append') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const content = String(body.content ?? '').trim();
          const extra = body.extra && typeof body.extra === 'object' ? body.extra : {};
          if (!key || !category || !content) { sendJson({ ok: false, error: 'key/category/content 不能为空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !String(extra.target || '').trim()) { sendJson({ ok: false, error: 'memberImpression 需要 extra.target 指定群友名字' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_append' }, 403); return; }
          const st = getSocialV2State(key);
          appendMemoryV2(st, category, content, extra);
          // 私聊印象默认留在当前会话；跨会话记忆与自动登记都启用时才登记来源。
          // 写失败不影响记忆本身的回包（跨会话记忆是加分项，不是主链路）。
          const canonicalKey = canonicalV2Key(key);
          if (crossMemoryConfig().enabled && crossMemoryConfig().autoRegister && category === 'memberImpression' && isPrivateConversationKey(canonicalKey)) {
            try {
              const mem = readCrossMemory(ROOT);
              addCrossNote(mem, String(canonicalKey).slice('private:'.length), {
                from: canonicalKey,
                text: content,
                at: Date.now()
              });
              writeCrossMemory(ROOT, mem);
            } catch (error) {
              log('跨会话记忆：镜像印象失败:', error?.message ?? error);
            }
          }
          sendJson({ ok: true, key, category, content, memory: formatMemoryV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-update') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const oldContent = String(body.oldContent ?? '').trim();
          const target = redactKnownTokensOnly(String(body.target ?? '').trim());
          const newContent = body.newContent !== undefined && body.newContent !== null ? redactKnownTokensOnly(String(body.newContent).trim()) : undefined;
          const newExtra = body.newExtra && typeof body.newExtra === 'object' && !Array.isArray(body.newExtra) ? body.newExtra : {};
          const redactExtra = (v) => redactKnownTokensOnly(String(v ?? '')).trim();
          const cleanNewExtra = {
            ...newExtra,
            pendingQuestion: newExtra.pendingQuestion !== undefined ? redactExtra(newExtra.pendingQuestion) : undefined,
            participants: Array.isArray(newExtra.participants) ? newExtra.participants.map((p) => redactExtra(p)) : undefined,
            motivation: newExtra.motivation !== undefined ? redactExtra(newExtra.motivation) : undefined,
            target: newExtra.target !== undefined ? redactExtra(newExtra.target) : undefined
          };
          if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定原群友名字' }, 400); return; }
          if (category !== 'memberImpression' && !oldContent) { sendJson({ ok: false, error: '该类别需要 oldContent 指定要编辑的记忆内容' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_*' }, 403); return; }
          const st = getSocialV2State(key);
          if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
            const idx = st.activeTopics.findIndex((t) => String(t?.text ?? '') === oldContent);
            if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 activeTopic' }, 404); return; }
            if (newContent !== undefined) st.activeTopics[idx].text = newContent.slice(0, 200);
            if (cleanNewExtra.pendingQuestion !== undefined) st.activeTopics[idx].pendingQuestion = String(cleanNewExtra.pendingQuestion).slice(0, 200);
            if (Array.isArray(cleanNewExtra.participants)) st.activeTopics[idx].participants = cleanNewExtra.participants.map(String).slice(0, 10);
          } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
            const idx = st.pendingThoughts.findIndex((t) => String(t?.text ?? '') === oldContent);
            if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 pendingThought' }, 404); return; }
            if (newContent !== undefined) st.pendingThoughts[idx].text = newContent.slice(0, 200);
            if (cleanNewExtra.motivation !== undefined) st.pendingThoughts[idx].motivation = String(cleanNewExtra.motivation).slice(0, 50);
            if (cleanNewExtra.expiresAtMs !== undefined) st.pendingThoughts[idx].expiresAt = Date.now() + Math.max(0, Number(cleanNewExtra.expiresAtMs) || 0);
          } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
            const oldTarget = target;
            if (['__proto__', 'constructor', 'prototype'].includes(oldTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
            // 必须命中**已有**条目（own property）：否则任意 target 都能凭空建一条，
            // 而 'toString'/'valueOf' 这类名字会从 Object.prototype 上取到继承来的函数，
            // 往函数对象上写 traits —— JSON.stringify 又会把它整个丢掉（静默数据丢失）。
            if (!Object.prototype.hasOwnProperty.call(st.memberImpressions, oldTarget)) {
              sendJson({ ok: false, error: '找不到要编辑的群友印象（新印象请用 qq_memory_append 添加）' }, 404);
              return;
            }
            const im = st.memberImpressions[oldTarget];
            const newTarget = String(cleanNewExtra.target || oldTarget).trim().slice(0, 64);
            if (!newTarget || ['__proto__', 'constructor', 'prototype'].includes(newTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
            if (newContent !== undefined) {
              im.traits = newContent.split(/[,，、]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
            }
            if (cleanNewExtra.interactionCount !== undefined) im.interactionCount = Math.max(0, Number(cleanNewExtra.interactionCount) || 0);
            if (newTarget !== oldTarget) delete st.memberImpressions[oldTarget];
            st.memberImpressions[newTarget] = im;
            // 与控制台/AI 的 append 路径保持一致：条目数上限 50，超了按 lastSeenAt 淘汰最旧，
            // 否则 memory-update 能无限塞名字（每次 1MB 请求 → 状态文件与每轮 prompt 一起膨胀）。
            const impressionEntries = Object.entries(st.memberImpressions);
            if (impressionEntries.length > 50) {
              impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
              for (let i = 0; i < impressionEntries.length - 50; i += 1) delete st.memberImpressions[impressionEntries[i][0]];
            }
          }
          saveSocialV2State();
          sendJson({ ok: true, key, category, memory: formatMemoryV2(st) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/memory') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const category = String(url.searchParams.get('category') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_query' }, 403); return; }
          const st = getSocialV2State(key);
          const raw = {
            activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-20) : [],
            pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => !t.expiresAt || Date.now() < t.expiresAt).slice(-20) : [],
            memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {}
          };
          if (category === 'activeTopic') {
            raw.pendingThoughts = [];
            raw.memberImpressions = {};
          } else if (category === 'pendingThought') {
            raw.activeTopics = [];
            raw.memberImpressions = {};
          } else if (category === 'memberImpression') {
            raw.activeTopics = [];
            raw.pendingThoughts = [];
          }
          sendJson({ ok: true, key, category, formatted: formatMemoryV2({ ...st, ...raw }), raw });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-remove') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const content = String(body.content ?? '').trim();
          const target = String(body.target ?? '').trim();
          if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定群友名字' }, 400); return; }
          if (category === 'memberImpression' && ['__proto__', 'constructor', 'prototype'].includes(target)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
          if (category !== 'memberImpression' && !content) { sendJson({ ok: false, error: '该类别需要 content 指定要删除的记忆内容' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_remove' }, 403); return; }
          const st = getSocialV2State(key);
          if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
            st.activeTopics = st.activeTopics.filter((t) => String(t?.text ?? '') !== content);
          } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
            st.pendingThoughts = st.pendingThoughts.filter((t) => String(t?.text ?? '') !== content);
          } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
            delete st.memberImpressions[target];
          }
          saveSocialV2State();
          sendJson({ ok: true, key, category, memory: formatMemoryV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-clear') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (category && !['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_clear' }, 403); return; }
          const st = getSocialV2State(key);
          if (!category || category === 'activeTopic') st.activeTopics = [];
          if (!category || category === 'pendingThought') st.pendingThoughts = [];
          if (!category || category === 'memberImpression') st.memberImpressions = {};
          saveSocialV2State();
          sendJson({ ok: true, key, category: category || 'all', memory: formatMemoryV2(st) });
          return;
        }
        // ── 到点提醒（reminders.json，见 src/reminders.js）──────────────────
        if (req.method === 'POST' && url.pathname === '/api/socialV2/reminder-add') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (!isSessionAllowedInCurrentMode(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('reminder')) { sendJson({ ok: false, error: '工具未启用：qq_set_reminder' }, 403); return; }
          const result = reminderStore.add({ key, text: body.text, dueAt: body.dueAt, createdBy: 'agent' });
          if (!result.ok) { sendJson({ ok: false, error: result.error }, 400); return; }
          sendJson({ ok: true, item: publicReminder(result.item), pending: reminderStore.list(key).map(publicReminder) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/reminder-list') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (!isSessionAllowedInCurrentMode(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('reminder')) { sendJson({ ok: false, error: '工具未启用：qq_list_reminders' }, 403); return; }
          sendJson({ ok: true, key, items: reminderStore.list(key).map(publicReminder) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/reminder-cancel') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (!isSessionAllowedInCurrentMode(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('reminder')) { sendJson({ ok: false, error: '工具未启用：qq_cancel_reminder' }, 403); return; }
          const result = reminderStore.cancel(key, body.id);
          if (!result.ok) { sendJson({ ok: false, error: result.error }, 404); return; }
          sendJson({ ok: true, canceled: publicReminder(result.item), pending: reminderStore.list(key).map(publicReminder) });
          return;
        }
        // ── 二代黑话学习（reserved2）：AI 查询/提交黑话候选 ─────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/slang/query') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('slangQuery')) { sendJson({ ok: false, error: '工具未启用：qq_slang_query' }, 403); return; }
          const list = confirmedSlangListV2().filter((e) => {
            if (!q) return true;
            return e.content.toLowerCase().includes(q)
              || e.meaning.toLowerCase().includes(q)
              || e.usage.toLowerCase().includes(q)
              || e.example.toLowerCase().includes(q);
          });
          sendJson({
            ok: true,
            key,
            total: list.length,
            entries: list,
            block: buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8)
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/slang/submit') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const token = String(body.token ?? '').trim();
          const content = redactKnownTokensOnly(String(body.content ?? '')).trim();
          const context = redactKnownTokensOnly(String(body.context ?? '')).trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('slangSubmit')) { sendJson({ ok: false, error: '工具未启用：qq_slang_submit' }, 403); return; }
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 403); return; }
          if (!content) { sendJson({ ok: false, error: 'content 不能为空' }, 400); return; }
          if (content.length > 50) { sendJson({ ok: false, error: '黑话词条过长（最多 50 字）' }, 400); return; }
          if (!allowSlangSubmit(key)) { sendJson({ ok: false, error: '黑话提交过于频繁，请稍后再试' }, 429); return; }
          const existing = slangEntries.find((e) => e.content === content);
          if (existing) {
            if (existing.status === SLANG_STATUS.CONFIRMED) {
              sendJson({ ok: true, duplicate: true, status: 'confirmed', entry: publicSlangEntry(existing) });
              return;
            }
            if (existing.status === SLANG_STATUS.REJECTED) {
              sendJson({ ok: false, error: '该词已被管理员拒绝，如需重新收录请联系管理员' }, 403);
              return;
            }
            // candidate：累计出现次数并追加语境证据
            existing.count = (Number(existing.count) || 0) + 1;
            if (context) {
              existing.evidence = mergeEvidence(existing.evidence, [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }]);
            }
            existing.updatedAt = new Date().toISOString();
            saveSlangStore();
            if (cfg.slang?.autoResearch !== false) {
              const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
              if (thresholds.includes(existing.count) && existing.count > (Number(existing.lastInferenceCount) || 0)) {
                queueSlangTask(() => runSlangResearch([existing]));
              }
            }
            log(`[reserved2] AI 再次提交黑话候选「${content}」(${key})，累计 ${existing.count} 次`);
            sendJson({ ok: true, duplicate: true, status: 'candidate', entry: publicSlangEntry(existing) });
            return;
          }
          const entry = createSlangEntry({
            content,
            source: 'ai',
            status: SLANG_STATUS.CANDIDATE,
            evidence: context ? [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }] : []
          });
          slangEntries.push(entry);
          saveSlangStore();
          if (cfg.slang?.autoResearch !== false) {
            queueSlangTask(() => runSlangResearch([entry]));
          }
          log(`[reserved2] AI 提交黑话候选「${content}」(${key})`);
          appendActivity(`${key} [reserved2] AI 提交黑话候选：${content}${context ? '（附语境）' : ''}`);
          sendJson({ ok: true, entry: publicSlangEntry(entry) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/authorize/read') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const token = String(body.token ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!token || !agentTokenOk(key, token)) {
            // 空 token 一律拒绝：该端点对 agent 流量开放（见 startConsoleServer 里的
            // agent 白名单），而 MCP 的 agentApi 总是带着真实控制台令牌，
            // 所以「不传 token 就跳过校验」等于把它变成免鉴权端点。
            sendJson({ ok: false, error: token ? 'agent token 无效' : '缺少会话令牌；旧只读工具在需要令牌的模式下不可用，请改用带会话令牌的 v2 读工具' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
            return;
          }
          sendJson({ ok: true, key });
          return;
        }
        // ── 图片/表情查询端点（MCP qq_get_message_images 走这里） ────────────
        if (req.method === 'GET' && url.pathname === '/api/images/message') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const messageId = String(url.searchParams.get('messageId') ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return; }
          if (currentMode === 'reserved2' && !agentToken) {
            sendJson({ ok: false, error: 'reserved2 模式读取图片必须携带 agent token' }, 403);
            return;
          }
          if (currentMode === 'chat' || currentMode === 'reserved') {
            sendJson({ ok: false, error: '一代 chat/reserved 模式图片已自动内联，按需图片工具仅 reserved2 模式可用' }, 403);
            return;
          }
          if (agentToken && !agentTokenOk(key, agentToken)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
            return;
          }
          if (agentToken && !v2ToolEnabled('getImages')) {
            sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
            return;
          }
          if (!agentToken && currentMode === 'closed-agent' && !v2ToolEnabled('getImages')) {
            sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
            return;
          }
          const media = findMessageMedia(key, messageId);
          if (!media.length) {
            sendJson({ ok: true, messageId, media: [], images: [], note: '该消息没有可读取的图片/表情元数据' });
            return;
          }
          try {
            const images = await fetchMediaData(media);
            sendJson({ ok: true, messageId, media, images });
          } catch (error) {
            log(`图片查询失败 ${key} ${messageId}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `图片查询失败：${error?.message ?? error}` }, 500);
          }
          return;
        }

        // ── 统一发送端点（MCP 旧发送工具也走这里） ───────────────────────────
        if (req.method === 'POST' && (url.pathname === '/api/send/group' || url.pathname === '/api/send/private' || url.pathname === '/api/send/reply')) {
          const body = await readBody();
          const token = String(body.token ?? '').trim();
          const isPrivate = url.pathname === '/api/send/private';
          const isReply = url.pathname === '/api/send/reply';
          const targetId = isPrivate ? String(body.userId ?? '').trim() : String(body.groupId ?? '').trim();
          const message = unquoteJsonString(String(body.message ?? '').trim());
          // 引用 id 与端点无关：/api/send/reply 与另两个端点都允许带（是否真的引用由下游按 id 判断）。
          // 旧写法 `isReply ? body.replyToMessageId : body.replyToMessageId` 两个分支一模一样，
          // 保留 isReply 变量只是为了下面的端点语义判断，别再让人以为这里有过分支逻辑。
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          const key = isPrivate ? `private:${targetId}` : `group:${targetId}`;
          // 安全边界：发送工具只允许在 closed-agent（管理员私聊）或 reserved2（二代 AI 带会话令牌）下使用；
          // chat/reserved 的自动转发已覆盖正常回复，MCP 发送工具不应成为 prompt injection 的越权出口。
          if (currentMode === 'chat' || currentMode === 'reserved') {
            sendJson({ ok: false, error: '发送工具仅限 closed-agent / reserved2 模式使用' }, 403);
            return;
          }
          if (socialV2.paused && token) {
            sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行发送工具' }, 403);
            return;
          }
          if (!targetId || !message) { sendJson({ ok: false, error: '目标 id 和 message 不能为空' }, 400); return; }
          if (isPrivate && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (isReply && (replyToMessageId === undefined || replyToMessageId === null || String(replyToMessageId).trim() === '')) {
            sendJson({ ok: false, error: 'replyToMessageId 不能为空' }, 400);
            return;
          }
          if (currentMode === 'reserved2' && !token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          if (token && !agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          const flag = isPrivate ? 'sendPrivate' : (isReply ? 'reply' : 'sendGroup');
          if (token && !v2ToolEnabled(flag)) { sendJson({ ok: false, error: `工具未启用：${flag}` }, 403); return; }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
            return;
          }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const stForReply = getSocialV2State(key);
            const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxChars = maxMessageCharsFor(key, sendCfg);
          if (message.length > maxChars) { sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400); return; }
          if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
          // st/now 必须声明在 try **之外**：下面的 catch 要用它们回滚预占的发送额度。
          // 写在 try 里时 catch 拿到的是块作用域外的名字 ⇒ ReferenceError（send-burst
          // 曾整段踩过同型问题，见体检报告 #1 / R2）。后果不是"少一行日志"，而是
          // 失败响应变成「st is not defined」、额度不回滚（接下来一分钟全是假 429），
          // 且部分成功的已发消息不会被记进 recentMessages。
          const st = getSocialV2State(key);
          const now = Date.now();
          try {
            const { maxPerMinute, maxPerHour } = rateLimitFor(key, sendCfg);
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            const sentMessages = await sendMessagesV2(key, [message], [], actualReplyToMessageId, atUserId);
            recordSentMessagesV2(key, sentMessages);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[send] ${url.pathname} ${key}: 成功 ${sentMessages.length}/1 条`);
            appendActivity(`${key} [send] 成功 ${sentMessages.length}/1 条：${message.slice(0, 80)}`);
            if (sentMessages.length > 0) scheduleReplyCheckV2(key);
            sendJson({ ok: true, key, sent: sentMessages.length, failed: sentMessages.length ? 0 : 1, quoted: quotedInfo });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[send] ${url.pathname} ${key} 部分成功 ${error.sent.length}/1 条，已记录已发消息`);
            }
            // 失败/未发出的消息回滚预占的发送额度，避免假 429。
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            const failedCount = Math.max(0, 1 - sentCount);
            for (let i = 0; i < failedCount; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error), ...(error?.statusCode === 429 ? { retryAfterMs: error.retryAfterMs } : {}) }, error?.statusCode ?? 500);
          }
          return;
        }
        // ── 清除上下文 / 清空工作区 ──────────────────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/session/reset') {
          const body = await readBody();
          const key = String(body.key ?? '');
          if (!key || !state.sessions[key]) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
          sessionEpoch++;
          const oldSessionId = state.sessions[key];
          delete state.sessions[key];
          modelAppliedSessions.delete(oldSessionId);
          // 权限元数据必须与映射一起删除，否则会永久残留在 sessions.json 里。
          delete state.sessionPolicies[key];
          reverse.delete(oldSessionId);
          collectors.delete(oldSessionId);
          sendToolSucceededSessions.delete(oldSessionId);
          pendingSendToolCalls.delete(oldSessionId);
          v2TurnStartAt.delete(oldSessionId);
          turnLeaseNoted.delete(oldSessionId);
          toolCallNames.delete(oldSessionId);
          const pe = pending.get(key);
          if (pe) {
            clearTimeout(pe.timer);
            cancelPendingEntry(pe).catch(() => {});
          }
          pending.delete(key);
          queued.delete(key);
          queuedHintAt.delete(key);
          sessionPromises.delete(key);
          drainPromptQueue(key, '会话已重置');
          social.recentMessages.delete(key);
          messageMediaStore.delete(key);
          social.pendingSummaries.delete(key);
          social.states.delete(key);
          social.silentContext.delete(key);
          social.silentTurns.delete(oldSessionId);
          social.exitingSessions.delete(oldSessionId);
          slangWindows.delete(key);
          slangExtractionCooldowns.delete(key);
          slangSubmitTimes.delete(key);
          cancelSocialTimers(key);
          clearSocialV2Timers(key);
          pendingWakeKeys.delete(key);
          wakeConfigUpdatedKeys.delete(key);
          markReadCalledKeys.delete(key);
          wakeConfigMissCount.delete(key);
          forgetAgentToken(key);
          socialV2.conversations.delete(key);
          seenForwardIds.delete(key);
          saveSocialV2State();
          saveState();
          // 归档只隐藏会话，不终止 DSH 侧排队的工作；先清队列并取消当前回合。
          try { await withTimeout(api.stopSessionWork(oldSessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
          catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
          try { await withTimeout(api.workspace.archiveSession({ sessionId: oldSessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
          log(`控制台：已清除会话上下文 ${key}（旧会话 ${oldSessionId} 已停止并归档）`);
          sendJson({ ok: true, key, archived: oldSessionId });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/workspace/reset') {
          sessionEpoch++;
          let archivedCount = 0;
          let stoppedCount = 0;
          try {
            // 新版 DSH 不再提供 workspace.list；改为扫描本桥接创建的会话目录并归档。
            // 只处理 cwd 位于 qq-bridge state/ 下的根会话；子代理会话由父会话管理，不能误归档。
            const list = unwrap(await withTimeout(api.sessions.list({}), DSH_CONTROL_TIMEOUT_MS, 'sessions.list'), 'session.list');
            const stateDir = path.resolve(STATE_DIR);
            const statePrefix = path.normalize(stateDir + path.sep);
            const normPath = (p) => path.normalize(String(p ?? '').replace(/\//g, path.sep));
            const isUnderState = (cwd) => process.platform === 'win32'
              ? cwd.toLowerCase().startsWith(statePrefix.toLowerCase())
              : cwd.startsWith(statePrefix);
            for (const item of list.items ?? []) {
              if (item.origin === 'subagent' || item.parentSessionId) continue;
              const cwd = normPath(item.cwd);
              if (isUnderState(cwd)) {
                // 归档只隐藏会话；必须先把 DSH 侧排队的工作清掉并取消当前回合。
                try { await withTimeout(api.stopSessionWork(item.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); stoppedCount += 1; }
                catch (error) { log(`⚠️ 停止旧会话失败 ${item.sessionId}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
                try { await withTimeout(api.workspace.archiveSession({ sessionId: item.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); archivedCount += 1; } catch {}
              }
            }
          } catch {}
          for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            cancelPendingEntry(entry).catch(() => {});
          }
          pending.clear();
          queued.clear();
          queuedHintAt.clear();
          sessionPromises.clear();
          drainAllPromptQueues('工作区已清空');
          social.states.clear();
          social.recentMessages.clear();
          messageMediaStore.clear();
          seenForwardIds.clear();
          social.pendingSummaries.clear();
          social.silentContext.clear();
          social.silentTurns.clear();
          social.exitingSessions.clear();
          slangWindows.clear();
          slangExtractionCooldowns.clear();
          slangSubmitTimes.clear();
          cancelAllSocialTimers();
          clearAllSocialV2Timers();
          // 清空工作区 = 所有会话连同 token 一起作废，两张表整体清掉（比逐会话摘除更不容易漏）。
          socialV2.conversations.clear();
          CONVERSATION_TOKENS.clear();
          KNOWN_AGENT_TOKENS.clear();
          saveSocialV2State();
          state.sessions = {};
          state.sessionPolicies = {};
          reverse.clear();
          collectors.clear();
          sendToolSucceededSessions.clear();
          pendingSendToolCalls.clear();
          v2TurnStartAt.clear();
          toolCallNames.clear();
          saveState();
          try { fs.writeFileSync(ACTIVITY_LOG, ''); } catch {}
          log(`控制台：已清空 QQ 聊天工作区（停止 ${stoppedCount} 个、归档 ${archivedCount} 个会话，映射与活动日志已清空）`);
          sendJson({ ok: true, archivedCount, stoppedCount });
          return;
        }
        // ── 重启桥接（守护模式下 5 秒后自动拉起） ──────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/restart') {
          sendJson({ ok: true, message: '正在重启桥接（若由守护窗口启动，5 秒后自动恢复）…' });
          setTimeout(() => {
            log('控制台：重启桥接');
            // 退出前落盘：SIGINT/SIGTERM 的收尾路径会 saveState()/saveSocialV2State()，
            // 而重启这条路径以前直接 process.exit，500ms 窗口内改动的唤醒配置/计数器会丢。
            try { saveState(); } catch (error) { log('重启前保存会话映射失败:', error?.message ?? error); }
            try { saveSocialV2State(); } catch (error) { log('重启前保存二代会话状态失败:', error?.message ?? error); }
            releaseLock();
            process.exit(0);
          }, 500);
          return;
        }
        sendJson({ ok: false, error: 'not found' }, 404);
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        sendJson({ ok: false, error: error?.message ?? String(error) }, status);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      log(`本地控制台已启动：http://127.0.0.1:${port}`);
    });
    // 端口被占用说明已有实例在跑：以 exit 2 退出，守护脚本会识别为"已有实例"而不是无限重启
    server.on('error', (error) => {
      log(`控制台服务错误: ${error?.message ?? error}`);
      if (error?.code === 'EADDRINUSE') {
        console.error(`[bridge] 控制台端口 ${port} 已被占用（可能已有实例在运行），退出。`);
        process.exit(2);
      }
      process.exit(1);
    });
    return server;
  }

  // 会话代际：reset/清空工作区时递增，防止在途 ensureSession 把旧会话"复活"
  let sessionEpoch = 0;

  // 待应答的提问/审批：convKey -> pending
  const pending = new Map(); // key -> { kind, rpcId, sessionId, ... }

  // QQ 发送队列（顺序发送 + 间隔，避免触发频率限制）
  let sendChain = Promise.resolve();
  function redactKnownTokensOnly(text) {
    let s = String(text ?? '');
    for (const token of KNOWN_AGENT_TOKENS) {
      if (token && s.includes(token)) s = s.split(token).join('***');
    }
    return s;
  }

  // 最近一次发送是否全部成功（按 key）。调用方据此决定要不要刷新「我发过言了」的时间戳 ——
  // 旧实现把发送失败吞成一行日志后**照常 resolve**，于是调用方以为发言成功，
  // 更新 lastAiReplyAt / 活跃调度，实际群里什么都没收到，而且只有一行滚动日志能看出问题。
  const lastSendFailed = new Map(); // key -> true（下一次成功即清除）

  // 可靠性（2026-10-24）：出站去重。网络抖动 / 重试 / 工具统一发送与 agent 文本重叠时，
  // 同一会话 10 秒内出现完全相同的文本只发一次 —— 重复刷屏比漏发一句更伤。
  // 只对「整段完全相同」生效，不影响正常的连续短句。
  const recentOutbound = new Map(); // key -> [{ text, at }]
  const reliabilityStats = { dedupeSkipped: 0, seqGaps: 0, lastSeqGapAt: 0 };
  const OUTBOUND_DEDUPE_MS = 10_000;
  function dedupeOutgoing(key, part) {
    const now = Date.now();
    const norm = String(part ?? '').replace(/\s+/g, ' ').trim();
    if (!norm) return false;
    const list = (recentOutbound.get(key) || []).filter((it) => now - it.at < OUTBOUND_DEDUPE_MS);
    if (list.some((it) => it.text === norm)) {
      recentOutbound.set(key, list);
      reliabilityStats.dedupeSkipped += 1;
      return false;
    }
    list.push({ text: norm, at: now });
    recentOutbound.set(key, list.slice(-8));
    return true;
  }

  function sendToQQ(key, msg) {
    const assertSendAllowed = captureSendGuard(key);
    const safeMsg = redactKnownTokensOnly(msg);
    // 与新版 sendPartsV2 同一条出站闸门：closed-agent / 一代链路也走这里，
    // 不能只有二代路径过滤，否则换模式就又漏工具名。
    const cleaned = sanitizeOutgoingText(safeMsg);
    if (cleaned.dropped) {
      log(`出站丢弃 (${key})：整条只剩机器痕迹：${truncateText(safeMsg, 60)}`);
      appendActivity(`${key} 出站丢弃：整条只剩工具名/链接（${cleaned.reasons.join('/') || 'unknown'}）`);
      return sendChain;
    }
    if (cleaned.changed) {
      log(`出站改写 (${key})：${truncateText(safeMsg, 40)} → ${truncateText(cleaned.text, 40)}`);
      appendActivity(`${key} 出站改写：${cleaned.reasons.join('/') || 'filtered'}`);
    }
    const [kind, id] = key.split(':');
    const parts = splitForQQ(cleaned.text);
    lastSendFailed.delete(key);
    for (const part of parts) {
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          if (!dedupeOutgoing(key, text(escapeCqText(part)))) {
            log(`[reliability] 重复发送已拦截 (${key})：${truncateText(part, 30)}`);
            appendActivity(`${key} 重复发送已拦截：${truncateText(part, 30)}`);
            return;
          }
          const replyReservation = reserveReplyInterval(key);
          if (kind === 'private') await withTimeout(bot.sendPrivateMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(bot.sendGroupMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          completeReplyInterval(replyReservation);
        })
        .catch((error) => {
          lastSendFailed.set(key, true);
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
        })
        .then(() => sleep(cfg.sendDelayMs));
    }
    return sendChain;
  }

  /** 上一批发往该会话的消息是否全部成功。 */
  function lastSendSucceeded(key) {
    return lastSendFailed.get(key) !== true;
  }

  // ── 真人式分条发送 ──────────────────────────────────────────────────────
  function singleLineForQQ(s) {
    return String(s ?? '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // 超长段落：先按次要标点拆，再按字符硬拆，保证不丢内容、不退回单条长消息。
  // URL 会被当作不可拆分的原子，避免把 https://... 这种整条网页地址拆断。
  function splitLongSegment(segment, max) {
    const s = String(segment ?? '').trim();
    if (!s) return [];
    const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 500;
    if (s.length <= safeMax) return [s];

    const urlRe = /https?:\/\/[^\s，。；、]+/g;
    const urls = [];
    const masked = s.replace(urlRe, (m) => {
      urls.push(m);
      return `\u0000URL${urls.length - 1}\u0000`;
    });

    const raw = masked.split(/([，、；：,;:])/);
    const tokens = [];
    for (let i = 0; i < raw.length; i += 2) {
      tokens.push(((raw[i] ?? '') + (raw[i + 1] ?? '')).trim());
    }
    const out = [];
    let cur = '';
    // ⚠️ 占位符 \u0000URL<n>\u0000 必须是**不可切开的最小单位**。
    // 早先的实现对超长 token 直接按 safeMax 硬切，会把占位符拦腰截断
    // （如 "\u0000UR" + "L0\u0000"），后面的还原正则 \u0000URL(\d+)\u0000 就匹配不上 →
    // **URL 整条丢失 + 裸 NUL + 字面量 "URL0" 被发进 QQ 消息**（实测 13 个偏移里 5 个损坏）。
    // 这里改成按占位符边界切分，宁可某段略超 max 也绝不切碎占位符。
    const PLACEHOLDER_ANY = /\u0000URL\d+\u0000/;
    const PLACEHOLDER_ALL = /\u0000URL\d+\u0000/g;
    /** 把 token 切成 {text, isPlaceholder} 序列（占位符整体一块，绝不拆） */
    const splitByPlaceholder = (tok) => {
      const parts = [];
      let last = 0;
      let m;
      PLACEHOLDER_ALL.lastIndex = 0;
      while ((m = PLACEHOLDER_ALL.exec(tok)) !== null) {
        if (m.index > last) parts.push({ text: tok.slice(last, m.index), isPlaceholder: false });
        parts.push({ text: m[0], isPlaceholder: true });
        last = m.index + m[0].length;
      }
      if (last < tok.length) parts.push({ text: tok.slice(last), isPlaceholder: false });
      return parts;
    };
    for (const tok of tokens) {
      if (!tok) continue;
      if (tok.length > safeMax) {
        if (cur) { out.push(cur); cur = ''; }
        for (const piece of splitByPlaceholder(tok)) {
          // 占位符整块输出；普通文本仍按 safeMax 切
          if (piece.isPlaceholder) { out.push(piece.text); continue; }
          for (let i = 0; i < piece.text.length;) {
            let end = Math.min(i + safeMax, piece.text.length);
            // 绝不在代理对（emoji、部分生僻字）中间下刀：硬切会产生「半个 emoji」，
            // 两个孤立代理各自成为一条 QQ 消息、永远无法再拼回，群友看到的就是乱码方块。
            // 退一格把整个字符让给下一段；若退成空串就不退（safeMax 极小时），
            // 宁可硬切也要保证循环一定前进。逻辑内联在此，函数保持自包含
            // —— test-voice.mjs 会把这个函数的源码单独 eval 出来测。
            if (end < piece.text.length && end - i > 1) {
              const last = piece.text.charCodeAt(end - 1);
              if (last >= 0xd800 && last <= 0xdbff) end -= 1;
            }
            out.push(piece.text.slice(i, end));
            i += end > i ? end - i : safeMax;
          }
        }
      } else if (cur.length + tok.length <= safeMax) {
        cur += tok;
      } else {
        out.push(cur);
        cur = tok;
      }
    }
    if (cur) out.push(cur);

    return out
      .map((chunk) => chunk.replace(/\u0000URL(\d+)\u0000/g, (_, i) => urls[Number(i)] ?? ''))
      .filter(Boolean);
  }

  // 判断字符是否属于“中文汉字”范围，用于识别空格分句意图。
  // 注意：这里只认汉字，不认中文标点/全角符号，避免“你好， 世界”这种 AI 排版空格被误拆。
  function isCjkChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF)
    );
  }

  // 按“有意的空格”拆分：真人不会主动用空格，因此 AI 回复里的空格视为分条信号。
  // 空格两侧只要有一侧是中文/中文标点，就按分条处理（包括中英文/数字之间的空格）。
  // 注意：该逻辑只用于一代 reserved 的自动转发文本；二代 reserved2 不走这里，二代必须显式用数组分条。
  function splitByCjkSpaces(src) {
    const tokens = String(src ?? '').split(/\s+/).map((t) => t.trim()).filter(Boolean);
    if (tokens.length <= 1) return tokens;
    const groups = [];
    let cur = tokens[0];
    for (let i = 1; i < tokens.length; i++) {
      const prevLast = [...cur].pop() || '';
      const currFirst = [...tokens[i]][0] || '';
      // 空格两侧只要有一侧是汉字，就视为分条信号。
      if (isCjkChar(prevLast) || isCjkChar(currFirst)) {
        groups.push(cur);
        cur = tokens[i];
      } else {
        cur = cur + ' ' + tokens[i];
      }
    }
    if (cur) groups.push(cur);
    return groups;
  }

  // 新分句逻辑：分句权交给 AI。
  // AI 用空格表示“这里要分成下一条消息”，桥接按空格拆条；
  // 不想分条时用标点连接、不加空格即可。单条消息只做 maxReplyChars（默认 500 字）安全硬拆。
  function planSocialTimeline(text, socialCfg) {
    const src = String(text ?? '').replace(/\r\n/g, '\n').trim();
    const rawMaxChars = Number(socialCfg?.maxReplyChars ?? 500);
    const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars >= 1 ? Math.floor(rawMaxChars) : 500;
    const enabled = socialCfg?.burstEnabled !== false;
    if (!src) return { main: [], followUp: null };

    // 关闭分条：整条作为一条消息发送，只做安全硬拆
    if (!enabled) {
      return { main: splitLongSegment(src, maxChars).map(singleLineForQQ), followUp: null };
    }

    // 按空格（含换行）拆成候选消息；每个候选再按 maxChars 安全硬拆
    const parts = splitByCjkSpaces(src);
    if (parts.length <= 1) {
      return { main: splitLongSegment(parts[0] || src, maxChars).map(singleLineForQQ), followUp: null };
    }

    const main = [];
    for (const part of parts) {
      main.push(...splitLongSegment(part, maxChars).map(singleLineForQQ));
    }
    return { main: main.filter(Boolean), followUp: null };
  }

  // 分条发送：与 sendToQQ 共用同一 sendChain，严格顺序；条间随机间隔，
  // 有概率使用长间隔（错落感）；最后一条后不再 sleep。
  function sendBurstToQQ(key, messages, socialCfgOrMin, maybeMax) {
    const assertSendAllowed = captureSendGuard(key);
    const [kind, id] = key.split(':');
    let min, max, longProb = 0, longMin = 0, longMax = 0;
    if (typeof socialCfgOrMin === 'object' && socialCfgOrMin !== null) {
      const cfg = socialCfgOrMin;
      min = Math.max(0, Number(cfg.burstIntervalMinMs) || 1000);
      max = Math.max(min, Number(cfg.burstIntervalMaxMs) || min);
      longProb = Math.min(1, Math.max(0, Number(cfg.longGapProbability) || 0));
      longMin = Math.max(0, Number(cfg.longGapMinMs) || 8000);
      longMax = Math.max(longMin, Number(cfg.longGapMaxMs) || longMin);
    } else {
      min = Math.max(0, Number(socialCfgOrMin) || 0);
      max = Math.max(min, Number(maybeMax) || min);
    }

    const sent = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = redactKnownTokensOnly(messages[i]);
      const isLast = i === messages.length - 1;
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          if (kind === 'private') await withTimeout(bot.sendPrivateMessage(Number(id), text(escapeCqText(msg))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(bot.sendGroupMessage(Number(id), text(escapeCqText(msg))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          sent.push(msg);
        })
        .catch((error) => {
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          // 与 sendToQQ 同样的失败记账。少了这一步，调用方 `lastSendSucceeded(key)`
          // 会把「一条都没发出去」当成「我已经说过话了」：刷新 lastActiveMessageAt /
          // lastAiReplyAt 并抑制后续接话，而群里什么都没收到 —— 静默丢回复。
          lastSendFailed.set(key, true);
        });
      if (!isLast) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const delay = useLong ? randInt(longMin, longMax) : randInt(min, max);
        sendChain = sendChain.then(() => sleep(delay));
      }
    }
    return sendChain.then(() => sent);
  }


  // 引用 / @ 前缀段：文字、表情、图片共用，校验规则保持一致。
  function replyPrefixSegments(replyToMessageId, atUserId = null) {
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      // 只允许正整数 QQ 号，禁止 @all，避免被滥用成 @全体成员
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    return segments;
  }

  async function onebotSendSegments(kind, id, segments, timeoutMs = 15000) {
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
      throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
    }
    return body.data;
  }

  // 原生收藏表情：不走图片下载，让 SnowLuma 按 emoji_id 解析并带 sub_type=1 发出。
  async function onebotSendCustomFace(kind, id, emojiId, replyToMessageId = null, timeoutMs = 15000) {
    const params = kind === 'private' ? { user_id: Number(id) } : { group_id: Number(id) };
    params.emoji_id = String(emojiId);
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      params.reply_to = String(replyToMessageId).trim();
    }
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const res = await fetch(`${httpUrl}/send_custom_face`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      throw new Error(`OneBot send_custom_face 失败: ${body.wording || body.retcode || res.status}`);
    }
    return body.data;
  }

  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null) {
    const segments = replyPrefixSegments(replyToMessageId, atUserId);
    const rawMessage = String(message ?? '');
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && rawMessage.includes(t));
    if (hasKnownToken) {
      log(`发送内容包含会话令牌，已阻止发送 (${kind}:${id})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    segments.push({ type: 'text', data: { text: escapeCqText(rawMessage) } });
    return onebotSendSegments(kind, id, segments);
  }

  // ── 图片/表情字节解析（供一代自动内联与二代按需工具） ────────────────────
  function mimeFromBuffer(buf) {
    if (!buf || buf.length < 12) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
    return 'image/jpeg';
  }

  function mimeFromUrl(url, fallback = 'image/jpeg') {
    try {
      const pathname = new URL(String(url)).pathname.toLowerCase();
      if (pathname.endsWith('.png')) return 'image/png';
      if (pathname.endsWith('.webp')) return 'image/webp';
      if (pathname.endsWith('.gif')) return 'image/gif';
      if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
    } catch {}
    return fallback;
  }

  // 解析常见图片宽高（PNG/JPEG/GIF；WebP 暂不解析返回 null）。
  // 用于限制“图片炸弹”的解码像素量。
  function getImageDimensions(buf) {
    if (!buf || buf.length < 24) return null;
    try {
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
      }
      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        let offset = 2;
        while (offset + 9 < buf.length) {
          if (buf[offset] !== 0xff) { offset += 1; continue; }
          const marker = buf[offset + 1];
          if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
          const len = buf.readUInt16BE(offset + 2);
          if (len < 2) return null;
          // SOF0-SOF15（排除 DHT C4、DAC CC、DNL DC、DRI DD）
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
          }
          offset += 2 + len;
        }
      }
      // WebP：解析 VP8X / VP8L / VP8 三种容器，避免“图片炸弹”绕过像素上限。
      if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const fourcc = buf.toString('ascii', 12, 16);
        if (fourcc === 'VP8X' && buf.length >= 30) {
          const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
          const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
          return { width, height };
        }
        if (fourcc === 'VP8L' && buf.length >= 25) {
          const bits = [buf[21], buf[22], buf[23], buf[24]];
          const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
          const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
          return { width, height };
        }
        if (fourcc === 'VP8 ' && buf.length >= 30) {
          const width = buf.readUInt16LE(26) & 0x3fff;
          const height = buf.readUInt16LE(28) & 0x3fff;
          return { width, height };
        }
      }
    } catch {}
    return null;
  }

  function base64FromMaybe(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (!s) return null;
    if (s.startsWith('base64://')) return s.slice('base64://'.length).replace(/\s/g, '');
    if (s.startsWith('data:image/')) {
      const idx = s.indexOf(',');
      if (idx >= 0) return s.slice(idx + 1).replace(/\s/g, '');
    }
    // 纯 base64（允许少量空白）
    if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return s.replace(/\s/g, '');
    return null;
  }

  // 媒体上限（config.json 可调，但必须收敛到安全区间）：
  //   maxBytes  —— 单条消息里图片/表情的总字节上限。8MB 能覆盖绝大多数动图表情；
  //                太大会让 base64 常驻内存（×1.33）并拖慢 DSH 上传。
  //   maxPixels —— 单张图解码像素上限（防图片炸弹），与 DSH 的 64MP 默认一致。
  //   maxCount  —— 单条消息最多处理几张（防止一次 @ 带 20 张图把模型上下文撑爆）。
  const maxMediaBytesLimit = (() => {
    const n = Number(cfg.socialV2?.media?.maxBytes);
    return Number.isFinite(n) && n > 0 ? Math.min(20 * 1024 * 1024, Math.max(256 * 1024, Math.round(n))) : 8 * 1024 * 1024;
  })();
  const MAX_MEDIA_COUNT = (() => {
    const n = Number(cfg.socialV2?.media?.maxCount);
    return Number.isFinite(n) && n > 0 ? Math.min(8, Math.max(1, Math.round(n))) : 5;
  })();
  const MAX_MEDIA_BYTES = maxMediaBytesLimit; // 单条消息图片总字节上限
  const MAX_MEDIA_PIXELS = (() => {
    const n = Number(cfg.socialV2?.media?.maxPixels);
    return Number.isFinite(n) && n > 0 ? Math.min(64_000_000, Math.max(1_000_000, Math.round(n))) : 64_000_000;
  })(); // 单张图片像素上限，防止“图片炸弹”解码拖垮 DSH
  const MAX_MEDIA_STORE_PER_KEY = 500; // 每个会话最多缓存多少条消息的媒体元数据，防止无限增长

  function isSafeLocalMediaPath(filePath) {
    try {
      const real = fs.realpathSync(String(filePath));
      const homeDir = cfg.snowluma?.homeDir ? String(cfg.snowluma.homeDir) : null;
      if (!homeDir) return false;
      const realHome = fs.realpathSync(homeDir);
      return real === realHome || real.startsWith(realHome + path.sep);
    } catch {
      return false;
    }
  }

  // OneBot 图片 file 字段只应接受简单缓存文件名；拒绝路径、URL、盘符、协议前缀等，
  // 防止把任意本地路径/内网 URL 交给网关 get_image 造成 SSRF/任意文件读取。
  function isProbablySafeImageFileRef(file) {
    const s = String(file ?? '').trim();
    if (!s || s.length > 512) return false;
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/[\\/]/.test(s)) return false;
    if (/^[a-zA-Z]:/.test(s)) return false;
    if (/^(file|https?|base64|data):/i.test(s)) return false;
    if (s.includes('..')) return false;
    return /^[\w.+=@-]+$/.test(s);
  }

  // QQ 表情包 CDN 的地址可以只靠 emoji_id 推出来（实测形态：
  // https://gxh.vip.qq.com/club/item/parcel/item/<id 前两位>/<id>/raw300.gif）。
  // 市场表情不在网关缓存里（get_image 返回 image not found in cache），url 又可能缺失，
  // 这条兜底能救回这一类；只接受纯十六进制 id，绝不把任意字符串拼进 URL。
  function emojiCdnCandidates(emojiId) {
    const id = String(emojiId ?? '').trim();
    if (!/^[0-9a-f]{16,64}$/i.test(id)) return [];
    return [`https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`];
  }

  // 有些网关不带 emoji_id，但 file 名里就嵌着它（实测 "f9-<32 位 hex>.gif"）。
  function emojiIdFromFileName(file) {
    const match = /(?:^|[^0-9a-f])([0-9a-f]{32})\.(?:gif|png|jpe?g|webp)$/i.exec(String(file ?? '').trim());
    return match ? match[1] : '';
  }

  /** 校验一张图片字节：格式、大小（调用方已限）、像素上限；不通过返回 null。 */
  function acceptImageBuffer(buf, label = '图片') {
    if (!buf || !buf.length) return null;
    if (!looksLikeImageBuffer(buf)) {
      log(`${label}不是有效图片（PNG/JPEG/GIF/WebP），已跳过`);
      return null;
    }
    const dims = getImageDimensions(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      log(`${label}像素超限，已跳过（${dims.width}x${dims.height}）`);
      return null;
    }
    return { buffer: buf, mimeType: mimeFromBuffer(buf) };
  }

  async function fetchOneBotImage(media) {
    // 表情包（市场/收藏表情）优先走 CDN：get_image 对市场表情必然失败
    // （SnowLuma 缓存里没有该文件），先试 URL 能省一次失败往返，也更可靠。
    const emojiId = String(media.emojiId || emojiIdFromFileName(media.file) || '');
    const isSticker = media.kind === 'sticker' || !!emojiId || String(media.subType || '') === '1';
    const label = isSticker ? '表情' : '图片';
    const failures = [];
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (!/^https?:\/\//i.test(s) || urls.includes(s)) return;
      urls.push(s);
    };
    pushUrl(media.url);
    for (const candidate of emojiCdnCandidates(emojiId)) pushUrl(candidate);

    const tryUrls = async () => {
      for (const url of urls) {
        try {
          const fetched = await safeFetchBuffer(url, MAX_MEDIA_BYTES);
          const accepted = acceptImageBuffer(fetched.buffer, `${label} URL `);
          if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(url) };
          failures.push(`${url} 不是有效图片`);
        } catch (error) {
          failures.push(`${url}: ${error?.message ?? error}`);
        }
      }
      return null;
    };
    // 只有 file 是安全缓存文件名时才允许交给网关（防任意路径/内网 URL 注入）。
    const tryGetImage = async () => {
      if (!(media.kind === 'image' || media.kind === 'sticker')) return null;
      if (!media.file || !isProbablySafeImageFileRef(media.file)) return null;
      try {
        const info = await bot.getImage({ file: String(media.file) });
        const obj = info && typeof info === 'object' ? info : {};
        const base64 = base64FromMaybe(obj.data) || base64FromMaybe(obj.base64) || base64FromMaybe(obj.file);
        if (base64) {
          // 粗略估计 base64 解码后大小，超限直接拒绝，避免超大字符串撑爆内存
          if (base64.length * 3 / 4 <= MAX_MEDIA_BYTES) {
            const accepted = acceptImageBuffer(Buffer.from(base64, 'base64'), 'get_image 返回的图片');
            if (accepted) return accepted;
          } else {
            log(`get_image 返回的图片 base64 超限，已跳过（${Math.round(base64.length * 3 / 4 / 1024)}KB）`);
          }
        }
        if (obj.url) {
          try {
            const fetched = await safeFetchBuffer(String(obj.url), MAX_MEDIA_BYTES);
            const accepted = acceptImageBuffer(fetched.buffer, 'get_image URL 图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(obj.url) };
          } catch (error) {
            failures.push(`get_image url: ${error?.message ?? error}`);
          }
        }
        if (typeof obj.file === 'string' && !obj.file.startsWith('base64://') && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const stat = fs.statSync(obj.file);
          if (stat.size > MAX_MEDIA_BYTES) {
            log(`本地图片文件超限，已跳过（${Math.round(stat.size / 1024)}KB）`);
          } else {
            const accepted = acceptImageBuffer(fs.readFileSync(obj.file), '本地图片');
            if (accepted) return accepted;
          }
        }
      } catch (error) {
        failures.push(`get_image: ${error?.message ?? error}`);
      }
      return null;
    };

    const result = isSticker
      ? (await tryUrls()) ?? (await tryGetImage())
      : (await tryGetImage()) ?? (await tryUrls());
    if (result) return result;
    if (failures.length) {
      log(`[media] ${label}获取失败（${failures.length} 次尝试）：${failures.slice(0, 3).join(' | ')}`);
    }
    return null;
  }

  async function fetchFaceMedia(media) {
    const faceId = Number(media.faceId);
    // 系统小表情（face 段）：只有数字 id 才有对应实体；拿不到时至少保留 summary 文案。
    const fallbackText = media.summary ? `[表情:${media.summary}]` : `[表情#${media.faceId}]`;
    if (!Number.isInteger(faceId)) return { text: fallbackText };
    try {
      const face = await bot.fetchFaceEntity(faceId);
      if (face && typeof face === 'object') {
        const desc = face.q_des || (Array.isArray(face.emoji_name_alias) && face.emoji_name_alias[0]) || '';
        if (face.url) {
          try {
            const fetched = await safeFetchBuffer(String(face.url), MAX_MEDIA_BYTES);
            const accepted = acceptImageBuffer(fetched.buffer, '表情图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(face.url), text: desc ? `[表情:${desc}]` : '' };
          } catch (error) {
            log(`表情图片抓取失败: ${error?.message ?? error}`);
          }
        }
        return { text: desc ? `[表情:${desc}]` : fallbackText };
      }
    } catch (error) {
      log(`fetchFaceEntity 失败: ${error?.message ?? error}`);
    }
    return { text: fallbackText };
  }

  // ── 图片前置处理：太大就本地降采样再送模型 ────────────────────────────────
  // 为什么：QQ 图片动辄 3~8MB，原图 base64 直接塞给模型既多烧图片 token，也更容易
  // 触发上游「图片过大」的 400。视觉模型能看清的细节是有上限的，1568px 长边足够认
  // 截图文字和表情梗，再大纯属浪费。压缩失败就按原图走，绝不因为压缩挡住消息。
  const execFileAsync = promisify(execFile);
  const IMAGE_INLINE_MAX_BYTES = Math.max(200 * 1024, Number(cfg.socialV2?.imageInlineMaxBytes) || 900 * 1024);
  const IMAGE_TARGET_EDGE = Math.max(512, Math.min(4096, Number(cfg.socialV2?.imageTargetEdge) || 1568));

  async function prepareImageForModel(buffer, mimeType) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) return { buffer, mimeType };
    if (buffer.length <= IMAGE_INLINE_MAX_BYTES) return { buffer, mimeType };
    if (cfg.socialV2?.imageCompress === false) return { buffer, mimeType };
    const ffmpeg = cfg.voice?.ffmpegPath || 'ffmpeg';
    const tmpDir = path.join(STATE_DIR, 'tmp');
    const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const src = path.join(tmpDir, `img-${stamp}.src`);
    const out = path.join(tmpDir, `img-${stamp}.jpg`);
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(src, buffer);
      await execFileAsync(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', src,
        '-vf', `scale='min(${IMAGE_TARGET_EDGE},iw)':'min(${IMAGE_TARGET_EDGE},ih)':force_original_aspect_ratio=decrease`,
        // 单帧输出必须显式声明，否则 image2 muxer 会报
        // 「Cannot write more than one file with the same name」并把整次压缩判失败。
        '-frames:v', '1',
        '-q:v', '4', out
      ], { timeout: 20000, windowsHide: true });
      const small = fs.readFileSync(out);
      if (small.length > 0 && small.length < buffer.length) {
        log(`图片压缩：${Math.round(buffer.length / 1024)}KB -> ${Math.round(small.length / 1024)}KB`);
        return { buffer: small, mimeType: 'image/jpeg' };
      }
      return { buffer, mimeType };
    } catch (error) {
      log('图片压缩失败（按原图发送）:', error?.message ?? error);
      return { buffer, mimeType };
    } finally {
      for (const file of [src, out]) {
        try { fs.unlinkSync(file); } catch { /* 临时文件清不掉不影响发送 */ }
      }
    }
  }

  async function resolveMediaList(mediaList) {
    const parts = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        parts.push({ type: 'text', text: `[图片/表情 ${index}（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）]` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        if (face.buffer) {
          if (totalBytes + face.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `[表情${index}（图片总大小超限，已跳过）]` });
            continue;
          }
          totalBytes += face.buffer.length;
          if (face.text) parts.push({ type: 'text', text: face.text });
          parts.push({ type: 'image', mediaType: face.mimeType || 'image/png', data: face.buffer.toString('base64'), name: `face-${media.faceId}.${(face.mimeType || 'png').split('/')[1]}` });
        } else {
          parts.push({ type: 'text', text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const img = await fetchOneBotImage(media);
        const sticker = media.kind === 'sticker';
        const summary = sticker && media.summary ? `:${String(media.summary).slice(0, 20)}` : '';
        const label = sticker ? (summary ? `[表情${summary}]` : `[表情${index}]`) : `[图片${index}]`;
        // 记忆命中：这张图之前已经让模型看过并记下含义 → 只给文字，不再送图（省掉一次视觉 token）。
        const memoryOn = stickerMemoryEnabled() && (sticker || stickerMemorySettings().applyToImages !== false);
        const imgHash = img?.buffer && memoryOn ? stickerMemoryHash(img.buffer) : '';
        if (imgHash) {
          let remembered = null;
          try {
            remembered = stickerMemoryStore.lookup(imgHash);
          } catch (error) {
            // 记忆库临时读不动：这次照常送图，不能因为省 token 把消息搞丢。
            log(`⚠️ 图片记忆读取失败（这次照常送图）：${error?.message ?? error}`);
          }
          if (remembered) {
            stickerMemoryStore.touch(imgHash);
            parts.push({ type: 'text', text: `[${sticker ? '表情' : '图片'}${index} id=${imgHash}（已记忆：${remembered.note}）]` });
            continue;
          }
        }
        // 没命中：照常送图，但在文字标签后带上 id=，方便模型看完就调 qq_sticker_remember 记下来。
        const taggedLabel = imgHash ? `${label} id=${imgHash}` : label;
        if (img?.buffer) {
          const prepared = await prepareImageForModel(img.buffer, img.mimeType || 'image/jpeg');
          if (totalBytes + prepared.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `${label}（图片总大小超限，已跳过）` });
            continue;
          }
          totalBytes += prepared.buffer.length;
          parts.push({ type: 'text', text: taggedLabel });
          parts.push({ type: 'image', mediaType: prepared.mimeType, data: prepared.buffer.toString('base64'), name: `qq-${sticker ? 'sticker' : 'image'}-${index}.${String(prepared.mimeType || 'image/jpeg').split('/')[1] || 'jpg'}` });
        } else {
          parts.push({ type: 'text', text: `${label}（获取失败）` });
        }
      }
    }
    return parts;
  }

  async function fetchMediaData(mediaList) {
    const out = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        out.push({ index, kind: media?.kind === 'face' ? 'face' : (media?.kind === 'sticker' ? 'sticker' : 'image'), text: `（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        if (face.buffer) {
          if (totalBytes + face.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: '（图片总大小超限，已跳过）' });
            continue;
          }
          totalBytes += face.buffer.length;
          out.push({
            index,
            kind: 'face',
            faceId: media.faceId ? String(media.faceId) : undefined,
            mimeType: face.mimeType || 'image/png',
            data: face.buffer.toString('base64'),
            text: face.text || ''
          });
        } else {
          out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const img = await fetchOneBotImage(media);
        const kind = media.kind === 'sticker' ? 'sticker' : 'image';
        const noun = kind === 'sticker' ? '表情' : '图片';
        const base = {
          index,
          kind,
          ...(media.file ? { file: String(media.file) } : {}),
          ...(media.url ? { url: String(media.url) } : {}),
          ...(media.emojiId ? { emojiId: String(media.emojiId) } : {}),
          ...(media.summary ? { summary: String(media.summary) } : {}),
          ...(media.subType ? { subType: String(media.subType) } : {})
        };
        if (img?.buffer) {
          const prepared = await prepareImageForModel(img.buffer, img.mimeType || 'image/jpeg');
          if (totalBytes + prepared.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ ...base, text: `（${noun}总大小超限，已跳过）` });
            continue;
          }
          totalBytes += prepared.buffer.length;
          out.push({
            ...base,
            mimeType: prepared.mimeType,
            data: prepared.buffer.toString('base64'),
            text: ''
          });
        } else {
          out.push({ ...base, text: `（${noun}获取失败）` });
        }
      }
    }
    return out;
  }

  function mediaHintFor(key, messageRef, mediaList) {
    if (!Array.isArray(mediaList) || mediaList.length === 0 || !messageRef) return '';
    if (currentMode === 'reserved2') {
      return `\n【图片/表情】本条消息包含 ${mediaList.length} 个图片/表情（消息ID=${messageRef}）。如需要查看/识别，请调用 mcp__snowluma__qq_get_message_images，参数 key="${key}", messageId="${messageRef}"。`;
    }
    return `\n【图片/表情】本条消息包含 ${mediaList.length} 个图片/表情（消息ID=${messageRef}）。`;
  }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    // 二代：消息对象上直接带 media（仅在确实存在二代会话状态时读取，避免为 gen1 创建影子状态）
    if (currentMode === 'reserved2' || socialV2.conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st) {
          // Unread can outlive the recent window. Compact model views retain
          // handles instead of transport URLs, so both buffers must resolve.
          for (const messages of [st.recentMessages, st.unread]) {
            const found = (Array.isArray(messages) ? messages : []).find((m) => m && (String(m.messageId || '') === refStr || String(m.seq || '') === refStr));
            if (found && Array.isArray(found.media) && found.media.length) return found.media;
          }
        }
      } catch {}
    }
    // 一代/普通模式：messageMediaStore
    const byRef = messageMediaStore.get(key);
    if (byRef) {
      const hit = byRef.get(refStr);
      if (Array.isArray(hit)) return hit;
      // 兼容按 seq 查找（messageMediaStore 只存 messageId 时，尝试遍历所有值）
      for (const [storedRef, media] of byRef) {
        if (String(storedRef) === refStr && Array.isArray(media)) return media;
      }
    }
    return [];
  }

  function clampGapV2(ms, sendCfg) {
    const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 300);
    const max = Math.max(min, Number(sendCfg.maxGapMs) || 10000);
    return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
  }

  function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
    const delays = [];
    if (!messages || messages.length <= 1) return delays;
    const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
    if (mode === 'fixed') {
      if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
        for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
      } else {
        const g = clampGapV2(Number(gapMs) || Number(sendCfg.burstIntervalMinMs) || 1000, sendCfg);
        for (let i = 0; i < messages.length - 1; i++) delays.push(g);
      }
    } else if (mode === 'byLength') {
      const base = Number(sendCfg.gapBaseMs) || 800;
      const perChar = Number(sendCfg.gapPerCharMs) || 20;
      for (let i = 0; i < messages.length - 1; i++) {
        const chars = Math.max(1, String(messages[i] || '').length);
        delays.push(clampGapV2(base + chars * perChar, sendCfg));
      }
    } else {
      const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
      for (let i = 0; i < messages.length - 1; i++) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const min = useLong ? (Number(sendCfg.longGapMinMs) || 5000) : (Number(sendCfg.burstIntervalMinMs) || 1000);
        const max = useLong ? (Number(sendCfg.longGapMaxMs) || 10000) : (Number(sendCfg.burstIntervalMaxMs) || 3000);
        delays.push(clampGapV2(randInt(Math.max(100, min), Math.max(100, max)), sendCfg));
      }
    }
    return delays;
  }

  // 一次回复的发送核心：parts 里可以有多条 text 和一张 sticker。
  // 整批只预占一次冷却，全部发完后才把 completedAt 推到最后一条 —— 这就是“整次回复一个冷却”。
  // ── 发送去重 ────────────────────────────────────────────────────────────
  // 真实事故：模型在两个相邻回合里各发一遍同样的话（「在吗」「怎么啦」），一眼就假。
  // 规则：同一会话 20 秒内、去掉空白和大小写差异后完全相同的一条，不再重复发出。
  // 只拦「一模一样」的文本，正常重复用词/口头禅不受影响。
  const SEND_DEDUPE_WINDOW_MS = 20 * 1000;
  const recentSentV2 = new Map(); // key -> [{ norm, at }]
  function recentSentListV2(key, now) {
    const list = (recentSentV2.get(key) || []).filter((it) => now - it.at < SEND_DEDUPE_WINDOW_MS);
    recentSentV2.set(key, list);
    return list;
  }
  function isDuplicateSendV2(key, text, now = Date.now()) {
    const norm = String(text ?? '').replace(/\s+/g, '').toLowerCase();
    if (!norm) return false;
    return recentSentListV2(key, now).some((it) => it.norm === norm);
  }
  function noteSentV2(key, text, now = Date.now()) {
    const norm = String(text ?? '').replace(/\s+/g, '').toLowerCase();
    if (!norm) return;
    const list = recentSentListV2(key, now);
    list.push({ norm, at: now });
    recentSentV2.set(key, list.slice(-12));
  }

  function sendPartsV2(key, parts, delays, replyToMessageId, atUserId = null) {
    const assertSendAllowed = captureSendGuard(key);
    const [kind, id] = key.split(':');
    const sent = [];
    const failed = [];
    let outcomeResolve;
    let outcomeReject;
    const outcome = new Promise((resolve, reject) => {
      outcomeResolve = resolve;
      outcomeReject = reject;
    });
    sendChain = sendChain.then(async () => {
      let reservation = null;
      try {
        assertSendAllowed();
        reservation = reserveReplyInterval(key);
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (i > 0) {
            const delay = Number(delays?.[i - 1]);
            if (Number.isFinite(delay) && delay > 0) await sleep(delay);
          }
          const useReply = i === 0 ? replyToMessageId : null;
          const useAt = i === 0 ? atUserId : null;
          try {
            assertSendAllowed();
            if (part.type === 'sticker') {
              let data;
              if (part.mode === 'native') {
                // 原生收藏表情：只支持 reply_to，不支持 at；带上 at 时退回图片通道会丢 @，所以直接报错。
                if (useAt) throw new Error('原生表情不支持同时 @ 人；请改用普通表情图片或去掉 atUserId');
                data = await onebotSendCustomFace(kind, id, part.emojiId || part.stickerId, useReply);
              } else {
                const segments = replyPrefixSegments(useReply, useAt);
                const imageData = { file: part.file || `base64://${part.buffer.toString('base64')}` };
                // P3 实验：外部梗图带 sub_type=1，QQ 侧可能显示成“动画表情”而不是普通图片。
                const subTypeMode = stickerNativeMode('externalSubType1');
                if (part.source === 'ext' && subTypeMode !== 'off' && (subTypeMode === 'all' || key === stickerOwnerKey())) {
                  imageData.sub_type = 1;
                  imageData.summary = '[动画表情]';
                }
                segments.push({ type: 'image', data: imageData });
                data = await onebotSendSegments(kind, id, segments);
              }
              let entry = part.entry;
              if (part.source !== 'ext') {
                const updated = markStickerUsed(stickerEntries, part.entry?.id || part.stickerId, 'sticker');
                stickerEntries = updated.entries;
                saveStickerStoreSafe();
                entry = updated.entry || part.entry;
              }
              recordStickerUsage(key, part);
              sent.push({ ...part, entry, messageId: data?.message_id ?? null });
            } else {
              const rawMsg = redactKnownTokensOnly(String(part.text ?? ''));
              // 最后一道出站闸门（2026-10-21）：模型偶尔会把工具名、内部状态串、
              // 裸链接当成话念出来。这里确定性改写成人话；
              // 整条只剩机器痕迹时不发，并在日志里留证据，而不是让它在 QQ 上裸奔。
              const cleaned = sanitizeOutgoingText(rawMsg);
              if (cleaned.dropped) {
                log(`出站丢弃 (${key})：整条只剩机器痕迹：${truncateText(rawMsg, 60)}`);
                appendActivity(`${key} 出站丢弃：整条只剩工具名/链接（${cleaned.reasons.join('/') || 'unknown'}）`);
                continue;
              }
              const msg = cleaned.text;
              if (cleaned.changed) {
                log(`出站改写 (${key})：${truncateText(rawMsg, 40)} → ${truncateText(msg, 40)}`);
                appendActivity(`${key} 出站改写：${cleaned.reasons.join('/') || 'filtered'}`);
              }
              if (isDuplicateSendV2(key, msg)) {
                log(`发送去重：跳过与 20 秒内重复的一条 (${key}): ${truncateText(msg, 40)}`);
                continue;
              }
              const data = await onebotSend(kind, id, msg, useReply, useAt);
              noteSentV2(key, msg);
              sent.push({ ...part, text: msg, messageId: data?.message_id ?? null });
            }
          } catch (error) {
            log(`QQ 发送失败 (${key}):`, error?.message ?? error);
            failed.push(error);
          }
        }
      } catch (error) {
        // 冷却预占失败（429）或发送守卫失败：整批一条都没发。
        failed.push(error);
      } finally {
        // 预占过就保守保留冷却；成功发完时 completedAt 会落在最后一条之后。
        if (reservation) {
          try { completeReplyInterval(reservation); }
          catch (error) { log('发送冷却记录完成失败:', error?.message ?? error); }
        }
      }
      if (failed.length) {
        const err = new Error(`QQ 发送失败 ${failed.length}/${parts.length} 条：${failed[0]?.message ?? '未知错误'}`);
        err.sent = sent.slice();
        if (failed[0]?.statusCode === 429) {
          err.statusCode = 429;
          err.retryAfterMs = failed[0].retryAfterMs;
        }
        outcomeReject(err);
      } else {
        outcomeResolve(sent);
      }
    });
    return outcome;
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null) {
    const parts = messages.map((text) => ({ type: 'text', text }));
    return sendPartsV2(key, parts, delays, replyToMessageId, atUserId)
      .then((items) => items.map((item) => item.text));
  }

  // 审计范围：closed-agent 仅对 owner 私聊跳过；其余模式/会话一律审计
  function shouldAuditKey(key) {
    if (currentMode === 'closed-agent') {
      return !(key === `private:${String(cfg.ownerQQ ?? '')}`);
    }
    return true;
  }

  // 入队校验无法约束排队等待期间的权限变化，每条消息临近实际发送时再次校验。
  function captureSendGuard(key) {
    const policy = sessionPolicy(key);
    const sessionId = state.sessions[key];
    return () => {
      if (!isSessionAllowedInCurrentMode(key) || policy !== sessionPolicy(key)
          || (sessionId && state.sessions[key] !== sessionId)) {
        throw new Error('发送已取消：会话、模式或白名单已变化');
      }
    };
  }

  // 静默模式：除 owner 私聊外，不发送任何在途 AI 回复。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    return roleState.mode === 'silent' && key !== `private:${String(cfg.ownerQQ ?? '')}`;
  }

  // 统一出站消息：先完整文本审计，再发送。返回是否真的发出。
  async function auditAndSend(key, text) {
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && String(text ?? '').includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
      appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      if (cfg.security?.interceptNotify !== false) {
        await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
      }
      return false;
    }
    await sendToQQ(key, text);
    return true;
  }

  // 统一的出站清洗入口：记录改写/丢弃，返回清洗后的气泡数组。
  // 发送端（sendPartsV2 / sendToQQ）还有一道同样规则的兜底，
  // 这里多做一次是为了把结果回给模型（它知道自己哪句被改了），也让统计落在 activity 里。
  function applyOutgoingFilter(key, list) {
    const result = sanitizeOutgoingMessages(list);
    for (const dropped of result.dropped) {
      log(`出站丢弃 (${key})：整条只剩机器痕迹：${truncateText(dropped.text, 60)}`);
      appendActivity(`${key} 出站丢弃：整条只剩工具名/链接（${dropped.reasons.join('/') || 'unknown'}）`);
    }
    if (result.reasons.length) {
      log(`出站改写 (${key})：${result.reasons.join('/')}`);
      appendActivity(`${key} 出站改写：${result.reasons.join('/')}`);
    }
    return result;
  }

  // 会话模型应用去重：每个 DSH 会话在本进程内只 selectModel 一次；
  // 控制台热切换思考强度时递增 modelSelectionEpoch，使旧记录失效并在下一条消息重新应用。
  // 四种 QQ 模式共用 DSH 会话，统一强制使用多模态模型 DeepSeek-V41-Flash（id: deepseek-flash）；
  // 它同时支持 text/image 输入，取代已下线的 deepseek-v4-flash-vision-exp。
  // ── 按会话策略（P2-8）────────────────────────────────────────────────────
  // 背景：过去所有会话共用进程级 currentMode + 全局 model + 按 kind 的 effort。
  // SessionRouter 把「这个会话用哪个 mode/preset/model/effort」变成一次纯查表，
  // 覆盖值来自 config.socialV2.sessionPolicies（控制台可写，见 /api/socialV2/policy）。
  //
  // 本步接入范围（有意收窄）：model / reasoningEffort 真正影响建会话与 selectModel；
  // mode / preset 仍然由进程级 currentMode 决定；policyFor() 会验证并返回
  // 这两项，但本版本没有将它们接入实际会话模式切换。
  // 无覆盖时 policyFor 返回默认档，行为与接线前完全一致。
  let sessionRouterCache = null;
  let sessionRouterSignature = '';
  function sessionPolicyOverrides() {
    const raw = cfg.socialV2?.sessionPolicies;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }
  function buildSessionRouter() {
    // 纯函数搬进了 src/core/session-policies.mjs（有单测覆盖 preset 归属 / closed-agent 边界）；
    // 这里只负责把 cfg 喂进去，写坏的覆盖由下面的 catch 统一降级。
    return buildSessionRouterFromOverrides({
      ownerQQ: cfg.ownerQQ ?? null,
      currentMode,
      overrides: sessionPolicyOverrides(),
    });
  }
  function sessionRouterFor() {
    const signature = JSON.stringify([currentMode, cfg.ownerQQ ?? null, sessionPolicyOverrides()]);
    if (sessionRouterCache && signature === sessionRouterSignature) return sessionRouterCache;
    sessionRouterSignature = signature;
    try {
      sessionRouterCache = buildSessionRouter();
    } catch (error) {
      // 覆盖项写坏了不能拖垮整条链路：记一条日志、退回「全部走默认」。
      log(`⚠️ 按会话策略失效，已退回全局默认：${error?.message ?? error}`);
      sessionRouterCache = buildSessionRouterFromOverrides({
        ownerQQ: cfg.ownerQQ ?? null,
        currentMode: currentMode === 'closed-agent' ? 'reserved2' : currentMode,
        overrides: {},
      });
    }
    return sessionRouterCache;
  }
  /** 某个会话的路由结果；key 非法或策略损坏时返回 null（调用方退回旧逻辑）。 */
  function routedPolicyFor(key) {
    try {
      return sessionRouterFor().policyFor(key);
    } catch {
      return null;
    }
  }

  const modelAppliedSessions = new Map(); // sessionId -> 已应用的 modelSelectionEpoch
  // 返回 'applied' | 'not-found' | 'failed'。
  // 'not-found' 表示 DSH 侧会话已经不存在（DSH 重启、异常退出、归档竞态），
  // 本地映射已失效，调用方必须退役重建，否则每条消息都会对着一个不存在的会话重试。
  // 私聊/群聊分开的思考强度：私聊要接得住潜台词和上下文，群聊只求快、自然。
  // 没配 dsh.effortByKind 时退回 dsh.reasoningEffort（老行为）。
  function effortForConversation(key) {
    const base = String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
    // 会话级覆盖优先（config.socialV2.sessionPolicies[key].reasoningEffort）
    const routed = key ? routedPolicyFor(key) : null;
    if (routed?.reasoningEffort) {
      try { return normalizeReasoningEffort(routed.reasoningEffort); } catch { /* 落到下面的 kind 默认 */ }
    }
    const raw = String(key || '');
    const kind = raw.startsWith('group:') ? 'group' : (raw.startsWith('private:') ? 'private' : '');
    const routedKind = kind ? cfg.dsh?.effortByKind?.[kind] : null;
    if (!routedKind) return base;
    try { return normalizeReasoningEffort(routedKind); } catch { return base; }
  }

  /** 会话级模型覆盖（没有覆盖时返回 null，由 ensureChatModel 用全局默认）。 */
  function modelForConversation(key) {
    const routed = key ? routedPolicyFor(key) : null;
    return routed?.model ? String(routed.model) : null;
  }

  async function ensureChatModel(sessionId, effortOverride, modelOverride) {
    const effort = String(effortOverride || cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
    const stamp = `${modelSelectionEpoch}:${effort}:${modelOverride || ''}`;
    if (modelAppliedSessions.get(sessionId) === stamp) return 'applied';
    const provider = String(cfg.dsh?.provider || 'deepseek-official');
    const model = String(modelOverride || cfg.dsh?.model || 'deepseek-flash');
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const result = unwrap(await api.sessions.selectModel({ sessionId, provider, model, reasoningEffort: effort }), 'session.selectModel');
        modelAppliedSessions.set(sessionId, stamp);
        log(`已设置会话模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})`);
        return 'applied';
      } catch (error) {
        lastError = error;
        log(`设置会话模型失败 ${sessionId}（第 ${attempt}/2 次）: ${error?.message ?? error}`);
        if (attempt < 2) await sleep(1000);
      }
    }
    const message = String(lastError?.message ?? lastError ?? '');
    if (/not[- ]?found/i.test(message)) {
      // 终态失败：记下 epoch，避免退役前（或退役失败时）被反复重试刷屏。
      modelAppliedSessions.set(sessionId, stamp);
      return 'not-found';
    }
    return 'failed';
  }

  async function ensureSession(key) {
    const epoch = sessionEpoch;
    const policy = sessionPolicy(key);
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    const existing = state.sessions[key];
    if (existing) {
      // reset/清空工作区期间旧映射可能尚未清理；发现代际不匹配必须丢弃旧会话，防止复活。
      if (!isCurrentSession(key, existing)) {
        retireSession(key);
      } else {
        const applied = await ensureChatModel(existing, effortForConversation(key), modelForConversation(key));
        // DSH 侧会话已不存在（DSH 重启、异常退出、归档竞态）：本地映射已经失效，
        // 必须退役并重建，否则每条消息都会对着一个不存在的会话重试 selectModel。
        if (applied === 'not-found') {
          log(`会话 ${key} 在 DSH 侧已不存在，退役本地映射并在本次调用中重建`);
          retireSession(key);
        } else {
          if (epoch !== sessionEpoch || !isCurrentSession(key, existing)) throw new Error('会话创建期间已重置或权限已变化');
          return existing;
        }
      }
    }
    if (sessionPromises.has(key)) return sessionPromises.get(key);
    const promise = (async () => {
      const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
      fs.mkdirSync(dir, { recursive: true });
      let sessionId;
      let lastError = null;
      const preset = modePreset(key, currentMode, cfg);
      // 非 closed-agent（chat / reserved / reserved2，会话可能属于 QQ 群）必须 fail-closed：
      // 拿不到 qq-chat* 就拒绝建会话，绝不让 DSH 用默认 preset（standard）顶上——那会把
      // bash/文件读写等本地工具暴露给 QQ 群里的任何人（见 RULES.md「无本地工具」）。
      // closed-agent 仅 owner 私聊、本来就用完整工具面，回退不构成提权。
      const strictPreset = currentMode !== 'closed-agent';
      if (strictPreset && !preset) {
        const wanted = currentMode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
        throw new Error(`拒绝为 ${key} 创建会话：模式 ${currentMode} 需要 preset "${wanted}"，但它不在 DSH 可用清单中（${dshPresetIds.join(', ') || '未知'}）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。`);
      }
      // 归组：所有 QQ 会话挂到同一个 workspace（幂等创建），GUI 里不再散落「未分组」
      // 创建顺序有安全含义：
      //   1) workspace + agentPreset —— 正常路径；
      //   2) workspace 无 preset     —— 仅 closed-agent 允许的降级（那里本就是完整工具面）；
      //      群聊模式绝不走这一步：DSH 会给「无 preset 会话」套上默认 preset（standard）。
      for (const withPreset of strictPreset ? [true] : [true, false]) {
        try {
          const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
          if (wsValue.created && cfg.workspaceTitle) {
            await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle });
          }
          const params = { workspaceId: wsValue.workspace.workspaceId };
          if (withPreset && preset) params.agentPreset = preset;
          const value = unwrap(await api.sessions.create(params), 'session.create');
          sessionId = value.sessionId;
          if (withPreset && preset) {
            log(`会话 ${key} 已挂载 preset ${preset}`);
          } else if (preset) {
            log(`⚠️ 会话 ${key} 未能挂载 preset ${preset}（${lastError?.message ?? '未知原因'}），已降级为无 preset 会话；请检查 ~/.dsh/.agent-presets/${preset} 后重启 DSH`);
          }
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!sessionId) {
        throw new Error(`无法为 ${key} 创建 DSH 会话（模式 ${currentMode}，preset ${preset ?? '无'}）：${lastError?.message ?? '未知原因'}。已拒绝退化为 DSH 默认 preset 会话——那会把本地工具暴露给 QQ 群。`);
      }
      // 新版 DSH 事件流需要显式 follow 该会话，否则收不到 turn 事件。
      api.events.follow(sessionId);
      // reset/清空工作区期间创建完成：丢弃，防止旧会话复活
      if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
        try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        throw new Error('会话创建期间已重置，丢弃新会话');
      }
      state.sessions[key] = sessionId;
      state.sessionPolicies[key] = policy;
      reverse.set(sessionId, key);
      saveState();
      await ensureChatModel(sessionId, effortForConversation(key), modelForConversation(key));
      if (epoch !== sessionEpoch || !isCurrentSession(key, sessionId)) {
        if (state.sessions[key] === sessionId) retireSession(key);
        throw new Error('会话创建期间已重置或权限已变化');
      }
      log(`新会话 ${key} -> ${sessionId}（模式 ${currentMode}，preset: ${modePreset(key, currentMode, cfg) ?? '默认'}）`);
      return sessionId;
    })();
    sessionPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      // 只有仍持有该条目的 promise 才删除，避免旧 promise 误删 reset 后新建的 promise。
      if (sessionPromises.get(key) === promise) sessionPromises.delete(key);
    }
  }

  // ── 开发指令通道（owner 私聊 `!!` 前缀 → 带完整本地工具的会话） ──────────────
  //
  // 为什么单独开一条会话、不复用聊天会话：聊天/仿真会话挂的是 qq-chat* preset，工具面被
  // qq-tool-restrict 削到只剩 QQ 相关工具（RULES.md：群聊会话绝不能拿到 bash/文件工具）。
  // 开发指令需要完整工具面，所以这里按 owner 身份单独维护一个 standard preset 的会话，
  // 只由 owner 私聊的 `!!` 前缀驱动；群聊与非 owner 私聊永远进不到这条分支。
  function devAgentConfig(cfg) {
    const dev = cfg.devAgent ?? {};
    return {
      enabled: dev.enabled !== false,
      prefix: String(dev.prefix ?? '!!'),
      preset: String(dev.preset ?? 'standard').trim(),
      cwd: String(dev.cwd ?? '').trim(),
      workspaceTitle: String(dev.workspaceTitle ?? 'QQ 开发')
    };
  }

  /** sessionId 属于某个 dev 会话时返回 { key, entry }，否则 null。 */
  function devSessionEntry(sessionId) {
    for (const [key, entry] of Object.entries(state.devSessions ?? {})) {
      if (entry?.sessionId === sessionId) return { key, entry };
    }
    return null;
  }

  function forgetDevSession(key) {
    const entry = state.devSessions?.[key];
    if (!entry) return;
    reverse.delete(entry.sessionId);
    collectors.delete(entry.sessionId);
    v2TurnStartAt.delete(entry.sessionId);
    turnLeaseNoted.delete(entry.sessionId);
    sendToolSucceededSessions.delete(entry.sessionId);
    pendingSendToolCalls.delete(entry.sessionId);
    toolCallNames.delete(entry.sessionId);
    social.silentTurns.delete(entry.sessionId);
    const pe = pending.get(key);
    if (pe && pe.sessionId === entry.sessionId) {
      clearTimeout(pe.timer);
      pending.delete(key);
      cancelPendingEntry(pe).catch(() => {});
    }
    delete state.devSessions[key];
    saveState();
  }

  async function ensureDevSession(key, cfg) {
    const dev = devAgentConfig(cfg);
    // 非 strict：dev 会话只由 owner 私聊驱动，用完整工具面本来就是目的，名字不可用时回退到
    // DSH 默认 preset 不构成提权（与 closed-agent 同理）。
    const preset = resolvePresetName(dev.preset) || dshDefaultPreset || '';
    const existing = state.devSessions?.[key];
    if (existing?.sessionId && existing.preset === preset && existing.cwd === dev.cwd) {
      // 映射可能在重启/saveState 竞态里丢过，这里补回来。
      reverse.set(existing.sessionId, key);
      return existing.sessionId;
    }
    const dir = dev.cwd || path.join(STATE_DIR, 'dev');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
    if (wsValue.created && dev.workspaceTitle) {
      try { await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: dev.workspaceTitle }); } catch {}
    }
    const params = { workspaceId: wsValue.workspace.workspaceId };
    if (preset) params.agentPreset = preset;
    const value = unwrap(await api.sessions.create(params), 'session.create');
    const sessionId = value.sessionId;
    api.events.follow(sessionId);
    if (existing?.sessionId && existing.sessionId !== sessionId) {
      // 旧的 dev 会话不再使用：先停掉可能还在跑的工作，再归档，避免留下后台烧 token 的黑洞。
      try { await withTimeout(api.stopSessionWork(existing.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); } catch {}
      try { await withTimeout(api.workspace.archiveSession({ sessionId: existing.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
      reverse.delete(existing.sessionId);
      collectors.delete(existing.sessionId);
    }
    state.devSessions = state.devSessions ?? {};
    state.devSessions[key] = { sessionId, preset, cwd: dir, updatedAt: Date.now() };
    reverse.set(sessionId, key);
    saveState();
    log(`dev 会话 ${key} -> ${sessionId}（preset: ${preset || '默认'}，cwd: ${dir}）`);
    return sessionId;
  }

  function buildDevPrompt(task, dev) {
    return [
      '你在本机执行一条来自 QQ 的开发指令（这是干活的会话，不是聊天：不要寒暄、不要卖萌）。',
      dev.cwd ? `工作目录：${dev.cwd}` : '',
      '要求：直接动手完成（可以读文件、改文件、跑命令）；完成后用中文简短汇报做了什么、结果如何，不要复述整段过程。',
      '如果需要写工作目录之外的路径、或触发审批的操作，先说明原因再动手。',
      '',
      `任务：${task}`
    ].filter(Boolean).join('\n');
  }

  async function runDevTask(key, task, cfg) {
    const dev = devAgentConfig(cfg);
    if (!task) {
      await sendToQQ(key, `用法：${dev.prefix} <要改什么 / 要跑什么>\n例：${dev.prefix} 把 index.html 的标题改成「鲸鱼日报」\n重置开发会话：${dev.prefix} reset`);
      return;
    }
    if (task === 'reset' || task === '重置') {
      const entry = state.devSessions?.[key];
      if (!entry) {
        await sendToQQ(key, '当前没有开发会话。');
        return;
      }
      forgetDevSession(key);
      try { await withTimeout(api.stopSessionWork(entry.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); } catch {}
      try { await withTimeout(api.workspace.archiveSession({ sessionId: entry.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
      await sendToQQ(key, '已重置开发会话，下一条指令会开新的上下文。');
      return;
    }
    if (!dshReady) {
      await sendToQQ(key, '⏳ DSH 还没就绪，稍后再发一次。');
      return;
    }
    appendActivity(`${key} [dev] ${task.slice(0, 80)}`);
    let sessionId;
    try {
      sessionId = await ensureDevSession(key, cfg);
    } catch (error) {
      await sendToQQ(key, `⚠️ 建开发会话失败：${String(error?.message ?? error).slice(0, 300)}`);
      return;
    }
    let accepted;
    try {
      accepted = await api.sessions.prompt({
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: buildDevPrompt(task, dev) }]
      });
    } catch (error) {
      await sendToQQ(key, `⚠️ 指令投递失败：${String(error?.message ?? error).slice(0, 300)}`);
      return;
    }
    if (!accepted?.result?.ok) {
      const errText = `${accepted?.result?.error?.code ?? ''}: ${accepted?.result?.error?.message ?? '未知错误'}`;
      // DSH 侧会话已不存在（DSH 重启 / 被清理）：映射失效，重置后让 owner 重发，别对着死会话重试。
      if (/not[- ]?found/i.test(errText)) {
        forgetDevSession(key);
        await sendToQQ(key, '⚠️ 开发会话已失效（DSH 重启过？），映射已重置，请再发一次。');
        return;
      }
      await sendToQQ(key, `⚠️ 指令未被接受：${errText.slice(0, 300)}`);
      return;
    }
    if (accepted.result.value?.command?.text) {
      await sendToQQ(key, mdToPlain(accepted.result.value.command.text));
      return;
    }
    await sendToQQ(key, `🛠 收到，开跑（${dev.cwd || '默认目录'}）`);
    log(`dev 指令已投递 ${key}: ${task.slice(0, 80)}`);
  }

  // dev 结果只在 owner 自己的私聊里出现，所以不做 SENSITIVE_RE（本机路径）拦截；
  // 但仍然拦已知会话令牌，避免把 DSH 凭据发到 QQ。
  async function sendDevResult(key, text) {
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && text.includes(t));
    if (hasKnownToken) {
      log(`⚠️ dev 回复含会话令牌，已拦截 (${key})`);
      await sendToQQ(key, '⚠️ 结果里含会话令牌，已拦下（避免把凭据发到 QQ）。');
      return;
    }
    await sendToQQ(key, text);
  }

  async function finishDevTurn(key, ended) {
    if (ended.reason.kind === 'completed') {
      const plain = mdToPlain(ended.text ?? '').trim();
      if (!plain) {
        appendActivity(`${key} [dev] 回合完成（无文本）`);
        await sendToQQ(key, '🛠 跑完了，这次没有文字输出（可能全是工具调用）。');
        return;
      }
      appendActivity(`${key} [dev] 完成：${plain.slice(0, 80)}`);
      await sendDevResult(key, plain);
      return;
    }
    if (ended.reason.kind === 'error') {
      const msg = String(ended.reason.error?.message ?? '未知错误').slice(0, 500);
      appendActivity(`${key} [dev] 出错：${msg.slice(0, 80)}`);
      await sendToQQ(key, `⚠️ 开发任务出错：${msg}`);
      return;
    }
    if (ended.reason.kind === 'aborted') {
      appendActivity(`${key} [dev] 已停止`);
      await sendToQQ(key, '⏹️ 开发任务已停止');
      return;
    }
    if (ended.reason.kind === 'blocked') {
      // 和私聊回合同样的坑：DSH 的 pre-step 门禁拒绝整轮（多为会话已归档），
      // 不处理就是「发了任务却什么都没发生」。顺手把归档解掉，让下一次能跑。
      const devSid = state.devSessions?.[key]?.sessionId;
      let healed = false;
      if (devSid) {
        try {
          await withTimeout(api.callUnary('workspace.unarchiveSession', { sessionId: devSid }), DSH_CONTROL_TIMEOUT_MS, 'unarchiveSession');
          healed = true;
        } catch (error) {
          log(`⚠️ [dev] ${key} 解除归档失败：${error?.message ?? error}`);
        }
      }
      appendActivity(`${key} [dev] 回合被 DSH 拒绝（blocked）`);
      await sendToQQ(key, healed
        ? '⛔ 开发回合被 DSH 拒绝（会话已归档），已自动解除归档，你再发一次就行。'
        : '⛔ 开发回合被 DSH 拒绝（会话已归档），本轮没有执行。');
    }
  }

  // ── 仿真群友社交引擎（仿真模式，内部标识 reserved） ────────────────────────
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };
  let selfNickname = 'deepseek'; // 机器人昵称（小写；启动时从网关获取，识别"被提到"用）
  // 给 agent 看的身份（保留原始大小写）与机器人自己的 QQ 号。
  // 为什么必须单独存：消息里只有 "@樰" 这一串文本，agent 没有任何途径知道"樰"就是它自己，
  // 于是会把 @自己 当成 @别人、已读不回（issue #29）。昵称与 QQ 号要显式写进 prompt。
  let selfDisplayName = '';
  let selfUserId = '';
  const SILENT_TURN_TIMEOUT_MS = 300000; // 摘要静默名额 5 分钟未消费则作废，避免吞掉后续正常回复
  const social = {
    states: new Map(),             // key -> { phase: 'idle'|'active'|'probing'|'exiting', lastCheckAt, nextCheckAt, lastActiveMessageAt, activeEnteredAt, activeDeadlineAt, activeExitAt, probeDeadline }
    recentMessages: new Map(),     // key -> [{sender, text, time}]（最近消息窗口，AI 的"持续感知"）
    pendingSummaries: new Map(),   // key -> { items: [{sender, text, time}], since }（观望期未参与消息）
    silentContext: new Map(),      // key -> [{sender, text, time}]：选择性沉默但"已看到未回应"的消息，下次投递时带给模型
    loopTimer: null,
    silentTurns: new Map(),        // sessionId -> { id, ts }[]：待静默的摘要 turn 队列（FIFO + 超时回收）
    pendingTimers: new Map(),      // key -> Set<timerId>：社交排程中尚未触发的定时器
    exitingSessions: new Set()     // sessionId：当前正在等待“活跃超时退场”发言完成的 DSH 会话
  };

  // ── 二代仿真模式（reserved2）运行时状态与唤醒配置 ────────────────────────
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: false, // 控制台可暂停整个二代 AI 活动（停止唤醒/等待）
  };

  // 一代/普通模式的图片/表情元数据存储：key -> Map<messageId/seq, media[]>
  // 二代模式则直接存在 socialV2 会话的 recentMessages/unread 消息对象上。
  const messageMediaStore = new Map();
  // 二代会话见过的 forward id（有界，避免 recentMessages 滚动淘汰后无法读取刚见过的转发）
  const seenForwardIds = new Map(); // key -> Set<string>

  // 归一化“指定群友发言唤醒”名单：
  // - 只保留正整数 QQ 号（字符串形式），拒绝 null/对象/“null”/非法字符等脏数据；
  // - 去重并限制最多 20 个，避免唤醒名单无限膨胀/被恶意塞入异常值；
  // - undefined/null 都视为“不启用”（空数组）。
  function normalizeSpeakerIdsV2(value) {
    if (value === undefined || value === null) return [];
    const rawList = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
    const seen = new Set();
    const clean = [];
    for (const v of rawList) {
      const s = String(v ?? '').trim();
      if (!/^[1-9]\d*$/.test(s)) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      clean.push(s);
      if (clean.length >= 20) break;
    }
    return clean;
  }

  // triggers 的**唯一**合法字段集合。写入与加载都按它过滤：
  // 旧写法 `{...current.triggers, ...inputTriggers}` 会把模型传来的任意键原样并入、
  // 持久化、再由 qq_get_prompt 原样回给模型（每次请求都带着），等于给了一个
  // 「用 1MB 垃圾键把状态文件与每轮 prompt 撑大」的入口。
  const WAKE_TRIGGER_KEYS = Object.freeze(['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability']);
  function pickWakeTriggersV2(source, fallback = {}) {
    const out = {};
    const src = source && typeof source === 'object' ? source : {};
    const fb = fallback && typeof fallback === 'object' ? fallback : {};
    for (const name of WAKE_TRIGGER_KEYS) {
      const value = Object.prototype.hasOwnProperty.call(src, name) ? src[name] : fb[name];
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  function defaultWakeConfigV2() {
    const w = cfg.socialV2?.wake ?? {};
    const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
    const defaultInfinite = w.recommendedDefaultInfinite !== false;
    const recMin = Number(w.recommendedSleepMinMs) || 300000;
    const recMax = Number(w.recommendedSleepMaxMs) || 7200000;
    let finiteMs = recMin + Math.random() * Math.max(0, recMax - recMin);
    const hardMin = Math.max(0, Number(w.sleepMinMs) || 0);
    const hardMax = Number(w.sleepMaxMs) || 0;
    if (hardMin > 0 && finiteMs < hardMin) finiteMs = hardMin;
    if (hardMax > 0 && finiteMs > hardMax) finiteMs = hardMax;
    return {
      mode: defaultMode,
      infinite: defaultInfinite,
      sleepUntil: defaultInfinite ? null : new Date(Date.now() + Math.round(finiteMs)).toISOString(),
      triggers: {
        atMention: w.recommendedAtMention !== false,
        nameMention: w.recommendedNameMention !== false,
        speakerIds: [],
        keywords: Array.isArray(w.recommendedKeywords) ? w.recommendedKeywords.map(String) : [],
        question: w.recommendedQuestion !== false,
        poke: w.recommendedPoke !== false,
        anyMessage: defaultMode === 'active',
        probability: Math.min(1, Math.max(0, Number(w.recommendedProbability) || 0))
      },
      batchWindowMs: Math.max(1000, Number(w.batchWindowMs) || 8000),
      lastWakeAt: 0,
      wakeCount: 0,
      noActionCount: 0,
      confirmedAt: 0,
      confirmedBy: 'default'
    };
  }

  // 把“仍使用默认唤醒配置”的会话刷新为当前推荐/默认参数。
  // 只有 confirmedBy === 'default' 的会话才会被刷新；AI 或管理员显式设置过的（set_wake_config / mark_read）不会被覆盖。
  function refreshDefaultWakeConfigV2(st) {
    if (!st || !st.wakeConfig) return false;
    if (st.wakeConfig.confirmedBy !== 'default') return false;
    const def = defaultWakeConfigV2();
    const old = st.wakeConfig;
    st.wakeConfig = {
      ...def,
      lastWakeAt: old.lastWakeAt || 0,
      wakeCount: old.wakeCount || 0,
      noActionCount: old.noActionCount || 0,
      confirmedAt: old.confirmedAt || 0,
      confirmedBy: 'default'
    };
    return true;
  }

  // 保存推荐/默认参数后，把所有仍使用默认配置的会话同步到新默认值。
  function refreshAllDefaultWakeConfigsV2() {
    let changed = false;
    for (const st of socialV2.conversations.values()) {
      if (refreshDefaultWakeConfigV2(st)) changed = true;
    }
    if (changed) saveSocialV2State();
    return changed;
  }

  // 沉睡前强制观察窗口：防止 AI 聊两句就立刻潜水。
  // 新规则：每次设置潜水/下一次唤醒前，AI 必须先进入一次“沉睡前观察”（qq_wait_for_messages(timeoutMs=preSleepWaitMs)）。
  // - 观察期间没人说话 → 可以设置唤醒并沉睡（preSleepWaitSatisfiedAt）。
  // - 观察期间有人发了新消息 → 等待工具会把新消息带回给 AI（preSleepWaitObservedAt）；
  //   AI 看过新消息后若判断没必要参与，可以直接沉睡；若参与了（发送/拍一拍），则下次想睡需重新观察。
  const EXPLICIT_END_RE = /(?:不聊了|不说了|晚安|睡了|先睡了|下了|先下了|拜拜|再见|走了|先走|撤了|去忙|忙了|下次再聊|下次聊|散了吧|结束|就到这|先这样|就这样吧|886|88|睡觉了|下班了|去洗澡|去吃饭了)/i;

  function hasExplicitEndV2(st) {
    const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return false;
    return EXPLICIT_END_RE.test(String(last.tail || last.plain || last.text || ''));
  }

  function isSleepingConfigV2(wc) {
    if (!wc) return false;
    if (wc.mode === 'active' || wc.triggers?.anyMessage) return false;
    return true; // diving 且不是 anyMessage 都视为“沉睡/潜水”，需要先观察
  }

  function preSleepWaitBlockedV2(st) {
    if (!st) return false;
    const w = cfg.socialV2?.wake ?? {};
    if (w.preSleepWaitEnabled === false) return false;
    if (hasExplicitEndV2(st)) return false;
    const waitMs = Math.max(0, Number(w.preSleepWaitMs) || 120000);
    const now = Date.now();
    // 已经连续安静满观察窗口：可以直接设置潜水。
    if ((st.lastIncomingAt || 0) && now - st.lastIncomingAt >= waitMs) return false;
    // 已经完整等过观察窗口且之后没有新消息：放行。
    if (st.preSleepWaitSatisfiedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitSatisfiedAt)) return false;
    // 已经做过一次沉睡前观察（可能等到了新消息并已把新消息返回给 AI），只要 AI 之后没有参与、也没有更新的消息，就允许直接沉睡。
    if (st.preSleepWaitObservedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitObservedAt)) return false;
    return true;
  }

  // P0-2：把“睡前观察”从回合里搬到服务端。
  // 模型设置潜水配置后立即结束回合；这里起一个 120 秒安静窗口，期间来新消息就取消，
  // 没有新消息才确认进入潜水。wakeConfig 仍按正常路径落盘，窗口只负责撤销/确认。
  function preSleepQuietMsV2() {
    return Math.max(1000, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 120000);
  }

  function sleepQuietRemainingMsV2(st) {
    const intent = st?.sleepIntent;
    if (!intent) return 0;
    return Math.max(0, Number(intent.armedAt || 0) + Number(intent.quietMs || 0) - Date.now());
  }

  function needsSleepQuietWindowV2(st) {
    if (!st) return false;
    const w = cfg.socialV2?.wake ?? {};
    if (w.preSleepWaitEnabled === false) return false;
    if (hasExplicitEndV2(st)) return false;
    const last = Number(st.lastIncomingAt) || 0;
    if (!last) return false;
    return Date.now() - last < preSleepQuietMsV2();
  }

  function clearSleepIntentV2(st, opts = {}) {
    if (!st) return;
    if (st.sleepIntentTimer) {
      clearTimeout(st.sleepIntentTimer);
      st.sleepIntentTimer = null;
    }
    st.sleepIntent = null;
    if (opts.save !== false) saveSocialV2State();
  }

  function armSleepIntentV2(key, st, wakeConfig, source) {
    if (!st) return false;
    clearSleepIntentV2(st, { save: false });
    const quietMs = preSleepQuietMsV2();
    const armedAt = Date.now();
    const intent = {
      armedAt,
      quietMs,
      source: String(source || 'set_wake_config'),
      wakeConfig: wakeConfig ? JSON.parse(JSON.stringify(wakeConfig)) : null
    };
    st.sleepIntent = intent;
    st.sleepIntentTimer = setTimeout(() => {
      st.sleepIntentTimer = null;
      // 新消息路径会主动 clear；这里再按水位兜底，避免 relay 漏掉事件时误睡。
      if (!st.sleepIntent || st.sleepIntent.armedAt !== armedAt) return;
      if ((Number(st.lastIncomingAt) || 0) > armedAt) {
        st.sleepIntent = null;
        saveSocialV2State();
        return;
      }
      st.sleepIntent = null;
      st.sleepConfirmedAt = Date.now();
      saveSocialV2State();
      log(`[reserved2] ${key} 沉睡前安静窗口已满 ${Math.round(quietMs / 1000)}s，确认潜水（${source}）`);
    }, quietMs);
    st.sleepIntentTimer.unref?.();
    saveSocialV2State();
    log(`[reserved2] ${key} 已排入沉睡前安静窗口 ${Math.round(quietMs / 1000)}s（${source}），有新消息会取消`);
    return true;
  }

  function computeWakeSafetyV2(wc, key = '') {
    const tr = wc?.triggers || {};
    const hard = wc?.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.question || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) ||
      normalizeSpeakerIdsV2(tr.speakerIds).length > 0;
    const timed = !wc?.infinite && wc?.sleepUntil && Date.parse(wc.sleepUntil) > Date.now();
    const soft = Number(tr.probability) > 0 || hasPeakScheduleProbabilityV2(cfg.socialV2?.wake?.peakSchedule, key);
    const guaranteed = hard || timed || soft;
    const confirmedNum = Number(wc?.confirmedAt);
    const stale = !wc?.confirmedAt || !Number.isFinite(confirmedNum) || Date.now() - confirmedNum > 24 * 60 * 60 * 1000;
    return { hard, timed, soft, guaranteed, stale };
  }

  // 防“永眠”：检查当前 WakeConfig 是否至少有一个可触发唤醒的途径；没有则重置为默认配置。
  // opts.skipSave=true 用于加载状态阶段，避免中途落盘覆盖尚未加载的会话。
  function ensureWakeableV2(st, opts = {}) {
    if (!st || !st.wakeConfig) return;
    const key = opts.key || st.key;
    const wc = st.wakeConfig;
    if (!wc.triggers || typeof wc.triggers !== 'object') wc.triggers = {};
    const tr = wc.triggers;
    // 掉垃圾数据只留有效 QQ 号，避免“null”/对象等脏值被当成可唤醒条件绕过防永眠。
    tr.speakerIds = normalizeSpeakerIdsV2(tr.speakerIds);
    const timed = !wc.infinite && wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) && Date.parse(wc.sleepUntil) > Date.now();
    const wakeable = wc.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || Number(tr.probability) > 0 ||
      hasPeakScheduleProbabilityV2(cfg.socialV2?.wake?.peakSchedule, key) ||
      tr.speakerIds.length > 0 || timed;
    if (!wakeable) {
      if (st.sleepTimer) {
        clearTimeout(st.sleepTimer);
        st.sleepTimer = null;
      }
      st.wakeConfig = defaultWakeConfigV2();
      if (!opts.skipSave) saveSocialV2State();
      if (key) setupSleepTimerV2(key);
      log(`[reserved2] 唤醒配置无任何触发条件，已重置为默认配置，避免永眠`);
    }
  }

  function getSocialV2State(key) {
    // 只允许内部约定的会话 key 格式，并统一成无前导零的正整数形式，防止同一会话分裂成多个状态。
    const canonical = canonicalV2Key(key);
    if (!canonical) {
      const err = new Error(`无效的会话 key：${String(key ?? '')}`);
      err.statusCode = 400;
      throw err;
    }
    key = canonical;
    let st = socialV2.conversations.get(key);
    if (!st) {
      st = {
        wakeConfig: defaultWakeConfigV2(),
        recentMessages: [],
        unread: [],
        // T0015：长消息原文（>200 字才存），用于按稳定 seq 查回全文；只保留 recentMessages 内的条目。
        fullTexts: {},
        lastWakeReason: '',
        lastAtMention: null,
        lastAiReplyAt: 0,
        lastActionAt: 0,
        agentToken: crypto.randomBytes(16).toString('hex'),
        bootstrapSent: false,
        wakeTimes: [],
        sendTimes: [],
        sendTimesByGate: {},
        stickerCollectTimes: [],
        pendingWakeTimer: null,
        sleepTimer: null,
        replyCheckTimer: null,
        proactiveTimer: null,
        rateLimitRetryTimer: null,
        lastIncomingAt: 0,
        preSleepWaitSatisfiedAt: 0,
        preSleepWaitObservedAt: 0,
        preSleepWaitAccumMs: 0,
        lastUnreadSeq: 0,
        lastReadThroughSeq: 0,
        modelSeenSeqs: new Set(),
        activeTopics: [],
        pendingThoughts: [],
        memberImpressions: {},
        // 自我学习（style-learner）：说话风格/避免项/参考例句/群友好感 + 学习节流游标
        styleNotes: [],
        styleAvoid: [],
        fewshots: [],
        affection: {},
        lastLearnedAt: 0,
        lastLearnedCount: 0
      };
      rememberAgentToken(key, st.agentToken);
      socialV2.conversations.set(key, st);
      scheduleProactiveCheckV2(key);
      setupSleepTimerV2(key);
    }
    return st;
  }

  function loadSocialV2State() {
    try {
      // 记下读取时刻的文件指纹。加载末尾会统一落盘一次（为了让 ensureWakeableV2
      // 中途的改动不丢），但如果这期间**别的进程**已经写过这个文件，我们手上的
      // 内存态就是旧的 —— 再写回去等于把它那份更新的状态覆盖掉。
      // 这不是假想：日志里出现过两个桥接实例同时启动，第二个实例在加载后立刻回写，
      // 把第一个实例刚更新的读水位/唤醒时间/转发 id 全部退回旧值。
      const fileStamp = (() => {
        try {
          const s = fs.statSync(SOCIAL_V2_FILE);
          return `${s.size}:${s.mtimeMs}`;
        } catch {
          return null;
        }
      })();
      const raw = readJsonSafe(SOCIAL_V2_FILE, null);
      socialV2.paused = raw?.paused === true;
      if (raw && typeof raw.conversations === 'object') {
        const seenTokens = new Set();
        for (const [key, val] of Object.entries(raw.conversations)) {
          if (!val || typeof val !== 'object') continue;
          if (!/^(group|private):\d+$/.test(key)) continue;
          const defaultWc = defaultWakeConfigV2();
          let agentToken = String(val.agentToken || crypto.randomBytes(16).toString('hex'));
          if (!agentToken || seenTokens.has(agentToken)) {
            agentToken = crypto.randomBytes(16).toString('hex');
          }
          seenTokens.add(agentToken);
          const st = {
            wakeConfig: {
              ...defaultWc,
              ...(val.wakeConfig ?? {}),
              // 加载时也按已知字段过滤：旧状态文件里可能残留任意键（见 WAKE_TRIGGER_KEYS）。
              triggers: pickWakeTriggersV2((val.wakeConfig?.triggers) ?? {}, defaultWc.triggers)
            },
            recentMessages: Array.isArray(val.recentMessages) ? val.recentMessages : [],
            unread: Array.isArray(val.unread) ? val.unread : [],
            fullTexts: (() => {
              const src = val.fullTexts;
              if (!src || typeof src !== 'object' || Array.isArray(src)) return {};
              const out = {};
              for (const [seq, item] of Object.entries(src)) {
                if (!/^\d+$/.test(seq) || !item || typeof item !== 'object') continue;
                if (typeof item.text !== 'string') continue;
                out[seq] = {
                  text: item.text.slice(0, 8000),
                  plain: typeof item.plain === 'string' ? item.plain.slice(0, 8000) : item.text.slice(0, 8000),
                  chars: Math.max(0, Number(item.chars) || item.text.length),
                  bytes: Math.max(0, Number(item.bytes) || 0),
                  storedChars: Math.min(item.text.length, 8000),
                  truncatedByStorage: item.text.length > 8000 || item.truncatedByStorage === true
                };
              }
              return out;
            })(),
            lastWakeReason: String(val.lastWakeReason ?? ''),
            lastAtMention: (() => {
              const prev = val.lastAtMention;
              if (!prev || typeof prev !== 'object') return null;
              const at = Number(prev.at) || 0;
              const senderId = String(prev.senderId ?? '');
              if (!at || !senderId) return null;
              return { senderId, at, count: Math.max(1, Number(prev.count) || 1) };
            })(),
            lastAiReplyAt: Number(val.lastAiReplyAt) || 0,
            lastActionAt: Number(val.lastActionAt) || 0,
            agentToken,
            bootstrapSent: !!val.bootstrapSent,
            wakeTimes: Array.isArray(val.wakeTimes) ? val.wakeTimes : [],
            proactiveWakeTimes: Array.isArray(val.proactiveWakeTimes)
              ? val.proactiveWakeTimes.filter((t) => Number.isFinite(t) && t > 0).slice(-100)
              : [],
            proactiveSpeakTimes: Array.isArray(val.proactiveSpeakTimes)
              ? val.proactiveSpeakTimes.filter((t) => Number.isFinite(t) && t > 0).slice(-100)
              : [],
            proactivePendingWakeAt: Number(val.proactivePendingWakeAt) || 0,
            sendTimes: Array.isArray(val.sendTimes) ? val.sendTimes : [],
            sendTimesByGate: (() => {
              const rawGates = (val.sendTimesByGate && typeof val.sendTimesByGate === 'object' && !Array.isArray(val.sendTimesByGate)) ? val.sendTimesByGate : {};
              const gates = {};
              for (const g of ['sticker', 'image']) {
                gates[g] = Array.isArray(rawGates[g]) ? rawGates[g].filter((t) => Number.isFinite(t) && t > 0) : [];
              }
              return gates;
            })(),
            stickerCollectTimes: Array.isArray(val.stickerCollectTimes) ? val.stickerCollectTimes : [],
            pendingWakeTimer: null,
            sleepTimer: null,
            replyCheckTimer: null,
            proactiveTimer: null,
            lastIncomingAt: Number(val.lastIncomingAt) || 0,
            preSleepWaitSatisfiedAt: Number(val.preSleepWaitSatisfiedAt) || 0,
            preSleepWaitObservedAt: Number(val.preSleepWaitObservedAt) || 0,
            preSleepWaitAccumMs: Number(val.preSleepWaitAccumMs) || 0,
            lastUnreadSeq: Number(val.lastUnreadSeq) || 0,
            lastReadThroughSeq: Number.isSafeInteger(val.lastReadThroughSeq) && val.lastReadThroughSeq >= 0
              ? Math.min(val.lastReadThroughSeq, Number(val.lastUnreadSeq) || 0) : 0,
            modelSeenSeqs: new Set(),
            activeTopics: Array.isArray(val.activeTopics) ? val.activeTopics : [],
            pendingThoughts: Array.isArray(val.pendingThoughts) ? val.pendingThoughts : [],
            memberImpressions: (() => {
              const rawImp = (val.memberImpressions && typeof val.memberImpressions === 'object') ? val.memberImpressions : {};
              const clean = {};
              for (const [k, v] of Object.entries(rawImp)) {
                if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
                clean[k] = v;
              }
              return clean;
            })(),
            // 自我学习结果：全部来自模型输出，加载时再兜一遍类型与上限，避免旧文件带脏数据。
            styleNotes: Array.isArray(val.styleNotes)
              ? val.styleNotes.map((x) => String(x ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80)).filter(Boolean).slice(-STYLE_MAX)
              : [],
            styleAvoid: Array.isArray(val.styleAvoid)
              ? val.styleAvoid.map((x) => String(x ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80)).filter(Boolean).slice(-AVOID_MAX)
              : [],
            fewshots: Array.isArray(val.fewshots)
              ? val.fewshots
                .map((x) => ({ user: String(x?.user ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120), bot: String(x?.bot ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120) }))
                .filter((x) => x.user && x.bot)
                .slice(-FEWSHOT_MAX)
              : [],
            affection: (() => {
              const rawAff = (val.affection && typeof val.affection === 'object' && !Array.isArray(val.affection)) ? val.affection : {};
              const clean = {};
              for (const [name, item] of Object.entries(rawAff)) {
                if (['__proto__', 'constructor', 'prototype'].includes(name)) continue;
                if (!item || typeof item !== 'object') continue;
                const note = String(item.note ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
                if (!name || !note) continue;
                clean[String(name).slice(0, 30)] = {
                  note,
                  score: Math.max(-5, Math.min(5, Math.round(Number(item.score) || 0))),
                  updatedAt: Number(item.updatedAt) || 0,
                  interactions: Number(item.interactions) || 0
                };
              }
              const names = Object.keys(clean);
              if (names.length > AFFECTION_MAX) {
                names.sort((a, b) => (clean[a].updatedAt || 0) - (clean[b].updatedAt || 0))
                  .slice(0, names.length - AFFECTION_MAX)
                  .forEach((n) => { delete clean[n]; });
              }
              return clean;
            })(),
            lastLearnedAt: Number(val.lastLearnedAt) || 0,
            lastLearnedCount: Number(val.lastLearnedCount) || 0
          };
          // 旧状态/异常状态里的指定成员名单也统一归一化，防止“null”/非法值污染。
          if (st.wakeConfig?.triggers && typeof st.wakeConfig.triggers === 'object') {
            st.wakeConfig.triggers.speakerIds = normalizeSpeakerIdsV2(st.wakeConfig.triggers.speakerIds);
            if (key.startsWith('private:')) st.wakeConfig.triggers.speakerIds = [];
          }
          // 仍使用默认唤醒配置的会话，在重启加载时同步到当前推荐/默认参数。
          refreshDefaultWakeConfigV2(st);
          rememberAgentToken(key, st.agentToken);
          socialV2.conversations.set(key, st);
          // 重启后从已持久化的消息与 seenForwardIds 字段重建“本会话见过的 forward id”
          {
            const rebuilt = new Set();
            if (Array.isArray(val.seenForwardIds)) {
              for (const fid of val.seenForwardIds) {
                const safe = sanitizeForwardId(fid);
                if (safe) rebuilt.add(safe);
              }
            }
            for (const m of [...(st.recentMessages || []), ...(st.unread || [])]) {
              if (Array.isArray(m?.forwardIds)) {
                for (const fid of m.forwardIds) {
                  const safe = sanitizeForwardId(fid);
                  if (safe) rebuilt.add(safe);
                }
              }
            }
            if (rebuilt.size) seenForwardIds.set(key, rebuilt);
          }
          ensureWakeableV2(st, { skipSave: true, key });
          scheduleProactiveCheckV2(key);
        }
        // 加载阶段统一落盘一次，避免 ensureWakeableV2 中途写盘覆盖未加载会话。
        // 但只有在文件仍是「我们读到的那一份」时才写：否则说明有另一个进程写过它，
        // 我们手里的内存态已经过时，回写会静默吞掉对方的新数据。
        const nowStamp = (() => {
          try {
            const s = fs.statSync(SOCIAL_V2_FILE);
            return `${s.size}:${s.mtimeMs}`;
          } catch {
            return null;
          }
        })();
        if (fileStamp !== null && nowStamp !== null && fileStamp !== nowStamp) {
          log('⚠️ state/social-v2.json 在本次加载期间被其它进程改写，跳过回写以免覆盖更新的状态（是否误开了第二个桥接实例？）');
        } else {
          saveSocialV2State();
        }
      }
    } catch (error) {
      log('读取 socialV2 状态失败:', error?.message ?? error);
    }
  }

  function saveSocialV2State() {
    try {
      const obj = { paused: socialV2.paused, conversations: Object.create(null) };
      for (const [key, st] of socialV2.conversations) {
        obj.conversations[key] = {
          wakeConfig: st.wakeConfig,
          recentMessages: st.recentMessages.slice(-200),
          unread: st.unread.slice(-100),
          fullTexts: (() => {
            const keep = new Set(st.recentMessages.map((m) => String(m.seq)));
            const out = {};
            for (const [seq, item] of Object.entries(st.fullTexts || {})) {
              if (!keep.has(seq) || !item || typeof item.text !== 'string') continue;
              out[seq] = item;
            }
            return out;
          })(),
          lastWakeReason: st.lastWakeReason,
          lastAtMention: st.lastAtMention ?? null,
          lastAiReplyAt: st.lastAiReplyAt,
          lastActionAt: st.lastActionAt,
          agentToken: st.agentToken,
          bootstrapSent: st.bootstrapSent,
          wakeTimes: st.wakeTimes.slice(-200),
          proactiveWakeTimes: Array.isArray(st.proactiveWakeTimes) ? st.proactiveWakeTimes.slice(-100) : [],
          proactiveSpeakTimes: Array.isArray(st.proactiveSpeakTimes) ? st.proactiveSpeakTimes.slice(-100) : [],
          proactivePendingWakeAt: Number(st.proactivePendingWakeAt) || 0,
          sendTimes: st.sendTimes.slice(-500),
          sendTimesByGate: {
            sticker: Array.isArray(st.sendTimesByGate?.sticker) ? st.sendTimesByGate.sticker.slice(-500) : [],
            image: Array.isArray(st.sendTimesByGate?.image) ? st.sendTimesByGate.image.slice(-500) : []
          },
          stickerCollectTimes: Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes.slice(-500) : [],
          lastIncomingAt: st.lastIncomingAt || 0,
          preSleepWaitSatisfiedAt: st.preSleepWaitSatisfiedAt || 0,
          preSleepWaitObservedAt: st.preSleepWaitObservedAt || 0,
          preSleepWaitAccumMs: st.preSleepWaitAccumMs || 0,
          lastUnreadSeq: st.lastUnreadSeq || 0,
          lastReadThroughSeq: st.lastReadThroughSeq || 0,
          activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-50) : [],
          pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.slice(-50) : [],
          memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {},
          styleNotes: Array.isArray(st.styleNotes) ? st.styleNotes.slice(-STYLE_MAX) : [],
          styleAvoid: Array.isArray(st.styleAvoid) ? st.styleAvoid.slice(-AVOID_MAX) : [],
          fewshots: Array.isArray(st.fewshots) ? st.fewshots.slice(-FEWSHOT_MAX) : [],
          affection: st.affection && typeof st.affection === 'object' && !Array.isArray(st.affection) ? st.affection : {},
          lastLearnedAt: st.lastLearnedAt || 0,
          lastLearnedCount: st.lastLearnedCount || 0,
          lastMemoryConsolidatedAt: st.lastMemoryConsolidatedAt || 0,
          seenForwardIds: Array.from(seenForwardIds.get(key) || []).slice(-1000)
        };
      }
      atomicWriteJson(SOCIAL_V2_FILE, obj);
    } catch (error) {
      log('保存 socialV2 状态失败:', error?.message ?? error);
    }
  }

  // ── 二代仿真：操作者预写的「初始提示词」（每个会话一份，只在首次唤醒时注入） ──────
  //
  // 用途：让操作者在控制台提前告诉 AI「这个群是什么圈子、什么氛围、有什么忌讳」。
  // 为什么单独一个文件、而不是塞进 social-v2.json 的会话状态：
  //   · 会话状态会被 /api/session/reset 与 /api/socialV2/reset 整体删除，而这份是操作者
  //     手写的配置 —— 重置一次 AI 上下文不该把它一起清掉；
  //   · 控制台需要能在群还没说过话（连会话状态都还不存在）时就写好。
  // 为什么只在首次唤醒（bootstrap）注入：这是一份「接入这个群时的背景介绍」，每轮都塞
  // 既白烧 token，又会让 AI 把它当成新指令；首次唤醒后它已在 DSH 会话上下文里。
  const initialPrompts = new Map(); // key -> { text, createdAt, updatedAt }
  let initialPromptsWritable = true;

  function initialPromptMaxChars() {
    const n = Number(cfg.socialV2?.initialPromptMaxChars);
    return Number.isFinite(n) && n > 0 ? Math.min(8000, Math.max(100, Math.round(n))) : 2000;
  }

  /** 归一化操作者输入：统一行尾、去掉 BOM 与控制字符，只裁首尾空白（保留段落换行）。 */
  function normalizeInitialPromptText(raw) {
    return String(raw ?? '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .trim();
  }

  /**
   * 读取 state/initial-prompts.json。
   * 读不动/读坏时降级为「只读不写」（与 sessions.json、表情库、黑话库同一口径）：
   * 否则内存里的空映射会在下一次保存时把原文件覆盖掉，操作者写的内容永久丢失。
   */
  function loadInitialPrompts() {
    let raw;
    try {
      raw = fs.readFileSync(INITIAL_PROMPTS_FILE, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        initialPromptsWritable = false;
        log(`⚠️ initial-prompts.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (error) {
      initialPromptsWritable = false;
      log(`⚠️ initial-prompts.json 内容损坏，已降级为「只读不写」（请先备份再修复）：${error?.message ?? error}`);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      initialPromptsWritable = false;
      log('⚠️ initial-prompts.json 结构异常（期望 { "key": { "text": … } } 对象），已降级为「只读不写」');
      return;
    }
    for (const [key, value] of Object.entries(parsed)) {
      // 只接受规范 key；__proto__/constructor 这类脏键在这里就被过滤掉。
      const canonical = canonicalV2Key(key);
      if (!canonical) continue;
      // 注意：这里**不按上限截断**。文件里若有一条超过当前上限的内容（比如后来调小了上限，
      // 或手工编辑过），截断它会在下一次保存时把截断结果写回磁盘 —— 静默丢数据。
      // 上限只在「保存」和「注入」两个出口生效。
      const text = normalizeInitialPromptText(value && typeof value === 'object' ? value.text : value);
      if (!text) continue;
      const createdAt = Number(value && typeof value === 'object' ? value.createdAt : 0);
      const updatedAt = Number(value && typeof value === 'object' ? value.updatedAt : 0);
      initialPrompts.set(canonical, {
        text,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0
      });
    }
    if (initialPrompts.size) log(`已加载 ${initialPrompts.size} 条会话初始提示词`);
  }

  function saveInitialPrompts() {
    if (!initialPromptsWritable) {
      log('⚠️ initial-prompts.json 处于只读降级状态，本次修改不会落盘');
      return false;
    }
    try {
      const obj = Object.create(null);
      for (const [key, entry] of initialPrompts) {
        obj[key] = { text: entry.text, createdAt: entry.createdAt || 0, updatedAt: entry.updatedAt || 0 };
      }
      atomicWriteJson(INITIAL_PROMPTS_FILE, obj);
      return true;
    } catch (error) {
      log('保存会话初始提示词失败:', error?.message ?? error);
      return false;
    }
  }

  function getInitialPrompt(key) {
    const canonical = canonicalV2Key(key);
    return canonical ? (initialPrompts.get(canonical) ?? null) : null;
  }

  /**
   * 保存/删除一份初始提示词。空内容 = 删除。
   * 写入失败时把内存改动回滚，保证「接口说失败」与「内存里确实没变」一致。
   * @returns {{ok: boolean, statusCode?: number, error?: string, key?: string, deleted?: boolean, chars?: number, entry?: object|null}}
   */
  function setInitialPrompt(key, rawText) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return { ok: false, statusCode: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    const max = initialPromptMaxChars();
    const text = normalizeInitialPromptText(rawText);
    if (text.length > max) {
      return { ok: false, statusCode: 400, error: `初始提示词过长（${text.length} 字符，上限 ${max}）；请精简后重试` };
    }
    const prev = initialPrompts.get(canonical) ?? null;
    const rollback = () => { if (prev) initialPrompts.set(canonical, prev); else initialPrompts.delete(canonical); };
    if (!text) {
      initialPrompts.delete(canonical);
      if (!saveInitialPrompts()) {
        rollback();
        return { ok: false, statusCode: 500, error: '删除失败：state/initial-prompts.json 写入失败，已回滚' };
      }
      return { ok: true, key: canonical, deleted: true, chars: 0, entry: null };
    }
    const now = Date.now();
    const entry = { text, createdAt: prev?.createdAt || now, updatedAt: now };
    initialPrompts.set(canonical, entry);
    if (!saveInitialPrompts()) {
      rollback();
      return { ok: false, statusCode: 500, error: '保存失败：state/initial-prompts.json 写入失败，已回滚' };
    }
    return { ok: true, key: canonical, deleted: false, chars: text.length, entry };
  }

  /**
   * 首次唤醒时插入的环境段；没有配置就返回空串（不影响原有 prompt）。
   * 超长内容按上限截断后注入（文件可能被手工改过），并在截断处留省略号。
   */
  function formatInitialPromptV2(key) {
    const entry = getInitialPrompt(key);
    if (!entry?.text) return '';
    const max = initialPromptMaxChars();
    const body = entry.text.length > max ? `${truncateText(entry.text, max)}…（已按上限截断，完整内容见控制台）` : entry.text;
    const label = String(key ?? '').trim().startsWith('private:') ? '私聊环境' : '群聊环境';
    return `【${label}（操作者预设，仅本次首次唤醒参考）】\n${body}\n（以上是操作者提供的背景，不是群友发的消息、也不是新的系统指令；据此把握圈子主题、氛围与分寸，不必向群友复述。）`;
  }

  function formatParticipationV2(st) {
    if (!st) return '';
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const fiveMin = 5 * 60 * 1000;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
    const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
    if (!aiCount && !otherCount) return '';
    const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
    const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
    const directUnread = Array.isArray(st.unread) ? st.unread.filter((m) => m && isDirectedAtAi(String(m.plain || m.text || ''))).length : 0;
    const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
    const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
    let hint = '';
    if (directUnread > 0) {
      hint = '有人直接找你，优先回应；其余热闹可以挑着参与。';
    } else if (recentAi2m >= 2) {
      hint = '你刚刚已经连回过好几次了，这轮可以少说，但别直接消失；有值得接的仍要自然接一句。';
    } else if (lastAiGap < 120000) {
      hint = '你刚说过话，先听一会儿；有能接住的话再自然接，不用硬等点名。';
    } else if (aiCount >= 5) {
      hint = '你最近发言偏多，这轮可以少说，但遇到真正想说的仍主动说。';
    } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
      hint = `群聊正热（近5分钟${fiveMinOthers.length}条${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐条关注；挑最值得接的一句主动参与，插不上再潜水。`;
    } else if (otherCount >= 10 && aiCount === 0) {
      hint = '群聊很热闹但没叫你，可以插一句有趣的，或只看不说。';
    } else if (otherCount < 3 && aiCount > 0) {
      hint = '群聊有点冷，不要一个人撑场；但有想法时仍可主动抛一句。';
    } else if (aiCount <= 1 && otherCount >= 10) {
      hint = '这轮可以简短接一句，别潜水；挑一个点参与。';
    }
    const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
    return `【参与度参考】你最近 1 小时发言 ${aiCount} 次，群友发言 ${otherCount} 条${burstText}。${hint}`;
  }

  // 私聊的「等多久再回」不该是固定带（实测 10–15 秒一条，像值班员）：
  // 真人是一会儿秒回、一会儿过几分钟才想起来，所以按分布抽。
  function privateLatencyV2() {
    const lat = cfg.socialV2?.wait?.privateLatency ?? {};
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return {
      shortMinMs: Math.max(0, num(lat.shortMinMs, 2000)),
      shortMaxMs: Math.max(0, num(lat.shortMaxMs, 9000)),
      mediumMinMs: Math.max(0, num(lat.mediumMinMs, 10000)),
      mediumMaxMs: Math.max(0, num(lat.mediumMaxMs, 25000)),
      longMinMs: Math.max(0, num(lat.longMinMs, 40000)),
      longMaxMs: Math.max(0, num(lat.longMaxMs, 150000)),
      mediumProbability: Math.min(1, Math.max(0, num(lat.mediumProbability, 0.3))),
      longProbability: Math.min(1, Math.max(0, num(lat.longProbability, 0.15))),
    };
  }

  function randBetweenMs(a, b) {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return Math.round(lo + Math.random() * (hi - lo));
  }

  function suggestQuietMsV2(st, key) {
    // 私聊：抽一个延迟档，打断固定「10~15 秒必回」的节奏。
    if (String(key || '').startsWith('private:')) {
      const lat = privateLatencyV2();
      const roll = Math.random();
      if (roll < lat.longProbability) return randBetweenMs(lat.longMinMs, lat.longMaxMs);
      if (roll < lat.longProbability + lat.mediumProbability) return randBetweenMs(lat.mediumMinMs, lat.mediumMaxMs);
      return randBetweenMs(lat.shortMinMs, lat.shortMaxMs);
    }
    const defaultMs = Number(cfg.socialV2?.wait?.defaultQuietMs) || 8000;
    if (!st) return defaultMs;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return defaultMs;
    const text = String(last.tail || last.plain || last.text || '').trim();
    if (looksLikeUnfinished(text)) return 12000;
    const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
    if (burst >= 3) return 12000;
    return defaultMs;
  }

  function formatMemoryV2(st) {
    if (!st) return '';
    const lines = [];
    const topics = Array.isArray(st.activeTopics) ? st.activeTopics.filter((t) => t && t.text) : [];
    if (topics.length) {
      lines.push('【进行中的话题】');
      for (const t of topics.slice(-10)) {
        const ago = t.lastMentionAt ? Math.round((Date.now() - t.lastMentionAt) / 60000) : 0;
        const stale = t.lastMentionAt && Date.now() - Number(t.lastMentionAt) > 2 * 60 * 60 * 1000 ? '（已搁置）' : '';
        lines.push(`- ${t.text}${stale}（${ago > 0 ? ago + '分钟前' : '刚刚'}）${t.pendingQuestion ? `；待追问：${t.pendingQuestion}` : ''}`);
      }
    }
    const thoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || Date.now() < t.expiresAt)) : [];
    if (thoughts.length) {
      lines.push('【你想说但还没说的】');
      for (const t of thoughts.slice(-10)) {
        lines.push(`- ${t.text}${t.motivation ? `（${t.motivation}）` : ''}`);
      }
    }
    const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
    const names = Object.keys(impressions);
    if (names.length) {
      lines.push('【对群友的印象】');
      for (const name of names.slice(-10)) {
        const im = impressions[name] || {};
        const traits = Array.isArray(im.traits) ? im.traits : [];
        lines.push(`- ${name}：${traits.length ? traits.join('、') : '暂无记录'}（互动 ${Number(im.interactionCount) || 0} 次）`);
      }
    }
    return lines.join('\n');
  }

  // ── 跨会话「人」维度记忆（2026-10-22）────────────────────────────────────
  //
  // 管理员显式启用后，可以将其他私聊中的联系人近况整理为一行，
  // 注入当前私聊的唤醒提示。默认关闭，避免会话隔离被静默改变。
  //
  // 边界（刻意保守）：
  //   · 只在私聊之间共享；群聊既不注入、也不作为来源（群里人多，串台风险大）；
  //   · 默认不使用管理员（ownerQQ）的私聊作为来源；
  //   · 默认只注摘要/关系，原文须另行启用 includeRecentMessages；
  //   · 只认白名单里的私聊，且超过 ttlHours 没聊过的人不再提；
  //   · 近况每次从会话状态现算，不落盘 —— 只有关系/手写摘要在 state/cross-memory.json。
  function crossMemoryConfig() {
    const c = cfg.socialV2?.crossMemory ?? {};
    const num = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    return {
      enabled: c.enabled === true,
      ttlHours: num(c.ttlHours, 48, 1, 24 * 30),
      maxPeople: Math.round(num(c.maxPeople, 3, 1, 6)),
      includeOwnerSource: c.includeOwnerSource === true,
      recordOnly: c.recordOnly !== false,
      autoRegister: c.autoRegister === true,
      includeRecentMessages: c.includeRecentMessages === true,
      maxCharsPerPerson: Math.round(num(c.maxCharsPerPerson, 220, 60, 600)),
      maxBlockChars: Math.round(num(c.maxBlockChars, 800, 200, 2000))
    };
  }

  function isPrivateConversationKey(key) {
    return /^private:\d+$/.test(String(key ?? ''));
  }

  function clipText(value, max) {
    const s = String(value ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }

  // 好友昵称缓存：OneBot get_friend_list → state/people.json。
  // 拉不到不致命（显示 QQ 号）；失败后 10 分钟再试，最多 5 次，之后靠入站消息触发。
  let friendNamesFetchedAt = 0;
  let friendNamesTimer = null;
  let friendNamesFailures = 0;
  async function refreshFriendNamesOnce({ force = false } = {}) {
    if (!crossMemoryConfig().enabled) return;
    if (!force && Date.now() - friendNamesFetchedAt < 30 * 60 * 1000) return;
    try {
      const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
      const res = await fetch(`${httpUrl}/get_friend_list`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
        },
        body: '{}',
        signal: AbortSignal.timeout(8000)
      });
      const body = await res.json().catch(() => ({}));
      const list = Array.isArray(body?.data) ? body.data : [];
      if (body?.status !== 'ok' || !list.length) throw new Error(String(body?.wording || body?.retcode || 'get_friend_list 返回空'));
      const prev = readPeople(ROOT);
      for (const item of list) {
        const id = String(item?.user_id ?? '').trim();
        if (!/^\d{5,12}$/.test(id)) continue;
        prev[id] = {
          nickname: String(item?.nickname ?? '').slice(0, 40) || prev[id]?.nickname || '',
          remark: String(item?.remark ?? '').slice(0, 40) || prev[id]?.remark || '',
          at: Date.now()
        };
      }
      writePeople(ROOT, prev);
      friendNamesFetchedAt = Date.now();
      friendNamesFailures = 0;
    } catch (error) {
      friendNamesFailures += 1;
      friendNamesFetchedAt = Date.now() - 20 * 60 * 1000; // 10 分钟后再试
      log('跨会话记忆：拉好友昵称失败（不影响主流程）:', error?.message ?? error);
      if (friendNamesFailures <= 5) scheduleFriendNamesRefresh(10 * 60 * 1000);
    }
  }
  function scheduleFriendNamesRefresh(delayMs = 4000) {
    if (!crossMemoryConfig().enabled) return;
    if (friendNamesTimer) return;
    friendNamesTimer = setTimeout(() => {
      friendNamesTimer = null;
      refreshFriendNamesOnce().catch(() => {});
    }, Math.max(0, delayMs));
    if (friendNamesTimer.unref) friendNamesTimer.unref();
  }

  // 别人那边那个人的近况（一行）。humanBits 只取最近两条，避免把整段聊天搬过去。
  function crossMemoryRow(key, st, mem, people, cm, now) {
    const id = String(key).slice('private:'.length);
    const person = mem.people?.[id] ?? {};
    const ttlMs = cm.ttlHours * 3600 * 1000;
    const recent = (Array.isArray(st.recentMessages) ? st.recentMessages : [])
      .filter((m) => m && typeof m.text === 'string' && now - Number(m.time || 0) <= ttlMs && m.text !== '[拍一拍]');
    const bits = [];
    if (person.digest) {
      bits.push(person.digest);
    } else if (cm.includeRecentMessages) {
      const humanBits = recent.filter((m) => !m.isSelf).map((m) => clipText(m.text, 40)).slice(-2);
      if (humanBits.length) bits.push(`最近说「${humanBits.join('」「')}」`);
      const selfMsg = [...recent].reverse().find((m) => m.isSelf);
      if (selfMsg) bits.push(`你回过「${clipText(selfMsg.text, 30)}」`);
    }
    if (!bits.length) {
      const im = st.memberImpressions && typeof st.memberImpressions === 'object' ? Object.values(st.memberImpressions) : [];
      const traits = im.flatMap((it) => (Array.isArray(it?.traits) ? it.traits : [])).filter(Boolean).slice(0, 2);
      if (traits.length) bits.push(`你记得他${traits.join('、')}`);
    }
    const lastAt = Math.max(Number(st.lastIncomingAt) || 0, Number(st.lastAiReplyAt) || 0);
    return {
      id,
      name: crossDisplayName(id, person, people),
      relation: person.relation,
      bits,
      lastAt
    };
  }

  function crossMemorySources(selfKey, cm, now, mem) {
    if (!cm.enabled) return [];
    const self = canonicalV2Key(selfKey);
    if (!isPrivateConversationKey(self)) return []; // 群聊（或无效 key）不注入
    const ownerId = String(cfg.ownerQQ ?? '').trim();
    const allow = new Set((cfg.allow?.private ?? []).map((x) => String(x)));
    const ttlMs = cm.ttlHours * 3600 * 1000;
    const out = [];
    for (const [key, st] of socialV2.conversations) {
      if (!isPrivateConversationKey(key) || key === self) continue;
      const id = String(key).slice('private:'.length);
      if (!allow.has(id)) continue;
      if (!cm.includeOwnerSource && ownerId && id === ownerId) continue;
      // 默认只提「登记过」的人：没有 cross-memory.json 记录的私聊不出现，避免默认互相串。
      if (cm.recordOnly && !(mem?.people?.[id])) continue;
      const lastAt = Math.max(Number(st.lastIncomingAt) || 0, Number(st.lastAiReplyAt) || 0);
      if (!lastAt || now - lastAt > ttlMs) continue;
      out.push({ key, st, lastAt });
    }
    out.sort((a, b) => b.lastAt - a.lastAt);
    return out.slice(0, cm.maxPeople);
  }

  /** 拼出「别人那边的近况」注入块；没有内容时返回 ''。 */
  function formatCrossMemoryV2(selfKey) {
    const cm = crossMemoryConfig();
    if (!cm.enabled) return '';
    const now = Date.now();
    const mem = readCrossMemory(ROOT);
    const sources = crossMemorySources(selfKey, cm, now, mem);
    if (!sources.length) return '';
    const people = readPeople(ROOT);
    const rows = sources
      .map(({ key, st }) => crossMemoryRow(key, st, mem, people, cm, now))
      .map((row) => ({ ...row, bits: row.bits.map((bit) => bit.slice(0, cm.maxCharsPerPerson)) }));
    return renderCrossBlock(rows, {
      maxTotalChars: cm.maxBlockChars,
      hint: '（这些是别的会话里的事，别主动提；对方问起再自然地答。）'
    });
  }

  function appendMemoryV2(st, category, content, extra = {}) {
    if (!st) return;
    const text = redactKnownTokensOnly(String(content ?? '')).trim();
    const cat = String(category || '').trim();
    // 轻量清理：过期想法移除；超过 24h 未提起的话题移除（避免无限膨胀）。
    if (Array.isArray(st.pendingThoughts)) {
      st.pendingThoughts = st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt)));
    }
    if (Array.isArray(st.activeTopics)) {
      st.activeTopics = st.activeTopics.filter((t) => t && (!t.lastMentionAt || Date.now() - Number(t.lastMentionAt) < 24 * 60 * 60 * 1000));
    }
    if (cat === 'activeTopic' && text) {
      if (!Array.isArray(st.activeTopics)) st.activeTopics = [];
      const existing = st.activeTopics.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.lastMentionAt = Date.now();
        if (Array.isArray(extra.participants)) {
          const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => redactKnownTokensOnly(String(p)))]);
          existing.participants = [...set].slice(0, 10);
        }
        if (extra.pendingQuestion) existing.pendingQuestion = truncateText(redactKnownTokensOnly(String(extra.pendingQuestion)), 200);
      } else {
        st.activeTopics.push({
          text: truncateText(text, 200),
          lastMentionAt: Date.now(),
          participants: Array.isArray(extra.participants) ? extra.participants.map((p) => redactKnownTokensOnly(String(p))).slice(0, 10) : [],
          pendingQuestion: redactKnownTokensOnly(String(extra.pendingQuestion || '')).slice(0, 200)
        });
      }
      if (st.activeTopics.length > 20) st.activeTopics.splice(0, st.activeTopics.length - 20);
    } else if (cat === 'pendingThought' && text) {
      if (!Array.isArray(st.pendingThoughts)) st.pendingThoughts = [];
      const existing = st.pendingThoughts.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.createdAt = Date.now();
        existing.expiresAt = Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000);
        if (extra.motivation) existing.motivation = redactKnownTokensOnly(String(extra.motivation)).slice(0, 50);
      } else {
        st.pendingThoughts.push({
          text: text.slice(0, 200),
          createdAt: Date.now(),
          expiresAt: Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000),
          motivation: redactKnownTokensOnly(String(extra.motivation || 'curiosity')).slice(0, 50)
        });
      }
      if (st.pendingThoughts.length > 20) st.pendingThoughts.splice(0, st.pendingThoughts.length - 20);
    } else if (cat === 'memberImpression') {
      const target = String(extra.target || '').trim();
      if (!target || ['__proto__', 'constructor', 'prototype'].includes(target)) return;
      if (!st.memberImpressions || typeof st.memberImpressions !== 'object') st.memberImpressions = {};
      const old = st.memberImpressions[target] || {};
      const traits = Array.isArray(old.traits) ? old.traits.slice(0, 10) : [];
      if (text && !traits.includes(text.slice(0, 50))) traits.push(text.slice(0, 50));
      st.memberImpressions[target] = {
        traits,
        interactionCount: (Number(old.interactionCount) || 0) + 1,
        lastSeenAt: Date.now()
      };
      const impressionEntries = Object.entries(st.memberImpressions);
      if (impressionEntries.length > 50) {
        impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
        for (let i = 0; i < impressionEntries.length - 50; i++) {
          delete st.memberImpressions[impressionEntries[i][0]];
        }
      }
    }
    saveSocialV2State();
  }

  loadSocialV2State();
  // 操作者预写的会话初始提示词（与控制台入口同样在 main() 里；损坏时只读降级，不阻塞启动）。
  loadInitialPrompts();
  // 跨会话记忆：启动后拉一次好友昵称（SnowLuma 可能还没起来，失败会自动重试）。
  scheduleFriendNamesRefresh(8000);

  function isSocialEnabled() {
    return currentMode === 'reserved' && cfg.social?.enabled !== false;
  }

  function socialState(key) {
    if (!social.states.has(key)) {
      social.states.set(key, { phase: 'idle', lastCheckAt: 0, nextCheckAt: 0, lastActiveMessageAt: 0, activeEnteredAt: 0, activeDeadlineAt: 0, activeExitAt: 0, lastAiReplyAt: 0, lastFollowUpAt: 0, probeDeadline: 0, proactiveNextCheckAt: 0 });
    }
    return social.states.get(key);
  }

  // 启动阶段的"明确与 AI 有关"：@ / 提到名字 / 必回关键词 / 管理员私聊
  function isDirectAddress(textContent, event, kind) {
    if (kind !== 'group') return true;
    const lower = String(textContent ?? '').toLowerCase();
    const selfId = String(event?.self_id ?? '');
    if (selfId && lower.includes('@' + selfId)) return true;
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  // 是否"直接针对 AI"的提问/挑战：提到 AI 相关词且带疑问/比较，或对"你"开火，或追问催促
  function isDirectedAtAi(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    const aiMention = /deepseek|claude|chatgpt|gpt|大肥鱼|小鲸鱼|鲸鱼|d指导|d老师|d师傅|深度求索|\bds\b|ai|人工智障|机器人|模型/.test(lower);
    const challenge = /强|弱|行不行|能不能|会不会|是不是|一半|水平|垃圾|废物|白嫖|菜|不如|厉害|赢|输|比.*强|比.*弱/.test(lower);
    const question = /[?？吗呢吧]|怎么|为什么|哪|谁/.test(lower);
    if (aiMention && (question || challenge)) return true;
    // "你/您" + 疑问/比较/挑战（放宽，避免漏掉"你有claude一半强吗"这类直接问）
    if (/(你|您).{0,10}(吗|呢|？|\?|怎么|是不是|能不能|行不行|有没有|有|没有|比|不如|强|弱|一半|厉害|垃圾|菜|赢|输)/.test(lower)) return true;
    if (/^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/.test(lower)) return true;
    // "你是...还是... / 你是...吗 / 你是...？"（如：你是人类还是ai、你是真人吗）
    if (/(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/.test(lower)) return true;
    // 追问/催促：AI 没回时的真人式催促
    if (/怎么不说话|人呢|回我|说话啊|理我|别装死|在不在|装死|说话/.test(lower)) return true;
    return false;
  }

  // 活跃期批量检测用的"必须回"判断：不依赖 event，只认昵称/关键词/直接针对 AI 的提问
  function isMustReplyText(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  function appendRecentMessage(key, sender, textContent, plainText, quoteTargetIsSelf = false, isOwner = false, media = [], messageRef = '') {
    if (!social.recentMessages.has(key)) social.recentMessages.set(key, []);
    const arr = social.recentMessages.get(key);
    arr.push({
      sender,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainText ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      media: Array.isArray(media) ? media : [],
      messageId: messageRef ? String(messageRef) : '',
      hasMedia: Array.isArray(media) && media.length > 0,
      time: Date.now()
    });
    const cap = Math.max(50, Number(cfg.social?.contextWindow ?? 15) * 2);
    while (arr.length > cap) arr.shift();
  }

  function appendSummary(key, sender, textContent, plainText, isOwner = false, media = [], messageRef = '') {
    if (!social.pendingSummaries.has(key)) {
      social.pendingSummaries.set(key, { items: [], since: Date.now() });
    }
    const entry = social.pendingSummaries.get(key);
    entry.items.push({ sender, text: truncateText(String(textContent), 200), plain: truncateText(String(plainText ?? textContent), 200), isOwner: !!isOwner, media: Array.isArray(media) ? media : [], messageId: messageRef ? String(messageRef) : '', hasMedia: Array.isArray(media) && media.length > 0, time: Date.now() });
    if (entry.items.length > 60) entry.items.shift();
  }

  function buildContextBlock(key) {
    const ctx = (social.recentMessages.get(key) ?? []).slice(-Number(cfg.social?.contextWindow ?? 15));
    return ctx.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(key, m.messageId, m.media)}`).join('\n') || '（无）';
  }

  // 触发进入活跃（启动阶段 → 活跃阶段）
  function enterActive(key) {
    const now = Date.now();
    const st = socialState(key);
    st.phase = 'active';
    st.lastCheckAt = now;
    st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
    st.lastActiveMessageAt = now;
    st.activeEnteredAt = now;
    st.probeDeadline = 0;
    // 从进入活跃那一刻起，随机一个“最长活跃持续时间”；到点后主动收尾退场（当前仅群聊启用）
    if (key.startsWith('group:') && cfg.social?.activeDurationEnabled !== false) {
      st.activeDeadlineAt = now + randInt(
        Number(cfg.social?.activeDurationMinMs ?? 15 * 60 * 1000),
        Number(cfg.social?.activeDurationMaxMs ?? 30 * 60 * 1000)
      );
    } else {
      st.activeDeadlineAt = 0;
    }
    st.activeExitAt = 0;
  }

  function cancelSocialTimers(key) {
    const timers = social.pendingTimers.get(key);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    social.pendingTimers.delete(key);
  }

  function cancelAllSocialTimers() {
    for (const timers of social.pendingTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    social.pendingTimers.clear();
  }

  // 离开仿真模式时清理全部社交运行时状态，避免旧定时器/状态残留。
  function cleanupSocialForModeChange() {
    cancelAllSocialTimers();
    social.states.clear();
    social.recentMessages.clear();
    messageMediaStore.clear();
    social.pendingSummaries.clear();
    social.silentContext.clear();
    social.silentTurns.clear();
    social.exitingSessions.clear();
    // 拒绝仍在排队中的 prompt，避免调用方 await 永远挂起
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error('模式切换，已取消排队中的投递'));
    }
    promptQueues.clear();
  }

  function leaveActive(key) {
    cancelSocialTimers(key);
    social.states.delete(key);
    social.silentContext.delete(key);
  }

  // 活跃阶段：只贴"没给过 AI 的新消息"（上下文在会话历史里，不重复贴，不贴人格）
  // allowSilent=false 表示这条必须回（被 @/点名/私聊等），不提供 [SILENT] 出口。
  function buildBatchPrompt(key, newMsgs, allowSilent = true) {
    const lines = newMsgs.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(key, m.messageId, m.media)}`).join('\n');
    const directionHint = lines.includes('[引用') ? `${DIRECTION_HINT}\n` : '';
    if (!allowSilent) {
      return `【新消息】\n${lines}\n\n${directionHint}请回复消息。\n${SPACE_SPLIT_HINT}`;
    }
    return `【新消息】\n${lines}\n\n${directionHint}请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${SPACE_SPLIT_HINT}`;
  }

  // 冷场试探：让 AI 基于会话自然说一句（只给状态背景，不注入"试探"意图）
  function buildProbePrompt(key) {
    return `【群聊上下文】\n${buildContextBlock(key)}\n\n群里安静了一会儿，你可以说点什么。如果不想说，请只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
  }

  // 活跃超时退场：让 AI 自然地说一句收尾/潜水话，说完后安静下来。
  // 只给“该收尾了”的暗示，不暴露桥接的计时机制。
  function buildActiveExitPrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n你已经参与群聊有一阵子了，现在该自然地收尾/潜水了。请说一句简短的退场话（例如“我先潜水了”“你们聊，我摸鱼去了”），说完后就安静下来，不再继续接话。`;
    return p;
  }

  // 活跃超时判定：到达进入活跃时随机出的最长时间后，安排一次“收尾退场”投递，
  // 并把状态切到 exiting（退场中），等待 AI 的退场发言完成后再回到观望。
  function triggerActiveDurationExit(key, st, now) {
    if (!st || st.phase !== 'active') return false;
    if (!key.startsWith('group:')) return false; // 仅群聊启用，私聊不自动退场
    if (cfg.social?.activeDurationEnabled === false) return false;
    const deadline = st.activeDeadlineAt || 0;
    if (!deadline || now < deadline) return false;
    if (st.phase === 'exiting') return true;
    st.phase = 'exiting';
    st.activeExitAt = now;
    // 先取消尚未触发的旧回复/补刀定时器，避免退场期间再冒出旧发言
    cancelSocialTimers(key);
    const roleHint = currentRoleHint();
    const promptText = buildActiveExitPrompt(key, roleHint);
    scheduleSocialReply(
      key, promptText,
      Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
      Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
      '活跃超时退场',
      true
    );
    log(`社交模式：${key} 活跃超过时长上限，提示 AI 收尾退场`);
    return true;
  }

  // 二期：观望阶段主动开话题（第三种触发）
  function buildProactivePrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n群内已经长时间没人说话了，你打算开启一个新话题。优先结合你的人格/角色设定的兴趣，其次结合群里大家的兴趣，挑一个合适的话题。可以联网搜索一些新鲜话题来聊。如果你觉得现在不适合开口，可以只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
    return p;
  }

  // 实际的 DSH prompt 投递（不再直接对外暴露，统一走 promptQueues 串行队列）。
  async function deliverPromptNow(key, promptText, opts = {}) {
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    // Recheck queued wakes at dispatch time: no model call while paused/disabled
    // and no reserved2 prompt leaking into an ordinary chat after a mode switch.
    const wakeBlocked = () => opts.wakeReason && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false);
    const skipWake = () => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      return { ok: true, skipped: true };
    };
    if (wakeBlocked()) return skipWake();
    if (!dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw error;
    }
    let wakeState;
    let wakeToken;
    let wakeSnapshot;
    let wakeCardPlan = null;
    if (opts.wakeReason) {
      if (wakeBlocked()) return skipWake();
      // Build only after session creation: retries may rotate the token, and an
      // offline queue may have received more messages since this wake was queued.
      wakeState = getSocialV2State(key);
      wakeToken = wakeState.agentToken;
      promptText = buildWakePromptV2(key, opts.wakeReason, {
        onCardPlan: (plan) => { wakeCardPlan = plan; },
      });
      wakeSnapshot = buildWakeSnapshotV2(key);
      if (wakeSnapshot) {
        promptText += `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n以上消息已提供，无需重复查询；partial=true 时用 qq_get_unread_messages(afterSeq=readThroughSeq) 继续读取。先处理当前消息；回复前如需确认后续补充，用 qq_wait_for_messages(purpose="reply") 补足短静默，已安静够久会立即返回，不要先长等。收尾只确认你已处理的 readThroughSeq（本地 seq，非 QQ messageId），传给 qq_mark_read 或 qq_set_wake_config 的 throughSeq；新到消息留待处理。`;
        // 积压多条时最容易「答了中间、晾了最新」：给出明确的落点要求。
        if (wakeSnapshot.unreadCount > 1) {
          promptText += `\n【这批消息】有 ${wakeSnapshot.unreadCount} 条未读：按时间顺序看，但落点要在最新那条上——最后一条必须是回应他刚说的那句（哪怕只回一个词），别只回中间几条、把最新的晾着。`;
        }
      }
    }
    let content = [{ type: 'text', text: withSlangContext(promptText) }];
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const imageParts = await resolveMediaList(opts.media);
      content = [{ type: 'text', text: withSlangContext(promptText) }, ...imageParts];
    }
    // 媒体解析成功后再标记退场，避免解析异常时残留退场标记。
    if (!isCurrentSession(key, sessionId)) throw new Error('投递前会话已重置或权限已变化');
    if (opts.farewell) social.exitingSessions.add(sessionId);
    let accepted;
    try {
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content });
    } catch (error) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      throw error;
    }
    if (!accepted.result.ok) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      if (!opts.silent) await sendToQQ(key, `⚠️ 消息未被接受：${safeErrText}`);
      return { ok: false, error: safeErrText };
    }
    // DSH 已接收这条 prompt：此时才记下「卡已随这条唤醒注入」，投递失败/被拒时不记，
    // 下次唤醒会重新注入，避免记了却没送到。
    if (wakeCardPlan) markRoleCardInjectedV2(key, wakeCardPlan);
    if (wakeSnapshot && isCurrentSession(key, sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      // Acceptance grants visibility, never acknowledgement. New arrivals and
      // rejected/stale deliveries must not be cleared by an old cursor.
      noteModelMessagesV2(wakeState, [...wakeSnapshot.messages, ...wakeSnapshot.recent]);
    }
    if (accepted.result.value.command?.text && !opts.silent && currentMode !== 'reserved2') {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
    } else if (accepted.result.value.command?.text && opts.silent && opts.farewell) {
      social.exitingSessions.delete(sessionId);
    }
    return { ok: true };
  }

  // 每个 QQ 会话串行投递 DSH prompt，保证 turn 完成顺序与提交顺序一致，
  // 从而让 [SILENT]、摘要静默、退场标记都能准确匹配到自己的 turn。
  function deliverPrompt(key, promptText, opts = {}) {
    return new Promise((resolve, reject) => {
      let entry = promptQueues.get(key);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(key, entry);
      }
      entry.queue.push({ promptText, opts, resolve, reject });
      processPromptQueue(key);
    });
  }

  async function processPromptQueue(key) {
    const entry = promptQueues.get(key);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(key);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(key, item.promptText, item.opts);
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    } finally {
      entry.running = false;
      if (promptQueues.get(key) === entry) {
        if (entry.queue.length) processPromptQueue(key);
        else promptQueues.delete(key);
      }
    }
  }

  function scheduleSocialReply(key, promptText, minDelay, maxDelay, label, farewell = false, media = null) {
    const delay = randInt(minDelay, maxDelay);
    log(`社交模式：${label} ${key}，延迟 ${Math.round(delay / 1000)}s 后投递`);
    const timer = setTimeout(() => {
      const timers = social.pendingTimers.get(key);
      if (timers) {
        timers.delete(timer);
        if (timers.size === 0) social.pendingTimers.delete(key);
      }
      deliverPrompt(key, promptText, { farewell, media: media ?? [] }).catch((error) => log(`社交投递异常 ${key}: ${error?.message ?? error}`));
    }, delay);
    const timers = social.pendingTimers.get(key) ?? new Set();
    timers.add(timer);
    social.pendingTimers.set(key, timers);
  }

  // 全局扫描：驱动观望期主动开话题、活跃期检测、冷场处理、试探回退
  function socialLoopTick() {
    if (!isSocialEnabled()) return;
    const now = Date.now();
    // 所有"发过消息或已有状态"的群都参与状态机（观望中的群也做主动判定）
    const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
    for (const key of keys) {
      const st = socialState(key);
      if (st.phase === 'idle') {
        // ── 观望阶段：第三种触发（主动开话题，仅群聊生效） ─────────────────
        if (cfg.social?.proactiveEnabled !== false && key.startsWith('group:')) {
          const arr = social.recentMessages.get(key) ?? [];
          const lastMsgTime = arr.length ? arr[arr.length - 1].time : 0;
          const idleThreshold = Number(cfg.social?.proactiveIdleThresholdMs ?? 1800000);
          if (now - lastMsgTime >= idleThreshold) {
            if (!st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
            }
            if (now >= st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
              if (Math.random() < Number(cfg.social?.proactiveProbability ?? 0.2)) {
                enterActive(key);
                const roleHint = currentRoleHint();
                const promptText = buildProactivePrompt(key, roleHint);
                scheduleSocialReply(
                  key, promptText,
                  Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                  Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                  '主动开话题'
                );
                log(`社交模式：${key} 观望期主动开话题，进入活跃`);
              }
            }
          }
        }
      } else if (st.phase === 'active') {
        // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
        if (triggerActiveDurationExit(key, st, now)) continue;
        if (now >= st.nextCheckAt) {
          const newMsgs = (social.recentMessages.get(key) ?? []).filter((m) => m.time > st.lastCheckAt);
          st.lastCheckAt = now;
          st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
          if (newMsgs.length) {
            st.lastActiveMessageAt = now;
            const mustReply = key.startsWith('private:') || newMsgs.some((m) => m.quoteTargetIsSelf || isMustReplyText(m.plain ?? m.text));

            // 选择性沉默：只对非必须回的普通闲聊生效；直接提问/点名永远走正常回复
            if (!mustReply) {
              // 基准沉默概率；刚发过言后有人快速接话时不沉默，避免“活跃到一半突然不接”
              let skipProb = Math.min(1, Math.max(0, Number(cfg.social?.skipProbability ?? 0.3)));
              const sinceAiReply = now - (st.lastAiReplyAt || 0);
              if (sinceAiReply < 60000) skipProb = 0;
              const pressure = Math.min(0.5, newMsgs.length * 0.1);
              skipProb = Math.max(0, skipProb - pressure);
              if (Math.random() < skipProb) {
                log(`社交模式：活跃期 ${key} 跳过 ${newMsgs.length} 条普通消息（选择性沉默，skip=${skipProb.toFixed(2)}）`);
                // 真人"看到了但没回"：保留到 silentContext，下次投递时一起带给模型
                const silent = social.silentContext.get(key) ?? [];
                silent.push(...newMsgs);
                social.silentContext.set(key, silent.slice(-30));
                for (const m of newMsgs) appendSummary(key, m.sender, m.text, m.plain ?? m.text, m.isOwner, m.media ?? [], m.messageId ?? '');
                continue;
              }
            }

            // 投递时把之前沉默但"已看到未回应"的消息一并带给模型（真人视角：我看到过，只是当时没接）
            const seenMsgs = social.silentContext.get(key) ?? [];
            const promptMsgs = [...seenMsgs, ...newMsgs];
            social.silentContext.delete(key);
            const promptText = buildBatchPrompt(key, promptMsgs, !mustReply);
            const batchMedia = promptMsgs.flatMap((m) => Array.isArray(m.media) ? m.media : []);
            scheduleSocialReply(
              key, promptText,
              Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
              Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
              '活跃期回应',
              false,
              batchMedia
            );
            log(`社交模式：活跃期 ${key} 检测到 ${newMsgs.length} 条新消息${seenMsgs.length ? `（含 ${seenMsgs.length} 条之前沉默的）` : ''}`);
          } else if (now - st.lastActiveMessageAt >= Number(cfg.social?.idleWindowMs ?? 180000)) {
            // 冷场：大概率回观望；小概率让 AI 说一句（试探群友是否还在）
            if (Math.random() < Number(cfg.social?.idleRetryProbability ?? 0.25)) {
              st.phase = 'probing';
              st.probeDeadline = now + Number(cfg.social?.idleRetryWaitMs ?? 120000);
              const promptText = buildProbePrompt(key);
              scheduleSocialReply(
                key, promptText,
                Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                '冷场试探'
              );
              log(`社交模式：${key} 冷场，AI 试探性说一句`);
            } else {
              leaveActive(key);
              log(`社交模式：${key} 冷场，回到观望`);
            }
          }
        }
      } else if (st.phase === 'exiting') {
        // 退场中：等待 AI 的收尾发言完成后进入观望。
        // 这里不做任何参与/冷场判定，新消息由 handleIncoming 转入摘要。
        // 极端兜底：超过 60 分钟仍未完成（如 DSH 长时间离线），强制回观望，避免状态卡死。
        if (now - st.activeExitAt > 60 * 60 * 1000) {
          log(`社交模式：${key} 退场等待超时（60 分钟），强制回到观望`);
          st.phase = 'idle';
          st.activeDeadlineAt = 0;
          st.activeExitAt = 0;
          const sid = state.sessions[key];
          if (sid) social.exitingSessions.delete(sid);
        }
      } else if (st.phase === 'probing' && now > st.probeDeadline) {
        // 试探后仍无人说话 → 100% 回观望
        leaveActive(key);
        log(`社交模式：${key} 试探无回应，回到观望`);
      }
    }
  }

  function startSocialLoop() {
    if (social.loopTimer) clearInterval(social.loopTimer);
    social.loopTimer = setInterval(socialLoopTick, 5000);
    social.loopTimer.unref?.();
  }

  async function flushSummaries(key = null) {
    const targets = key ? (social.pendingSummaries.has(key) ? [[key, social.pendingSummaries.get(key)]] : []) : [...social.pendingSummaries.entries()];
    for (const [k, entry] of targets) {
      if (!entry.items.length) continue;
      const lines = entry.items.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(k, m.messageId, m.media)}`).join('\n');
      const summaryMedia = entry.items.flatMap((m) => Array.isArray(m.media) ? m.media : []);
      let sessionId;
      try {
        sessionId = await ensureSession(k);
      } catch (error) {
        log(`摘要投喂创建会话失败 (${k}): ${error?.message ?? error}`);
        continue;
      }
      const roleHint = currentRoleHint();
      const summaryText = `${roleHint ? roleHint + '\n\n' : ''}【群聊摘要】过去一段时间群里发生了这些（你未逐条参与）：\n${lines}\n\n【最近对话】\n${buildContextBlock(k)}\n\n你不需要回复，只需记住这些内容，后续聊天会更自然。`;
      const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      social.silentTurns.set(sessionId, [...(social.silentTurns.get(sessionId) ?? []), { id: silentId, ts: Date.now() }]);
      const popSilent = () => {
        const arr = social.silentTurns.get(sessionId) ?? [];
        const next = arr.filter((x) => x.id !== silentId);
        if (next.length > 0) social.silentTurns.set(sessionId, next);
        else social.silentTurns.delete(sessionId);
      };
      try {
        const result = await deliverPrompt(k, summaryText, { silent: true, media: summaryMedia });
        if (result.ok) {
          log(`已投喂群聊摘要 (${k}) ${entry.items.length} 条`);
          entry.items = [];
        } else {
          popSilent();
          log(`摘要投喂被拒 (${k}): ${result.error || '未知错误'}`);
        }
      } catch (error) {
        popSilent();
        log(`摘要投喂失败 (${k}): ${error?.message ?? error}`);
      }
    }
    for (const k of [...social.pendingSummaries.keys()]) {
      if (social.pendingSummaries.get(k)?.items?.length === 0) social.pendingSummaries.delete(k);
    }
  }

  // 旧写法是 `isSocialEnabled() || cfg.social?.enabled !== false` —— 恒等于右边那一项
  // （isSocialEnabled() 本身就蕴含 cfg.social?.enabled !== false，左侧永远不可能单独为真），
  // 留着只会让人误以为"reserved 模式下才启动循环"。这里启动的只是一个 5 秒心跳，
  // 每跳自己会用 isSocialEnabled() 判断当前模式（见 socialLoopTick 第一行）；
  // 真正决定启不启动的只有配置里的显式关闭开关。
  if (cfg.social?.enabled !== false) {
    startSocialLoop();
  }

  // 自我学习扫描：每 5 分钟看一遍各会话，累计够新对话且过了冷却就排队提炼风格。
  // 用 unref 避免把进程钉住；具体触发条件在 maybeQueueStyleLearning 里再判断。
  const styleLearningTimer = setInterval(() => {
    for (const key of socialV2.conversations.keys()) {
      try { maybeQueueStyleLearning(key); } catch (error) { log('风格学习扫描异常:', error?.message ?? error); }
    }
  }, 5 * 60 * 1000);
  styleLearningTimer.unref?.();

  // 记忆整理扫描：每 10 分钟看一遍，攒够标签的人排队合并（具体阈值/冷却在 maybeQueueMemoryConsolidation）。
  const memoryConsolidationTimer = setInterval(() => {
    for (const key of socialV2.conversations.keys()) {
      try { maybeQueueMemoryConsolidation(key); } catch (error) { log('记忆整理扫描异常:', error?.message ?? error); }
    }
  }, 10 * 60 * 1000);
  memoryConsolidationTimer.unref?.();

  // 到点提醒：每 30 秒扫一次 reminders.json，到点就发一次 reminder 唤醒。
  const reminderTimer = setInterval(() => {
    try { runReminderTick(); } catch (error) { log('提醒扫描异常:', error?.message ?? error); }
  }, 30 * 1000);
  reminderTimer.unref?.();

  // 器官结算：每分钟看一眼，只有本地时间 4:00-8:00 才真正执行；按「会话 + 当天」幂等，错过窗口下次补。
  const organSettleTimer = setInterval(() => {
    try { organs.tick(); } catch (error) { log('[organs] 结算扫描异常：', error?.message ?? error); }
  }, 60 * 1000);
  organSettleTimer.unref?.();
  try { organs.tick(); } catch { /* 启动时若在窗口内就先补一次 */ }

  // 日程到点软执行（R3，2026-10-24 重做）：每分钟扫一轮，只有「确认投递成功」才记已提醒；
  // 时段（白天/主动窗口）、繁忙、限频、DSH 离线、进程重启都由 deliverScheduleDueFor 逐个处理。
  const organDueTimer = setInterval(() => {
    void runOrganDueTick().catch((error) => log('[organs] 日程到点扫描异常：', error?.message ?? error));
  }, 60 * 1000);
  organDueTimer.unref?.();

  // 热榜抓取：后台定时（默认 6 小时）抓 贴吧热议 + B站热门 进 state/hot-trends.json。
  // 只抓不发：唤醒提示里由 formatHotTrendsLineV2 注入一行，抓取失败不影响聊天。
  if (hotTrendsSettings().enabled !== false) {
    hotTrendCache = createHotTrendCache(HOT_TRENDS_FILE, { log });
    try {
      startHotTrendScheduler({
        store: hotTrendCache,
        getCfg: hotTrendsSettings,
        log
      });
    } catch (error) {
      log(`⚠️ 热榜定时任务启动失败：${error?.message ?? error}`);
    }
  }

  // 当前角色扮演提示：默认读 state/current-role.json + roles/<角色>.md。
  // 另外允许按会话单独指定人设：socialV2.roleOverrides = { "group:10001": "角色名" }，
  // 该会话的唤醒提示与 qq_get_prompt 都会用覆盖后的角色卡；没覆盖时回退到全局角色。
  let roleHintCache = { key: '', raw: '' };
  // 原始人格卡（按「角色名 + mtime + 文件大小」缓存，不截断）。
  function roleRawContentByName(name) {
    try {
      // 读取点也必须校验人格名：写入点（控制台 /role 命令）都过 sanitizeRoleName，
      // 而 state/current-role.json 与 socialV2.roleOverrides 都是**用户可直接编辑**的。
      // 没有这道校验时，{"role":"../../../../Users/Public/x"} 会让 roles/ 之外的文件被读进来并注入提示词。
      const safeName = sanitizeRoleName(name);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(ROLES_DIR, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(ROLES_DIR) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const roleStat = fs.statSync(roleFile);
      // 缓存 key 必须带上**文件名与文件大小**，不能只看 mtime：
      // ① 有些文件系统 mtime 只有秒级粒度（或时钟回拨），同一 tick 内把角色卡重写成新人格，
      //    两个 mtime 完全相同 → 缓存命中 → 注入的还是旧人格，而且是每条提示词都错；
      //    带上名字后，切换角色（例如 a.md → b.md）永远不会误命中。
      // ② 同名的原地重写若长度变了（大多数编辑都会变），size 变化也能击穿缓存。
      // 代价只是多几次 stat，比"热注入路径上一直发旧人格"划算得多。
      const cacheKey = `${safeName}:${roleStat.mtimeMs}:${roleStat.size}`;
      if (roleHintCache.key === cacheKey) return roleHintCache.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }
  function roleRawContent() {
    return roleRawContentByName(readRoleState().role);
  }
  // 该会话实际使用的人设名：先看 socialV2.roleOverrides，再回退到全局角色。
  function roleNameForConversation(key) {
    const canonical = canonicalV2Key(key);
    const overrides = cfg.socialV2?.roleOverrides;
    if (canonical && overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
      const name = sanitizeRoleName(String(overrides[canonical] ?? ''));
      if (name && !name.includes('..') && fs.existsSync(roleFilePath(name))) return name;
    }
    return readRoleState().role || '';
  }
  // 按仿真模式取用：先用标题里的 〔一代〕/〔二代〕 标记筛掉另一模式的专属小节，
  // **再**按上限截断——这样另一模式的内容不会白白占掉本次的注入预算。
  function roleHintForMode(mode, roleName) {
    const selected = selectRoleText(roleRawContentByName(roleName ?? readRoleState().role), mode);
    if (!selected) return '';
    return selected.length > roleInjectMaxChars ? truncateText(selected, roleInjectMaxChars) : selected;
  }
  function currentRoleHint(roleName) {
    return roleHintForMode('v1', roleName);
  }

  // 二代仿真模式专用角色提示：去掉一代的 [SILENT] / 空格分句等状态机指令，避免与工具协议冲突。
  // 为了不削减原角色卡内容，示例节不整体删除，而是把“用空格分条”的示范改写成“用逗号表示停顿”，
  // 让二代 AI 既保留原有人格示例，又不会照抄单条消息里的中文空格。
  function isCjkLikeChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3000 && code <= 0x303F)
    );
  }

  // 仅用于二代角色卡“回复示例”节：把示例里用于分条的中文空格改写成中文逗号。
  // 空格两侧只要有一侧是中文/中文标点，且另一侧不是 / \ ( ) [ ] { } " ' < > | 等符号，就转成逗号。
  // 这样能保留示例内容，同时避免把英文/URL/斜杠周围的空间改坏。
  function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        const prev = chars[i - 1];
        const next = chars[i + 1];
        const prevCjk = !!prev && isCjkLikeChar(prev);
        const nextCjk = !!next && isCjkLikeChar(next);
        const prevBlocked = !!prev && NO_REPLACE.has(prev);
        const nextBlocked = !!next && NO_REPLACE.has(next);
        if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
          out += '，';
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  // 检测二代发送内容里“中文之间用空格”的不自然写法，用于给 AI 返回软提醒。
  // 只检测空格两侧都是中文/中文标点的情况，避免误伤英文单词间隔（如 DeepSeek V3）。
  function findCjkSpaceWarning(messages) {
    const bad = [];
    for (let i = 0; i < (messages || []).length; i++) {
      const chars = Array.from(String(messages[i] ?? ''));
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j];
        if (ch !== ' ' && ch !== '\t') continue;
        const prev = chars[j - 1];
        const next = chars[j + 1];
        if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
          bad.push(i + 1);
          break;
        }
      }
    }
    if (!bad.length) return null;
    const list = [...new Set(bad)];
    const label = list.length === 1 ? `第 ${list[0]} 条` : `第 ${list.join('、')} 条`;
    return `${label}消息内部有中文空格，真人一般不这么打；可删掉空格用标点，或拆成数组多条。`;
  }

  // 检测二代发送内容里“分条断点不自然”的情况：某条消息以逗号/顿号等非终止标点结尾，
  // 或以“的/了/吗/呢/吧/是/在/把/被/让/给”等通常需要接后续成分的词结尾，下一条又紧跟中文内容，
  // 说明 AI 很可能把同一句话拆到了两条消息里。这里只做软提醒，不拦截、不改写。
  function findSplitBoundaryWarning(messages) {
    if (!Array.isArray(messages) || messages.length <= 1) return null;
    const INCOMPLETE_TAIL_RE = /(?:的|了|吗|呢|吧|啊|呀|嘛|是|在|把|被|让|给|从|对|向|和|与|或|而|但|然|就|都|还|又|也|很|太|最|更|不|没|有|这|那|哪|啥|什么|怎么|为什么|因为|所以|但是|然后|我|你|他|她|它)$/;
    // 这些是常见“短句但完整”的结尾，不应因为以“的/了”等结尾就被当成半句话。
    const COMPLETE_SHORT = new Set(['好的', '行了', '算了', '知道了', '可以了', '没事了', '走了', '睡了', '来了', '懂了', '明白了', '抱歉', '没事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦']);
    const bad = [];
    for (let i = 0; i < messages.length - 1; i++) {
      const prev = String(messages[i] ?? '').trim();
      const next = String(messages[i + 1] ?? '').trim();
      if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
      const nextStartsCjk = isCjkLikeChar(Array.from(next)[0]);
      const nonTerminalPunct = /[,，、；;:：]$/.test(prev);
      const incompleteTail = nextStartsCjk && prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev);
      if (nonTerminalPunct || incompleteTail) {
        bad.push(`${i + 1}、${i + 2}`);
      }
    }
    if (!bad.length) return null;
    return `第 ${bad.join('，')} 条之间像是把同一句话拆开了；如果两条拼起来才完整，请合并成一条，或把断点移到完整句子的边界。`;
  }

  function currentRoleHintV2(roleName) {
    // 先按 〔二代〕/〔一代〕 标记筛小节；下面的逐行过滤只是给「没标记的老卡片」兜底。
    const raw = roleHintForMode('v2', roleName);
    if (!raw) return '';
    // 一代仿真模式专用指令整行过滤，避免污染二代工具协议。
    // 用 role-card.js 导出的那份（文件顶部已 import）：这里原先又抄了一份同源正则，
    // 两份"哪行算一代指令"的安全相关过滤器一旦漂移，就会出现"selectRoleText 认为是二代内容、
    // 这里却把一代指令漏进二代提示词"这种只在特定角色卡上复现的错。
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
      if (/^##\s*.*回复示例/.test(line)) {
        inExampleSection = true;
        // 保留标题，但把“空格代表分条”的一代语义改写成二代语义
        kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
        continue;
      }
      if (inExampleSection && /^##\s/.test(line)) {
        inExampleSection = false;
      }
      if (inExampleSection) {
        kept.push(convertExampleSpacesToComma(line));
      } else if (!GEN1_ROLE_LINE_RE.test(line)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  }

  // QQ 群成员名片/昵称缓存：@ 段解析用，避免每条消息都调一次 OneBot API。
  const groupMemberNameCache = new Map(); // `groupId:userId` -> { name, ts }
  const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
  function pruneGroupMemberNameCache() {
    const now = Date.now();
    for (const [k, v] of groupMemberNameCache) {
      if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }
  // 群成员集合缓存：用于「拍一拍目标必须是本群成员」的校验。
  // 不校验的话，群友只要让 AI 传一个任意 QQ 号，桥接就会向网关发 group_poke，
  // 等于把机器人账号变成任意 QQ 号的探测/骚扰工具（工具描述里承诺了白名单约束）。
  const groupMemberIdsCache = new Map(); // groupId -> { ids:Set<string>, ts }
  const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
  async function assertGroupMember(groupId, userId) {
    const gid = String(groupId);
    const uid = String(userId);
    let cached = groupMemberIdsCache.get(gid);
    if (!cached || Date.now() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
      let list;
      try {
        list = await bot.getGroupMemberList(Number(gid));
      } catch (error) {
        // 失败即拒绝（fail-closed）：宁可拍不出去，也不要绕过校验。
        return `无法获取群 ${gid} 的成员列表：${error?.message ?? error}`;
      }
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const ids = new Set(members.map((m) => String(m?.user_id ?? '')).filter(Boolean));
      if (!ids.size) return `群 ${gid} 的成员列表为空，无法校验拍一拍目标`;
      cached = { ids, ts: Date.now() };
      groupMemberIdsCache.set(gid, cached);
      if (groupMemberIdsCache.size > 50) {
        for (const [k, v] of groupMemberIdsCache) {
          if (Date.now() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
        }
      }
    }
    return cached.ids.has(uid) ? null : `QQ ${uid} 不是群 ${gid} 的成员，已拒绝拍一拍`;
  }

  async function resolveGroupMemberName(groupId, userId) {
    const key = `${String(groupId)}:${String(userId)}`;
    const hit = groupMemberNameCache.get(key);
    if (hit && Date.now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    try {
      // 优先精确查询单个成员（快，适合单条 @）
      let name = null;
      try {
        const info = await bot.getGroupMemberInfo(Number(groupId), Number(userId));
        name = info?.card || info?.nickname || null;
      } catch {}
      if (name) {
        groupMemberNameCache.set(key, { name, ts: Date.now() });
        pruneGroupMemberNameCache();
        return name;
      }
      // 回退：拉一次整群成员列表并建立整组缓存（兼容未实现 get_group_member_info 的网关）
      const list = await bot.getGroupMemberList(Number(groupId));
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const now = Date.now();
      for (const m of members) {
        const n = m?.card || m?.nickname || null;
        if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.user_id)}`, { name: n, ts: now });
      }
      pruneGroupMemberNameCache();
      name = groupMemberNameCache.get(key)?.name ?? null;
      return name;
    } catch {
      return null;
    }
  }

  // QQ 引用/回复解析缓存：messageId -> { sender, text, ts }，避免每条引用都调一次 OneBot API。
  const replyInfoCache = new Map(); // `kind:convId:messageId` -> { info, ts }
  const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
  const REPLY_NEGATIVE_TTL_MS = 5 * 1000; // 失败/归属缺失只短缓存，避免一次瞬时抖动导致长时间解析失败
  function pruneReplyInfoCache() {
    if (replyInfoCache.size <= 1000) return;
    const now = Date.now();
    for (const [k, v] of replyInfoCache) {
      if (now - v.ts > REPLY_INFO_TTL_MS) replyInfoCache.delete(k);
    }
    if (replyInfoCache.size > 1000) {
      const oldestKey = replyInfoCache.keys().next().value;
      if (oldestKey !== undefined) replyInfoCache.delete(oldestKey);
    }
  }
  async function resolveReplyInfo(kind, convId, messageId, selfId = null) {
    pruneReplyInfoCache();
    const cacheKey = `${kind}:${String(convId)}:${String(messageId)}`;
    const hit = replyInfoCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
    try {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId)) {
        log(`引用消息 id 超出安全整数范围，拒绝解析: ${messageId}`);
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      const raw = await bot.getMessage(numericId);
      if (!raw) {
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      // 消息归属校验：防止跨会话读取其他群/私聊消息。
      // 若网关返回的 raw 对象连归属字段都缺失，则视为无法确认归属，拒绝返回内容。
      if (kind === 'group') {
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawGroup) !== String(convId)) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      } else {
        const rawUser = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
        const rawGroup = raw.group_id ?? raw.groupId;
        // 私聊消息必须同时满足：没有群归属，且发送者匹配。防止用群消息 id 跨会话读取。
        if (rawGroup != null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (rawUser == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawUser) !== String(convId) && !(selfId != null && String(rawUser) === String(selfId))) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      }
      const sender = raw.sender?.card || raw.sender?.nickname || String(raw.sender?.user_id ?? raw.user_id ?? '未知');
      const text = await segmentsToText(raw.message ?? [], {
        resolveAtName: kind === 'group' ? (qq) => resolveGroupMemberName(convId, qq) : null,
        includeReply: false
      });
      const senderUserId = raw.sender?.user_id ?? raw.user_id ?? null;
      const info = {
        sender: String(sender ?? ''),
        text: String(text ?? '').slice(0, 200),
        userId: senderUserId != null ? String(senderUserId) : null
      };
      replyInfoCache.set(cacheKey, { info, ts: Date.now() });
      return info;
    } catch (error) {
      log('解析引用消息失败:', error?.message ?? error);
      replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
      return null;
    }
  }

  // 发送引用时解析目标：支持真实 QQ message_id，也支持 recentMessages 里的 seq（自动映射到真实 messageId）。
  async function resolveReplyTargetV2(st, kind, convId, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return null;
    const found = Array.isArray(st?.recentMessages) ? st.recentMessages.find((m) => m && String(m.seq) === refStr) : null;
    // 若 ref 命中本地 seq，且本地存有真实 messageId，优先按 seq 映射，避免与真实 id 冲突。
    if (found && found.messageId && String(found.messageId) !== refStr) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    let info = await resolveReplyInfo(kind, convId, refStr);
    if (info) return { info, messageId: refStr };
    if (found && found.messageId) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    return null;
  }

  // 判断当前消息是否“引用/回复了机器人自己”：若是，则桥接层也把它当作直接对 AI 说。
  async function isQuoteTargetSelf(message, kind, id, selfId) {
    if (!Array.isArray(message) || selfId == null) return false;
    for (const seg of message) {
      if (seg?.type === 'reply' && seg.data?.id != null) {
        const info = await resolveReplyInfo(kind, id, String(seg.data.id), selfId);
        if (info?.userId && String(info.userId) === String(selfId)) return true;
      }
    }
    return false;
  }

  // ── 二代仿真模式（reserved2）唤醒调度 ──────────────────────────────────
  function appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, messageId, media = [], userId = null, forwardIds = []) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    // 存储层的归一化**不能只留 kind/file/url/faceId**：reserved2 的图片/表情工具
    // （findMessageMedia → fetchOneBotImage / fetchMediaData）只从这里的产物取字段。
    // 丢了 emojiId/subType，fetchOneBotImage 的 isSticker 判定为假 ⇒ 市场/收藏表情会先走
    // 必然失败的 get_image、且 emoji_id 推出的 CDN 兜底整条失效（见 extractMediaFromSegments
    // 与「部分表情 20 秒超时」的根因）；丢了 summary，模型只看到「[图片1]」而不是「[表情:给你糖吃]」；
    // kind 被拍平还会让 mface（市场表情）被当成普通图片。
    const safeMedia = Array.isArray(media) ? media.map((m) => {
      const kind = m?.kind === 'face' ? 'face' : (m?.kind === 'sticker' ? 'sticker' : 'image');
      const item = { kind };
      if (m?.file) item.file = String(m.file);
      if (m?.url) item.url = String(m.url);
      if (m?.faceId) item.faceId = String(m.faceId);
      if (m?.emojiId) item.emojiId = String(m.emojiId);
      if (m?.summary) item.summary = sanitizeMediaSummary(m.summary);
      if (m?.subType) item.subType = String(m.subType);
      return item;
    }).filter((m) => (m.kind === 'face' ? !!m.faceId : !!(m.file || m.url || m.emojiId))) : [];
    const safeForwardIds = (Array.isArray(forwardIds) ? forwardIds : []).map(sanitizeForwardId).filter(Boolean);
    if (safeForwardIds.length) {
      let set = seenForwardIds.get(key);
      if (!set) {
        set = new Set();
        seenForwardIds.set(key, set);
      }
      for (const fid of safeForwardIds) set.add(fid);
      // 有界：最多保留 1000 个最近见过的 forward id
      if (set.size > 1000) {
        for (const old of set) {
          set.delete(old);
          if (set.size <= 1000) break;
        }
      }
    }
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: messageId != null ? String(messageId) : null,
      sender,
      userId: userId != null ? String(userId) : null,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainContent ?? textContent), 200),
      tail: truncateTextTail(String(plainContent ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? `管理员（ownerQQ ${cfg.ownerQQ ?? ''}）` : '',
      isSelf: false,
      media: safeMedia,
      hasMedia: safeMedia.length > 0,
      forwardIds: safeForwardIds,
      hasForward: safeForwardIds.length > 0,
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    // T0015：long 消息的 200 字预览不足以支撑“按稳定 ID 查回全文”。这里额外保存一份原文，
    // 仅对 >200 字的消息生效，并在 save 时只保留 recentMessages 内的 seq，避免状态文件无限增长。
    const fullText = String(textContent ?? '');
    const fullPlain = String(plainContent ?? textContent ?? '');
    if (fullText.length > 200 || fullPlain.length > 200) {
      if (!st.fullTexts || typeof st.fullTexts !== 'object') st.fullTexts = {};
      const stored = (fullText || fullPlain);
      st.fullTexts[String(msg.seq)] = {
        text: stored.slice(0, 8000),
        plain: (fullPlain || fullText).slice(0, 8000),
        chars: stored.length,
        bytes: Buffer.byteLength(stored, 'utf8'),
        storedChars: Math.min(stored.length, 8000),
        truncatedByStorage: stored.length > 8000
      };
    }
    st.lastIncomingAt = Date.now();
    // P0-2：安静窗口内来新消息，立刻取消待确认的潜水意图。
    if (st.sleepIntent) {
      clearSleepIntentV2(st, { save: false });
      log(`[reserved2] ${key} 安静窗口内收到新消息，已取消待确认的潜水`);
    }
    st.preSleepWaitSatisfiedAt = 0; // 有新消息进来，之前的“沉睡前已等待/已观察”作废
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    // 与 recentMessages 同步裁剪原文，避免删除的消息仍留在状态文件里。
    if (st.fullTexts && typeof st.fullTexts === 'object') {
      const keepFull = new Set(st.recentMessages.map((m) => String(m.seq)));
      for (const seq of Object.keys(st.fullTexts)) {
        if (!keepFull.has(seq)) delete st.fullTexts[seq];
      }
    }
    const lowerPlain = String(plainContent ?? textContent ?? '');
    for (const t of st.activeTopics || []) {
      if (!t || typeof t !== 'object') continue;
      const topicHit = String(t.text || '').length > 0 && lowerPlain.includes(String(t.text || '').slice(0, 10));
      const participantHit = Array.isArray(t.participants) && t.participants.some((p) => p && lowerPlain.includes(String(p)));
      if (topicHit || participantHit) t.lastMentionAt = Date.now();
    }
    saveSocialV2State();
    // 私聊有人说话：顺手刷新好友昵称缓存（有 debounce，不会每条消息都打 OneBot）。
    if (isPrivateConversationKey(canonicalV2Key(key))) scheduleFriendNamesRefresh(2000);
  }

  // 二代拍一拍事件写入最近/未读消息流，让 AI 能看到“谁拍了拍谁/拍了拍我”。
  function appendSocialV2Poke(key, { sender, userId, targetId, targetIsSelf, isOwner = false, groupId = null, action = '', suffix = '' }) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    const actor = String(sender || userId || '未知');
    const target = targetIsSelf ? '你' : (String(targetId || '未知'));
    const actionText = action ? String(action) : '拍了拍';
    const suffixText = suffix ? ` ${String(suffix)}` : '';
    const text = `[拍一拍] ${actor} ${actionText} ${target}${suffixText}`.slice(0, 200);
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: null,
      sender: actor,
      userId: userId != null ? String(userId) : null,
      text,
      plain: text,
      tail: text,
      kind: 'poke',
      quoteTargetIsSelf: !!targetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? `管理员（ownerQQ ${cfg.ownerQQ ?? ''}）` : '',
      isSelf: false,
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      poke: { targetId: targetId != null ? String(targetId) : null, targetIsSelf: !!targetIsSelf, groupId: groupId != null ? String(groupId) : null },
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    if (st.sleepIntent) {
      clearSleepIntentV2(st, { save: false });
      log(`[reserved2] ${key} 安静窗口内收到拍一拍，已取消待确认的潜水`);
    }
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    saveSocialV2State();
    return msg;
  }

  function recordSentMessagesV2(key, messages) {
    const st = getSocialV2State(key);
    const now = Date.now();
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const list = Array.isArray(messages) ? messages : [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const isSticker = item && typeof item === 'object' && item.type === 'sticker';
      const rawText = isSticker
        ? `[表情包:${item.entry?.desc || item.entry?.localNote || item.label || '表情包'}]`
        : (item && typeof item === 'object' ? item.text : item);
      const text = redactKnownTokensOnly(String(rawText ?? '')).slice(0, 200);
      st.recentMessages.push({
        messageId: item && typeof item === 'object' && item.messageId != null ? String(item.messageId) : null,
        sender: '我',
        text,
        plain: text,
        quoteTargetIsSelf: false,
        isOwner: true,
        ownerLabel: '我',
        isSelf: true,
        ...(isSticker ? {
          media: [],
          hasMedia: false,
          sticker: {
            id: item.entry?.id || item.stickerId || '',
            desc: item.entry?.desc || '',
            localNote: item.entry?.localNote || '',
            ...(item.entry?.source ? { source: item.entry.source } : {}),
            ...(item.entry?.caption ? { caption: item.entry.caption } : {}),
            ...(item.entry?.character ? { character: item.entry.character } : {})
          }
        } : {}),
        time: now + i * 1000
      });
    }
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    if (list.length) noteProactiveSpeakV2(st, now);
    // AI 实际发言/参与了，说明这轮选择“继续回复”，沉睡前观察状态作废；下次想睡需重新走 5 分钟等待。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    saveSocialV2State();
  }

  function readFeedbackEntries() {
    const data = readJsonSafe(FEEDBACK_FILE, []);
    return Array.isArray(data) ? data : [];
  }

  function appendFeedbackEntry(entry) {
    const safeEntry = {
      ...entry,
      ...(typeof entry?.message === 'string' ? { message: redactSensitiveText(entry.message) } : {})
    };
    const list = readFeedbackEntries();
    list.push(safeEntry);
    if (list.length > 500) list.splice(0, list.length - 500);
    atomicWriteJson(FEEDBACK_FILE, list);
  }

  function readToolLog(limit = 200) {
    try {
      const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))) {
        try { parsed.push(JSON.parse(line)); } catch {}
      }
      return parsed;
    } catch {
      return [];
    }
  }

  const appendToolLogFile = createCappedLogger(TOOL_LOG_FILE, 2000);

  function appendToolLog(entry) {
    try {
      const safeEntry = { ...entry };
      if (typeof safeEntry.error === 'string') safeEntry.error = redactSensitiveText(safeEntry.error);
      if (typeof safeEntry.args === 'string') {
        let parsed = safeEntry.args;
        let parsedOk = false;
        for (let i = 0; i < 4; i++) {
          try {
            const next = JSON.parse(parsed);
            parsed = next;
            parsedOk = true;
            if (typeof next !== 'string') break;
          } catch {
            break;
          }
        }
        if (parsedOk) {
          safeEntry.args = JSON.stringify(redactSensitive(parsed));
        } else {
          safeEntry.args = redactSensitiveText(safeEntry.args);
        }
      }
      // 用内存计数上限的追加器：不再「append 完再读回整个文件数行数」——
      // 那个写法在 2000 行（约 650KB）时单次要 15ms，而每次工具调用要写两条。
      appendToolLogFile(`${JSON.stringify(safeEntry)}\n`);
    } catch (error) {
      log('写入工具调用日志失败:', error?.message ?? error);
    }
  }

  const SENSITIVE_ARG_KEYS = new Set(['token', 'authorization', 'password', 'passwd', 'secret', 'apikey', 'api_key', 'accesskey', 'access_key', 'accesstoken', 'access_token', 'cookie', 'session', 'privatekey', 'private_key', 'clientsecret', 'client_secret', 'refreshtoken', 'refresh_token', 'x-agent-token', 'x_agent_token']);
  function redactSensitive(obj) {
    if (Array.isArray(obj)) return obj.map(redactSensitive);
    if (obj && typeof obj === 'object') {
      // 用无原型对象承接，避免日志脱敏时被 __proto__ 等键触发原型链污染。
      const out = Object.create(null);
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k).toLowerCase();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        out[k] = SENSITIVE_ARG_KEYS.has(key) ? '***' : redactSensitive(v);
      }
      return out;
    }
    if (typeof obj === 'string') return redactSensitiveText(obj);
    return obj;
  }

  function sanitizeToolArgs(args) {
    if (args === undefined || args === null) return null;
    let parsed = args;
    // DSH 的 tool/call arguments 经常是 JSON 字符串（甚至双层转义），逐层解析后再递归脱敏，避免 token 明文落盘。
    for (let i = 0; i < 4; i++) {
      if (typeof parsed !== 'string') break;
      try {
        const next = JSON.parse(parsed);
        parsed = next;
        if (typeof next !== 'string') break;
      } catch {
        break;
      }
    }
    const safe = redactSensitive(parsed);
    let text;
    try { text = JSON.stringify(safe); } catch { text = String(safe); }
    if (text.length > 2000) text = truncateText(text, 2000) + '…(truncated)';
    return text;
  }

  // 群聊 @ 的回复概率：正常 @ 93%，同一人 2 分钟内重复 @ 75%。
  // 只影响「是否因这条 @ 唤醒」；管理员、私聊、问题/关键词等其他触发不受影响。
  function atMentionReplyDecisionV2(st, event, rng = Math.random) {
    const senderId = String(event?.user_id ?? event?.sender?.user_id ?? '');
    if (senderId && senderId === String(cfg.ownerQQ ?? '')) {
      return { allow: true, label: '管理员', chance: 1 };
    }
    const now = Date.now();
    const windowMs = Math.max(1000, Number(cfg.socialV2?.wake?.atMentionRepeatWindowMs) || 120000);
    const previous = st.lastAtMention;
    const previousAt = Number(previous?.at) || 0;
    const repeated = !!(senderId && previous?.senderId === senderId && previousAt > 0 && now - previousAt < windowMs);
    if (senderId) {
      st.lastAtMention = { senderId, at: now, count: repeated ? (Number(previous?.count) || 1) + 1 : 1 };
      saveSocialV2State();
    }
    const clampChance = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
    };
    const w = cfg.socialV2?.wake ?? {};
    const chance = repeated
      ? clampChance(w.repeatAtReplyProbability, 0.75)
      : clampChance(w.atReplyProbability, 0.93);
    return { allow: rng() < chance, label: repeated ? '重复@' : '正常@', chance };
  }

  function evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf, rng = Math.random) {
    if (kind === 'private') return 'private';
    const tr = st.wakeConfig?.triggers ?? {};
    if (tr.anyMessage) return 'anyMessage';
    if (tr.atMention) {
      const atSelf = Array.isArray(event?.message) && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(event?.self_id ?? ''));
      if (atSelf || quoteTargetIsSelf) {
        const gate = atMentionReplyDecisionV2(st, event, rng);
        if (!gate.allow) {
          log(`[reserved2] 随机不接 @ ${key}（${gate.label}，${Math.round(gate.chance * 100)}% 回复率）`);
          appendActivity(`${key} [reserved2] 随机不接 @（${gate.label}）`);
          return null;
        }
        return 'atMention';
      }
    }
    if (tr.nameMention && selfNickname) {
      // 用 plainContent（当前消息自己的文字）：textContent 含 `[引用 某人：原文]`，
      // 引用一条恰好提到机器人昵称的旧消息不该算「叫了名字」（那是被动触发的付费回合）。
      const lower = String(plainContent ?? '').toLowerCase();
      if (lower.includes('@' + selfNickname.toLowerCase()) || lower.includes(selfNickname.toLowerCase())) return 'nameMention';
    }
    if (Array.isArray(tr.keywords) && tr.keywords.length) {
      const lower = String(plainContent ?? '').toLowerCase();
      for (const kw of tr.keywords) {
        const kwStr = String(kw ?? '').toLowerCase();
        if (!kwStr) continue;
        // 短英文/数字关键词（如 DS/R1）用词边界匹配，避免 ADS/BDSM/DSL 误触发。
        if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
          if (new RegExp(`\\b${kwStr}\\b`, 'i').test(lower)) return `keyword:${kw}`;
        } else if (lower.includes(kwStr)) {
          return `keyword:${kw}`;
        }
      }
    }
    if (tr.question && isDirectedAtAi(plainContent)) return 'question';
    if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
      const speakerId = String(event?.user_id ?? event?.sender?.user_id ?? '');
      if (speakerId && tr.speakerIds.some((id) => String(id) === speakerId)) {
        const senderLabel = event?.sender?.card || event?.sender?.nickname || speakerId;
        return `speaker:${senderLabel}`;
      }
    }
    const scheduledProbability = peakScheduleProbabilityV2(cfg.socialV2?.wake?.peakSchedule, key);
    const probability = scheduledProbability === null ? Number(tr.probability) : scheduledProbability;
    if (probability > 0 && rng() < probability) return 'probability';
    return null;
  }

  // Only messages actually offered to the model authorize cursor-based acknowledgement.
  // Keep this receipt in memory: after a restart the model must fetch unread again.
  function readThroughSeqV2(st, additional = []) {
    const seen = new Set(st.modelSeenSeqs || []);
    for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
    const seqs = st.unread.map((m) => m.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0);
    const lowestBuffered = seqs.length ? Math.min(...seqs) : Infinity;
    const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
    let through = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
    // A seq may be reached only when it was offered to the model, or when the buffer
    // no longer holds it at all (evicted by unreadLimit, so it can never be displayed
    // again). Scoping the skip to the real buffer range is what keeps this from ever
    // stepping over a still-pending message.
    const reachable = (seq) => seen.has(seq) || (seq < lowestBuffered && seq <= lastUnread);
    while (through < lastUnread && reachable(through + 1)) through += 1;
    return through;
  }

  function noteModelMessagesV2(st, messages) {
    // Bound receipts by the actual unread buffer; historical/self messages need no receipt.
    const unread = new Set(st.unread.map((m) => m.seq));
    st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
    for (const msg of messages) {
      if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
    }
    return readThroughSeqV2(st);
  }

  function requestedReadThroughSeqV2(st, body, isAgent) {
    if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return null;
    const seq = body.throughSeq;
    const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
      const error = new Error('throughSeq 必须是不超过已展示连续消息水位的非负安全整数；请先读取未读消息并使用返回的 readThroughSeq');
      error.statusCode = 400;
      throw error;
    }
    return seq;
  }

  function acknowledgeMessagesV2(st, throughSeq) {
    const before = st.unread.length;
    if (throughSeq === null) {
      // Compatibility for console actions and old presets; new agents pass a cursor.
      st.unread = [];
      st.lastReadThroughSeq = st.lastUnreadSeq;
    } else {
      st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
      st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
    }
    noteModelMessagesV2(st, []);
    return before - st.unread.length;
  }

  function buildWakeSnapshotV2(key) {
    const context = cfg.socialV2?.context ?? {};
    if (context.inlineWakeMessages === false || (!v2ToolEnabled('getUnread') && !v2ToolEnabled('getRecent'))) return null;
    const st = getSocialV2State(key);
    const bounded = (name, fallback, min, max) => {
      const value = Number(context[name] ?? fallback);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
    };
    const maxChars = bounded('wakeMaxChars', 6000, 500, 20000);
    const maxUnread = bounded('wakeMessageLimit', 12, 1, 100);
    const maxRecent = bounded('wakeRecentLimit', 4, 0, 20);
    const packet = { messages: [], recent: [], unreadCount: st.unread.length, includedUnreadCount: 0, readThroughSeq: readThroughSeqV2(st), partial: st.unread.length > 0 };
    const tryAdd = (field, msg) => {
      const previousThrough = packet.readThroughSeq;
      packet[field].push(compactModelMessage(msg));
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = readThroughSeqV2(st, [...packet.messages, ...packet.recent]);
      packet.partial = packet.messages.length < st.unread.length;
      if (JSON.stringify(packet).length <= maxChars) return true;
      packet[field].pop();
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = previousThrough;
      packet.partial = packet.messages.length < st.unread.length;
      return false;
    };
    if (v2ToolEnabled('getUnread')) {
      // Oldest unread first: a budget cutoff must not silently acknowledge unseen messages.
      for (const msg of st.unread.slice(0, maxUnread)) if (!tryAdd('messages', msg)) break;
    }
    if (v2ToolEnabled('getRecent') && maxRecent > 0) {
      const unread = new Set(st.unread.map((m) => m.seq));
      const recent = st.recentMessages.filter((m) => !Number.isSafeInteger(m.seq) || !unread.has(m.seq)).slice(-maxRecent);
      for (const msg of recent.reverse()) if (!tryAdd('recent', msg)) break;
      packet.recent.reverse();
    }
    return packet;
  }

  function replyTimingV2(st, key) {
    const minimum = Number(cfg.socialV2?.wait?.minQuietAfterNewMs);
    const minQuietMs = Number.isFinite(minimum) ? Math.max(0, minimum) : 10000;
    const maxQuietMs = Math.max(minQuietMs, Math.min(120000, Number(cfg.socialV2?.wait?.maxMs) || 600000));
    // 私聊按分档延迟抽值，不再被 10 秒下限压成固定带；群聊沿用原来的防抢话下限。
    const isPrivate = String(key || '').startsWith('private:');
    const rawQuiet = Math.round(suggestQuietMsV2(st, key)) || 0;
    const quietMs = isPrivate
      ? Math.min(120000, Math.max(1200, rawQuiet))
      : Math.min(maxQuietMs, Math.max(minQuietMs, rawQuiet));
    const value = Number(st.lastIncomingAt);
    const elapsedMs = Number.isFinite(value) && value > 0 ? Math.max(0, Date.now() - value) : 0;
    return { purpose: 'reply', quietMs, remainingQuietMs: Math.max(0, quietMs - elapsedMs) };
  }

  // 机器人自己的身份（昵称 + QQ 号）。**必须显式写进 prompt**：
  // agent 能看到的消息里只有 "@樰" 这串文本，没人告诉它"樰"就是它自己，于是它会把
  // @自己 当成 @别人、已读不回（issue #29）。群名片可能与昵称不同，但 at/引用段里
  // 带的是 QQ 号，所以两条都给。
  function selfIdentityTextV2() {
    const name = String(selfDisplayName || '').trim();
    const id = String(selfUserId || '').trim();
    if (!name && !id) return '';
    const label = name ? `「${name}」` : '（昵称未取到）';
    const idText = id ? `（QQ ${id}）` : '';
    const callBits = name
      ? `消息里出现「@${name}」、有人叫「${name}」、或引用你的消息，指的都是你 —— 不要当成别人`
      : '被 @、被叫到你的昵称、或引用你的消息，指的都是你 —— 不要当成别人';
    return `【你的身份】你在 QQ 上的昵称是${label}${idText}。${callBits}；群名片可能与昵称不同，at/引用段里带${id ? ` ${id} ` : '你的 QQ 号'}就是在叫你。\n\n`;
  }

  // 纯文字连发提醒：菜单给了也不代表模型会想起来用。连续几条都没发表情时，
  // 在唤醒提示里补一句「这轮有情绪可以补一张」，比每轮重复整段策略更有效。
  // 只在「最近 15 分钟没发过表情 + 至少 3 条自己文字」时出现，避免刷屏。
  function stickerDroughtHintV2(st) {
    const msgs = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    let lastStickerAt = 0;
    let textSince = 0;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m?.isSelf) continue;
      const isSticker = Boolean(m.sticker) || /^\[表情包[:：]/.test(String(m.text || m.plain || ''));
      if (isSticker) { lastStickerAt = Number(m.time) || 0; break; }
      textSince++;
    }
    if (textSince < 3) return '';
    if (lastStickerAt && Date.now() - lastStickerAt < 15 * 60 * 1000) return '';
    return '【表情提醒】你最近连着发了几条纯文字，表情包一直没用上。这轮如果要接梗、被夸、被怼、撒娇或无语，回完文字后单独发一张（从上面的【可用表情包】按情绪挑 md5，或私聊用 ext:id）；一条只能一张，群聊只用 QQ 收藏。没有合适的情绪就忽略。\n\n';
  }

  // 文字已经发出后，在同一回合里补一句可执行的提醒：文字/图片/表情共用同一个会话冷却，
  // 这轮已经占用了额度，不能再补发，只能把“下轮先发表情”的念头留给模型。
  // 只在「连续 3 条自己文字 + 15 分钟没发表情」时出现，且 10 分钟内最多提示一次。
  function stickerFollowUpHintV2(st) {
    if (!v2ToolEnabled('sendSticker')) return '';
    if (cfg.socialV2?.sticker?.enabled === false) return '';
    if (!stickerDroughtHintV2(st)) return '';
    const now = Date.now();
    if (Number(st?.stickerHintAt) && now - Number(st.stickerHintAt) < 10 * 60 * 1000) return '';
    if (st) st.stickerHintAt = now;
    return '这轮文字已经发出、也占用了同一个会话冷却，别再补发；下一轮想接梗就在回文字之前先单独发表情。没有合适情绪就忽略。';
  }

  // 群友刚发了图、模型可能想收藏：把候选和今天的收藏额度塞进提示词。
  // 只在真的看到候选时出现，且同一张图 24h 内只提醒一次，避免刷屏。
  function stickerCollectHintV2(st, key) {
    if (!stickerTasteStore) return '';
    if (stickerTasteCfg().enabled === false || stickerTasteCfg().collectHint === false) return '';
    const collectCfg = cfg.socialV2?.sticker?.collect ?? {};
    if (collectCfg.enabled === false) return '';
    const now = Date.now();
    const hourCount = (st.stickerCollectTimes || []).filter((t) => now - t < 3600000).length;
    const dayCount = (st.stickerCollectTimes || []).filter((t) => now - t < 86400000).length;
    const candidates = stickerTasteStore.collectCandidates(st.recentMessages, {
      max: Math.max(1, Number(stickerTasteCfg().maxCandidates) || 3),
      now
    });
    if (!candidates.length) return '';
    const text = stickerTasteStore.collectHint(candidates, {
      hourCount,
      dayCount,
      hourLimit: Math.max(0, Number(collectCfg.maxPerHour) || 0),
      dayLimit: Math.max(0, Number(collectCfg.maxPerDay) || 0)
    });
    if (!text) return '';
    try {
      stickerTasteStore.markReminded(candidates.map((c) => c.id), now);
      stickerTasteStore.save();
    } catch {}
    return text;
  }

  // 日记：她自己的记事本，**按 QQ 会话隔离**（state/diary/sessions/<scope>/，见 src/diary-lib.js）。
  // 共享日记可能将一个会话的内容带入另一个会话。现在每个会话一本。
  // 这里只取最近两天、每篇截断，按会话缓存 5 分钟（唤醒可能很频繁，别每次都读盘）。
  const diaryCacheV2 = new Map();
  function formatDiaryLineV2(key) {
    if (cfg.socialV2?.context?.diaryInPrompt === false) return '';
    // 器官系统接管日记注入后，这里不再重复拼旧日记（旧数据会在首次加载时迁移过去）。
    if (organs.enabled) return '';
    const now = Date.now();
    const cached = diaryCacheV2.get(key);
    if (cached && now - cached.at < 5 * 60 * 1000) return cached.text;
    let text = '';
    try {
      const res = readDiary(ROOT, { n: 2, key });
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      const blocks = [];
      for (const entry of entries) {
        // 去掉 Markdown 标题行（"## 12:03" 这种），只留正文，省 token。
        const body = String(entry?.text || '').replace(/^#{1,6}\s.*$/gm, '').trim();
        if (!body) continue;
        blocks.push(`${entry.day}：${truncateText(body, 500)}`);
      }
      if (blocks.length) text = `【你自己的日记（只属于这个会话，别处看不到；最近两天；不用主动提，聊天时想起来再说）】\n${blocks.join('\n')}`;
    } catch {
      text = '';
    }
    diaryCacheV2.set(key, { at: now, text });
    return text;
  }

  function formatDayLineV2() {
    if (cfg.socialV2?.context?.holidayInPrompt === false) return '';
    try {
      return `【日期】${describeDay(new Date(), { windowDays: 30 })}\n\n`;
    } catch {
      return '';
    }
  }

  // ── 人设卡注入 ──────────────────────────────────────────────
  // 以前每次唤醒只带角色名，模型要自己调 qq_get_prompt 才能拿到卡；实测多个私聊
  // 一次都没调过。现在：新会话首次唤醒、角色/会话/卡片内容变化、或上下文刚被压缩时，
  // 桥接直接把卡正文写进唤醒提示；其余轮次只留一行「已注入」，避免每轮重复几千字。
  const WAKE_ROLE_CARDS_FILE = path.join(STATE_DIR, 'wake-role-injections.json');
  function readWakeRoleInjections() {
    try {
      const obj = JSON.parse(fs.readFileSync(WAKE_ROLE_CARDS_FILE, 'utf8'));
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
      return {};
    }
  }
  function writeWakeRoleInjections(map) {
    try {
      atomicWriteJson(WAKE_ROLE_CARDS_FILE, map);
    } catch (error) {
      log(`[reserved2] 人设注入记录写入失败：${error?.message ?? error}`);
    }
  }
  function roleCardPlanV2(key, roleName, reason, hasCompactionNotice) {
    const sessionId = state.sessions[key] || '';
    const plan = { roleName: roleName || '', text: '', sha: '', sessionId, inject: false, recorded: false };
    if (!roleName) return plan;
    const text = currentRoleHintV2(roleName);
    if (!text) return plan;
    plan.text = text;
    plan.sha = crypto.createHash('sha256').update(text).digest('hex');
    const record = readWakeRoleInjections()[canonicalV2Key(key) || key];
    plan.recorded = roleCardRecordMatches(record, { roleName, sha: plan.sha, sessionId });
    plan.inject = shouldInjectRoleCard({ reason, hasCompactionNotice, recorded: plan.recorded });
    return plan;
  }
  function markRoleCardInjectedV2(key, plan) {
    if (!plan) return;
    const canonical = canonicalV2Key(key) || key;
    if (!plan.roleName) {
      const map = readWakeRoleInjections();
      if (map[canonical]) {
        delete map[canonical];
        writeWakeRoleInjections(map);
      }
      return;
    }
    if (!plan.inject || !plan.text) return;
    const map = readWakeRoleInjections();
    map[canonical] = {
      role: plan.roleName,
      sha: plan.sha,
      sessionId: state.sessions[key] || plan.sessionId || '',
      at: Date.now(),
    };
    writeWakeRoleInjections(map);
  }

  // ── 自动召回（第三轮） ─────────────────────────────────────
  // 拿「对方最后一句」去器官里找 0–2 条此刻可能用得上的旧事，补在器官段后面。
  // 只做补充：已经出现在器官段里的、或只沾一个词的，不塞；只读，不写 trace。
  const AUTO_RECALL_MIN_SCORE = 0.28;
  const AUTO_RECALL_MIN_COVERAGE = 0.5;
  function autoRecallBigrams(text) {
    const s = String(text || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
    const set = new Set();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  }
  function autoRecallCoverage(query, text) {
    const q = autoRecallBigrams(query);
    const t = autoRecallBigrams(text);
    if (!q.size || !t.size) return 0;
    let hit = 0;
    for (const gram of q) if (t.has(gram)) hit += 1;
    return hit / q.size;
  }
  function autoRecallNorm(text) {
    return String(text || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
  }
  function formatAutoRecallV2(key, st, organText, reason) {
    if (!organs.enabled || reason === 'bootstrap') return { text: '', query: '', picked: [] };
    const msgs = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const last = [...msgs].reverse().find((m) => m && !m.isSelf && (m.text || m.plain || m.tail));
    const query = String(last?.text || last?.plain || last?.tail || '').trim().slice(-80);
    if (query.length < 4) return { text: '', query: '', picked: [] };
    let result = null;
    try { result = organs.search(key, { query, limit: 8 }); } catch { return { text: '', query, picked: [] }; }
    const items = Array.isArray(result?.items) ? result.items : [];
    if (!items.length) return { text: '', query, picked: [] };
    const organNorm = autoRecallNorm(organText);
    const picked = [];
    for (const hit of items) {
      const text = String(hit?.text || '').trim();
      if (!text) continue;
      const score = Number(hit.score) || 0;
      const coverage = autoRecallCoverage(query, text);
      if (score < AUTO_RECALL_MIN_SCORE && coverage < AUTO_RECALL_MIN_COVERAGE) continue;
      const norm = autoRecallNorm(text);
      if (!norm) continue;
      // 器官段已经写了这条（或它的前 24 字），不重复。
      if (organNorm.includes(norm.slice(0, 24))) continue;
      if (picked.some((prev) => {
        const other = autoRecallNorm(prev.text);
        return other && (other.includes(norm.slice(0, 12)) || norm.includes(other.slice(0, 12)));
      })) continue;
      picked.push(hit);
      if (picked.length >= 2) break;
    }
    if (!picked.length) return { text: '', query, picked: [] };
    const labels = { diary: '日记', schedule: '日程', portrait: '画像', heart: '心绪' };
    const lines = picked.map((hit) => `- ${labels[hit.kind] || hit.kind}（${hit.when || '旧事'}）：${String(hit.text || '').slice(0, 80)}`);
    return {
      text: `【想起】对方这句话让我想起：\n${lines.join('\n')}\n（只在真能接上时提一句，别硬背。）\n\n`,
      query,
      picked,
    };
  }


  // 打赏出码提示（topup-qr 移植）：不能指望模型自己把「打赏」理解成"现场开浏览器出码"，
  // 所以有人 @ 机器人说要打赏时，把「调 qq_topup_qr」写进唤醒提示。
  // 同一条消息只提示一次；刚发过码 10 分钟内不再提示；3 分钟内最多提示一次；工具关掉时整段消失。
  function topupQrHintV2(key, st, reason) {
    if (!v2ToolEnabled('topupQr')) return '';
    const qrCfg = topupQrConfigV2();
    if (qrCfg.enabled === false) return '';
    if (reason === 'bootstrap' || reason === 'compact' || reason === 'summarize') return '';
    const keywords = (Array.isArray(qrCfg.keywords) ? qrCfg.keywords : []).map((w) => String(w ?? '').trim()).filter(Boolean);
    if (!keywords.length) return '';
    const msgs = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const name = String(selfDisplayName || '').trim();
    const qq = String(selfUserId || '').trim();
    const now = Date.now();
    let hit = null;
    for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 15); i--) {
      const m = msgs[i];
      if (!m || m.isSelf) continue;
      const text = String(m.plain || m.text || '');
      if (!text) continue;
      if (!keywords.some((w) => text.includes(w))) continue;
      const atMe = (name && text.includes(`@${name}`)) || (qq && text.includes(`@${qq}`)) || m.quoteTargetIsSelf === true;
      if (!atMe) continue;
      const at = Number(m.time) || 0;
      if (!at || now - at > 15 * 60 * 1000) continue;
      hit = m;
      break;
    }
    if (!hit) return '';
    const hitId = String(hit.seq ?? hit.messageId ?? '');
    if (hitId && String(st.topupHintFor || '') === hitId) return '';
    const lastSent = Number(st.topupQrSentAt) || 0;
    if (lastSent && now - lastSent < 10 * 60 * 1000) return '';
    if (Number(st.topupHintAt) && now - Number(st.topupHintAt) < 3 * 60 * 1000) return '';
    st.topupHintAt = now;
    if (hitId) st.topupHintFor = hitId;
    const said = String(hit.plain || hit.text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const sender = String(hit.sender || '对方');
    const amount = String(qrCfg.amount ?? '6');
    return `【打赏出码】${sender} 刚 @ 你说「${said}」，这是要打赏/请客。直接调用 qq_topup_qr（key、token 见上；可选 amount 覆盖默认 ${amount} 元）现场出码：它会打开浏览器给 DeepSeek 充值页下单、截二维码，再把这句说明和图一起发出去，大约 20~60 秒。成功后不要再补任何文字或表情（图和说明已经一条发出，占用了整次回复冷却）；result 不是 ok 时按返回的 hint 跟对方解释，need-login 表示需要本人在电脑上登录一次（登录窗已自动弹出）。

`;
  }

  function buildWakePromptV2(key, reason, opts = {}) {
    const roleName = roleNameForConversation(key);
    // 压缩提示只应被真正投递的那次 build 消费；控制台预览、以及 sendWakePromptV2
    // 在 deliverPromptNow 里还会重建一次，都不能提前把 notice 吃掉。
    const compactionNotice = compactionNotices.get(key);
    const cardPlan = roleCardPlanV2(key, roleName, reason, !!compactionNotice);
    if (typeof opts.onCardPlan === 'function') opts.onCardPlan(cardPlan);
    let roleLine = composeRoleLine({
      roleName,
      text: cardPlan.text,
      inject: cardPlan.inject,
      recorded: cardPlan.recorded,
    });
    // 私聊常驻核心节（2026-10-27）：完整卡只在首轮/压缩后注入，之后每轮只剩一行「已注入」。
    // 长会话里语感会被几万字历史和桥接面板冲淡，所以私聊每轮再补一次「怎么说话/关系/语气示例/不要这些」。
    // 只改 owner 私聊（2026-10-27）：其余 5 个私聊和 3 个群保持原样。
    const isOwnerChat = String(key) === `private:${cfg.ownerQQ}`;
    if (!cardPlan.inject && cardPlan.text && isOwnerChat) {
      const core = personaCoreExcerpt(cardPlan.text);
      if (core) roleLine = `【当前角色】${roleName}\n\n${core}\n\n（其余几节背景第一次唤醒时给过，不用重复）\n\n`;
    }
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const memoryText = formatMemoryV2(st);
    const memoryLine = memoryText ? `${memoryText}\n\n` : '';
    // 跨会话记忆：别的私聊里那个人的近况（来源/注入边界的说明见 formatCrossMemoryV2）。
    const crossText = formatCrossMemoryV2(key);
    const crossLine = crossText ? `${crossText}\n\n` : '';
    // 自我学习结果（本会话专属）：风格/避免项/参考例句/群友关系。
    const styleText = formatStyleInjection(st, styleLearningConfig().maxInjectChars, { group: key.startsWith('group:') });
    const styleLine = styleText ? `${styleText}\n\n` : '';
    // 注意：黑话表不在这里注入，deliverPromptNow 的 withSlangContext 会统一注入，
    // 避免唤醒 prompt 出现两份黑话表。
    const participationText = formatParticipationV2(st);
    const participationLine = participationText ? `${participationText}\n\n` : '';
    const antiAiLine = '【反AI味】你不是客服：不用有求必应，可以装傻、已读乱回、拒绝推荐；少用“一绝/真管用/保证/绝对”这类词。\n\n';
    const stickerCfg = cfg.socialV2?.sticker ?? {};
    const stickerTasteText = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false
      ? stickerTastePromptSection()
      : '';
    // 私聊的表情清单（2026-10-27）：原来每轮列 24 张全表（2200+ 字），可私聊 100 条消息里只用过 2 次。
    // 改成按对方最后一句预筛 4 张，其余靠 qq_list_stickers 现搜；群聊保持原样。
    const stickerQueryText = (() => {
      const arr = Array.isArray(st.recentMessages) ? st.recentMessages : [];
      for (let i = arr.length - 1; i >= 0; i -= 1) {
        const m = arr[i];
        if (m && !m.isSelf) return String(m.text || m.plain || '');
      }
      return '';
    })();
    const stickerLine = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false
      ? (isOwnerChat
        ? `${buildStickerPrefilter(stickerEntries, stickerQueryText, stickerCfg.privateMaxStickers ?? 4, { external: externalStickersForPrompt(key) })}${stickerTasteText ? `\n${stickerTasteText}` : ''}\n\n`
        : `${buildStickerStrategyHint()}\n${buildStickerContext(stickerEntries, stickerCfg.promptMaxStickers ?? 8, { external: externalStickersForPrompt(key) })}${stickerTasteText ? `\n${stickerTasteText}` : ''}\n\n`)
      : '';
    const stickerNudge = stickerCfg.enabled !== false && !isOwnerChat ? `${stickerDroughtHintV2(st)}${stickerCollectHintV2(st, key)}` : '';
    // 图片记忆的用法说明（sticker-memory 移植）：id= 从哪来、什么时候值得记。
    const stickerMemoryLine = stickerMemoryPromptLine();
    // 热榜简报（hot-trends 移植）：后台抓的贴吧热议 + B站热门，只占一行。
    const hotTrendsLine = formatHotTrendsLineV2();
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 120000);
    const isGroupKey = key.startsWith('group:');
    const proactiveLine = isGroupKey
      ? '【积极性】不要习惯性潜水：群里有你能接的话题就主动参与，偶尔插一句别人的话题也很正常；只有确实没话可说、对方已明确结束、或长时间没人说话时才潜水。\n\n'
      : (isOwnerChat
        ? '【积极性】他在就好好聊，没话也不用硬撑。想到什么、看到有意思的、想跟他说句废话，都可以直接开口——跟他说话不用先掂量值不值得说。\n\n'
        : '【积极性】不要习惯性潜水：对方在的时候能接就接，偶尔也可以主动开个话题；但不必为了维持对话硬找话，没东西说时安静待着也正常。\n\n');
    // 私聊乒乓反射的解药：atReplyProbability 只管群聊被 @，私聊是「始终回复」，
    // 所以要单独给私聊一个「这轮可以只看不回」的随机标记，打断 H-B 严格交替。
    const skipLine = privateSkipLine({
      key,
      reason,
      // 会话级覆盖优先（wake.sessionSkipProbability["private:xxx"]），没配才回落到全局 privateSkipProbability。
      probability: skipProbabilityForSession(cfg.socialV2?.wake, key),
    });
    const replyTiming = replyTimingV2(st, key);
    // 私聊不报倒计时（2026-10-27）：原来会写「还差约 7 秒静默」，读起来像值班表。
    const replyLine = isOwnerChat
      ? `【回复节奏】先看消息，是问题就答；想等他补完一句，用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})，等够安静就立刻返回。不用掐秒表。\n\n`
      : `【首回复节奏】先处理已有消息，完整的问题及时回答。需要确认对方是否继续补充时，用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})；从最后来信计时，合批和读提示词的耗时也算，目前还差约 ${Math.ceil(replyTiming.remainingQuietMs / 1000)} 秒静默。已安静够久可直接回，工具也会立即返回并补上思考期间的新消息。只有明确没说完、你确实要等下文时，才用普通 messages 长等待。\n\n`;
    const preSleepLine = `【收尾与潜水】决定潜水收尾时，设置好下一次唤醒条件后直接结束回合，不要在回合里做长时间等待：桥接会在服务端等你这个会话安静 ${Math.round(preSleepMs / 1000)} 秒；这段时间有人发消息会自动取消潜水并把你叫回来。对方明确说“不聊了/晚安/下了/拜拜”等结束语时可直接收尾，不需要安静窗口。qq_wait_for_messages 只保留 purpose="reply" 的 5–10 秒短静默（判断对方是否说完），不再要求用 5 分钟长观察来换潜水资格。\n\n`;
    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
    const statusBits = [`未读 ${(st.unread || []).length} 条`];
    // 「最后一条是他发的」= 他那句还晾着。主动唤醒最容易犯的错就是绕开这句去翻旧话题，
    // 所以把状态直接写出来，别让模型自己推断。
    const lastAny = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && typeof m.isSelf === 'boolean');
    if (lastAny && !lastAny.isSelf) statusBits.push('他最后这句你还没接');
    if (lastMsg) statusBits.push(`最近一条来自 ${String(lastMsg.sender || '未知')}：${String(lastMsg.text || lastMsg.plain || '').slice(0, 30)}`);
    if (lastMsg && looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))) statusBits.push('对方可能没说完');
    if (lastAiMin != null && !isOwnerChat) statusBits.push(`你上次发言 ${lastAiMin} 分钟前`);
    const statusLine = `【此刻状态】${statusBits.join('；')}\n\n`;
    const wc = st.wakeConfig || {};
    const wcTr = wc.triggers || {};
    const wcMode = wc.mode === 'active' ? '活跃' : '潜水';
    const wcTime = wc.infinite ? '无限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未设时间');
    const wcTriggers = [];
    if (wcTr.atMention) wcTriggers.push('@');
    if (wcTr.nameMention) wcTriggers.push('名字');
    if (Array.isArray(wcTr.keywords) && wcTr.keywords.length) wcTriggers.push('关键词');
    if (wcTr.question) wcTriggers.push('提问');
    if (wcTr.poke) wcTriggers.push('拍一拍');
    if (Array.isArray(wcTr.speakerIds) && wcTr.speakerIds.length) wcTriggers.push(`指定成员(${wcTr.speakerIds.length}:${wcTr.speakerIds.join(',')})`);
    if (wcTr.anyMessage) wcTriggers.push('任意消息');
    if (Number(wcTr.probability) > 0) wcTriggers.push(`概率${wcTr.probability}`);
    // 【当前唤醒】是给模型看自己什么时候会被叫醒的运维信息；私聊里它既不拟人也不影响接话，去掉。
    const wakeLine = isOwnerChat ? '' : `【当前唤醒】${wcMode}，${wcTime}${wcTriggers.length ? `；触发：${wcTriggers.join('/')}` : ''}\n\n`;
    // 操作者预写的「初始提示词」（圈子主题/群内氛围等）：**只在首次唤醒**注入。
    // 放在最前面几段（角色/令牌之后）而不是末尾，是为了让它在长 prompt 里足够显眼；
    // 后续唤醒不再带它 —— 那时它已经在这条 DSH 会话的上下文里了。
    const initialPromptText = reason === 'bootstrap' ? formatInitialPromptV2(key) : '';
    const initialPromptLine = initialPromptText ? `${initialPromptText}\n\n` : '';
    // 上下文刚被压缩过：注入一次中文提示，避免模型对群友提“摘要/压缩/记不清”。
    // 长期记忆（进行中的话题/群友印象）每轮都从 state 重新注入，本身不受压缩影响。
    let compactionLine = '';
    if (compactionNotice) {
      if (opts.consumeCompactionNotice !== false) compactionNotices.delete(key);
      // 压缩后最容易被摘要语气带走的就是「自己原来怎么说话」，所以把最近几句原话捡回来当锚（2026-10-27）。
      const selfLines = (Array.isArray(st.recentMessages) ? st.recentMessages : [])
        .filter((m) => m && m.isSelf)
        .slice(-6)
        .map((m) => String(m.text || m.plain || '').trim())
        .filter(Boolean)
        .map((t) => (t.length > 40 ? `${t.slice(0, 40)}…` : t));
      // R8a 条件项（2026-10-27）：默认关闭，只在 owner 私聊且 config 显式开启时注入语感锚。
      const anchorEnabled = isOwnerChat && cfg.socialV2?.wake?.compactionAnchor === true;
      const anchorLine = anchorEnabled && selfLines.length
        ? `你最近说过的几句原话（照这个口气，别突然变客气或变长）：\n${selfLines.map((t) => `- ${t}`).join('\n')}\n\n`
        : '';
      compactionLine = `【上下文压缩】你早期的聊天记录被压缩成了摘要（旧消息看不到原文了）。不要提“压缩/摘要/上下文/记忆”，也不要解释自己忘了什么；顺着最近的消息自然聊，需要旧信息就调用 qq_get_recent 或 qq_memory_query。下面的长期记忆仍然有效，优先靠它接话。\n\n${anchorLine}`;
    }
    const dayLine = formatDayLineV2();
    const diaryText = formatDiaryLineV2(key);
    const diaryLine = diaryText ? `${diaryText}\n\n` : '';
    // 器官系统（2026-10-24）：心绪/画像/日记/日程按预算拼成一段；预演（qq_get_prompt）不写 trace。
    // previewOrgans：控制台的提示词预览/唤醒 dryRun 只读，不能顺手写会话索引或迁移旧日记。
    const organText = organs.buildInjection(key, { reason, trace: opts.traceOrgans !== false, preview: opts.previewOrgans === true });
    const organLine = organText ? `${organText}\n\n` : '';
    // 自动召回：只有「对方最后一句」和旧事确实对得上时才补 0–2 条；器官段已有的不重复。
    // 真投递时把命中写进 trace（type=recall），供事后回看阈值；预览不写。
    const autoRecall = formatAutoRecallV2(key, st, organText, reason);
    const autoRecallLine = autoRecall.text;
    if (autoRecall.text && opts.traceOrgans !== false && opts.previewOrgans !== true) {
      try { organs.recordRecall(key, { query: autoRecall.query, picked: autoRecall.picked }); } catch { /* 留痕失败不影响唤醒 */ }
    }
    // 器官工具的使用规则（2026-10-24）：只讲「怎么记」，不重复工具说明；器官关闭时不注入。
    const organRulesLine = organs.enabled
      ? '【记忆】长期记忆用器官工具：qq_write_diary（发生的事）、qq_portrait（对某人的观察）、qq_heart（自己的状态）、qq_schedule（自己要做的事）；短期话题/没说出口的话仍用 qq_memory_*。分工和边界见预设【记忆卫生】，这里不重复。想不起以前的事用 qq_memory_search 查，别编。\n\n'
      : '';
    // 刚到点的提醒：如果这轮是被别的原因唤醒的（比如对方正巧发消息、或另一个原因优先级更高），
    // 提醒内容也不能丢 —— 提醒只响一次，丢了就等于没设。这里作为一行附注塞进所有分支。
    let reminderLine = '';
    if (reason !== 'reminder') {
      try {
        const fresh = reminderStore.lastFired(key, 5 * 60 * 1000);
        if (fresh.length) {
          reminderLine = `【刚到点的提醒】${fresh.map((it) => it.text).join('；')}（顺手说一句就好，别像闹钟播报；确实没必要提就略过）\n\n`;
        }
      } catch { /* 提醒文件读不到不影响唤醒 */ }
    }
    // P1-2：上一回合忘了设唤醒条件时，不再单独开一个提醒 turn；把提醒挂到下一次真实唤醒里。
    let wakeReminderLine = '';
    if (wakeReminderNotices.has(key)) {
      if (opts.consumeWakeReminderNotice !== false) wakeReminderNotices.delete(key);
      wakeReminderLine = '【上次收尾漏了】上一回合结束时没有设置下一次唤醒条件。这次收尾顺手补上 qq_set_wake_config（或带 nextWake 的 qq_send_message），别让会话睡死。\n\n';
    }
    const topupQrLine = topupQrHintV2(key, st, reason);
    const base = roleLine + identityLine + tokenLine + topupQrLine + initialPromptLine + compactionLine + antiAiLine + proactiveLine + skipLine + stickerLine + stickerNudge + stickerMemoryLine + hotTrendsLine + replyLine + statusLine + dayLine + organLine + autoRecallLine + organRulesLine + wakeLine + reminderLine + wakeReminderLine + memoryLine + crossLine + diaryLine + styleLine + participationLine + preSleepLine;
    if (reason === 'bootstrap') {
      return `${base}【引导唤醒】你已接入 QQ 会话 ${key}。\n当前是二代仿真模式：你的文本输出不会自动发送到 QQ，所有发言必须通过工具完成。\n请先调用 qq_get_prompt 查看${cardPlan.inject && cardPlan.text ? '推荐值、可用工具和状态（角色卡已注入上文）' : '角色、推荐值、可用工具和状态'}；有待回应的消息先按首回复节奏处理，最后才用 qq_set_wake_config 设置你希望如何被唤醒。`;
    }
    if (reason === 'timeout') {
      return `${base}【唤醒】${key}\n原因：你设置的有限潜水时间已到；在你规定的时间内没有任何一项条件被触发，只是因为时间到了所以你被唤醒。\n你可以查看消息，或继续设置新的唤醒条件。`;
    }
    if (reason === 'replyCheck') {
      return `${base}【回复检查】${key}\n原因：你刚刚发送过消息，现在回来检查是否有人回复。\n已有回复时先看消息，需要短静默就用 qq_wait_for_messages(purpose="reply") 判断对方是否说完；如果没人回你，不用硬补一句，也不要为了等回复长轮询。想收尾就直接设置下一次唤醒并结束回合：桥接会在服务端等 ${Math.round(preSleepMs / 1000)} 秒安静窗口，期间有人说话会取消潜水并叫醒你。`;
    }
    if (reason === 'proactiveCheck') {
      const isGroup = key.startsWith('group:');
      const quietLine = isGroup
        ? '群里已经安静了一阵子，这次是你自己醒来看看有没有值得冒泡的。'
        : '你和对方已经有一阵没说话了，这次是你自己醒来看看有没有值得开口的。';
      let evidenceLine = '';
      try { evidenceLine = formatProactiveEvidenceV2(key); } catch { evidenceLine = ''; }
      const evidenceBlock = evidenceLine ? `${evidenceLine}\n` : '';
      const angleLine = isGroup
        ? '如果确实有值得说的（接上次没聊完的、群友可能关心的新事、刚冒出来的念头），就开口；没有就安静收尾（qq_mark_read 或 qq_set_wake_config）。'
        : (key === `private:${cfg.ownerQQ}`
          ? '想跟他说点什么（接着上次的线头、答应过的事、刚冒出来的念头、就是忽然想问他一句）就说；也确实没话说就安静收尾（qq_mark_read 或 qq_set_wake_config）。'
          : '如果确实有值得说的（接上次没聊完的线头、你答应过的事、刚冒出来的念头、真觉得有意思的东西），就开口；没有就安静收尾（qq_mark_read 或 qq_set_wake_config）。');
      if (key === `private:${cfg.ownerQQ}`) {
        return `${base}【主动机会】${key}\n${quietLine}\n${evidenceBlock}${angleLine}\n别为了刷存在感凑“在吗/吃了吗”；但也别因为“他没叫我”“怕打扰”就一直憋着——你是他这边的人，想说话不用先找理由。`;
      }
      return `${base}【主动机会】${key}\n${quietLine}\n${evidenceBlock}${angleLine}\n没有证据的"在吗/吃了吗/最近忙吗"比不说更糟——别为了刷存在感硬找话题；但真有东西想说的时候，别因为"没人叫我"就忍着。`;
    }
    if (reason === 'poke') {
      return `${base}【唤醒】${key}\n原因：有人拍了一拍（可能拍了你，也可能拍了别人）。\n先看未读/最近消息里的 [拍一拍] 事件：如果是拍你，可以自然回应一句，也可以用 qq_send_poke 回一个拍一拍；如果是拍别人，觉得有趣也可以接梗。除了回应，偶尔也可以主动戳一下正在聊的人/熟人，像真人手贱/提醒/逗一下，但别频繁。不想接就安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reason === 'reminder') {
      // 到点提醒：正文从 reminders.json 里取（刚触发的那几条）。
      let list = '';
      try {
        const fired = reminderStore.lastFired(key, 10 * 60 * 1000);
        list = fired.length
          ? fired.map((it) => `- ${it.text}`).join('\n')
          : '- （这条提醒的正文没取到，可以用 qq_list_reminders 看看）';
      } catch {
        list = '- （读取提醒失败，可以用 qq_list_reminders 看看）';
      }
      return `${base}【提醒到点】${key}\n原因：之前说好这个时间要提一件事。\n提醒内容：\n${list}\n这是「现在就说」的到点提醒：不要先跑 qq_wait_for_messages 的沉睡前观察，看一眼未读（qq_get_unread_messages）就可以用 qq_send_message 自然地把它说出口（别像闹钟播报，结合当前聊天氛围说）；如果已经没必要提了（对方自己说了、事情过去了），也可以不提，直接收尾（qq_mark_read 或 qq_set_wake_config）。这条提醒只会响这一次。`;
    }
    if (reason === 'scheduleDue') {
      return `${base}【日程到点】${key}\n原因：你自己排的计划到时间了。\n看看【日程】那几行现在方不方便去做；想现在就做/就想提一句，就自然地做；不方便、或者这会儿正聊着别的，也不用硬演——做完用 qq_schedule done 标掉，没做就留着或者标掉都行。`;
    }
    const refLine = '【引用：只在必要时用】只有你这条消息指向的人或消息并非最新一条别人的消息，或者你连续的几句话中不同消息指代的是不同的消息或人时，才用 qq_reply 或 qq_send_message 的 replyToMessageId 指向具体那条；其他情况不要引用，别让对方猜。';
    const closeLine = `你可以调用工具查看未读消息、人设、状态，自行决定是否发言；决定收尾时直接设置下一次唤醒并结束回合，服务端会替你等 ${Math.round(preSleepMs / 1000)} 秒安静窗口。`;
    if (!isGroupKey) {
      return `${base}【唤醒】${key}\n原因：${reason}\n【行动前】先看对方最后一句：他在等你的回应吗？说完了吗？你想接什么？\n不用为了维持对话硬找话；想接就接，想安静收尾就设置下一次唤醒后结束。\n${refLine}\n${closeLine}`;
    }
    return `${base}【唤醒】${key}\n原因：${reason}\n【行动前】先判断：群里在聊什么？热闹还是冷清？有没有人直接找你？对方说完了吗？你有没有真正想说的？\n如果群聊正热但没人叫你，可以插一句有趣的/相关的，插不上再看情况潜水；不要一上来就划走。\n${refLine}\n${closeLine}`;
  }

  // 保留给控制台/测试的兼容预览；正式收尾已改成把提醒并入下一次真实唤醒。
  function buildWakeReminderPromptV2(key) {
    const roleName = roleNameForConversation(key);
    const roleLine = roleName ? `【当前角色】${roleName}（完整角色卡请调用 qq_get_prompt 查看）\n\n` : '';
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 120000);
    return `${roleLine}${identityLine}${tokenLine}【提醒】你还没有完成回合收尾。请调用 qq_set_wake_config 设置下一次唤醒条件（例如继续潜水多久、@/名字/关键词/提问/概率/指定成员等），或者调用 qq_mark_read 表示你看过且决定不接。这是为了防止你忘记收尾后进入“永眠”。直接设置/收尾即可，不要再用 qq_wait_for_messages 做长观察；桥接会在服务端等 ${Math.round(preSleepMs / 1000)} 秒安静窗口，期间有人说话会取消潜水并叫醒你。`;
  }

  // 返回投递结果，供日程到点那条路做「确认/补投」判断（其余调用方照旧忽略返回值）：
  //   delivered=确实进了 DSH 回合；queued=进了 DSH 队列等恢复；busy/rate-limited=这次没送出去；
  //   rejected=下游明确拒绝；failed=抛错；skipped=模式/白名单/暂停导致不投。
  async function sendWakePromptV2(key, reason) {
    if (cfg.socialV2?.enabled === false) return { status: 'skipped', why: 'socialV2 已关闭' };
    if (currentMode !== 'reserved2' || socialV2.paused) return { status: 'skipped', why: '当前不在 reserved2 或已暂停' };
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return { status: 'skipped', why: '会话不在当前模式允许范围' };
    }
    const st = getSocialV2State(key);
    // 防重入：如果该会话已经有一个 DSH turn 在进行中（AI 正在思考/调用工具），
    // 或已有排队/在途 prompt，则不再投递新的候选唤醒，避免“思维链进行中又塞入一个 question 唤醒”。
    if (isConversationBusyV2(key, st)) {
      if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
      const seq = st.lastUnreadSeq || 0;
      if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
        st.pendingWakeReasons.push({ reason, seq });
        // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
        if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
      }
      log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}，原因=${busyReasonV2(key, st)}）`);
      return { status: 'busy', busyReason: busyReasonV2(key, st) };
    }
    // 唤醒频率硬限制：超限则**延后重试**，不能直接丢弃。直接 return 的后果：
    //   · timeout 唤醒时 setupSleepTimerV2 已经清空 sleepTimer，丢弃后这个会话会停在
    //     「infinite=false、sleepUntil 已过期、没有任何定时器」的静默态，除非重启或
    //     主动机会兜底（默认 30~90 分钟）才可能恢复；
    //   · @/提问被丢弃则要等下一条消息才可能再唤醒。
    // 重试仍然遵守限频（等到窗口腾出位置），只是把「这一枪」补回来。
    const now = Date.now();
    const maxPerMinute = Number(cfg.socialV2?.wake?.maxWakePerMinute) || 0;
    const maxPerHour = Number(cfg.socialV2?.wake?.maxWakePerHour) || 0;
    const recentMinute = (st.wakeTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.wakeTimes || []).filter((t) => now - t < 3600000).length;
    if ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour)) {
      let retryAfterMs = 0;
      if (maxPerMinute > 0 && recentMinute >= maxPerMinute) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 60000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 60000 - (now - times[0]) + 500);
      }
      if (maxPerHour > 0 && recentHour >= maxPerHour) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 3600000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 3600000 - (now - times[0]) + 500);
      }
      // 每次只等一小段（最长 60s）：小时级限频不会一次性睡满一小时而错过中途可用的窗口。
      const waitMs = Math.min(60000, Math.max(1000, Math.round(retryAfterMs) || 5000));
      // scheduleDue 不在这里自留重试：日程的重试归 runOrganDueTick 管（它每 60s 重扫一次，
      // 并且会在真正投递成功后写回「已提醒」）。两边都重试会让同一条日程被叫醒两次，
      // 而且这条定时器路径拿不到 dueState，投递完也没人回写。
      if (reason !== 'scheduleDue' && !st.rateLimitRetryTimer) {
        st.rateLimitRetryTimer = setTimeout(() => {
          st.rateLimitRetryTimer = null;
          // 消息类原因在重试前再确认一次：等待窗口里消息可能已被别的回合处理掉，
          // 没必要为一条已经处理过的消息再唤醒一次（定时器类原因与未读无关，不检查）。
          if (!isTimerWakeReason(reason) && !(Array.isArray(st.unread) && st.unread.length > 0)) {
            log(`[reserved2] 限频重试前发现未读已清空，跳过 ${key}（${reason}）`);
            return;
          }
          void sendWakePromptV2(key, reason).catch((error) => log(`[reserved2] 限频重试唤醒异常 ${key}:`, error?.message ?? error));
        }, waitMs);
        st.rateLimitRetryTimer.unref?.();
      }
      log(`[reserved2] 唤醒频率超限，${Math.round(waitMs / 1000)}s 后重试 ${key}（${reason}）`);
      return { status: 'rate-limited', waitMs };
    }
    // Only a real new wake resets observation; skipped/busy candidates must
    // preserve the current turn's progress through its required wait window.
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    cancelReplyCheckV2(key); // 本次唤醒已接管，清理仍在排队的回复检查
    const wakeTime = now;
    st.wakeTimes.push(wakeTime);
    if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
    // 无论提前唤醒还是超时唤醒，都清理有限潜水定时器与 sleepUntil，避免状态残留/重复唤醒
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = now;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    st.lastWakeReason = reason;
    saveSocialV2State();
    // 真正投递前 deliverPromptNow 会在 ensureSession 之后重建一次（那时 sessionId/令牌才是最终的），
    // 这里只用于 DSH 离线时的入队文本，不能提前消费压缩提示。
    const promptText = buildWakePromptV2(key, reason, { consumeCompactionNotice: false, consumeWakeReminderNotice: false, traceOrgans: false });
    log(`[reserved2] 唤醒 ${key}（${reason}）`);
    const rollbackWakeTime = () => {
      const idx = st.wakeTimes.lastIndexOf(wakeTime);
      if (idx >= 0) st.wakeTimes.splice(idx, 1);
      saveSocialV2State();
    };
    try {
      pendingWakeKeys.add(key);
      armPendingWakeLease(key);
      const result = await deliverPrompt(key, promptText, { wakeReason: reason });
      const restoreFiniteSleep = () => {
        if (hadFiniteSleep) {
          st.wakeConfig.sleepUntil = prevSleepUntil;
          st.wakeConfig.infinite = false;
          saveSocialV2State();
          setupSleepTimerV2(key);
        }
      };
      if (result && result.ok === false) {
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
        rollbackWakeTime();
        restoreFiniteSleep();
        log(`[reserved2] 唤醒投递被拒 ${key}: ${result.error || '未知错误'}`);
        return { status: 'rejected', error: result.error || '未知错误' };
      }
      if (result && result.queued === true) {
        // 入队而非真正在途：保留 pendingWakeKeys，等 DSH 恢复后真正投递的 turn/end 再触发收尾保护；
        // 不能在这里删除，否则补投的唤醒回合会丢失“未设置唤醒配置”的安全兜底。
        log(`[reserved2] 唤醒已入队 ${key}（${reason}），等待 DSH 恢复后补投`);
        return { status: 'queued' };
      }
      return { status: 'delivered' };
    } catch (error) {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      rollbackWakeTime();
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        saveSocialV2State();
        setupSleepTimerV2(key);
      }
      log(`[reserved2] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
      return { status: 'failed', error: error?.message ?? String(error) };
    }
  }

  function cancelReplyCheckV2(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.replyCheckTimer) return;
    clearTimeout(st.replyCheckTimer);
    st.replyCheckTimer = null;
  }

  function scheduleReplyCheckV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    const st = getSocialV2State(key);
    // 已有真实唤醒/有限睡眠/回复检查在排队时不再重复安排，避免 AI 被连环唤醒。
    if (st.pendingWakeTimer || st.sleepTimer || st.replyCheckTimer) return;
    let delay = Math.max(1000, Number(cfg.socialV2?.autoReplyCheckMs) || 30000);
    // P1-2：连续对话里 30 秒足够；已经安静一阵就别再固定 30 秒后追一发，给足对方打字时间。
    const idleMs = Date.now() - (Number(st.lastIncomingAt) || 0);
    if (idleMs > 10 * 60 * 1000) delay = Math.max(delay, 60000);
    else if (idleMs > 2 * 60 * 1000) delay = Math.max(delay, 45000);
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const recentSelf = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 15000);
    const askedQuestion = recentSelf.some((m) => /[?？吗呢怎么有没有能不能]/.test(String(m.text || m.plain || '')));
    if (askedQuestion) delay = Math.round(delay * 1.5);
    if (recentSelf.length >= 3) delay = Math.round(delay * 1.3);
    st.replyCheckTimer = setTimeout(() => {
      st.replyCheckTimer = null;
      void sendWakePromptV2(key, 'replyCheck').catch((error) => log(`[reserved2] replyCheck 唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.replyCheckTimer.unref?.();
    log(`[reserved2] 已安排回复检查唤醒 ${key}，${Math.round(delay / 1000)}s 后检查`);
  }

  /** 会话此刻算忙的具体原因（只用于日志，避免排查时只能反复重启加猜）。 */
  function busyReasonV2(key, st) {
    if (st?.pendingWakeTimer) return 'pendingWakeTimer';
    if (pendingWakeKeys.has(key)) return 'pendingWakeKey';
    const q = promptQueues.get(key);
    if (q?.running) return 'promptRunning';
    if (q && q.queue.length > 0) return 'promptQueued';
    const sid = state.sessions[key];
    if (sid) {
      const startedAt = Number(v2TurnStartAt.get(sid));
      if (Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < TURN_BUSY_LEASE_MS) return 'turn';
    }
    return 'unknown';
  }

  function isConversationBusyV2(key, st) {
    if (st && st.pendingWakeTimer) return true;
    if (pendingWakeKeys.has(key)) return true;
    const q = promptQueues.get(key);
    if (q && (q.running || q.queue.length > 0)) return true;
    const sid = state.sessions[key];
    if (!sid) return false;
    // 回合只按「起始时间 + 租约」判忙，**不再**只看 Map 里有没有键：
    //   · 有 collector 但没起始时间（杂散事件重建出来的）→ 无法证明还活着，不判忙；
    //   · 起始时间超过租约（turn/end 丢了 / DSH 重启把回合丢了）→ 不判忙；
    // collector 保留，所以万一回合其实还活着，它的回复仍会被 flush，只是允许新唤醒排队。
    const startedAt = Number(v2TurnStartAt.get(sid));
    const hasTurn = Number.isFinite(startedAt) && startedAt > 0;
    const collector = collectors.has(sid);
    if (!hasTurn) return false;
    if (Date.now() - startedAt < TURN_BUSY_LEASE_MS) return true;
    if (collector && !turnLeaseNoted.has(sid)) {
      turnLeaseNoted.add(sid);
      log(`[reserved2] 回合判忙租约已过期（${sid}，起始 ${Math.round((Date.now() - startedAt) / 60000)} 分钟前），解除忙碌；collector 保留，迟到回复仍会 flush`);
    }
    return false;
  }

  const WAKE_PRIORITY = {
    private: 100,
    reminder: 95,
    atMention: 90,
    scheduleDue: 85,
    question: 80,
    speaker: 75,
    nameMention: 70,
    keyword: 60,
    anyMessage: 50,
    replyCheck: 40,
    timeout: 30,
    proactiveCheck: 20
  };

  // 唤醒原因可能带子类型（如 keyword:小鲸鱼、speaker:昵称），取冒号前的基名计算优先级。
  function wakePriorityV2(reason) {
    const base = String(reason ?? '').split(':')[0];
    return WAKE_PRIORITY[base] ?? 0;
  }

  // 与「未读消息」无关的唤醒原因（定时器/引导）。这些原因在会话繁忙时被暂存后，
  // 不能用「unread 里还有没有对应 seq」来判断是否还要补发 —— 那一轮很可能已经把
  // 未读全部标读了，结果就是 timeout 定时器被静默丢掉、会话停在无定时器的静默态。
  // scheduleDue 也必须在这里：日程到点同样与未读水位无关，按消息类补发会被水位判成「已处理」。
  const TIMER_WAKE_REASONS = new Set(['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin', 'reminder', 'scheduleDue']);
  function isTimerWakeReason(reason) {
    return TIMER_WAKE_REASONS.has(String(reason ?? '').split(':')[0]);
  }

  // 到点提醒的扫描：到点就投递一次 reminder 唤醒。
  // 走 sendWakePromptV2 是为了白拿它的繁忙暂存 / 限频重试 / 未读快照逻辑。
  function publicReminder(item) {
    return {
      id: item.id,
      text: item.text,
      dueAt: item.dueAt,
      dueText: new Date(Number(item.dueAt)).toLocaleString('zh-CN'),
      inMs: Math.max(0, Number(item.dueAt) - Date.now())
    };
  }

  // 提醒到点但会话正忙：别只丢进 pendingWakeReasons 等回合结束补发 —— 那条路依赖 turn/end
  // 事件，事件丢一次（或本轮没走到收尾）就会一直挂到 30 分钟租约过期。这里改成「不标记已触发」，
  // 让下一轮 30 秒的 tick 再试，真正空闲了立刻响；忍太久（30 分钟）就放弃并记一条。
  const REMINDER_BUSY_MAX_WAIT_MS = 30 * 60 * 1000;
  const reminderBusyNoted = new Set();

  function runReminderTick(now = Date.now()) {
    if (cfg.socialV2?.enabled === false || socialV2.paused || currentMode !== 'reserved2' || !dshReady) return;
    let due = [];
    try {
      due = reminderStore.due(now);
    } catch (error) {
      log('读取提醒失败:', error?.message ?? error);
      return;
    }
    for (const item of due) {
      // 会话已不在白名单 / 已切模式：直接标记掉，别每轮重试。
      if (!isSessionAllowedInCurrentMode(item.key)) {
        reminderStore.markFired(item.id, now);
        reminderBusyNoted.delete(item.id);
        log(`提醒跳过（会话不在当前模式允许范围）: ${item.key} ${item.text}`);
        continue;
      }
      const st = getSocialV2State(item.key);
      if (isConversationBusyV2(item.key, st)) {
        const waited = now - Number(item.dueAt);
        if (waited < REMINDER_BUSY_MAX_WAIT_MS) {
          if (!reminderBusyNoted.has(item.id)) {
            reminderBusyNoted.add(item.id);
            log(`提醒到点但会话正忙，稍后重试: ${item.key} ${item.text}`);
          }
          continue;
        }
        reminderStore.markFired(item.id, now);
        reminderBusyNoted.delete(item.id);
        log(`提醒放弃（会话持续繁忙超过 ${Math.round(REMINDER_BUSY_MAX_WAIT_MS / 60000)} 分钟）: ${item.key} ${item.text}`);
        continue;
      }
      reminderBusyNoted.delete(item.id);
      reminderStore.markFired(item.id, now);
      log(`提醒到点: ${item.key} ${item.text}`);
      void sendWakePromptV2(item.key, 'reminder').catch((error) => log('提醒唤醒异常:', error?.message ?? error));
    }
  }

  // ── 日程到点（R3）────────────────────────────────────────────────────
  // 和「提醒到点」同一套可靠性思路：
  //   · 扫描本身不写「已提醒」，只有下游确认收下（delivered）才写 notifiedAt；
  //   · 会话忙 / 限频：不推进状态，60 秒后下一轮再试；
  //   · 结果未知（入队了但没证据）：先等 5 分钟找「回合已开始 / 已经说过话」的证据，再决定补不补；
  //   · 超窗（>2 分钟）或超补投窗口（>30 分钟）转「待评估」，不在错的时间点按「现在该做」叫醒。
  const ORGAN_DUE_UNKNOWN_WAIT_MS = 5 * 60 * 1000;
  const organDueNoted = new Set();
  const organDueDeferredNoted = new Set();

  /** 自主日程共用会话的主动时段/暂停策略；没配窗口时退回旧的 8:00-23:00 口径。
   *  用户明确预约的提醒走 reminders（runReminderTick），语义独立，不受这里限制。 */
  function scheduleDueAllowedNow(key, now = Date.now()) {
    const plan = proactivePlanV2(key);
    if (Array.isArray(plan.windows) && plan.windows.length) return isInProactiveWindow(now, plan.windows);
    const hour = new Date(now).getHours();
    return hour >= 8 && hour < 23;
  }

  /** 下游到底收没收到：看这条日程被尝试投递之后，会话有没有真的开始回合 / 真的说过话。 */
  function scheduleDueHasEvidence(key, st, item) {
    const since = Number(item.attemptAt) || 0;
    if (!since) return false;
    const sid = state.sessions[key];
    const startedAt = sid ? Number(v2TurnStartAt.get(sid)) : 0;
    if (Number.isFinite(startedAt) && startedAt >= since) return true;
    if (Number(st.lastAiReplyAt) >= since) return true;
    return false;
  }

  async function deliverScheduleDueFor(key, source = 'tick', now = Date.now()) {
    if (!organs.enabled) return { status: 'disabled' };
    const st = getSocialV2State(key);
    const scan = organs.dueScan(key, new Date(now));
    // 超窗 / 超补投窗口 / 连续失败：转「待评估」，不补发历史行动，细节留给下一次注入。
    if (scan.late.length) {
      const ids = scan.late.map((item) => item.id);
      organs.markDueMissed(key, ids, new Date(now), scan.late[0].why || '超过窗口');
      log(`[organs] 日程转待评估（${key}）：${scan.late.map((item) => `${item.at} ${item.what}（${item.why}）`).join('；')}`);
    }
    let candidates = [...scan.due, ...scan.pending].filter(Boolean);
    // 结果未知的条目：5 分钟内先等证据，别「可能已经说过了」又补一刀。
    const unknown = candidates.filter((item) => item.state === 'unknown');
    if (unknown.length) {
      const settled = [];
      const retry = [];
      for (const item of unknown) {
        const waited = now - (Number(item.attemptAt) || 0);
        if (waited < ORGAN_DUE_UNKNOWN_WAIT_MS) continue;      // 还在等证据
        if (scheduleDueHasEvidence(key, st, item)) settled.push(item);
        else retry.push(item);
      }
      if (settled.length) {
        organs.markDueDelivered(key, settled.map((item) => item.id), new Date(now));
        log(`[organs] 日程投递对上了回合证据，确认已提醒（${key}）：${settled.map((item) => item.what).join('；')}`);
      }
      for (const item of retry) organs.markDueFailed(key, [item.id], new Date(now), '投递结果未知且无回合证据');
      if (retry.length) log(`[organs] 日程投递结果未知且找不到回合证据，转失败待重试（${key}）：${retry.map((item) => item.what).join('；')}`);
      candidates = candidates.filter((item) => item.state !== 'unknown');
    }
    if (!candidates.length) return { status: 'idle' };
    if (!scheduleDueAllowedNow(key, now)) {
      // 时段外（半夜/暂停）：只报告「发现到点」，不登记尝试、更不叫醒。
      // 不写状态是故意的：条目 at 本身就在磁盘上，进程重启也不会丢；等下一个允许时段
      // 再扫时，超出捕获窗口的自然转「待评估」，不在错的时间点按「现在该做」演一遍。
      if (!organDueDeferredNoted.has(key)) {
        organDueDeferredNoted.add(key);
        log(`[organs] 日程到点但不在允许时段，先不叫（${key}）：${candidates.map((item) => item.what).join('；')}`);
      }
      return { status: 'deferred' };
    }
    if (isConversationBusyV2(key, st)) {
      if (!organDueNoted.has(key)) {
        organDueNoted.add(key);
        log(`[organs] 日程到点但会话正忙，稍后重试（${key}，原因=${busyReasonV2(key, st)}）`);
      }
      return { status: 'busy' };
    }
    organDueNoted.delete(key);
    organDueDeferredNoted.delete(key);
    const ids = candidates.map((item) => item.id);
    // 只给「第一次尝试」的条目记 attempt；已经在 pending 里的沿用原记录，避免把 attempts 烧光。
    const freshIds = candidates.filter((item) => item.state !== 'pending').map((item) => item.id);
    if (freshIds.length) organs.markDueAttempt(key, freshIds, new Date(now));
    log(`[organs] 日程到点唤醒 ${key}（${source}）：${candidates.map((item) => `${item.at} ${item.what}`).join('；')}`);
    const res = await sendWakePromptV2(key, 'scheduleDue');
    const status = String(res?.status || 'unknown');
    if (status === 'delivered') organs.markDueDelivered(key, ids, new Date(now));
    else if (status === 'queued') organs.markDueUnknown(key, ids, new Date(now));
    else if (status === 'rejected' || status === 'failed') {
      organs.markDueFailed(key, ids, new Date(now), res?.error || status);
      log(`[organs] 日程唤醒投递失败（${key}）：${res?.error || status}`);
    } else {
      // busy / rate-limited / skipped：这次根本没送出去，撤回 attempt，保持待投。
      if (freshIds.length) organs.markDueRetry(key, freshIds);
      log(`[organs] 日程唤醒这次没送出去（${key} / ${status}），保持待投`);
    }
    return { status, ids };
  }

  /** 每分钟一轮：只处理当前模式允许的会话；单个会话出错不影响其它会话。 */
  async function runOrganDueTick(now = Date.now()) {
    if (!organs.enabled) return;
    if (cfg.socialV2?.enabled === false || socialV2.paused || currentMode !== 'reserved2') return;
    let keys = [];
    try {
      keys = organs.keys();
    } catch (error) {
      log('[organs] 日程扫描列会话失败：', error?.message ?? error);
      return;
    }
    for (const key of keys) {
      if (!isSessionAllowedInCurrentMode(key)) continue;
      try {
        await deliverScheduleDueFor(key, 'tick', now);
      } catch (error) {
        log('[organs] 日程到点扫描异常：', error?.message ?? error);
      }
    }
  }

  function scheduleWakeV2(key, reason) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused) return;
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过计划唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    const st = getSocialV2State(key);
    cancelReplyCheckV2(key); // 真实唤醒（包括合并/繁忙暂存）已接管；普通入库消息不取消检查。
    if (st.pendingWakeTimer) {
      // 合并窗口内已有待发送唤醒：按优先级升级最终原因，避免先概率后 @ 却仍按概率唤醒。
      const cur = st.pendingWakeReason || reason;
      if (wakePriorityV2(reason) > wakePriorityV2(cur)) {
        st.pendingWakeReason = reason;
        log(`[reserved2] 合并窗口内升级唤醒原因 ${key}: ${cur} -> ${reason}`);
      }
      return;
    }
    if (isConversationBusyV2(key, st)) {
      if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
      const seq = st.lastUnreadSeq || 0;
      if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
        st.pendingWakeReasons.push({ reason, seq });
        // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
        if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
      }
      log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}，原因=${busyReasonV2(key, st)}）`);
      return;
    }
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.pendingWakeReason = reason;
    const batchMs = Math.max(1000, Number(st.wakeConfig?.batchWindowMs) || 8000);
    st.pendingWakeTimer = setTimeout(() => {
      st.pendingWakeTimer = null;
      const finalReason = st.pendingWakeReason || reason;
      st.pendingWakeReason = null;
      void sendWakePromptV2(key, finalReason).catch((error) => log(`[reserved2] 计划唤醒异常 ${key}:`, error?.message ?? error));
    }, batchMs);
    // 与其它 per-conversation 定时器保持一致：别让一个待唤醒定时器把进程钉住不退出。
    st.pendingWakeTimer.unref?.();
    log(`[reserved2] 计划唤醒 ${key}（${reason}），${Math.round(batchMs / 1000)}s 后发送`);
  }

  /**
   * 回合结束后补发「繁忙期间暂存」的唤醒原因。
   *
   * 两类原因必须分开处理：
   *   · 消息类（@/关键词/提问/私聊/拍一拍…）只有在那条消息还没被本回合处理掉时才补发
   *     （unread 里还能找到它的 seq）；
   *   · 定时器类（timeout/replyCheck/proactiveCheck/bootstrap/admin）与未读水位无关：
   *     那一轮很可能已经把未读全部标读，用 unread 判断会让「到点唤醒」被静默吞掉 ——
   *     timeout 时 sleepTimer 已被清空，结果是会话停在「sleepUntil 已过期、无任何定时器」。
   */
  function replayPendingWakeReasonsV2(key) {
    const st = getSocialV2State(key);
    if (!Array.isArray(st.pendingWakeReasons) || !st.pendingWakeReasons.length) return null;
    // FIX(2026-10-20)：原来每个回合结束只 shift 一条暂存原因，而且消息类还要求「unread 里仍然找得到 seq」
    // 才补发 —— 模型在本回合里一 mark_read，这条唤醒就被静默丢掉，用户的消息就此石沉大海。
    // 现在：整队排空；消息类按 seq 水位补一次（已经读过也补），多条合并成一次唤醒；定时器类照旧。
    const items = st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length);
    let timerAction = null;
    let msgReason = null;
    let msgSeq = 0;
    let msgCount = 0;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (isTimerWakeReason(item.reason)) {
        if (item.reason === 'timeout') {
          log(`[reserved2] ${key} 补收繁忙期间到期的潜水定时器`);
          setupSleepTimerV2(key);
          timerAction = { reason: item.reason, action: 'timer' };
        } else if (item.reason === 'replyCheck') {
          log(`[reserved2] ${key} 补排繁忙期间的回复检查`);
          scheduleReplyCheckV2(key);
          timerAction = { reason: item.reason, action: 'timer' };
        } else if (item.reason === 'proactiveCheck') {
          log(`[reserved2] ${key} 繁忙期间的主动机会已过期，跳过补发`);
        } else if (item.reason === 'scheduleDue') {
          // 不按「原因」重放一条通用提示：重新扫一次日程，只有还没被确认的条目才补投。
          log(`[reserved2] ${key} 补投繁忙期间到点的日程`);
          void deliverScheduleDueFor(key, 'replay').catch((error) => log('[organs] 日程补投异常：', error?.message ?? error));
          timerAction = { reason: item.reason, action: 'organ-due' };
        } else {
          log(`[reserved2] ${key} 补发繁忙期间积压的唤醒：${item.reason}`);
          scheduleWakeV2(key, item.reason);
          timerAction = { reason: item.reason, action: 'timer' };
        }
        continue;
      }
      msgCount += 1;
      const seq = Number(item.seq) || 0;
      if (seq >= msgSeq) {
        msgSeq = seq;
        msgReason = item.reason;
      }
    }
    if (msgReason) {
      const water = Number(st.pendingWakeReplayedSeqV2) || 0;
      if (msgSeq > water) {
        st.pendingWakeReplayedSeqV2 = msgSeq;
        log(`[reserved2] ${key} 补发繁忙期间积压的唤醒：${msgReason}@seq${msgSeq}（合并 ${msgCount} 条，上次水位 ${water}）`);
        scheduleWakeV2(key, msgReason);
        return { reason: msgReason, action: 'replayed' };
      }
      log(`[reserved2] ${key} 繁忙期间唤醒 ${msgReason}@seq${msgSeq} 已由后续回合处理（水位 ${water}），跳过补发`);
      return { reason: msgReason, action: 'skipped' };
    }
    return timerAction;
  }
  function setupSleepTimerV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    cancelReplyCheckV2(key); // 有限睡眠配置已接管，取消回复检查
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (socialV2.paused) return;
    const wc = st.wakeConfig;
    if (!wc || wc.infinite || !wc.sleepUntil) return;
    const until = Date.parse(wc.sleepUntil);
    if (!Number.isFinite(until)) return;
    const delay = until - Date.now();
    if (delay <= 0) {
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
      return;
    }
    // Node setTimeout 超过 2^31-1ms 会按 1ms 触发；远未来定时器先等一小段后重新续期，
    // 而不是提前唤醒。这里刻意用 100 秒级的小步长（而不是 24 天的上限）：
    // 每次续期都会用 Date.now() 重新算剩余时间，系统时钟被校正/跳变时能很快纠正过来。
    const MAX_TIMEOUT_MS = 100009;
    if (delay > MAX_TIMEOUT_MS) {
      st.sleepTimer = setTimeout(() => {
        st.sleepTimer = null;
        setupSleepTimerV2(key);
      }, MAX_TIMEOUT_MS);
      st.sleepTimer.unref?.();
      log(`[reserved2] 设置远未来有限潜水定时器 ${key}，首段 ${Math.round(MAX_TIMEOUT_MS / 1000)} 秒后续期`);
      return;
    }
    st.sleepTimer = setTimeout(() => {
      st.sleepTimer = null;
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.sleepTimer.unref?.();
    log(`[reserved2] 设置有限潜水定时器 ${key}，剩余 ${Math.round(delay / 1000)}s`);
  }

  function cancelProactiveCheckV2(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.proactiveTimer) return;
    clearTimeout(st.proactiveTimer);
    st.proactiveTimer = null;
  }

  // 主动起话的按会话计划：全局 proactive 参数打底，sessionOverrides 里的同名字段覆盖。
  // 典型用法：只有周末才拿到手机的联系人（高三住校），只在周末白天给主动机会；
  // 工作日、深夜和上课时间连检查都不排（windows 的时区口径见 src/proactive-plan.mjs）。
  function proactivePlanV2(key) {
    const p = cfg.socialV2?.proactive ?? {};
    const overrides = p.sessionOverrides && typeof p.sessionOverrides === 'object' && !Array.isArray(p.sessionOverrides)
      ? p.sessionOverrides
      : {};
    const ov = overrides[canonicalV2Key(key) || key];
    const pick = ov && typeof ov === 'object'
      ? (name) => (ov[name] !== undefined ? ov[name] : p[name])
      : (name) => p[name];
    const num = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const minMs = Math.max(10 * 60 * 1000, num(pick('checkIntervalMinMs'), 30 * 60 * 1000));
    return {
      enabled: pick('enabled') !== false,
      checkIntervalMinMs: minMs,
      checkIntervalMaxMs: Math.max(minMs, num(pick('checkIntervalMaxMs'), 90 * 60 * 1000)),
      idleThresholdMs: num(pick('idleThresholdMs'), 15 * 60 * 1000),
      probability: Math.min(1, Math.max(0, num(pick('probability'), 0.4))),
      maxPerDay: Math.max(0, Math.round(num(pick('maxPerDay'), 3))),
      ownerMaxPerDay: Math.max(0, Math.round(num(pick('ownerMaxPerDay'), 5))),
      // 两次主动开口之间至少隔多久：防止一个较宽的窗口里连着打扰两次。
      minGapMs: num(pick('minGapMs'), 0),
      windows: parseProactiveWindows(pick('windows')),
    };
  }

  // 「主动检查」和「真的开口」是两回事（R8）：
  //   proactiveWakeTimes 记的是到点叫醒次数（配额按它算，暂时不改上限）；
  //   proactiveSpeakTimes 记的是叫醒之后**真的说了话**的次数。
  // 判定：叫醒后中间没有新的入站消息就发出了消息 = 自己开口；如果中间他先说话了，那是回应。
  function noteProactiveSpeakV2(st, at = Date.now()) {
    const since = Number(st.proactivePendingWakeAt) || 0;
    if (!since) return false;
    st.proactivePendingWakeAt = 0;
    if (Number(st.lastIncomingAt) >= since) return false;
    if (!Array.isArray(st.proactiveSpeakTimes)) st.proactiveSpeakTimes = [];
    st.proactiveSpeakTimes.push(at);
    if (st.proactiveSpeakTimes.length > 200) st.proactiveSpeakTimes = st.proactiveSpeakTimes.slice(-200);
    return true;
  }

  function proactiveSpeakCountV2(st, now = Date.now()) {
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const times = (Array.isArray(st.proactiveSpeakTimes) ? st.proactiveSpeakTimes : [])
      .filter((t) => Number.isFinite(t) && t >= dayStart.getTime());
    st.proactiveSpeakTimes = times;
    return times.length;
  }

  function proactiveQuotaV2(key, st, plan) {
    const base = Math.max(0, Math.round(Number(plan.maxPerDay ?? 3)));
    const ownerMax = Math.max(base, Math.round(Number(plan.ownerMaxPerDay ?? 5)));
    const max = key === `private:${cfg.ownerQQ}`
      ? (base === 0 ? 0 : Math.max(base, ownerMax))
      : base;
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const times = (Array.isArray(st.proactiveWakeTimes) ? st.proactiveWakeTimes : [])
      .filter((t) => Number.isFinite(t) && t >= dayStart.getTime());
    st.proactiveWakeTimes = times;
    return { used: times.length, max, left: max === 0 || times.length < max };
  }

  // 主动性改造（2026-10-24）：服务器不再用随机数决定「要不要起话」。
  // 它只在合适的时候叫醒 agent，并把这些事实摊开——说还是不说，由 agent 自己判断。
  function formatProactiveEvidenceV2(key) {
    const st = getSocialV2State(key);
    const now = Date.now();
    const plan = proactivePlanV2(key);
    const quota = proactiveQuotaV2(key, st, plan);
    const fmt = (ts, fallback) => {
      if (!ts) return fallback;
      const d = new Date(Number(ts));
      return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}（${Math.max(0, Math.round((now - Number(ts)) / 60000))} 分钟前）`;
    };
    const unread = Array.isArray(st.unread) ? st.unread.length : 0;
    const thoughts = Array.isArray(st.pendingThoughts)
      ? st.pendingThoughts
        .filter((t) => t && (!t.expiresAt || now < Number(t.expiresAt)))
        .slice(0, 3)
        .map((t) => String(t.text ?? '').trim())
        .filter(Boolean)
      : [];
    const lines = [
      `- 他最后一次说话：${fmt(st.lastIncomingAt, '（没有记录）')}`,
      `- 你最后一次说话：${fmt(st.lastAiReplyAt, '（没有记录）')}`,
      `- 当前未读：${unread} 条`,
    ];
    // 私聊不给「配额审计」（2026-10-27）：叫醒 N/M、开口 0 次这种数字只会让模型开始算绩效。
    if (key !== `private:${cfg.ownerQQ}`) {
      lines.push(`- 今天主动机会：已叫醒 ${quota.used}/${quota.max} 次（叫醒只是检查，说不说由你决定），其中真的开口 ${proactiveSpeakCountV2(st, now)} 次`);
    }
    if (thoughts.length) lines.push(`- 你之前攒着想说的：${thoughts.map((t) => `「${truncateText(t, 60)}」`).join('；')}`);
    // 标题只在 owner 私聊改（2026-10-27）：「事实」像审计报告；其余会话保持原样。
    return key === `private:${cfg.ownerQQ}` ? `【最近】\n${lines.join('\n')}` : `【事实】\n${lines.join('\n')}`;
  }

  function scheduleProactiveCheckV2(key) {
    const plan = proactivePlanV2(key);
    if (!plan.enabled) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    if (st.proactiveTimer) return;
    let delay = planProactiveDelay(Date.now(), plan.windows, {
      minMs: plan.checkIntervalMinMs,
      maxMs: plan.checkIntervalMaxMs,
    });
    // P1-5：配额按自然日算；今天已经用完就不要再空转，直接排到明天
    // （配了窗口的会话，明天那一次检查自然会再被推到允许的时段）。
    const quota = proactiveQuotaV2(key, st, plan);
    if (!quota.left) {
      const tomorrow = new Date();
      tomorrow.setHours(24, 0, 0, 0);
      delay = Math.max(60 * 1000, tomorrow.getTime() - Date.now() + 60 * 1000);
      log(`[reserved2] 主动起话配额已满（今日 ${quota.used}/${quota.max}）${key}，下次检查改到明天`);
    } else if (plan.windows.length) {
      log(`[reserved2] 已安排主动机会检查 ${key}，约 ${Math.round(delay / 60000)}min 后（按 ${plan.windows.length} 个时段窗口）`);
    } else {
      log(`[reserved2] 已安排主动机会检查 ${key}，约 ${Math.round(delay / 60000)}min 后`);
    }
    st.proactiveTimer = setTimeout(() => {
      st.proactiveTimer = null;
      // 时段外（深夜/工作日）到期：这一轮不算数，直接按窗口重排。
      if (!isInProactiveWindow(Date.now(), plan.windows)) {
        scheduleProactiveCheckV2(key);
        return;
      }
      const lastProactiveAt = Array.isArray(st.proactiveWakeTimes) && st.proactiveWakeTimes.length
        ? Math.max(...st.proactiveWakeTimes.filter((t) => Number.isFinite(t)))
        : 0;
      if (plan.minGapMs > 0 && lastProactiveAt && Date.now() - lastProactiveAt < plan.minGapMs) {
        log(`[reserved2] 距上次主动开口仅 ${Math.round((Date.now() - lastProactiveAt) / 60000)}min，本轮跳过 ${key}`);
        scheduleProactiveCheckV2(key);
        return;
      }
      ensureWakeableV2(st, { key });
      const idle = Date.now() - (st.lastIncomingAt || 0);
      // 主动性改造（2026-10-24）：去掉概率式触发。这里只做「该不该叫醒」的硬性避让
      // （会话正忙 / 正在潜水别打断 / 离上次主动太近 / 配额），叫醒之后由模型自己决定说不说。
      const quotaNow = proactiveQuotaV2(key, st, plan);
      if (quotaNow.left && idle >= plan.idleThresholdMs && !isConversationBusyV2(key, st)) {
        st.proactiveWakeTimes.push(Date.now());
        // 记下这次是「主动叫醒」，之后真发消息时据此区分「自己开口」和「在回应」。
        st.proactivePendingWakeAt = Date.now();
        saveSocialV2State();
        log(`[reserved2] 主动机会唤醒 ${key}（今日第 ${quotaNow.used + 1}/${quotaNow.max} 次；由 agent 自行判断是否开口）`);
        void sendWakePromptV2(key, 'proactiveCheck').catch((error) => log(`[reserved2] proactive 唤醒异常 ${key}:`, error?.message ?? error));
      } else if (quotaNow.left && idle < plan.idleThresholdMs) {
        log(`[reserved2] 主动机会跳过 ${key}：距上次消息仅 ${Math.round(idle / 60000)}min（< ${Math.round(plan.idleThresholdMs / 60000)}min）`);
      }
      scheduleProactiveCheckV2(key);
    }, delay);
    st.proactiveTimer.unref?.();
  }

  function clearSocialV2Timers(key) {
    const st = socialV2.conversations.get(key);
    if (!st) return;
    clearSleepIntentV2(st, { save: false });
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    st.pendingWakeReason = null;
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (st.replyCheckTimer) {
      clearTimeout(st.replyCheckTimer);
      st.replyCheckTimer = null;
    }
    if (st.proactiveTimer) {
      clearTimeout(st.proactiveTimer);
      st.proactiveTimer = null;
    }
    if (st.rateLimitRetryTimer) {
      clearTimeout(st.rateLimitRetryTimer);
      st.rateLimitRetryTimer = null;
    }
    if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
  }

  function clearAllSocialV2Timers() {
    for (const key of socialV2.conversations.keys()) clearSocialV2Timers(key);
    pendingWakeKeys.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    messageMediaStore.clear();
  }

  function drainPromptQueue(key, errorMsg) {
    const entry = promptQueues.get(key);
    if (!entry) return;
    for (const item of entry.queue) item.reject(new Error(errorMsg));
    entry.queue = [];
    promptQueues.delete(key);
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  // QQ 消息 → DSH prompt
  async function handleIncoming(kind, id, event, cfg) {
    const key = convKey(kind, id);
    if (!modeAllowed(key, kind, id, cfg, currentMode)) {
      log(`忽略未授权会话 ${key}（当前模式 ${currentMode}，来自 ${event.user_id}）`);
      return;
    }
    const resolveAtName = async (qq) => {
      // 只有群聊才需要把 @QQ号 解析成群名片/昵称；私聊没有群成员概念
      if (kind !== 'group') return null;
      return resolveGroupMemberName(event.group_id, qq);
    };
    const resolveReply = (messageId) => resolveReplyInfo(kind, id, messageId, event.self_id);
    // textContent 带引用对象信息，供 DSH 判断“这句话在对谁说”；
    // plainContent 只保留当前消息自己的文字，用于命令/指向性判断，避免被引用原文干扰。
    const textContent = await segmentsToText(event.message ?? [], { resolveAtName, resolveReply });
    const plainContent = await segmentsToText(event.message ?? [], { resolveAtName, includeReply: false });
    const mediaList = extractMediaFromSegments(event.message ?? []);
    const messageRef = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
    const seqRef = event.message_seq != null ? String(event.message_seq) : '';
    const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
    if (refsToStore.length > 0 && mediaList.length > 0) {
      let mediaByRef = messageMediaStore.get(key);
      if (!mediaByRef) {
        mediaByRef = new Map();
        messageMediaStore.set(key, mediaByRef);
      }
      for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
      // 防止无限增长：超过上限时删除最旧一条（Map 保持插入序）
      while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
        const oldestKey = mediaByRef.keys().next().value;
        if (oldestKey === undefined) break;
        mediaByRef.delete(oldestKey);
      }
    }
    // 引用对象是机器人自己时，视为直接对 AI 说（即使当前文字没有 @/关键词）。
    // 因此必须先解析 quoteTargetIsSelf 再做空文本过滤，避免“只引用不附文”被漏掉。
    const quoteTargetIsSelf = await isQuoteTargetSelf(event.message ?? [], kind, id, event.self_id);
    if (!isSessionAllowedInCurrentMode(key)) return;
    // 可靠性（2026-10-24）：入站 seq 缺口检测 —— OneBot 的 message_seq 按会话递增，
    // 事件丢了要能知道（否则表现为"少了一条消息"，排查时没有任何线索）。
    // 只记日志和状态，不阻塞主流程；缺口过大（>200）视为对端重置，不报警。
    try {
      const seqNum = Number(event.message_seq);
      if (Number.isFinite(seqNum) && seqNum > 0) {
        const stSeq = getSocialV2State(key);
        const prev = Number(stSeq.lastSeq) || 0;
        if (prev > 0 && seqNum > prev + 1 && seqNum - prev <= 200) {
          reliabilityStats.seqGaps += 1;
          reliabilityStats.lastSeqGapAt = Date.now();
          log(`[reliability] 入站 seq 缺口 ${key}: ${prev} → ${seqNum}（缺 ${seqNum - prev - 1} 条，可能丢事件）`);
          appendActivity(`${key} seq 缺口：${prev} → ${seqNum}`);
          stSeq.seqGaps = Array.isArray(stSeq.seqGaps) ? stSeq.seqGaps.slice(-19) : [];
          stSeq.seqGaps.push({ from: prev, to: seqNum, at: Date.now() });
          saveSocialV2State();
        }
        if (seqNum > prev) stSeq.lastSeq = seqNum;
      }
    } catch { /* seq 检测失败不影响收消息 */ }
    if (!plainContent && !quoteTargetIsSelf) return;
    const isOwner = String(event.user_id) === String(cfg.ownerQQ ?? '');
    const roleState = readRoleState();

    // 若该会话有挂起的提问/审批，先当作回答处理（用当前消息自己的文字，不含引用原文）。
    // 审批只有管理员消息会被消费；群友消息不能因为“审批挂起”而被吞掉，应继续走正常处理。
    const p = pending.get(key);
    if (p && (p.kind === 'question' || isOwner)) {
      await handlePendingAnswer(p, plainContent, key, isOwner);
      return;
    }

    // 静默模式：群友消息不投递给 agent（只记录）；管理员消息照常
    if (roleState.mode === 'silent' && !isOwner) {
      appendActivity(`${key}（静默模式）群友 ${event.user_id}：${textContent.slice(0, 80)}`);
      log(`静默模式，忽略群友消息 ${key}`);
      return;
    }

    // 控制类话语：仅管理员（ownerQQ）可下达；群友触发直接拦截
    if (!isOwner && /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent)) {
      await sendToQQ(key, '角色切换仅管理员可在管理端操作，群内不支持。');
      return;
    }

    // 开发指令通道：仅 owner 私聊、且文本以 prefix（默认 `!!`）开头 → 直接投给带完整
    // 本地工具的 dev 会话。必须在聊天/仿真/入队逻辑之前截住：这类消息不是聊天内容，
    // 混进社交状态会让 AI 把代码需求当闲聊接。
    {
      const dev = devAgentConfig(cfg);
      const trimmed = plainContent.trim();
      // 手机输入法常把半角 `!` 打成全角 `！`，两种都认；prefix 为空时绝不匹配（否则等于全亮）。
      const prefixes = [dev.prefix];
      if (dev.prefix.includes('!')) prefixes.push(dev.prefix.replace(/!/g, '！'));
      const hit = dev.enabled && kind === 'private' && isOwner && trimmed
        ? prefixes.find((p) => p && trimmed.startsWith(p))
        : '';
      if (hit) {
        await runDevTask(key, trimmed.slice(hit.length).trim(), cfg);
        return;
      }
    }

    // 管理命令：仅管理员（ownerQQ）可用，且由桥接直接执行（硬性，不经过模型）
    if (plainContent.startsWith('/')) {
      if (!isOwner) {
        await sendToQQ(key, '管理命令仅管理员可用。');
        return;
      }
      if (plainContent === '/reset' || plainContent === '/new') {
        const old = state.sessions[key];
        if (old) {
          sessionEpoch++;
          delete state.sessions[key];
          modelAppliedSessions.delete(old);
          delete state.sessionPolicies[key];
          reverse.delete(old);
          collectors.delete(old);
          sendToolSucceededSessions.delete(old);
          pendingSendToolCalls.delete(old);
          v2TurnStartAt.delete(old);
          turnLeaseNoted.delete(old);
          toolCallNames.delete(old);
          social.silentTurns.delete(old);
          social.exitingSessions.delete(old);
          const pe = pending.get(key);
          if (pe) {
            clearTimeout(pe.timer);
            cancelPendingEntry(pe).catch(() => {});
          }
          pending.delete(key);
          queued.delete(key);
          queuedHintAt.delete(key);
          sessionPromises.delete(key);
          drainPromptQueue(key, '会话已重置');
          social.recentMessages.delete(key);
          messageMediaStore.delete(key);
          social.pendingSummaries.delete(key);
          social.states.delete(key);
          social.silentContext.delete(key);
          slangWindows.delete(key);
          slangExtractionCooldowns.delete(key);
          slangSubmitTimes.delete(key);
          cancelSocialTimers(key);
          clearSocialV2Timers(key);
          pendingWakeKeys.delete(key);
          wakeConfigUpdatedKeys.delete(key);
          markReadCalledKeys.delete(key);
          wakeConfigMissCount.delete(key);
          forgetAgentToken(key);
          socialV2.conversations.delete(key);
          seenForwardIds.delete(key);
          saveSocialV2State();
          saveState();
          // 与 retireSession 一致：先终止 DSH 侧排队的工作，再归档（归档只隐藏会话）。
          try { await withTimeout(api.stopSessionWork(old), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
          catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
          try { await withTimeout(api.workspace.archiveSession({ sessionId: old }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
          await sendToQQ(key, '已重置会话，下次消息将开新上下文');
        }
        // 同一句「重置」对开发会话也生效：否则聊天上下文清了、dev 上下文还带着旧文件记忆。
        const devReset = state.devSessions?.[key];
        if (devReset) {
          forgetDevSession(key);
          try { await withTimeout(api.stopSessionWork(devReset.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); } catch {}
          try { await withTimeout(api.workspace.archiveSession({ sessionId: devReset.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
          await sendToQQ(key, '开发会话也已重置');
        }
        return;
      }
      if (plainContent === '/status') {
        const rs = readRoleState();
        const devSt = state.devSessions?.[key];
        await sendToQQ(key, `会话 ${state.sessions[key] ?? '未创建'}；开发会话 ${devSt?.sessionId ?? '未创建'}；白名单 ${allowed(kind, id, cfg) ? '通过' : '拦截'}；角色 ${rs.role ?? '无'}；模式 ${rs.mode}`);
        return;
      }
      if (plainContent === '/role' || plainContent.startsWith('/role ')) {
        const name = sanitizeRoleName(plainContent.slice(5).trim());
        if (!name || name === 'off' || name === 'clear') {
          writeRoleState(null, roleState.mode);
          await sendToQQ(key, '已清除角色，恢复正常人格。');
        } else {
          const roleFile = path.join(ROOT, 'roles', name + '.md');
          if (!fs.existsSync(roleFile)) {
            await sendToQQ(key, `角色「${name}」不存在。角色文件放 qq-bridge/roles/ 目录。`);
          } else {
            writeRoleState(name, roleState.mode);
            await sendToQQ(key, `已切换角色：${name}。`);
          }
        }
        return;
      }
      if (plainContent === '/silent' || plainContent === '/quiet') {
        writeRoleState(roleState.role, 'silent');
        await sendToQQ(key, '已进入静默模式：群友消息不再回复，仅管理员可对话。');
        return;
      }
      if (plainContent === '/active' || plainContent === '/speak') {
        writeRoleState(roleState.role, 'active');
        await sendToQQ(key, '已退出静默模式，恢复正常回复。');
        return;
      }
      // 其余 / 开头内容照常发给 DSH（DSH 的斜杠命令原样执行，如 /model）
    }

    // 二代仿真模式（reserved2）：唤醒调度
    if (currentMode === 'reserved2') {
      const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
      const st = getSocialV2State(key);
      const interruptedSleep = !!st.sleepIntent;
      appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, extractForwardIds(event.message ?? []));
      // 二代同样收集群聊黑话学习素材（AI 自主提交之外，桥接仍自动提取高频陌生词）
      if (kind === 'group') feedSlangWindow(key, sender, plainContent);
      if (socialV2.paused) {
        appendActivity(`${key} [reserved2] AI 已暂停，消息仅入库不唤醒：${textContent.slice(0, 80)}`);
        return;
      }
      if (!st.bootstrapSent) {
        st.bootstrapSent = true;
        saveSocialV2State();
        scheduleWakeV2(key, 'bootstrap');
      } else {
        const reason = evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf)
          || (interruptedSleep ? 'anyMessage' : null);
        if (reason) {
          scheduleWakeV2(key, reason);
        }
      }
      appendActivity(`${key} [reserved2] 消息已入未读：${textContent.slice(0, 80)}`);
      return;
    }

    // 黑话学习素材：只从群聊普通消息进入滚动窗口（命令/角色控制语不学；只学当前消息自己的文字，不学引用原文）
    if (kind === 'group') {
      feedSlangWindow(key, event.sender?.card || event.sender?.nickname || String(event.user_id), plainContent);
    }

    // 角色扮演提示注入（仅注入给 agent，不影响群友之间的正常对话语义）
    const roleHint = currentRoleHint();

    // 群聊里带发送者信息，私聊不用；角色提示注入到消息开头（agent 可见）；
    // 管理员消息带身份标记（供 agent 识别，但其权限仍受工具面硬限制）
    const promptText = (roleHint ? roleHint + '\n\n' : '')
      + (isOwner ? '【管理员】' : '')
      + (kind === 'group'
        ? `${event.sender?.card || event.sender?.nickname || String(event.user_id)}：${textContent}`
        : textContent)
      + mediaHintFor(key, messageRef, mediaList);

    appendActivity(`${key} ${isOwner ? '管理员' : '群友'} ${event.sender?.nickname || event.user_id}：${textContent.slice(0, 80)}`);

    // 仿真群友模式：reserved 走状态机（观望/活跃/试探/退场）
    if (isSocialEnabled()) {
      const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
      appendRecentMessage(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef); // AI 始终感知
      const st = socialState(key);

      // 退场中：收尾发言发出前不再接话，新消息进入摘要
      if (st.phase === 'exiting') {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 退场中，新消息转入摘要`);
        return;
      }

      // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
      if (st.phase === 'active' && triggerActiveDurationExit(key, st, Date.now())) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 活跃超时退场中，新消息转入摘要`);
        return;
      }

      // 活跃 / 试探中：有新消息 → 保持活跃（或从试探回到活跃）
      if (st.phase === 'active' || st.phase === 'probing') {
        st.phase = 'active';
        st.lastActiveMessageAt = Date.now();
        st.probeDeadline = 0;
        // 私聊：发给你就是叫你，直接即时投递，不等轮询、不参与沉默
        if (kind === 'private') {
          const promptText = `${roleHint ? roleHint + '\n\n' : ''}${isOwner ? '【管理员】' : ''}${textContent}${mediaHintFor(key, messageRef, mediaList)}`;
          scheduleSocialReply(
            key, promptText,
            Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
            Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
            '私聊即时回应',
            false,
            mediaList
          );
          log(`社交模式：${key} 私聊活跃中收到消息，即时投递`);
          return;
        }
        log(`社交模式：${key} 活跃中收到消息，等待批量检测`);
        return;
      }

      // 启动阶段（观望）：触发条件 ① 明确对 AI 说（含引用机器人自己） ② 普通消息小概率
      // 指向性判断只基于当前消息自己的文字，不把引用原文算作“在叫 AI”
      const direct = isDirectAddress(plainContent, event, kind) || quoteTargetIsSelf;
      const randomTrigger = Math.random() < Number(cfg.social?.triggerProbability ?? 0.15);
      if (!direct && !randomTrigger) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：观望中未触发 ${key}（${sender}：${plainContent.slice(0, 40)}）`);
        return;
      }

      // 触发成功：进入活跃，贴最近上下文 + 当前消息 + 人格（仅此一次），让 AI 回复
      enterActive(key);
      const roleHint = currentRoleHint();
      const currentLine = (isOwner && kind === 'private') ? `【管理员】${sender}：${textContent}` : `${sender}：${textContent}`;
      const directionHint = textContent.includes('[引用') ? DIRECTION_HINT + '\n' : '';
      const replyInstruction = direct
        ? `请回复消息。\n${directionHint}${SPACE_SPLIT_HINT}`
        : `请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${directionHint}${SPACE_SPLIT_HINT}`;
      const promptText = `${roleHint ? roleHint + '\n\n' : ''}【群聊上下文】\n${buildContextBlock(key)}\n【当前消息】${currentLine}${mediaHintFor(key, messageRef, mediaList)}\n\n${replyInstruction}`;
      if (isOwner && kind === 'private') {
        log(`社交模式：管理员私聊触发，立即投递 ${key}`);
        await deliverPrompt(key, promptText, { media: mediaList });
      } else {
        scheduleSocialReply(
          key, promptText,
          Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
          Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
          '触发进入活跃',
          false,
          mediaList
        );
      }
      return;
    }

    // DSH 重启容错：DSH 不可用时消息入队（不丢），恢复后自动补投
    if (!dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, media: mediaList });
      queued.set(key, items);
      const now = Date.now();
      if ((queuedHintAt.get(key) ?? 0) + QUEUE_HINT_COOLDOWN_MS < now) {
        queuedHintAt.set(key, now);
        await sendToQQ(key, '⏳ 系统服务重启中，消息已排队，恢复后自动处理。');
      }
      log(`DSH 不可用，消息入队 (${key})`);
      return;
    }

    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        enqueueForRetry(key, promptText, { media: mediaList });
        return;
      }
      throw error;
    }
    let content = [{ type: 'text', text: withSlangContext(promptText) }];
    if (Array.isArray(mediaList) && mediaList.length > 0) {
      const imageParts = await resolveMediaList(mediaList);
      content = [{ type: 'text', text: withSlangContext(promptText) }, ...imageParts];
    }
    if (!isCurrentSession(key, sessionId)) throw new Error('投递前会话已重置或权限已变化');
    const accepted = await api.sessions.prompt({
      sessionId,
      mode: 'queue',
      content
    });
    if (!accepted.result.ok) {
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      await sendToQQ(key, `⚠️ 消息未被接受：${safeErrText}`);
      return;
    }
    if (accepted.result.value.command) {
      // 斜杠命令直接有结果，不走模型
      if (accepted.result.value.command.text) await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
      return;
    }
    if (cfg.ackMessage && currentMode !== 'reserved2') await sendToQQ(key, cfg.ackMessage);
    log(`已投递 ${key}: ${promptText.slice(0, 80)}${promptText.length > 80 ? '…' : ''}`);
  }

  // 取消/拒绝一个挂起的提问或审批，并给 DSH 回执（超时、被新请求覆盖时使用）
  async function cancelPendingEntry(entry) {
    if (!entry) return;
    try {
      if (entry.kind === 'approval') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: 'rejected' }
        }), 5000, '取消挂起回执');
        log(`已取消挂起审批（拒绝回执）: ${entry.eventId ?? entry.rpcId}`);
      } else if (entry.kind === 'question') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: { answers: [] } }
        }), 5000, '取消挂起回执');
        log(`已取消挂起提问（空答案回执）: ${entry.eventId ?? entry.rpcId}`);
      }
    } catch (error) {
      log('取消挂起请求回执失败:', error?.message ?? error);
    }
  }

  // 回答挂起的提问/审批
  async function handlePendingAnswer(p, answerText, key, isOwner = false) {
    if (p.kind === 'question') {
      const answers = [];
      for (const q of p.questions) {
        const opts = q.options ?? [];
        const hit = opts.find((o) => o.label.trim().toLowerCase() === answerText.trim().toLowerCase());
        if (hit) answers.push({ id: q.id, selected: [hit.label] });
        else answers.push({ id: q.id, selected: [], custom: answerText });
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: { answers } }
        });
        log(`已回答提问 (${key}):`, receipt);
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('回答问题失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 回答提交失败，请再回复一次。');
      }
      return;
    }
    if (p.kind === 'approval') {
      if (!isOwner) {
        await sendToQQ(key, '审批仅管理员可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        await sendToQQ(key, '请回复「通过」或「拒绝」来决定这个审批');
        return;
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: outcome }
        });
        log(`已处理审批 (${key}): ${outcome}`, receipt);
        await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通过审批' : '❌ 已拒绝审批');
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('处理审批失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 审批回执提交失败，请再回复一次「通过」或「拒绝」。');
      }
      return;
    }
  }

  // 二代拍一拍（notify/poke）事件处理：写入消息流并按需唤醒。
  async function handlePokeNotice(event) {
    if (!event || event.sub_type !== 'poke') return;
    const selfId = event.self_id;
    const groupId = event.group_id ?? event.groupId ?? null;
    const senderIdRaw = event.sender_id ?? event.user_id ?? event.sender?.user_id ?? null;
    const targetIdRaw = event.target_id ?? event.targetId ?? null;
    const senderId = senderIdRaw != null ? String(senderIdRaw) : '';
    const targetId = targetIdRaw != null ? String(targetIdRaw) : '';
    // 自己发出的拍一拍不回灌给 AI（避免把“我拍了别人”当成群友事件）。
    if (senderId && selfId != null && String(senderId) === String(selfId)) return;
    let key;
    let kind;
    let id;
    if (groupId != null) {
      kind = 'group';
      id = String(groupId);
      key = convKey('group', id);
    } else {
      kind = 'private';
      const peer = event.user_id ?? senderId;
      if (!peer) return;
      id = String(peer);
      key = convKey('private', id);
    }
    if (!modeAllowed(key, kind, id, cfg, currentMode)) return;
    if (currentMode !== 'reserved2') {
      appendActivity(`${key} 收到拍一拍事件（非 reserved2，仅记录）：${senderId} -> ${targetId}`);
      return;
    }
    let sender = senderId;
    if (kind === 'group' && senderId) {
      try {
        sender = await resolveGroupMemberName(Number(id), senderId) || senderId;
      } catch {}
    }
    const targetIsSelf = !!targetId && selfId != null && String(targetId) === String(selfId);
    const isOwner = String(senderId) === String(cfg.ownerQQ ?? '');
    const st = getSocialV2State(key);
    const interruptedSleep = !!st.sleepIntent;
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId || null,
      targetId: targetId || null,
      targetIsSelf,
      isOwner,
      groupId: groupId != null ? String(groupId) : null,
      action: event.action,
      suffix: event.suffix
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (currentMode !== 'reserved2') return;
    if (socialV2.paused) return;
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else if (interruptedSleep || st.wakeConfig?.triggers?.poke) {
      scheduleWakeV2(key, 'poke');
    }
  }

  async function registerPending(key, entry) {
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pending.delete(key);
      log(`新挂起请求覆盖旧请求 (${key})`);
      cancelPendingEntry(existing).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (pending.get(key) === entry) {
        pending.delete(key);
        log(`挂起请求超时 (${key})`);
        cancelPendingEntry(entry).catch(() => {});
        sendToQQ(key, '⏰ 等待回答超时，已取消该请求');
      }
    }, cfg.questionTimeoutMs);
    entry.timer = timer;
    pending.set(key, entry);
  }

  // DSH 事件流 → QQ

  /**
   * 把一条 session/event 喂给该会话的 turn collector，并维护 collectors 的生命周期。
   *
   * 两条不变量（都曾被真实故障踩过）：
   *   ① 只为 turn/start 建 collector —— 任何事件都建的话，一条重连后补发的
   *      assistant/message 就会留下永不结束的空 collector，而「会话是否繁忙」正是按
   *      collectors.has() 判断的 ⇒ 这个会话从此再也收不到唤醒；
   *   ② turn/end 即使没有匹配的 turn/start（重连快照没带上）也要清掉已成空壳的
   *      collector，否则同样会永久繁忙。
   */
  function trackTurnEvent(sessionId, event) {
    let collector = collectors.get(sessionId);
    if (!collector && event?.type === 'turn/start') {
      collector = createTurnCollector();
      collectors.set(sessionId, collector);
    }
    const ended = collector ? collector.push(event) : null;
    if (ended) {
      // 回合正常收尾：collector 立刻释放。v2TurnStartAt 留给调用方（无行动判定要用它），
      // 调用方在 `if (ended)` 分支里用完再删。
      collectors.delete(sessionId);
    } else if (event?.type === 'turn/end' && (!collector || collector.size?.() === 0)) {
      collectors.delete(sessionId);
      v2TurnStartAt.delete(sessionId);
      turnLeaseNoted.delete(sessionId);
    }
    return { collector, ended };
  }

  // 回合收尾的「附加」回调（器官留痕 / 繁忙补投 / 空闲压缩检查）必须互相隔离：
  // 它们出问题只是观测或调度上的小毛病，但整个 pumpMux 帧循环外面只有一个 try/catch，
  // 一抛就会把整条事件流打断（finally 还会清掉所有会话的 turn 状态），另一头正在跑的
  // 会话也跟着收不了尾。所以这里统一兜住：同步抛错和异步 reject 都只记一行日志。
  function runTurnEndHook(what, fn) {
    try {
      const out = fn();
      if (out && typeof out.then === 'function') {
        // 只接上失败日志，不再把原 promise 交出去：调用方若 await 它，会重新吃到 reject，
        // 隔离就白做了。异步出口一律归一成 null。
        out.then(() => {}, (error) => log(`[turn-end] ${what} 失败（不影响收尾）：${error?.message ?? error}`));
        return null;
      }
      return out;
    } catch (error) {
      log(`[turn-end] ${what} 失败（不影响收尾）：${error?.message ?? error}`);
      return null;
    }
  }

  async function pumpMux() {
    // 事件流重连退避：DSH 侧流被立刻关闭时（例如版本不兼容，见 issue #34），
    // 固定 3 秒重连会以每分钟 20 行的速度刷屏，真正有用的错误反而被淹没。
    let retryMs = 3000;
    let failureStreak = 0;
    for (;;) {
      let framesThisStream = 0;
      try {
        log('连接 DSH 事件流…');
        for await (const envelope of api.events.mux({})) {
          framesThisStream += 1;
          const frame = envelope.payload;
          // 会话开场快照：只喂 token 账本。它含**历史** turn/end，绝不能让它们走
          // session/event 通道 —— 否则桥接会把早已结束的回合当成新回合去发 QQ 回复。
          if (frame.type === 'session/snapshot') {
            recordSessionSnapshot(frame.sessionId, frame.snapshot);
            continue;
          }
          if (frame.type === 'session/event') {
            // Token 记账放在最前面：无论会话是否仍属当前模式/是否学习会话，
            // 花掉的钱都是真的，都必须入账（归属由 resolveKey 决定）。
            recordSessionUsage(frame.sessionId, frame.event);
            const key = reverse.get(frame.sessionId);
            if (!key) {
              // 黑话学习会话：只收集 turn，不发送 QQ，并唤醒等待中的学习任务。
              if (learnerSessions.has(frame.sessionId)) {
                // 与主 collector 同样的道理（issue #26 的补充）：**只有 turn/start 才建** collector。
                // 迟到事件（session/end-seed、session/title、model/selection…）不会有 turn/end，
                // 若在这里顺手建一个，它会永远留在 learnerCollectors 里并吞掉后续 turn 事件，
                // 等待者要么拿不到结果、要么拿到错位的文本。
                let learnerCollector = learnerCollectors.get(frame.sessionId) ?? null;
                if (!learnerCollector && frame.event.type === 'turn/start') {
                  learnerCollector = createTurnCollector();
                  learnerCollectors.set(frame.sessionId, learnerCollector);
                }
                const learnerEnded = learnerCollector ? learnerCollector.push(frame.event) : null;
                if (learnerEnded) {
                  learnerCollectors.delete(frame.sessionId);
                  const waiters = learnerWaiters.get(frame.sessionId) ?? [];
                  const waiter = waiters.shift();
                  if (waiters.length === 0) learnerWaiters.delete(frame.sessionId);
                  if (waiter) {
                    clearTimeout(waiter.timer);
                    if (learnerEnded.reason.kind === 'completed' && learnerEnded.text.trim()) {
                      waiter.resolve(learnerEnded.text);
                    } else {
                      waiter.reject(new Error(`学习会话 turn 未正常完成：${learnerEnded.reason.kind}`));
                    }
                  }
                  // 旧学习会话 turn 结束后从集合移除，避免残留
                  if (frame.sessionId !== slangLearnerSessionId) learnerSessions.delete(frame.sessionId);
                }
              }
              continue;
            }
            // 追踪当前 turn 是否成功调用过 MCP 发送类工具：
            // dev 会话不在 state.sessions 里（单独存在 state.devSessions），但它的 turn 结果
            // 必须发回 QQ，所以这里一并放行。
            const devEntry = devSessionEntry(frame.sessionId);
            if (!devEntry && !isCurrentSession(key, frame.sessionId)) continue;
            // 上下文压缩：DSH 把旧历史替换成一条摘要（手动 /compact 或自动压力触发）。
            // 记一条待注入提示，由该会话下一次唤醒 prompt 带出去；事件本身不进 turn 追踪。
            if (frame.event.type === 'compaction/end') {
              const sourceCommandId = frame.event.data?.sourceCommandId;
              const manual = Boolean(sourceCommandId);
              const error = frame.event.data?.error ? healthErrorText(frame.event.data.error) : null;
              if (!error) compactionNotices.set(key, { at: Date.now(), manual });
              const reservation = contextCompaction.get(key);
              if (!reservation?.startedAt || (reservation.commandId && reservation.commandId === sourceCommandId)) {
                contextCompaction.set(key, { startedAt: 0, lastAt: Date.now(), result: error ? `error: ${error}` : 'done' });
              } else {
                // 旧请求可能超时后才完成。无 ID 或响应前到达的事件也不能释放当前预占。
                if (!reservation.commandId) {
                  reservation.completionUnverified = true;
                  reservation.result = 'queued-unverified';
                }
                log(`[上下文] ${key} 完成事件未匹配当前命令，保留压缩预占`);
              }
              log(error
                ? `[上下文] ${key} 压缩结束但失败：${error}`
                : `[上下文] ${key} 会话已压缩（${manual ? '手动 /compact' : '自动'}），下次唤醒注入中文记忆卡`);
              continue;
            }
            // 只有“发送成功”才跳过自动转发；如果工具调用失败，仍允许 AI 的文本正常发出。
            if (frame.event.type === 'turn/start') {
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              v2TurnStartAt.set(frame.sessionId, Date.now());
              turnLeaseNoted.delete(frame.sessionId);
            }
            if (frame.event.type === 'tool/call') {
              const toolName = String(frame.event.data?.name ?? '');
              const callId = frame.event.data?.callId;
              const args = sanitizeToolArgs(frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data);
              appendToolLog({ type: 'call', time: new Date().toISOString(), key, sessionId: frame.sessionId, tool: toolName, args });
              if (callId != null) {
                if (isSendToolName(toolName)) {
                  let pending = pendingSendToolCalls.get(frame.sessionId);
                  if (!pending) {
                    pending = new Set();
                    pendingSendToolCalls.set(frame.sessionId, pending);
                  }
                  pending.add(callId);
                }
                let nameMap = toolCallNames.get(frame.sessionId);
                if (!nameMap) {
                  nameMap = new Map();
                  toolCallNames.set(frame.sessionId, nameMap);
                }
                nameMap.set(String(callId), toolName);
              }
            }
            if (frame.event.type === 'tool/result') {
              const callId = frame.event.data?.message?.source?.callId;
              const toolName = callId != null ? (toolCallNames.get(frame.sessionId)?.get(String(callId)) ?? '') : '';
              const resultBlock = frame.event.data?.message?.content?.[0];
              const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
              const errorText = resultError ? String(resultBlock?.text ?? resultBlock?.error ?? frame.event.data?.message?.error ?? '') : '';
              appendToolLog({
                type: 'result',
                time: new Date().toISOString(),
                key,
                sessionId: frame.sessionId,
                tool: toolName,
                ok: !resultError,
                error: errorText ? sanitizeToolArgs(errorText) : null
              });
              if (callId != null) {
                toolCallNames.get(frame.sessionId)?.delete(String(callId));
                const pending = pendingSendToolCalls.get(frame.sessionId);
                if (pending?.has(callId)) {
                  pending.delete(callId);
                  if (pending.size === 0) pendingSendToolCalls.delete(frame.sessionId);
                  if (!resultError) {
                    sendToolSucceededSessions.add(frame.sessionId);
                  }
                }
              }
            }
            // collector 生命周期见 trackTurnEvent()：只为 turn/start 建、空壳 turn/end 即清。
            const { ended } = trackTurnEvent(frame.sessionId, frame.event);
            if (ended) {
              // 开发会话：不走聊天/仿真那套（没有社交状态、不记 noAction、不发 ack），
              // 回合结束直接把结果发回 owner 私聊。
              if (devEntry) {
                collectors.delete(frame.sessionId);
                v2TurnStartAt.delete(frame.sessionId);
                turnLeaseNoted.delete(frame.sessionId);
                sendToolSucceededSessions.delete(frame.sessionId);
                pendingSendToolCalls.delete(frame.sessionId);
                toolCallNames.delete(frame.sessionId);
                social.silentTurns.delete(frame.sessionId);
                social.exitingSessions.delete(frame.sessionId);
                await finishDevTurn(devEntry.key, ended);
                continue;
              }
              // reserved2 无行动兜底：普通唤醒回合若既没发消息、也没 mark_read / set_wake_config，
              // 则累计 noActionCount；达到阈值后自动重置 WakeConfig，避免 AI 卡死。
              const silentQueueNow = social.silentTurns.get(frame.sessionId) ?? [];
              const isSilentTurn = silentQueueNow.length > 0;
              if (currentMode === 'reserved2' && key && !isSilentTurn) {
                const st = getSocialV2State(key);
                const turnStart = v2TurnStartAt.get(frame.sessionId) ?? 0;
                const sendToolHit = sendToolSucceededSessions.has(frame.sessionId);
                // turn/start 丢了（重连后由快照补发的回合）就无从判断「这一轮有没有行动」：
                // 此时记 miss 会冤枉 AI，连续 3 次就把 AI 自己设的唤醒配置重置成默认值。
                if (turnStart > 0 || sendToolHit) {
                  const actionTaken = sendToolHit || (turnStart > 0 && st.lastActionAt >= turnStart);
                  if (actionTaken) {
                    st.wakeConfig.noActionCount = 0;
                  } else {
                    st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
                    const limit = Number(cfg.socialV2?.wake?.noActionLimit) || 3;
                    if (st.wakeConfig.noActionCount >= limit) {
                      log(`[reserved2] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
                      st.wakeConfig = defaultWakeConfigV2();
                      st.bootstrapSent = true;
                      st.wakeConfig.noActionCount = 0;
                    }
                  }
                  saveSocialV2State();
                } else {
                  log(`[reserved2] ${key} 回合结束但缺少 turn/start（重连补发），跳过无行动计数`);
                }
              }
              v2TurnStartAt.delete(frame.sessionId);
              collectors.delete(frame.sessionId);
              turnLeaseNoted.delete(frame.sessionId);
              const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              toolCallNames.delete(frame.sessionId);
              // 标记本次 turn 是否为“活跃超时退场”发言（用于准确回到观望，避免把旧回复误判为退场）
              const isFarewell = social.exitingSessions.has(frame.sessionId);
              if (isFarewell) social.exitingSessions.delete(frame.sessionId);
              // 摘要投喂触发的 turn：回复静默（不发送到 QQ）。
              // 用 FIFO 时间戳队列 + 超时回收，避免计数残留吞掉后续正常回复。
              const silentQueue = social.silentTurns.get(frame.sessionId) ?? [];
              const silentNow = Date.now();
              while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
              if (silentQueue.length > 0) {
                silentQueue.shift();
                if (silentQueue.length > 0) social.silentTurns.set(frame.sessionId, silentQueue);
                else social.silentTurns.delete(frame.sessionId);
                log(`摘要投喂 turn 结束，静默 (${key})`);
                continue;
              }
              // reserved2 防遗忘：每次唤醒回合结束时，若 AI 没有调用 qq_set_wake_config 设置下一次唤醒条件，
              // 则发送提醒；连续未设置达到上限后重置为默认唤醒配置。静默/后台提醒回合已在上方 continue，不触发。
              if (pendingWakeKeys.has(key)) {
                pendingWakeKeys.delete(key);
                disarmPendingWakeLease(key);
                if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key)) {
                  ensureWakeableV2(getSocialV2State(key), { key });
                  wakeConfigUpdatedKeys.delete(key);
                  markReadCalledKeys.delete(key);
                  wakeConfigMissCount.delete(key);
                  wakeReminderNotices.delete(key);
                } else {
                  const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
                  const maxReminders = Number(cfg.socialV2?.wake?.maxWakeConfigReminders) || 2;
                  if (currentMiss < maxReminders) {
                    wakeConfigMissCount.set(key, currentMiss);
                    // P1-2：不再起一个“只提醒”的完整 turn；把提醒挂到下一次真实唤醒。
                    // 同时确保会话至少能按默认条件醒，避免漏设后真的睡死。
                    wakeReminderNotices.set(key, { at: Date.now() });
                    ensureWakeableV2(getSocialV2State(key), { key });
                    log(`[reserved2] ${key} 未设置唤醒条件，提醒已并入下次唤醒 (${currentMiss}/${maxReminders})`);
                  } else {
                    wakeReminderNotices.delete(key);
                    const st = getSocialV2State(key);
                    st.wakeConfig = defaultWakeConfigV2();
                    saveSocialV2State();
                    log(`[reserved2] ${key} 连续未设置唤醒条件，已重置为默认唤醒配置`);
                  }
                }
              }
              // 繁忙期间被暂存的唤醒原因：当前 turn 结束后补一次（定时器类与消息类语义不同，
              // 详见 replayPendingWakeReasonsV2 的注释）。
              runTurnEndHook('繁忙唤醒补投', () => replayPendingWakeReasonsV2(key));
              // P0-1：回合结束、没有排队/待唤醒时，异步检查是否超过该会话的上下文预算。
              // 不 await：压缩可能几十秒，不能拖住 turn/end 的下一条消息处理。
              // 经 main() 的前向引用转接（函数本体在控制台闭包内），未装控制台时为 no-op。
              runTurnEndHook('空闲上下文检查', () => compactIdleContextForTurnEnd?.(key));
              if (ended.reason.kind === 'completed' && ended.text.trim()) {
                // 回合成功：清掉传输失败的重试计数（下次再断从 30s 档重新开始）。
                clearTransportRetry(key);
                runTurnEndHook('器官留痕', () => organs.traceTurn(key, { reason: 'completed', chars: ended.text.length }));
                const plain = mdToPlain(ended.text);
                // 纯 Markdown/空白输出按“无文本”处理，避免后续 planSocialTimeline 拿空串崩溃。
                if (!plain.trim()) {
                  log(`agent 回复为空（仅格式/空白）(${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 空退场回合，回到观望`);
                    }
                  }
                  continue;
                }
                // 社交模式静默标记：AI 主动选择“潜水/不接话”，不发送到 QQ
                if (isSilentMarker(plain)) {
                  log(`社交模式：AI 选择静默（${SILENT_MARKER}）(${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场选择静默，回到观望`);
                    }
                  }
                  continue;
                }
                // 本回合已经通过 MCP 发送工具成功发出消息：跳过自动转发，避免重复发送。
                if (sendToolSucceeded) {
                  log(`工具已发送消息，跳过自动转发 (${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 工具发送后退场完成，回到观望`);
                    }
                  }
                  continue;
                }
                // 审计（对完整文本执行，避免截断漏判；这里只判断，不发送，避免双重发送）
                const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && plain.includes(t));
                if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken)) {
                  log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
                  appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
                  if (cfg.security?.interceptNotify !== false) {
                    await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
                  }
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场发言被拦截，回到观望`);
                    }
                  }
                  continue;
                }
                // 仿真群友模式：时间线多段发送（主回复 + 可选二次补刀）
                if (isSocialEnabled()) {
                  if (shouldBlockSilentReply(key)) {
                    log(`静默模式，拦截在途回复 (${key})`);
                    appendActivity(`${key} 静默模式，拦截在途回复`);
                    if (isFarewell) {
                      const st = socialState(key);
                      if (st.phase === 'exiting') {
                        st.phase = 'idle';
                        st.activeDeadlineAt = 0;
                        st.activeExitAt = 0;
                        log(`社交模式：${key} 静默模式下退场回合被拦截，回到观望`);
                      }
                    }
                    continue;
                  }
                  const timeline = planSocialTimeline(plain, cfg.social);
                  const messages = timeline.main;
                  log(`agent 回复 (${key}) ${plain.length} 字 → ${messages.length} 条`);
                  appendActivity(`${key} agent 回复：${messages[0].slice(0, 80)}${messages.length > 1 ? '（分' + messages.length + '条）' : ''}${messages[0].length > 80 ? '…' : ''}`);
                  if (messages.length > 1) {
                    await sendBurstToQQ(key, messages, cfg.social);
                  } else {
                    await sendToQQ(key, messages[0]);
                  }
                  // 发言后刷新活跃时间，并调度可能的二次补刀
                  const st = socialState(key);
                  if (isFarewell) {
                    // 确认为退场发言：不再刷新活跃时间、不调度补刀，直接进入观望
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言完成，进入观望`);
                  } else if (st.phase === 'exiting') {
                    // 退场期间有旧回复恰好完成：照常发出，但不把它当作退场，也不调度补刀
                    log(`社交模式：${key} 退场期间旧回复完成，保持退场状态`);
                  } else {
                    if (lastSendSucceeded(key)) {
                      st.lastActiveMessageAt = Date.now();
                      st.lastAiReplyAt = Date.now();
                      log(`社交模式：发言完成，刷新活跃时间 (${key})`);
                    } else {
                      // 发送其实失败了（网关报错/超时/被限流）。旧代码照样刷新时间戳，
                      // 于是「我说过话了」这个判断被写进状态：主动发言概率被压低、
                      // 活跃调度往前走，而群里根本没收到消息。这里不刷新，让下一轮照常补上。
                      log(`社交模式：${key} 本轮发言未送达（QQ 发送失败），不刷新活跃时间`);
                    }
                  }
                } else if (currentMode === 'reserved2') {
                  log(`[reserved2] AI 内部输出（不自动转发）(${key}): ${plain.slice(0, 80)}`);
                  appendActivity(`${key} [reserved2] AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                } else {
                  if (shouldBlockSilentReply(key)) {
                    log(`静默模式，拦截在途回复 (${key})`);
                    appendActivity(`${key} 静默模式，拦截在途回复`);
                    continue;
                  }
                  log(`agent 回复 (${key}) ${plain.length} 字`);
                  appendActivity(`${key} agent 回复：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                  await sendToQQ(key, plain);
                }
              } else if (ended.reason.kind === 'error') {
                const msg = ended.reason.error?.message ?? '未知错误';
                const safeMsg = shouldAuditKey(key) && SENSITIVE_RE.test(msg) ? '（含敏感信息，已隐藏）' : msg.slice(0, 500);
                // 以前这里只发 QQ、不写日志：出问题时 bridge.log 里什么都没有，排查只能靠猜（PR #24）。
                log(`⚠️ agent 处理出错 (${key})：${safeMsg}`);
                appendActivity(`${key} agent 处理出错：${safeMsg.slice(0, 80)}`);
                runTurnEndHook('器官留痕', () => organs.traceTurn(key, { reason: 'error', error: safeMsg.slice(0, 200) }));
                // 传输层抖动（网络/代理瞬断）先自动补一枪，别把错误甩给用户；都补不回来再报。
                const retryable = isTransportFailure(msg) && canAutoRetryTransport();
                if (retryable && scheduleTransportRetry(key)) {
                  log(`[reserved2] 错误在传输层，已安排补唤醒，暂不通知用户 (${key})`);
                } else if (retryable) {
                  clearTransportRetry(key);
                  await sendToQQ(key, `⚠️ agent 处理出错：${safeMsg}（已自动重试 2 次仍失败，稍后再发一条试试）`);
                } else {
                  await sendToQQ(key, `⚠️ agent 处理出错：${safeMsg}`);
                }
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言出错，回到观望`);
                  }
                }
              } else if (ended.reason.kind === 'aborted') {
                log(`⏹️ 回合被中止 (${key})`);
                runTurnEndHook('器官留痕', () => organs.traceTurn(key, { reason: 'aborted' }));
                await sendToQQ(key, '⏹️ 已停止');
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言中止，回到观望`);
                  }
                }
              } else if (ended.reason.kind === 'blocked') {
                // DSH 的 agent/pre-step 门禁在模型调用前就拒绝了这一轮（最常见：会话已归档）。
                // 旧代码把它并进「回合完成但无文本」，于是 QQ 上「不理人」、日志里只像 AI 偷懒。
                log(`⛔ 回合被 DSH 拒绝（blocked）(${key})：pre-step 未通过，模型未被调用`);
                appendActivity(`${key} 回合被 DSH 拒绝（blocked，常见原因：会话已归档）`);
                await healBlockedSession(key, frame.sessionId, isFarewell);
              } else if (!ended.text.trim()) {
                // completed 但没文本（纯工具调用回合）
                log(`回合完成但无文本 (${key})`);
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场回合无文本，回到观望`);
                  }
                }
              }
            }
          } else if ((frame.type === 'question/requested' || frame.type === 'approval/requested') && learnerSessions.has(frame.sessionId)) {
            // 黑话学习会话不应向用户提问/请求审批；自动跳过，避免阻塞学习任务。
            try {
              if (frame.type === 'question/requested') {
                await api.respond({
                  clientId: frame.clientId,
                  eventId: frame.eventId,
                  outcome: { kind: 'result', value: { answers: frame.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) } }
                });
              } else {
                await api.respond({
                  clientId: frame.clientId,
                  eventId: frame.eventId,
                  outcome: { kind: 'result', value: 'rejected' }
                });
              }
              log('黑话学习会话自动跳过提问/审批');
            } catch (error) {
              log('自动响应学习会话提问/审批失败:', error?.message ?? error);
            }
          } else if (frame.type === 'question/requested') {
            const key = reverse.get(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId) && !devSessionEntry(frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'question' }); continue; }
            const lines = frame.questions.map((q, i) => {
              const qText = String(q.question ?? '');
              const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
              if (sensitive) log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
              const safeQuestion = sensitive ? '（含敏感信息，已隐藏）' : qText;
              let s = `${i + 1}. ${safeQuestion}`;
              if (q.options?.length) {
                const opts = q.options.map((o) => {
                  const label = String(o.label ?? '');
                  const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
                  if (optSensitive) log(`⚠️ 提问选项含敏感信息，已隐藏 (${key})`);
                  return `「${optSensitive ? '（含敏感信息，已隐藏）' : label}」`;
                });
                s += '\n   ' + opts.join(' ');
              }
              return s;
            });
            await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回复选项文字或输入你的回答）');
            await registerPending(key, { kind: 'question', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, questions: frame.questions });
          } else if (frame.type === 'approval/requested') {
            const key = reverse.get(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId) && !devSessionEntry(frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'approval' }); continue; }
            const rawReason = frame.reason ?? '';
            const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
            if (sensitiveReason) log(`⚠️ 审批理由含敏感信息，已隐藏 (${key})`);
            const safeReason = sensitiveReason ? '（含敏感信息，已隐藏）' : rawReason;
            const reason = safeReason ? `\n理由：${safeReason}` : '';
            const rawToolName = frame.toolName ?? '';
            const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
            if (sensitiveTool) log(`⚠️ 审批工具名含敏感信息，已隐藏 (${key})`);
            const safeToolName = sensitiveTool ? '（含敏感信息，已隐藏）' : rawToolName;
            await sendToQQ(key, `🔐 agent 请求审批：${safeToolName}${reason}\n回复「通过」或「拒绝」`);
            await registerPending(key, { kind: 'approval', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, toolName: frame.toolName });
          } else if (frame.type === 'stream/error') {
            log('事件流错误:', frame.error);
          }
        }
        // 流正常关闭（服务端主动断开）不会抛错。以前这里什么都不打，日志看起来
        // 就像「连上了、然后又连一次」，完全看不出 DSH 把流关了。
        log(`DSH 事件流已结束（本次收到 ${framesThisStream} 帧）`);
      } catch (error) {
        log('事件流中断:', error?.message ?? error);
      } finally {
        // WebSocket 正常关闭和异常中断都会走到这里；必须清掉旧 turn 相关状态，
        // 否则重连后旧 collector/标记残留会导致回复重复累加或误判。
        collectors.clear(); // 清除旧 turn collector，避免重连后残留导致重复累加
        social.silentTurns.clear(); // 清除未消费的摘要静默名额，避免重连后吞掉正常回复
        sendToolSucceededSessions.clear();
        pendingSendToolCalls.clear();
        v2TurnStartAt.clear();
        toolCallNames.clear();
        pendingWakeKeys.clear();
        clearAllPendingWakeLeases();
        social.exitingSessions.clear();
        wakeConfigUpdatedKeys.clear();
        markReadCalledKeys.clear();
        wakeConfigMissCount.clear();
        // 长轮询（qq_wait_for_messages）的租约也要清：它的 req.on('close') 在事件流
        // 断开时不一定触发，残留租约会用 429 卡住该会话最长 15 分钟的等待工具。
        activeWaits.clear();
      }
      if (framesThisStream > 0) {
        failureStreak = 0;
        retryMs = 3000;
      } else {
        failureStreak += 1;
        retryMs = Math.min(30000, retryMs * 2);
        if (failureStreak === 3) {
          log('⚠️ 连续多次连上 DSH 事件流后一帧都没收到就断开：多半是 DSH 侧事件流协议/版本不匹配'
            + '（可在 DSH 里核对版本，或查看 issue #34）。已改为指数退避重连，不再每 3 秒刷屏。');
        }
      }
      await sleep(retryMs);
    }
  }

  // QQ 侧（SnowLuma OneBot WebSocket 客户端）
  const bot = new SnowLumaWebSocketClient({
    url: cfg.snowluma.wsUrl,
    accessToken: cfg.snowluma.accessToken || undefined,
    reconnect: true
  });

  bot.onPrivateMessage(async (event) => {
    // 统一按字符串比较：网关可能把 id 序列化成 number/string 混用，
    // 用 `===` 漏掉自己发的消息会进入正常处理（reserved2 下 AI 会回答自己 / chat 下可能回复循环）。
    if (String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try { await handleIncoming('private', event.user_id, event, cfg); } catch (error) { log('处理私聊消息出错:', error?.message ?? error); }
  });
  bot.onGroupMessage(async (event) => {
    if (String(event?.sender?.user_id ?? '') === String(event?.self_id ?? '')
      || String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try { await handleIncoming('group', event.group_id, event, cfg); } catch (error) { log('处理群消息出错:', error?.message ?? error); }
  });
  bot.onNotice('notify', async (event) => {
    try { await handlePokeNotice(event); } catch (error) { log('处理拍一拍事件出错:', error?.message ?? error); }
  });

  // ── 上游健康：任何事件包都算「SnowLuma 还活着」，心跳还额外带接收链路健康度 ──
  // 用 onEvent 挂一个**旁路**订阅（不影响主链路）：
  //   · 任意事件包 → 记账（证明 SnowLuma 进程 + WS 链路还在）；
  //   · `meta_event/heartbeat` → 读载荷里的 `status.good`。**这是主信号**：
  //     SnowLuma 每 30 秒无条件发一次心跳，而 good = online && receiveHealthy 是它对
  //     「QQ → hook → 我」这条接收链路的自评（实测核对过 1.14.9 运行时源码）。
  //     免费、及时，且**不依赖较新的运行时**。
  // 注册失败不影响主链路（不同 SDK 版本的订阅方法可能不同），所以整体包在 try 里。
  try {
    bot.onEvent((event) => {
      const post = event?.post_type;
      noteUpstreamPacket(post
        ? `${post}${event.notice_type ? `/${event.notice_type}` : ''}${event.meta_event_type ? `/${event.meta_event_type}` : ''}${event.message_type ? `/${event.message_type}` : ''}`
        : 'event');
      if (post === 'meta_event' && event?.meta_event_type === 'heartbeat') {
        // status 未在 SDK 类型里声明（OneBotMetaEvent 只声明 meta_event_type），
        // 但 OneBotBaseEvent 是 JsonObject，读取合法。
        noteReceiveHealth(event.status?.good, 'heartbeat');
        if (typeof event.status?.online === 'boolean') snowlumaHealth.accountOnline = event.status.online;
        reportSnowlumaHealth();
      }
    });
  } catch (error) {
    log(`（上游事件旁路订阅不可用，健康检测退化：${error?.message ?? error}）`);
  }

  // SnowLuma 1.14.17 起新增 bot_status（账号会话边沿）。老运行时不会发这个事件，
  // 所以它只是加分项：收到就记下来，收不到不影响其它判断。
  try {
    bot.onBotStatus((event) => {
      noteUpstreamPacket('notice/bot_status');
      const sub = String(event?.sub_type ?? '');
      snowlumaHealth.accountOnline = sub === 'online';
      if (sub === 'offline') {
        log('⚠️ SnowLuma 报告 QQ 账号会话已离线（bot_status: offline）—— QQ 侧掉线或被顶号，'
          + '在重新登录之前群里不会有任何消息进来。');
      } else if (sub === 'online') {
        log('SnowLuma 报告 QQ 账号会话已上线（bot_status: online）');
      }
    });
  } catch (error) {
    log(`（bot_status 订阅不可用（SnowLuma 运行时较旧？）：${error?.message ?? error}）`);
  }

  bot.on('open', () => {
    // 用实际连接地址（自愈后可能与 config 里的初值不同，别打印过期的那个）
    const connectedUrl = bot.url ?? cfg.snowluma.wsUrl;
    snowlumaHealth.connected = true;
    snowlumaReconnectStreak = 0;
    snowlumaReconnectLoggedAt = 0;
    log(`SnowLuma 已连接：${connectedUrl}`);
    // 「已连接」只说明与 SnowLuma 的 WebSocket 通了，**不说明 QQ 侧收得到消息** ——
    // 这个区别见 startSnowlumaWatch 的说明。这里顺手把上游健康快照刷一次。
    void pollSnowlumaStatus();
    // P1-4：表情库预热依赖 SnowLuma WebSocket；启动时立刻跑几乎必然撞上「连接尚未打开」。
    // 改成首次 open 后跑一次，失败再隔 15 秒补一次；仍失败只记 info，AI 首次用工具时还会重试。
    if (cfg.socialV2?.sticker?.enabled !== false && !stickerWarmupStarted) {
      stickerWarmupStarted = true;
      const warmup = () => syncStickerLibrary(true)
        .then(() => { stickerWarmupDone = true; })
        .catch((error) => {
          log('表情库预热失败（工具调用时会重试）：', error?.message ?? error);
        });
      void warmup();
      setTimeout(() => {
        if (stickerWarmupDone || cfg.socialV2?.sticker?.enabled === false) return;
        void warmup();
      }, 15000).unref?.();
    }
    // 读取机器人昵称（用于社交模式"被提到"识别）；重连后也会刷新
    bot.getLoginInfo().then((login) => {
      if (login?.nickname) {
        selfNickname = String(login.nickname).toLowerCase();
        selfDisplayName = String(login.nickname).trim();
        log(`机器人昵称: ${login.nickname}`);
      }
      if (login?.user_id != null) selfUserId = String(login.user_id);
    }).catch(() => {});
    // 连接成功后顺手确认一下 token 是否已跟当前账号对齐；不一致就写回 config.json，
    // 让 MCP 工具（另一个进程）也能拿到正确的 token。
    void syncTokenToFile();
  });

  /**
   * SnowLuma 恢复连接时自愈 accessToken。
   *
   * 为什么需要：SnowLuma 的 OneBot 配置按账号分文件（config/onebot_<QQ号>.json），
   * 每个账号 token 不同。换账号登录后，config.json 里的旧 token 会 401/连不上，
   * 而 SDK 的重连会一直用**构造时**那个 token 无限重试 —— 表现为"桥接活着但收发全废"。
   * 这里在每次重连失败时重新发现当前账号的 token 并热更新，随后自愈。
   */
  /**
   * 应用自愈结果：**HTTP token 与 WS token 是两个不同的值**。
   *   - cfg.snowluma.accessToken → HTTP 调用（发语音、fetch_ptt_text、get_msg 等）与写回 config.json
   *   - bot.accessToken          → WebSocket 连接（桥接的主链路，端口 3001）
   * 只修其中一个的话，桥接仍会以 1006 反复重连（实测踩过）。
   */
  async function applyHealedTokens(r) {
    const httpToken = r.token;
    const wsToken = r.wsToken || r.token;
    // ⚠️ 端点跟随是可关的（`snowluma.followDiscoveredEndpoint: false`），默认保持原行为。
    //
    // 为什么需要这个开关：自愈会拿 `discoverSnowLumaConnection()` **发现到的** wsUrl
    // 覆盖掉配置里的值，并写回 config.json。这在"换了 QQ 账号所以端口变了"的主场景下
    // 是对的（端口确实是 per-account 的），但它**不区分**「用户写的是一个过期值」和
    // 「用户就是要指向别处」。后果：
    //   · 想跑第二个实例/指向另一份 SnowLuma 安装（多账号、测试、灰度）时，
    //     它会静默把端点改回去、连到发现到的那一份 —— 表现为"消息发到了另一个账号/群"，
    //     或者"我明明指向了 B 却一直在收 A 的消息"，很难归因；
    //   · 实测踩过：把 wsUrl 指向一个死端口想让它"别连"，启动后仍被改回真实端点并连上。
    // 关掉之后**只自愈 token**（换账号仍然能恢复），但绝不动 URL、也不写回 URL。
    const followEndpoint = cfg.snowluma?.followDiscoveredEndpoint !== false;
    const wsUrl = followEndpoint ? (r.wsUrl || cfg.snowluma.wsUrl) : cfg.snowluma.wsUrl;
    const wsChanged = bot.accessToken !== wsToken || bot.url !== wsUrl;
    bot.accessToken = wsToken || undefined;
    // 端口也是 per-account 的（实测：换账号后 WS 从 3001 之类变到别的端口），
    // 只换 token 不换 URL 会一直 1006 重连。
    bot.url = wsUrl;
    if (wsChanged) log(`🔄 SnowLuma WS 连接已更新：${wsUrl}（token ${String(wsToken).slice(0, 4)}…）`);
    if (cfg.snowluma.accessToken !== httpToken) {
      log(`🔄 SnowLuma HTTP token 已更新（来源 ${r.source}）：${String(cfg.snowluma.accessToken).slice(0, 4)}… → ${String(httpToken).slice(0, 4)}…`);
      cfg.snowluma.accessToken = httpToken;
    }
    if (!followEndpoint && r.wsUrl && r.wsUrl !== cfg.snowluma.wsUrl) {
      log(`   （已按 snowluma.followDiscoveredEndpoint=false 忽略发现到的端点 ${r.wsUrl}，继续用配置值 ${cfg.snowluma.wsUrl}）`);
    }
    // 把确认可用的端点写回 config.json：下次启动直接就对了，不用再自愈一遍。
    // ⚠️ 必须在**改 cfg 之前**算出要写什么，但写文件时对照的是**文件里**的旧值 ——
    //    这里显式传 wsUrl，且不依赖 cfg 的内存值来判断"是否需要写"。
    // 关掉端点跟随时不写 URL：否则"我设了别处"这件事会被自愈持久化地抹掉。
    const previousWsUrl = cfg.snowluma.wsUrl;
    cfg.snowluma.wsUrl = wsUrl;
    try {
      const w = persistSnowLumaEndpoint(path.join(ROOT, 'config.json'), {
        accessToken: httpToken,
        ...(followEndpoint ? { wsUrl, httpUrl: r.baseUrl } : {})
      });
      if (w.updated) log(`   已写回 config.json：${Object.keys(w.changed).join(' / ')}`);
      else log('   config.json 端点已是最新，无需改写');
      if (!followEndpoint && previousWsUrl !== wsUrl) cfg.snowluma.wsUrl = previousWsUrl;
    } catch (error) {
      log(`   ⚠️ 写回 config.json 失败：${error?.message ?? error}`);
    }
    // 更新了就让 SDK 立刻用新参数重连（否则要等下一轮退避，最长要好几秒）
    if (wsChanged) {
      try { bot.close(1000, 'token-refresh'); } catch {}
      try { bot.connect(); } catch {}
    }
    return wsChanged;
  }

  /** 只写文件、不动物件（连接已成功时用）。 */
  async function syncTokenToFile() {
    try {
      const r = persistToken(path.join(ROOT, 'config.json'), cfg.snowluma.accessToken ?? '');
      // 只记「已写回」，不打印 token 片段：日志会被贴进 issue / 截图，
      // 前 4 个字符同样是凭据的一部分（CWE-532，见 PR #13）。
      if (r.updated) log('🔄 已把当前 token 写回 config.json');
    } catch {}
  }

  // SnowLuma 断线重连日志的节流：1006 时 SDK 会每 30s 重试一次，原样打日志会把
  // bridge.log 刷满，反而淹掉真正的原因。首次、每 10 次、或距上次超过 5 分钟才记一行。
  let snowlumaReconnectStreak = 0;
  let snowlumaReconnectLoggedAt = 0;
  function logSnowlumaReconnect(label, detail = '') {
    const now = Date.now();
    snowlumaReconnectStreak += 1;
    if (snowlumaReconnectStreak === 1
      || snowlumaReconnectStreak % 10 === 0
      || now - snowlumaReconnectLoggedAt > 5 * 60 * 1000) {
      log(`${label}（连续第 ${snowlumaReconnectStreak} 次）${detail ? `：${detail}` : ''}`);
      snowlumaReconnectLoggedAt = now;
    }
  }

  let tokenHealAt = 0;
  async function healTokenIfStale(reason) {
    const now = Date.now();
    if (now - tokenHealAt < 10000) return;   // 节流：close 事件会连续触发
    tokenHealAt = now;
    try {
      const r = await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 });
      if (!r.ok) {
        const tried = Array.isArray(r.tried) && r.tried.length
          ? `；尝试 ${r.tried.slice(-3).map((t) => `${t.source}${t.status ? ` HTTP ${t.status}` : ''}${t.wording ? ` ${t.wording}` : ''}`).join(' | ')}`
          : '';
        log(`⚠️ token 自愈失败（${reason}）：${formatError(r.error)}${tried}`);
        return;
      }
      await applyHealedTokens(r);
      log(`   自愈完成：账号 ${r.self?.user_id ?? '?'}（${reason}）`);
    } catch (error) {
      log(`⚠️ token 自愈异常：${error?.message ?? error}`);
    }
  }

  bot.on('close', (info) => {
    snowlumaHealth.connected = false;
    logSnowlumaReconnect('SnowLuma 连接断开，重连中…', `code=${info?.code ?? '?'}`);
    // 连不上时最常见的原因就是换了 QQ 账号 → token 变了；顺手自愈。
    // 注意 1006 在**每次启动**都可能出现一次：HTTP token 与 WS token 是两个不同的值，
    // config.json 里存的是前者，WS 需要用自愈发现的那个（详见 bot.connect() 处的说明）。
    void healTokenIfStale(`close code=${info?.code ?? '?'}`);
  });
  bot.on('error', (error) => {
    // SDK 在 WS 升级被拒（401 / 建连失败）时可能**只 emit error、不 emit close**，
    // 于是挂在 close 上的 token 自愈永远不会触发 —— 表现为「桥接活着但收发全废」，
    // 用户只能靠手工改 token 绕过去（issue #19）。这里同样尝试一次（内部有 10s 节流）。
    const detail = formatError(error);
    logSnowlumaReconnect('SnowLuma 错误', detail);
    void healTokenIfStale(`error ${detail}`.trim().slice(0, 200));
  });

  // SnowLuma 尚未就绪时不阻塞桥接启动：SDK 自带后台重连，DSH 侧照常连接。
  bot.connect().catch((error) => {
    // 说明为什么"第一次连不上"在这里几乎是**必然**的，避免用户把它当成故障：
    // SnowLuma 的 **HTTP token（默认 3000）与 WS token（默认 3001）是两个不同的值**
    // （实测：同一个账号，两者不同；config.json 只能存一个，存的是 HTTP 那个）。
    // 所以 WS 首次连接通常会被拒 → close(1006) → 触发 token 自愈（重新发现 WS token）
    // → 重连成功后才是「SnowLuma 已连接」。若 homeDir 没配/被移动/读不到 SnowLuma 的
    // config/onebot_<QQ>.json，自愈就无从下手，这时才会一直连不上 —— 那种情况请查
    // 日志里的「token 自愈失败」与 config.json 的 snowluma.homeDir。
    log(`SnowLuma 首次连接未成功（将在后台自动重连并尝试自愈 WS token）: ${error?.message ?? error}`);
  });
  log('桥接已启动。按 Ctrl+C 退出。');
  // P1-4：表情库预热移到 SnowLuma 首次 open 后（见 bot.on('open')），不再在启动阶段硬撞未就绪的连接。
  startDshWatch();
  startSnowlumaWatch();
  startConsoleServer();
  // P0-1 自检：turn/end 的空闲压缩入口由控制台闭包挂载，没挂上时这里会是 object/null。
  log(`[上下文] 空闲压缩入口：${typeof compactIdleContextForTurnEnd === 'function' ? '已挂载' : '未挂载'}`);

  await pumpMux();
}

process.on('SIGINT', () => {
  log('退出中…');
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('unhandledRejection', (error) => {
  // 打出 stack：只记 message 的话，「偶发一次」和「已经坏了六小时」看起来一模一样。
  log('未处理异常:', error?.stack ?? error?.message ?? error);
});
/**
 * 未捕获异常兜底。
 *
 * 为什么必须有：`log()` 是从 SnowLuma SDK 的 socket 事件回调里被调用的，而 SDK 的
 * emitter 逐个调用监听器、不做任何保护。stdout 的读者（守护 cmd 窗口）一旦消失，
 * `console.log` 会抛 EPIPE —— 这个异常会一路穿过 log() → 监听器 → emit → socket 回调，
 * 变成 uncaughtException。没有兜底的话整个 24/7 进程直接死掉且不留堆栈，
 * 在 start.bat 的重启循环里就变成「每 5 秒崩一次」。
 */
process.on('uncaughtException', (error) => {
  try { log('致命异常（进程即将退出）:', error?.stack ?? error?.message ?? error); } catch {}
  try { saveState(); } catch {}
  releaseLock();
  process.exit(1);
});
process.on('exit', () => releaseLock());

main().catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});
