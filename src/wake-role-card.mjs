// 人设卡注入决策（纯函数，便于单测）。
// 规则：新会话首次唤醒、角色/会话/卡片内容变化、或上下文刚被压缩时，注入完整角色卡；
// 其余轮次只给一行「已注入」，避免每轮重复几千字的卡正文。
export function roleCardRecordMatches(record, { roleName, sha, sessionId }) {
  if (!record || typeof record !== 'object') return false;
  return String(record.role || '') === String(roleName || '')
    && String(record.sha || '') === String(sha || '')
    && String(record.sessionId || '') === String(sessionId || '');
}

export function shouldInjectRoleCard({ reason, hasCompactionNotice, recorded }) {
  if (reason === 'bootstrap') return true;
  if (hasCompactionNotice) return true;
  return !recorded;
}

export function composeRoleLine({ roleName, text = '', inject = false, recorded = false }) {
  if (!roleName) return '';
  if (inject && text) return `【当前角色】${roleName}\n\n${text}\n\n`;
  if (recorded) return `【当前角色】${roleName}（角色卡已注入；工具清单与状态仍可调 qq_get_prompt 查看）\n\n`;
  return `【当前角色】${roleName}（完整角色卡请调用 qq_get_prompt 查看）\n\n`;
}

// 私聊常驻用的核心节（2026-10-27）：人格卡平时只在首轮/压缩后整段注入，其余轮次
// 只有一行「已注入」。长会话里那 2958 字会被几万字历史和桥接面板冲淡，所以私聊每轮
// 再补一次「怎么说话 / 关系 / 语气示例 / 不要这些」（约 1.2k 字）当语感锚。
export const PERSONA_CORE_SECTIONS = ['二、你怎么说话', '三、你们之间的关系', '七、语气示例', '八、不要这些'];

export function personaCoreExcerpt(text, sections = PERSONA_CORE_SECTIONS) {
  const src = String(text || '');
  if (!src) return '';
  const want = (sections || []).filter(Boolean);
  if (!want.length) return '';
  const blocks = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    const body = current.lines.join('\n').trim();
    if (body) blocks.push(`## ${current.title}\n${body}`);
  };
  for (const line of src.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      const title = heading[1];
      current = want.some((name) => title === name || title.startsWith(name)) ? { title, lines: [] } : null;
      continue;
    }
    if (current) current.lines.push(line);
  }
  flush();
  return blocks.join('\n\n').trim();
}
