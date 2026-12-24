import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SENSITIVITY,
  HAPTIC_PATTERNS,
  createGestureDetector,
  resolveGesture,
  buildDisplayPhases,
  groupRounds,
  computeStats,
  formatSeconds,
  formatClock,
  formatRate,
} from '../core.js';

test('手势：向上越过阈值触发，抬起后不清空阶段，向下越过阈值触发反向', () => {
  const g = createGestureDetector({ threshold: 40, cooldownMs: 220 });
  g.down(100, 500);
  assert.equal(g.move(100, 470, 1000), null, '未到阈值不触发');
  assert.equal(g.move(100, 459, 1050), 'up', '越过 40 像素向上触发');
  g.up();

  // 抬起后再次按下，向下滑
  g.down(100, 300);
  assert.equal(g.move(102, 339, 1500), null, '向下未到阈值不触发');
  assert.equal(g.move(104, 342, 1550), 'down', '越过阈值向下触发');
});

test('手势：右手拇指斜向滑动可识别，近似横向滑动仍忽略', () => {
  const g = createGestureDetector({ threshold: 40 });
  // 右侧向上斜划（像拇指弧线）：纵向 80、横向 70
  g.down(320, 500);
  assert.equal(g.move(250, 420, 1000), 'up', '斜向滑动在容错范围内触发');
  g.up();

  // 横向 100、纵向 50：纵向不足横向的 0.8 倍，忽略
  g.down(100, 500);
  assert.equal(g.move(200, 450, 2000), null, '以横向为主不触发');
  assert.equal(g.move(160, 440, 2100), 'up', '改为斜向、纵向达标后触发');
});

test('手势：连续滑动时每次反向都要重新累计阈值', () => {
  const g = createGestureDetector({ threshold: 40, cooldownMs: 0 });
  g.down(100, 500);
  assert.equal(g.move(100, 460, 1000), 'up');
  // 已向上 40，此时向下移动 30 不触发（从 460 起算）
  assert.equal(g.move(100, 490, 1100), null);
  // 再向下 10，累计 40，触发
  assert.equal(g.move(100, 500, 1200), 'down');
});

test('手势：冷却时间内拦截并重置锚点，冷却后需再滑一个阈值', () => {
  const g = createGestureDetector({ threshold: 40, cooldownMs: 220 });
  g.down(100, 500);
  assert.equal(g.move(100, 460, 1000), 'up');
  assert.equal(g.move(100, 500, 1100), null, '冷却内反向被拦截');
  assert.equal(g.move(100, 480, 1200), null, '从新锚点算只移动 20');
  assert.equal(g.move(100, 460, 1300), 'up', '再移动 20 达到阈值重新触发');
  // 冷却已过：1300 触发向上后，从 460 起算向下要重新累计 40
  assert.equal(g.move(100, 480, 1500), null, '只移动 20');
  assert.equal(g.move(100, 500, 1560), 'down', '累计 40 且冷却已过，触发向下');
});

test('手势：阈值可调，reset 清空冷却', () => {
  const g = createGestureDetector({ threshold: SENSITIVITY.normal.threshold });
  g.setThreshold(SENSITIVITY.sensitive.threshold);
  assert.equal(g.getThreshold(), 28);
  g.down(0, 100);
  assert.equal(g.move(0, 71, 100), 'up');
  g.reset();
  g.down(0, 100);
  assert.equal(g.move(0, 128, 110), 'down', 'reset 后无需等冷却，移动 28 像素即触发');
});

test('阶段判定：准备只认向上；吸气只认向下；呼气只认向上；暂停/结束忽略', () => {
  assert.deepEqual(resolveGesture('ready', null, 'up'), { action: 'start', phase: 'inhale' });
  assert.equal(resolveGesture('ready', null, 'down'), null);
  assert.deepEqual(resolveGesture('running', 'inhale', 'down'), { action: 'switch', phase: 'exhale' });
  assert.equal(resolveGesture('running', 'inhale', 'up'), null);
  assert.deepEqual(resolveGesture('running', 'exhale', 'up'), { action: 'switch', phase: 'inhale' });
  assert.equal(resolveGesture('running', 'exhale', 'down'), null);
  assert.equal(resolveGesture('paused', 'inhale', 'down'), null);
  assert.equal(resolveGesture('idle', null, 'up'), null);
  assert.equal(resolveGesture('ended', null, 'up'), null);
});

test('完整统计：两轮 4 秒吸气 + 6 秒呼气 = 6.0 次 / 分', () => {
  const phases = [
    { type: 'inhale', durationMs: 4000 },
    { type: 'exhale', durationMs: 6000 },
    { type: 'inhale', durationMs: 4000 },
    { type: 'exhale', durationMs: 6000 },
  ];
  const s = computeStats(phases);
  assert.equal(s.totalMs, 20000);
  assert.equal(s.inhaleCount, 2);
  assert.equal(s.exhaleCount, 2);
  assert.equal(formatRate(s.inhalePerMin), '6.0');
  assert.equal(formatRate(s.exhalePerMin), '6.0');
  assert.equal(s.avgInhaleMs, 4000);
  assert.equal(s.avgExhaleMs, 6000);
  assert.equal(s.avgCycleMs, 10000);
  assert.equal(s.completeRounds, 2);
  assert.equal(s.maxPhaseMs, 6000);
  assert.equal(s.rounds.length, 2);
});

test('未完成统计：末段吸气计入次数与时长，但不算完整轮次', () => {
  const phases = [
    { type: 'inhale', durationMs: 4000 },
    { type: 'exhale', durationMs: 8000 },
    { type: 'inhale', durationMs: 2000 },
  ];
  const s = computeStats(phases);
  assert.equal(s.totalMs, 14000);
  assert.equal(s.inhaleCount, 2);
  assert.equal(s.exhaleCount, 1);
  assert.equal(formatRate(s.inhalePerMin), '8.6');
  assert.equal(formatRate(s.exhalePerMin), '4.3');
  assert.equal(s.avgInhaleMs, 3000);
  assert.equal(s.avgExhaleMs, 8000);
  assert.equal(s.completeRounds, 1);
  assert.equal(s.avgCycleMs, 12000);
  assert.equal(s.rounds.length, 2);
  assert.equal(s.rounds[1].exhale, null);
});

test('进行中的阶段不计入完整轮次与平均每轮，结束后再计入', () => {
  const phases = [
    { type: 'inhale', durationMs: 4000 },
    { type: 'exhale', durationMs: 8000 },
    { type: 'inhale', durationMs: 5000 },
    { type: 'exhale', durationMs: 2000 },
  ];
  const live = computeStats(phases, { liveIndex: 3 });
  assert.equal(live.completeRounds, 1);
  assert.equal(live.avgCycleMs, 12000);
  assert.equal(live.rounds.length, 2);

  const ended = computeStats(phases);
  assert.equal(ended.completeRounds, 2);
  assert.equal(ended.avgCycleMs, 9500);
});

test('空数据与异常输入不抛错', () => {
  for (const input of [[], null, undefined, [{ type: 'x', durationMs: 10 }]]) {
    const s = computeStats(input);
    assert.equal(s.totalMs, 0);
    assert.equal(s.inhaleCount, 0);
    assert.equal(s.exhaleCount, 0);
    assert.equal(formatRate(s.inhalePerMin), '0.0');
    assert.equal(s.rounds.length, 0);
  }
});

test('分组：展示阶段包含进行中的当前阶段，轮次索引正确', () => {
  const closed = [
    { type: 'inhale', durationMs: 3000 },
    { type: 'exhale', durationMs: 5000 },
  ];
  const list = buildDisplayPhases(closed, 'inhale', 1200);
  assert.equal(list.length, 3);
  assert.deepEqual(list[2], { type: 'inhale', durationMs: 1200 });
  const rounds = groupRounds(list);
  assert.equal(rounds.length, 2);
  assert.equal(rounds[1].inhale.index, 2);
  assert.equal(rounds[1].inhale.durationMs, 1200);
  assert.equal(rounds[1].exhale, null);
  assert.equal(closed.length, 2, '不修改原数组');
});

test('分组：缺少吸气的孤立呼气单独成轮，不吞掉', () => {
  const rounds = groupRounds([{ type: 'exhale', durationMs: 3000 }]);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].inhale, null);
  assert.equal(rounds[0].exhale.durationMs, 3000);
});

test('格式化：秒、时钟、频率', () => {
  assert.equal(formatSeconds(0), '0.0');
  assert.equal(formatSeconds(4230), '4.2');
  assert.equal(formatSeconds(999), '0.9');
  assert.equal(formatSeconds(9999), '9.9');
  assert.equal(formatClock(0), '00 : 00');
  assert.equal(formatClock(59000), '00 : 59');
  assert.equal(formatClock(60000), '01 : 00');
  assert.equal(formatClock(3661000), '01 : 01 : 01');
  assert.equal(formatRate(6), '6.0');
  assert.equal(formatRate(8.5714), '8.6');
  assert.equal(formatRate(0), '0.0');
});

test('震动方案：吸气长震与呼气三下短震总时长相同', () => {
  assert.equal(HAPTIC_PATTERNS.inhale.length, 1, '吸气为一次长震');
  assert.ok(HAPTIC_PATTERNS.inhale[0] >= 300, '吸气长震已加长');
  assert.equal(HAPTIC_PATTERNS.exhale.length, 5, '呼气为三段脉冲：震-停-震-停-震');
  for (const i of [0, 2, 4]) {
    assert.ok(HAPTIC_PATTERNS.exhale[i] > 0 && HAPTIC_PATTERNS.exhale[i] <= 45, '呼气三下均为短震');
  }
  assert.ok(HAPTIC_PATTERNS.exhale[1] >= 80 && HAPTIC_PATTERNS.exhale[3] >= 80, '呼气脉冲间隔清晰');
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  assert.equal(sum(HAPTIC_PATTERNS.inhale), sum(HAPTIC_PATTERNS.exhale), '长震与三下短震总时间相同');
  assert.equal(sum(HAPTIC_PATTERNS.inhale), 320);
  assert.notDeepEqual([...HAPTIC_PATTERNS.inhale], [...HAPTIC_PATTERNS.exhale]);
  assert.equal(HAPTIC_PATTERNS.tap.length, 1);
  assert.ok(HAPTIC_PATTERNS.tap[0] <= 25, '按钮反馈极短，不与呼吸震动混淆');
});
