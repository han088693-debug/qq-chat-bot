// 工具面泄漏判定（Phase C 探针与单测共用，保证「在线」和「离线」用同一条规则）。
//
// 关键约束（2026-10-26 补）：LEGACY_OPTIONAL_TOOL_NAMES 只表示「当前安装可以没有」，
// **不是放行**。这类名字一旦真的出现在最终工具清单里，必须和普通禁止项一样判泄漏。
// 早期探针用 `!legacy.has(name)` 排除了它们，会漏报 —— 这里用同一个函数钉死。

/** 从工具名列表里挑出落在禁止集合里的名字（保持输入顺序、去重）。 */
export function findForbiddenToolNames(toolNames, forbidden) {
  const hits = [];
  const seen = new Set();
  for (const name of toolNames) {
    if (typeof name !== 'string' || seen.has(name)) continue;
    if (forbidden.has(name)) {
      seen.add(name);
      hits.push(name);
    }
  }
  return hits;
}

/**
 * 历史兼容名单的自洽检查：
 *  - 每个 legacy 名字都必须在禁止集合里（否则「出现即禁止」无从谈起）；
 *  - 且 findForbiddenToolNames 必须能把它抓出来（防回归）。
 * 返回问题列表，空数组 = 通过。
 */
export function checkLegacyCoverage(legacy, forbidden) {
  const problems = [];
  for (const name of legacy) {
    if (!forbidden.has(name)) problems.push(`legacy 名字不在禁止集合里：${name}`);
  }
  const injected = findForbiddenToolNames([...legacy], forbidden);
  const missed = [...legacy].filter((name) => !injected.includes(name));
  for (const name of missed) problems.push(`泄漏判定漏掉了 legacy 名字：${name}`);
  return problems;
}
