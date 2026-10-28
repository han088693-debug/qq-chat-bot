// Phase C 在线证据：QQ preset 的**最终工具清单**里到底有没有危险工具。
//
// 为什么不能只靠「模型没调用」：模型的工具面由 turn 的 request header 决定，而 DSH 会把
// 那份 header（含完整 tools 数组）持久化到会话日志里。所以这里不猜、不诱导模型，而是
// 建一个隔离会话、跑一轮无害对话，然后从**落盘的 request/header 事件**里把工具名读出来
// 对账：危险工具必须一个都不在，放行的 MCP 工具必须在。
//
// 覆盖范围：
//   ✅ 注册期（最终工具清单）：对 qq-chat / qq-chat-v2 各跑一轮
//   ⏭ 执行期拒绝：工具已不可见，真实会话里构造不出调用 ⇒ 本脚本不覆盖；
//      执行期由 npm run probe:guard-live（真实 ToolRuntime + 实际守卫 + 探针工具）实测。
//
// 用法：node scripts/probe-020-tool-list.mjs [preset ...]
// 退出码：0 = 每个 preset 的清单都对；1 = 有危险工具泄漏或未读到 header；2 = 鉴权/环境失败。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { NodeApiClient, unwrap } from '../src/dsh-client.js';
import { resolveDshHomeForServer } from './dsh-server-home.mjs';
import { PROBE_BASE } from './probe-auth.mjs';
import { findForbiddenToolNames, checkLegacyCoverage } from './tool-surface-check.mjs';

const BASE = PROBE_BASE;
const PRESETS = process.argv.slice(2).length ? process.argv.slice(2) : ['qq-chat', 'qq-chat-v2'];
const RESTRICT_MODULE = path.resolve(process.cwd(), 'plugins/qq-agent-presets/qq-tool-restrict.mjs');

const homeProbe = await resolveDshHomeForServer(BASE);
if (!homeProbe.home) {
  console.error(`❌ 无法定位运行中 DSH 的 DSH_HOME。试过：${homeProbe.tried.join('；')}`);
  process.exit(2);
}
const DSH_HOME = homeProbe.home;
const guard = await import(pathToFileURL(RESTRICT_MODULE).href);
const forbidden = new Set(guard.RESTRICTED_TOOL_NAMES ?? []);
const legacy = new Set(guard.LEGACY_OPTIONAL_TOOL_NAMES ?? []);

let failed = 0;
const fail = (msg) => { failed += 1; console.log(`❌ ${msg}`); };

// 先自查判定规则本身：LEGACY 只代表「当前安装可以没有」，出现即泄漏，绝不能排除。
// 见 scripts/tool-surface-check.mjs 与 test-preset-local-tools.mjs 的回归断言。
for (const problem of checkLegacyCoverage(legacy, forbidden)) fail(`判定规则自查：${problem}`);

const api = new NodeApiClient(BASE, undefined, {});
try { await api.ensureAuth(); }
catch (error) { console.error(`❌ 鉴权失败：${error?.message ?? error}`); process.exit(2); }

/** 找到某个会话的落盘日志（会话目录按 cwd 归到不同 workspace 键下）。 */
function findSessionLog(sessionId) {
  const sessionsRoot = path.join(DSH_HOME, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;
  for (const group of fs.readdirSync(sessionsRoot)) {
    const candidate = path.join(sessionsRoot, group, sessionId, 'session.v4.jsonl.zstd');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 从会话日志里取**最后一条**带 tools 的 request/header 事件。 */
function readRequestHeaderTools(file) {
  const raw = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8');
  let latest = null;
  for (const line of raw.split('\n')) {
    if (!line.includes('"request/header"') || !line.includes('"tools"')) continue;
    let event; try { event = JSON.parse(line); } catch { continue; }
    const tools = event?.data?.header?.tools;
    if (Array.isArray(tools) && tools.length > 0) latest = tools;
  }
  return latest;
}

/** 跑一轮无害对话，等 turn/end。 */
function runOneTurn(sessionId, preset) {
  const url = new URL('/api/remote.mux', BASE);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url, { headers: { cookie: api.cookie } });
  const streamId = randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { try { socket.close(); } catch {} resolve({ why: 'timeout' }); }, 180_000);
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({
        type: 'open', streamId, endpoint: 'session/follow',
        payload: { args: { request: { address: { kind: 'session', sessionId } } } },
      }));
      setTimeout(async () => {
        try {
          await api.sessions.prompt({
            sessionId, mode: 'queue',
            content: [{ type: 'text', text: `我是 preset ${preset} 的在线工具面探针，请只回复：ok。` }],
          });
        } catch (error) {
          clearTimeout(timer);
          try { socket.close(); } catch {}
          resolve({ why: 'prompt-failed', error: String(error?.message ?? error) });
        }
      }, 700);
    });
    socket.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.streamId !== streamId || m.type !== 'item') return;
      const value = m.value;
      if (value?.type !== 'event') return;
      const type = value.event?.type;
      if (type === 'turn/end') {
        clearTimeout(timer);
        try { socket.close(); } catch {}
        resolve({ why: 'done' });
      } else if (type === 'turn/error') {
        clearTimeout(timer);
        try { socket.close(); } catch {}
        resolve({ why: 'turn-error', error: JSON.stringify(value.event?.data).slice(0, 200) });
      }
    });
    socket.addEventListener('error', () => { clearTimeout(timer); resolve({ why: 'socket-error' }); });
  });
}

for (const preset of PRESETS) {
  console.log(`\n=== preset ${preset} ===`);
  const probeDir = path.join(os.tmpdir(), `qq-bridge-toollist-${preset}-${Date.now()}`);
  fs.rmSync(probeDir, { recursive: true, force: true });
  fs.mkdirSync(probeDir, { recursive: true });
  let sessionId = null;
  try {
    const created = unwrap(await api.sessions.create({ cwd: probeDir, agentPreset: preset }), 'session.create');
    sessionId = created.sessionId;
    unwrap(await api.sessions.selectModel({
      sessionId, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max',
    }), 'session.selectModel');

    const turn = await runOneTurn(sessionId, preset);
    console.log(`turn: ${turn.why}${turn.error ? `（${turn.error}）` : ''}`);

    // 落盘可能有延迟：轮询等 header 出现。
    let tools = null;
    let logFile = null;
    for (let i = 0; i < 40 && !tools; i += 1) {
      logFile = findSessionLog(sessionId);
      if (logFile) {
        try { tools = readRequestHeaderTools(logFile); } catch { tools = null; }
      }
      if (!tools) await new Promise((r) => setTimeout(r, 500));
    }

    if (!tools) {
      fail(`${preset}：读不到落盘的 request/header（${logFile ?? '会话日志文件未找到'}），本轮工具面无法核验`);
      continue;
    }
    console.log(`会话日志: ${logFile}`);
    console.log(`最终工具清单 ${tools.length} 个：${tools.map((t) => t.name).join(', ')}`);

    // 不排除 legacy：历史兼容项只允许「当前安装不存在」，一旦真的出现必须判泄漏。
    const leaked = findForbiddenToolNames(tools.map((t) => t.name), forbidden);
    if (leaked.length) fail(`${preset}：危险工具出现在最终清单里 → ${leaked.join(', ')}`);
    else console.log(`✅ ${preset}：禁止名单（${forbidden.size} 个，含 ${legacy.size} 个历史兼容项）无一出现在最终工具清单里`);

    const mcpTools = tools.map((t) => t.name).filter((name) => name.startsWith('mcp__'));
    if (mcpTools.length === 0) fail(`${preset}：最终清单里一个 mcp__ 工具都没有（工具面可能装配失败）`);
    else console.log(`✅ ${preset}：放行的 MCP 工具仍在（${mcpTools.length} 个：${mcpTools.slice(0, 4).join(', ')}…）`);

    console.log(`⏭ ${preset}：本探针只验注册期清单；执行期拒绝由 npm run probe:guard-live 实测覆盖`);
  } catch (error) {
    fail(`${preset}：主体异常 ${error?.stack?.split('\n').slice(0, 2).join(' | ') ?? String(error)}`);
  } finally {
    if (sessionId) {
      try { await api.callUnary('session/cancel', { sessionId }); } catch {}
      try { await api.callUnary('workspace/archiveSession', { sessionId }); } catch {}
    }
    try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\n结果：${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 处失败`}`);
process.exit(failed === 0 ? 0 : 1);
