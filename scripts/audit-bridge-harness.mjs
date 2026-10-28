// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as sensitive from '../src/sensitive.js';
import * as wait from '../src/v2-wait.js';
import * as safeFetch from '../src/safe-fetch.js';
import * as forward from '../src/forward.js';
import * as slang from '../src/slang-learner.js';
import * as sticker from '../src/sticker-lib.js';
import * as stickerMemory from '../src/sticker-memory.js';
import * as stickerUsage from '../src/sticker-usage.js';
import * as stickerTaste from '../src/sticker-taste.js';
import * as stickerMedia from '../src/sticker-media.js';
import { createStickerCatalog } from '../src/sticker-catalog.js';
import * as hotTrends from '../src/hot-trends.js';
import * as modelPrices from '../src/model-prices.js';
import * as tokenLedger from '../src/token-ledger.js';
import * as voiceLib from '../src/send-voice-lib.js';
import * as presetPrompt from '../src/preset-prompt.js';
import * as roleCard from '../src/role-card.js';
import * as wakeRoleCard from '../src/wake-role-card.mjs';
import * as wakeExtras from '../src/wake-extras.mjs';
import * as outgoingFilter from '../src/outgoing-filter.mjs';
import * as personaAudit from '../src/persona-audit.mjs';
import * as stateAcl from '../src/state-acl.mjs';
import * as reminders from '../src/reminders.js';
import * as diaryLib from '../src/diary-lib.js';
import * as holidays from '../src/holidays.js';
import * as crossMemory from '../src/cross-memory-lib.js';
import * as styleLearner from '../src/style-learner.js';
// 器官系统（2026-10-24 接入）：bridge.js 顶层 `import { createOrganSystem } from './organs/index.mjs'`
// 会被下面的「去 import」逻辑删掉，所以必须像其它模块一样显式注入 VM。漏注入时整个 harness
// 在 main() 里就抛 `createOrganSystem is not defined`，所有回归一并红掉。
import * as organsModule from '../src/organs/index.mjs';
// 主动机会时段计划（2026-10-24）：bridge.js 从 './proactive-plan.mjs' 导入
// parseProactiveWindows/isInProactiveWindow/planProactiveDelay，同样要去 import 后手动注入。
import * as proactivePlan from '../src/proactive-plan.mjs';
// 器官配置归一化（2026-10-24 R2）：bridge.js 也从 './organs/config.mjs' 单独导入
// normalizeOrganConfig；index.mjs 不转出它，所以必须再展开一份。
import * as organsConfig from '../src/organs/config.mjs';
// 群聊峰谷唤醒（2026-10-26）：bridge.js 顶层从 './wake-peak.js' 以别名导入三个函数
// （hasPeakScheduleProbabilityV2 / normalizePeakScheduleV2 / peakScheduleProbabilityV2），
// 去 import 后别名同样消失 ⇒ 必须显式注入。漏注入时 mark-read / 唤醒路径在 VM 里抛
// `hasPeakScheduleProbabilityV2 is not defined`，表现为 500。
import * as wakePeak from '../src/wake-peak.js';
import { unwrap, createTurnCollector } from '../src/dsh-client.js';

const root = fileURLToPath(new URL('..', import.meta.url));
export async function bridgeHarness({ config = {}, savedState, files = {}, globals = {} } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-'));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'state'));
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
    dsh: { authToken: 'fixture-only' }, ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] }, consolePort: 0,
    consoleToken: 'fixture-console-token', slang: { enabled: false }, ...config,
  }));
  if (savedState) fs.writeFileSync(path.join(temp, 'state/sessions.json'), JSON.stringify(savedState));
  // 额外状态文件（用于测试"启动时读到损坏/旧版文件"这类路径）。
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(temp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const calls = { created: [], archived: [], sent: [], prompts: [], follows: [], cancelled: [], images: [], faces: [], http: [] };
  // 语音发送在桥接里是**直接 fetch 网关**（与文本/表情共用 sendChain，但要自己带 record 段），
  // 所以这里给 VM 注入一个记录型 fetch：既不让测试真的发 QQ 消息，又能断言发出的段内容。
  const fakeFetch = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    calls.http.push({ url: String(url), body });
    const action = String(url).split('/').pop();
    if (action === 'fetch_ptt_text') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { text: 'fixture-transcript' } }) };
    }
    // get_msg：语音落地校验用 —— 回一个带 record 段的消息，模拟真实网关
    if (action === 'get_msg') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: { message_id: 9001, message: [{ type: 'record', data: { file: 'fixture-record.amr', duration: 3 } }] }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const success = (value) => ({ result: { ok: true, value } });
  const api = {
    events: { follow: (id) => calls.follows.push(id) },
    // settings.describe 的默认桩：没有 qq-mode 命名空间 ⇒ refreshMode() 回退到本地 mode.json。
    // 测试可覆盖它来验证「DSH 设置里的空 ownerQQ 不得覆盖 config.json」等契约。
    settings: {
      describe: async () => success({ namespaces: [] }),
      update: async () => success({ updated: true })
    },
    workspace: {
      create: async () => success({ created: false, workspace: { workspaceId: 'fixture-workspace' } }),
      archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); return success({}); },
    },
    sessions: {
      create: async (params) => { calls.created.push(params); return success({ sessionId: `fixture-${calls.created.length}` }); },
      selectModel: async () => success({ selected: { provider: 'fixture', model: 'fixture' } }),
      prompt: async (params) => { calls.prompts.push(params); return success({}); },
    },
    respond: async () => success({}),
    stopSessionWork: async (sessionId) => { calls.cancelled.push(sessionId); return { removed: 0 }; },
    callUnary: async (method, params) => { calls.cancelled.push({ method, params }); return success({ accepted: true }); },
  };
  class FakeBot {
    async sendPrivateMessage(id, text) { calls.sent.push({ kind: 'private', id, text }); }
    async sendGroupMessage(id, text) { calls.sent.push({ kind: 'group', id, text }); }
    async getImage({ file }) {
      calls.images.push(file);
      // Valid 1 × 1 PNG, supplied entirely in memory by the fixture gateway.
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    }
    async fetchFaceEntity(id) { calls.faces.push(id); return null; }
    async request() { return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] }; }
  }
  let source = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  // 去掉顶层 import（VM 里靠 context 注入提供这些绑定）。
  // 必须按行处理：这些 import 有**多行**写法，用单行正则（/^import[\s\S]*?;/gm）会在
  // 第一个分号处停下，把紧跟其后的正常代码一起删掉（曾把 `cfg.socialV2.voice = {…}`
  // 整段吞掉，导致语音相关断言在虚拟环境里悄悄失真）。
  source = source.split(/\r?\n/).reduce((acc, line) => {
    if (acc.droppingImport) {
      if (/;\s*$/.test(line)) acc.droppingImport = false;
      return acc;
    }
    if (/^import[\s{*]/.test(line) || /^import\s+['"]/.test(line)) {
      if (!/;\s*$/.test(line)) acc.droppingImport = true;
      return acc;
    }
    acc.out.push(line);
    return acc;
  }, { out: [], droppingImport: false }).out.join('\n');
  source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(temp, 'src/bridge.js')).href));
  source = source.slice(0, source.indexOf("process.on('SIGINT'"));
  source = source.replace('  bot.onPrivateMessage(async (event) => {', `
  return {
    ensureSession, ensureSlangLearnerSession, resolvePresetName, deliverPrompt, drainPromptQueue,
    sendToQQ, sendStickerV2, handleIncoming, startConsoleServer, cfg, state, api, promptQueues,
    getSocialV2State, appendSocialV2Message, recordSentMessagesV2,
    buildWakePromptV2, buildWakeSnapshotV2, sendWakePromptV2, evaluateWakeTriggerV2, socialV2,
    formatCrossMemoryV2, crossMemoryConfig,
    refreshMode, modeAllowed, trackTurnEvent, replayPendingWakeReasonsV2,
    collectors, setupSleepTimerV2, pumpMux, handlePokeNotice,
    getInitialPrompt, setInitialPrompt, loadInitialPrompts, formatInitialPromptV2,
    initialPrompts, initialPromptMaxChars,
    extractMediaFromSegments, segmentsToText, fetchOneBotImage, fetchMediaData, resolveMediaList,
    emojiCdnCandidates, getImageDimensions, acceptImageBuffer, MAX_MEDIA_BYTES, bot,
    isConversationBusyV2, v2TurnStartAt, turnLeaseNoted, TURN_BUSY_LEASE_MS,
    settingFromDshNamespace, selfIdentityTextV2, buildWakeReminderPromptV2,
    getMode() { return currentMode; },
    // 私聊改进落地后的可测单元：提醒库、图片预处理、发送去重、记忆整理。
    reminderStore, prepareImageForModel, IMAGE_INLINE_MAX_BYTES, IMAGE_TARGET_EDGE,
    memoryConsolidationConfig, buildMemoryConsolidationPrompt, parseMemoryConsolidationJson,
    isDuplicateSendV2, noteSentV2,
    setSelfIdentity(display, id) {
      selfDisplayName = String(display ?? '');
      selfUserId = String(id ?? '');
      selfNickname = selfDisplayName.toLowerCase() || 'deepseek';
    },
    flushQueue, retireSession,
    voiceCfg, voiceLibrary, resolveVoicePathForV2, resolveVoicePathForOperator,
    voiceBudgetCheck, sendVoiceV2, sendVoiceForV2, assertOutboundAuditOk,
    setMode(value) { currentMode = value; },
    setReady(value) { dshReady = value; },
    setPresets(value) { dshPresetIds = value; dshDefaultPreset = 'standard'; },
    resetEpoch() { sessionEpoch++; },
    // 器官系统实例与「日程到点」这条链：R3 要验证「确认后才标已提醒 / 繁忙与限频不丢 /
    // 重启按原 ID 补投 / 超窗转待评估 / 结果未知先找证据」，必须能直接驱动并注入可控时钟。
    organs, runOrganDueTick, deliverScheduleDueFor, scheduleDueAllowedNow, scheduleDueHasEvidence,
    // 回合收尾的附加回调隔离（R9）：直接验「同步抛/异步 reject 都只记日志、不外溢」。
    runTurnEndHook,
    // 空闲上下文检查（R5）：要能确认「回合结束时没到空闲门槛会登记检查」，而不是一走了之。
    // 三个实现都在控制台闭包里，只能经 main 的前向引用转一手。
    maybeCompactIdleContextV2: (...args) => compactIdleContextForTurnEnd?.(...args),
    scheduleIdleContextCheck: (...args) => scheduleIdleContextCheckRef?.(...args),
    compactContextV2: (...args) => compactIdleContextCheckNowRef?.(...args),
    idleCompactRetryTimers,
  };
  bot.onPrivateMessage(async (event) => {`);
  const timers = new Set();
  const context = vm.createContext({
    fs, os, path, http, crypto, fileURLToPath, URL, Buffer, AbortSignal, console: { log() {}, error() {} },
    fetch: fakeFetch,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    // process 桩要带 env：voice-core / bridge 会读 process.env.FFMPEG_PATH、FFPROBE_PATH 等。
    // 之前只给 pid/platform/kill/exit，导致 `process.env.FFMPEG_PATH` 直接抛 TypeError。
    process: { pid: process.pid, platform: process.platform, kill: process.kill, uptime: () => 1, env: {}, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => ({ unref() {} }), clearInterval: () => {},
    NodeApiClient: class { constructor() { return api; } },
    SnowLumaWebSocketClient: FakeBot, text: (s) => s,
    discoverDshLaunchToken: () => '', unwrap, createTurnCollector,
    ...markdown, ...sensitive, ...wait, ...safeFetch, ...forward, ...slang, ...sticker,
    ...stickerMemory, ...stickerUsage, ...stickerTaste, ...stickerMedia, ...hotTrends,
    createStickerCatalog: (options) => createStickerCatalog({
      ...options,
      fetchImpl: async () => { throw new Error('offline fixture: gallery network disabled'); },
    }),
    ...modelPrices, ...tokenLedger, ...voiceLib, ...stateAcl, ...presetPrompt, ...roleCard,
    ...wakeRoleCard, ...wakeExtras, ...outgoingFilter, ...personaAudit,
    ...reminders, ...diaryLib, ...holidays, ...styleLearner, ...crossMemory, ...organsModule,
    ...proactivePlan, ...organsConfig,
    // wake-peak 的三个别名导入（bridge.js:32-34），展开模块拿不到别名。
    hasPeakScheduleProbabilityV2: wakePeak.hasScheduleProbabilityForGroup,
    normalizePeakScheduleV2: wakePeak.normalizePeakSchedule,
    peakScheduleProbabilityV2: wakePeak.scheduleProbabilityForGroup,
    // bridge.js 里是 `isValidDay as isValidDayKey` 别名导入，展开模块拿不到别名。
    isValidDayKey: diaryLib.isValidDay,
    // bridge.js 用 `displayName as crossDisplayName` 别名导入，展开模块拿不到别名。
    crossDisplayName: crossMemory.displayName,
    // bridge.js 顶层有 `const execFileAsync = promisify(execFile)`（图片降采样用），
    // 测试里不该真的 spawn ffmpeg：桩成"什么都不产出"，prepareImageForModel 会走失败回退分支。
    execFile: () => {},
    promisify: () => async () => ({ stdout: '', stderr: '' }),
    // 语音转写同理：不起 whisper、不碰网关，直接回空串（调用方本来就有 catch 回退）。
    createRecordAsr: () => ({ transcribeRecordSegment: async () => '', cacheSize: () => 0 }),
    // ACL 收紧会 spawn icacls 去改**真实**文件系统；测试不该做这件事（同理见下面的
    // cleanupTemp / processAudioVolume 桩）。桩成成功，让 hardenStateDirAcl 走正常分支。
    hardenDir: () => ({ ok: true, detail: 'stub' }),
    // 音量靠 ffmpeg；测试环境不该真跑 ffmpeg（也不该在沙箱里 spawn）。
    // 默认桩成"按倍数记账但不转码"，调用方可用 globals 覆盖来断言真实行为。
    processAudioVolume: async (file, { volume = 1, normalize = false, loudness = 'normal' } = {}) => {
      const v = Number(volume);
      const changed = normalize === true || Math.abs(v - 1) > 1e-9;
      return {
        path: changed ? `${file}.vol` : file,
        converted: changed,
        applied: changed,
        volume: normalize ? 1 : v,
        loudness: normalize ? -16 : null,
        mode: normalize ? 'loudnorm' : (changed ? 'volume' : 'original'),
        detail: normalize ? `智能音量（响度归一 ${loudness === 'loud' ? -13 : loudness === 'quiet' ? -20 : -16} LUFS）`
          : (changed ? `音量 ${Math.round(v * 100)}%` : '原始音量')
      };
    },
    cleanupTemp: () => {},
    ...globals,
  });
  // Execute the pure model view in the bridge realm. Its plain-object checks
  // should see the same prototypes as real bridge messages, just as in Node.
  const modelViewSource = fs.readFileSync(path.join(root, 'src/qq-model-view.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${modelViewSource}\nreturn { compactModelMessage, compactModelData, serializeModelData }; })());`, context);
  // Router plain-object checks must run in the same realm as the bridge's config,
  // just like production. Importing the class from the outer test realm rejects
  // otherwise-valid HTTP request bodies solely because their prototypes differ.
  const routerSource = fs.readFileSync(path.join(root, 'src/core/session-router.mjs'), 'utf8').replace(/^export /gm, '');
  const policiesSource = fs.readFileSync(path.join(root, 'src/core/session-policies.mjs'), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${routerSource}\n${policiesSource}\nreturn { buildSessionRouterFromOverrides, sessionPolicyFingerprint }; })());`, context);
  vm.runInContext(source + '\nglobalThis.auditReady = main();', context);
  const bridge = await context.auditReady;
  bridge.setPresets(['standard', 'qq-chat', 'qq-chat-v2']);
  bridge.setReady(true);
  return { ...bridge, calls, temp, async close() {
    for (const timer of timers) clearTimeout(timer);
    fs.rmSync(temp, { recursive: true, force: true });
  } };
}
