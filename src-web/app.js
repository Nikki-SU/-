/**
 * 学习系统 · 前端入口
 * UI 只负责呈现与导航；学习流程状态机全部在 engine.js，这里不复制任何流程判断。
 */

import { parseCourse, LEVELS, findQuestion, countBlanks } from './parser.js';
import { shuffleWithSeed, newShuffleSeed } from './shuffle.js';
import * as engine from './engine.js';
import * as store from './fsstore.js';
import { DEMO_MARKDOWN } from './demo-content.js';
import { POPULATION_MARKDOWN } from './course-population.js';

const root = document.getElementById('app');

let course = null;
let state = null;
let courseKey = '';       // 当前课程标识（= 磁盘上的文件名前缀）
let courses = [];         // 数据目录里的全部课程
let pendingSettings = null;

/* ---------------- 全局设置：API Key 等独立于课程持久化 ---------------- */

/** 从 localStorage 读回全局设置到内存副本（启动 / 加载课程时调用）。 */
function loadGlobalSettings() {
  const g = store.readGlobalSettings();
  if (g) pendingSettings = { ...(pendingSettings || {}), ...g };
  return pendingSettings;
}

/** 旧存档迁移：全局还没有 Key 时，把该课程 state.settings 里的 Key 提升为全局设置。 */
function migrateSettingsFromState(saved) {
  const s = saved && saved.settings;
  if (!s || !s.apiKey) return;
  const g = store.readGlobalSettings();
  if (g && g.apiKey) return; // 全局已有 Key，始终以全局为准
  const migrated = {
    apiKey: s.apiKey,
    apiBase: (g && g.apiBase) || s.apiBase || engine.DEFAULT_SETTINGS.apiBase,
    model: (g && g.model) || s.model || engine.DEFAULT_SETTINGS.model,
  };
  const provider = (g && g.provider) || s.provider;
  if (provider) migrated.provider = provider;
  store.writeGlobalSettings(migrated);
  pendingSettings = { ...(pendingSettings || {}), ...migrated };
}

/** 把全局设置注入当前课程 state，保证换课程后判卷仍用同一份 Key。 */
function injectGlobalSettings() {
  loadGlobalSettings();
  if (!state || !pendingSettings) return;
  state.settings = { ...(state.settings || {}), ...pendingSettings };
}

/** 实际生效的设置：全局 > 当前课程 state > 默认值。 */
function effectiveSettings() {
  return {
    ...engine.DEFAULT_SETTINGS,
    ...(state ? state.settings : {}),
    ...(pendingSettings || {}),
    ...(store.readGlobalSettings() || {}),
  };
}

const ui = {
  view: 'question', // question | example | card | cards | gate | levelcleared | granddone | coursecleared | wrongEmpty
  sectionId: null,
  cardId: null,
  stage: 'chapters',
  entry: 'chapters',      // 左栏三入口：chapters | grand | wrong
  cardStep: 'learn',      // learn（图文+例子）| example（做例题）
  gate: null,
  exampleQ: null,
  reviewMode: false,
  reviewChapterIdx: null,
  feedback: null,
  noKeyNotice: false,
  answerDraft: '',
  selected: [],
  optionSeed: 1,          // 选项乱序种子：每进入一道题/每次重做都重新生成，顺序不固定
  multiTimer: null,
  advanceTimer: null,
  judging: false,
  settingsOpen: false,
  pendingTypeChange: false, // 题型开关变化后，做完当前题再生效（goNext 消费）
  debtNotice: false,        // 是否显示还债提示
  importOpen: false,
  coursesOpen: false,
  celebrate: false,
  celebrateTimer: null,   // 错题库清空彩带的收尾定时器，进入过场页时取消，避免重建 DOM 导致动画重播
  intro: null,            // 过场页：{ kind, title, subtitle, cta }，进入大检测/终极检测/下一集时短暂展示
  toast: null,
  chapterExpanded: false, // 章节列表两态：折叠只显示当前章，展开显示全部
  activeStageId: null,    // 流程条当前展开在 30%~70% 区的大节点
  activeSubId: null,      // 内容区当前显示的小节点
  sidebarOpen: false,     // 窄屏抽屉目录是否展开
  autoReadCardId: null,   // 已为其触发过自动朗读的卡片（避免重复触发）
};

/* ---------------- 工具 ---------------- */

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(url) {
  const u = String(url || '').trim();
  if (/^\s*javascript:/i.test(u)) return '';
  if (/^(https?:|data:image\/|\.\/|\/|[^:]+$)/i.test(u)) return u.replace(/"/g, '&quot;');
  return '';
}

/** 富文本：图片统一尺寸，文本转义防 XSS */
function rich(text) {
  let s = String(text || '');
  const imgs = [];
  const stash = (src) => {
    const safe = safeUrl(src);
    if (!safe) return '';
    return `\u0000IMG${imgs.push(safe) - 1}\u0000`;
  };
  s = s.replace(/<img\s+[^>]*?src\s*=\s*"([^"]*)"[^>]*>/gi, (m, src) => stash(src));
  s = s.replace(/<img\s+[^>]*?src\s*=\s*'([^']*)'[^>]*>/gi, (m, src) => stash(src));
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (m, alt, src) => stash(src));
  s = escapeHtml(s);
  s = s.replace(/\u0000IMG(\d+)\u0000/g, (m, i) => {
    const src = imgs[+i];
    return src ? `<img class="rich-img" src="${src}" loading="lazy" />` : '';
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\n/g, '<br>');
  return s;
}

function clearTimers() {
  if (ui.multiTimer) clearTimeout(ui.multiTimer);
  if (ui.advanceTimer) clearTimeout(ui.advanceTimer);
  ui.multiTimer = null;
  ui.advanceTimer = null;
}

/* ---------------- 知识点朗读（Web Speech API，逐行高亮） ---------------- */
// 朗读状态：token 用于让旧的异步回调失效；lines 为待朗读的行（纯文本），idx 为当前行。
const readState = {
  active: false,
  cardId: null,
  lines: [],
  idx: -1,
  token: 0,
  utter: null,
};

function clampRate(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.min(5, Math.max(0.5, n));
}

/** 把富文本拆成可朗读的纯文本行：去掉图片/标签/加粗符号，保留可读字句。 */
function speechLines(text) {
  return String(text || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')   // markdown 图片
    .replace(/<img[^>]*>/gi, ' ')             // html 图片
    .replace(/<br\s*\/?>/gi, '\n')            // 换行标签
    .replace(/<[^>]+>/g, '')                  // 其它标签
    .replace(/\*\*([^*]+)\*\*/g, '$1')        // 加粗
    .split(/\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** 停止朗读：撤销所有高亮、让旧回调失效。render=false 时不重绘（用于重绘前清理）。 */
function stopReading(doRender = false) {
  readState.token += 1;
  readState.active = false;
  readState.cardId = null;
  readState.idx = -1;
  readState.lines = [];
  if (readState.utter) {
    try { readState.utter.onend = null; readState.utter.onerror = null; } catch (e) {}
    readState.utter = null;
  }
  try { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); } catch (e) {}
  if (doRender) render();
}

/** 高亮当前朗读行（lines 里每一项带 domIndex，对应 .read-line[data-line]）。 */
function highlightReadLine(idx, scroll = true) {
  root.querySelectorAll('.read-line.reading').forEach((el) => el.classList.remove('reading'));
  const domIndex = readState.lines[idx] && readState.lines[idx].domIndex;
  if (domIndex == null) return;
  const el = root.querySelector(`.read-line[data-line="${domIndex}"]`);
  if (el) {
    el.classList.add('reading');
    if (scroll) { try { el.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
  }
}

/** 逐行朗读：一行结束再读下一行，自然衔接且能精确高亮当前行。 */
function speakLine(idx) {
  if (!readState.active) return;
  const myToken = readState.token;
  if (idx >= readState.lines.length) {
    // 全部读完，安静收尾（只改按钮文案，不整页重绘，避免打断滚动位置）
    readState.active = false;
    readState.idx = -1;
    readState.utter = null;
    root.querySelectorAll('.read-line.reading').forEach((el) => el.classList.remove('reading'));
    const btn = root.querySelector('[data-act="toggle-read"]');
    if (btn) { btn.innerHTML = '🔊 朗读本卡'; btn.title = '朗读本卡片'; btn.classList.remove('reading'); }
    return;
  }
  readState.idx = idx;
  highlightReadLine(idx);
  const u = new SpeechSynthesisUtterance(readState.lines[idx].text);
  u.lang = 'zh-CN';
  u.rate = clampRate(effectiveSettings().readRate);
  u.pitch = 1;
  u.onend = () => {
    if (!readState.active || myToken !== readState.token) return;
    speakLine(idx + 1);
  };
  u.onerror = () => {
    // 出错（含被 cancel）时不续读，避免用户跳过后又自动读下去
    if (!readState.active || myToken !== readState.token) return;
    speakLine(idx + 1);
  };
  readState.utter = u;
  try { window.speechSynthesis.speak(u); } catch (e) { /* 不支持则静默 */ }
}

/** 开始朗读当前知识卡片：从卡片的「图文+例子」正文取文本。 */
function startReading() {
  const s = effectiveSettings();
  if (s.readEnabled === false) return;
  if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
    showToast('当前浏览器不支持朗读', 'warn');
    return;
  }
  const lv = course && currentLevel();
  if (!lv) return;
  const card = lv.cards.find((c) => c.id === ui.cardId) || lv.cards[0];
  if (!card) return;
  const parts = splitCardContent(card.content);
  const rawLines = parts.learn.split(/\n+/);
  const lines = [];
  rawLines.forEach((raw, i) => {
    speechLines(raw).forEach((text) => lines.push({ text, domIndex: i }));
  });
  if (!lines.length) { showToast('本卡没有可朗读的文字'); return; }
  stopReading();
  readState.active = true;
  readState.cardId = card.id;
  readState.lines = lines;
  speakLine(0);
}

/** 重绘前同步朗读：离开卡片或换了卡片就停止（跳过即不再续读）。 */
function syncReadingBeforeRender() {
  if (readState.active && (ui.view !== 'card' || readState.cardId !== ui.cardId)) {
    stopReading(false);
  }
  if (ui.view !== 'card') ui.autoReadCardId = null;
}

/** 重绘后：若开启自动朗读且是「新展示」的卡片，自动开始朗读一次。 */
function maybeAutoRead() {
  if (ui.view !== 'card') return;
  const s = effectiveSettings();
  if (s.readEnabled === false || !s.readAuto) return;
  if (ui.autoReadCardId === ui.cardId) return;
  ui.autoReadCardId = ui.cardId;
  startReading();
}

/** 试听：用一段固定中文句子按当前倍速播放，供用户找到合适速度。 */
function playReadSample() {
  if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
    showToast('当前浏览器不支持朗读', 'warn');
    return;
  }
  const slider = document.getElementById('set-read-rate');
  const rate = clampRate(slider ? slider.value : effectiveSettings().readRate);
  try { window.speechSynthesis.cancel(); } catch (e) {}
  const u = new SpeechSynthesisUtterance('你好，这是一段朗读倍速试听。这是正常语速下的中文句子，你可以调节速度，找到最适合自己的朗读节奏。');
  u.lang = 'zh-CN';
  u.rate = rate;
  u.pitch = 1;
  try { window.speechSynthesis.speak(u); } catch (e) { showToast('试听播放失败', 'warn'); }
}

function showToast(msg, type = 'ok') {
  ui.toast = { msg, type };
  render();
  setTimeout(() => {
    if (ui.toast && ui.toast.msg === msg) {
      ui.toast = null;
      render();
    }
  }, 2200);
}

/**
 * 彩带动效。intensity: 'calm'（清空错题库）| 'boss'（大检测）| 'level'（进入下一集）
 * boss 用更多纸屑 + 长彩带 + 双侧火花，level 用上升式金色彩带。
 */
function confetti(intensity = 'calm') {
  const palette = {
    calm: ['#6366f1', '#22c55e', '#f59e0b', '#ec4899', '#38bdf8', '#a855f7'],
    boss: ['#e11d48', '#f59e0b', '#ef4444', '#f97316', '#fbbf24', '#dc2626'],
    level: ['#6366f1', '#22c55e', '#f59e0b', '#38bdf8', '#a855f7', '#14b8a6'],
  }[intensity] || ['#6366f1', '#22c55e', '#f59e0b', '#ec4899', '#38bdf8', '#a855f7'];
  const count = intensity === 'boss' ? 110 : (intensity === 'level' ? 80 : 72);
  let html = `<div class="confetti fx-${intensity}" aria-hidden="true">`;
  for (let i = 0; i < count; i++) {
    const left = (Math.random() * 100).toFixed(1);
    const delay = (Math.random() * 0.8).toFixed(2);
    const dur = (1.9 + Math.random() * 1.4).toFixed(2);
    const kind = i % 6 === 0 ? ' ribbon' : ''; // 每 6 片有 1 条长彩带
    const drift = ((Math.random() - 0.5) * 160).toFixed(0);
    html += `<i class="${kind.trim()}" style="left:${left}%;animation-delay:${delay}s;animation-duration:${dur}s;--drift:${drift}px;background:${palette[i % palette.length]}"></i>`;
  }
  if (intensity === 'boss') {
    html += '<span class="fx-flash"></span><span class="fx-shock shock-a"></span><span class="fx-shock shock-b"></span>';
  }
  return html + '</div>';
}

function currentLevel() {
  return course.levels.find((l) => l.id === state.levelId) || course.levels[0];
}

/* ---------------- 课程加载 ---------------- */

function deriveCourseKey(md, filename) {
  let title = '';
  try { title = parseCourse(md).title || ''; } catch { /* 解析失败则用文件名 */ }
  if (!title || title === '我的课程') {
    title = String(filename || '').replace(/\.(md|txt|markdown)$/i, '').trim();
  }
  return store.sanitizeCourseKey(title);
}

async function openCourse(key) {
  const md = await store.readCourse(key);
  if (!md) throw new Error('课程文件不存在或为空');
  const saved = await store.readProgress(key);
  migrateSettingsFromState(saved);
  loadMarkdown(md, key, saved);
  await store.setLastCourse(key);
}

async function pickDirFlow() {
  try {
    await store.pickDirectory();
    courses = await store.listCourses();
    ui.settingsOpen = false;
    ui.importOpen = false;
    ui.coursesOpen = false;
    course = null; state = null; courseKey = '';
    if (courses.length) {
      try { await openCourse(courses[0]); }
      catch (e) { showToast(formatContentError(e), 'warn'); }
    }
    render();
    showToast('学习数据目录已设置');
  } catch (e) {
    render();
    if (e && e.name !== 'AbortError') showToast('设置目录失败：' + (e.message || e), 'warn');
  }
}

async function importMarkdown(md, filename) {
  // 开箱即用：不强制弹目录选择器。有目录就写磁盘，没有就走 localStorage 降级，
  // 之后用户选目录时 pickDirectory() 会把降级模式的课程迁移过去，不丢数据。
  // G1：先校验后写盘。坏内容不入库、不清进度。
  try {
    parseCourse(md); // G2 严格解析 + G3 结构断言全部在此完成
  } catch (e) {
    showToast('内容不合契约，未导入：' + formatContentError(e), 'warn');
    return;
  }
  const key = deriveCourseKey(md, filename);
  const exists = courses.includes(key);
  if (exists && !window.confirm(`课程「${key}」已存在。覆盖会重置这门课程的进度（其它课程不受影响）。确定继续吗？`)) return;
  await store.writeCourse(key, md);
  await store.clearProgress(key);
  courses = await store.listCourses();
  await openCourse(key);
  showToast(exists ? `课程「${key}」已覆盖，进度已重置` : `课程「${key}」已导入`);
}

/** 契约违反统一措辞：让学生知道是数据问题，给生产端精确定位 */
function formatContentError(e) {
  if (e && e.name === 'CourseFormatError') return '课程数据损坏：' + e.message;
  return e && e.message ? e.message : String(e);
}

function loadMarkdown(md, key, saved) {
  courseKey = key;
  course = parseCourse(md);
  state = engine.loadState(course, courseKey, saved || null);
  injectGlobalSettings();
  ui.view = 'card';
  ui.stage = 'chapters'; ui.entry = 'chapters'; ui.cardStep = 'learn'; ui.gate = null;
  ui.exampleQ = null; ui.reviewMode = false; ui.reviewChapterIdx = null;
  ui.sectionId = null;
  ui.cardId = null;
  ui.feedback = null;
  ui.answerDraft = '';
  ui.selected = [];
  ui.chapterExpanded = false;
  ui.activeStageId = null;
  ui.activeSubId = null;
  ui.sidebarOpen = false;
  clearTimers();
  const first = course.levels.find((l) => l.id === state.levelId) || course.levels[0];
  // 先自愈：刷新/导入后，把"实际已做完"的章补上完成标记（章末被题型跳过也算该做都做了）。
  // 否则 currentChapterIndex 会停在第一张卡片，造成"做完一章又退回开头"的打转。
  engine.chapterSections(course, first.id).forEach((_, i) =>
    engine.repairChapterCompletion(state, course, first.id, i));
  const chIdx = engine.currentChapterIndex(state, course, first.id);
  state.current = { mode: 'study', qid: null, index: 0, chapterIdx: chIdx };
  const ch = engine.chapterSections(course, first.id)[chIdx];
  const firstCard = (ch && engine.sectionCards(course, first.id, ch.id)[0]) || engine.firstLevelCard(course, first.id);
  ui.cardId = firstCard ? firstCard.id : null;
  ui.sectionId = firstCard ? firstCard.sectionId : (first.sections[0]?.id || null);
  const firstQ = engine.filterByEnabled(engine.chapterQuestions(course, first.id, chIdx), state.settings)[0];
  state.current.qid = firstQ ? firstQ.id : null;
  if (!firstCard) ui.view = 'cards';
  // 初始停在卡片视图，流程条当前小节点也应指向卡片
  syncActive(null, ui.cardId);
  engine.saveState(state);
  render();
}

/* ---------------- 流程条数据（只读取 course / state，不改状态） ---------------- */

function attemptColor(qid) {
  const a = state.attempts[qid];
  if (!a || !a.count) return 'gray';
  if (a.lastCorrect) return 'green';
  if ((a.lastScore || 0) > 0) return 'yellow';
  return 'red';
}

function exampleColor(cardId) {
  if (engine.isExampleDone(state, cardId)) return 'green';
  return attemptColor(`${cardId}-example`);
}

function cardColor(cardId) {
  return engine.isCardRead(state, cardId) ? 'blue' : 'gray';
}

/** 一组小节点的聚合色：整组都完成 → 蓝（大节点填蓝）；否则按错误程度取色 */
function groupColor(colors) {
  if (!colors.length) return 'gray';
  if (colors.every((c) => c === 'blue' || c === 'green')) return 'blue';
  if (colors.every((c) => c === 'gray')) return 'gray';
  if (colors.every((c) => c === 'red')) return 'red';
  if (colors.every((c) => c === 'blue')) return 'blue';
  return 'yellow';
}

/** 把当前章节拆成流程条上的大节点（阶段）与大节点内部的小节点 */
function buildFlow() {
  if (!course || !state) return [];
  const lv = currentLevel();
  const chapters = engine.chapterSections(course, lv.id);
  const stages = [];
  // 流程条只显示当前正在学的这一章；回顾已完成章节时显示被回顾的那章
  const only = (ui.reviewChapterIdx != null) ? ui.reviewChapterIdx : engine.currentChapterIndex(state, course, lv.id);
  chapters.forEach((ch, ci) => {
    if (ci !== only) return;
    const cards = engine.sectionCards(course, lv.id, ch.id);
    cards.forEach((card) => {
      const subs = [];
      subs.push({
        id: `card:${card.id}`, kind: 'card', cardId: card.id,
        color: cardColor(card.id), chapterIdx: ci,
      });
      const ex = engine.hasCardExample(card) ? engine.parseCardExample(card) : null;
      if (ex && engine.questionEnabled({ type: 'choice', subtype: ex.subtype }, state.settings)) {
        subs.push({
          id: `example:${card.id}`, kind: 'example', cardId: card.id,
          qid: `${card.id}-example`, color: exampleColor(card.id), chapterIdx: ci,
        });
      }
      engine.filterByEnabled(engine.cardQuestions(course, card.id), state.settings).forEach((q) => {
        subs.push({
          id: `q:${q.id}`, kind: 'question', qid: q.id,
          color: attemptColor(q.id), chapterIdx: ci,
        });
      });
      stages.push({ id: `stage:${card.id}`, kind: 'card', chapterIdx: ci, subs, color: groupColor(subs.map((s) => s.color)) });
    });
    // 章末测试：菱形小节点自成一组，落在章序列末尾（同样按开启题型过滤）
    const scope = engine.chapterScopeIds(course, lv.id, ci);
    const endQs = scope && scope.endId
      ? engine.filterByEnabled(lv.questions.filter((q) => q.sectionId === scope.endId), state.settings)
      : [];
    if (endQs.length) {
      const subs = endQs.map((q) => ({
        id: `q:${q.id}`, kind: 'chapterEnd', qid: q.id,
        color: attemptColor(q.id), chapterIdx: ci,
      }));
      stages.push({ id: `stage:end:${ci}`, kind: 'chapterEnd', chapterIdx: ci, subs, color: groupColor(subs.map((s) => s.color)) });
    }
  });
  return stages;
}

/** 根据当前视图/题目定位应该展开的大节点与小节点 */
function syncActive(qid, cardId) {
  const stages = buildFlow();
  let stage = null;
  if (cardId) stage = stages.find((s) => s.subs.some((x) => x.cardId === cardId));
  if (!stage && qid) stage = stages.find((s) => s.subs.some((x) => x.qid === qid));
  if (!stage) return;
  ui.activeStageId = stage.id;
  const sub = (qid && stage.subs.find((x) => x.qid === qid))
    || (cardId && stage.subs.find((x) => x.cardId === cardId))
    || stage.subs[0];
  ui.activeSubId = sub ? sub.id : null;
}

function activeStage(stages) {
  let s = stages.find((x) => x.id === ui.activeStageId);
  if (!s && (ui.view === 'card' || ui.view === 'example') && ui.cardId) {
    s = stages.find((x) => x.subs.some((sub) => sub.cardId === ui.cardId));
  }
  if (!s && ui.view === 'question' && state.current.qid) {
    s = stages.find((x) => x.subs.some((sub) => sub.qid === state.current.qid));
  }
  if (!s) s = stages[0];
  if (s) ui.activeStageId = s.id;
  return s || null;
}

/* ---------------- 渲染 ---------------- */

/**
 * 欠债门禁（状态机硬约束）：只要有欠债，就必须先还，跟 UI 提不提示无关。
 * 非 debt 模式且存在欠债 → 强制进入 debt 模式。返回是否发生了强制切换。
 */
function enforceDebtGate() {
  if (!state || !course) return false;
  if (state.current && state.current.mode === 'debt') return false;
  const debt = engine.computeDebt(state, course, effectiveSettings());
  if (!debt.length) return false;
  const target = engine.startDebt(state, course, effectiveSettings());
  if (target) {
    // startDebt 把 qid 置空；必须把欠债队列第一题填回去，否则会落到空题视图卡死
    const qids = engine.getQueue(state, course, 'debt');
    state.current.qid = qids[0] || null;
    ui.view = 'question'; ui.feedback = null; ui.answerDraft = ''; ui.selected = [];
    ui.debtNotice = true;
    return true;
  }
  return false;
}

/** 题型欠债提示条：有欠债就显示（强制，无"知道了"跳过——债务只能靠还清消除）。 */
function renderDebtNotice() {
  if (!state || !course) return '';
  const debt = engine.computeDebt(state, course, effectiveSettings());
  if (!debt.length) return '';
  const byType = {};
  for (const d of debt) {
    if (!byType[d.typeKey]) byType[d.typeKey] = { name: d.typeName, lv: d.levelName, missing: 0, wrong: 0 };
    byType[d.typeKey].missing += d.missing;
    byType[d.typeKey].wrong += d.wrong;
  }
  const parts = Object.values(byType)
    .map((x) => `${x.name}（${x.lv}起 差${x.missing}题${x.wrong ? '·错' + x.wrong : ''}）`).join('、');
  const inDebt = state.current && state.current.mode === 'debt';
  return `<div class="debt-notice" role="alert">
    <span><b>${inDebt ? '正在补题型欠债' : '必须先补题型欠债'}</b>：${escapeHtml(parts)} · 补完才能继续学习</span>
    ${inDebt ? '' : '<button class="btn primary sm" data-act="start-debt">去补</button>'}
  </div>`;
}

function render() {
  if (!course) {
    stopReading();
    root.innerHTML = renderWelcome();
    return;
  }
  // 旧存档兜底：若当前题的题型已被关闭，不再显示它（交给空题视图的“跳过并继续”推进）
  if (state && state.current && state.current.qid && course) {
    const cur = findQuestion(course, state.current.qid);
    if (cur && !engine.questionEnabled(cur, state.settings)) state.current.qid = null;
  }
  // 朗读同步：离开卡片 / 换卡即停止（跳过不续读）
  syncReadingBeforeRender();
  // 欠债是状态机硬门禁：任何渲染前都检查，非 debt 模式有欠债就强制进入还债
  if (enforceDebtGate()) { /* 已切到 debt 模式，下方按新状态渲染 */ }
  const lv = currentLevel();
  const q = currentQuestion();
  // 进度条必须与题型开关同步：只统计开启题型的题，关掉题型立刻从分母里消失
  const enabledQs = engine.filterByEnabled(lv.questions, state.settings);
  const total = enabledQs.length;
  const done = enabledQs.filter((x) => state.attempts[x.id] && state.attempts[x.id].count > 0).length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  root.innerHTML = `
    <style>
    .type-toggles{display:flex;flex-wrap:wrap;gap:8px 14px;margin-bottom:8px}
    .type-toggle{display:inline-flex;align-items:center;gap:6px;font-size:var(--fs-2);cursor:pointer}
    .type-toggle input{accent-color:var(--accent,#d97757);width:15px;height:15px}
    .type-count{font-style:normal;font-size:.85em;opacity:.6;margin-left:2px}
    .debt-notice{display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;max-width:820px;margin:0 auto 16px;padding:10px 14px;border:1px solid #f0d59a;border-radius:var(--r-md);background:#fff9e8;color:#8a5a00;font-size:var(--fs-2);line-height:1.5}
    .debt-notice .btn{flex:none}
    .read-line{display:block;border-radius:6px;padding:1px 5px;margin:0 -5px;transition:background .18s ease,box-shadow .18s ease}
    .read-line.reading{background:var(--primary-soft,#f6ded7);box-shadow:inset 3px 0 0 var(--primary,#d97757)}
    .read-btn.reading{color:var(--primary-deep,#c46343);border-color:var(--primary-line,#ecc4b6)}
    .check-line{display:flex;align-items:center;gap:9px;font-size:var(--fs-2);line-height:1.7;cursor:pointer}
    .check-line input{accent-color:var(--accent,#d97757);width:16px;height:16px}
    .read-rate-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:8px;font-size:var(--fs-2)}
    .read-rate-row b{min-width:42px;color:var(--primary-deep,#c46343)}
    .read-rate-row input[type=range]{flex:1;min-width:150px;accent-color:var(--accent,#d97757)}
    </style>
    ${renderHeader(lv)}
    ${store.getWarning() ? `<div class="storage-notice slim">⚠ ${escapeHtml(store.getWarning())}</div>` : ''}
    ${ui.noKeyNotice ? `<div class="no-key-notice" role="alert"><b>未配置 AI，无法判分</b><span>· 请在设置中填写 API Key</span><button class="btn ghost sm" data-act="open-settings">去设置</button></div>` : ''}
    ${renderDebtNotice()}
    <div class="layout">
      ${renderSidebar(lv, pct, done, total)}
      ${ui.sidebarOpen ? '<div class="sidebar-mask" data-act="toggle-sidebar" aria-hidden="true"></div>' : ''}
      <main class="main">
        ${renderFlowbar()}
        <div class="content" id="content">${renderMain(lv, q)}</div>
      </main>
    </div>
    ${ui.feedback ? renderFeedback(q) : ''}
    ${ui.settingsOpen ? renderSettings() : ''}
    ${ui.importOpen ? renderImport() : ''}
    ${ui.coursesOpen ? renderCourses() : ''}
    ${ui.celebrate && !ui.intro ? renderCelebration() : ''}
    ${ui.intro ? renderIntro() : ''}
    ${ui.toast ? `<div class="toast ${ui.toast.type}">${escapeHtml(ui.toast.msg)}</div>` : ''}
  `;
  const ta = document.getElementById('answer-input');
  if (ta && ui.answerDraft) {
    ta.value = ui.answerDraft;
    ta.selectionStart = ta.selectionEnd = ta.value.length;
  }
  const blanks = root.querySelectorAll('.fill-blank-input');
  if (blanks.length) {
    const parts = draftParts(ui.answerDraft, blanks.length);
    blanks.forEach((el, i) => { el.value = parts[i] || ''; });
  }
  // 朗读：重绘后恢复高亮（不滚动），并在新展示的卡片上按设置自动朗读
  if (readState.active) highlightReadLine(readState.idx, false);
  maybeAutoRead();
}

function renderWelcome() {
  const warning = store.getWarning();
  const needSetup = store.isFsSupported() && !store.hasDirectory();
  const storageTip = store.hasDirectory()
    ? '课程与进度保存在你选择的本地目录中，刷新后自动恢复。'
    : (store.isFsSupported()
        ? '当前为浏览器存储模式，可直接体验或导入课程；选一个本地数据目录可获得磁盘级持久化。'
        : '当前为浏览器存储模式，可直接体验或导入课程。');
  return `
    <div class="welcome">
      <div class="welcome-glow"></div>
      <div class="welcome-card">
        <div class="logo-mark">学</div>
        <h1>从零到精通 · 学习系统</h1>
        <p class="welcome-sub">按「初级 → 中级 → 高级」自动带你走完全程。四种题型自适应，错题不过夜，AI 按采分点判分。</p>
        <div class="storage-line">${escapeHtml(storageTip)}</div>
        ${warning ? `<div class="storage-notice">⚠ ${escapeHtml(warning)}</div>` : ''}
        ${needSetup ? `
          <div class="setup-block">
            <b>可选：选择本地数据目录（推荐）</b>
            <p class="dim">不选也能直接体验——课程会存在浏览器里。选一个本地文件夹可获得磁盘级持久化，已有课程会自动迁移过去，不会丢失。</p>
            <button class="btn ghost lg" data-act="choose-directory">选择学习数据目录</button>
          </div>` : ''}
        ${courses.length ? `
          <div class="welcome-courses">
            <div class="panel-title">已有课程（${courses.length}）</div>
            <div class="course-chips">
              ${courses.map((k) => `<button class="course-chip ${k === courseKey ? 'active' : ''}" data-act="switch-course" data-course="${escapeHtml(k)}">${escapeHtml(k)}</button>`).join('')}
            </div>
            <button class="link-btn" data-act="open-courses">管理 / 删除课程</button>
          </div>` : ''}
        <div class="welcome-features">
          <div><b>三级闯关</b><span>刷一遍 + 清错题 + 大检测，全部完成才放行</span></div>
          <div><b>四种题型</b><span>选择 / 填空 / 问答 / 名词解释，按级别声明适配</span></div>
          <div><b>图形导航</b><span>流程条点节点翻页，错题库随时独立清理</span></div>
        </div>
        <div class="welcome-actions">
          <button class="btn primary lg" data-act="use-population">学习《人口理论与思想》</button>
          <button class="btn ghost lg" data-act="use-demo">使用内置示例课程</button>
          <button class="btn ghost lg" data-act="open-import">导入 Markdown 课程</button>
        </div>
        <button class="link-btn" data-act="open-settings">配置 AI 判题 Key（填空 / 问答 / 名词解释需要）</button>
      </div>
      ${ui.settingsOpen ? renderSettings() : ''}
      ${ui.importOpen ? renderImport() : ''}
      ${ui.coursesOpen ? renderCourses() : ''}
      ${ui.toast ? `<div class="toast ${ui.toast.type}">${escapeHtml(ui.toast.msg)}</div>` : ''}
    </div>
  `;
}

/** 顶栏阶段上下文：告诉用户"现在在学什么"，解决纯图形流程条看不懂的问题 */
function topbarStageLabel() {
  if (ui.view === 'gate') return '阶段通关';
  if (ui.view === 'coursecleared') return '课程通关';
  if (ui.view === 'levelcleared' || ui.view === 'granddone') return '关卡完成';
  if (ui.entry === 'wrong') return '错题库';
  if (ui.entry === 'grand') return '大检测';
  if (ui.entry === 'final') return '终极检测';
  if (ui.reviewMode) return '章节回顾';
  if (ui.view === 'card' || ui.view === 'cards') return '学知识点';
  if (ui.view === 'example') return '讲解例题';
  return '做题练习';
}

/** 顶栏：课程名（主）+ 级别徽标（次）+ 阶段上下文，再是操作区 */
function renderHeader(lv) {
  const stage = topbarStageLabel();
  return `
    <header class="topbar">
      <button class="menu-btn" data-act="toggle-sidebar" aria-label="打开目录" title="目录">☰</button>
      <span class="brand-mark" aria-hidden="true">学</span>
      <div class="topbar-titles">
        <span class="course-name">${escapeHtml(courseKey)}</span>
        <span class="topbar-sub"><span class="level-badge">${escapeHtml(lv.name)}</span>${stage ? `<span class="stage-sep">·</span><span class="stage-label">${escapeHtml(stage)}</span>` : ''}</span>
      </div>
      <span class="spacer"></span>
      <button class="topbar-action" data-act="open-courses"><span class="ta-lg">切换</span>课程</button>
      <button class="plus-btn" data-act="open-import" aria-label="导入课程" title="导入课程">＋</button>
      <button class="topbar-action" data-act="open-settings">设置</button>
    </header>
  `;
}

/** 左栏：固定块（圆环 + 三入口）+ 可滚动区（章节两态） */
function renderSidebar(lv, pct, done, total) {
  const ls = state.levelStates[lv.id];
  const chapters = engine.chapterSections(course, lv.id);
  const curIdx = engine.currentChapterIndex(state, course, lv.id);
  const wrongCount = ls.wrongIds.length;
  const grandReady = engine.canEnterGrand(state, course, lv.id);
  const finalReady = engine.canEnterFinal(state, course);
  const entryBtn = (key, label, badge, sub = false, disabled = false) => `
    <button class="side-entry ${sub ? 'sub' : ''} ${ui.entry === key ? 'active' : ''} ${disabled ? 'is-disabled' : ''}"
      data-act="entry" data-entry="${key}" ${disabled ? 'disabled aria-disabled="true"' : ''}
      ${disabled ? 'title="完成前面阶段后解锁"' : ''}>
      <span>${label}</span>${badge ? `<span class="badge">${badge}</span>` : ''}
    </button>`;
  return `
    <aside class="sidebar ${ui.sidebarOpen ? 'open' : ''}">
      <div class="side-fixed">
        <button class="side-close" data-act="toggle-sidebar" aria-label="关闭目录" title="关闭">✕</button>
        <div class="side-progress">
          <div class="ring" style="--p:${pct}%"><div class="ring-in"><b>${pct}%</b><small>${done}/${total}</small></div></div>
          <div class="side-progress-meta"><span class="sp-label">本级进度</span><span class="sp-value">${done} / ${total} 题</span></div>
        </div>
        <nav class="side-entries">
          ${entryBtn('chapters', '学习阶段')}
          ${entryBtn('grand', '大检测阶段', '', false, !grandReady)}
          ${entryBtn('final', '终极检测', '', true, !finalReady)}
          ${entryBtn('wrong', '错题库', wrongCount || '')}
        </nav>
      </div>
      <div class="side-scroll">
        <div class="chap-head" data-act="toggle-chapters"><span>章节</span><i>${ui.chapterExpanded ? '▴' : '▾'}</i></div>
        ${ui.chapterExpanded
          ? (chapters.length ? chapters.map((ch, i) => chapterRow(ch, i, curIdx, lv.id)).join('') : '<div class="dim tiny">（暂无章节）</div>')
          : (chapters[curIdx] ? `<button class="chap-one" data-act="expand-chapters">
              <span class="chap-dot ${engine.isChapterDone(state, course, lv.id, curIdx) ? 'done' : 'cur'}"></span>
              <span class="chap-name">${escapeHtml(chapters[curIdx].title.replace(/^第\d+章\s*/, ''))}</span>
              <span class="chap-arrow">▾</span>
            </button>` : '<div class="dim tiny">（暂无章节）</div>')}
      </div>
    </aside>
  `;
}

function chapterRow(ch, i, curIdx, levelId) {
  const locked = !engine.isChapterUnlocked(state, course, levelId, i);
  const done = engine.isChapterDone(state, course, levelId, i);
  const cur = i === curIdx && !done;
  const dot = cur ? 'cur' : (done ? 'done' : (locked ? 'locked' : ''));
  return `<button class="chap-item ${cur ? 'cur' : ''} ${locked ? 'is-locked' : ''}" data-act="open-chapter" data-chapter="${i}">
    <span class="chap-dot ${dot}"></span>
    <span class="chap-name">${escapeHtml(ch.title.replace(/^第\d+章\s*/, ''))}</span>
    ${done ? '<span class="chap-check">✓</span>' : ''}
  </button>`;
}

/** 流程条：一条细线 + 首尾空心方块 + 30%~70% 展开区 + 两侧折叠节点。无任何文字标签。 */
function renderFlowbar() {
  const stages = buildFlow();
  const act = activeStage(stages);
  const idx = act ? stages.indexOf(act) : -1;
  const left = idx > 0 ? stages.slice(0, idx) : [];
  const right = idx >= 0 ? stages.slice(idx + 1) : stages;
  const subLabel = (kind) => ({ card: '知识点', example: '例题', question: '习题', chapterEnd: '章末测试' }[kind] || '');
  const foldNode = (s, i, count, side) => {
    const pos = count === 1 ? (side === 'left' ? 15 : 85) : (side === 'left' ? 4 + (i / (count - 1)) * 23 : 73 + (i / (count - 1)) * 23);
    return `<button class="flow-node fold ${s.color}" style="left:${pos}%;width:calc(28% / ${count});max-width:16px" data-act="flow-stage" data-stage="${s.id}" title="学习卡片 ${i + 1}"></button>`;
  };
  const subNode = (sub, i, count) => {
    const pos = count === 1 ? 50 : 31 + (i / (count - 1)) * 38;
    const cur = sub.id === ui.activeSubId;
    return `<button class="flow-node sub ${sub.kind} ${sub.color} ${cur ? 'cur' : ''}" style="left:${pos}%;width:calc(20% / ${count});max-width:11px" data-act="flow-sub" data-stage="${act.id}" data-sub="${sub.id}" title="${subLabel(sub.kind)}"></button>`
      + (cur ? `<span class="flow-marker" style="left:${pos}%"></span>` : '');
  };
  // 当前展开阶段：给纯图形流程条一个可见的文字标签，解决"看不懂方块/三角/圆点"
  // 跟随当前小节点变化，显示"当前：知识点/例题/习题"，是上下文而非重复标签
  const curSub = act && act.subs.find((x) => x.id === ui.activeSubId);
  const activeLabel = curSub ? subLabel(curSub.kind) : '';
  return `
    <div class="flowbar">
      <div class="flow-line"></div>
      <div class="flow-band"></div>
      <div class="flow-cap start"></div>
      <div class="flow-cap end"></div>
      ${left.map((s, i) => foldNode(s, i, left.length, 'left')).join('')}
      ${right.map((s, i) => foldNode(s, i, right.length, 'right')).join('')}
      ${act ? act.subs.map((sub, i) => subNode(sub, i, act.subs.length)).join('') : ''}
      ${activeLabel ? `<div class="flow-caption"><span class="fc-dot ${curSub.color}"></span>当前：${activeLabel}</div>` : ''}
    </div>
  `;
}

function renderMain(lv, q) {
  if (ui.view === 'coursecleared') return renderCourseCleared(lv);
  if (ui.view === 'levelcleared') return renderLevelCleared(lv);
  if (ui.view === 'granddone') return renderGrandDone(lv);
  if (ui.view === 'wrongEmpty') return renderWrongEmpty();
  if (ui.view === 'gate') return renderGateView(lv);
  if (ui.view === 'example') return renderExampleView(lv);
  if (ui.view === 'card') return renderCardView(lv);
  if (ui.view === 'cards') return renderCardsView(lv);
  return renderQuestionView(lv, q);
}

function renderWrongEmpty() {
  return `<div class="study-view center-view"><div class="big-icon ok">✓</div><h2>错题库已清空</h2>
    <button class="btn primary lg" data-act="resume-flow">继续学习 <span class="btn-arrow">→</span></button>
  </div>`;
}

/** 把卡片正文拆成「图文+例子」与「可作答的讲解例题」两段 */
function splitCardContent(content) {
  const s = String(content || '');
  const i = s.indexOf('**讲解例题：');
  if (i < 0) return { learn: s.trim(), example: '' };
  return { learn: s.slice(0, i).trim(), example: s.slice(i).trim() };
}

/** 卡片内容：图文 + 例子，是真实内容不是说明文字 */
function renderCardView(lv) {
  let card = lv.cards.find((c) => c.id === ui.cardId) || lv.cards[0];
  if (!card) return renderCardsView(lv);
  ui.cardId = card.id;
  const parts = splitCardContent(card.content);
  const chIdx = engine.currentChapterIndex(state, course, lv.id);
  const s = effectiveSettings();
  // 逐行包裹，便于朗读时高亮当前行；行号与 speechLines 的 domIndex 对齐
  const rawLines = parts.learn.split(/\n+/);
  const bodyHtml = rawLines.map((raw, i) => `<span class="read-line" data-line="${i}">${rich(raw) || '&nbsp;'}</span>`).join('');
  const isReading = readState.active && readState.cardId === card.id;
  // 例题题型被关掉时跳过例题：不显示“做本卡例题”，直接给“学完开始做题”
  const exampleOn = parts.example && engine.cardExampleEnabled(card, s);
  const readBtn = s.readEnabled === false ? '' : `
    <button class="btn ghost sm read-btn ${isReading ? 'reading' : ''}" data-act="toggle-read" title="${isReading ? '停止朗读' : '朗读本卡片'}">
      ${isReading ? '⏸ 停止朗读' : '🔊 朗读本卡'}
    </button>`;
  return `
    <div class="study-view card-study">
      <div class="study-eyebrow"><span class="eyebrow-line"></span>第 ${chIdx + 1} 章 · 学习卡片</div>
      <h2 class="only-title">${escapeHtml(card.title)}</h2>
      <article class="learn-card">
        <div class="learn-card-body card-rich">${bodyHtml || '<span class="dim">（内容为空）</span>'}</div>
      </article>
      <div class="card-actions">
        ${readBtn}
        ${exampleOn
          ? `<button class="btn primary" data-act="card-example">做本卡例题 <span class="btn-arrow">→</span></button>`
          : `<button class="btn primary" data-act="card-done">学完，开始做题 <span class="btn-arrow">→</span></button>`}
      </div>
      ${exampleOn ? '<p class="action-hint">建议先做例题巩固，再进入习题</p>' : ''}
      ${s.readEnabled !== false && s.readAuto ? '<p class="action-hint">已开启自动朗读，进入卡片将自动开始</p>' : ''}
    </div>
  `;
}

/** 例题：作答 + 讲解 */
function renderExampleView(lv) {
  const q = ui.exampleQ;
  if (!q) return renderCardView(lv);
  const attempt = state.attempts[q.id];
  const readOnly = !!attempt && attempt.lastCorrect === true;
  return `
    <div class="study-view question-view">
      <div class="q-content">${rich(q.content)}</div>
      ${renderAnswerArea(q, attempt, { readOnly, explanation: q.explanation })}
    </div>
  `;
}

/** 旧格式回退：一节多张卡片同时展示 */
function renderCardsView(lv) {
  const section = lv.sections.find((s) => s.id === ui.sectionId);
  let cards = [];
  if (section) {
    cards = section.cardIds.map((id) => lv.cards.find((c) => c.id === id)).filter(Boolean);
    if (!cards.length) cards = lv.cards.filter((c) => c.sectionId === section.id);
  }
  if (!cards.length && section && (section.type === 'chapter' || section.type === 'overview' || section.type === 'logic')) {
    cards = lv.cards;
  }
  const title = section ? section.title : '学习卡片';
  const sectionText = section ? section.lines.join('\n').trim() : '';
  const hasCards = cards.length > 0;
  return `
    <div class="study-view">
      <h2 class="only-title">${escapeHtml(title)}</h2>
      ${sectionText ? `<div class="prose-card">${rich(sectionText)}</div>` : ''}
      ${cards.map((c) => `
        <article class="learn-card">
          <div class="learn-card-body">${rich(c.content) || '<span class="dim">（卡片内容为空）</span>'}</div>
        </article>`).join('')}
      ${!hasCards && !sectionText ? '<div class="empty">这一节没有学习卡片。</div>' : ''}
      <div class="card-actions"><button class="btn primary" data-act="cards-done">学完，开始做题</button></div>
    </div>
  `;
}

/** 习题 / 章末 / 综合 / 大检测 / 错题：一次只显示一道真实内容 */
function renderQuestionView(lv, q) {
  if (!q) {
    // 空内容不再是一句死胡同：给出明确的“跳过并继续”出口，保证一定能往下走。
    return `<div class="study-view center-view">
      <div class="big-icon ok">✓</div>
      <h2>这一节没有可作答的题目</h2>
      <p class="dim">可能是内容为空，或当前题型开关关闭了本节的题型。</p>
      <button class="btn primary lg" data-act="skip-empty">跳过并继续 <span class="btn-arrow">→</span></button>
    </div>`;
  }
  const attempt = state.attempts[q.id];
  // 错题库/大检测等重做场景永远可作答：即时改对过的题仍留在错题库，
  // 章末重做时必须能重新选，不能因为 lastCorrect 变成只读答案。
  const rework = ['wrong', 'grandWrong', 'chapterReview', 'grand', 'final', 'finalWrong'].includes(state.current.mode);
  const readOnly = !!attempt && attempt.lastCorrect === true && !rework;
  return `
    <div class="study-view question-view">
      <div class="q-content">${rich(q.content)}</div>
      ${renderAnswerArea(q, attempt, { readOnly })}
    </div>
  `;
}

/**
 * 打乱选项顺序：种子来自 ui.optionSeed（每次进入题目/重做时重新生成），
 * 同一题每次顺序都可能不同，防止记住位置。判分按选项内容比对，与顺序无关。
 * 一次作答期间种子保持不变，保证「看到的顺序」与「提交时映射回文字的顺序」一致。
 */
function shuffledOptions(q) {
  return shuffleWithSeed(q.options, ui.optionSeed)
    .map((o, i) => ({ ...o, displayLabel: String.fromCharCode(65 + i) }));
}

/** 生成新的选项乱序种子：进入题目、原地重做、重做错题时调用 */
function rerollOptions() {
  ui.optionSeed = newShuffleSeed();
}

/** 正确项的「内容」集合（按原文 label 找出正确选项的文字） */
function rightOptionTexts(q) {
  const set = new Set(q.answer.split('').filter((c) => /[A-F]/.test(c)));
  return new Set(
    q.options.filter((o) => set.has(o.label))
      .map((o) => String(o.text || '').replace(/\s+/g, ''))
  );
}

function normText(t) { return String(t || '').replace(/\s+/g, ''); }

/** 多空题的空数（只认 fill 题型，其它题型始终走原单输入框） */
function fillBlankCount(q) {
  return q && q.type === 'fill' ? countBlanks(q.content) : 0;
}

/** 把合并存储的作答草稿拆回各空；草稿以「；」分隔，与提交时保持一致 */
function draftParts(draft, n) {
  const arr = String(draft || '').split(/[；;]/);
  return Array.from({ length: n }, (_, i) => arr[i] || '');
}

/** 作答区：做过的题只读展示答案与讲解，不再出现可点的作答控件 */
function renderAnswerArea(q, attempt, opts = {}) {
  const readOnly = !!opts.readOnly;
  if (q.type === 'choice') {
    const multi = q.subtype === 'multi';
    const optsList = shuffledOptions(q);
    const rightTexts = rightOptionTexts(q);
    const selTexts = new Set(
      ui.selected.map((L) => optsList.find((o) => o.displayLabel === L)?.text || '')
        .map(normText)
    );
    if (readOnly) {
      return `<div class="options">${optsList.map((o) => {
        const isAnswer = rightTexts.has(normText(o.text));
        return `<div class="option ${isAnswer ? 'right' : ''}">
          <span class="opt-label">${o.displayLabel}</span><span class="opt-text">${rich(o.text)}</span>
          ${isAnswer ? '<span class="opt-mark">✓</span>' : ''}
        </div>`;
      }).join('')}</div>${opts.explanation ? `<div class="inline-explain">${rich(opts.explanation)}</div>` : ''}`;
    }
    const answered = ui.feedback !== null;
    return `
      <div class="options ${multi ? 'multi' : ''}">
        ${optsList.map((o) => {
          const sel = selTexts.has(normText(o.text));
          const isAnswer = rightTexts.has(normText(o.text));
          let cls = 'option';
          if (answered) {
            if (isAnswer) cls += ' right';
            else if (sel) cls += ' wrong';
          } else if (sel) cls += ' selected';
          return `<button class="${cls}" data-act="pick" data-label="${o.displayLabel}" ${answered ? 'disabled' : ''}>
            <span class="opt-label">${o.displayLabel}</span><span class="opt-text">${rich(o.text)}</span>
            ${answered && isAnswer ? '<span class="opt-mark">✓</span>' : ''}
          </button>`;
        }).join('')}
      </div>
      ${multi ? `<div class="multi-hint">${answered ? '已提交' : '点选/取消，4 秒后自动进入下一题'}</div>${!answered ? '<button class="btn primary multi-confirm" data-act="submit-answer">立即确认</button>' : ''}` : ''}
    `;
  }
  if (readOnly) {
    const reference = q.criteria || q.answer || '（见解析）';
    return `<div class="readonly-answer">
      <div class="readonly-label">参考答案</div>
      <div class="readonly-text">${rich(reference)}</div>
      ${opts.explanation || q.explanation ? `<div class="inline-explain">${rich(opts.explanation || q.explanation)}</div>` : ''}
    </div>`;
  }
  const labels = {
    fill: '填入你的答案',
    short: '按采分点作答',
    essay: '展开论述（采分点 + 充分展开）',
    term: '写出这个名词的解释',
  };
  const hint = state.settings.apiKey
    ? '按采分点判分，判满分才算正确'
    : '未配置 AI，无法判分 · 请在设置中填写 API Key';
  const blankCount = fillBlankCount(q);
  if (blankCount >= 2) {
    const parts = draftParts(ui.answerDraft, blankCount);
    return `
    <div class="text-answer fill-multi">
      <label class="answer-label">填入你的答案 · 共 ${blankCount} 空</label>
      <div class="fill-blanks">
        ${parts.map((v, i) => `
          <div class="fill-blank">
            <span class="fill-blank-no">第 ${i + 1} 空</span>
            <input class="fill-blank-input" data-blank="${i}" type="text" autocomplete="off"
              placeholder="第 ${i + 1} 空答案" value="${escapeHtml(v)}" ${ui.judging ? 'disabled' : ''}>
          </div>
        `).join('')}
      </div>
      <button class="btn primary" data-act="submit-answer" ${ui.judging ? 'disabled' : ''}>
        ${ui.judging ? '<span class="spinner"></span> 判分中…' : '提交判分'}
      </button>
      <div class="dim tiny">${hint} · 每空单独判分</div>
    </div>
  `;
  }
  return `
    <div class="text-answer">
      <label class="answer-label">${labels[q.type] || '作答'}</label>
      <textarea id="answer-input" rows="${q.type === 'essay' ? 8 : 4}" placeholder="${labels[q.type] || '在此作答…'}" ${ui.judging ? 'disabled' : ''}>${escapeHtml(ui.answerDraft)}</textarea>
      <button class="btn primary" data-act="submit-answer" ${ui.judging ? 'disabled' : ''}>
        ${ui.judging ? '<span class="spinner"></span> 判分中…' : '提交判分'}
      </button>
      <div class="dim tiny">${state.settings.apiKey ? '按采分点判分，判满分才算正确' : '未配置 AI，无法判分 · 请在设置中填写 API Key'}</div>
    </div>
  `;
}

/** 反馈浮层：点遮罩任意处前进（做错则原地重做），不再单独放"继续"按钮 */
function renderFeedback(q) {
  const f = ui.feedback;
  const correct = f.correct;
  // 多空填空只对了一部分：黄色提示，便于区分「全错」与「漏了一空」
  const partial = !correct && fillBlankCount(q) >= 2 && (f.score || 0) > 0;
  const head = correct
    ? `<div class="fb-icon ok">✓</div><div><h3>答对了${!q || q.type === 'choice' ? '' : ` · ${f.score} 分`}</h3><p>${escapeHtml(f.feedback || '保持节奏')}</p></div>`
    : partial
      ? `<div class="fb-icon half">◐</div><div><h3>答对一部分 · ${f.score} 分</h3><p>${escapeHtml(f.feedback || '还有空没填对')}</p></div>`
      : `<div class="fb-icon no">✕</div><div><h3>答错了</h3><p>${escapeHtml(f.feedback || '再看一眼解析')}</p></div>`;
  let pointsHtml = '';
  if (f.points && f.points.length) {
    pointsHtml = `<div class="fb-points"><div class="mini-title">采分点</div>${f.points.map((p) => `
      <div class="point ${p.hit ? 'hit' : 'miss'}"><span>${p.hit ? '✓' : '✕'}</span>${escapeHtml(p.name)}</div>
    `).join('')}</div>`;
  }
  const answerHtml = q && q.type === 'choice'
    ? `<div class="fb-answer">正确答案：<b>${q.answer.split('').filter((L) => /[A-F]/.test(L)).map((L) => escapeHtml(q.options.find((o) => o.label === L)?.text || L)).join(' / ')}</b></div>`
    : (q && q.criteria ? `<div class="fb-answer">评分依据：<span>${rich(q.criteria)}</span></div>` : '');
  const explanationHtml = f.showExplanation && q
    ? `<div class="fb-explain"><div class="mini-title">解析</div><div>${rich(q.explanation || '暂无解析')}</div>
        ${q.source ? `<div class="source">${escapeHtml(q.source)}</div>` : ''}</div>`
    : '';
  const nextAct = f.retryInPlace ? 'retry-same' : 'next-after-explain';
  return `
    <div class="overlay" data-act="${nextAct}">
      <div class="feedback-card ${correct ? 'good' : (partial ? 'partial' : 'bad')}">
        <div class="fb-head">${head}</div>
        ${f.removedFromWrong ? `<div class="fb-clear">清掉 1 道 · 错题库还剩 ${f.wrongCount} 道</div>` : ''}
        ${answerHtml}
        ${pointsHtml}
        ${explanationHtml}
      </div>
    </div>
  `;
}

/** 阶段门：保留状态机所需关口，但去掉位置提示与冗余说明 */
function renderGateView(lv) {
  const ls = state.levelStates[lv.id];
  const chIdx = engine.currentChapterIndex(state, course, lv.id);
  if (ui.gate === 'chapterReview') {
    const pending = engine.getQueue(state, course, 'chapterReview').length;
    return `<div class="study-view gate-view"><div class="gate-card">
      <h2>本章错题回顾</h2>
      <button class="btn primary lg" data-act="gate-chapter-review">进入 · 剩 ${pending} 道</button>
    </div></div>`;
  }
  if (ui.gate === 'comprehensive') {
    const count = engine.consolidationQuestions(course, lv.id, state.settings).length;
    return `<div class="study-view gate-view"><div class="gate-card">
      <h2>综合总习题</h2>
      <button class="btn primary lg" data-act="gate-comprehensive">开始 · ${count} 题</button>
    </div></div>`;
  }
  if (ui.gate === 'clearWrong') {
    return `<div class="study-view gate-view"><div class="gate-card">
      <h2>全书错题库</h2>
      ${ls.wrongIds.length
        ? `<button class="btn primary lg" data-act="gate-clear-wrong">清空 · 剩 ${ls.wrongIds.length} 道</button>`
        : '<button class="btn primary lg" data-act="gate-grand">进入大检测</button>'}
    </div></div>`;
  }
  if (ui.gate === 'grandWrong') {
    return `<div class="study-view gate-view"><div class="gate-card">
      <h2>大检测错题本</h2>
      <button class="btn primary lg" data-act="gate-grand-wrong">清空 · 剩 ${ls.wrongIds.length} 道</button>
    </div></div>`;
  }
  const chk = engine.checkLevelClear(state, course, lv.id);
  const allOk = chk.chapters && chk.comprehensive && chk.wrongCleared;
  return `<div class="study-view gate-view"><div class="gate-card">
    <h2>大检测</h2>
    <div class="gate-check">
      <div class="${chk.chapters ? 'ok' : ''}">${chk.chapters ? '✓' : '○'} 章节</div>
      <div class="${chk.comprehensive ? 'ok' : ''}">${chk.comprehensive ? '✓' : '○'} 综合</div>
      <div class="${chk.wrongCleared ? 'ok' : ''}">${chk.wrongCleared ? '✓' : '○'} 错题库</div>
    </div>
    ${allOk ? '<button class="btn primary lg" data-act="gate-grand">开始</button>' : ''}
  </div></div>`;
}

function renderLevelCleared(lv) {
  const idx = course.levels.findIndex((l) => l.id === lv.id);
  const next = course.levels[idx + 1];
  return `
    <div class="center-view">
      ${confetti()}
      <div class="big-card">
        <div class="big-icon ok">✓</div>
        <h2>${lv.name}通关</h2>
        <p>${next ? `「${next.name}」已解锁。` : '全部级别已完成。'}</p>
        ${next ? `<button class="btn primary lg" data-act="switch-level" data-level="${next.id}">进入${next.name}</button>` : '<button class="btn primary lg" data-act="go-welcome">重新开始</button>'}
      </div>
    </div>
  `;
}

function renderCourseCleared(lv) {
  return `
    <div class="center-view">
      ${confetti()}
      <div class="big-card">
        <div class="big-icon ok">✓</div>
        <h2>课程通关</h2>
        <p>三级学习与终极检测全部完成。接下来你可以：</p>
        <div class="clear-actions">
          <button class="btn primary lg" data-act="keep-data">保留数据</button>
          <button class="btn lg" data-act="reset-final-only">只重刷终极检测</button>
          <button class="btn ghost lg" data-act="reset-all">清空进度重做</button>
        </div>
      </div>
    </div>
  `;
}

function renderGrandDone(lv) {
  const check = engine.checkLevelClear(state, course, lv.id);
  return `
    <div class="center-view">
      <div class="big-card">
        <div class="big-icon">○</div>
        <h2>大检测结束</h2>
        ${check.cleared
          ? '<button class="btn primary lg" data-act="show-level-cleared">查看通关成果</button>'
          : '<button class="btn primary lg" data-act="resume-flow">继续流程</button>'}
      </div>
    </div>
  `;
}

/* AI 判题厂商预设：仅含公开接口地址与当前可用模型名，不含任何密钥 */
const AI_PROVIDERS = [
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', models: ['gpt-4o-mini'] },
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', models: ['deepseek-flash', 'deepseek-v4-pro'] },
  { id: 'qwen', name: '通义千问 / 阿里云百炼', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen4-max', 'qwen3.8-flash', 'qwen3.8-max'] },
  { id: 'glm', name: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-5.3-flash', 'glm-4.7', 'glm-5.3'] },
  { id: 'kimi', name: 'Kimi / 月之暗面', base: 'https://api.moonshot.cn/v1', models: ['kimi-k3', 'kimi-k2.6'] },
  { id: 'custom', name: '自定义', base: '', models: [] },
];
const CUSTOM_MODEL = '__custom__';

/** 回显厂商：优先用已存 provider，否则按 API 地址匹配预设 */
function detectProvider(s) {
  if (s.provider && AI_PROVIDERS.some((p) => p.id === s.provider)) return s.provider;
  const base = String(s.apiBase || '').replace(/\/$/, '');
  const hit = AI_PROVIDERS.find((p) => p.base && p.base.replace(/\/$/, '') === base);
  return hit ? hit.id : 'custom';
}

/** 模型下拉：该厂商真实模型 + 「自定义」，当前模型不在列表里时自动选中自定义 */
function modelOptions(providerId, currentModel) {
  const p = AI_PROVIDERS.find((x) => x.id === providerId) || AI_PROVIDERS[0];
  const models = p.models || [];
  const inList = models.includes(currentModel);
  return models.map((m) => `<option value="${escapeHtml(m)}" ${m === currentModel ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')
    + `<option value="${CUSTOM_MODEL}" ${inList ? '' : 'selected'}>自定义</option>`;
}

/** 统计本课程各题型题数，用于在设置里直观展示题型开关会筛掉多少题 */
function courseTypeCounts() {
  const counts = {};
  for (const k of engine.TYPE_KEYS) counts[k] = 0;
  if (course) {
    for (const lv of course.levels) {
      for (const q of lv.questions) {
        const k = engine.typeKeyOf(q);
        if (k) counts[k]++;
      }
    }
  }
  return counts;
}

function renderSettings() {
  const s = effectiveSettings();
  const provider = detectProvider(s);
  const levelButtons = LEVELS.map((l) => {
    const locked = state ? !engine.canAccessLevel(state, course, l.id) : (l.id !== 'primary');
    return `<button class="btn ghost sm" data-act="switch-level" data-level="${l.id}" ${locked ? 'disabled' : ''}>${l.name}${state && state.levelId === l.id ? ' · 当前' : ''}</button>`;
  }).join('');
  return `
    <div class="modal-mask" data-act="close-modals">
      <div class="modal" data-act="overlay-noop">
        <div class="modal-head"><h3>设置</h3><button class="icon-btn" data-act="close-modals">✕</button></div>
        <div class="settings-block">
          <div class="settings-label">学习级别</div>
          <div class="settings-levels">${levelButtons}</div>
        </div>
        <div class="settings-block">
          <div class="settings-label">题型开关（只做开启的题型；关掉的题型不计入进度、不进流程，记录保留）</div>
          <div class="type-toggles">${(() => {
            const counts = courseTypeCounts();
            return engine.TYPE_KEYS.map((k) => {
              const on = (s.enabledTypes || engine.TYPE_KEYS_DEFAULT).includes(k);
              return `<label class="type-toggle"><input type="checkbox" data-type-key="${k}" ${on ? 'checked' : ''}><span>${engine.typeKeyLabel(k)} <em class="type-count">${counts[k]}</em></span></label>`;
            }).join('');
          })()}</div>
          <div class="settings-hint">括号内为本课程该题型题数（0 表示本课程无此题型）。至少保留一种，保存后立即按新题型筛题；新开题型会要求从初级补到当前级别（只刷该题型，不看卡片）。</div>
        </div>
        <div class="settings-block">
          <div class="settings-label">朗读（知识点卡片）</div>
          <label class="check-line"><input type="checkbox" id="set-read-enabled" ${s.readEnabled !== false ? 'checked' : ''}> 启用朗读功能</label>
          <label class="check-line"><input type="checkbox" id="set-read-auto" ${s.readAuto ? 'checked' : ''}> 展示卡片时自动朗读</label>
          <div class="read-rate-row">
            <span>朗读倍速 <b id="read-rate-value">${clampRate(s.readRate).toFixed(1)}×</b></span>
            <input type="range" id="set-read-rate" min="0.5" max="5" step="0.1" value="${clampRate(s.readRate)}">
            <button class="btn ghost sm" data-act="test-read-rate">▶ 试听</button>
          </div>
          <div class="settings-hint">范围 0.5×–5.0×，拖动后点「试听」体验，觉得合适直接保存即可。</div>
        </div>
        <div class="settings-block">
          <div class="settings-label">AI 判题（填空 / 问答 / 名词解释）</div>
          <label>厂商预设<select id="set-provider">${AI_PROVIDERS.map((p) => `<option value="${p.id}" ${p.id === provider ? 'selected' : ''}>${p.name}</option>`).join('')}</select></label>
          <div class="settings-hint">兼容 OpenAI 格式接口</div>
          <label>API Key<input id="set-key" type="password" value="${escapeHtml(s.apiKey)}" placeholder="sk-..."></label>
          <label>API 地址<input id="set-base" value="${escapeHtml(s.apiBase)}" placeholder="https://api.openai.com/v1"></label>
          <label>模型<select id="set-model-pick">${modelOptions(provider, s.model)}</select></label>
          <label>模型名称（可手填）<input id="set-model" value="${escapeHtml(s.model)}" placeholder="模型名称"></label>
        </div>
        <div class="settings-block">
          <button class="btn ghost sm" data-act="reset-progress">重置本课程进度</button>
        </div>
        <button class="btn primary" data-act="save-settings">保存设置</button>
      </div>
    </div>
  `;
}

function renderImport() {
  return `
    <div class="modal-mask" data-act="close-modals">
      <div class="modal" data-act="overlay-noop">
        <div class="modal-head"><h3>导入 Markdown 课程</h3><button class="icon-btn" data-act="close-modals">✕</button></div>
        <p class="dim">导入按「Prompt文档.md」格式生成的内容：# 级别 / ## 章节与题目 / ### 学习卡片 / --- 分隔题目。同名覆盖会重置该课程进度，其它课程不受影响。</p>
        <label class="file-label">选择 .md 文件<input type="file" id="md-file" accept=".md,.txt,.markdown"></label>
        <div class="modal-actions">
          <button class="btn ghost" data-act="copy-prompt">复制内容生成 Prompt</button>
          <button class="btn primary" data-act="do-import">导入</button>
        </div>
      </div>
    </div>
  `;
}

function renderCourses() {
  const fsMode = store.hasDirectory();
  return `
    <div class="modal-mask" data-act="close-modals">
      <div class="modal" data-act="overlay-noop">
        <div class="modal-head"><h3>切换 / 管理课程</h3><button class="icon-btn" data-act="close-modals">✕</button></div>
        <p class="dim">存储位置：${fsMode ? '本地磁盘 · 学习数据目录' : '浏览器本地存储（降级模式）'}。</p>
        <div class="course-manage-list">
          ${courses.length ? courses.map((k) => `
            <div class="course-manage-row ${k === courseKey ? 'active' : ''}">
              <button class="course-manage-open" data-act="switch-course" data-course="${escapeHtml(k)}">${escapeHtml(k)}${k === courseKey ? ' · 当前' : ''}</button>
              <button class="btn ghost sm" data-act="delete-course" data-course="${escapeHtml(k)}">删除</button>
            </div>`).join('') : '<div class="dim">暂无课程，先导入一个 Markdown 课程。</div>'}
        </div>
        <div class="modal-actions">
          <button class="btn ghost" data-act="choose-directory" ${store.isFsSupported() ? '' : 'disabled'}>选择 / 更换数据目录</button>
          <button class="btn primary" data-act="open-import">导入新课程</button>
        </div>
      </div>
    </div>
  `;
}

function renderCelebration() {
  return `${confetti('calm')}<div class="toast celebrate">错题库已清空</div>`;
}

/**
 * 过场页：三种场景各有动效
 * - grand（大检测）：打 boss 特效——暗红闪电、冲击波、红色警告卡
 * - level（进入下一集）：升级特效——金色上升彩带、光环扩散
 * - final（终极检测）：终极特效——金紫星芒、密集彩带
 */
function renderIntro() {
  const i = ui.intro;
  const icon = i.kind === 'final' ? '★' : (i.kind === 'level' ? '↑' : '⚔');
  const fx = i.kind === 'grand' ? 'boss' : (i.kind === 'level' ? 'level' : 'final');
  return `
    <div class="intro-overlay fx-${fx}" data-act="intro-skip">
      ${confetti(fx)}
      <div class="big-card intro-card">
        ${i.kind === 'grand' ? '<div class="boss-badge">BOSS</div>' : ''}
        <div class="big-icon ok">${icon}</div>
        <div class="intro-kicker">${escapeHtml(i.kicker || '')}</div>
        <h2>${escapeHtml(i.title)}</h2>
        <p>${escapeHtml(i.subtitle)}</p>
        <div class="intro-hint">点击任意处继续</div>
      </div>
    </div>`;
}

/**
 * 展示过场页，ms 毫秒后执行 done 并关闭；用户点击可提前跳过。
 * 用 introSeq 防止连点/重复触发导致 done 执行多次。
 */
let introSeq = 0;
function showIntro(kind, kicker, title, subtitle, ms, done) {
  const seq = ++introSeq;
  // 开屏页接管彩带：取消上一场"错题库清空"的庆祝定时器，避免它到点重建 DOM 让动画重播
  if (ui.celebrateTimer) { clearTimeout(ui.celebrateTimer); ui.celebrateTimer = null; }
  ui.celebrate = false;
  ui.intro = { kind, kicker, title, subtitle };
  render();
  const finish = () => {
    if (seq !== introSeq || !ui.intro) return;
    introSeq++; // 失效本次定时器，避免重复
    ui.intro = null;
    render();
    if (done) done();
  };
  ui.intro.finish = finish;
  setTimeout(finish, ms);
}

/* ---------------- 交互 ---------------- */

function currentQuestion() {
  if (ui.view === 'example') return ui.exampleQ;
  return state.current.qid ? findQuestion(course, state.current.qid) : null;
}

function currentQ() {
  return state.current.qid ? findQuestion(course, state.current.qid) : null;
}

function chapterIndexForSection(lv, sectionId) {
  const chs = engine.chapterSections(course, lv.id);
  for (let i = 0; i < chs.length; i++) {
    const scope = engine.chapterScopeIds(course, lv.id, i);
    if (scope && scope.ids.includes(sectionId)) return i;
  }
  return -1;
}

function reviewQueue() {
  if (!ui.reviewMode || ui.reviewChapterIdx == null) return null;
  const lv = course.levels.find((l) => l.id === state.levelId);
  return engine.filterByEnabled(engine.chapterQuestions(course, lv.id, ui.reviewChapterIdx), state.settings).map((q) => q.id);
}

function goToQuestion(id) {
  clearTimers();
  ui.feedback = null;
  ui.noKeyNotice = false;
  ui.answerDraft = '';
  ui.selected = [];
  ui.judging = false;
  rerollOptions(); // 每进入一道题重新打乱选项，顺序不固定
  ui.view = 'question';
  const q = id ? findQuestion(course, id) : null;
  if (q && q.cardId) ui.cardId = q.cardId;
  if (q && q.sectionId) ui.sectionId = q.sectionId;
  state.current.qid = id || null;
  syncActive(id, q ? q.cardId : null);
  engine.saveState(state);
  render();
}

/** 流程条小节点 → 内容区跳到对应内容；做过的内容只读，不重做 */
function showSub(sub, stageId) {
  if (!sub) return;
  clearTimers();
  ui.feedback = null;
  ui.noKeyNotice = false;
  ui.answerDraft = '';
  ui.selected = [];
  ui.judging = false;
  ui.reviewMode = false;
  ui.reviewChapterIdx = null;
  ui.entry = 'chapters';
  ui.activeStageId = stageId || ui.activeStageId;
  ui.activeSubId = sub.id;
  const stage = buildFlow().find((s) => s.id === ui.activeStageId);
  if (stage && typeof stage.chapterIdx === 'number') state.current.chapterIdx = stage.chapterIdx;
  state.current.mode = 'study';
  if (sub.kind === 'card') {
    ui.cardId = sub.cardId;
    ui.view = 'card';
    ui.exampleQ = null;
    state.current.qid = null;
  } else if (sub.kind === 'example') {
    const card = engine.cardById(course, sub.cardId);
    ui.exampleQ = card ? engine.parseCardExample(card) : null;
    ui.cardId = sub.cardId;
    ui.view = 'example';
    state.current.qid = sub.qid;
    rerollOptions();
  } else {
    ui.view = 'question';
    state.current.qid = sub.qid;
    rerollOptions();
  }
  engine.saveState(state);
  render();
}

/** 与流程条小节点完全一致的内容块序列：卡片 → 例题 → 该卡习题 → 下一卡 → 章末 */
function flowSteps() {
  return buildFlow().flatMap((stage) => stage.subs.map((sub) => ({ sub, stageId: stage.id })));
}

/**
 * 内容区翻页：delta=-1 上一个内容块，delta=1 下一个内容块。
 * 复用流程条的 showSub，因此跳回去的题仍按既有 lastCorrect 规则只读，不重做。
 * 只在「章节学习」流程内生效，错题库/大检测/浮层打开时不接管。
 */
function nudgeContent(delta) {
  if (!course || !state || ui.feedback || ui.judging) return;
  if (ui.settingsOpen || ui.importOpen || ui.coursesOpen) return;
  if (ui.entry !== 'chapters' || state.current.mode !== 'study') return;
  if (!['card', 'example', 'question'].includes(ui.view)) return;
  const steps = flowSteps();
  if (!steps.length) return;
  let idx = -1;
  if (ui.view === 'example') idx = steps.findIndex((x) => x.sub.kind === 'example' && x.sub.cardId === ui.cardId);
  else if (ui.view === 'card') idx = steps.findIndex((x) => x.sub.kind === 'card' && x.sub.cardId === ui.cardId);
  else idx = steps.findIndex((x) => x.sub.qid === state.current.qid);
  if (idx < 0) idx = steps.findIndex((x) => x.sub.id === ui.activeSubId);
  if (idx < 0) return;
  const target = steps[idx + delta];
  if (!target) return;
  showSub(target.sub, target.stageId);
}

/** 独立进入错题库清错，随时可进 */
function openWrongBank() {
  engine.switchMode(state, 'wrong');
  ui.entry = 'wrong';
  ui.stage = 'clearWrong';
  ui.feedback = null;
  ui.reviewMode = false;
  ui.reviewChapterIdx = null;
  const qids = engine.getQueue(state, course, 'wrong');
  if (qids.length) {
    goToQuestion(qids[0]);
  } else {
    state.current.qid = null;
    ui.view = 'wrongEmpty';
    render();
  }
}

/* ---------------- 严格顺序的流程推进（调用 engine，逻辑未改） ---------------- */

function showCard(card) {
  ui.cardId = card.id;
  ui.sectionId = card.sectionId || ui.sectionId;
  ui.cardStep = 'learn';
  ui.view = 'card';
  ui.feedback = null;
  ui.exampleQ = null;
  syncActive(null, card.id);
  render();
}

function finishCardLearn(card) {
  if (!ui.reviewMode) {
    engine.markCardRead(state, card.id);
    const secCards = engine.sectionCards(course, state.levelId, card.sectionId);
    if (secCards.length && secCards.every((c) => engine.isCardRead(state, c.id))) {
      engine.markCardsRead(state, card.sectionId);
    }
    engine.switchMode(state, 'study');
  }
  const cardQs = engine.filterByEnabled(engine.cardQuestions(course, card.id), state.settings);
  const firstQ = cardQs[0];
  if (!firstQ) {
    const lv = course.levels.find((l) => l.id === state.levelId);
    const chIdx = Math.max(0, chapterIndexForSection(lv, card.sectionId));
    const cards = engine.sectionCards(course, state.levelId, engine.chapterSections(course, state.levelId)[chIdx].id);
    const idx = cards.findIndex((c) => c.id === card.id);
    if (cards[idx + 1]) { showCard(cards[idx + 1]); return; }
    // 本章卡片看完但本卡没挂题：先找本章可作答的习题（按开启题型过滤），
    // 若整章无题（空章/题被关掉）则直接结章推进，绝不落到空题视图卡死。
    const nextQ = engine.filterByEnabled(engine.chapterQuestions(course, state.levelId, chIdx), state.settings)[0];
    if (nextQ) { goToQuestion(nextQ.id); return; }
    enterChapterReviewOrComplete(chIdx);
    return;
  }
  ui.cardId = card.id;
  ui.sectionId = firstQ.sectionId || card.sectionId;
  goToQuestion(firstQ.id);
}

function enterChapterReviewOrComplete(chIdx) {
  // 章末不另安排原题重做：直接进错题库清错，清完再进下一章。
  // 本章错题和全书错题都在错题库里，按题目内容区分，不再有单独的"本章回顾"环节。
  const ls = state.levelStates[state.levelId];
  if ((ls?.wrongIds || []).length) {
    engine.switchMode(state, 'wrong');
    ui.entry = 'wrong';
    ui.stage = 'clearWrong'; ui.gate = null; ui.feedback = null;
    goToQuestion(ls.wrongIds[0]);
    return;
  }
  completeChapterAndAdvance(chIdx);
}

function completeChapterAndAdvance(chIdx) {
  engine.markChapterDone(state, course, chIdx);
  // 离开回顾态，避免流程条仍停留在被回顾的旧章节
  ui.reviewMode = false; ui.reviewChapterIdx = null;
  ui.exampleQ = null; ui.feedback = null;
  // 逐章推进：跳过空章（无卡片且无开启题型习题），直到找到有内容的章；全空则进综合。
  // 杜绝"下一章是空的 → qid=null → 空题视图 → 卡死"的死胡同。
  advanceToNextChapter(chIdx);
}

/** 直接进入综合总习题（不经过手点 gate） */
function enterComprehensive() {
  const lv = course.levels.find((l) => l.id === state.levelId);
  engine.switchMode(state, 'comprehensive');
  ui.entry = 'chapters';      // 综合题属于学习阶段
  ui.stage = 'comprehensive'; ui.gate = null; ui.feedback = null;
  const qids = engine.filterByEnabled(engine.consolidationQuestions(course, lv.id, state.settings), state.settings);
  if (!qids.length) { enterWrongBank(); return; }
  goToQuestion(qids[0].id);
}

/** 直接进入全书错题库；已清空则直接进大检测 */
function enterWrongBank() {
  const ls = state.levelStates[state.levelId];
  if (ls.wrongIds.length) {
    engine.switchMode(state, 'wrong');
    ui.entry = 'wrong';       // 左侧高亮错题库
    ui.stage = 'clearWrong'; ui.gate = null; ui.feedback = null;
    goToQuestion(ls.wrongIds[0]);
    return;
  }
  enterGrand();
}

/**
 * 进入大检测：首次进入时清空旧作答、所有题重做；
 * 若已有大检测进度（刷新恢复），则续做，不重复清空。
 */
function enterGrand() {
  const lv = currentLevel();
  const chk = engine.checkLevelClear(state, course);
  if (!engine.chaptersAllDone(state, course) || !engine.isComprehensiveDone(state, course) || !chk.wrongCleared) {
    // 守卫拦住：还原入口高亮，别让用户以为进了大检测却还在学习内容
    ui.entry = 'chapters';
    resumeFlow(); return;
  }
  const ls = state.levelStates[state.levelId];
  const fresh = !ls.grandStarted;
  // 首次进入（grandStarted=false）才清空旧作答重开；进行中/刷新续做不清
  if (fresh) engine.markGrandStarted(state, course);
  engine.switchMode(state, 'grand');
  ui.entry = 'grand';           // 左侧高亮大检测阶段
  ui.stage = 'grand'; ui.gate = null; ui.feedback = null;
  // 每次进入大检测都播过场页，让用户明确知道进入了新阶段
  showIntro('grand', '阶段切换', '大检测', `${lv.name} · 本级例题与习题随机重做，与首次对错无关`, 1800, () => {
    const qids = engine.getQueue(state, course);
    if (!qids.length) { finishGrand(); return; }
    goToQuestion(qids[0]);
  });
}

/** 大检测作答完成 → 统一进错题库清错，清完进下一级（大检测=超级章末检测） */
function finishGrand() {
  engine.markGrandQueueDone(state, course);
  const ls = state.levelStates[state.levelId];
  if (ls.wrongIds.length) {
    state.wrongExit = 'grand';
    engine.switchMode(state, 'wrong');
    ui.entry = 'wrong';
    ui.stage = 'clearWrong'; ui.gate = null; ui.feedback = null;
    goToQuestion(ls.wrongIds[0]);
    return;
  }
  // 大检测全对、没有错题：直接收尾
  onGrandWrongCleared();
}

/** 大检测的错题库清空后：本级通关 → 进入下一级；已是最后一级 → 进终极检测 */
function onGrandWrongCleared() {
  engine.finishGrandWrongClear(state, course);
  const idx = course.levels.findIndex((l) => l.id === state.levelId);
  const next = course.levels[idx + 1];
  if (next) {
    engine.switchLevel(state, course, next.id);
    ui.entry = 'chapters';
    ui.stage = 'chapters';
    // 进入下一集开屏动画（清空错题的庆祝动画在错题库清空时已经播放）
    showIntro('level', '恭喜通关', `进入${next.name}`, '新的一集已解锁，从知识卡片开始学习', 1800, () => {
      resumeFlow();
    });
    return;
  }
  // 最后一级完成 → 进终极检测
  enterFinal();
}

/** 进入终极检测：三级所有题目随机混合；首次进入清空旧作答，刷新续做不清 */
function enterFinal() {
  if (!state.final || !state.final.started) engine.markFinalStarted(state, course);
  engine.switchMode(state, 'final');
  ui.entry = 'final'; ui.stage = 'final'; ui.gate = null; ui.feedback = null;
  ui.reviewMode = false; ui.reviewChapterIdx = null;
  showIntro('final', '最后阶段', '终极检测', '三级全部例题与习题随机混合，做完全部并清空错题库即通关', 2000, () => {
    const qids = engine.getQueue(state, course, 'final');
    if (!qids.length) { finishFinal(); return; }
    goToQuestion(qids[0]);
  });
}

/** 终极检测作答完成 → 统一进终极错题库清错，清完课程通关 */
function finishFinal() {
  engine.markFinalQueueDone(state, course);
  if ((state.final.wrongIds || []).length) {
    state.wrongExit = 'final';
    engine.switchMode(state, 'finalWrong');
    ui.entry = 'final'; ui.stage = 'finalWrong'; ui.gate = null; ui.feedback = null;
    goToQuestion(state.final.wrongIds[0]);
    return;
  }
  onFinalWrongCleared();
}

/** 终极检测错题库清空 → 课程通关 */
function onFinalWrongCleared() {
  engine.finishFinalClear(state, course);
  ui.view = 'coursecleared';
  ui.feedback = null;
  render();
}

function exitReview() {
  ui.feedback = null; ui.exampleQ = null;
  resumeFlow();
  showToast('已返回学习流程');
}

/** 该章在「当前开启题型」下是否有可学内容（卡片或题）。空目录/题被关掉都算空章。 */
function chapterHasContent(lv, chIdx) {
  const chs = engine.chapterSections(course, lv.id);
  const ch = chs[chIdx];
  if (!ch) return false;
  const cards = engine.sectionCards(course, lv.id, ch.id);
  const qs = engine.filterByEnabled(engine.chapterQuestions(course, lv.id, chIdx), state.settings);
  return cards.length > 0 || qs.length > 0;
}

/** 进入某章学习：有未读卡片先看卡片，否则进第一道开启题型的题。返回是否成功进入。 */
function enterChapterStudy(lv, chIdx) {
  const chs = engine.chapterSections(course, lv.id);
  const ch = chs[chIdx];
  const cards = ch ? engine.sectionCards(course, lv.id, ch.id) : [];
  const card = cards.find((c) => !engine.isCardRead(state, c.id)) || cards[0];
  if (card) { showCard(card); return true; }
  const q = engine.filterByEnabled(engine.chapterQuestions(course, lv.id, chIdx), state.settings)[0];
  if (q) { goToQuestion(q.id); return true; }
  return false; // 真正的空章
}

/** 从 chIdx 之后找下一个非空章进入；跳过并把空章直接标记完成；全空则进综合。 */
function advanceToNextChapter(chIdx) {
  const lv = currentLevel();
  const chs = engine.chapterSections(course, lv.id);
  for (let i = chIdx + 1; i < chs.length; i++) {
    if (!chapterHasContent(lv, i)) {
      engine.markChapterDone(state, course, i); // 空章顺手完成，保证解锁链不断
      continue;
    }
    state.current.chapterIdx = i;
    engine.switchMode(state, 'study');
    enterChapterStudy(lv, i);
    return;
  }
  // 所有章走完（或全是空章）→ 直接进入综合题
  enterComprehensive();
}

function resumeFlow() {
  const lv = course.levels.find((l) => l.id === state.levelId);
  ui.reviewMode = false; ui.reviewChapterIdx = null; ui.feedback = null;
  // 章末已学完但未完成、且错题库有题：接续清错（清完进下一章），刷新也能续上。
  // 不再有单独的 chapterReview 模式；本章错题按内容从错题库推导。
  const resumeChIdx = engine.currentChapterIndex(state, course, lv.id);
  if (engine.chapterStudyComplete(state, course, lv.id, resumeChIdx) &&
      !engine.isChapterDone(state, course, lv.id, resumeChIdx) &&
      (state.levelStates[lv.id]?.wrongIds || []).length) {
    enterChapterReviewOrComplete(resumeChIdx);
    return;
  }
  const chs = engine.chapterSections(course, lv.id);
  // 刷新/回看可能打断章末的标记写入；先把"实际已做完"的章补上完成标记，避免下一章误锁
  chs.forEach((_, i) => engine.repairChapterCompletion(state, course, lv.id, i));
  const chIdx = engine.currentChapterIndex(state, course, lv.id);
  if (chIdx < chs.length && !engine.isChapterDone(state, course, lv.id, chIdx)) {
    state.current.chapterIdx = chIdx;
    engine.switchMode(state, 'study');
    if (!chapterHasContent(lv, chIdx)) {
      // 当前章是空章：直接完成并从后面找有内容的章，绝不落到空题视图卡死
      completeChapterAndAdvance(chIdx); return;
    }
    enterChapterStudy(lv, chIdx);
    return;
  }
  if (!engine.isComprehensiveDone(state, course, lv.id)) { enterComprehensive(); return; }
  const ls = state.levelStates[lv.id];
  if (ls.wrongIds.length) { enterWrongBank(); return; }
  if (!ls.grandDone) { enterGrand(); return; }
  if (!ls.grandWrongCleared) {
    // 大检测作答完成但错题库还没清：统一进错题库，清完进下一级/终极检测
    if (ls.wrongIds.length) {
      state.wrongExit = 'grand';
      engine.switchMode(state, 'wrong');
      ui.entry = 'wrong'; ui.stage = 'clearWrong'; ui.gate = null; ui.feedback = null;
      goToQuestion(ls.wrongIds[0]); return;
    }
    onGrandWrongCleared(); return;
  }
  ui.view = engine.checkLevelClear(state, course).cleared ? 'levelcleared' : 'granddone'; render();
}

function goNext() {
  if (ui.view === 'example') {
    const card = engine.cardById(course, ui.cardId);
    if (card) finishCardLearn(card);
    return;
  }
  if (ui.reviewMode) {
    const qids = reviewQueue() || [];
    const idx = qids.indexOf(state.current.qid);
    const next = idx >= 0 ? qids[idx + 1] : null;
    if (next) { goToQuestion(next); return; }
    exitReview(); return;
  }
  const q = currentQ();
  if (!q) {
    // 空题视图（空章 / 题被题型开关关掉）时“下一章”也必须能推进，
    // 否则用户会卡在一句“没有可作答的题目”上，既不能前进也退不出去。
    resumeFlow(); return;
  }
  const mode = state.current.mode;

  // 还债模式：只刷单一题型，队列空则该级别该题型还清 → 推进到下一欠债级别或回原进度
  if (mode === 'debt') {
    const dq = engine.getQueue(state, course, 'debt');
    const di = dq.indexOf(q.id);
    const dnext = di >= 0 ? (dq[di + 1] || null) : (dq[0] || null);
    if (dnext) { goToQuestion(dnext); return; }
    const r = engine.advanceDebt(state, course);
    if (r.done) {
      if (Array.isArray(state.settings.debtTypes)) {
        pendingSettings = { ...(pendingSettings || {}), debtTypes: state.settings.debtTypes };
        store.writeGlobalSettings(pendingSettings);
      }
      showToast('题型欠债已还清，回到原进度');
      ui.debtNotice = false;
      render();
    } else {
      // 切到下一个欠债级别后，同样要把新队列第一题填进去，不能停在空题视图
      showToast(`继续补 ${r.next.name} 的欠债`);
      const ndq = engine.getQueue(state, course, 'debt');
      if (ndq[0]) { goToQuestion(ndq[0]); }
      else { ui.view = 'question'; ui.feedback = null; render(); }
    }
    return;
  }

  // 非 debt 模式下，若存在欠债，强制先还
  if (enforceDebtGate()) { render(); return; }

  // 题型开关刚变化：当前题已做完，此刻消费标记
  if (ui.pendingTypeChange) {
    ui.pendingTypeChange = false;
    const fresh = engine.getQueue(state, course, mode);
    if (fresh.length && !fresh.includes(q.id)) { goToQuestion(fresh[0]); return; }
  }

  const queue = engine.getQueue(state, course, mode);
  const idx = queue.indexOf(q.id);
  // 错题（wrong / grandWrong / chapterReview）做对后会被 commitAnswer 移出队列，
  // idx 变成 -1。此时必须取剩余队列的第一题继续清错，绝不能当成"队尾"，
  // 否则会落回下面的结束分支、重新显示这道刚做对的题（用户以为"没清掉"）。
  const next = idx >= 0 ? (queue[idx + 1] || null) : (queue[0] || null);
  if (next) {
    if (mode === 'study') {
      const nextQ = findQuestion(course, next);
      if (nextQ && nextQ.cardId && nextQ.cardId !== q.cardId) {
        const card = engine.cardById(course, nextQ.cardId);
        if (card && !engine.isCardRead(state, card.id)) { showCard(card); return; }
      }
    }
    goToQuestion(next);
    return;
  }
  if (mode === 'study') {
    const chIdx = engine.currentChapterIndex(state, course, state.levelId);
    const ls = state.levelStates[state.levelId];
    if (!engine.chapterStudyComplete(state, course, state.levelId, chIdx)) {
      const ch = engine.chapterSections(course, state.levelId)[chIdx];
      const cards = engine.sectionCards(course, state.levelId, ch.id);
      // 被题型关掉的例题视为跳过，不再找它、不再把用户拉回卡片（否则会打转）
      const card = cards.find((c) =>
        !engine.isCardRead(state, c.id) ||
        (engine.cardExampleEnabled(c, state.settings) && !engine.isExampleDone(state, c.id))
      );
      if (card) { showCard(card); return; }
      // 卡片和例题都已完成、但仍有本章题没做过：回到第一道未做的题。
      // 否则会直接结章，studiedIds 缺题导致 checkLevelClear 永远不通过。
      const pending = engine.filterByEnabled(engine.chapterQuestions(course, state.levelId, chIdx), state.settings)
        .find((q) => !ls.studiedIds.includes(q.id));
      if (pending) { goToQuestion(pending.id); return; }
    }
    enterChapterReviewOrComplete(chIdx);
    return;
  }
  if (mode === 'chapterReview') {
    // 兼容旧存档里残留的 chapterReview 模式：统一转到错题库清错，不再单独处理。
    const chIdx = engine.currentChapterIndex(state, course, state.levelId);
    enterChapterReviewOrComplete(chIdx);
    return;
  }
  if (mode === 'comprehensive') {
    engine.markComprehensiveDone(state);
    enterWrongBank();   // 综合做完自动进错题库（已清空则直接大检测）
    return;
  }
  if (mode === 'grand') {
    finishGrand();      // 大检测做完统一进错题库清错
    return;
  }
  if (mode === 'grandWrong') {
    // 兼容旧存档：大检测错题本清空后进下一级或终极检测
    onGrandWrongCleared(); return;
  }
  if (mode === 'final') {
    finishFinal();      // 终极检测做完统一进终极错题库
    return;
  }
  if (mode === 'finalWrong') {
    // 终极错题库清空 → 课程通关
    onFinalWrongCleared(); return;
  }
  if (mode === 'wrong') {
    // 错题库清空后的去向，取决于进入错题库前记下的意图（持久化，刷新不丢）。
    const exit = state.wrongExit;
    state.wrongExit = null;
    if (exit === 'final') { onFinalWrongCleared(); return; }
    if (exit === 'grand') { onGrandWrongCleared(); return; }
    // 章末清错：当前章已学完但还没标记完成 → 完成它并进下一章（内容推导）
    const chIdx = engine.currentChapterIndex(state, course, state.levelId);
    if (engine.chapterStudyComplete(state, course, state.levelId, chIdx) &&
        !engine.isChapterDone(state, course, state.levelId, chIdx)) {
      ui.entry = 'chapters';
      completeChapterAndAdvance(chIdx);
      return;
    }
    enterGrand();
    return;
  }
  // 兜底：未知模式按当前进度自动恢复，不停手点关口
  resumeFlow();
}

async function submitAnswer(manual = false) {
  const q = currentQuestion();
  if (!q || ui.judging || ui.feedback) return;
  clearTimers();

  let answer;
  if (q.type === 'choice') {
    if (!ui.selected.length) {
      showToast('先选一个答案', 'warn');
      return;
    }
    const opts = shuffledOptions(q);
    const texts = ui.selected
      .map((L) => opts.find((o) => o.displayLabel === L)?.text || '')
      .filter(Boolean);
    answer = 'text:' + texts.join('||');
  } else {
    answer = ui.answerDraft.trim();
    if (!answer) {
      showToast('先写下你的答案', 'warn');
      return;
    }
  }

  ui.judging = true;
  render();
  const evaluation = await engine.evaluateAnswer(q, answer, effectiveSettings());
  ui.judging = false;

  // 没配 AI Key 的主观题：不提交、不判错、保留答案，提示去设置（选择题不依赖 AI）
  if (evaluation.error === 'NO_API_KEY' && q.type !== 'choice') {
    ui.noKeyNotice = true;
    render();
    return;
  }
  ui.noKeyNotice = false;

  const isExample = ui.view === 'example';
  let result;
  if (isExample) {
    result = ui.reviewMode
      ? {
          correct: evaluation.correct === true,
          score: evaluation.score ?? 0,
          feedback: evaluation.feedback || '',
          points: evaluation.points || [],
          error: evaluation.error || null,
          isFirst: true,
          showExplanation: !evaluation.correct || !(state.attempts[q.id]?.count > 0),
          retryInPlace: !evaluation.correct,
        }
      : engine.commitExampleAnswer(state, ui.cardId, answer, evaluation);
  } else {
    result = engine.commitAnswer(state, course, q.id, answer, evaluation, ui.reviewMode);
  }
  ui.feedback = result;
  ui.selected = [];
  ui.answerDraft = '';
  render();

  if (!isExample && !ui.reviewMode) engine.checkLevelClear(state, course);
  if (result.removedFromWrong && result.wrongCount === 0) {
    ui.celebrate = true;
    render();
    if (ui.celebrateTimer) clearTimeout(ui.celebrateTimer);
    ui.celebrateTimer = setTimeout(() => {
      ui.celebrateTimer = null;
      ui.celebrate = false;
      render();
    }, 2400);
  }
  // 只有整张解析卡无需滚动时才自动前进；需要滚动的解析必须由用户读完再点一次
  if (result.correct && !result.showExplanation) {
    const fbCard = root.querySelector('.feedback-card');
    const needsScroll = fbCard && fbCard.scrollHeight > fbCard.clientHeight + 4;
    if (!needsScroll) {
      ui.advanceTimer = setTimeout(() => {
        ui.advanceTimer = null;
        if (ui.feedback) goNext();
      }, 1100);
    }
  }
}

function resetProgress() {
  if (!window.confirm('确定重置本课程的刷进度、错题和大检测记录吗？此操作不可撤销。')) return;
  state = engine.resetProgress(course, courseKey);
  injectGlobalSettings(); // 重置只清进度，不清全局 Key
  engine.saveState(state);
  ui.feedback = null;
  ui.reviewMode = false; ui.reviewChapterIdx = null; ui.exampleQ = null;
  ui.entry = 'chapters'; ui.chapterExpanded = false;
  const first = course.levels[0];
  state.current = { mode: 'study', qid: null, index: 0, chapterIdx: 0 };
  const firstCard = engine.firstLevelCard(course, first.id);
  if (firstCard) {
    ui.cardId = firstCard.id;
    ui.sectionId = firstCard.sectionId;
    ui.cardStep = 'learn'; ui.stage = 'chapters'; ui.gate = null;
    ui.view = 'card';
    syncActive(null, firstCard.id);
  } else {
    const sec = first.sections.find((s) => s.type === 'overview') || first.sections[0];
    ui.sectionId = sec ? sec.id : null;
    ui.view = 'cards';
  }
  render();
  showToast('进度已重置，请从卡片重新学起');
}

// 滚动保护：卡片/解析在各自容器内滚动（触摸滑动、惯性、滚轮、点停惯性）都不算翻页或“继续”。
// 任何容器滚动后的一小段时间内，翻页/继续/作答类点击一律忽略，必须再明确点一次。
const SCROLL_GUARD_MS = 420;
let lastScrollAt = 0;
let touchStartPt = null;
let gestureMoved = false;
const NAV_EXCLUDE = 'button, input, textarea, select, a, label, [data-act], .overlay, .feedback-card';
// 紧跟在滚动之后、容易被“停滚动的那一下”误触发的点击目标
const SCROLL_SENSITIVE = '[data-act="pick"], [data-act="submit-answer"], [data-act="card-done"], [data-act="card-example"], [data-act="cards-done"], [data-act="start-studying"]';

/** 判断落点是否在内容区的可翻页空白处，并返回左/右半区方向 */
function contentNavSide(target, clientX) {
  if (!target || typeof target.closest !== 'function') return 0;
  const contentEl = target.closest('#content');
  if (!contentEl || target.closest(NAV_EXCLUDE)) return 0;
  // 知识点卡片只读：正文任何位置都不翻页，必须精准点按钮才前进，避免误触乱跳
  if (ui.view === 'card' || ui.view === 'cards') return 0;
  const rect = contentEl.getBoundingClientRect();
  if (!rect || !rect.width) return 0;
  return clientX < rect.left + rect.width / 2 ? -1 : 1;
}

/** 窄屏抽屉开合：只切类名和遮罩，不整体重绘，避免内容区滚动位置被重置 */
function syncSidebarDom() {
  const sb = root.querySelector('.sidebar');
  if (sb) sb.classList.toggle('open', ui.sidebarOpen);
  const oldMask = root.querySelector('.sidebar-mask');
  if (ui.sidebarOpen) {
    if (!oldMask) {
      const mask = document.createElement('div');
      mask.className = 'sidebar-mask';
      mask.dataset.act = 'toggle-sidebar';
      mask.setAttribute('aria-hidden', 'true');
      root.appendChild(mask);
    }
  } else if (oldMask) {
    oldMask.remove();
  }
}

// scroll 不冒泡，用捕获阶段才能拿到所有内部容器的滚动；滚动时顺手取消自动前进
root.addEventListener('scroll', () => {
  lastScrollAt = Date.now();
  if (ui.advanceTimer) {
    clearTimeout(ui.advanceTimer);
    ui.advanceTimer = null;
  }
}, true);

root.addEventListener('touchstart', (e) => {
  const t = e.touches && e.touches[0];
  if (!t) return;
  touchStartPt = { x: t.clientX, y: t.clientY };
  gestureMoved = false;
}, { passive: true });

root.addEventListener('touchmove', (e) => {
  const t = e.touches && e.touches[0];
  if (!t || !touchStartPt) return;
  if (Math.abs(t.clientX - touchStartPt.x) > 8 || Math.abs(t.clientY - touchStartPt.y) > 8) {
    gestureMoved = true;
    lastScrollAt = Date.now();
  }
}, { passive: true });

root.addEventListener('touchend', () => {
  // 滑动结束（含惯性刚开始）后保持保护窗口，避免补发的 click 被当成翻页
  if (gestureMoved) lastScrollAt = Date.now();
  setTimeout(() => { gestureMoved = false; }, SCROLL_GUARD_MS);
}, { passive: true });

root.addEventListener('click', (e) => {
  const target = e.target && e.target.nodeType === 1 ? e.target : (e.target && e.target.parentElement) || null;
  const scrolled = Date.now() - lastScrollAt < SCROLL_GUARD_MS;
  if (scrolled && target && typeof target.closest === 'function') {
    // 这一下只当“停住滚动”：解析层不前进、遮罩不关闭、选项/作答不被误触
    if (target.closest('.overlay')) return;
    if (target.classList.contains('modal-mask')) return;
    if (target.closest('#content') && target.closest(SCROLL_SENSITIVE)) return;
  }
  // 内容区本身可点：左半区上一块、右半区下一块，不渲染任何大按钮（刚滚动过则先不翻页）
  if (!scrolled) {
    const side = contentNavSide(e.target, e.clientX);
    if (side) { nudgeContent(side); return; }
  }
  const el = target && target.closest ? target.closest('[data-act]') : null;
  if (!el) return;
  const act = el.dataset.act;

  if (act === 'toggle-sidebar') { ui.sidebarOpen = !ui.sidebarOpen; syncSidebarDom(); return; }
  // 在抽屉里选入口/章节后自动收起抽屉（展开章节列表本身不算“选完”）
  if (ui.sidebarOpen && el.closest('.sidebar') && act !== 'toggle-chapters' && act !== 'expand-chapters') {
    ui.sidebarOpen = false;
    syncSidebarDom();
  }

  if (act === 'overlay-noop') return;
  if (act === 'use-demo') {
    ui.importOpen = false; ui.coursesOpen = false;
    importMarkdown(DEMO_MARKDOWN, '内置示例课程.md');
    return;
  }
  if (act === 'use-population') {
    ui.importOpen = false; ui.coursesOpen = false;
    importMarkdown(POPULATION_MARKDOWN, '人口理论与思想_两书精读.md');
    return;
  }
  if (act === 'open-settings') { stopReading(); ui.settingsOpen = true; render(); return; }
  if (act === 'test-read-rate') { playReadSample(); return; }
  if (act === 'toggle-read') {
    if (readState.active) stopReading(true);
    else {
      startReading();
      ui.autoReadCardId = ui.cardId; // 手动触发后不再被自动朗读重复启动
      render();
    }
    return;
  }
  if (act === 'open-import') { ui.importOpen = true; ui.coursesOpen = false; render(); return; }
  if (act === 'open-courses') { ui.coursesOpen = true; render(); return; }
  if (act === 'choose-directory') { pickDirFlow(); return; }
  if (act === 'close-modals') {
    ui.settingsOpen = false; ui.importOpen = false; ui.coursesOpen = false;
    render(); return;
  }
  if (act === 'go-welcome') { course = null; state = null; render(); return; }

  if (act === 'switch-course') {
    const key = el.dataset.course;
    if (!key || key === courseKey) { ui.coursesOpen = false; render(); return; }
    openCourse(key)
      .then(() => { ui.coursesOpen = false; render(); })
      .catch((e) => showToast(formatContentError(e), 'warn'));
    return;
  }

  if (act === 'delete-course') {
    const key = el.dataset.course;
    if (!key) return;
    if (!window.confirm(`确定删除课程「${key}」吗？该课程的 Markdown 和进度文件都会被删除，且不可恢复。`)) return;
    (async () => {
      await store.deleteCourse(key);
      courses = await store.listCourses();
      if (key === courseKey) {
        course = null; state = null; courseKey = '';
        const next = courses[0];
        if (next) await openCourse(next);
      }
      render();
      showToast(`课程「${key}」已删除`);
    })().catch((e) => showToast('删除课程失败：' + (e.message || e), 'warn'));
    return;
  }

  if (act === 'save-settings') {
    const modelPick = document.getElementById('set-model-pick');
    const pickedModel = modelPick && modelPick.value !== CUSTOM_MODEL ? modelPick.value : '';
    // 题型开关：读所有勾选的 checkbox，至少保留一种
    const typeEls = typeof document.querySelectorAll === 'function'
      ? [...document.querySelectorAll('[data-type-key]')] : [];
    const pickedTypes = typeEls.filter((el) => el.checked).map((el) => el.dataset.typeKey);
    if (typeEls.length && !pickedTypes.length) { showToast('至少保留一种题型', 'warn'); return; }
    if (!pickedTypes.length) pickedTypes.push(...engine.normalizeEnabledTypes((effectiveSettings()).enabledTypes));
    // 检测变化；新开的题型标记为欠债；还清销账的不重复加。
    const before = engine.normalizeEnabledTypes((effectiveSettings()).enabledTypes);
    const after = engine.normalizeEnabledTypes(pickedTypes);
    const changed = before.length !== after.length || before.some((k, i) => k !== after[i]);
    const prevDebt = Array.isArray(effectiveSettings().debtTypes) ? effectiveSettings().debtTypes : [];
    const newlyOpened = after.filter((k) => !before.includes(k));
    const debtTypes = [...new Set([...prevDebt, ...newlyOpened])].filter((k) => after.includes(k));
    const values = {
      provider: document.getElementById('set-provider')?.value || 'custom',
      apiKey: document.getElementById('set-key').value.trim(),
      apiBase: document.getElementById('set-base').value.trim() || 'https://api.openai.com/v1',
      model: document.getElementById('set-model').value.trim() || pickedModel || engine.DEFAULT_SETTINGS.model,
      enabledTypes: after,
      debtTypes,
      readEnabled: document.getElementById('set-read-enabled') ? document.getElementById('set-read-enabled').checked : true,
      readAuto: !!(document.getElementById('set-read-auto') && document.getElementById('set-read-auto').checked),
      readRate: clampRate(document.getElementById('set-read-rate') ? document.getElementById('set-read-rate').value : 1),
    };
    // 设置是全局的：欢迎页（无课程）也必须先写 localStorage，刷新 / 换课程都还在
    store.writeGlobalSettings(values);
    pendingSettings = { ...(pendingSettings || {}), ...values };
    if (state) engine.saveSettings(state, values);
    if (values.apiKey) ui.noKeyNotice = false;
    if (changed && state) {
      engine.recomputeAllClears(state, course);
      ui.debtNotice = engine.computeDebt(state, course, values).length > 0;
      // 题型开关立即生效：当前题若被关掉，马上切到新队列，别让用户以为开关没用
      const curQ = ui.view === 'question' && state.current.qid ? findQuestion(course, state.current.qid) : null;
      if (curQ && !engine.questionEnabled(curQ, values)) {
        ui.feedback = null; ui.exampleQ = null; ui.settingsOpen = false;
        resumeFlow();
        showToast('设置已保存 · 已按新题型重新筛题');
        return;
      }
      // 当前例题所属题型被关掉：退回卡片
      if (ui.view === 'example' && ui.exampleQ &&
          !engine.questionEnabled({ type: 'choice', subtype: ui.exampleQ.subtype }, values)) {
        ui.view = 'card'; ui.exampleQ = null; ui.feedback = null;
      }
    }
    ui.settingsOpen = false;
    render();
    showToast(changed ? '设置已保存 · 题型已更新' : '设置已保存');
    return;
  }

  if (act === 'start-debt') {
    const target = engine.startDebt(state, course, effectiveSettings());
    if (!target) { showToast('没有需要补的题型'); ui.debtNotice = false; render(); return; }
    const qids = engine.getQueue(state, course, 'debt');
    state.current.qid = qids[0] || null;
    ui.view = 'question'; ui.feedback = null; ui.answerDraft = ''; ui.selected = [];
    render();
    showToast(`补 ${target.levelName} 的${target.typeName}（只刷该题型）`);
    return;
  }

  if (act === 'copy-prompt') {
    fetch('./prompt.txt')
      .then((r) => r.text())
      .then((t) => {
        if (navigator.clipboard) navigator.clipboard.writeText(t);
        showToast('内容生成 Prompt 已复制');
      })
      .catch(() => showToast('复制失败，请手动打开 prompt.txt', 'warn'));
    return;
  }

  if (act === 'do-import') {
    const file = document.getElementById('md-file')?.files?.[0];
    if (!file) { showToast('请先选择文件', 'warn'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      ui.importOpen = false;
      importMarkdown(String(reader.result), file.name)
        .catch((e) => showToast('导入失败：' + (e.message || e), 'warn'));
    };
    reader.onerror = () => showToast('读取文件失败', 'warn');
    reader.readAsText(file);
    return;
  }

  if (!course) return;

  if (act === 'switch-level') {
    const ok = engine.switchLevel(state, course, el.dataset.level);
    if (!ok) { showToast('先完成上一级才能解锁', 'warn'); return; }
    ui.settingsOpen = false;
    ui.feedback = null;
    const lv = course.levels.find((l) => l.id === state.levelId);
    const firstCard = engine.firstLevelCard(course, lv.id);
    ui.stage = 'chapters'; ui.entry = 'chapters'; ui.cardStep = 'learn'; ui.gate = null;
    ui.chapterExpanded = false; ui.activeStageId = null; ui.activeSubId = null;
    if (firstCard) {
      ui.cardId = firstCard.id;
      ui.sectionId = firstCard.sectionId;
      ui.view = 'card';
      syncActive(null, firstCard.id);
    } else {
      const sec = lv.sections.find((s) => s.type === 'overview' || s.type === 'logic') || lv.sections[0];
      ui.sectionId = sec ? sec.id : null;
      // 无卡片：交给 resumeFlow 走完整流程（空章会自动跳过，不会落到空题视图）
      resumeFlow(); return;
    }
    render();
    return;
  }

  if (act === 'switch-mode') {
    showToast('请按学习流程前进，不能跳过任意一步', 'warn');
    resumeFlow();
    return;
  }

  if (act === 'resume-flow') { resumeFlow(); return; }

  if (act === 'skip-empty') {
    // 空内容跳过：把卡住的当前章按“已完成”处理，再推进到下一处有内容的环节。
    const lv = currentLevel();
    const chIdx = engine.currentChapterIndex(state, course, lv.id);
    if (state.current.mode === 'study' && chIdx >= 0 && chIdx < engine.chapterSections(course, lv.id).length) {
      completeChapterAndAdvance(chIdx);
    } else {
      resumeFlow();
    }
    return;
  }

  if (act === 'toggle-chapters') { ui.chapterExpanded = !ui.chapterExpanded; render(); return; }
  if (act === 'expand-chapters') { ui.chapterExpanded = true; render(); return; }

  if (act === 'entry') {
    const key = el.dataset.entry;
    ui.entry = key;
    if (key === 'chapters') {
      resumeFlow();
    } else if (key === 'grand') {
      if (!engine.canEnterGrand(state, course)) { ui.entry = 'chapters'; showToast('先完成本章学习、综合题并清空错题库', 'warn'); resumeFlow(); return; }
      enterGrand();
    } else if (key === 'final') {
      if (!engine.canEnterFinal(state, course)) { showToast('三级全部通关后才能进入终极检测', 'warn'); return; }
      enterFinal();
    } else if (key === 'wrong') {
      openWrongBank();
    }
    return;
  }

  if (act === 'flow-stage') {
    const stage = buildFlow().find((s) => s.id === el.dataset.stage);
    if (!stage) return;
    ui.activeStageId = stage.id;
    showSub(stage.subs[0], stage.id);
    return;
  }

  if (act === 'flow-sub') {
    const stages = buildFlow();
    const stage = stages.find((s) => s.id === el.dataset.stage);
    if (!stage) return;
    const sub = stage.subs.find((x) => x.id === el.dataset.sub);
    if (!sub) return;
    showSub(sub, stage.id);
    return;
  }

  if (act === 'open-chapter') {
    const idx = Number(el.dataset.chapter);
    const lv = course.levels.find((l) => l.id === state.levelId);
    // 若上一章实际已做完但标记缺失（刷新/回看打断），先自愈再判断解锁
    engine.chapterSections(course, lv.id).forEach((_, i) => engine.repairChapterCompletion(state, course, lv.id, i));
    if (!engine.isChapterUnlocked(state, course, lv.id, idx)) {
      showToast('先完成上一章，才能解锁本章', 'warn'); return;
    }
    ui.chapterExpanded = false;
    if (engine.isChapterDone(state, course, lv.id, idx)) {
      ui.reviewMode = true; ui.reviewChapterIdx = idx;
      ui.feedback = null; ui.exampleQ = null;
      const ch = engine.chapterSections(course, lv.id)[idx];
      const card = engine.sectionCards(course, lv.id, ch.id)[0];
      const revQ = engine.filterByEnabled(engine.chapterQuestions(course, lv.id, idx), state.settings)[0];
      if (card) {
        ui.cardId = card.id; ui.sectionId = card.sectionId;
        ui.cardStep = 'learn'; ui.view = 'card';
        syncActive(null, card.id);
      } else if (revQ) {
        state.current.qid = revQ.id;
        rerollOptions();
        ui.view = 'question';
        syncActive(revQ.id, null);
      } else {
        // 空章无可回顾内容：退回学习流程，不落到空题视图
        ui.reviewMode = false; ui.reviewChapterIdx = null;
        showToast('本章没有可回顾的内容', 'warn'); resumeFlow(); return;
      }
      showToast('正在回顾已完成的章节（不影响进度）');
      render(); return;
    }
    // 未完成章：空章（无卡片且无开启题型习题）直接标记完成并推进，不停在空题视图
    if (!chapterHasContent(lv, idx)) {
      engine.markChapterDone(state, course, idx);
      showToast('本章没有可学习内容，已跳过');
      advanceToNextChapter(idx); return;
    }
    ui.reviewMode = false; ui.reviewChapterIdx = null;
    state.current.chapterIdx = idx;
    engine.switchMode(state, 'study');
    enterChapterStudy(lv, idx);
    return;
  }

  if (act === 'exit-review') { exitReview(); return; }

  if (act === 'card-example') {
    const lv = course.levels.find((l) => l.id === state.levelId);
    const card = lv.cards.find((c) => c.id === ui.cardId) || lv.cards[0];
    const ex = card ? engine.parseCardExample(card) : null;
    if (!ex) { ui.cardStep = 'learn'; showToast('本卡没有例题', 'warn'); render(); return; }
    ui.exampleQ = ex;
    ui.cardStep = 'example';
    ui.view = 'example';
    ui.feedback = null; ui.selected = []; ui.answerDraft = '';
    rerollOptions(); // 进入例题重新打乱选项
    syncActive(ex.id, card.id);
    render();
    return;
  }

  if (act === 'gate-chapter-review') {
    const chIdx = engine.currentChapterIndex(state, course, state.levelId);
    if (!engine.chapterStudyComplete(state, course, state.levelId, chIdx)) {
      showToast('先把本章卡片、例题、习题、章后习题做完', 'warn'); resumeFlow(); return;
    }
    // 章末统一进错题库清错，清完进下一章；不再单独的"本章回顾"关卡
    enterChapterReviewOrComplete(chIdx);
    return;
  }

  if (act === 'gate-comprehensive') {
    enterComprehensive(); return;
  }

  if (act === 'gate-clear-wrong') {
    enterWrongBank(); return;
  }

  if (act === 'gate-grand') {
    enterGrand(); return;
  }

  if (act === 'gate-grand-wrong') {
    if (!state.levelStates[state.levelId].grandDone) { showToast('先完成大检测作答', 'warn'); resumeFlow(); return; }
    // 统一进错题库清错，清完进下一级/终极检测
    const ls = state.levelStates[state.levelId];
    if (ls.wrongIds.length) {
      state.wrongExit = 'grand';
      engine.switchMode(state, 'wrong');
      ui.entry = 'wrong'; ui.stage = 'clearWrong'; ui.gate = null; ui.feedback = null;
      goToQuestion(ls.wrongIds[0]); return;
    }
    onGrandWrongCleared(); return;
  }

  if (act === 'card-done') {
    const lv = course.levels.find((l) => l.id === state.levelId);
    const card = lv.cards.find((c) => c.id === ui.cardId) || lv.cards[0];
    if (!card) { showToast('没有可学的卡片', 'warn'); return; }
    ui.stage = 'chapters'; ui.cardStep = 'learn'; ui.gate = null;
    finishCardLearn(card);
    return;
  }

  if (act === 'cards-done') {
    if (ui.sectionId) engine.markCardsRead(state, ui.sectionId);
    engine.switchMode(state, 'study');
    const lv = course.levels.find((l) => l.id === state.levelId);
    const enabled = engine.filterByEnabled(lv.questions, state.settings);
    const firstQ = enabled.find((q) => q.sectionId === ui.sectionId) || enabled[0];
    if (!firstQ) { resumeFlow(); return; } // 本节/本级无开启题型的题：按流程推进，不停手
    state.current.qid = firstQ.id;
    rerollOptions();
    ui.view = 'question';
    ui.feedback = null;
    render();
    return;
  }

  if (act === 'start-studying') {
    engine.switchMode(state, 'study');
    const lv = course.levels.find((l) => l.id === state.levelId);
    const sec = lv.sections.find((s) => s.id === ui.sectionId);
    if (sec && engine.sectionHasCards(course, state.levelId, sec.id) && !engine.areCardsRead(state, sec.id)) {
      ui.view = 'cards';
      showToast('先学完本节知识卡片，再开始做题', 'warn');
      return;
    }
    const enabled = engine.filterByEnabled(lv.questions, state.settings);
    const firstQ = enabled.find((q) => q.sectionId === ui.sectionId) || enabled[0];
    if (!firstQ) { resumeFlow(); return; } // 无开启题型的题：按流程推进，不停在空题视图
    state.current.qid = firstQ.id;
    rerollOptions();
    ui.view = 'question';
    ui.feedback = null;
    render();
    return;
}

  if (act === 'jump-q') { goToQuestion(el.dataset.qid); return; }
  if (act === 'intro-skip') {
    if (ui.intro && ui.intro.finish) ui.intro.finish();
    return;
  }
  if (act === 'next-after-explain') { goNext(); return; }
  if (act === 'retry-same') {
    ui.feedback = null;
    ui.answerDraft = '';
    ui.selected = [];
    rerollOptions(); // 原地重做也重新打乱选项，防止记住上一次的位置
    render();
    return;
  }
  if (act === 'show-level-cleared') { ui.view = 'levelcleared'; render(); return; }
  if (act === 'reset-progress') { resetProgress(); return; }
  if (act === 'keep-data') {
    // 保留数据：回到学习流程，可回看各级与终极检测
    ui.entry = 'chapters';
    resumeFlow();
    showToast('数据已保留，可随时回看');
    return;
  }
  if (act === 'reset-final-only') {
    // 只清空终极检测进度：前面三级学习全保留，重新随机刷终极检测
    engine.resetFinalOnly(state);
    ui.entry = 'final'; ui.feedback = null;
    enterFinal();
    showToast('终极检测进度已清空，可重新随机刷');
    return;
  }
  if (act === 'reset-all') { resetProgress(); return; }

  if (act === 'pick') {
    if (ui.feedback) return;
    const q = currentQuestion();
    if (!q) return;
    const label = el.dataset.label;
    if (q.subtype === 'multi') {
      if (ui.selected.includes(label)) ui.selected = ui.selected.filter((x) => x !== label);
      else ui.selected.push(label);
      render();
      clearTimers();
      ui.multiTimer = setTimeout(() => submitAnswer(), 4000);
    } else {
      ui.selected = [label];
      render();
      submitAnswer();
    }
    return;
  }

  if (act === 'submit-answer') { submitAnswer(true); return; }
});

root.addEventListener('input', (e) => {
  if (e.target.id === 'set-read-rate') {
    const label = document.getElementById('read-rate-value');
    if (label) label.textContent = clampRate(e.target.value).toFixed(1) + '×';
  } else if (e.target.id === 'answer-input') {
    ui.answerDraft = e.target.value;
  } else if (e.target.matches('.fill-blank-input')) {
    // 每空独立输入，草稿仍按「；」合并，提交/判卷/错题流程完全复用
    const blanks = root.querySelectorAll('.fill-blank-input');
    ui.answerDraft = Array.from(blanks).map((el) => el.value).join('；');
  }
});

/** 物理按键：← 上一块 / → 下一块；输入框聚焦时不接管，避免打字时光标乱跳 */
window.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const t = e.target;
  if (t) {
    if (t.isContentEditable) return;
    if (typeof t.closest === 'function' && t.closest('input, textarea, select, [contenteditable="true"]')) return;
  }
  if (!course || !state) return;
  e.preventDefault();
  nudgeContent(e.key === 'ArrowLeft' ? -1 : 1);
});

window.addEventListener('resize', () => {
  if (ui.sidebarOpen && window.innerWidth > 900) {
    ui.sidebarOpen = false;
    syncSidebarDom();
  }
});

root.addEventListener('change', (e) => {
  if (e.target.id === 'set-provider') {
    const p = AI_PROVIDERS.find((x) => x.id === e.target.value);
    if (!p) return;
    const baseEl = document.getElementById('set-base');
    const pickEl = document.getElementById('set-model-pick');
    const modelEl = document.getElementById('set-model');
    if (baseEl) baseEl.value = p.base;
    const defaultModel = p.models[0] || '';
    if (pickEl) pickEl.innerHTML = modelOptions(p.id, p.id === 'custom' ? modelEl?.value : defaultModel);
    // 自定义保留用户手填内容，不覆盖
    if (modelEl && p.id !== 'custom') modelEl.value = defaultModel;
    return;
  }
  if (e.target.id === 'set-model-pick') {
    const modelEl = document.getElementById('set-model');
    if (e.target.value !== CUSTOM_MODEL) {
      if (modelEl) modelEl.value = e.target.value;
    } else if (modelEl) {
      modelEl.focus();
    }
    return;
  }
  if (e.target.matches('.course-select')) {
    const key = e.target.value;
    if (!key || key === courseKey) return;
    openCourse(key)
      .then(() => render())
      .catch((err) => showToast(formatContentError(err), 'warn'));
  }
});

/* ---------------- 启动 ---------------- */

window.addEventListener('error', (e) => {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:0;right:0;bottom:0;background:#fff0f0;color:#b00;padding:10px 14px;font:13px monospace;z-index:99999;border-top:2px solid #b00;max-height:35vh;overflow:auto;';
  box.textContent = '运行错误：' + (e.message || '未知') + ' @ ' + (e.filename || '') + ':' + (e.lineno || '');
  document.body.appendChild(box);
});
window.addEventListener('unhandledrejection', (e) => {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:0;right:0;bottom:0;background:#fff8e0;color:#840;padding:10px 14px;font:13px monospace;z-index:99999;border-top:2px solid #e80;';
  box.textContent = '异步错误：' + String(e.reason?.message || e.reason || '未知');
  document.body.appendChild(box);
});

function safeRender() {
  try { render(); }
  catch (err) {
    root.innerHTML = `<div style="padding:30px;font-family:monospace;color:#b00;background:#fff">
      <h2>渲染失败（错误已捕获，不再白屏）</h2>
      <pre style="white-space:pre-wrap;font-size:13px">${escapeHtml(err?.stack || String(err))}</pre>
      <button class="btn" onclick="location.reload()">重新加载</button>
    </div>`;
  }
}

(async function boot() {
  await store.init();
  loadGlobalSettings(); // 渲染欢迎页前恢复 Key，无课程时设置弹窗也能回显
  courses = await store.listCourses();
  // 无论磁盘模式还是降级模式，都恢复上次课程——降级模式的课程存在 localStorage，
  // 刷新后同样能自动回来，不必先选目录。
  const last = await store.getLastCourse();
  const key = last && courses.includes(last) ? last : courses[0];
  if (key) {
    try {
      await openCourse(key);
      return;
    } catch (e) {
      console.error('加载课程失败', e);
      showToast(formatContentError(e), 'warn');
    }
  }
  safeRender();
})();
