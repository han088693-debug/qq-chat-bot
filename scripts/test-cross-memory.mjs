// 跨会话「人」维度记忆的隐私边界：
//   1) 默认配置必须关闭，A 私聊的原文不得出现在 B 私聊的唤醒提示里；
//   2) 开启后也必须显式 allow.private 才引用来源；
//   3) 默认只注摘要/关系，不搬别的会话原文；includeRecentMessages 才明确放开；
//   4) memberImpression 默认不自动登记成来源（autoRegister 才登记）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const A = 'private:20001';
const B = 'private:20002';
const OWNER = 'private:10001';
const SECRET = 'A私聊的原文标记ALPHA';

function seed(h, key, text) {
  h.appendSocialV2Message(key, 'fixture-person', text, text, false, false, `fixture-${Math.random()}`, [], key.slice('private:'.length), []);
}

async function server(h, run) {
  const s = h.startConsoleServer();
  if (!s.listening) await new Promise((resolve) => s.once('listening', resolve));
  try { await run(s.address().port); }
  finally { await new Promise((resolve) => s.close(resolve)); }
}

test('默认配置：跨会话记忆关闭，A 的原文不进 B', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: 10001, allow: { private: ['20001'], groups: ['456'] } } });
  try {
    seed(h, A, SECRET);
    assert.equal(h.crossMemoryConfig().enabled, false, '默认必须关闭');
    assert.equal(h.formatCrossMemoryV2(B), '', '关闭时不应产生注入块');
    assert.ok(!h.buildWakePromptV2(B, 'message').includes(SECRET), '唤醒提示不得泄漏 A 的原文');
  } finally { await h.close(); }
});

test('开启但 allow.private 为空：没有可引用来源', async () => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: 10001,
      allow: { private: [], groups: ['456'] },
      socialV2: { crossMemory: { enabled: true, recordOnly: false, includeRecentMessages: true } }
    }
  });
  try {
    seed(h, A, SECRET);
    assert.equal(h.formatCrossMemoryV2(B), '', '未显式授权来源时不得引用任何私聊');
  } finally { await h.close(); }
});

test('默认只注摘要/关系，不搬别的会话原文', async () => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: 10001,
      allow: { private: ['20001'], groups: ['456'] },
      socialV2: { crossMemory: { enabled: true, recordOnly: false } }
    }
  });
  try {
    seed(h, A, SECRET);
    const block = h.formatCrossMemoryV2(B);
    assert.ok(block.includes('【别人那边的近况'), '开启后应出现注入块');
    assert.ok(!block.includes(SECRET), '默认不得注入 recentMessages 原文');
  } finally { await h.close(); }
});

test('includeRecentMessages 显式打开后才注入原文', async () => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: 10001,
      allow: { private: ['20001'], groups: ['456'] },
      socialV2: { crossMemory: { enabled: true, recordOnly: false, includeRecentMessages: true } }
    }
  });
  try {
    seed(h, A, SECRET);
    assert.ok(h.formatCrossMemoryV2(B).includes(SECRET), '显式打开后应能看到最近原话');
  } finally { await h.close(); }
});

test('owner 私聊不作为来源（即使 allow 里列了 owner）', async () => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: 10001,
      allow: { private: ['20001', '10001'], groups: ['456'] },
      socialV2: { crossMemory: { enabled: true, recordOnly: false, includeRecentMessages: true } }
    }
  });
  try {
    seed(h, OWNER, SECRET);
    assert.equal(h.formatCrossMemoryV2(B), '', 'owner 的话不能被搬给别人');
  } finally { await h.close(); }
});

async function appendImpression(port) {
  const res = await fetch(`http://127.0.0.1:${port}/api/socialV2/memory-append`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
    body: JSON.stringify({ key: A, category: 'memberImpression', content: '他喜欢猫', extra: { target: 'fixture-person' } })
  });
  assert.equal(res.status, 200, 'memory-append 应成功');
}

test('memberImpression 默认不自动登记成来源', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: 10001, allow: { private: ['20001'], groups: ['456'] } } });
  try {
    await server(h, async (port) => {
      await appendImpression(port);
      const file = path.join(h.temp, 'state', 'cross-memory.json');
      const mem = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { people: {} };
      assert.equal(mem.people?.['20001'], undefined, '默认不得把 AI 写的印象登记成跨会话来源');
    });
  } finally { await h.close(); }
});

test('autoRegister 显式打开才登记来源', async () => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: 10001,
      allow: { private: ['20001'], groups: ['456'] },
      socialV2: { crossMemory: { enabled: true, autoRegister: true } }
    }
  });
  try {
    await server(h, async (port) => {
      await appendImpression(port);
      const file = path.join(h.temp, 'state', 'cross-memory.json');
      assert.ok(fs.existsSync(file), '开启 autoRegister 后应写 cross-memory.json');
      const mem = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(mem.people?.['20001'], '显式开启后应登记来源');
    });
  } finally { await h.close(); }
});

test('审计夹具里 formatCrossMemoryV2 可调用（防止 harness 漏导出）', async () => {
  const h = await bridgeHarness();
  try {
    assert.equal(typeof h.formatCrossMemoryV2, 'function');
    assert.equal(typeof h.crossMemoryConfig, 'function');
  } finally { await h.close(); }
});
