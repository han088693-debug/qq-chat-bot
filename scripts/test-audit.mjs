// Safe audit suite: fixtures and mocks only, never production QQ/DSH.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const tests = [
  'test-audit-bridge.mjs', 'test-audit-protocol.mjs', 'test-audit-protocol-helpers.mjs',
  'test-audit-security.mjs', 'test-audit-security-mcp.mjs',
  'test-audit-setup.mjs', 'test-audit-setup-guards.mjs',
  // DSH 会话队列（inbox 投影）解析：0.2.0 把队列从 control baseline 的
  // `value.queues[<id>]` 挪进了 `value.projections[<id>].values.inbox`。
  // 认错形状的后果不是"少清几条"，而是**每一次退役会话都抛错**、旧任务继续跑，
  // 且只留下一行日志 —— 必须有登记期断言钉住（活 DSH 侧的实测见
  // scripts/test-dsh-session-retire.mjs）。
  'test-dsh-inbox-projection.mjs',
  'test-md-to-plain.mjs', 'test-slang-learn.mjs', 'test-mux-reconnect.mjs',
  'test-token-economy.mjs', 'test-qq-model-view.mjs', 'test-qq-preset-contract.mjs',
  'test-reply-wait.mjs', 'test-preset-prompt.mjs', 'test-role-card.mjs',
  // 日记本：一天一个 Markdown 文件 + index.jsonl，校验日期/长度/每日条数/标签收敛。
  'test-diary.mjs',
  // 发图：允许目录白名单、realpath 越界拒绝、魔数校验、大小上限与列表过滤。
  'test-image-send.mjs',
  // 体检修复回归：无令牌智能体调用面、send-burst 失败回滚、唤醒限频重试、
  // 定时器类暂存唤醒补发、collector 生命周期、ownerQQ 覆盖语义、预设名校验、
  // wake triggers 白名单、memory-update 边界、wait 租约归一化、md/黑话/表情/账本；
  // 本轮新增：/api/send/* 失败路径的作用域错误（R15）、reserved2 落库丢表情识别字段（R16）。
  'test-audit-regressions.mjs',
  // 图片/表情链路（动图/表情包字段、CDN 优先与 emoji_id 兜底）+ 联网搜索
  // （DSH 同一路 DeepSeek 搜索、Bing RSS 兜底、凭据优先级与端点安全；
  //  本轮新增：空结果 note 必须在写缓存之前生成，否则缓存命中丢掉提示）。
  'test-media-search.mjs',
  // GitHub issue 回归：#22 模式 user 层优先 / #11/#19 回合判忙租约 / #29 机器人身份注入。
  'test-issue-regressions.mjs',
  // 二代「会话初始提示词」：只在首次唤醒注入、管理面隔离、损坏文件只读降级、
  // 以及控制台「立即唤醒」不得顶掉首次 bootstrap（否则初始提示词永远发不出去）。
  'test-v2-initial-prompt.mjs',
  // 私聊专用改进：提醒库（增删查/到点只发一次/上限）、发送去重窗口、
  // 发图前降采样（失败回退原图）、记忆整理解析。全程临时目录，不碰生产状态。
  'test-private-improvements.mjs',
  // 令牌账本 / 价目表 与 体检修复回归（纯函数，无外部依赖）
  'test-token-usage.mjs', 'test-hardening.mjs',
  // 语音发送（纯函数 + 端点存在性；真发语音只在 --live 或 CLI 里做）
  'test-voice.mjs',
  // 音量：参数校验 + 真的调用 ffmpeg 调音量 + 自算 RMS 验证增益
  'test-voice-volume.mjs',
  // 边界：并发/异常输入/上传限额/越权（纯函数段 + 可选的 live 段）
  'test-voice-edge.mjs',
  // 语音图形界面（参数解析/鉴权/路径穿越/文件名净化；live 段需普通终端）
  'test-voice-gui.mjs',
  // 控制台静态契约（跑不了 Playwright 的环境下的替代回归）
  'test-console-static.mjs',
  // 语音系统整体结构检查（入口/依赖/端点/开关/文档一致性）
  'test-voice-system.mjs',
  // SnowLuma 账号/token 自发现（换 QQ 账号后 token 会变，写死的工具会 401）
  'test-snowluma-conn.mjs',
  // 启动器与编码（乱码根因：.cmd 里的非 ASCII 会被 cmd 按 ANSI 解码）
  'test-encoding.mjs',
  // 控制台乱码机制（UTF-8 字节被按 GBK 解码）+ chcp 修复
  'test-console-encoding.mjs',
  // 🔴 铁律 L7（仿真会话不得拥有本地执行能力）：注册期断言——
  //    preset 挂了守卫、守卫的 restrict 名单覆盖全部已知本地工具、且执行期一律拒绝。
  //    这是唯一挡住"绕过桥接直连 OneBot HTTP"的东西（见 QSH_PLAN.md §0.1/§5.2），
  //    所以必须在每次回归里跑，而不是一次性验收。
  'test-preset-local-tools.mjs',
  // qq-mode-console 的 settings 契约：0.2.0 删除了 ctx.settings.register()，
  // 命名空间改为由 loader entry id + 导出的 Config 推导。断言三点前提都在，
  // 并且那条已删除的 API 不会被照旧注释加回来。
  'test-qq-mode-plugin.mjs',
  // SnowLuma 上游健康（被误诊成「qq-bridge 注入失败」的那个失败形态）：
  //   · good 必须取自心跳 status.good / get_status —— 取自 get_login_info 会**静默失效**
  //     （SDK 不校验 data 载荷，good 会永远停在 null，整条权威信号变成死分支）；
  //   · 静默检测不得冒充 hook 检测（心跳是 SnowLuma 本地定时器无条件发的）；
  //   · 客户端库版本不得低于 bot_status 出现的版本。
  'test-snowluma-upstream-health.mjs',
  // 社交 v2 的离线新增能力（此前只在各自文件里跑，主审计没覆盖）：
  // 表情筛选/品味/额度、发送去重、出站人味过滤、唤醒骰子、人设卡按需注入、
  // 人味仪表盘、插件宿主、风格学习、@ 回复概率。
  'test-at-reply-probability.mjs',
  'test-outgoing-filter.mjs',
  'test-persona-audit.mjs',
  'test-plugin-host.mjs',
  'test-reply-interval-local.mjs',
  'test-sticker-memory-trends.mjs',
  'test-sticker-optimization.mjs',
  'test-stickers.mjs',
  'test-style-learner.mjs',
  'test-wake-extras.mjs',
  // 主动起话的时段计划（按会话窗口：周末/跨午夜/边界/不把检查排到窗口外）。
  'test-proactive-plan.mjs',
  'test-wake-role-card.mjs',
  'test-wake-role-inject.mjs',
  // 群聊峰谷唤醒：按群取概率、跨零点窗口、边界与未列群回落（纯函数）。
  'test-wake-peak.mjs',
  // 跨会话记忆的隐私边界（默认关闭/显式授权/不搬原文）与隐私扫描器自测。
  'test-cross-memory.mjs',
  'test-privacy-scan.mjs',
];
let failed = 0;
// 登记检查（脚本是否都登记进套件）与脚本执行结果是两类失败，必须分开统计：
// 混在一起会得出「47/53 scripts passed」这种把登记失败也算成脚本失败的口径。
let registryFailed = 0;

// 元测试：scripts/test-*.mjs 必须登记在主审计清单里，或在下面的显式豁免清单里
// （每条写明为什么不能进离线审计）。新增测试忘了登记时这里直接失败，避免
// 「主审计全绿，但新功能根本没跑」。
const NOT_IN_AUDIT = new Map([
  ['test-safe-fetch-proxy-policy.mjs', '独立离线套件 npm run test:maintenance'],
  ['test-archive-stale-social-v2.mjs', '独立离线套件 npm run test:maintenance'],
  ['test-runtime-maintenance.mjs', '独立离线套件 npm run test:maintenance'],
  ['test-optional-modules.mjs', '独立离线套件 npm run test:optional'],
  ['test-optional-phone.mjs', '独立离线套件 npm run test:optional'],
  ['test-qzone-patrol.mjs', '独立离线套件 npm run test:patrol'],
  ['test-qzone-patrol-integration.mjs', '独立离线套件 npm run test:patrol'],
  ['test-qzone-social.mjs', '独立离线套件 npm run test:patrol'],
  ['test-qzone-watcher.mjs', '独立离线套件 npm run test:patrol'],
  ['test-session-api.mjs', '独立离线套件 npm run test:session-features'],
  ['test-cross-memory-privacy.mjs', '独立离线套件 npm run test:r5'],
  ['test-music-now.mjs', '依赖本机 Windows 媒体会话（GSMTC），CI/无播放器环境跑不了'],
  ['test-vision-media.mjs', '读实时 config.json 并依赖真实 DNS/代理分支'],
  ['test-onebot-connection.mjs', '需要本机 OneBot/SnowLuma 网关'],
  ['test-forward.mjs', '需要真实合并转发数据'],
  ['test-dsh-auth.mjs', '需要本机 DSH 实例'],
  ['test-dsh-v2-wait.mjs', '需要本机 DSH 实例'],
  ['test-dsh-session-retire.mjs', '需要本机 DSH 实例'],
  ['test-v2-wait.mjs', '需要本机 DSH 实例'],
  ['test-setup-dsh-idempotent.mjs', '会写用户 ~/.dsh 配置，属于手动验收'],
  ['test-agent-preset-patches.mjs', '改仓库 patch 文件，属于发布流程'],
  ['test-console-ui.mjs', '需要浏览器/本地服务'],
  ['test-console.mjs', '需要本地控制台服务'],
  ['test-mcp-exec.mjs', 'MCP 子进程集成，需要本机宿主环境'],
  ['test-mcp-host.mjs', 'MCP 宿主集成，需要本机宿主环境'],
  ['test-mcp-safe.mjs', 'MCP 集成，需要本机宿主环境'],
  ['test-mcp-servers-stdio.mjs', 'MCP stdio 集成，需要本机宿主环境'],
  ['test-mcp-web-search.mjs', '联网搜索集成'],
  ['test-voice-preview.mjs', '需要人工试听'],
]);
{
  const registered = new Set(tests);
  const all = fs.readdirSync(path.join(root, 'scripts'))
    .filter((f) => /^test-.*\.mjs$/.test(f) && f !== 'test-audit.mjs');
  const missing = all.filter((f) => !registered.has(f) && !NOT_IN_AUDIT.has(f));
  const stale = [...NOT_IN_AUDIT.keys()]
    .filter((f) => registered.has(f) || !fs.existsSync(path.join(root, 'scripts', f)));
  if (missing.length || stale.length) {
    registryFailed++;
    if (missing.length) console.error(`FAILED audit registry: 未登记 ${missing.join(', ')}`);
    if (stale.length) console.error(`FAILED audit registry: 豁免清单失效 ${stale.join(', ')}`);
  } else {
    console.log(`Audit registry: ${all.length} 个 test 脚本已分类（${registered.size} 个在套件里，${NOT_IN_AUDIT.size} 个显式豁免）。`);
  }
}

for (const test of tests) {
  console.log(`\nRunning ${test}`);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', test)], {
    cwd: root, stdio: 'inherit', timeout: 60000,
    env: { ...process.env, QQ_BRIDGE_TEST_LIVE: '0' },
  });
  if (result.status !== 0 || result.error) {
    failed++;
    console.error(`FAILED ${test}: ${result.error?.message || `exit ${result.status}`}`);
  }
}
console.log(`\nAudit suite: ${tests.length - failed}/${tests.length} scripts passed.`);
if (registryFailed) {
  console.log(`Audit registry: FAILED — 登记检查与脚本执行分开统计，不计入上面的脚本通过数。`);
}
process.exitCode = (failed || registryFailed) ? 1 : 0;
