// 器官系统 · 配置归一化
//
// config.json 是用户可编辑的，器官段写错一个类型不该让聊天挂掉，也不该悄悄改变语义。
// 这里把「配置值」收成「运行值」，并把每一处被纠正的地方返回给调用方（启动日志 + 控制台）。
//
// 三个开关语义要分清（曾经混在一起，导致关掉开关照样写记忆）：
//   enabled  —— 总开关。false 时工具拒绝执行、不注入、不写任何器官文件（index/trace 也不写）。
//   shadow   —— 影子模式。工具照常可用、照常留痕，但注入结果不塞进提示词（只用于对照验收）。
//   preview  —— 不是配置，是单次调用的只读预演标记（控制台 dryRun / 结算预演）。
//               预演期间读到的迁移/过期/心绪清理只算在内存里，不落盘。

export const ORGAN_BUDGET_DEFAULT = { total: 540, heart: 150, portrait: 120, diary: 120, schedule: 140 };
export const ORGAN_BUDGET_RANGE = {
  total: [120, 1200],
  heart: [40, 400],
  portrait: [20, 300],
  diary: [40, 400],
  schedule: [20, 300],
};

const BOOL_KEYS = ['enabled', 'shadow'];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} raw config.json 里的 organs 段（可能是 undefined/null/数组/字符串）
 * @returns {{enabled: boolean, shadow: boolean, budget: Record<string, number>, issues: string[], given: object}}
 *   issues：被纠正/忽略的配置项说明（给启动日志与控制台看，不抛错）。
 *   given：文件里真的写了的原始值（供控制台显示「配置值」）。
 */
export function normalizeOrganConfig(raw = {}) {
  const issues = [];
  const conf = isPlainObject(raw) ? raw : {};
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    issues.push(`organs 必须是对象（现在是 ${Array.isArray(raw) ? '数组' : typeof raw}），整段按默认值处理`);
  }

  const readBool = (name, fallback) => {
    if (conf[name] === undefined || conf[name] === null) return fallback;
    if (typeof conf[name] === 'boolean') return conf[name];
    issues.push(`organs.${name} 必须是 true/false（现在是 ${JSON.stringify(conf[name])}），按 ${fallback} 处理`);
    return fallback;
  };

  // 未知键只提示不报错：未来加参数时旧版本不会因此拒绝启动。
  // 下划线开头的键当作注释（config.example.json 里用它写说明），不当配置项处理。
  const known = new Set([...BOOL_KEYS, 'inject', 'injectOwner', 'consolidate']);
  for (const name of Object.keys(conf)) {
    if (name.startsWith('_') || name.startsWith('//')) continue;
    if (!known.has(name)) issues.push(`organs.${name} 不是已知配置项，已忽略`);
  }

  // 夜间沉淀（2026-10-25 第二轮）：enabled 控制是否在凌晨先跑沉淀再结算；
  // autoApply=false 时只生成候选预览，等控制台/人工应用。
  const consolidateRaw = isPlainObject(conf.consolidate) ? conf.consolidate : {};
  if (conf.consolidate !== undefined && conf.consolidate !== null && !isPlainObject(conf.consolidate)) {
    issues.push('organs.consolidate 必须是对象，按默认值处理');
  }
  const readNestedBool = (section, name, obj, fallback) => {
    const value = obj[name];
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    issues.push(`organs.${section}.${name} 必须是 true/false（现在是 ${JSON.stringify(value)}），按 ${fallback} 处理`);
    return fallback;
  };
  const consolidate = {
    enabled: readNestedBool('consolidate', 'enabled', consolidateRaw, true),
    autoApply: readNestedBool('consolidate', 'autoApply', consolidateRaw, true),
  };
  for (const name of Object.keys(consolidateRaw)) {
    if (name.startsWith('_') || name.startsWith('//')) continue;
    if (!(name in consolidate)) issues.push(`organs.consolidate.${name} 不是已知配置项，已忽略`);
  }

  // 预算（2026-10-27）：inject 是全局默认；injectOwner 只给 owner 私聊用（其余会话不受影响）。
  const parseBudget = (section, raw, fallbackTo) => {
    const sectionRaw = isPlainObject(raw) ? raw : {};
    if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
      issues.push(`organs.${section} 必须是对象，预算按默认值处理`);
    }
    const out = {};
    for (const name of Object.keys(ORGAN_BUDGET_DEFAULT)) {
      const fallback = fallbackTo ? fallbackTo[name] : ORGAN_BUDGET_DEFAULT[name];
      const [min, max] = ORGAN_BUDGET_RANGE[name];
      const value = sectionRaw[name];
      if (value === undefined || value === null) { out[name] = fallback; continue; }
      const num = Math.round(Number(value));
      if (!Number.isFinite(num)) {
        issues.push(`organs.${section}.${name}「${String(value)}」不是数字，按 ${fallback} 处理`);
        out[name] = fallback;
        continue;
      }
      const clamped = Math.max(min, Math.min(max, num));
      if (clamped !== num) issues.push(`organs.${section}.${name}=${num} 超出允许范围 ${min}~${max}，按 ${clamped} 生效`);
      out[name] = clamped;
    }
    for (const name of Object.keys(sectionRaw)) {
      if (!(name in ORGAN_BUDGET_DEFAULT)) issues.push(`organs.${section}.${name} 不是已知预算项，已忽略`);
    }
    return out;
  };
  const injectRaw = isPlainObject(conf.inject) ? conf.inject : {};
  const injectOwnerRaw = isPlainObject(conf.injectOwner) ? conf.injectOwner : {};
  const budget = parseBudget('inject', conf.inject);
  // 缺失就为 null：调用方只有在真的配了 injectOwner 时才走 owner 专属预算。
  const budgetOwner = isPlainObject(conf.injectOwner) ? parseBudget('injectOwner', conf.injectOwner, budget) : null;

  return {
    enabled: readBool('enabled', true),
    shadow: readBool('shadow', false),
    budget,
    budgetOwner,
    consolidate,
    issues,
    given: { ...conf, inject: { ...injectRaw }, injectOwner: { ...injectOwnerRaw } },
  };
}
