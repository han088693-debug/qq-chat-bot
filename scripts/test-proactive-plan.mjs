// 主动起话按时段计划（src/proactive-plan.mjs）的离线单测。
// 保证：窗口解析、跨午夜、起止边界、下一个窗口、以及「窗口内不排到窗口外」。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseClock,
  parseProactiveWindows,
  currentWindowEnd,
  isInProactiveWindow,
  nextProactiveWindowStart,
  planProactiveDelay,
} from '../src/proactive-plan.mjs';

const MIN = 60 * 1000;
const SAT = (h, m) => new Date(2026, 9, 24, h, m).getTime(); // 2026-10-24 周六
const SUN = (h, m) => new Date(2026, 9, 25, h, m).getTime(); // 2026-10-25 周日
const WEEKEND = parseProactiveWindows([
  { days: [6], start: '10:00', end: '12:30' },
  { days: [6], start: '16:00', end: '21:30' },
  { days: [0], start: '09:30', end: '12:00' },
  { days: [0], start: '15:00', end: '21:30' },
]);

test('parseClock 只认 HH:mm', () => {
  assert.equal(parseClock('10:00'), 600);
  assert.equal(parseClock(' 9:05 '), 545);
  assert.equal(parseClock('24:00'), null);
  assert.equal(parseClock('9:5'), null);
  assert.equal(parseClock(''), null);
});

test('窗口解析：坏条目丢弃、days 缺省为每天、起止相同视为无效', () => {
  const list = parseProactiveWindows([
    { start: '10:00', end: '12:00' },           // days 缺省 → 每天
    { days: [6, 99, 'x'], start: '09:00', end: '10:00' }, // 非法 day 被过滤
    { days: [1], start: '10:00', end: '10:00' }, // 起止相同 → 丢弃
    { days: [1], start: 'bad', end: '10:00' },   // 时间坏 → 丢弃
    null,
    'nope',
  ]);
  assert.equal(list.length, 2);
  // 解析后按开始时刻排序：09:00 在前，10:00 在后
  assert.deepEqual(list[0].days, [6]);
  assert.deepEqual(list[1].days, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseProactiveWindows(null), []);
});

test('周末窗口：周六上午在内、工作日在外、结束时刻不含', () => {
  assert.equal(isInProactiveWindow(SAT(11, 0), WEEKEND), true);
  assert.equal(isInProactiveWindow(SAT(12, 29), WEEKEND), true);
  assert.equal(isInProactiveWindow(SAT(12, 30), WEEKEND), false);
  assert.equal(isInProactiveWindow(SAT(13, 0), WEEKEND), false);
  assert.equal(isInProactiveWindow(SAT(17, 0), WEEKEND), true);
  assert.equal(isInProactiveWindow(SAT(21, 30), WEEKEND), false);
  // 周五 20:00 不在任何窗口
  const friday = new Date(2026, 9, 23, 20, 0).getTime();
  assert.equal(isInProactiveWindow(friday, WEEKEND), false);
  // 周日 10:00 在
  assert.equal(isInProactiveWindow(SUN(10, 0), WEEKEND), true);
});

test('跨午夜窗口：前一天晚上和次日凌晨都算', () => {
  const late = parseProactiveWindows([{ days: [6], start: '22:00', end: '01:00' }]);
  assert.equal(isInProactiveWindow(SAT(23, 30), late), true);
  assert.equal(isInProactiveWindow(SUN(0, 30), late), true);
  assert.equal(isInProactiveWindow(SUN(1, 0), late), false);
  assert.equal(isInProactiveWindow(SUN(22, 30), late), false);
  // 窗口结束时间：周六晚这一段结束在周日 01:00
  assert.equal(currentWindowEnd(SAT(23, 30), late), SUN(1, 0));
  assert.equal(currentWindowEnd(SUN(0, 30), late), SUN(1, 0));
});

test('未配置窗口 = 不限制', () => {
  assert.equal(isInProactiveWindow(SAT(3, 0), []), true);
  assert.equal(isInProactiveWindow(SAT(3, 0), null), true);
  assert.equal(nextProactiveWindowStart(SAT(3, 0), []), null);
});

test('nextProactiveWindowStart：周六晚上之后是周日 09:30', () => {
  assert.equal(nextProactiveWindowStart(SAT(20, 21), WEEKEND), SUN(9, 30));
  assert.equal(nextProactiveWindowStart(SAT(9, 0), WEEKEND), SAT(10, 0));
  // 周日 22:00 之后要等到下周六 10:00
  const nextSat = new Date(2026, 9, 31, 10, 0).getTime();
  assert.equal(nextProactiveWindowStart(SUN(22, 0), WEEKEND), nextSat);
});

test('窗口外：排到下一个窗口开始 + 抖动，不会提前', () => {
  const delay = planProactiveDelay(SAT(9, 0), WEEKEND, { random: () => 0.5 });
  assert.ok(delay >= 60 * MIN, `delay=${delay}`);
  // 9:00 → 10:00 = 60min，加 0–20min 抖动
  assert.ok(delay <= 80 * MIN, `delay=${delay}`);
});

test('窗口内：按常规间隔掷，但不越过窗口结束（离结束太近就等下一档）', () => {
  const delay = planProactiveDelay(SAT(16, 30), WEEKEND, { random: () => 0.99 });
  // 16:30 → 21:30 剩 5h，扣掉 5min 保护期，最晚 21:25
  assert.ok(delay <= (5 * 60 - 5) * MIN, `delay=${delay}`);
  assert.ok(delay >= 30 * MIN, `delay=${delay}`);

  // 21:10 只剩 20min：直接排到周日 09:30 之后
  const late = planProactiveDelay(SAT(21, 10), WEEKEND, { random: () => 0 });
  assert.ok(late >= (12 * 60 + 20) * MIN, `delay=${late}`);
});

test('没有窗口配置时退回普通随机间隔', () => {
  assert.equal(planProactiveDelay(SAT(9, 0), [], { minMs: 30 * MIN, maxMs: 90 * MIN, random: () => 0 }), 30 * MIN);
  assert.equal(
    planProactiveDelay(SAT(9, 0), [], { minMs: 30 * MIN, maxMs: 90 * MIN, random: () => 0.999 }),
    Math.round(30 * MIN + 0.999 * 60 * MIN),
  );
});
