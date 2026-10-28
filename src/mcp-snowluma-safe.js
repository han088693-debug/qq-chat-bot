// 安全版 QQ MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 安全设计：
// - 只暴露聊天所需的**安全动作子集**（查状态/查群/查消息/发消息），
//   不暴露任何管理类动作（禁言、踢人、改群设置、文件上传下载等）。
// - 发送类工具强制校验白名单：目标群/私聊必须命中 config.json 的
//   allow.groups / allow.private，否则拒绝 —— agent 只能往被允许的地方发消息。
// - 所有调用走 OneBot HTTP API（httpUrl + accessToken）。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 出站文本的敏感信息拦截**统一由桥接负责**（bridge.js 的 auditAndSend / 各发送端点的
// SENSITIVE_RE 校验）：所有 QQ 发送都经由桥接 HTTP API，因此 MCP 侧不再重复实现一遍。
// 这里 import 只用于「出站审计口径一致」的说明，不在 MCP 内做拦截——
// 在 MCP 里拦会连「安全拒绝理由」都拿不到，反而让模型无法把话说清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData } from './qq-model-view.js';
// 日记不走本地文件读写：按会话隔离后，写入/读取都通过 bridge 的
// /api/socialV2/diary/* 端点（用 x-agent-token 反查会话 key），见 src/bridge.js。
import { addKnowledge, searchKnowledge, recentKnowledge, deleteKnowledge, pruneKnowledge, consolidateKnowledge, formatKnowledgeEntry } from './knowledge-lib.js';
import { nowPlaying } from './music-now.js';
import { registerQqagentSkills } from './qqagent-skills-host.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();

function getConfig() {
  return loadConfig();
}

function getAccess() {
  const c = getConfig();
  return {
    allowGroups: (c.allow?.groups ?? []).map(String),
    allowPrivate: (c.allow?.private ?? []).map(String),
    denyGroups: (c.deny?.groups ?? []).map(String),
    denyPrivate: (c.deny?.private ?? []).map(String),
    allowAllWhenEmpty: c.allowAllWhenEmpty === true
  };
}

function getOneBotConfig() {
  const c = getConfig();
  return {
    httpUrl: (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: c.snowluma?.accessToken ?? ''
  };
}

// 与 bridge.allowed 保持一致：allow 列表为空时按 allowAllWhenEmpty 放行
function isAllowed(allowList, denyList, id, allowAllWhenEmpty) {
  const s = String(id);
  if (denyList.includes(s)) return false;
  if (allowList.length > 0) return allowList.includes(s);
  return allowAllWhenEmpty;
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

// 说明：本文件曾经有一对 escapeCqText() / messageSegments()，用于在 MCP 侧构造消息段。
// 它们从来没有被任何工具调用（发送一律走桥接的 /api/send/*，由桥接统一构造文本段并做
// CQ 转义，见 bridge.js 的 onebotSend），属于"看起来在防护、实际是死代码"的假安全。
// 这里直接删除，避免以后有人以为 MCP 侧还有一道 CQ 转义而放松桥接那一层。

async function onebot(action, params = {}) {
  const { httpUrl, token } = getOneBotConfig();
  const res = await fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址' : '';
    throw new Error(`HTTP ${res.status}${hint}`);
  }
  const body = await res.json();
  if (body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot ${action} 失败: retcode=${body.retcode} ${body.wording ?? ''}`);
  }
  return body.data;
}

// 桥接控制台/内部 Agent API 访问：二代仿真模式的状态工具都通过这里读写桥接内存态。
function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}
function readConsoleToken() {
  // 每次请求都重新读取，优先 config.json 里的 consoleToken，其次 state/console-token，
  // 避免 token 变化后 MCP 仍使用启动时缓存的旧值导致一直 401。
  //
  // 必须与桥接的校验口径**完全一致**（bridge.js 的 startConsoleServer：长度 16~128、
  // 只允许 [A-Za-z0-9_-]，不合法就忽略并回退 state/console-token）。否则用户手填一个
  // 短令牌时桥接会正常运行，而 MCP 拿着这个桥接根本不认的值去请求 —— 每个工具都 401，
  // 且错误信息里看不出原因是"config.json 里的令牌格式不合法"。
  try {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    const tokenFile = path.join(ROOT, 'state', 'console-token');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 把桥接返回的 `error` 变成可读文本。
 *
 * 为什么必须有：桥接个别分支会回一个**对象**（例如 `{code, message}`），直接
 * `new Error(obj)` 会把它 String 成 "[object Object]" —— 模型和运维都读不到任何信息。
 * r3 的已知未修项里就记着 `qq_wait_for_messages` 出现过 `error: "\"Error: [object Object]\""`。
 */
function errorText(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 500);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

async function agentApi(path, init = {}) {
  const timeoutMs = init.timeoutMs || 15000;
  const { timeoutMs: _omit, ...rest } = init;
  const headers = agentHeaders(rest.headers);
  const res = await fetch(`${agentApiBase()}${path}`, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const error = new Error(errorText(body?.error, `桥接 API HTTP ${res.status}`));
    error.statusCode = res.status;
    error.body = body;
    throw error;
  }
  // 桥接的部分端点会用 200 + {ok:false,error} 表达业务失败（例如发送被审计拦截）。
  // 不检查 body.ok 会把「被拦截」当成「发送成功」上报给模型 —— 模型据此认为消息已发出，
  // 于是不再重试也不告诉用户，是典型的静默错误。
  if (body && typeof body === 'object' && body.ok === false) {
    const error = new Error(errorText(body.error, '桥接 API 返回 ok:false（未说明原因）'));
    error.body = body;
    throw error;
  }
  return body;
}

/**
 * 发送类工具的失败文案：桥接的部分成功响应（sent/partial/stickerSkipped）
 * 不能让模型误以为「全都失败了」而整批重发。这里把已落地的部分明确写出来。
 */
function agentSendErrorText(error, prefix) {
  const body = error?.body;
  const bits = [];
  if (Number(body?.sent) > 0) bits.push(`已发出 ${Number(body.sent)} 条`);
  if (body?.partial) bits.push('本次属于部分成功');
  if (body?.stickerSkipped) bits.push('表情没有发出');
  if (body?.stickerWarning) bits.push(`表情未发：${String(body.stickerWarning).slice(0, 120)}`);
  const tail = bits.length ? `（${bits.join('；')}；不要重发已经发出的部分）` : '';
  return `${prefix}：${error?.message ?? error}${tail}`;
}

/**
 * 桥接 API 请求头（含控制台令牌、x-agent-call 与调用方附加头）。
 * 拆出来是为了长轮询通道复用同一套鉴权，避免两条通路口径漂移。
 */
function agentHeaders(extra = {}) {
  const consoleToken = readConsoleToken();
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(extra ?? {})
  };
  // 声明「这是一次智能体调用」。桥接据此把「没带会话令牌」判定为**拒绝**，而不是
  // 退化成「管理端全权」——所以这个头绝不能随 token 一起被省略。历史上 331/355/379/877
  // 行用 `...(token ? {headers:{...}} : {})` 把整个头省掉了，于是「模型漏传 token」
  // 不是被拒绝，反而提权成控制台权限（confused deputy）。
  // 令牌本身仍然只在真有时才发：/api/status 的模式探测（legacyReadToolAllowed）本来就是
  // 无令牌调用，桥接对它单独放行并按最小对象返回。
  headers['x-agent-call'] = '1';
  return headers;
}

/**
 * 长轮询专用 POST（`node:http`，不经过 undici）。
 *
 * 为什么必须单独一条：Node 的全局 `fetch` 是 undici，自带 300 秒 `headersTimeout`。
 * 而 `qq_wait_for_messages` 的常规用法就是 `timeoutMs=300000` 的沉睡前观察 ——
 * 客户端会在第 301 秒以 `fetch failed / Headers Timeout Error` 断掉，桥接侧的
 * 长轮询却还在跑满自己的预算：AI 拿不到结果只能重试，而 `activeWaits` 仍占着会话
 * （重新等待被 429），于是空转烧 token（见 issue #24）。`node:http` 没有默认响应超时，
 * 超时完全由这里的计时器按调用方预算控制。
 */
function agentApiLongPoll(path, init = {}) {
  const timeoutMs = Math.max(1000, Number(init.timeoutMs) || 15000);
  const url = new URL(`${agentApiBase()}${path}`);
  const body = init.body == null ? '' : String(init.body);
  const headers = agentHeaders(init.headers);
  headers['content-length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let res;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`等待超时（${Math.round(timeoutMs / 1000)}s）`);
      finish(error);
      req?.destroy(error);
      res?.destroy();
    }, timeoutMs);
    timer.unref?.();
    try {
      req = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: init.method || 'GET',
        headers,
        timeout: 0
      }, (response) => {
        res = response;
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          // 桥接的 wait 响应本来就是小 JSON；超过 4MB 说明对端异常，别把内存吃光。
          if (size > 4 * 1024 * 1024) {
            finish(new Error('等待响应体过大，已中止'));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(new Error('等待响应中断')));
        response.on('close', () => { if (!response.complete) finish(new Error('等待响应中断')); });
        response.on('end', () => {
          if (settled) return;
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
          const status = response.statusCode || 0;
          if (status < 200 || status >= 300) {
            finish(new Error(errorText(parsed?.error, `桥接 API HTTP ${status}`)));
            return;
          }
          if (parsed && typeof parsed === 'object' && parsed.ok === false) {
            finish(new Error(errorText(parsed.error, '桥接 API 返回 ok:false（未说明原因）')));
            return;
          }
          finish(null, parsed);
        });
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function authorizeRead(key) {
  // 会话令牌必须显式携带：桥接已把空令牌的请求一律拒绝（避免把该端点变成免鉴权入口）。
  // 旧只读工具没有令牌，因此它们改由 legacyReadToolAllowed() 做模式判定，不再调用本函数。
  throw new Error('旧只读工具没有会话令牌；请使用带会话令牌的 v2 读工具');
}

// 旧只读工具（qq_status 之外的 qq_list_groups / qq_get_group_members / qq_get_group_history）
// 没有会话令牌，因此**只能在封闭 agent（管理员私聊）里使用**。
//
// 这里用「确认是 closed-agent 才放行」的白名单写法，而不是「看到 reserved2 就拒绝」的黑名单写法：
// 桥接的 /api/status 在「带 agent 令牌」时返回的是最小状态对象（不含 mode 字段），
// 用 `status?.mode === 'reserved2'` 判断会得到 undefined ⇒ 黑名单判定为假 ⇒ 旧工具被放行，
// 等于在二代仿真模式下把白名单群名、群成员名单注入模型上下文。
async function legacyReadToolAllowed() {
  const status = await agentApi('/api/status');
  return String(status?.mode ?? '') === 'closed-agent';
}

const server = new McpServer({ name: 'snowluma-safe', version: '0.2.0-r5' });

// ── 工具开关必须在**注册期**生效，而不是只在校验期 ──────────────────────────
//
// 为什么：每个工具的描述 + 参数 schema 都会随 system prompt 在**每一次**请求里重发
// （实测 41 个工具约 8.8k token）。只在校验时 403 的话，被关掉的工具依然占着上下文、
// 依然会让模型看见并调用它（然后拿到一个错误），等于「关了个寂寞」。
//
// 这里用一个注册过滤器统一处理：开关关闭 ⇒ 该工具根本不注册 ⇒ 既省 token 又不给模型误调的机会。
// DSH 在启动时读取工具清单，所以关掉/打开后需要重启 DSH 才会刷新（控制台面板已注明）。
//
// 只列**各模式共用的工具不在其中**：qq_send_group_message / qq_send_private_message / qq_reply
// 同时服务 chat / reserved / closed-agent 模式，用 v2 的开关去决定它们是否注册会误伤其它模式，
// 所以这三个仍然只在调用时由桥接校验。
const TOOL_CONFIG_FLAGS = {
  qq_get_prompt: 'getPrompt',
  qq_get_unread_messages: 'getUnread',
  qq_get_recent_messages: 'getRecent',
  qq_social_state: 'socialState',
  qq_mark_read: 'markRead',
  qq_set_wake_config: 'setWakeConfig',
  qq_send_burst: 'sendBurst',
  qq_send_message: 'sendMessage',
  qq_wait_for_messages: 'waitMessages',
  qq_report_feedback: 'feedback',
  qq_get_my_recent_messages: 'getMyRecent',
  qq_get_message_detail: 'getMessageDetail',
  qq_get_active_members: 'getActiveMembers',
  qq_memory_append: 'memory',
  qq_memory_query: 'memory',
  qq_memory_remove: 'memory',
  qq_memory_clear: 'memory',
  qq_set_reminder: 'reminder',
  qq_list_reminders: 'reminder',
  qq_cancel_reminder: 'reminder',
  qq_slang_query: 'slangQuery',
  qq_slang_submit: 'slangSubmit',
  qq_send_voice: 'sendVoice',
  qq_list_voices: 'sendVoice',
  // 下面这些曾经漏登记。漏一个不是"多注册一个工具"那么轻：桥接那边按 `v2ToolEnabled(flag)`
  // 在**调用期**一律 403，而这里不登记就等于"控制台显示已关闭、模型每次请求仍收到它的完整
  // 描述与参数 schema，然后调用它、再拿到 403"——既白烧 token（本文件开头 176 行起就是为省这份
  // token 才改注册期过滤的），又诱导模型误调。`qq_set_sticker_remark` 默认就是 `false`
  // （见 bridge.js 的 socialV2.tools 默认表），所以此前它一直是"默认关闭却仍然可见"。
  qq_send_poke: 'sendPoke',
  qq_get_message_images: 'getImages',
  qq_get_forward_msg: 'getForwardMsg',
  qq_list_stickers: 'listStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_send_sticker: 'sendSticker',
  qq_send_image: 'sendImage',
  qq_list_images: 'listImages',
  qq_topup_qr: 'topupQr',
  qq_collect_sticker: 'collectSticker',
  qq_get_self_image: 'getSelfImage',
  qq_sticker_note: 'stickerNote',
  qq_sticker_remember: 'stickerRemember',
  qq_set_sticker_remark: 'setStickerRemark',
};
const disabledTools = [];
// 只服务群聊的工具：`socialV2.privateOnly: true` 时直接不注册（这个 bot 只跑私聊）。
// 为什么放注册期：这些工具（尤其 qq_list_groups / qq_get_group_members / qq_get_group_history）
// 在桥接那边**没有**工具开关，只能在这里拦；留着就是每次请求都白送几份 schema 给模型。
const GROUP_ONLY_TOOLS = new Set(['qq_list_groups', 'qq_get_group_members', 'qq_get_group_history', 'qq_send_group_message']);
{
  const registerTool = server.tool.bind(server);
  server.tool = (name, ...rest) => {
    if (cfg.socialV2?.privateOnly === true && GROUP_ONLY_TOOLS.has(name)) {
      disabledTools.push(`${name}(privateOnly)`);
      return undefined;
    }
    const flag = TOOL_CONFIG_FLAGS[name];
    if (flag && cfg.socialV2?.tools?.[flag] === false) {
      disabledTools.push(`${name}(${flag})`);
      return undefined;
    }
    return registerTool(name, ...rest);
  };
}

server.tool(
  'qq_status',
  '查询 QQ 机器人登录状态与账号信息（只读）。',
  {},
  async () => {
    try {
      const login = await onebot('get_login_info');
      let status = {};
      try { status = await onebot('get_status'); } catch {}
      return { content: [{ type: 'text', text: serializeModelData({ ...login, online: status.online, good: status.good }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_list_groups',
  '列出机器人所在的全部 QQ 群（只读）：群号、群名。',
  {},
  async () => {
    // 旧只读工具没有 agent token：只允许在封闭 agent（管理员私聊）里使用。
    // 判定失败一律拒绝（fail-closed），不依赖「看到某个模式才拒绝」的黑名单写法。
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝执行：${error?.message ?? error}` }], isError: true };
    }
    try {
      const a = getAccess();
      const data = await onebot('get_group_list');
      const list = (Array.isArray(data) ? data : (data?.data ?? []))
          .filter((g) => isAllowed(a.allowGroups, a.denyGroups, g.group_id, a.allowAllWhenEmpty))
          .map((g) => ({ group_id: g.group_id, group_name: g.group_name }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_group_members',
  '列出指定群的成员列表（只读）：QQ 号、昵称、群名片。',
  { groupId: z.union([z.number(), z.string()]).describe('群号') },
  async ({ groupId }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${error?.message ?? error}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
    }
    try {
      const data = await onebot('get_group_member_list', { group_id: Number(g) });
      const list = (Array.isArray(data) ? data : (data?.data ?? [])).map((m) => ({ user_id: m.user_id, nickname: m.nickname, card: m.card }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_group_history',
  '获取指定群的最近消息历史（只读）。messageSeq 可选：从该消息序号往前取。注意：是否可用取决于 SnowLuma 是否实现 get_group_msg_history。',
  { groupId: z.union([z.number(), z.string()]).describe('群号'), messageSeq: z.number().optional().describe('起始消息序号（可选）') },
  async ({ groupId, messageSeq }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${error?.message ?? error}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
    }
    try {
      const params = { group_id: Number(g) };
      if (messageSeq !== undefined) params.message_seq = messageSeq;
      const data = await onebot('get_group_msg_history', params);
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_group_message',
  '向指定 QQ 群发送一条纯文本消息；如需引用某条消息，可传 replyToMessageId（非零整数，可为负数），可先用 qq_get_recent_messages / qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；reserved2 下调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/group', {
        method: 'POST',
        // token 既放 body（兼容旧调用）又放 header：桥接的「agent 流量」判定基于 header，
        // 只带 body 会让这条请求在桥接眼里像控制台请求，绕过 agent 专用的闸门与审计。
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_reply',
  '在指定 QQ 群里引用/回复某条消息，并发送一条文本。适合群消息很多、需要明确“我回的是哪条”时使用；replyToMessageId 是被引用消息的 id（非零整数，QQ 消息 id 可能为负数），可先用 qq_get_recent_messages / qq_get_unread_messages / qq_get_message_detail 查到具体消息内容和 id。发送前桥接会校验该 id 存在且属于当前会话。二代模式下这是你正常可用的引用工具，但不要每条都引用。只有以下情况才需要引用：① 你这条消息指向的人或消息并非最新一条别人的消息（也就是你在回更早的某条）；② 你连续几句话里不同消息指代的是不同的消息或不同的人。其他情况（上下文唯一、刚在接同一条最新消息）不要引用，别让对方猜，也别为了用工具而用。reserved2 下调用时必须携带会话令牌 token。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    replyToMessageId: z.union([z.number(), z.string()]).describe('被引用/回复的消息 id（非零整数，可为负数）'),
    message: z.string().describe('要发送的文本，纯文本，不要用 Markdown 或 CQ 码'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, replyToMessageId, message, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/reply', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), replyToMessageId, message: cleanMessage, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_private_message',
  '向指定 QQ 好友发送一条私聊消息。若提供 replyToMessageId，会以 QQ 引用/回复形式发出（引用条 + 文本）。replyToMessageId 必须是非零整数消息 id（QQ 消息 id 可能为负数），可先用 qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标 QQ 必须命中系统白名单（config.json 的 allow.private），否则拒绝。',
  {
    userId: z.union([z.number(), z.string()]).describe('好友 QQ 号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ userId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/private', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ userId: String(userId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 二代仿真模式（reserved2）工具 ─────────────────────────────────────────
server.tool(
  'qq_get_prompt',
  '查看当前二代仿真模式的提示词/角色/推荐值/可用工具/当前唤醒配置（只读）。',
  { key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/prompt?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取提示词失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_unread_messages',
  '查看未读消息，不自动标记已读。大量积压或快照 partial=true 时，用 afterSeq=readThroughSeq 从水位后按时间顺序补读；从最早未读开始传 0。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 30，最大 100'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('读取本地 seq 大于此水位的最早一页；省略则沿用返回最新一页的旧行为')
  },
  async ({ key, token, limit, afterSeq }) => {
    try {
      const data = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${limit ?? 30}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取未读消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_recent_messages',
  '查看指定会话的最近消息（只读），支持 offset 扩大范围。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 20，最大 100'),
    offset: z.number().optional().describe('跳过最近 N 条，用于向前翻看更早消息，默认 0')
  },
  async ({ key, token, limit, offset }) => {
    try {
      const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit ?? 20}&offset=${offset ?? 0}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取最近消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_social_state',
  '查看指定会话的二代仿真状态：WakeConfig、未读数、上次唤醒原因、上次发言时间等（只读）。',
  { key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/state?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取状态失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_mark_read',
  '将指定会话已查看的未读消息标记为已读。throughSeq 使用最近读取结果的 readThroughSeq，避免清除读取后才到达的新消息；省略 throughSeq 会按旧行为清空当前全部未读，因此推荐始终带上水位。决定潜水/收尾时直接 mark_read 即可，不需要先用 qq_wait_for_messages 做长时间观察；桥接会在服务端等 2 分钟安静窗口，期间有人发新消息会自动取消潜水并叫醒你。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('本次确认已读的消息水位，使用已查看结果中的 readThroughSeq；不会清除更晚到达的消息')
  },
  async ({ key, token, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/mark-read', { method: 'POST', body: JSON.stringify({ key, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `标记已读失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_wake_config',
  '设置指定会话的二代唤醒配置：mode/无限期或有限时间/提前唤醒条件（@、名字、关键词、提问、拍一拍、概率、anyMessage、指定成员）。triggers.speakerIds 是可选的“指定群友发言唤醒”：填一个或多个群友 QQ 号后，只要其中任意一位在群里发言就会唤醒你；不设置则不启用。适合在等某个人回复、或某人反应慢怕错过时使用。triggers.poke 开启后，群里有人拍一拍（包括拍你或拍别人）会唤醒你。决定潜水/收尾时直接设置即可，不需要先用 qq_wait_for_messages 做长时间观察；桥接会在服务端等 2 分钟安静窗口，期间有人发新消息会自动取消潜水并叫醒你。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('可同时确认已读：使用已查看结果中的 readThroughSeq，省去额外 qq_mark_read；不传则只设置唤醒配置。若 markRead 工具被关闭，该水位会被忽略，本工具只设置唤醒配置'),
    config: z.object({
      mode: z.enum(['diving', 'active']).optional().describe('diving=潜水，active=活跃（anyMessage 开启）'),
      infinite: z.boolean().optional().describe('true=无限期，只有条件命中才唤醒；false=有限时间'),
      sleepMs: z.number().optional().describe('有限潜水毫秒数（从当前时间起算）'),
      sleepUntil: z.string().optional().describe('有限潜水截止时间 ISO 字符串，优先级高于 sleepMs'),
      triggers: z.object({
        atMention: z.boolean().optional().describe('被 @ 或引用自己时唤醒'),
        nameMention: z.boolean().optional().describe('被叫名字/昵称时唤醒'),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional().describe('指定群友 QQ 号数组：这些群友中任意一位发言时唤醒（可选，最多 20 个，不设置则不启用；私聊不适用，设置会被桥接清除；可从 qq_get_active_members / qq_get_group_members / qq_get_message_detail 的 userId/user_id 获取）'),
        keywords: z.array(z.string()).optional().describe('出现任意关键词时唤醒'),
        question: z.boolean().optional().describe('被直接提问/点名挑战时唤醒'),
        poke: z.boolean().optional().describe('有人拍一拍时唤醒（群聊包括拍你和拍别人，私聊为对方拍你）'),
        anyMessage: z.boolean().optional().describe('任意新消息都唤醒（活跃模式）'),
        probability: z.number().optional().describe('普通消息按该概率随机唤醒（0~1）')
      }).optional(),
      batchWindowMs: z.number().optional().describe('多条消息合并唤醒窗口（毫秒，>=1000）')
    }).describe('要设置的唤醒配置，缺省字段保留原值')
  },
  async ({ key, token, config, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/wake-config', { method: 'POST', body: JSON.stringify({ key, config, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `设置唤醒配置失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_burst',
  '在指定 QQ 群分多条发送消息（二代仿真模式专用，保留兼容；新回复优先用 qq_send_message）。一次调用算一次完整回复：桥接按真人化随机间隔逐条发出，全部发完后只进入一次整次回复的冷却。暂不支持引用，需要引用或“文字+表情”请用 qq_send_message。注意：数组里的每个字符串就是一条 QQ 消息，字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.array(z.string()).min(1), z.string()]).describe('要发送的消息数组，每条为纯文本；也兼容传入 JSON 数组字符串')
  },
  async ({ groupId, token, messages }) => {
    try {
      const key = `group:${groupId}`;
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-burst', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `分条发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_message',
  '统一发送工具：一次调用 = 一次完整回复。messages 可传一条或多条文字，stickerId 可选追加一张表情（QQ 收藏，或仅私聊可用的外部梗图 ext:…；表情会作为最后一条独立气泡发出）。桥接按真人节奏逐条发送，整次回复只进入一次冷却（文字、图片、表情共用同一个会话冷却，以接口返回的剩余秒数为准）。因此不要把“多条文字”或“文字+表情”拆成多次工具调用，否则第二次会撞冷却。字符串=一条消息，数组=多条消息；每个字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。只有以下情况才需要传 replyToMessageId 引用：① 你这条消息指向的人或消息并非最新一条别人的消息（也就是你在回更早的某条）；② 你连续几句话里不同消息指代的是不同的消息或不同的人。其他情况（上下文唯一、刚在接同一条最新消息）不要引用，别让对方猜，也别为了用工具而用。一次调用可以同时完成发送、标已读、设下一次唤醒：能收尾时带 throughSeq / nextWake，不要再拆成三次工具调用；nextWake 字段同 qq_set_wake_config 的 config。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.string(), z.array(z.string()).min(1)]).describe('要发送的内容：字符串=一条；数组=分多条'),
    stickerId: z.string().optional().describe('可选：在最后一条文字后追加一张表情（qq_list_stickers 的 id / md5 / url，或私聊的 ext: 外部梗图）。表情作为下一条独立气泡发出，整次回复仍只计一次冷却'),
    stickerAuto: z.boolean().optional().describe('这张表情是不是你主动想配的（不是对方点名要）。主动配图会受每会话频率/去重限制；对方明确要图时传 false'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中用于点名某个人；与引用二选一即可，不要滥用）'),
    gapMode: z.enum(['auto', 'fixed', 'byLength']).optional().describe('auto=桥接随机；fixed=固定间隔；byLength=按字数计算'),
    gapMs: z.number().optional().describe('fixed 模式下的统一间隔（毫秒）'),
    gaps: z.array(z.number()).optional().describe('fixed 模式下逐条间隔（长度=条数-1）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('发送成功后一起确认已读：用最近读取结果的 readThroughSeq；只有至少发出一条才生效，失败不回滚已发送消息'),
    nextWake: z.object({
      mode: z.enum(['diving', 'active']).optional().describe('diving=潜水，active=活跃（anyMessage 开启）'),
      infinite: z.boolean().optional().describe('true=无限期，只有条件命中才唤醒；false=有限时间'),
      sleepMs: z.number().optional().describe('有限潜水毫秒数（从当前时间起算）'),
      sleepUntil: z.string().optional().describe('有限潜水截止时间 ISO 字符串，优先级高于 sleepMs'),
      triggers: z.object({
        atMention: z.boolean().optional(),
        nameMention: z.boolean().optional(),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional(),
        keywords: z.array(z.string()).optional(),
        question: z.boolean().optional(),
        poke: z.boolean().optional(),
        anyMessage: z.boolean().optional(),
        probability: z.number().optional()
      }).optional(),
      batchWindowMs: z.number().optional().describe('多条消息合并唤醒窗口（毫秒，>=1000）')
    }).optional().describe('发送成功后一起设置下一次唤醒（字段同 qq_set_wake_config 的 config）；设置失败只返回 wakeSet=false，不影响已发送消息')
  },
  async ({ key, token, messages, stickerId, stickerAuto, replyToMessageId, atUserId, gapMode, gapMs, gaps, throughSeq, nextWake }) => {
    try {
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages, stickerId: stickerId ? String(stickerId) : undefined, stickerAuto: stickerAuto === true, replyToMessageId, atUserId: atUserId ?? null, gapMode, gapMs, gaps, throughSeq, nextWake }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: agentSendErrorText(error, '发送失败') }], isError: true };
    }
  }
);

if (cfg.socialV2?.tools?.sendPoke !== false) {
  server.tool(
    'qq_send_poke',
    '发送 QQ 拍一拍（群聊/私聊）。适合用“戳一下”代替一句废话、提醒对方、自然回应别人的拍一拍，或偶尔主动戳一下正在聊的人/熟人——这样更拟真；但别频繁，真人不会一直戳人。群聊必须传 targetUserId（要拍的群友 QQ 号，可从 qq_get_active_members / qq_get_message_detail 的 userId 获取）；私聊可不传 targetUserId（默认拍当前私聊对象）。reserved2 下必须携带会话令牌 token，发送会受桥接白名单与发送频率限制。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('要拍的群友 QQ 号（群聊必填；私聊可选）')
    },
    async ({ key, token, targetUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({ key, targetUserId: targetUserId != null ? String(targetUserId) : '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

server.tool(
  'qq_wait_for_messages',
  '等待分两种用途。首答前已读消息、只想确认有没有补充：用 purpose="reply"，按最后来信时间补足 quietMs 静默，已安静足够就立即返回；读取/思考时新到的消息也会返回，新消息重算静默。timeoutMs 是最长预算，不要求等满；预算到但 quiet=false 不代表对方已说完。等对方继续说或等回复：用默认 purpose="messages"；先等新消息，收到后才按 quietMs 等静默，没有新消息会等到 timeoutMs，单传 quietMs 不会缩短总等待。静默下限由后台配置，默认 10000ms。直接看 newMessages、unreadCount 和 readThroughSeq，返回消息无需重复查询；仍有未展示未读才补读。收尾/潜水不再需要用本工具做 2 分钟长观察：直接设置 mark_read 或 wake_config 即可，桥接会在服务端等安静窗口；长等待只用于确实想等对方补话的场景。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    purpose: z.enum(['messages', 'reply']).optional().describe('默认 messages：等新消息/回复；reply：回复前短静默，计入最后来信后已过去的时间。收尾/潜水不需要本工具长等待'),
    timeoutMs: z.number().optional().describe('等待预算毫秒数，默认 30000、最大 600000；reply 达到静默即返回，不必等满；messages 只在确实想等对方补话时用'),
    minNewMessages: z.number().optional().describe('仅 messages 用途：至少等到多少条新消息才进入静默窗口，默认 1；reply 用途会忽略它'),
    quietMs: z.number().optional().describe('静默窗口毫秒数，建议 10000~12000；reply 从最后来信开始计时，messages 只在等到新消息后计时；后台默认至少 10000')
  },
  async ({ key, token, purpose, timeoutMs, minNewMessages, quietMs }) => {
    try {
      // 必须走长轮询通道：全局 fetch（undici）有 300s headersTimeout，
      // 而沉睡前观察的预算就是 300s（见 agentApiLongPoll 的说明）。
      const data = await agentApiLongPoll('/api/socialV2/wait', {
        method: 'POST',
        body: JSON.stringify({ key, purpose, timeoutMs, minNewMessages, quietMs }),
        headers: { 'x-agent-token': token },
        timeoutMs: Math.min(725000, (Number(timeoutMs) || 30000) + Math.max(Number(quietMs) || 0, 10000) + 20000)
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `等待失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_report_feedback',
  '向控制台/管理端反馈 AI 遇到的问题、困惑或需要管理员介入的情况。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
    message: z.string().describe('反馈内容')
  },
  async ({ key, token, level, message }) => {
    try {
      const data = await agentApi('/api/socialV2/feedback', {
        method: 'POST',
        body: JSON.stringify({ key, level, message }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `反馈失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_my_recent_messages',
  '查看自己最近发过的消息（只读），避免重复/保持人设。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 10，最大 50')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/my-recent?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取自己消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_message_detail',
  '按 message_id / 本地 seq 查看单条消息的发送者、引用信息与正文（只读）。默认正文最多 200 字符预览；传 full=true 时按稳定 ID 返回完整原文（存储上限 8000 字符），textTruncated=false 且 fullTextRecoverable=true 表示已取回全文。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可能为负数，也可传本地 seq）'),
    full: z.boolean().optional().describe('true 时按稳定 ID 返回完整原文（存储上限 8000 字符），默认只返回 200 字预览')
  },
  async ({ key, token, messageId, full }) => {
    try {
      const data = await agentApi(`/api/socialV2/message-detail?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}${full ? '&full=1' : ''}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取消息详情失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_active_members',
  '查看最近活跃成员列表（只读），帮助判断话题参与者。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回人数，默认 10，最大 20')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取活跃成员失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_append',
  '记录一条轻量记忆：activeTopic=进行中的话题；pendingThought=你想说但还没说的话；memberImpression=对某位群友的印象。记忆会持久化，并在后续唤醒/qq_get_prompt 中自动出现。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().describe('记忆内容，例如话题、想说的话、对某人的印象标签'),
    extra: z.object({
      target: z.string().optional().describe('memberImpression 时的群友名字/昵称'),
      participants: z.array(z.string()).optional().describe('activeTopic 的参与者列表'),
      pendingQuestion: z.string().optional().describe('activeTopic 里还没问出口的问题'),
      motivation: z.string().optional().describe('pendingThought 的动机，如 curiosity/sociability'),
      expiresAtMs: z.number().optional().describe('pendingThought 过期毫秒数，默认 2 小时')
    }).optional().describe('附加信息')
  },
  async ({ key, token, category, content, extra }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-append', {
        method: 'POST',
        body: JSON.stringify({ key, category, content, extra: extra || {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_query',
  '查看当前会话的轻量记忆：进行中的话题、你想说但还没说的话、对群友的印象（只读）。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('可选：只看某一类记忆')
  },
  async ({ key, token, category }) => {
    try {
      const q = new URLSearchParams({ key });
      if (category) q.set('category', category);
      const data = await agentApi(`/api/socialV2/memory?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆读取失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_remove',
  '删除一条轻量记忆：activeTopic/pendingThought 用 content 匹配原文删除；memberImpression 用 target 参数指定群友名字删除。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().optional().describe('要删除的话题/想法原文（memberImpression 不需要）'),
    target: z.string().optional().describe('memberImpression 时要删除的群友名字')
  },
  async ({ key, token, category, content, target }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-remove', {
        method: 'POST',
        body: JSON.stringify({ key, category, content: content || '', target: target || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆删除失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_clear',
  '清空轻量记忆：不传 category 清空全部；传 activeTopic/pendingThought/memberImpression 只清空对应类别。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('要清空的类别，缺省清空全部')
  },
  async ({ key, token, category }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-clear', {
        method: 'POST',
        body: JSON.stringify({ key, category: category || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆清空失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_reminder',
  '设一个到点提醒：到时间后你会被唤醒一次，好把这件事说出来（例如「明天 9 点提醒他去开会」）。提醒存在本机文件里，DSH/桥接重启都不会丢；只会响一次。',
  {
    key: z.string().describe('会话 key，格式 private:QQ号 或 group:群号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    text: z.string().describe('到点要说的那件事，一句话（最多 200 字），例如「提醒他九点去开会」'),
    dueAt: z.number().describe('到点时间：毫秒时间戳（当前时间见唤醒提示的【当前时间】；最多提前 60 天）')
  },
  async ({ key, token, text, dueAt }) => {
    try {
      const data = await agentApi('/api/socialV2/reminder-add', {
        method: 'POST',
        body: JSON.stringify({ key, text, dueAt }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `设置提醒失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_list_reminders',
  '查看当前会话还没响的提醒（只读）。',
  {
    key: z.string().describe('会话 key，格式 private:QQ号 或 group:群号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
  },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/reminder-list?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询提醒失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_cancel_reminder',
  '取消一条还没响的提醒（需要先用 qq_list_reminders 拿到 id）。',
  {
    key: z.string().describe('会话 key，格式 private:QQ号 或 group:群号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    id: z.string().describe('提醒 id（qq_list_reminders 返回的 id）')
  },
  async ({ key, token, id }) => {
    try {
      const data = await agentApi('/api/socialV2/reminder-cancel', {
        method: 'POST',
        body: JSON.stringify({ key, id }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `取消提醒失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_write_diary',
  '写一条你自己的日记（私密，只属于当前这个 QQ 会话，别的会话看不到）。适合记真正发生的小事、心情、和对方有关的瞬间；不要每轮都写，不要写成汇报/客服周报。一天最多 20 条、单条最多 4000 字。',
  {
    text: z.string().describe('日记正文，用你自己的口气写，不要写成总结或客服周报'),
    title: z.string().optional().describe('可选短标题（最多 60 字）'),
    mood: z.string().optional().describe('可选心情，如 开心/别扭/有点困（最多 40 字）'),
    tags: z.array(z.string()).optional().describe('可选标签，最多 8 个（如 日常、他、群聊）'),
    token: z.string().describe('会话令牌（唤醒提示词里的【会话令牌】）；日记按会话隔离，用它决定写进哪一本')
  },
  async ({ text, title, mood, tags, token }) => {
    try {
      const data = await agentApi('/api/socialV2/diary/write', {
        method: 'POST',
        body: JSON.stringify({ text, title, mood, tags }),
        headers: { 'x-agent-token': token }
      });
      return {
        content: [{
          type: 'text',
          text: `日记已写入：${data.day} ${data.time}${data.title ? '（' + data.title + '）' : ''}；这本今天第 ${data.entriesToday} 条。`
        }]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `写日记失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_read_diary',
  '读你自己的日记（只读，只读当前会话这一本）：不传 day 时读最近 n 天，传 day 读指定日期。用于保持连续性，不要整段念给别人听。',
  {
    n: z.number().int().min(1).max(7).optional().describe('最近几天，默认 2，最多 7'),
    day: z.string().optional().describe('指定日期 YYYY-MM-DD；传了就只读这一天'),
    token: z.string().describe('会话令牌（唤醒提示词里的【会话令牌】）；日记按会话隔离，用它决定读哪一本')
  },
  async ({ n, day, token }) => {
    try {
      const qs = new URLSearchParams();
      if (n != null) qs.set('n', String(n));
      if (day) qs.set('day', String(day));
      const data = await agentApi(`/api/socialV2/diary/read${qs.size ? '?' + qs.toString() : ''}`, {
        headers: { 'x-agent-token': token }
      });
      // 器官系统上线后桥接返回 {lines:[...]}（已按档位/遗忘处理过）；旧版返回 {entries:[...]}。
      const lines = Array.isArray(data.lines) ? data.lines : null;
      if (lines) {
        if (!lines.length) return { content: [{ type: 'text', text: data.hint || '这本日记还是空的（或这几天没有记录）。' }] };
        const body = lines.join('\n');
        const text = body.length > 12000 ? `${body.slice(0, 12000)}\n…（已截断）` : body;
        return { content: [{ type: 'text', text }] };
      }
      const entries = Array.isArray(data.entries) ? data.entries : [];
      if (!entries.length) {
        return { content: [{ type: 'text', text: '这本日记还是空的（或这几天没有记录）。' }] };
      }
      const body = entries.map((entry) => `【${entry.day}】\n${entry.text}`).join('\n\n');
      const text = body.length > 12000 ? `${body.slice(0, 12000)}\n…（已截断）` : body;
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读日记失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_diary_act',
  '对已经写下的日记做后续操作（不是再写一条）：看全文/延长时间/升档/降档/搁着/记糊/划掉/恢复/补心情/翻心情。普通档 7 天、重要 21 天、刻骨铭心 90 天；到期前不翻看会自然变糊。划掉是软删，可在回收站恢复。参数里的 id 用 qq_read_diary 或本工具 detail 结果里的 id。',
  {
    action: z.enum(['detail', 'review', 'extend', 'promote', 'demote', 'park', 'unpark', 'blur', 'crossout', 'restore', 'note_mood', 'mood_history', 'recycle_list']).describe('要做的操作'),
    id: z.string().optional().describe('目标日记 id（recycle_list 不用传）'),
    note: z.string().optional().describe('详情备注（detail）/ 记糊时想留下的后半句（blur）/ 补心情（note_mood）'),
    mood: z.string().optional().describe('心情（note_mood），最多 40 字'),
    title: z.string().optional().describe('改标题（可选，最多 60 字）'),
    token: z.string().describe('会话令牌（唤醒提示词里的【会话令牌】）')
  },
  async ({ action, id, note, mood, title, token }) => {
    try {
      const data = await agentApi('/api/socialV2/organs/tool', {
        method: 'POST',
        body: JSON.stringify({ tool: 'diary.act', args: { action, id, note, mood, title } }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: data?.reply || '完成。' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `日记操作失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_schedule',
  '管你自己的日程（不是提醒闹钟）：写下要做的事、查、改、做完、取消。还能排一天的计划（plan：一次写 2–4 件、带时间）和睡前一句话复盘（review）。日程到期没做完会记成「没做成」，之后想起只会剩下模糊的印象（这件事本身不会通知你）。时间写具体：at（ISO，如 2026-10-25T09:00:00+08:00）或 day+time。',
  {
    action: z.enum(['add', 'list', 'update', 'done', 'cancel', 'delete', 'harden', 'plan', 'review']).describe('要做的操作'),
    at: z.string().optional().describe('时间：ISO 字符串，如 2026-10-25T09:00:00+08:00（add/update 用）'),
    day: z.string().optional().describe('日期 YYYY-MM-DD（没有 at 时和 time 一起用）'),
    time: z.string().optional().describe('时间 HH:mm（和 day 一起用）'),
    what: z.string().optional().describe('要做什么，一句话（add/update 用）'),
    id: z.string().optional().describe('日程 id（update/done/cancel/delete/harden 用）'),
    items: z.array(z.object({ time: z.string().optional(), what: z.string() })).optional().describe('plan：今天要做的事，2–4 件，如 [{time:"15:00",what:"写作业"}]'),
    note: z.string().optional().describe('可选备注；review 时是一句话复盘'),
    token: z.string().describe('会话令牌（唤醒提示词里的【会话令牌】）')
  },
  async ({ action, at, day, time, what, id, items, note, token }) => {
    try {
      const data = await agentApi('/api/socialV2/organs/tool', {
        method: 'POST',
        body: JSON.stringify({ tool: 'schedule.op', args: { action, at, day, time, what, id, items, note } }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: data?.reply || '完成。' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `日程操作失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_portrait',
  '管「我眼里的他」（画像）：加一条印象、验证/推翻旧印象、看、删；另管「称呼与边界」（怎么称呼、让叫什么、别叫什么、什么话题别碰、可以聊什么）。印象要具体（「嘴硬心软」可以，「善良」这种空话不要）。被验证会变强，被推翻会变弱，久不验证会自动变淡；强度到 85 可以升进日记当长期记忆。别把每句话都记成印象；称呼和边界只在对方明确说过时记，别自己猜。',
  {
    action: z.enum(['add', 'review', 'list', 'delete', 'promote', 'relation_set', 'relation_list', 'relation_delete']).describe('要做的操作'),
    fact: z.string().optional().describe('印象本身，一句话（add 用，最多 120 字）'),
    id: z.string().optional().describe('印象 id（review/delete/promote 用）'),
    holds: z.boolean().optional().describe('review：这次看起来还成立吗（true 变强 / false 变弱）'),
    source: z.string().optional().describe('可选来源，如「他说…」'),
    strength: z.number().int().min(20).max(100).optional().describe('可选初始强度，默认 50'),
    subject: z.string().optional().describe('relation_*：写清是谁（私聊用「对方」，群聊用群昵称）'),
    address: z.string().optional().describe('relation_set：希望你怎么称呼他（最多 20 字，空串清掉）'),
    nicknames: z.array(z.string()).optional().describe('relation_set：也叫过的昵称（最多 3 个，每个 12 字内）'),
    avoid: z.array(z.string()).optional().describe('relation_set：别叫的称呼 / 别碰的话题（最多 5 个，每个 24 字内）'),
    okay: z.array(z.string()).optional().describe('relation_set：明确说过可以聊的话题（最多 5 个，每个 24 字内）'),
    token: z.string().describe('会话令牌（唤醒提示词里的【会话令牌】）')
  },
  async ({ action, fact, id, holds, source, strength, subject, address, nicknames, avoid, okay, token }) => {
    try {
      const data = await agentApi('/api/socialV2/organs/tool', {
        method: 'POST',
        body: JSON.stringify({ tool: 'portrait.op', args: { action, fact, id, holds, source, strength, subject, address, nicknames, avoid, okay } }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: data?.reply || '完成。' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `画像操作失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_heart',
  '心绪：改「你怎么看自己」（≤150 字，只在关系真的变了时改）、往心绪手札里记一条情绪碎片（≤40 字，标签如 被冷落/想他/有点慌，3 天自然淡掉，同类只计数不催你发作）、或设一个动态心情（几小时后过期）。凌晨结算会从近三天手札里生底心情。心情只影响你怎么看世界，不影响对方欠你什么。',
  {
    action: z.enum(['set_cognition', 'note', 'set_mood', 'clear_mood', 'list_notes', 'status']).describe('要做的操作'),
    text: z.string().optional().describe('自我认知正文（set_cognition）或情绪碎片（note，最多 40 字）'),
    tag: z.string().optional().describe('情绪标签，如 被冷落/想他/有点慌（note 用）'),
    intensity: z.number().int().min(1).max(3).optional().describe('强度 1-3（note 用，默认 1）'),
    kind: z.enum(['base', 'dynamic']).optional().describe('设哪种心情（set_mood/clear_mood 用，默认 dynamic）'),
    word: z.string().optional().describe('心情词，如 有点闷/开心（set_mood 用）'),
    reason: z.string().optional().describe('原因，一小句（set_mood 用）'),
    until: z.string().optional().describe('动态心情什么时候失效（ISO；不填默认 6 小时后）'),
    token: z.string().describe('会话令牌（唤醒提示词里的【会话令牌】）')
  },
  async ({ action, text, tag, intensity, kind, word, reason, until, token }) => {
    try {
      const data = await agentApi('/api/socialV2/organs/tool', {
        method: 'POST',
        body: JSON.stringify({ tool: 'heart.op', args: { action, text, tag, intensity, kind, word, reason, until } }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: data?.reply || '完成。' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `心绪操作失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_search',
  '一次性搜你自己的日记、日程、画像、心绪（比挨个翻快）。想回忆某件事、某个日期、某个人名时用；可以限定只搜某一类。',
  {
    query: z.string().describe('要搜的词/句子'),
    kinds: z.array(z.enum(['diary', 'schedule', 'portrait', 'heart'])).optional().describe('只搜这几类；不填全搜'),
    limit: z.number().int().min(1).max(15).optional().describe('返回几条，默认 8'),
    token: z.string().describe('会话令牌（唤醒提示词里的【会话令牌】）')
  },
  async ({ query, kinds, limit, token }) => {
    try {
      const data = await agentApi('/api/socialV2/organs/tool', {
        method: 'POST',
        body: JSON.stringify({ tool: 'memory.search', args: { query, kinds, limit } }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: data?.reply || '没搜到。' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `搜索失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_organ_status',
  '看你这边器官的当前状态（日记几条、日程几条、画像几条、心情是什么、注入预算），调试用，闲聊时不用调。',
  {
    token: z.string().describe('会话令牌（唤醒提示词里的【会话令牌】）')
  },
  async ({ token }) => {
    try {
      const data = await agentApi('/api/socialV2/organs/tool', {
        method: 'POST',
        body: JSON.stringify({ tool: 'organ.status', args: {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: data?.reply || '（无状态）' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_knowledge_add',
  '把逛到/聊到的有用信息记进长期知识库（不是日记）。一条一个主题：标题短、正文 1–3 句写清结论和来源、打标签；别抄整篇帖子。同标题会更新而不是重复；每天最多 40 条。促销/活动/版本等时间敏感的用 expiresInDays 写几天后过期。',
  {
    title: z.string().describe('短标题，最多 80 字（同标题会覆盖更新）'),
    body: z.string().describe('正文：结论/要点 + 来源，1–3 句，最多 2000 字'),
    tags: z.array(z.string()).optional().describe('标签，最多 8 个（如 Steam、打折、操作、小黑盒）'),
    source: z.string().optional().describe('来源，如 小黑盒/Steam 分区、实机'),
    importance: z.number().int().min(1).max(5).optional().describe('重要度 1–5，默认 3'),
    expiresInDays: z.number().int().min(1).max(365).optional().describe('时间敏感信息可以写几天后过期（1–365）；省略则保留原到期时间/不过期')
  },
  async ({ title, body, tags, source, importance, expiresInDays }) => {
    try {
      const saved = addKnowledge(ROOT, { title, body, tags, source, importance, expiresInDays });
      return {
        content: [{
          type: 'text',
          text: `${saved.updated ? '已更新' : '已记入'}知识库：${title}（id: ${saved.id}；共 ${saved.total} 条）`
        }]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `记知识库失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_knowledge_search',
  '在长期知识库里搜。聊到游戏/数码/小黑盒话题、准备发帖评论、逛某个板块前，先搜一下旧笔记，别凭空编。',
  {
    query: z.string().describe('关键词，如 Steam 打折、小黑盒 发帖、游戏本'),
    limit: z.number().int().min(1).max(20).optional().describe('最多返回几条，默认 8')
  },
  async ({ query, limit }) => {
    try {
      const data = searchKnowledge(ROOT, { query, limit });
      if (!data.entries.length) {
        return {
          content: [{
            type: 'text',
            text: `知识库里没搜到「${query}」（共 ${data.total} 条）。可以 qq_knowledge_recent 看看最近记了什么。`
          }]
        };
      }
      const body = data.entries.map(formatKnowledgeEntry).join('\n\n');
      return {
        content: [{
          type: 'text',
          text: `知识库共 ${data.total} 条，命中 ${data.matched ?? data.entries.length} 条：\n\n${body}`
        }]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `搜知识库失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_knowledge_recent',
  '看看长期知识库里最近记了什么（只读），适合回顾和找话题。',
  {
    limit: z.number().int().min(1).max(20).optional().describe('最多返回几条，默认 10')
  },
  async ({ limit }) => {
    try {
      const data = recentKnowledge(ROOT, { limit });
      if (!data.entries.length) {
        return { content: [{ type: 'text', text: '知识库还是空的；逛到有用的东西用 qq_knowledge_add 记一条。' }] };
      }
      const body = data.entries.map(formatKnowledgeEntry).join('\n\n');
      return { content: [{ type: 'text', text: `知识库共 ${data.total} 条，最近 ${data.entries.length} 条：\n\n${body}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读知识库失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_knowledge_delete',
  '按 id 删掉一条知识库笔记（合并完旧条目时用）。id 从 qq_knowledge_search/recent 的输出里拿；不确定就别删。',
  {
    id: z.string().describe('要删的条目 id，如 k_mv...')
  },
  async ({ id }) => {
    try {
      const data = deleteKnowledge(ROOT, { id });
      if (!data.deleted) {
        return { content: [{ type: 'text', text: `没找到 id ${id}，没删。` }] };
      }
      return { content: [{ type: 'text', text: `已删除「${data.entry.title}」，知识库剩 ${data.remaining} 条。` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `删知识库条目失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_knowledge_prune',
  '清理过期和低价值陈旧笔记：删掉到期时间已过的，以及 180 天以上没更新且重要度 ≤2 的；正常笔记不动。每周整理或看到过期时用。',
  {},
  async () => {
    try {
      const data = pruneKnowledge(ROOT, {});
      if (!data.removed.length) {
        return { content: [{ type: 'text', text: `没有需要清理的，知识库共 ${data.remaining} 条。` }] };
      }
      const expired = data.removed.filter((item) => item.reason === 'expired').length;
      const stale = data.removed.length - expired;
      const detail = data.removed.map((item) => `- [${item.reason}] ${item.title}`).join('\n');
      return {
        content: [{
          type: 'text',
          text: `清理完成：过期 ${expired} 条、低价值陈旧 ${stale} 条；剩 ${data.remaining} 条。\n${detail}`
        }]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `清理知识库失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_knowledge_consolidate',
  '每周整理时先看：列出可能重复的组、已过期和低价值陈旧的条目（只读，不改）。真正同主题的再合并：qq_knowledge_add 写一条新的，qq_knowledge_delete 删旧 id；只是有点像的别硬合。',
  {
    limit: z.number().int().min(1).max(20).optional().describe('最多返回几组，默认 10')
  },
  async ({ limit }) => {
    try {
      const data = consolidateKnowledge(ROOT, { maxClusters: limit });
      const lines = [`知识库共 ${data.total} 条；过期待清 ${data.expired.length} 条，低价值陈旧 ${data.stale.length} 条。`];
      if (data.clusters.length) {
        lines.push('', `可能重复的组（标题相似度 ≥ ${data.threshold.toFixed(2)}）：`);
        data.clusters.forEach((cluster, index) => {
          const items = cluster.entries
            .map((entry) => `「${entry.title}」(${entry.id}${entry.tags?.length ? ` #${entry.tags.join(' #')}` : ''})`)
            .join(' / ');
          lines.push(`${index + 1}. ${items}`);
        });
      } else {
        lines.push('', '没发现明显重复的组。');
      }
      if (data.expired.length) lines.push('', `已过期：${data.expired.map((entry) => entry.title).join('、')}`);
      if (data.stale.length) lines.push('', `低价值陈旧：${data.stale.map((entry) => entry.title).join('、')}`);
      lines.push('', '处理建议：真正同主题的合并成一条（qq_knowledge_add 新标题），再 qq_knowledge_delete 旧 id；过期/陈旧用 qq_knowledge_prune 清。');
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `整理预览失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_phone_extend',
  '手机时间（20:00 那 30 分钟）想继续时用：自己决定延长几分钟，不用问主人。每次 1–30 分钟，总共最多 60 分钟；不调用就按 30 分钟收尾。',
  {
    minutes: z.number().int().min(1).max(30).describe('延长几分钟（1–30）'),
  },
  async ({ minutes }) => {
    try {
      const file = path.join(ROOT, 'state', 'phone-session.json');
      let cur = {};
      try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      const now = Date.now();
      const base = Math.max(now, Number(cur.extendUntil) || 0);
      const extendUntil = base + minutes * 60000;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({
        extendUntil,
        extendedBy: minutes,
        updatedAt: now,
        source: 'bot',
      }, null, 2), 'utf8');
      const when = new Date(extendUntil).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
      return { content: [{ type: 'text', text: `已延长 ${minutes} 分钟，新的手机时间结束时间约 ${when}。继续玩；到点会再提醒收尾。` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `延长失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_list_images',
  '列出允许发送的图片目录里有哪些图片（只读，只返回文件名/大小/时间，不含完整路径）。发图前先用它看看有什么。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().int().min(1).max(200).optional().describe('最多返回几张，默认 100')
  },
  async ({ key, token, limit }) => {
    try {
      const q = new URLSearchParams({ key });
      if (limit) q.set('limit', String(limit));
      const data = await agentApi(`/api/socialV2/list-images?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `列出图片失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_image',
  '发一张图片到当前会话（群/私聊均可）。path 传 qq_list_images 里的文件名；messageId 传聊天里收到的图片（转发/重发）；caption 可选，会和图片在同一条气泡里。一条消息只能一张图；图片发送占用整次回复的冷却（默认私聊 30 秒、群聊 2 分钟，以接口返回的剩余秒数为准），发完图后不要再补文字/表情，等冷却结束。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    path: z.string().optional().describe('允许目录里的图片文件名（先用 qq_list_images 查）'),
    messageId: z.string().optional().describe('要转发/重发的聊天图片 messageId（与 path 二选一）'),
    caption: z.string().max(200).optional().describe('可选：同一气泡里的配文（最多 200 字）'),
    replyToMessageId: z.string().optional().describe('可选：引用回复的消息 id'),
    atUserId: z.string().optional().describe('可选：@ 的 QQ 号（私聊不要传）')
  },
  async ({ key, token, path, messageId, caption, replyToMessageId, atUserId }) => {
    try {
      const data = await agentApi('/api/socialV2/send-image', {
        method: 'POST',
        body: JSON.stringify({ key, path: path || '', messageId: messageId || '', caption: caption || '', replyToMessageId, atUserId }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送图片失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_topup_qr',
  '现场生成一张 DeepSeek API 充值二维码并发到当前会话（有人 @ 你说「打赏/赞助/赏你白饭吃」这类话时用）。内部会打开浏览器去 DeepSeek 充值页下单、截二维码、本地解码验证，再把图和一句说明**同一条**发出去，通常 20~60 秒。码 15 分钟内有效，只下单不付款。成功后整次回复冷却已被占用，**不要再补任何文字或表情**，直接收尾。result 含义：ok=已发出；need-login=需要本人在电脑上登录一次（登录窗已自动弹出），这轮先跟对方说一声；cooldown/busy=刚出过或还在出，别催；daily-limit=今天额度用完；capture-failed/invalid-qr/amount-failed/pay-failed/qr-timeout=平台页面没出码，让对方稍后再试。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().min(1).describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    amount: z.string().optional().describe('可选：金额（元），不传按配置默认值'),
    reason: z.string().max(120).optional().describe('可选：对方怎么说的，仅用于日志')
  },
  async ({ key, token, amount, reason }) => {
    try {
      const data = await agentApi('/api/socialV2/topup-qr', {
        method: 'POST',
        body: JSON.stringify({ key, amount: amount || '', reason: reason || '' }),
        headers: { 'x-agent-token': token },
        timeoutMs: 180000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `出充值码失败：${error?.message ?? error}` }], isError: true };
    }
  }
);


server.tool(
  'qq_music_now',
  '读取本机 QQ 音乐当前播放的歌曲（只读）：歌名、歌手、专辑、播放状态与进度。想知道对方在听什么、或聊到歌时用；不要每轮都报歌名。没有歌词，不要编造歌词。',
  {},
  async () => {
    try {
      const data = await nowPlaying();
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取 QQ 音乐失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_query',
  '查看当前已确认的群聊黑话/梗/网络表达（只读）。返回已确认词条列表和格式化黑话表；遇到不熟悉的词可先查这里，再决定是否搜索/使用。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().min(1).describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    q: z.string().optional().describe('可选搜索词，按词条/含义/用法/示例过滤')
  },
  async ({ key, token, q }) => {
    try {
      const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
      const data = await agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_submit',
  '把你在群里经常看到但不确定含义/用法的陌生词、黑话、梗或网络表达提交给管理员筛选。提交后进入候选库，管理员确认后会被写入黑话提示词，成为你后续可查询和使用的记忆。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    content: z.string().describe('要提交的陌生词/黑话/梗（最多 50 字）'),
    context: z.string().optional().describe('可选：你是在什么语境/哪条消息里看到的，帮助管理员判断')
  },
  async ({ key, token, content, context }) => {
    try {
      const data = await agentApi('/api/socialV2/slang/submit', {
        method: 'POST',
        body: JSON.stringify({ key, content, context: context || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `提交黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 图片/表情查看工具（一代/二代仿真共用） ─────────────────────────────────
if (cfg.socialV2?.tools?.getImages !== false) {
  server.tool(
    'qq_get_message_images',
    '获取指定 QQ 消息中的图片/表情，并直接以图像内容返回给模型（视觉模型可“看懂”）。当消息文本里出现 [图片]、[表情] 或 hasMedia=true 时调用。支持一条消息里的多张图片/表情；二代模式下必须携带会话令牌。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可为负数；二代也可用本地 seq）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填，见唤醒提示中的【会话令牌】）')
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const images = Array.isArray(data?.images) ? data.images : [];
        if (!images.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可返回的图片/表情：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const textParts = [];
        for (const img of images) {
          if (img?.data && img?.mimeType) {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : ''}]`);
            content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
          } else {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : '（获取失败）'}]`);
          }
        }
        if (textParts.length) {
          content.unshift({ type: 'text', text: `消息 ${messageId} 的媒体内容（${images.length} 项）：\n${textParts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 表情包体系工具（二代仿真模式） ─────────────────────────────────────────
if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.listStickers !== false) {
  server.tool(
    'qq_list_stickers',
    '查看可用表情库：QQ 账号上的收藏表情（备注 desc、本地笔记 localNote、标签 tags、使用次数）+（仅私聊）外部梗图库。可传 query 按备注/笔记/标签/梗图文案搜索；无备注的 QQ 表情可先用 qq_get_sticker_image 看图理解，再用 qq_sticker_note 记含义。刚新增/删除收藏表情后如需立即同步，请传 refresh=true。外部梗图 id 形如 ext:xxxxxxxxxxxx，只在私聊出现；群聊只返回 QQ 收藏。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      query: z.string().optional().describe('可选搜索词，按备注/本地笔记/标签/用法/外部梗图文案过滤'),
      emotion: z.string().optional().describe('可选情绪，如 安慰/开心/无语/生气/可爱/讨饭；外部梗图会按情绪排序'),
      character: z.string().optional().describe('可选角色，如 DeepSeek娘/AI娘化/Claude娘；外部梗图按角色加权，不硬过滤'),
      source: z.enum(['all', 'qq', 'ext']).optional().describe('all=QQ+外部（默认，外部仅私聊）；qq=只看收藏；ext=只看外部梗图'),
      count: z.number().optional().describe('最多返回条数，默认 48，受 socialV2.sticker.maxListCount 配置上限约束'),
      refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）')
    },
    async ({ key, token, query, count, refresh, source, emotion, character }) => {
      try {
        // 强制同步走 POST：GET 上的 refresh 参数会让「读接口」产生写副作用
        // （真的去问 OneBot 拉收藏表情并落盘 state/stickers.json），
        // 从而绕开控制台对所有非 GET 请求的 CSRF 防护（一个 <img src=...> 就能触发）。
        const data = await agentApi('/api/socialV2/sticker-list', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({
            key,
            query: query ? String(query) : '',
            count,
            refresh: refresh === true,
            source: source || 'all',
            emotion: emotion || '',
            character: character || '',
            token
          })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情列表失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.getStickerImage !== false) {
  server.tool(
    'qq_get_sticker_image',
    '获取指定表情的图片内容并直接以图像返回给模型（视觉模型可“看懂”）。当 qq_list_stickers 返回的表情 desc/localNote 为空、或你想确认表情实际长什么样时调用。stickerId 可用 qq_list_stickers 返回的 QQ 收藏 id / md5 / url，或私聊的外部梗图 ext:xxxxxxxxxxxx。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：QQ 收藏的 emoji_id / md5 / 图片 URL，或私聊的外部梗图 ext:xxxxxxxxxxxx（来自 qq_list_stickers）')
    },
    async ({ key, token, stickerId }) => {
      try {
        const q = new URLSearchParams({ key, stickerId: String(stickerId) });
        const data = await agentApi(`/api/socialV2/sticker-image?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        const content = [
          { type: 'text', text: `表情 ${data.sticker?.id || stickerId}${data.sticker?.desc ? '（备注：' + data.sticker.desc + '）' : ''} 的图片内容：` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.sendSticker !== false) {
  server.tool(
    'qq_send_sticker',
    '在指定会话单独发一张表情：stickerId 可以是 qq_list_stickers 返回的 QQ 收藏 id / md5 / url，也可以是仅私聊可用的外部梗图 ext:xxxxxxxxxxxx。注意：一条消息只能是一张表情，不能在同一气泡里附带文字；如果既想说话又想配表情，优先用 qq_send_message 的 messages 数组 + stickerId，一次把文字和表情发完。文字、图片、表情共用同一个会话冷却——文字刚发过再单独发表情会撞冷却，不要把它当成独立额度；别连续刷。需要引用/点名时可用 replyToMessageId / atUserId（群聊；外部梗图不支持 @）。真人偶尔用表情包很自然。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：QQ 收藏的 emoji_id / md5 / 图片 URL，或私聊的外部梗图 ext:xxxxxxxxxxxx（来自 qq_list_stickers）'),
      stickerAuto: z.boolean().optional().describe('这张表情是不是你主动想发的（不是对方点名要）。主动配图会受每会话频率/去重限制；对方明确要图时传 false'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
      atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中可选，私聊不可用；外部梗图不支持 @）')
    },
    async ({ key, token, stickerId, stickerAuto, replyToMessageId, atUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), stickerAuto: stickerAuto === true, replyToMessageId, atUserId: atUserId ?? null }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: agentSendErrorText(error, '发送表情失败') }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.collectSticker !== false) {
  server.tool(
    'qq_collect_sticker',
    '收藏当前会话里别人发的一张表情/图片到你的 QQ 收藏表情，并写一句简短备注/品味笔记。messageId 用 qq_get_unread_messages / qq_get_recent_messages 返回的 messageId 或 seq。remark 是给这张图看的备注（最多 20 字，会进表情库）；note 是为什么想收、哪里好（最多 120 字，会进你的「表情品味」画像，帮助下一次选图）。注意：不要频繁收藏，只在真的觉得有意思/好用/戳中你时才偷图；收藏后你可以在 qq_list_stickers 里看到并继续使用。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.string().describe('要收藏的那条消息的 messageId 或 seq（来自 qq_get_unread_messages / qq_get_recent_messages）'),
      remark: z.string().optional().describe('给这张图的备注，最多 20 字，例如“好图偷了，兄弟”'),
      note: z.string().optional().describe('品味笔记：为什么想收/哪里好，最多 120 字；会写进表情品味画像')
    },
    async ({ key, token, messageId, remark, note }) => {
      try {
        const data = await agentApi('/api/socialV2/collect-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, messageId: String(messageId), remark: remark || '', note: note || '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerTaste !== false) {
  server.tool(
    'qq_sticker_taste',
    '查看你的「表情品味」画像：你喜欢什么、不喜欢什么、收藏过哪些图、最近写下的品味笔记，以及今天还能收藏几张。想挑图/偷图前不确定自己的偏好时看一眼；不要把它当成人设朗读给用户。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key: String(key) });
        const data = await agentApi(`/api/socialV2/sticker-taste?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 30000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情品味失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.voice?.enabled !== false && cfg.socialV2?.tools?.sendVoice !== false) {
  server.tool(
    'qq_send_voice',
    '在指定会话发一条 QQ 语音（把语音库里准备好的音频当语音条发出去）。voice 传 qq_list_voices 返回的 name（文件名，可带子目录），也可以直接传语音库里的文件名（不带扩展名也能匹配）。注意：① 只能发语音库（qq-bridge/audio/）里的文件，不能发任意本地路径，也不能发 URL/base64；② 受时长与频率上限约束（见 qq_list_voices 的 limits），超限会被拒绝；③ 语音是「开口说话」的强表达，别滥用，闲聊里偶尔发一条即可；④ 返回的 verified=true 表示已经用 get_msg 回读到这条消息的 record 段（语音确实落地了）—— 只有 verified=true 才能对用户说你发了语音；⑤ readback 只对「收到的」语音有意义（QQ 会转写别人的语音），自己发的语音一般拿不到转写文本，默认关闭，别依赖它。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      voice: z.string().describe('语音库里的文件名（来自 qq_list_voices 的 name，可带子目录/可省略扩展名）'),
      label: z.string().optional().describe('可选：写进会话记录里的说明，如「说了句晚安」'),
      verify: z.boolean().optional().describe('是否回读校验语音已落地（默认 true，建议保持开启）'),
      readback: z.boolean().optional().describe('是否额外索取 QQ 转写文本（自己发的语音通常没有，默认 false）')
    },
    async ({ key, token, voice, label, verify, readback }) => {
      try {
        const data = await agentApi('/api/socialV2/send-voice', {
          method: 'POST',
          body: JSON.stringify({
            key,
            voice: String(voice),
            label: label || '',
            verify: verify !== false,
            readback: readback === true,
            token
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送语音失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_list_voices',
    '查看可用的语音库（qq-bridge 的 audio 目录里准备好的音频文件）：文件名、时长、大小。想发语音前先调用这个看有哪些能发（名字用返回的 name）。返回里 limits 是时长/体积/频率上限。语音库里没有合适内容时不要硬发，也不要假装发了语音。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      probe: z.boolean().optional().describe('是否逐个探测时长（默认 true；文件多时可传 false 加快）')
    },
    async ({ key, token, probe }) => {
      try {
        const q = new URLSearchParams({ key });
        if (probe === false) q.set('probe', '0');
        const data = await agentApi(`/api/socialV2/voices?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取语音库失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.getSelfImage !== false) {
  server.tool(
    'qq_get_self_image',
    '查看你自己的默认 Q 版形象图片（DeepSeek 小鲸鱼形象）。当你被问“你长什么样/发张自拍/你是什么形象”时，可以调用这个工具看自己的样子；返回的图片会直接进入你的视觉上下文。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `没有可返回的形象图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '这是你的默认 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerNote !== false) {
  server.tool(
    'qq_sticker_note',
    '给一个收藏表情记录你自己的理解/备注/标签/用法，供以后选择表情时参考。这是本地记忆，不会修改 QQ 账号的官方备注；适合对没有备注的表情看图后记住含义。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      note: z.string().optional().describe('你理解的表情含义/适合场景，最多 200 字'),
      tags: z.array(z.string()).optional().describe('可选标签，如 ["嘲讽","笑哭","怼人"]'),
      usage: z.string().optional().describe('可选用法说明，最多 200 字')
    },
    async ({ key, token, stickerId, note, tags, usage }) => {
      try {
        const payload = { key, stickerId: String(stickerId) };
        if (note !== undefined && note !== null) payload.note = String(note);
        if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
        if (usage !== undefined && usage !== null) payload.usage = String(usage);
        const data = await agentApi('/api/socialV2/sticker-note', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.sticker?.memory?.enabled !== false && cfg.socialV2?.tools?.stickerRemember !== false) {
  server.tool(
    'qq_sticker_remember',
    '记住一张图片/表情到底是什么（本地图片记忆）。消息里的图片/表情标签后面会带 id=xxxxxxxxxxxx（图片内容哈希）；你看懂这张图之后，用这个工具记一句含义，之后同一张图再出现就只显示 `[表情3 id=xxx（已记忆：…）]` 的文字摘要，不再把图送给你看，省视觉 token。只记真正有信息量的（梗图、常用反应、要表达的情绪、某人的固定表情），一张一句；看不懂就别记，别瞎猜。对同一个 id 再记一次会覆盖旧含义。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      hash: z.string().describe('消息里图片/表情标签中 id= 后面的十六进制串，例如 a1b2c3d4e5f6'),
      note: z.string().describe('一句话含义/用法，最多 160 字（会被未来的自己看到，写客观清楚）')
    },
    async ({ key, token, hash, note }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remember', {
          method: 'POST',
          body: JSON.stringify({ key, hash: String(hash).trim(), note: String(note) }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录图片记忆失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.setStickerRemark !== false) {
  server.tool(
    'qq_set_sticker_remark',
    '修改 QQ 账号里收藏表情的官方备注（desc）。这是写操作，会直接影响 QQ 账号的表情备注；仅在管理员明确允许（socialV2.tools.setStickerRemark=true）时可用。一般优先用 qq_sticker_note 记录自己的理解，不要随意改官方备注。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      remark: z.string().describe('新的表情备注，最多 50 字')
    },
    async ({ key, token, stickerId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remark', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), remark: String(remark || '') }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `修改表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 合并转发消息查看工具（二代仿真模式） ────────────────────────────────────
if (cfg.socialV2?.tools?.getForwardMsg !== false) {
  server.tool(
    'qq_get_forward_msg',
    '查看当前会话中出现的合并转发消息/聊天记录内容（只读）。当消息文本里出现 `[转发消息 id=...]`，或 `qq_get_unread_messages` / `qq_get_recent_messages` / `qq_get_message_detail` 返回的某条消息带 `forwardIds` / `hasForward: true` 时调用。只能查看当前会话确实收到过的转发消息 id，不能任意读取。返回内容会包含每条消息的 text、media（图片/表情元数据）与 nestedForwardIds；如果合并转发里有图片，工具会直接把最多 5 张图片以图像内容返回给视觉模型；如果里面有嵌套合并转发，会附带嵌套转发 id 和前几条预览，必要时可继续用本工具查看嵌套 id。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      id: z.string().describe('合并转发消息 id（来自消息里的 [转发消息 id=...] 或 forwardIds 数组）')
    },
    async ({ key, token, id }) => {
      try {
        const q = new URLSearchParams({ key, id: String(id) });
        const data = await agentApi(`/api/socialV2/forward-message?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        const content = [{ type: 'text', text: serializeModelData(data) }];
        // 收集所有层级的图片/表情元数据（含嵌套预览），最多返回 5 张。
        const images = [];
        const seen = new Set();
        const collectMedia = (msgs) => {
          if (!Array.isArray(msgs)) return;
          for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            for (const media of Array.isArray(m.media) ? m.media : []) {
              if (!media || typeof media !== 'object') continue;
              const keyId = media.url || media.file || media.faceId || '';
              if (!keyId || seen.has(keyId)) continue;
              seen.add(keyId);
              images.push(media);
            }
          }
        };
        collectMedia(data?.messages);
        if (Array.isArray(data?.nestedPreviews)) {
          for (const np of data.nestedPreviews) collectMedia(np?.messages);
        }
        const MAX_IMAGES = 5;
        const imageTexts = [];
        if (images.length) {
          try {
            const mediaRes = await agentApi('/api/socialV2/forward-media', {
              method: 'POST',
              body: JSON.stringify({ key, media: images.slice(0, MAX_IMAGES) }),
              headers: { 'x-agent-token': token },
              timeoutMs: 180000
            });
            const mediaImages = Array.isArray(mediaRes?.images) ? mediaRes.images : [];
            for (const img of mediaImages) {
              if (img?.data && img?.mimeType) {
                content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}${img.text ? ' ' + img.text : ''}]`);
              } else {
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}（${img.text || '获取失败'}）]`);
              }
            }
          } catch (error) {
            imageTexts.push(`[转发内图片（批量获取失败：${error?.message ?? error}）]`);
          }
        }
        if (imageTexts.length) {
          content.unshift({ type: 'text', text: `合并转发 ${id} 的图片内容（${imageTexts.length} 项）：\n${imageTexts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看合并转发失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// 从 qqagent 合并过来的纯工具型技能（帽子工厂 / 网络梗库 / B 站看片）。
// 只注册不需要聊天上下文的工具；单个技能失败不影响 MCP server 启动。
if (cfg.socialV2?.tools?.qqagentSkills !== false) {
  await registerQqagentSkills(server, {
    z,
    rootDir: path.join(__dirname, 'qqagent-skills'),
    getConfig,
    log: (message) => console.error(message)
  });
}

await server.connect(new StdioServerTransport());
