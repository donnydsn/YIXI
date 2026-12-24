/**
 * 一息 · 呼吸计时：纯逻辑层（可在浏览器与 Node 中共用）
 * 负责：手势方向识别、阶段切换判定、统计计算与格式化。
 */

// 手势灵敏度档位：滑动多少像素触发一次吸气 / 呼气
export const SENSITIVITY = Object.freeze({
  sensitive: { threshold: 28, label: '灵敏', hint: '灵敏：滑动约 28 像素触发，适合轻推。' },
  normal: { threshold: 40, label: '标准', hint: '标准：滑动约 40 像素触发。' },
  steady: { threshold: 56, label: '稳重', hint: '稳重：滑动约 56 像素触发，闭眼更不容易误触。' },
});

export const DEFAULT_SETTINGS = Object.freeze({
  haptics: true,
  sensitivity: 'normal',
});

// 三种触觉信号：吸气一次长震 320ms，呼气三下短震共 320ms（40+100+40+100+40），按钮一下短点 18ms
// 吸气长震若手指提前离开屏幕，由界面层立即停止；手指保持则走满 320ms，与呼气三下总时长一致
export const HAPTIC_PATTERNS = Object.freeze({
  inhale: Object.freeze([320]),
  exhale: Object.freeze([40, 100, 40, 100, 40]),
  tap: Object.freeze([18]),
});

const START_INHALE = Object.freeze({ action: 'start', phase: 'inhale' });
const SWITCH_EXHALE = Object.freeze({ action: 'switch', phase: 'exhale' });
const SWITCH_INHALE = Object.freeze({ action: 'switch', phase: 'inhale' });

/**
 * 手指方向检测器。
 * - 整片触控区按下记为锚点；移动超过阈值且以纵向为主时触发一次。
 * - 每次触发或越界被冷却拦截后，锚点重置到当前位置，所以连续滑动时
 *   下一次反向必须从当前位置重新累计一个阈值。
 * - 抬起手指不清除阶段，只结束本次拖动。
 * - 兼顾右手拇指的斜向弧线：纵向位移达到阈值且不小于横向位移的 0.8 倍即触发，
 *   近似纯横向的滑动仍忽略。
 */
export function createGestureDetector(options = {}) {
  const initial =
    options.threshold ??
    SENSITIVITY[options.sensitivity]?.threshold ??
    SENSITIVITY.normal.threshold;
  const dominance = options.dominance ?? 0.8;
  const cooldownMs = options.cooldownMs ?? 220;

  let threshold = Math.max(8, Number(initial) || SENSITIVITY.normal.threshold);
  let active = false;
  let anchorX = 0;
  let anchorY = 0;
  let lastX = 0;
  let lastY = 0;
  let lastTriggerAt = -Infinity;

  function down(x, y) {
    active = true;
    anchorX = x;
    anchorY = y;
    lastX = x;
    lastY = y;
  }

  function move(x, y, t) {
    if (!active) return null;
    lastX = x;
    lastY = y;
    const dx = x - anchorX;
    const dy = y - anchorY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    if (absY < threshold) return null;
    if (absY < absX * dominance) return null;

    const direction = dy < 0 ? 'up' : 'down';
    anchorX = x;
    anchorY = y;

    if (t - lastTriggerAt < cooldownMs) return null;
    lastTriggerAt = t;
    return direction;
  }

  function up() {
    active = false;
  }

  function reset() {
    active = false;
    lastTriggerAt = -Infinity;
  }

  // 当前拖动相对锚点的位移，用于界面上的推动进度条
  function pull() {
    return active
      ? { dx: lastX - anchorX, dy: lastY - anchorY }
      : { dx: 0, dy: 0 };
  }

  function setThreshold(value) {
    const n = Number(value);
    if (Number.isFinite(n)) threshold = Math.max(8, n);
  }

  function getThreshold() {
    return threshold;
  }

  return { down, move, up, cancel: up, reset, pull, setThreshold, getThreshold };
}

/**
 * 根据当前状态和手指方向，判定这次手势该做什么。
 * 准备阶段只有向上推有效；吸气时只接受向下滑；呼气时只接受向上推。
 */
export function resolveGesture(status, phase, direction) {
  const wanted =
    direction === 'up' ? 'inhale' : direction === 'down' ? 'exhale' : null;
  if (!wanted) return null;

  if (status === 'ready') {
    return wanted === 'inhale' ? START_INHALE : null;
  }

  if (status === 'running') {
    if (phase !== 'inhale' && phase !== 'exhale') return null;
    if (wanted === phase) return null;
    return wanted === 'exhale' ? SWITCH_EXHALE : SWITCH_INHALE;
  }

  return null;
}

// 已结束阶段 + 当前进行中的阶段（可为空），生成供统计使用的完整列表
export function buildDisplayPhases(closedPhases, currentPhase, currentDurationMs) {
  const list = Array.isArray(closedPhases)
    ? closedPhases.map((p) => ({ type: p.type, durationMs: p.durationMs }))
    : [];
  if (currentPhase === 'inhale' || currentPhase === 'exhale') {
    list.push({
      type: currentPhase,
      durationMs: Math.max(0, Number(currentDurationMs) || 0),
    });
  }
  return list;
}

/**
 * 把阶段序列按「一轮 = 一次吸气 + 紧随的一次呼气」分组。
 * 未配对的吸气或呼气保留为空位，不丢弃。
 */
export function groupRounds(phases) {
  const rounds = [];
  if (!Array.isArray(phases)) return rounds;

  for (let i = 0; i < phases.length; i += 1) {
    const p = phases[i];
    if (!p || (p.type !== 'inhale' && p.type !== 'exhale')) continue;
    const entry = {
      type: p.type,
      durationMs: Math.max(0, Number(p.durationMs) || 0),
      index: i,
    };
    if (entry.type === 'inhale') {
      rounds.push({ inhale: entry, exhale: null });
    } else {
      const last = rounds[rounds.length - 1];
      if (last && !last.exhale) last.exhale = entry;
      else rounds.push({ inhale: null, exhale: entry });
    }
  }
  return rounds;
}

/**
 * 统计：次数、每分钟频率、平均时长、完整轮次、最大单段时长。
 * 每分钟频率 = 次数 ÷ 本次实际有效时长（分钟），暂停与准备时间不计入。
 * options.liveIndex 指向仍在进行（或暂停中）的当前阶段：
 * 含当前阶段的轮次不计入「完整轮次」和「平均每轮」，结束后再计入。
 */
export function computeStats(phases, options = {}) {
  const liveIndex = Number.isInteger(options.liveIndex) ? options.liveIndex : -1;
  const safe = [];
  if (Array.isArray(phases)) {
    for (const p of phases) {
      if (!p || (p.type !== 'inhale' && p.type !== 'exhale')) continue;
      const durationMs = Math.max(0, Number(p.durationMs) || 0);
      safe.push({ type: p.type, durationMs });
    }
  }

  const rounds = groupRounds(safe);
  let totalMs = 0;
  let inhaleCount = 0;
  let exhaleCount = 0;
  let inhaleMs = 0;
  let exhaleMs = 0;
  let maxPhaseMs = 0;

  for (const p of safe) {
    totalMs += p.durationMs;
    if (p.durationMs > maxPhaseMs) maxPhaseMs = p.durationMs;
    if (p.type === 'inhale') {
      inhaleCount += 1;
      inhaleMs += p.durationMs;
    } else {
      exhaleCount += 1;
      exhaleMs += p.durationMs;
    }
  }

  const minutes = totalMs / 60000;
  const perMin = (count) => (minutes > 0 ? count / minutes : 0);
  const completeRounds = rounds.filter(
    (r) =>
      r.inhale &&
      r.exhale &&
      r.inhale.index !== liveIndex &&
      r.exhale.index !== liveIndex
  );
  const avgCycleMs =
    completeRounds.length > 0
      ? completeRounds.reduce(
          (sum, r) => sum + r.inhale.durationMs + r.exhale.durationMs,
          0
        ) / completeRounds.length
      : 0;

  return {
    phases: safe,
    rounds,
    totalMs,
    inhaleCount,
    exhaleCount,
    inhalePerMin: perMin(inhaleCount),
    exhalePerMin: perMin(exhaleCount),
    avgInhaleMs: inhaleCount > 0 ? inhaleMs / inhaleCount : 0,
    avgExhaleMs: exhaleCount > 0 ? exhaleMs / exhaleCount : 0,
    avgCycleMs,
    completeRounds: completeRounds.length,
    maxPhaseMs,
  };
}

// 秒数显示：向下取整到 0.1 秒，保证大号计时与统计明细采用同一口径
export function formatSeconds(ms) {
  const value = Math.max(0, Number(ms) || 0);
  return (Math.floor(value / 100) / 10).toFixed(1);
}

export function formatClock(ms) {
  const totalSeconds = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0
    ? `${pad(h)} : ${pad(m)} : ${pad(s)}`
    : `${pad(m)} : ${pad(s)}`;
}

export function formatRate(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n.toFixed(1) : '0.0';
}
