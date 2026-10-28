// 隐私扫描器自测：种入假数据必须被抓到，干净数据必须放过，截断必须失败。
// 全部在临时目录里跑，不碰真实工作树。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCANNER = path.join(HERE, 'privacy-scan.mjs');
const QQ_RULE = 'QQ 号/群号（9-10 位连续数字）';
const PATH_RULE = '本机绝对路径（非系统盘的顶层目录）';

let passed = 0;
function ok(name, cond, detail = '') {
  if (!cond) {
    console.error(`FAIL: ${name}${detail ? `\n  ${detail}` : ''}`);
    process.exit(1);
  }
  passed += 1;
  console.log(`ok: ${name}`);
}

const roots = [];
function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-scan-test-'));
  roots.push(dir);
  return dir;
}

function scan(root, { env = {}, args = ['--json'] } = {}) {
  const res = spawnSync(process.execPath, [SCANNER, ...args], {
    cwd: root,
    env: { ...process.env, QQ_BRIDGE_PRIVACY_ROOT: root, ...env },
    encoding: 'utf8',
    timeout: 60000,
  });
  let json = null;
  try { json = JSON.parse(res.stdout); } catch { /* 非 JSON 时留空，由断言暴露 */ }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function git(root, args) {
  const res = spawnSync('git', ['-c', 'user.name=privacy-test', '-c', 'user.email=privacy@test.invalid', ...args], { cwd: root, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${res.stderr || res.stdout}`);
}

try {
  // 1. 假 QQ 号必须被抓到
  {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'notes.txt'), '联系人 QQ 1234567890\n');
    const r = scan(root);
    ok('假 QQ 号命中 → exit 1', r.status === 1, `status=${r.status} stderr=${r.stderr}`);
    ok('假 QQ 号命中 → 规则名正确', r.json?.findings?.some((f) => f.rule === QQ_RULE), JSON.stringify(r.json?.findings));
  }

  // 2. 假本机路径必须被抓到
  {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'notes.txt'), '路径 ' + 'E:\\secret\\notes\n');
    const r = scan(root);
    ok('假本机路径命中 → exit 1', r.status === 1, `status=${r.status}`);
    ok('假本机路径命中 → 规则名正确', r.json?.findings?.some((f) => f.rule === PATH_RULE), JSON.stringify(r.json?.findings));
  }

  // 3. 干净内容（6 位示例号）必须放过
  {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'notes.txt'), '示例会话 group:123456\n');
    const r = scan(root);
    ok('干净内容 → exit 0', r.status === 0, `status=${r.status} findings=${JSON.stringify(r.json?.findings)}`);
    ok('干净内容 → findings 为空', r.json?.findings?.length === 0);
  }

  // 4. allowScoped 按「文件 + 规则」放行，不能顺手放过同文件的其它规则
  {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'notes.txt'), 'QQ 1234567890 路径 E:\\secret\\notes\n');
    fs.writeFileSync(path.join(root, 'scripts', 'privacy-rules.json'), JSON.stringify({
      allowScoped: [{ path: 'notes.txt', rules: [QQ_RULE] }],
    }));
    const r = scan(root);
    const rules = (r.json?.findings ?? []).map((f) => f.rule);
    ok('allowScoped → 放行 QQ 规则', !rules.includes(QQ_RULE), JSON.stringify(rules));
    ok('allowScoped → 同文件路径规则仍命中', rules.includes(PATH_RULE), JSON.stringify(rules));
  }

  // 5. 触发上限必须失败，而不是打条警告静默放过
  {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'notes.txt'), 'QQ 1234567890 2345678901 3456789012\n');
    const r = scan(root, { env: { QQ_BRIDGE_PRIVACY_MAX_ATTEMPTS: '1' } });
    ok('截断 → exit 1', r.status === 1, `status=${r.status}`);
    ok('截断 → JSON 标记 truncated', r.json?.truncated === true, JSON.stringify(r.json));
    ok('截断 → findings 里有“扫描提前结束”', (r.json?.findings ?? []).some((f) => String(f.rule).includes('扫描提前结束')), JSON.stringify(r.json?.findings));
  }

  // 6. 中文文件名必须被扫到（回归：git ls-files 默认把中文路径转义成 "roles/\345..."，
  //    旧版 path.join 找不到文件就 continue，整张角色卡被静默跳过）
  {
    const root = makeRoot();
    git(root, ['init', '-q']);
    fs.writeFileSync(path.join(root, '角色卡.md'), 'QQ 1234567890\n');
    fs.writeFileSync(path.join(root, 'readme.txt'), 'ok\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-qm', 'fixture']);
    const r = scan(root, { args: ['--json', '--tracked-only'] });
    ok('中文文件名 → 被扫到并命中', r.status === 1 && (r.json?.findings ?? []).some((f) => f.file === '角色卡.md'), JSON.stringify(r.json?.findings));
  }

  // 7. denyFiles：目录规则（state/）与任意层级的 *.log 必须真的生效；走 tracked 路径，
  //    避免只靠目录遍历的 fallback 标记（它会把 "state/" 目录本身当命中，掩盖子文件漏扫）。
  {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, 'state'), { recursive: true });
    fs.mkdirSync(path.join(root, 'deep', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'statex'), { recursive: true });
    fs.writeFileSync(path.join(root, 'state', 'secret.json'), '{}\n');
    fs.writeFileSync(path.join(root, 'deep', 'logs', 'app.log'), 'noise\n');
    fs.writeFileSync(path.join(root, 'statex', 'ok.txt'), 'ok\n');
    git(root, ['init', '-q']);
    git(root, ['add', '-A']);
    git(root, ['commit', '-qm', 'fixture']);
    const r = scan(root, { args: ['--json', '--tracked-only'] });
    const files = (r.json?.findings ?? []).filter((f) => f.kind === 'file').map((f) => f.file);
    ok('denyFiles → tracked state/ 子文件被拒', files.includes('state/secret.json'), JSON.stringify(files));
    ok('denyFiles → 嵌套 *.log 被拒', files.includes('deep/logs/app.log'), JSON.stringify(files));
    ok('denyFiles → 不误伤同前缀 statex/', !files.includes('statex/ok.txt'), JSON.stringify(files));
    ok('denyFiles → exit 1', r.status === 1, `status=${r.status}`);
  }

  // 8. allowScoped 的 path 默认精确匹配：同前缀的另一个文件不能蹭到豁免
  {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts', 'privacy-scan.mjs'), 'QQ 1234567890\n');
    fs.writeFileSync(path.join(root, 'scripts', 'privacy-extra.mjs'), 'QQ 2345678901\n');
    fs.writeFileSync(path.join(root, 'scripts', 'privacy-rules.json'), JSON.stringify({
      allowScoped: [{ path: 'scripts/privacy-scan.mjs', rules: null }],
    }));
    const r = scan(root);
    const hits = (r.json?.findings ?? []).filter((f) => f.rule === QQ_RULE).map((f) => f.file);
    ok('allowScoped 精确文件 → 目标文件放行', !hits.includes('scripts/privacy-scan.mjs'), JSON.stringify(hits));
    ok('allowScoped 精确文件 → 同前缀文件仍命中', hits.includes('scripts/privacy-extra.mjs'), JSON.stringify(hits));
  }

  console.log(`\n隐私扫描器自测通过：${passed}/${passed} 项。`);
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响测试结论 */ }
  }
}
