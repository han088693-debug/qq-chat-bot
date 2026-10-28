// 把 qqagent 的「纯工具型」skill 挂到桥接 MCP 上。
//
// 只搬不依赖宿主聊天上下文的技能：文本查询、知识库、看图。需要 ctx.sender /
// ctx.session 的技能（发梗图、复读、充值二维码）仍留在 qqagent 那边不适用，
// 桥接已有自己的表情/图片通道，别在这里造第二套发送栈。
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SKILL_SPECS = [
  {
    dir: 'hat-factory',
    tools: { hat_factory: 'qq_hat_factory' }
  },
  {
    dir: 'trendy-memes',
    tools: { lookup: 'qq_meme_lookup', index: 'qq_meme_index', remember: 'qq_meme_remember' }
  },
  {
    dir: 'bilibili-peek',
    tools: { peek: 'qq_bilibili_peek' }
  }
];

function zodForProperty(z, prop = {}) {
  const desc = typeof prop.description === 'string' ? prop.description : undefined;
  let schema;
  if (Array.isArray(prop.enum) && prop.enum.length) {
    const literals = prop.enum.map((v) => z.literal(v));
    schema = literals.length === 1 ? literals[0] : z.union(literals);
  } else if (prop.type === 'number') {
    schema = z.number();
  } else if (prop.type === 'integer') {
    schema = z.number().int();
  } else if (prop.type === 'boolean') {
    schema = z.boolean();
  } else if (prop.type === 'array') {
    schema = z.array(zodForProperty(z, prop.items || {}));
  } else if (prop.type === 'object' || prop.properties) {
    schema = z.record(z.string(), z.any());
  } else {
    schema = z.string();
  }
  return desc ? schema.describe(desc) : schema;
}

function zodShape(z, parameters = {}) {
  const props = parameters && typeof parameters === 'object' ? parameters.properties || {} : {};
  const required = new Set(Array.isArray(parameters?.required) ? parameters.required : []);
  const shape = {};
  for (const [key, prop] of Object.entries(props)) {
    const schema = zodForProperty(z, prop);
    shape[key] = required.has(key) ? schema : schema.optional();
  }
  return shape;
}

function dataUrlToImage(url) {
  const m = String(url || '').match(/^data:([^;,]+);base64,([\s\S]+)$/);
  if (!m) return null;
  return { type: 'image', mimeType: m[1], data: m[2] };
}

function toMcpContent(result) {
  const raw = result?.content;
  if (typeof raw === 'string') return [{ type: 'text', text: raw }];
  if (!Array.isArray(raw)) return [{ type: 'text', text: String(raw ?? '') }];
  const content = [];
  for (const part of raw) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text') {
      content.push({ type: 'text', text: String(part.text ?? '') });
    } else if (part.type === 'image_url') {
      const url = part.image_url?.url ?? part.url;
      const image = dataUrlToImage(url);
      if (image) content.push(image);
      else content.push({ type: 'text', text: '[图片]' });
    } else if (part.type === 'image') {
      if (part.data && part.mimeType) content.push({ type: 'image', mimeType: part.mimeType, data: part.data });
    }
  }
  if (!content.length) content.push({ type: 'text', text: '（技能没有返回内容）' });
  return content;
}

/**
 * 注册技能工具。任何单个技能加载失败都只记日志，不影响 MCP server 启动。
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ z: any, rootDir: string, getConfig: () => object, log?: (msg: string) => void }} opts
 */
export async function registerQqagentSkills(server, opts) {
  const { z, rootDir, getConfig, log = (m) => console.error(m) } = opts;
  for (const spec of SKILL_SPECS) {
    try {
      const entry = path.join(rootDir, spec.dir, 'index.js');
      const mod = await import(pathToFileURL(entry).href);
      if (typeof mod.setup !== 'function') continue;
      const defs = [];
      const api = {
        registerTool: (def) => defs.push(def),
        config: () => getConfig(),
        fetch: (...args) => globalThis.fetch(...args),
        log: (msg) => log('[qqagent-skill] ' + String(msg)),
        isSkillActive: () => true
      };
      await mod.setup(api);
      for (const def of defs) {
        const name = spec.tools[def.id];
        if (!name) continue;
        server.tool(
          name,
          String(def.description || def.name || name),
          zodShape(z, def.parameters),
          async (args) => {
            try {
              const result = await def.execute({}, args || {});
              return { content: toMcpContent(result), isError: result?.isError === true };
            } catch (error) {
              return { content: [{ type: 'text', text: '技能执行失败：' + (error?.message ?? error) }], isError: true };
            }
          }
        );
        log('[qqagent-skill] 已注册 ' + name + '（' + spec.dir + '）');
      }
    } catch (error) {
      log('[qqagent-skill] ' + spec.dir + ' 加载失败：' + (error?.message ?? error));
    }
  }
}
