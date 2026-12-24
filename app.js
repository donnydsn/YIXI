import {
  SENSITIVITY,
  DEFAULT_SETTINGS,
  HAPTIC_PATTERNS,
  createGestureDetector,
  resolveGesture,
  buildDisplayPhases,
  computeStats,
  formatSeconds,
  formatClock,
  formatRate,
} from './core.js';

const SETTINGS_KEY = 'yixi.settings.v1';
const SESSION_KEY = 'yixi.session.v1';
const RECORDS_KEY = 'yixi.records.v1';
const HISTORY_KEY = 'yixi.history.v1';
const HISTORY_LIMIT = 7;
const STATS_LIVE_ID = '__live__';
const STATS_PAINT_INTERVAL = 100;
const AUTOSAVE_INTERVAL = 5000;
const APP_VERSION = '1.0.0';

// 清除数据的三次确认文案（1 → 2 → 3，最后一步才真正执行）
const CLEAR_STEPS = Object.freeze({
  1: Object.freeze({ step: '清除数据 · 1 / 3', title: '确定要清除吗？', desc: '将清除最高纪录、最近 7 次记录、统计与设置。', ok: '第一次确定', final: false }),
  2: Object.freeze({ step: '清除数据 · 2 / 3', title: '再确认一次', desc: '清除后无法恢复，本机没有备份。', ok: '第二次确定', final: false }),
  3: Object.freeze({ step: '清除数据 · 3 / 3', title: '最后确认', desc: '真的要清除全部数据吗？点下「最后确定」立即生效。', ok: '最后确定', final: true }),
});

const $ = (id) => document.getElementById(id);

const app = $('app');
const topbar = $('topbar');
const stage = $('stage');
const swipeZone = $('swipeZone');
const btnMain = $('btnMain');
const btnPause = $('btnPause');
const btnStats = $('btnStats');
const phaseName = $('phaseName');
const phaseValue = $('phaseValue');
const totalClock = $('totalClock');
const statusNote = $('statusNote');
const meterInhale = $('meterInhale');
const meterExhale = $('meterExhale');
const recordInhale = $('recordInhale');
const recordExhale = $('recordExhale');
const toastEl = $('toast');
const overlineEl = $('overline');
const metaBrandEl = document.querySelector('.meta-brand');
const statsSheet = $('statsSheet');
const statsKicker = $('statsKicker');
const statsContent = $('statsContent');
const historyBarEl = $('historyBar');
const sheetScroll = $('sheetScroll');
const btnCloseStats = $('btnCloseStats');
const clearConfirm = $('clearConfirm');
const confirmStepEl = $('confirmStep');
const confirmTitleEl = $('confirmTitle');
const confirmDescEl = $('confirmDesc');
const btnConfirmCancel = $('btnConfirmCancel');
const btnConfirmOk = $('btnConfirmOk');
const sheetHeadEl = document.querySelector('.sheet-head');

// Android 壳（APK）会注入 window.AndroidBreath：原生震动与屏幕常亮更稳定
const nativeBridge =
  typeof window !== 'undefined' && window.AndroidBreath ? window.AndroidBreath : null;
const hapticsSupported =
  (!!nativeBridge && typeof nativeBridge.haptic === 'function') ||
  (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function');

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

function loadSettings() {
  const fallback = { ...DEFAULT_SETTINGS };
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return fallback;
    return {
      haptics: typeof raw.haptics === 'boolean' ? raw.haptics : fallback.haptics,
      sensitivity: Object.prototype.hasOwnProperty.call(SENSITIVITY, raw.sensitivity)
        ? raw.sensitivity
        : fallback.sensitivity,
    };
  } catch {
    return fallback;
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* 隐私模式或存储不可用时，设置仅在本轮生效 */
  }
}

let settings = loadSettings();
const gesture = createGestureDetector({
  threshold: SENSITIVITY[settings.sensitivity].threshold,
});

/* ------------------------------------------------------------------ */
/* 运行状态                                                            */
/* ------------------------------------------------------------------ */

// idle：未开始或已结束；ready：已开始，等待第一次向上推
// running：计时中；paused：已暂停（phase 为 null 表示从准备阶段暂停）
let status = 'idle';
let phase = null; // 'inhale' | 'exhale' | null
let phases = []; // 已结束的阶段
let phaseBaseMs = 0; // 当前阶段在本次启动前已累计的毫秒数（暂停时冻结）
let phaseRunStart = null; // 当前阶段本次启动的 performance.now() 时间点
let lastPhases = []; // 上一次完整练习（兼容旧版快照与持久化）
let records = loadRecords(); // 历史最高纪录：最长一次吸气 / 最长一次呼气
let historyList = loadHistory(); // 最近 7 次完整练习（最新在前）
let selectedHistoryId = null; // 统计页当前查看：__live__ 或历史记录 id
let testMode = false; // 测试模式：不写纪录、历史、最高纪录，也不自动保存
let restoredSavedAt = 0; // 旧版 ended 快照时间，用于迁移成第一条历史记录

let sheetOpen = false;
let sheetHistoryPushed = false;
let resumeAfterStats = false; // 查看统计时临时暂停，关闭后自动继续
let lastFocusedBeforeSheet = null;
let activePointerId = null;
let wakeLock = null;
let wakeWanted = false;
let toastTimer = 0;
let lastStatsPaint = 0;
let lastBarMax = 0;
let lastAutosaveAt = 0;
let clearConfirmStep = 0; // 0 关闭；1–3 为三次确认
let longHapticPointer = null; // 触发吸气长震的手指
let longHapticUntil = 0; // 吸气长震预计结束时刻

/* ------------------------------------------------------------------ */
/* 震动与屏幕常亮                                                      */
/* ------------------------------------------------------------------ */

function haptic(kind) {
  if (!settings.haptics || !hapticsSupported) return;
  const pattern = HAPTIC_PATTERNS[kind];
  if (!pattern) return;

  // 吸气长震：记录触发它的手指；提前松手就立即停止，手不松则走满 320ms
  if (kind === 'inhale' && activePointerId !== null) {
    longHapticPointer = activePointerId;
    longHapticUntil = performance.now() + pattern[0];
  } else {
    longHapticPointer = null;
    longHapticUntil = 0;
  }

  if (nativeBridge && typeof nativeBridge.haptic === 'function') {
    try {
      nativeBridge.haptic(kind);
      return;
    } catch {
      /* 原生桥接异常时回退到浏览器震动 */
    }
  }

  try {
    navigator.vibrate(pattern);
  } catch {
    /* 某些浏览器会在无用户手势时拒绝震动，忽略即可 */
  }
}

function stopHapticOutput() {
  if (nativeBridge && typeof nativeBridge.stopHaptic === 'function') {
    try {
      nativeBridge.stopHaptic();
      return;
    } catch {
      /* 原生桥接异常时回退到浏览器停止 */
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(0);
    } catch {
      /* 忽略 */
    }
  }
}

function stopLongHapticIfNeeded(pointerId = null) {
  if (longHapticPointer === null) return;
  if (pointerId !== null && longHapticPointer !== pointerId) return;
  if (performance.now() < longHapticUntil) stopHapticOutput();
  longHapticPointer = null;
  longHapticUntil = 0;
}

async function acquireWakeLock() {
  if (!wakeWanted || document.hidden) return;

  if (nativeBridge && typeof nativeBridge.keepScreenOn === 'function') {
    try {
      nativeBridge.keepScreenOn(true);
    } catch {
      /* 忽略，继续尝试浏览器 Wake Lock */
    }
  }

  if (!('wakeLock' in navigator) || wakeLock) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    wakeLock = lock;
    lock.addEventListener('release', () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {
    wakeLock = null;
  }
}

function releaseWakeLock() {
  if (nativeBridge && typeof nativeBridge.keepScreenOn === 'function') {
    try {
      nativeBridge.keepScreenOn(false);
    } catch {
      /* 忽略 */
    }
  }

  const lock = wakeLock;
  wakeLock = null;
  if (!lock) return;
  try {
    const result = lock.release();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    /* 已释放则忽略 */
  }
}

/* ------------------------------------------------------------------ */
/* 计时与统计上下文                                                    */
/* ------------------------------------------------------------------ */

function currentElapsedMs(now = performance.now()) {
  if (!phase) return 0;
  const running = phaseRunStart != null ? Math.max(0, now - phaseRunStart) : 0;
  return Math.max(0, phaseBaseMs + running);
}

function liveStatsContext(now = performance.now()) {
  const elapsed = currentElapsedMs(now);
  const list = buildDisplayPhases(phases, phase, elapsed);
  const liveIndex = phase ? list.length - 1 : -1;
  // 进行中的呼气还没有结束，不把当前轮算进「完整轮次 / 平均每轮」
  const stats = computeStats(list, { liveIndex });
  const prefix = testMode ? '测试' : '本次';
  let kicker = `${prefix} · 准备`;
  if (status === 'running') kicker = `${prefix} · 进行中`;
  else if (status === 'paused') kicker = `${prefix} · 已暂停`;
  return {
    phases: list,
    stats,
    liveIndex,
    isRunning: status === 'running',
    mode: 'live',
    selectedId: STATS_LIVE_ID,
    kicker,
  };
}

function resolveStatsSelection() {
  const live = status !== 'idle';
  if (selectedHistoryId === STATS_LIVE_ID) {
    if (live) return STATS_LIVE_ID;
    selectedHistoryId = null;
  }
  if (selectedHistoryId && historyList.some((h) => h.id === selectedHistoryId)) {
    return selectedHistoryId;
  }
  if (live) {
    selectedHistoryId = STATS_LIVE_ID;
    return STATS_LIVE_ID;
  }
  selectedHistoryId = historyList[0] ? historyList[0].id : null;
  return selectedHistoryId;
}

function getStatsView(now = performance.now()) {
  const selection = resolveStatsSelection();
  if (selection === STATS_LIVE_ID && status !== 'idle') {
    return liveStatsContext(now);
  }
  const entry = selection ? historyList.find((h) => h.id === selection) : null;
  if (entry) {
    const list = entry.phases.map((p) => ({ type: p.type, durationMs: p.durationMs }));
    return {
      phases: list,
      stats: computeStats(list),
      liveIndex: -1,
      isRunning: false,
      mode: 'history',
      selectedId: entry.id,
      entry,
      kicker: `已完成 · ${formatHistoryDateTime(entry.completedAt)}`,
    };
  }
  return {
    phases: [],
    stats: computeStats([]),
    liveIndex: -1,
    isRunning: false,
    mode: 'empty',
    selectedId: null,
    kicker: '暂无记录',
  };
}

/* ------------------------------------------------------------------ */
/* 界面渲染：主屏                                                      */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 最高纪录：最长一次吸气 / 最长一次呼气（跨练习保存在本机）           */
/* ------------------------------------------------------------------ */

function loadRecords() {
  const fallback = { inhaleMs: 0, exhaleMs: 0 };
  try {
    const raw = JSON.parse(localStorage.getItem(RECORDS_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return fallback;
    return {
      inhaleMs: Math.max(0, Number(raw.inhaleMs) || 0),
      exhaleMs: Math.max(0, Number(raw.exhaleMs) || 0),
    };
  } catch {
    return fallback;
  }
}

function saveRecords() {
  try {
    localStorage.setItem(RECORDS_KEY, JSON.stringify(records));
  } catch {
    /* 存储不可用时仅保留内存纪录 */
  }
}

function syncRecordsWithPhases(list) {
  if (testMode) return;
  let changed = false;
  if (Array.isArray(list)) {
    for (const p of list) {
      if (!p) continue;
      const duration = Math.max(0, Number(p.durationMs) || 0);
      if (p.type === 'inhale' && duration > records.inhaleMs) {
        records.inhaleMs = duration;
        changed = true;
      } else if (p.type === 'exhale' && duration > records.exhaleMs) {
        records.exhaleMs = duration;
        changed = true;
      }
    }
  }
  if (changed) saveRecords();
}

function knownPhasesNow(now = performance.now()) {
  if (status === 'idle') return lastPhases;
  return buildDisplayPhases(phases, phase, currentElapsedMs(now));
}

// 底部两区显示最高纪录；进行中的阶段超过旧纪录时实时增长，结束后正式写入
function updateRecordDisplay(now = performance.now()) {
  let inhaleMs = records.inhaleMs;
  let exhaleMs = records.exhaleMs;
  if (!testMode) {
    if (phase === 'inhale') inhaleMs = Math.max(inhaleMs, currentElapsedMs(now));
    if (phase === 'exhale') exhaleMs = Math.max(exhaleMs, currentElapsedMs(now));
  }

  const inhaleText = formatSeconds(inhaleMs);
  const exhaleText = formatSeconds(exhaleMs);
  if (recordInhale.textContent !== inhaleText) recordInhale.textContent = inhaleText;
  if (recordExhale.textContent !== exhaleText) recordExhale.textContent = exhaleText;

  // 三位数纪录（如 100.4 秒）自动收小一号，避免窄屏两栏相碰
  const inWide = inhaleText.length >= 5;
  const exWide = exhaleText.length >= 5;
  if (recordInhale.classList.contains('is-wide') !== inWide) {
    recordInhale.classList.toggle('is-wide', inWide);
  }
  if (recordExhale.classList.contains('is-wide') !== exWide) {
    recordExhale.classList.toggle('is-wide', exWide);
  }
}

function clearMeters() {
  meterInhale.style.transform = 'scaleX(0)';
  meterExhale.style.transform = 'scaleX(0)';
}

function updateMeters() {
  let inhaleProgress = 0;
  let exhaleProgress = 0;
  if (activePointerId !== null && (status === 'ready' || status === 'running')) {
    const { dy } = gesture.pull();
    const threshold = gesture.getThreshold();
    const target = status === 'ready' ? 'inhale' : phase === 'inhale' ? 'exhale' : 'inhale';
    if (target === 'inhale') {
      inhaleProgress = Math.min(1, Math.max(0, -dy / threshold));
    } else {
      exhaleProgress = Math.min(1, Math.max(0, dy / threshold));
    }
  }
  meterInhale.style.transform = `scaleX(${inhaleProgress.toFixed(3)})`;
  meterExhale.style.transform = `scaleX(${exhaleProgress.toFixed(3)})`;
}

function updateClockAndTimer(now = performance.now()) {
  const elapsed = phase ? currentElapsedMs(now) : 0;
  const value = formatSeconds(elapsed);
  if (phaseValue.textContent !== value) {
    phaseValue.textContent = value;
    phaseValue.classList.toggle('is-wide', value.length >= 5);
  }

  let total = elapsed;
  for (const p of phases) total += p.durationMs;
  const clock = formatClock(total);
  if (totalClock.textContent !== clock) totalClock.textContent = clock;
  updateRecordDisplay(now);
}

function renderShell() {
  app.dataset.status = status;
  app.dataset.phase = phase || 'none';

  const isIdle = status === 'idle';
  // 三键同字号，只用明暗区分：空闲时「开始」最亮，「测试 / 统计」变暗；
  // 开始后「暂停 / 继续」最亮，「结束」普通亮度，「统计」保持变暗（仍可点）
  btnMain.textContent = isIdle ? '开始' : '结束';
  btnMain.classList.toggle('is-focus', isIdle);
  btnMain.classList.remove('is-dim');

  if (isIdle) {
    // 未开始时中间按钮作为「测试」入口，不额外占用位置
    btnPause.textContent = '测试';
    btnPause.disabled = false;
    btnPause.classList.remove('is-focus');
    btnPause.classList.add('is-dim');
  } else {
    btnPause.textContent = status === 'paused' ? '继续' : '暂停';
    btnPause.disabled = false;
    btnPause.classList.add('is-focus');
    btnPause.classList.remove('is-dim');
  }

  btnStats.classList.remove('is-focus');
  btnStats.classList.add('is-dim');
  if (overlineEl) {
    overlineEl.textContent = testMode && !isIdle ? '测试模式 · 不计入记录' : 'YIXI · BREATH TIMER';
  }
  if (metaBrandEl) {
    metaBrandEl.textContent = testMode && !isIdle ? '测试' : '一息';
  }

  let name = '一息';
  let note = '按「开始」，中部上推吸气、下滑呼气';
  if (status === 'ready') {
    name = '准备';
    note = '在中部向上轻推 · 开始吸气';
  } else if (status === 'running' && phase === 'inhale') {
    name = '吸气';
    note = '在中部向下滑 · 切换为呼气';
  } else if (status === 'running' && phase === 'exhale') {
    name = '呼气';
    note = '在中部向上推 · 切换为吸气';
  } else if (status === 'paused') {
    name = '已暂停';
    note = phase ? '点「继续」接着计时' : '点「继续」后向上推吸气';
  }

  phaseName.textContent = name;
  statusNote.textContent = note;
  updateClockAndTimer(performance.now());
  if (isIdle || status === 'paused') clearMeters();
}

/* ------------------------------------------------------------------ */
/* 界面渲染：统计面板                                                  */
/* ------------------------------------------------------------------ */

function phaseLineMarkup(type, entry, options) {
  const { maxMs, liveIndex, isRunning, waitingForExhale } = options;
  const label = type === 'inhale' ? '吸气' : '呼气';
  const isCurrent = !!entry && entry.index === liveIndex;
  const classes = ['phase-line', type];
  if (isCurrent) classes.push(isRunning ? 'is-live' : 'is-current');
  if (!entry) classes.push('is-empty');

  const ms = entry ? Math.max(0, Math.round(entry.durationMs)) : 0;
  const width =
    entry && maxMs > 0
      ? Math.min(100, (entry.durationMs / maxMs) * 100).toFixed(2)
      : '0';

  let durationMarkup;
  if (entry) {
    durationMarkup = `<span class="phase-dur"><b class="dur-val"${
      isCurrent ? ' data-live-value' : ''
    }>${formatSeconds(entry.durationMs)}</b><span class="dur-unit">秒</span></span>`;
  } else {
    const placeholder = waitingForExhale ? '等待' : '—';
    durationMarkup = `<span class="phase-dur"><span class="dur-empty">${placeholder}</span></span>`;
  }

  return `<div class="${classes.join(' ')}"${
    isCurrent ? ` data-live-line="${type}"` : ''
  }>
    <span class="phase-tag">${label}</span>
    ${durationMarkup}
    <span class="bar" aria-hidden="true"><i data-ms="${ms}" style="width:${width}%"></i></span>
  </div>`;
}

function buildStatsMarkup(ctx) {
  const { stats, liveIndex, isRunning } = ctx;

  if (stats.phases.length === 0) {
    return `<div class="empty">
      <div class="empty-mark" aria-hidden="true"><span></span><span></span><span></span></div>
      <p class="empty-title">还没有呼吸记录</p>
      <p class="empty-desc">开始后，向上推吸气、向下滑呼气。<br>每一次呼吸的长度和每分钟次数，会记在这里。</p>
    </div>`;
  }

  const maxMs = stats.maxPhaseMs;
  const rows = stats.rounds
    .map((round, roundIndex) => {
      const inhaleIsLive =
        !!round.inhale && round.inhale.index === liveIndex;
      const inhaleLine = phaseLineMarkup('inhale', round.inhale, {
        maxMs,
        liveIndex,
        isRunning,
        waitingForExhale: false,
      });
      const exhaleLine = phaseLineMarkup('exhale', round.exhale, {
        maxMs,
        liveIndex,
        isRunning,
        waitingForExhale: inhaleIsLive && isRunning,
      });
      return `<li class="round-row">
        <span class="round-index" aria-hidden="true">${String(roundIndex + 1).padStart(2, '0')}</span>
        <div class="round-phases">${inhaleLine}${exhaleLine}</div>
      </li>`;
    })
    .join('');

  return `<div class="rate-grid">
      <div class="rate-card inhale">
        <div class="rate-label"><i class="swatch" aria-hidden="true"></i><span>吸气频率</span></div>
        <span class="rate-num" id="statInRate">${formatRate(stats.inhalePerMin)}</span>
        <div class="rate-unit">次 / 分</div>
        <div class="rate-sub">共 <span class="num-b" id="statInCount">${stats.inhaleCount}</span> 次 · 平均 <span class="num-b" id="statInAvg">${formatSeconds(stats.avgInhaleMs)}</span> 秒</div>
      </div>
      <div class="rate-card exhale">
        <div class="rate-label"><i class="swatch" aria-hidden="true"></i><span>呼气频率</span></div>
        <span class="rate-num" id="statExRate">${formatRate(stats.exhalePerMin)}</span>
        <div class="rate-unit">次 / 分</div>
        <div class="rate-sub">共 <span class="num-b" id="statExCount">${stats.exhaleCount}</span> 次 · 平均 <span class="num-b" id="statExAvg">${formatSeconds(stats.avgExhaleMs)}</span> 秒</div>
      </div>
    </div>
    <p class="rate-note">频率按实际有效时长折算，暂停与准备时间不计入。</p>
    <div class="substats">
      <div class="substat">
        <span class="substat-label">本次时长</span>
        <span class="substat-value" id="statTotal">${formatClock(stats.totalMs)}</span>
      </div>
      <div class="substat">
        <span class="substat-label">完整轮次</span>
        <span class="substat-value"><span id="statRounds">${stats.completeRounds}</span><span class="cjk">轮</span></span>
      </div>
      <div class="substat">
        <span class="substat-label">平均每轮</span>
        <span class="substat-value"><span id="statCycle">${formatSeconds(stats.avgCycleMs)}</span><span class="cjk">秒</span></span>
      </div>
    </div>
    <div class="detail-head">
      <h3 class="section-title">逐次明细</h3>
      <span class="detail-legend">每次吸气 / 呼气时长</span>
    </div>
    <ol class="round-list">${rows}</ol>`;
}

function buildSettingsMarkup() {
  const current = settings.sensitivity;
  const segments = Object.entries(SENSITIVITY)
    .map(([key, value]) => {
      const on = key === current;
      return `<button class="seg-btn${on ? ' is-on' : ''}" type="button" role="radio" aria-checked="${on}" data-sens="${key}">${value.label}</button>`;
    })
    .join('');

  const disabledAttr = hapticsSupported ? '' : ' disabled';
  const note = hapticsSupported
    ? '吸气长震时松手即停，不松手则走满 0.32 秒；呼气三下短震总时长同为 0.32 秒。开始后屏幕自动常亮，切到后台自动暂停。'
    : '当前浏览器不支持震动，请用 Android Chrome 打开并添加到主屏幕；手势与统计仍可正常使用。';

  return `<section class="settings" aria-label="提示设置">
    <h3 class="section-title">提示设置</h3>
    <div class="setting-row">
      <div class="setting-copy">
        <div class="setting-name" id="hapticName">震动反馈</div>
        <div class="setting-desc">吸气长震 0.32 秒 · 呼气三下短震 0.32 秒</div>
      </div>
      <button class="switch" id="toggleHaptics" type="button" role="switch" aria-checked="${settings.haptics}" aria-labelledby="hapticName"${disabledAttr}><span class="switch-knob"></span></button>
    </div>
    <div class="setting-row is-stack">
      <div class="setting-copy">
        <div class="setting-name" id="sensName">手势灵敏度</div>
        <div class="setting-desc" id="sensDesc">${SENSITIVITY[current].hint}</div>
      </div>
      <div class="segmented" role="radiogroup" aria-labelledby="sensName">${segments}</div>
    </div>
    <p class="setting-note">${note}</p>
    <div class="danger-zone">
      <div class="setting-copy">
        <div class="setting-name">清除数据</div>
        <div class="setting-desc">最高纪录、最近 7 次记录与设置将归零，需三次确认</div>
      </div>
      <button class="clear-btn" id="clearDataBtn" type="button">清除</button>
    </div>
    <p class="sheet-foot">YIXI · BREATH TIMER · V${APP_VERSION}</p>
    <p class="sheet-credit">三生万物荣誉出品。</p>
  </section>`;
}

function buildHistoryStrip(ctx) {
  const live = status !== 'idle';
  const chips = [];
  // 从左到右：较早 → 最新；当前 / 最新一次固定在最右，往前（向左）回顾，同时最多 7 个
  const visibleHistory = live ? historyList.slice(0, HISTORY_LIMIT - 1) : historyList;
  for (const entry of [...visibleHistory].reverse()) {
    const selected = ctx.selectedId === entry.id;
    const full = formatHistoryDateTime(entry.completedAt);
    chips.push(`<button class="hist-chip${selected ? ' is-on' : ''}" type="button" role="tab" aria-selected="${selected}" data-hist-id="${entry.id}" title="${full}"><span class="hist-top">${formatHistoryDate(entry.completedAt)}</span><span class="hist-bottom">${formatHistoryTime(entry.completedAt)}</span></button>`);
  }
  if (live) {
    const selected = ctx.selectedId === STATS_LIVE_ID;
    const top = testMode ? '测试' : '本次';
    let bottom = '进行中';
    if (testMode) bottom = '不计入';
    else if (status === 'paused') bottom = '已暂停';
    else if (status === 'ready') bottom = '准备';
    chips.push(`<button class="hist-chip is-live${selected ? ' is-on' : ''}" type="button" role="tab" aria-selected="${selected}" data-hist-id="${STATS_LIVE_ID}"><span class="hist-top">${top}</span><span class="hist-bottom">${bottom}</span></button>`);
  }
  return chips.join('');
}

function renderStatsSheet({ preserveScroll = false } = {}) {
  const previousScroll = preserveScroll ? sheetScroll.scrollTop : 0;
  const ctx = getStatsView();
  statsKicker.textContent = ctx.kicker;
  const strip = buildHistoryStrip(ctx);
  historyBarEl.innerHTML = strip;
  historyBarEl.hidden = !strip;
  // 让当前选中的记录按钮保持在可见区域（横向滚动条）
  const activeChip = historyBarEl.querySelector('.hist-chip.is-on');
  if (activeChip) {
    const target = activeChip.offsetLeft - (historyBarEl.clientWidth - activeChip.offsetWidth) / 2;
    historyBarEl.scrollLeft = Math.max(0, target);
  }
  statsContent.innerHTML = buildStatsMarkup(ctx) + buildSettingsMarkup();
  sheetScroll.scrollTop = previousScroll;
  lastBarMax = ctx.stats.maxPhaseMs;
  lastStatsPaint = performance.now();
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el && el.textContent !== text) el.textContent = text;
}

function updateStatsLive(now = performance.now()) {
  const ctx = getStatsView(now);
  // 只有当前查看「本次 / 测试」时才做实时刷新；查看历史记录保持静态
  if (ctx.mode !== 'live' || ctx.liveIndex < 0) return;
  const { stats } = ctx;
  if (!stats.rounds.length) return;

  setText('statInRate', formatRate(stats.inhalePerMin));
  setText('statExRate', formatRate(stats.exhalePerMin));
  setText('statInCount', String(stats.inhaleCount));
  setText('statExCount', String(stats.exhaleCount));
  setText('statInAvg', formatSeconds(stats.avgInhaleMs));
  setText('statExAvg', formatSeconds(stats.avgExhaleMs));
  setText('statTotal', formatClock(stats.totalMs));
  setText('statRounds', String(stats.completeRounds));
  setText('statCycle', formatSeconds(stats.avgCycleMs));

  const liveLine = statsContent.querySelector('[data-live-line]');
  if (!liveLine || ctx.liveIndex < 0) return;
  const livePhase = ctx.phases[ctx.liveIndex];
  if (!livePhase) return;

  const valueEl = liveLine.querySelector('[data-live-value]');
  if (valueEl) {
    const value = formatSeconds(livePhase.durationMs);
    if (valueEl.textContent !== value) valueEl.textContent = value;
  }

  const barFill = liveLine.querySelector('.bar i');
  if (!barFill) return;
  barFill.dataset.ms = String(Math.max(0, Math.round(livePhase.durationMs)));

  const maxChanged = Math.abs(stats.maxPhaseMs - lastBarMax) >= 1;
  if (maxChanged) {
    lastBarMax = stats.maxPhaseMs;
    statsContent.querySelectorAll('.bar i[data-ms]').forEach((el) => {
      const ms = Number(el.dataset.ms) || 0;
      const width =
        stats.maxPhaseMs > 0
          ? Math.min(100, (ms / stats.maxPhaseMs) * 100).toFixed(2)
          : '0';
      el.style.width = `${width}%`;
    });
    return;
  }

  const liveWidth =
    stats.maxPhaseMs > 0
      ? Math.min(100, (livePhase.durationMs / stats.maxPhaseMs) * 100).toFixed(2)
      : '0';
  barFill.style.width = `${liveWidth}%`;
}

/* ------------------------------------------------------------------ */
/* 统计面板开关                                                        */
/* ------------------------------------------------------------------ */

function hideToast() {
  clearTimeout(toastTimer);
  toastEl.classList.remove('is-on');
}

function showToast(text, duration = 2400) {
  toastEl.textContent = text;
  toastEl.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('is-on'), duration);
}

function openStats() {
  if (sheetOpen) return;

  // 打开面板前结束正在进行的拖动，避免手指状态残留
  if (activePointerId !== null) {
    const id = activePointerId;
    stopLongHapticIfNeeded();
    activePointerId = null;
    try {
      if (swipeZone.hasPointerCapture(id)) swipeZone.releasePointerCapture(id);
    } catch {
      /* 忽略 */
    }
    gesture.up();
    swipeZone.classList.remove('is-dragging');
  } else {
    stopLongHapticIfNeeded();
  }
  clearMeters();
  hideToast();

  // 计时中查看统计：先暂停，避免看统计的时间被算进吸气或呼气；关闭后自动继续
  resumeAfterStats = false;
  if (status === 'running') {
    pauseSession({ auto: true });
    resumeAfterStats = true;
  }

  // 每次打开统计默认看本次 / 测试；空闲时默认看最近一次完成记录
  selectedHistoryId =
    status !== 'idle' ? STATS_LIVE_ID : historyList[0] ? historyList[0].id : null;

  lastFocusedBeforeSheet =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  sheetOpen = true;
  renderStatsSheet();
  statsSheet.classList.add('is-open');
  statsSheet.setAttribute('aria-hidden', 'false');
  topbar.inert = true;
  stage.inert = true;

  if (!(history.state && history.state.yixiSheet)) {
    try {
      history.pushState({ yixiSheet: true }, '');
      sheetHistoryPushed = true;
    } catch {
      sheetHistoryPushed = false;
    }
  } else {
    sheetHistoryPushed = false;
  }

  requestAnimationFrame(() => {
    try {
      btnCloseStats.focus({ preventScroll: true });
    } catch {
      /* 忽略 */
    }
  });
}

function closeStats({ fromPop = false } = {}) {
  if (!sheetOpen) return;
  closeClearConfirm({ restoreFocus: false });
  sheetOpen = false;
  statsSheet.classList.remove('is-open');
  statsSheet.setAttribute('aria-hidden', 'true');
  topbar.inert = false;
  stage.inert = false;

  const shouldGoBack =
    !fromPop && sheetHistoryPushed && history.state && history.state.yixiSheet;
  sheetHistoryPushed = false;
  if (shouldGoBack) {
    try {
      history.back();
    } catch {
      /* 忽略 */
    }
  }

  const shouldResume =
    resumeAfterStats && status === 'paused' && phase !== null;
  resumeAfterStats = false;
  if (shouldResume) resumeSession();

  const target =
    lastFocusedBeforeSheet && document.contains(lastFocusedBeforeSheet)
      ? lastFocusedBeforeSheet
      : btnStats;
  requestAnimationFrame(() => {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* 忽略 */
    }
  });
}

/* ------------------------------------------------------------------ */
/* 清除数据：三次确认                                                  */
/* ------------------------------------------------------------------ */

function renderClearConfirm() {
  const cfg = CLEAR_STEPS[clearConfirmStep];
  if (!cfg) return;
  confirmStepEl.textContent = cfg.step;
  confirmTitleEl.textContent = cfg.title;
  confirmDescEl.textContent = cfg.desc;
  btnConfirmOk.textContent = cfg.ok;
  btnConfirmOk.classList.toggle('is-final', cfg.final);
}

function setConfirmBackgroundInert(inert) {
  sheetScroll.inert = inert;
  historyBarEl.inert = inert;
  if (sheetHeadEl) sheetHeadEl.inert = inert;
}

function focusElement(el) {
  if (!el) return;
  requestAnimationFrame(() => {
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* 忽略 */
    }
  });
}

function openClearConfirm() {
  if (!sheetOpen) return;
  clearConfirmStep = 1;
  renderClearConfirm();
  clearConfirm.classList.add('is-open');
  clearConfirm.setAttribute('aria-hidden', 'false');
  setConfirmBackgroundInert(true);
  // 每次弹出都把焦点放在「取消」，连点也不会误触确认
  focusElement(btnConfirmCancel);
}

function closeClearConfirm({ restoreFocus = true } = {}) {
  if (!clearConfirmStep) return;
  clearConfirmStep = 0;
  clearConfirm.classList.remove('is-open');
  clearConfirm.setAttribute('aria-hidden', 'true');
  setConfirmBackgroundInert(false);
  if (restoreFocus) focusElement(document.getElementById('clearDataBtn'));
}

function advanceClearConfirm() {
  if (!clearConfirmStep) return;
  if (clearConfirmStep < 3) {
    clearConfirmStep += 1;
    renderClearConfirm();
    // 确认按钮会切换文案，焦点回到「取消」，需要重新点选确认才能继续
    focusElement(btnConfirmCancel);
    return;
  }
  clearAllData();
}

function clearAllData() {
  clearConfirmStep = 0;
  clearConfirm.classList.remove('is-open');
  clearConfirm.setAttribute('aria-hidden', 'true');
  setConfirmBackgroundInert(false);

  // 停止震动与屏幕常亮
  stopLongHapticIfNeeded();
  wakeWanted = false;
  releaseWakeLock();

  // 归零所有内存状态
  status = 'idle';
  phase = null;
  phases = [];
  phaseBaseMs = 0;
  phaseRunStart = null;
  lastPhases = [];
  records = { inhaleMs: 0, exhaleMs: 0 };
  historyList = [];
  selectedHistoryId = null;
  testMode = false;
  restoredSavedAt = 0;
  settings = { ...DEFAULT_SETTINGS };
  gesture.reset();
  gesture.setThreshold(SENSITIVITY[settings.sensitivity].threshold);
  activePointerId = null;
  swipeZone.classList.remove('is-dragging');
  clearMeters();
  resumeAfterStats = false;

  // 清除本机保存的练习、最高纪录与设置
  try {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(RECORDS_KEY);
    localStorage.removeItem(HISTORY_KEY);
    localStorage.removeItem(SETTINGS_KEY);
  } catch {
    /* 存储不可用时仅保留内存归零 */
  }

  if (sheetOpen) closeStats();
  renderShell();
  window.setTimeout(() => showToast('所有数据已清除', 2600), 230);
}

/* ------------------------------------------------------------------ */
/* 状态迁移                                                            */
/* ------------------------------------------------------------------ */

function startSession() {
  if (status !== 'idle') return;
  testMode = false;
  selectedHistoryId = null;
  status = 'ready';
  phase = null;
  phases = [];
  phaseBaseMs = 0;
  phaseRunStart = null;
  activePointerId = null;
  gesture.reset();
  clearMeters();
  swipeZone.classList.remove('is-dragging');
  wakeWanted = true;
  acquireWakeLock();
  haptic('tap');
  persistSession();
  renderShell();
}

function startTestSession() {
  if (status !== 'idle') return;
  testMode = true; // 测试模式只存在内存里，不写纪录、历史或本地快照
  status = 'ready';
  phase = null;
  phases = [];
  phaseBaseMs = 0;
  phaseRunStart = null;
  activePointerId = null;
  gesture.reset();
  clearMeters();
  swipeZone.classList.remove('is-dragging');
  wakeWanted = true;
  acquireWakeLock();
  haptic('tap');
  renderShell();
  showToast('测试模式：结束后不计入记录', 2200);
}

function pauseSession({ auto = false } = {}) {
  if (status === 'running') {
    phaseBaseMs = currentElapsedMs();
    phaseRunStart = null;
    status = 'paused';
  } else if (status === 'ready') {
    status = 'paused';
  } else {
    return;
  }

  wakeWanted = false;
  releaseWakeLock();
  stopLongHapticIfNeeded();
  if (activePointerId !== null) {
    const id = activePointerId;
    activePointerId = null;
    try {
      if (swipeZone.hasPointerCapture(id)) swipeZone.releasePointerCapture(id);
    } catch {
      /* 忽略 */
    }
  }
  gesture.up();
  swipeZone.classList.remove('is-dragging');
  clearMeters();
  syncRecordsWithPhases(buildDisplayPhases(phases, phase, phaseBaseMs));

  if (!auto) haptic('tap');
  persistSession();
  renderShell();
  if (sheetOpen) renderStatsSheet({ preserveScroll: true });
}

function resumeSession() {
  if (status !== 'paused') return;
  if (phase) {
    status = 'running';
    phaseRunStart = performance.now();
  } else {
    status = 'ready';
  }
  wakeWanted = true;
  acquireWakeLock();
  haptic('tap');
  persistSession();
  renderShell();
  if (sheetOpen) renderStatsSheet({ preserveScroll: true });
}

function finishSession() {
  if (status === 'idle') return;

  // 测试结束：丢弃本次数据，不改动最高纪录、历史记录或上次练习
  if (testMode) {
    status = 'idle';
    phase = null;
    phases = [];
    phaseBaseMs = 0;
    phaseRunStart = null;
    activePointerId = null;
    gesture.reset();
    clearMeters();
    swipeZone.classList.remove('is-dragging');
    wakeWanted = false;
    releaseWakeLock();
    haptic('tap');
    testMode = false;
    selectedHistoryId = null;
    renderShell();
    showToast('测试结束，未计入记录', 2600);
    return;
  }

  if (phase) {
    phases.push({
      type: phase,
      durationMs: Math.max(0, currentElapsedMs()),
    });
  }
  const completedAt = Date.now();
  if (phases.length > 0) {
    syncRecordsWithPhases(phases);
    lastPhases = phases.map((p) => ({ ...p }));
    addHistoryEntry(completedAt, lastPhases);
  } else {
    // 没有呼吸就结束：不新增历史记录，保留最近一次结果
    lastPhases = historyList[0] ? historyList[0].phases.map((p) => ({ ...p })) : [];
  }

  status = 'idle';
  phase = null;
  phases = [];
  phaseBaseMs = 0;
  phaseRunStart = null;
  activePointerId = null;
  gesture.reset();
  clearMeters();
  swipeZone.classList.remove('is-dragging');

  wakeWanted = false;
  releaseWakeLock();
  haptic('tap');
  persistSession();
  renderShell();
  openStats();
}

function handleDirection(direction) {
  const result = resolveGesture(status, phase, direction);
  if (!result) return false;

  const now = performance.now();
  if (result.action === 'start') {
    status = 'running';
    phase = 'inhale';
    phaseBaseMs = 0;
    phaseRunStart = now;
  } else {
    if (phase) {
      phases.push({
        type: phase,
        durationMs: Math.max(0, currentElapsedMs(now)),
      });
    }
    phase = result.phase;
    phaseBaseMs = 0;
    phaseRunStart = now;
    status = 'running';
  }

  syncRecordsWithPhases(knownPhasesNow(now));
  haptic(phase);
  clearMeters();
  lastAutosaveAt = now;
  persistSession();
  renderShell();
  if (sheetOpen) renderStatsSheet({ preserveScroll: true });
  return true;
}

/* ------------------------------------------------------------------ */
/* 本地存储：刷新或误关后恢复                                          */
/* ------------------------------------------------------------------ */

function sanitizePhases(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const p of input) {
    if (!p || (p.type !== 'inhale' && p.type !== 'exhale')) continue;
    const duration = Number(p.durationMs);
    if (!Number.isFinite(duration) || duration < 0) continue;
    out.push({ type: p.type, durationMs: duration });
  }
  return out;
}

function formatHistoryDate(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatHistoryTime(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatHistoryDateTime(ms) {
  return `${formatHistoryDate(ms)} ${formatHistoryTime(ms)}`;
}

function sanitizeHistoryItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cleanPhases = sanitizePhases(raw.phases);
  if (!cleanPhases.length) return null;
  const completedAt = Number(raw.completedAt);
  if (!Number.isFinite(completedAt) || completedAt <= 0) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `s-${Math.round(completedAt)}`,
    completedAt: Math.round(completedAt),
    phases: cleanPhases,
  };
}

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || 'null');
    if (!raw || raw.v !== 1 || !Array.isArray(raw.items)) return [];
    const out = [];
    for (const item of raw.items) {
      const clean = sanitizeHistoryItem(item);
      if (clean && !out.some((x) => x.id === clean.id)) out.push(clean);
      if (out.length >= HISTORY_LIMIT) break;
    }
    return out;
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify({ v: 1, items: historyList }));
  } catch {
    /* 存储不可用时仅保留内存历史 */
  }
}

function makeHistoryId(completedAt) {
  const base = `s-${completedAt}`;
  let id = base;
  let n = 1;
  while (historyList.some((h) => h.id === id)) {
    n += 1;
    id = `${base}-${n}`;
  }
  return id;
}

function addHistoryEntry(completedAt, list) {
  const cleanPhases = sanitizePhases(list);
  if (!cleanPhases.length) return null;
  const entry = { id: makeHistoryId(completedAt), completedAt, phases: cleanPhases };
  historyList = [entry, ...historyList].slice(0, HISTORY_LIMIT);
  saveHistory();
  return entry;
}

function seedHistoryFromLegacy(restored) {
  if (restored !== 'ended' || historyList.length > 0 || lastPhases.length === 0) return;
  const completedAt = restoredSavedAt > 0 ? restoredSavedAt : Date.now();
  const entry = {
    id: makeHistoryId(completedAt),
    completedAt,
    phases: lastPhases.map((p) => ({ ...p })),
  };
  historyList = [entry];
  saveHistory();
}

function persistSession() {
  if (testMode) return; // 测试模式不写入本地快照
  try {
    const snapshot = {
      v: 1,
      mode: status === 'idle' ? 'ended' : 'active',
      status,
      phase,
      phases: status === 'idle' ? lastPhases : phases,
      phaseElapsedMs: phase ? currentElapsedMs() : 0,
      savedAt: Date.now(),
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(snapshot));
  } catch {
    /* 存储不可用时仅保留内存状态 */
  }
}

function restoreSession() {
  let snapshot = null;
  try {
    snapshot = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
  } catch {
    return null;
  }
  if (!snapshot || snapshot.v !== 1) return null;

  if (snapshot.mode === 'ended') {
    lastPhases = sanitizePhases(snapshot.phases);
    restoredSavedAt = Number(snapshot.savedAt) || 0;
    return 'ended';
  }
  if (snapshot.mode !== 'active') return null;

  const savedPhase =
    snapshot.phase === 'inhale' || snapshot.phase === 'exhale' ? snapshot.phase : null;
  const savedPhases = sanitizePhases(snapshot.phases);

  if (savedPhase) {
    // 应用关闭期间不可能继续呼吸，一律恢复为暂停，由用户点「继续」
    phases = savedPhases;
    phase = savedPhase;
    phaseBaseMs = Math.max(0, Number(snapshot.phaseElapsedMs) || 0);
    phaseRunStart = null;
    status = 'paused';
    return 'restored-paused';
  }

  if (snapshot.status === 'ready' || snapshot.status === 'paused') {
    phases = savedPhases;
    phase = null;
    phaseBaseMs = 0;
    phaseRunStart = null;
    status = 'ready';
    wakeWanted = true;
    return 'restored-ready';
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 事件绑定：顶部按钮                                                  */
/* ------------------------------------------------------------------ */

btnMain.addEventListener('click', () => {
  if (status === 'idle') startSession();
  else finishSession();
});

btnPause.addEventListener('click', () => {
  if (status === 'idle') startTestSession();
  else if (status === 'ready' || status === 'running') pauseSession();
  else if (status === 'paused') resumeSession();
});

historyBarEl.addEventListener('click', (event) => {
  const btn = event.target instanceof Element ? event.target.closest('.hist-chip') : null;
  if (!btn) return;
  const id = btn.dataset ? btn.dataset.histId : null;
  if (!id || id === selectedHistoryId) return;
  if (id === STATS_LIVE_ID && status === 'idle') return;
  selectedHistoryId = id;
  haptic('tap');
  renderStatsSheet({ preserveScroll: false });
});

btnStats.addEventListener('click', openStats);
btnCloseStats.addEventListener('click', () => closeStats());
btnConfirmCancel.addEventListener('click', () => closeClearConfirm());
btnConfirmOk.addEventListener('click', advanceClearConfirm);
clearConfirm.addEventListener('click', (event) => {
  if (event.target === clearConfirm) closeClearConfirm();
});

/* ------------------------------------------------------------------ */
/* 事件绑定：统计面板内的设置                                          */
/* ------------------------------------------------------------------ */

statsContent.addEventListener('click', (event) => {
  const target =
    event.target instanceof Element ? event.target.closest('button') : null;
  if (!target) return;

  if (target.id === 'clearDataBtn') {
    openClearConfirm();
    return;
  }

  if (target.id === 'toggleHaptics') {
    if (target.disabled) return;
    settings.haptics = !settings.haptics;
    target.setAttribute('aria-checked', String(settings.haptics));
    saveSettings();
    if (settings.haptics) haptic('tap');
    return;
  }

  const sensKey = target.dataset ? target.dataset.sens : null;
  if (sensKey && Object.prototype.hasOwnProperty.call(SENSITIVITY, sensKey)) {
    if (settings.sensitivity === sensKey) return;
    settings.sensitivity = sensKey;
    gesture.setThreshold(SENSITIVITY[sensKey].threshold);
    saveSettings();
    statsContent.querySelectorAll('.seg-btn').forEach((btn) => {
      const on = btn.dataset.sens === sensKey;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-checked', String(on));
    });
    const desc = document.getElementById('sensDesc');
    if (desc) desc.textContent = SENSITIVITY[sensKey].hint;
    haptic('tap');
  }
});

/* ------------------------------------------------------------------ */
/* 事件绑定：触控手势区                                                */
/* ------------------------------------------------------------------ */

swipeZone.addEventListener(
  'pointerdown',
  (event) => {
    if (sheetOpen) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (status !== 'ready' && status !== 'running') return;

    if (activePointerId !== null) {
      // 第二根手指不参与；若是主手指重新按下，说明上一次抬起事件丢失，先清理旧拖动
      if (!event.isPrimary) return;
      endPointer();
    }

    activePointerId = event.pointerId;
    try {
      swipeZone.setPointerCapture(event.pointerId);
    } catch {
      /* 某些内核不支持捕获，仍可依赖普通 pointermove */
    }
    gesture.down(event.clientX, event.clientY);
    swipeZone.classList.add('is-dragging');
    updateMeters();

    if (event.cancelable) event.preventDefault();
  },
  { passive: false }
);

swipeZone.addEventListener(
  'pointermove',
  (event) => {
    if (event.pointerId !== activePointerId) return;
    if (status !== 'ready' && status !== 'running') return;

    const direction = gesture.move(event.clientX, event.clientY, performance.now());
    if (direction) handleDirection(direction);
    updateMeters();

    if (event.cancelable) event.preventDefault();
  },
  { passive: false }
);

function endPointer(event) {
  if (activePointerId === null) return;
  if (event && event.pointerId !== activePointerId) return;
  const id = activePointerId;
  stopLongHapticIfNeeded(id);
  activePointerId = null;
  try {
    if (swipeZone.hasPointerCapture(id)) swipeZone.releasePointerCapture(id);
  } catch {
    /* 忽略 */
  }
  gesture.up();
  swipeZone.classList.remove('is-dragging');
  clearMeters();
}

swipeZone.addEventListener('pointerup', endPointer);
swipeZone.addEventListener('pointercancel', endPointer);
swipeZone.addEventListener('lostpointercapture', (event) => {
  if (event.pointerId === activePointerId) endPointer(event);
});
window.addEventListener('blur', () => endPointer());

/* ------------------------------------------------------------------ */
/* 事件绑定：键盘（桌面调试与无障碍备用）                              */
/* ------------------------------------------------------------------ */

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && clearConfirmStep > 0) {
    event.preventDefault();
    closeClearConfirm();
    return;
  }
  if (event.key === 'Escape' && sheetOpen) {
    event.preventDefault();
    closeStats();
    return;
  }
  if (sheetOpen || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;

  const onButton = event.target instanceof Element && !!event.target.closest('button');
  if (event.key === 'ArrowUp') {
    if (handleDirection('up')) event.preventDefault();
  } else if (event.key === 'ArrowDown') {
    if (handleDirection('down')) event.preventDefault();
  } else if (event.code === 'Space' && !onButton) {
    event.preventDefault();
    if (status === 'ready' || status === 'running') pauseSession();
    else if (status === 'paused') resumeSession();
  }
});

/* ------------------------------------------------------------------ */
/* 事件绑定：前后台切换                                                */
/* ------------------------------------------------------------------ */

let autoPausedWhileHidden = false;

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (status === 'running') {
      pauseSession({ auto: true });
      autoPausedWhileHidden = true;
    } else {
      persistSession();
    }
    return;
  }

  if (wakeWanted) acquireWakeLock();
  if (autoPausedWhileHidden) {
    autoPausedWhileHidden = false;
    if (!sheetOpen) showToast('切到后台，已自动暂停');
  }
});

window.addEventListener('pagehide', () => {
  if (status === 'running') pauseSession({ auto: true });
  persistSession();
});

window.addEventListener('popstate', () => {
  if (sheetOpen) closeStats({ fromPop: true });
});

// Android 壳在 onPause / onResume 时调用，保证切后台立即冻结计时
window.__yixiAutoPause = () => {
  if (status === 'running') {
    pauseSession({ auto: true });
    autoPausedWhileHidden = true;
  } else {
    persistSession();
  }
};

window.__yixiResumeForeground = () => {
  if (wakeWanted) acquireWakeLock();
  if (autoPausedWhileHidden) {
    autoPausedWhileHidden = false;
    if (!sheetOpen) showToast('切到后台，已自动暂停');
  }
};

/* ------------------------------------------------------------------ */
/* 主循环与启动                                                        */
/* ------------------------------------------------------------------ */

function frame(now) {
  updateClockAndTimer(now);
  if (status === 'running' && now - lastAutosaveAt >= AUTOSAVE_INTERVAL) {
    lastAutosaveAt = now;
    persistSession();
  }
  if (sheetOpen && status !== 'idle' && now - lastStatsPaint >= STATS_PAINT_INTERVAL) {
    lastStatsPaint = now;
    updateStatsLive(now);
  }
  requestAnimationFrame(frame);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (!window.isSecureContext) return;
  // APK 内置资源无需 Service Worker；片段式 UA 标记由 Android 壳注入
  if (nativeBridge || /YixiAndroid/.test(navigator.userAgent)) return;
  const register = () => {
    navigator.serviceWorker
      .register(new URL('./sw.js', import.meta.url))
      .catch(() => {});
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

function init() {
  // 带面板历史状态刷新时，清理残留状态，避免返回键空跳一次
  if (history.state && history.state.yixiSheet) {
    try {
      history.replaceState(null, '');
    } catch {
      /* 忽略 */
    }
  }

  const restored = restoreSession();
  seedHistoryFromLegacy(restored);
  selectedHistoryId = null;
  syncRecordsWithPhases(knownPhasesNow());
  renderShell();
  if (wakeWanted) acquireWakeLock();
  if (restored === 'restored-paused') {
    setTimeout(() => showToast('已恢复上次练习，当前已暂停', 2600), 280);
  }

  lastAutosaveAt = performance.now();
  requestAnimationFrame(frame);
  registerServiceWorker();
}

init();
