/**
 * 学习系统 · 前端入口
 * 信息流式刷题体验：单选免确认、多选自动翻页、解析卡片一点即走、错题清空即时反馈。
 */

import { parseCourse, LEVELS, findQuestion } from './parser.js';
import * as engine from './engine.js';
import * as store from './fsstore.js';
import { DEMO_MARKDOWN } from './demo-content.js';

const root = document.getElementById('app');

let course = null;
let state = null;
let courseKey = '';       // 当前课程标识（= 磁盘上的文件名前缀）
let courses = [];         // 数据目录里的全部课程
let pendingSettings = null;
const ui = {
  view: 'question', // question | card | cards | section | gate | levelcleared | granddone
  sectionId: null,
  cardId: null,
  // 引导路径：chapters（章节学习）→ comprehensive（全书综合检测）→ clearWrong（清错题）→ grand（大检测）
  stage: 'chapters',
  cardStep: 'learn', // learn（图文+例子）| example（带讲解的例题）
  gate: null,        // comprehensive | clearWrong | grand
  feedback: null,
  answerDraft: '',
  selected: [],
  multiTimer: null,
  advanceTimer: null,
  judging: false,
  settingsOpen: false,
  importOpen: false,
  coursesOpen: false,
  celebrate: false,
  toast: null,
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
  s = s.replace(/<img\s+[^>]*?src\s*=\s*["']([^"']+)["'][^>]*>/gi, (m, src) => stash(src));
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

function confetti() {
  const colors = ['#6366f1', '#22c55e', '#f59e0b', '#ec4899', '#38bdf8', '#a855f7'];
  let html = '<div class="confetti" aria-hidden="true">';
  for (let i = 0; i < 46; i++) {
    html += `<i style="left:${(Math.random() * 100).toFixed(1)}%;animation-delay:${(Math.random() * 0.7).toFixed(2)}s;background:${colors[i % colors.length]}"></i>`;
  }
  return html + '</div>';
}

/* ---------------- 课程加载 ---------------- */

/** 从 Markdown 一级标题（或文件名）提取课程标识，并清洗为合法文件名 */
function deriveCourseKey(md, filename) {
  let title = '';
  try { title = parseCourse(md).title || ''; } catch { /* 解析失败则用文件名 */ }
  if (!title || title === '我的课程') {
    title = String(filename || '').replace(/\.(md|txt|markdown)$/i, '').trim();
  }
  return store.sanitizeCourseKey(title);
}

/** 打开数据目录里的某门课程：读 md + 读该课程独立进度 */
async function openCourse(key) {
  const md = await store.readCourse(key);
  if (!md) throw new Error('课程文件不存在或为空');
  const saved = await store.readProgress(key);
  loadMarkdown(md, key, saved);
  await store.setLastCourse(key);
}

/** 选择/更换学习数据目录（用户取消会抛 AbortError） */
async function pickDirFlow() {
  try {
    await store.pickDirectory();
    courses = await store.listCourses();
    ui.settingsOpen = false;
    ui.importOpen = false;
    ui.coursesOpen = false;
    // 换了目录就等于换了一批课程，不能继续显示旧目录里的课程
    course = null; state = null; courseKey = '';
    if (courses.length) {
      try { await openCourse(courses[0]); } catch { /* 文件损坏则回欢迎页 */ }
    }
    render();
    showToast('学习数据目录已设置');
  } catch (e) {
    render();
    if (e && e.name !== 'AbortError') showToast('设置目录失败：' + (e.message || e), 'warn');
  }
}

/** 导入前确保存储可用：支持磁盘 API 但还没选目录时，先引导用户选目录 */
async function ensureReady() {
  if (!store.isFsSupported()) return true; // localStorage 降级可用
  if (store.hasDirectory()) return true;
  try {
    await store.pickDirectory();
    courses = await store.listCourses();
    return true;
  } catch (e) {
    if (e && e.name !== 'AbortError') showToast('设置目录失败：' + (e.message || e), 'warn');
    render();
    return false;
  }
}

/** 导入（或覆盖）一门课程。导入会重置这门课的进度，不影响其它课程。 */
async function importMarkdown(md, filename) {
  if (!await ensureReady()) return;
  const key = deriveCourseKey(md, filename);
  const exists = courses.includes(key);
  if (exists && !window.confirm(`课程「${key}」已存在。覆盖会重置这门课程的进度（其它课程不受影响）。确定继续吗？`)) return;
  await store.writeCourse(key, md);
  await store.clearProgress(key); // 导入 = 这门课从头开始
  courses = await store.listCourses();
  await openCourse(key);
  showToast(exists ? `课程「${key}」已覆盖，进度已重置` : `课程「${key}」已导入`);
}

function loadMarkdown(md, key, saved) {
  courseKey = key;
  course = parseCourse(md);
  state = engine.loadState(course, courseKey, saved || null);
  if (pendingSettings) {
    state.settings = { ...state.settings, ...pendingSettings };
    pendingSettings = null;
    engine.saveState(state);
  }
  // 学习流程：进来先学第一张卡片（图文+例子 → 讲解例题 → 习题），不是直接刷题
  ui.view = 'card';
  ui.stage = 'chapters'; ui.cardStep = 'learn'; ui.gate = null;
  ui.sectionId = null;
  ui.cardId = null;
  ui.feedback = null;
  ui.answerDraft = '';
  ui.selected = [];
  clearTimers();
  const first = course.levels.find((l) => l.id === state.levelId) || course.levels[0];
  state.current = { mode: 'study', qid: null, index: 0 };
  if (first.questions.length) state.current.qid = first.questions[0].id;
  const firstSection = first.sections.find((s) => s.type === 'overview') || first.sections[0];
  ui.sectionId = firstSection ? firstSection.id : null;
  const firstCard = engine.firstLevelCard(course, first.id);
  ui.cardId = firstCard ? firstCard.id : null;
  if (!firstCard && firstSection) ui.view = 'cards'; // 旧格式无卡片时退回整节卡片视图
  engine.saveState(state);
  render();
}

/* ---------------- 渲染 ---------------- */

function render() {
  if (!course) {
    root.innerHTML = renderWelcome();
    return;
  }
  const lv = course.levels.find((l) => l.id === state.levelId) || course.levels[0];
  const q = state.current.qid ? findQuestion(course, state.current.qid) : null;
  root.innerHTML = `
    ${renderHeader(lv)}
    ${store.getWarning() ? `<div class="storage-notice slim">⚠ ${escapeHtml(store.getWarning())}</div>` : ''}
    <div class="layout">
      ${renderSidebar(lv)}
      <main class="main" id="main">
        ${renderMain(lv, q)}
      </main>
    </div>
    ${ui.feedback ? renderFeedback(q) : ''}
    ${ui.settingsOpen ? renderSettings() : ''}
    ${ui.importOpen ? renderImport() : ''}
    ${ui.coursesOpen ? renderCourses() : ''}
    ${ui.celebrate ? renderCelebration() : ''}
    ${ui.toast ? `<div class="toast ${ui.toast.type}">${escapeHtml(ui.toast.msg)}</div>` : ''}
  `;
  const ta = document.getElementById('answer-input');
  if (ta && ui.answerDraft) {
    ta.value = ui.answerDraft;
    ta.selectionStart = ta.selectionEnd = ta.value.length;
  }
}

function renderWelcome() {
  const warning = store.getWarning();
  const needSetup = store.isFsSupported() && !store.hasDirectory();
  const storageTip = store.hasDirectory()
    ? '课程与进度保存在你选择的本地目录中，刷新后自动恢复。'
    : (store.isFsSupported() ? '尚未选择学习数据目录，导入课程前需要先选一个本地文件夹。' : '当前为浏览器存储模式。');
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
            <b>第一步：选择学习数据目录</b>
            <p class="dim">课程 Markdown 和进度都会写进这个文件夹，刷新后自动恢复。建议选一个专门存放学习数据的文件夹。</p>
            <button class="btn primary lg" data-act="choose-directory">选择学习数据目录</button>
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
          <div><b>信息流刷题</b><span>单选点按即选，多选自动翻页，解析一点即走</span></div>
        </div>
        <div class="welcome-actions">
          <button class="btn primary lg" data-act="use-demo">使用内置示例课程</button>
          <button class="btn ghost lg" data-act="open-import">导入 Markdown 课程</button>
        </div>
        <button class="link-btn" data-act="open-settings">⚙ 配置 AI 判题 Key（填空 / 问答 / 名词解释需要）</button>
      </div>
      ${ui.settingsOpen ? renderSettings() : ''}
      ${ui.importOpen ? renderImport() : ''}
      ${ui.coursesOpen ? renderCourses() : ''}
      ${ui.toast ? `<div class="toast ${ui.toast.type}">${escapeHtml(ui.toast.msg)}</div>` : ''}
    </div>
  `;
}

function renderHeader(lv) {
  return `
    <header class="topbar">
      <div class="brand"><span class="logo-dot">学</span><span>学习系统</span></div>
      <select class="course-select" data-act="switch-course" title="切换课程" ${courses.length ? '' : 'disabled'}>
        ${courses.map((k) => `<option value="${escapeHtml(k)}" ${k === courseKey ? 'selected' : ''}>${escapeHtml(k)}</option>`).join('') || '<option>（暂无课程）</option>'}
      </select>
      <nav class="level-tabs">
        ${LEVELS.map((l, i) => {
          const ls = state.levelStates[l.id];
          const locked = !engine.canAccessLevel(state, course, l.id);
          return `<button class="level-tab ${l.id === lv.id ? 'active' : ''} ${locked ? 'locked' : ''} ${ls.cleared ? 'done' : ''}"
            data-act="switch-level" data-level="${l.id}" ${locked ? 'title="完成上一级后解锁"' : ''}>
            <span class="tab-num">${i + 1}</span>${l.name}${ls.cleared ? ' ✓' : ''}${locked ? ' 🔒' : ''}
          </button>`;
        }).join('')}
      </nav>
      <div class="top-actions">
        <button class="icon-btn" data-act="open-courses" title="课程管理">课程</button>
        <button class="icon-btn" data-act="open-import" title="导入课程">导入</button>
        <button class="icon-btn" data-act="open-settings" title="设置">设置</button>
      </div>
    </header>
  `;
}

function renderSidebar(lv) {
  const ls = state.levelStates[lv.id];
  const total = lv.questions.length;
  const studied = ls.studiedIds.length;
  const totalCards = lv.cards.length;
  const readCards = (ls.readCardIds || []).length;
  const modes = [
    { id: 'study', name: '学习刷题', icon: '✎', desc: '卡片→例题→习题，逐卡循环' },
    { id: 'wrong', name: '错题本', icon: '✕', desc: `清空 ${ls.wrongIds.length} 道错题`, badge: ls.wrongIds.length },
    { id: 'grand', name: '大检测', icon: '✓', desc: ls.grandDone ? '已完成' : '全部题重过一遍' },
  ];
  return `
    <aside class="sidebar">
      <section class="panel">
        <div class="panel-title">闯关进度 · ${lv.name}</div>
        <div class="progress-ring">
          <div class="ring" style="--p:${total ? Math.round((studied / total) * 100) : 0}%"><span>${total ? Math.round((studied / total) * 100) : 0}%</span></div>
          <div class="ring-info">
            <div>已刷 <b>${studied}</b> / ${total}</div>
            <div class="dim">卡片 ${readCards}/${totalCards} 已学 · 错题 ${ls.wrongIds.length}</div>
            <div class="dim">大检测 ${ls.grandDone ? '完成' : '未开始'}</div>
          </div>
        </div>
        <div class="check-list">
          <div class="${totalCards > 0 && readCards >= totalCards ? 'ok' : ''}">① 学完全部卡片（图文→例题→习题）</div>
          <div class="${engine.chaptersAllDone(state, course, lv.id) ? 'ok' : ''}">② 各章章末练习完成</div>
          <div class="${engine.isComprehensiveDone(state, course, lv.id) ? 'ok' : ''}">③ 全书综合检测（期中/期末）</div>
          <div class="${ls.wrongIds.length === 0 ? 'ok' : ''}">④ 清空错题库</div>
          <div class="${ls.grandDone && ls.grandWrongCleared ? 'ok' : ''}">⑤ 大检测通关</div>
        </div>
        ${ls.cleared ? '<div class="clear-badge">✓ 本级已通关，下一级已解锁</div>' : ''}
      </section>
      <section class="panel">
        <div class="panel-title">学习模式</div>
        <div class="mode-list">
          ${modes.map((m) => `
            <button class="mode-btn ${state.current.mode === m.id ? 'active' : ''}" data-act="switch-mode" data-mode="${m.id}">
              <span class="mode-icon">${m.icon}</span>
              <span class="mode-text"><b>${m.name}</b><small>${m.desc}</small></span>
              ${m.badge ? `<span class="mode-badge">${m.badge}</span>` : ''}
            </button>
          `).join('')}
        </div>
      </section>
      <section class="panel sections-panel">
        <div class="panel-title">章节导航</div>
        <div class="section-list">
          ${lv.sections.length ? lv.sections.map((s) => `
            <button class="section-item ${ui.sectionId === s.id ? 'active' : ''}" data-act="open-section" data-section="${s.id}">
              <span>${escapeHtml(s.title)}</span>
              <small>${s.questionIds.length} 题</small>
            </button>
          `).join('') : '<div class="dim">（本章节暂无内容）</div>'}
        </div>
      </section>
      <div class="side-foot">
        <button class="link-btn" data-act="reset-progress">重置本课程进度</button>
      </div>
    </aside>
  `;
}

function renderMain(lv, q) {
  if (ui.view === 'levelcleared') return renderLevelCleared(lv);
  if (ui.view === 'granddone') return renderGrandDone(lv);
  if (ui.view === 'section') return renderOutlineView(lv);
  if (ui.view === 'gate') return renderGateView(lv);
  if (ui.view === 'card') return renderCardView(lv);
  if (ui.view === 'cards') return renderCardsView(lv);
  return renderQuestionView(lv, q);
}

/** 课程目录：按学习流程顺序列出各节，标出已学卡片/刷题进度 */
function renderOutlineView(lv) {
  const rows = lv.sections.map((s, i) => {
    const read = engine.areCardsRead(state, s.id);
    const hasCards = engine.sectionHasCards(course, lv.id, s.id);
    const qDone = s.questionIds.filter((id) => state.attempts[id]).length;
    const step = s.type === 'overview' ? '先看全书概览' :
      s.type === 'logic' ? '再理清全书逻辑' :
      s.type === 'chapterEnd' ? '章末练习' :
      /midterm/.test(s.type) ? '期中综合' :
      /final/.test(s.type) ? '期末综合' :
      '学卡片 → 做例题习题';
    return `<button class="outline-row" data-act="open-section" data-section="${s.id}">
      <span class="outline-num">${i + 1}</span>
      <span class="outline-main"><b>${escapeHtml(s.title)}</b><small>${step}</small></span>
      <span class="outline-state">${hasCards ? (read ? '卡片✓' : '待学卡片') : ''} ${qDone}/${s.questionIds.length} 题</span>
    </button>`;
  }).join('');
  return `
    <div class="study-view">
      <div class="view-head">
        <div>
          <div class="eyebrow">${lv.name} · 学习路线</div>
          <h2>课程目录</h2>
          <p class="dim flow-hint">按顺序学：概览 → 逻辑 → 每章（先卡片后做题）→ 章末 → 综合。错题本随时可进，大检测要等全部学完并清完错题才开放。</p>
        </div>
      </div>
      <div class="outline-list">${rows}</div>
    </div>
  `;
}

/** 把卡片正文拆成「图文+例子」与「带讲解的例题」两段，形成两个明确的学习步骤 */
function splitCardContent(content) {
  const s = String(content || '');
  const i = s.indexOf('**讲解例题：');
  if (i < 0) return { learn: s.trim(), example: '' };
  return { learn: s.slice(0, i).trim(), example: s.slice(i).trim() };
}

/** 学习路径进度条：始终知道自己在这条路的第几步 */
function renderPath(stepText) {
  const stages = [
    { id: 'chapters', name: '章节学习' },
    { id: 'comprehensive', name: '全书综合检测' },
    { id: 'clearWrong', name: '清空错题' },
    { id: 'grand', name: '大检测' },
  ];
  const cur = stages.findIndex((s) => s.id === ui.stage);
  return `<div class="study-path">
    <div class="path-now">${stepText}</div>
    <div class="path-steps">${stages.map((s, i) => `<span class="${i === cur ? 'now' : (i < cur ? 'done' : '')}">${i + 1}. ${s.name}</span>`).join('<i>→</i>')}</div>
  </div>`;
}

/** 题目的位置提示：卡片第3步 / 章末 / 综合检测 / 清错题 / 大检测 */
function questionStepText(lv, q) {
  if (!q) return '';
  const mode = state.current.mode;
  if (engine.isComprehensiveQuestion(q)) {
    const comps = engine.comprehensiveQuestions(course, lv.id);
    const i = comps.findIndex((x) => x.id === q.id) + 1;
    return `全书综合检测 · ${q.sectionType === 'midterm' ? '期中综合' : '期末综合'} · 第 ${i}/${comps.length} 题`;
  }
  if (mode === 'grand') return `大检测 · 全书重新过一遍 · 第 ${q.number} 题`;
  if (mode === 'wrong') return `清空错题 · 剩 ${state.levelStates[lv.id].wrongIds.length} 道`;
  if (q.cardId) {
    const card = engine.cardById(course, q.cardId);
    const cards = engine.sectionCards(course, lv.id, card?.sectionId);
    const si = cards.findIndex((c) => c.id === q.cardId) + 1;
    const chs = lv.sections.filter((s) => s.type === 'chapter');
    const ci = chs.findIndex((s) => s.id === card?.sectionId) + 1;
    const cq = engine.cardQuestions(course, q.cardId);
    return `第 ${ci} 章 · 卡片 ${si}/${cards.length} · 第 3 步：做本卡习题（${cq.findIndex((x) => x.id === q.id) + 1}/${cq.length}）`;
  }
  const chs = lv.sections.filter((s) => s.type === 'chapter');
  const ci = chs.findIndex((s) => s.id === q.sectionId) + 1;
  return `第 ${ci} 章 · 章末练习（本章综合检测）`;
}

/** 阶段之间的门：一步一步往前带，不做成并列菜单 */
function renderGateView(lv) {
  const ls = state.levelStates[lv.id];
  const chaptersOk = engine.chaptersAllDone(state, course, lv.id);
  const compOk = engine.isComprehensiveDone(state, course, lv.id);
  const compCount = engine.comprehensiveQuestions(course, lv.id).length;
  if (ui.gate === 'comprehensive') {
    return `<div class="study-view gate-view"><div class="view-head"><div>
      <div class="eyebrow">第 2 步 / 共 4 步</div><h2>全书综合检测</h2>
      <p class="dim">各章的卡片、例题、习题、章末练习已完成。现在做期中考试与期末考试的综合题，检验跨章节掌握程度。</p>
    </div></div>${renderPath('正在进入：全书综合检测')}
    <div class="flow-cta"><button class="btn primary lg" data-act="gate-comprehensive">开始全书综合检测（${compCount} 题） →</button></div></div>`;
  }
  if (ui.gate === 'clearWrong') {
    return `<div class="study-view gate-view"><div class="view-head"><div>
      <div class="eyebrow">第 3 步 / 共 4 步</div><h2>清空错题库</h2>
      <p class="dim">错题可以随时进错题库重做。这里要确保全部清空，才能进入最后的大检测。</p>
    </div></div>${renderPath('正在进入：清空错题')}
    <div class="flow-cta">${ls.wrongIds.length
      ? `<button class="btn primary lg" data-act="gate-clear-wrong">进入错题库，清空 ${ls.wrongIds.length} 道错题 →</button>`
      : `<button class="btn primary lg" data-act="gate-grand">错题已清空，进入大检测 →</button>`}</div></div>`;
  }
  // grand gate
  const items = [
    { ok: chaptersOk, text: '全部章节学完（卡片+例题+习题+章末）' },
    { ok: compOk, text: '全书综合检测完成（期中/期末）' },
    { ok: ls.wrongIds.length === 0, text: '错题库已清空' },
  ];
  const allOk = items.every((x) => x.ok);
  return `<div class="study-view gate-view"><div class="view-head"><div>
    <div class="eyebrow">第 4 步 / 共 4 步 · 终点</div><h2>大检测</h2>
    <p class="dim">大检测是"学完一遍之后的纯做题"：全书所有题重新过一遍，检验整体掌握。</p>
  </div></div>${renderPath('正在进入：大检测')}
  <div class="gate-check">${items.map((x) => `<div class="${x.ok ? 'ok' : ''}">${x.ok ? '✓' : '○'} ${x.text}</div>`).join('')}</div>
  <div class="flow-cta">${allOk
    ? `<button class="btn primary lg" data-act="gate-grand">开始大检测 →</button>`
    : `<span class="dim">请先完成上面未打勾的项目</span>`}</div></div>`;
}

/**
 * 卡片级学习单元：严格按顺序感知的引导——
 * 第1步看图文+例子 → 第2步看带讲解的例题 → 第3步做这卡的习题，再进入下一张卡片。
 */
function renderCardView(lv) {
  let card = lv.cards.find((c) => c.id === ui.cardId) || lv.cards[0];
  if (!card) return renderCardsView(lv);
  ui.cardId = card.id;
  const parts = splitCardContent(card.content);
  if (ui.cardStep === 'example' && !parts.example) ui.cardStep = 'learn';
  const chapterCards = engine.sectionCards(course, lv.id, card.sectionId);
  const chapter = lv.sections.find((s) => s.id === card.sectionId);
  const chapterIdx = lv.sections.filter((s) => s.type === 'chapter').findIndex((s) => s.id === card.sectionId) + 1;
  const idxInCh = chapterCards.findIndex((c) => c.id === card.id) + 1;
  const qids = card.questionIds || lv.questions.filter((q) => q.cardId === card.id).map((q) => q.id);
  const hasImg = /data:image\/|<img\s/i.test(card.content);
  const head = ui.cardStep === 'example' ? '讲解例题 · 看懂这个知识怎么用' : '图文讲解 · 先理解知识点';
  const body = ui.cardStep === 'example' ? parts.example : parts.learn;
  const stepText = `第 ${chapterIdx} 章 ${chapter ? escapeHtml(chapter.title.replace(/^第\d+章\s*/, '')) : ''} · 卡片 ${idxInCh}/${chapterCards.length} · 第 ${ui.cardStep === 'example' ? 2 : 1} 步：${ui.cardStep === 'example' ? '看讲解例题' : '看图文+例子'}`;
  return `
    <div class="study-view card-study">
      <div class="view-head">
        <div>
          <div class="eyebrow">${lv.name} · 卡片级学习</div>
          <h2>${escapeHtml(card.title)}</h2>
          <p class="dim flow-hint">先懂再做：看卡片建立理解 → 看懂例题怎么用 → 趁热做这卡的 ${qids.length} 道题。</p>
        </div>
        <button class="btn ghost" data-act="show-outline">课程目录</button>
      </div>
      ${renderPath(stepText)}
      <article class="learn-card">
        <div class="learn-card-head"><span class="dot"></span>${head}${ui.cardStep === 'learn' && hasImg ? '（含 PPT 原图）' : ''}</div>
        <div class="learn-card-body card-rich">${rich(body) || '<span class="dim">（内容为空）</span>'}</div>
      </article>
      <div class="flow-cta">${ui.cardStep === 'learn' && parts.example
        ? `<button class="btn primary lg" data-act="card-example">看完了，下一步：看讲解例题 →</button>`
        : `<button class="btn primary lg" data-act="card-done">${engine.isCardRead(state, card.id) ? '学完了，再做这卡的题 →' : '学完了，做这卡的题 →'}</button>`}</div>
    </div>
  `;
}

/**
 * 旧格式回退：一节多张卡片同时展示（新格式已不用，保留兼容）。
 */
function renderCardsView(lv) {
  const section = lv.sections.find((s) => s.id === ui.sectionId);
  let cards = [];
  if (section) {
    cards = section.cardIds.map((id) => lv.cards.find((c) => c.id === id)).filter(Boolean);
    if (!cards.length) cards = lv.cards.filter((c) => c.sectionId === section.id);
  }
  if (!cards.length && section && (section.type === 'chapter' || section.type === 'overview' || section.type === 'logic')) {
    // 章节若无专属卡片，展示本级全部卡片（题库里卡片集中在章首，题目在"本章例题与习题"后）
    cards = lv.cards;
  }
  const title = section ? section.title : '学习卡片';
  const sectionText = section ? section.lines.join('\n').trim() : '';
  const hasCards = cards.length > 0;
  const read = section ? engine.areCardsRead(state, section.id) : false;
  const idx = lv.sections.findIndex((s) => s.id === ui.sectionId);
  const total = lv.sections.length;
  return `
    <div class="study-view">
      <div class="view-head">
        <div>
          <div class="eyebrow">${lv.name} · 第 ${idx + 1} / ${total} 节 · 第一步：学知识</div>
          <h2>${escapeHtml(title)}</h2>
          <p class="dim flow-hint">${hasCards ? '先读懂下面的知识卡片（含例子），学完再去做题——不会知识点就做题是学不进去的。' : '这一节没有新卡片，可直接做题。'}</p>
        </div>
        <button class="btn ghost" data-act="show-outline">课程目录</button>
      </div>
      ${sectionText ? `<div class="prose-card">${rich(sectionText)}</div>` : ''}
      ${cards.map((c, i) => `
        <article class="learn-card">
          <div class="learn-card-head"><span class="dot"></span>卡片 ${i + 1} · ${escapeHtml(c.title)}</div>
          <div class="learn-card-body">${rich(c.content) || '<span class="dim">（卡片内容为空）</span>'}</div>
        </article>`).join('')}
      ${!hasCards && !sectionText ? '<div class="empty">这一节没有学习卡片，直接做题即可。</div>' : ''}
      <div class="flow-cta">
        ${hasCards
          ? `<button class="btn primary lg" data-act="cards-done">${read ? '再学一遍后继续 →' : '我已学完这些卡片 → 开始做题'}</button>`
          : `<button class="btn primary lg" data-act="cards-done">开始做题 →</button>`}
      </div>
    </div>
  `;
}

function renderQuestionView(lv, q) {
  if (!q) {
    return `<div class="empty big"><div class="empty-icon">✓</div><h2>本级暂时没有题目</h2><p>请检查内容格式，或导入其它课程。</p></div>`;
  }
  const queue = engine.getQueue(state, course);
  const idx = Math.max(0, queue.indexOf(q.id));
  const section = lv.sections.find((s) => s.id === q.sectionId);
  const attempt = state.attempts[q.id];
  const modeName = { study: '学习', wrong: '错题本', grand: '大检测', comprehensive: '全书综合检测' }[state.current.mode];
  return `
    <div class="study-view question-view">
      ${renderPath(questionStepText(lv, q))}
      <div class="q-top">
        <div class="q-tags">
          <span class="tag type">${q.typeName}</span>
          <span class="tag">${modeName}</span>
          <span class="tag muted">第 ${q.number} 题</span>
          ${section ? `<span class="tag muted">${escapeHtml(section.title)}</span>` : ''}
        </div>
        <div class="q-counter">${idx + 1} / ${queue.length}</div>
      </div>
      <div class="q-progress"><i style="width:${queue.length ? ((idx + 1) / queue.length) * 100 : 0}%"></i></div>
      <div class="q-scroll">
        <div class="q-content">${rich(q.content)}</div>
        ${renderAnswerArea(q, attempt)}
      </div>
      <div class="q-bottom">
        <button class="btn ghost sm" data-act="prev-q">← 上一题</button>
        <span class="dim">${attempt ? `已练 ${attempt.count} 次` : '第一次作答'}</span>
        <button class="btn ghost sm" data-act="next-q">下一题 →</button>
      </div>
    </div>
  `;
}

/** 按题 ID 稳定打乱选项：同一题顺序固定，但与原始 ABCD 不同，防止记位置 */
function shuffledOptions(q) {
  const key = q.id || String(q.number);
  let seed = 0;
  for (let i = 0; i < key.length; i++) seed = (seed * 31 + key.charCodeAt(i)) >>> 0;
  const arr = [...q.options];
  // 简单确定性洗牌
  for (let i = arr.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const j = seed % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  // 重新贴显示字母（A、B、C…）——与原始 label 无关
  return arr.map((o, i) => ({ ...o, displayLabel: String.fromCharCode(65 + i) }));
}

/** 正确项的「内容」集合（按原文 label 找出正确选项的文字） */
function rightOptionTexts(q) {
  const set = new Set(q.answer.split('').filter((c) => /[A-F]/.test(c)));
  return new Set(
    q.options.filter((o) => set.has(o.label))
      .map((o) => String(o.text || '').replace(/\s+/g, ''))
  );
}

function renderAnswerArea(q, attempt) {
  if (q.type === 'choice') {
    const multi = q.subtype === 'multi';
    const answered = ui.feedback !== null;
    const opts = shuffledOptions(q);
    const rightTexts = rightOptionTexts(q);
    // 用户选的是显示字母 → 转成该显示位置的内容
    const selTexts = new Set(
      ui.selected.map((L) => opts.find((o) => o.displayLabel === L)?.text || '')
        .map((t) => String(t).replace(/\s+/g, ''))
    );
    return `
      <div class="options ${multi ? 'multi' : ''}">
        ${opts.map((o) => {
          const sel = selTexts.has(String(o.text || '').replace(/\s+/g, ''));
          const isAnswer = rightTexts.has(String(o.text || '').replace(/\s+/g, ''));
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
      ${multi ? `<div class="multi-hint">${answered ? '已提交' : '点选/取消，4 秒后自动进入下一题'}${!answered ? ' <button class="link-btn" data-act="submit-answer">立即确认</button>' : ''}</div>` : ''}
    `;
  }
  const labels = {
    fill: '填入你的答案',
    short: '按采分点作答',
    essay: '展开论述（采分点 + 充分展开）',
    term: '写出这个名词的解释',
  };
  return `
    <div class="text-answer">
      <label class="answer-label">${labels[q.type] || '作答'}</label>
      <textarea id="answer-input" rows="${q.type === 'essay' ? 8 : 4}" placeholder="${labels[q.type] || '在此作答…'}" ${ui.judging ? 'disabled' : ''}>${escapeHtml(ui.answerDraft)}</textarea>
      <button class="btn primary" data-act="submit-answer" ${ui.judging ? 'disabled' : ''}>
        ${ui.judging ? '<span class="spinner"></span> AI 判分中…' : '提交判分'}
      </button>
      <div class="dim tiny">${state.settings.apiKey ? 'AI 按评分标准 / 采分点判分，判满分才算正确' : '未配置 AI Key，无法判分 · 请在「设置」中填写'}</div>
    </div>
  `;
}

function renderFeedback(q) {
  const f = ui.feedback;
  const correct = f.correct;
  const head = correct
    ? `<div class="fb-icon ok">✓</div><div><h3>答对了${!q || q.type === 'choice' ? '' : ` · ${f.score} 分`}</h3><p>${escapeHtml(f.feedback || '保持节奏')}</p></div>`
    : `<div class="fb-icon no">✕</div><div><h3>答错了</h3><p>${escapeHtml(f.feedback || '再看一眼解析')}</p></div>`;

  let pointsHtml = '';
  if (f.points && f.points.length) {
    pointsHtml = `<div class="fb-points"><div class="mini-title">采分点</div>${f.points.map((p) => `
      <div class="point ${p.hit ? 'hit' : 'miss'}"><span>${p.hit ? '✓' : '✕'}</span>${escapeHtml(p.name)}</div>
    `).join('')}</div>`;
  }
  // 显示正确答案的内容，不是字母位置——字母可打乱，内容才是知识
  const answerHtml = q && q.type === 'choice'
    ? `<div class="fb-answer">正确答案：<b>${q.answer.split('').filter((L) => /[A-F]/.test(L)).map((L) => escapeHtml(q.options.find((o) => o.label === L)?.text || L)).join(' / ')}</b></div>`
    : (q && q.criteria ? `<div class="fb-answer">评分依据：<span>${rich(q.criteria)}</span></div>` : '');

  const explanationHtml = f.showExplanation && q
    ? `<div class="fb-explain" data-act="${f.retryInPlace ? 'retry-same' : 'next-after-explain'}">
        <div class="mini-title">解析 ${f.retryInPlace ? '· 点此原地重做' : '· 点此下一题'}</div>
        <div>${rich(q.explanation || '暂无解析')}</div>
        ${q.source ? `<div class="source">${escapeHtml(q.source)}</div>` : ''}
      </div>`
    : '';

  // 弹解析时：解析卡片本身点一下就前进（原地重做或下一题），不再单独放"下一题"按钮
  // 用户设计：点解析直接跳下一题，不能让用户先点解析再点按钮（双重操作 = 信息阻碍）
  const actionHtml = f.showExplanation
    ? ''
    : `<button class="btn primary" data-act="next-after-explain">继续 →</button>`;

  return `
    <div class="overlay" data-act="overlay-noop">
      <div class="feedback-card ${correct ? 'good' : 'bad'}" data-act="overlay-noop">
        <div class="fb-head">${head}</div>
        ${f.removedFromWrong ? `<div class="fb-clear">🎉 清掉 1 道！错题库还剩 ${f.wrongCount} 道</div>` : ''}
        ${answerHtml}
        ${pointsHtml}
        ${explanationHtml || (f.showExplanation ? '' : '')}
        ${actionHtml ? `<div class="fb-actions">${actionHtml}</div>` : ''}
      </div>
    </div>
  `;
}

function renderLevelCleared(lv) {
  const idx = course.levels.findIndex((l) => l.id === lv.id);
  const next = course.levels[idx + 1];
  return `
    <div class="center-view">
      ${confetti()}
      <div class="big-card">
        <div class="big-icon">🏆</div>
        <h2>${lv.name}通关！</h2>
        <p>刷完全部题目、清空错题库、大检测全部通过。${next ? `「${next.name}」已解锁。` : '全部级别已完成，你已掌握这门学科！'}</p>
        <div class="clear-stats">
          <div><b>${lv.questions.length}</b><span>题目刷完</span></div>
          <div><b>0</b><span>错题残留</span></div>
          <div><b>100%</b><span>大检测</span></div>
        </div>
        ${next ? `<button class="btn primary lg" data-act="switch-level" data-level="${next.id}">进入${next.name} →</button>` : '<button class="btn primary lg" data-act="go-welcome">重新开始</button>'}
      </div>
    </div>
  `;
}

function renderGrandDone(lv) {
  const check = engine.checkLevelClear(state, course, lv.id);
  const allDone = check.studied;
  const cleared = check.cleared;
  return `
    <div class="center-view">
      <div class="big-card">
        <div class="big-icon">${cleared ? '🏆' : '📋'}</div>
        <h2>大检测结束</h2>
        <p>${allDone ? '全部题目已重新过了一遍。' : '还有题目没过完，继续刷题即可。'}</p>
        <div class="check-list big">
          <div class="${check.chapters ? 'ok' : ''}">① 全部章节学完（卡片→例题→习题→章末）</div>
          <div class="${check.comprehensive ? 'ok' : ''}">② 全书综合检测（期中/期末）完成</div>
          <div class="${check.wrongCleared ? 'ok' : ''}">③ 错题库已清空（剩 ${check.wrongCount}）</div>
          <div class="${check.grand ? 'ok' : ''}">④ 大检测完成（${check.studiedCount}/${check.total}）</div>
        </div>
        ${cleared ? `<button class="btn primary lg" data-act="show-level-cleared">查看通关成果 →</button>`
          : `<button class="btn primary lg" data-act="switch-mode" data-mode="wrong">去清错题库 →</button>`}
      </div>
    </div>
  `;
}

function renderSettings() {
  const s = (state && state.settings) || pendingSettings || engine.DEFAULT_SETTINGS;
  return `
    <div class="modal-mask" data-act="close-modals">
      <div class="modal" data-act="overlay-noop">
        <div class="modal-head"><h3>AI 判题设置</h3><button class="icon-btn" data-act="close-modals">✕</button></div>
        <p class="dim">填空、问答、名词解释交给 AI 按采分点判分，判满分才算正确。Key 只保存在本机浏览器。</p>
        <label>API Key<input id="set-key" type="password" value="${escapeHtml(s.apiKey)}" placeholder="sk-..."></label>
        <label>API 地址<input id="set-base" value="${escapeHtml(s.apiBase)}" placeholder="https://api.openai.com/v1"></label>
        <label>模型<input id="set-model" value="${escapeHtml(s.model)}" placeholder="gpt-4o-mini"></label>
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
        <p class="dim">导入按「Prompt文档.md」格式生成的内容：# 级别 / ## 章节与题目 / ### 学习卡片 / --- 分隔题目。课程会被保存为一个独立文件，同名覆盖会重置该课程进度，其它课程不受影响。</p>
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
        <div class="modal-head"><h3>课程管理</h3><button class="icon-btn" data-act="close-modals">✕</button></div>
        <p class="dim">存储位置：${fsMode ? '本地磁盘 · 学习数据目录' : '浏览器本地存储（降级模式）'}。每门课程有独立的 .md 与 .progress.json 文件。</p>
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
  return `${confetti()}<div class="toast celebrate">错题库已清空！漂亮 🎉</div>`;
}

/* ---------------- 交互 ---------------- */

function currentQ() {
  return state.current.qid ? findQuestion(course, state.current.qid) : null;
}

function goToQuestion(id) {
  clearTimers();
  ui.feedback = null;
  ui.answerDraft = '';
  ui.selected = [];
  ui.judging = false;
  ui.view = 'question';
  const q = id ? findQuestion(course, id) : null;
  if (q && q.cardId) ui.cardId = q.cardId;
  if (q && q.sectionId) ui.sectionId = q.sectionId;
  state.current.qid = id || null;
  engine.saveState(state);
  render();
}

function goNext() {
  const q = currentQ();
  if (!q) return;
  const mode = state.current.mode;
  let next = null;
  if (mode === 'study' || mode === 'comprehensive') {
    next = engine.nextStudyId(state, course);
    if (mode === 'study' && !next) {
      // 本章做错的题先原地重做一遍，再进下一环节
      const ls = state.levelStates[state.levelId];
      if (ls.chapterReviewIds.length) next = ls.chapterReviewIds.shift();
    }
    if (!next) {
      if (mode === 'study') {
        // 全部章节过完 → 全书综合检测；不能直接跳到大检测
        if (engine.chaptersAllDone(state, course)) {
          ui.stage = 'comprehensive'; ui.gate = 'comprehensive'; ui.view = 'gate';
        } else {
          const check = engine.checkLevelClear(state, course);
          ui.view = check.cleared ? 'levelcleared' : 'section';
        }
      } else {
        // 全书综合检测完成 → 清错题库
        engine.markComprehensiveDone(state);
        ui.stage = 'clearWrong'; ui.gate = 'clearWrong'; ui.view = 'gate';
      }
      ui.feedback = null; ui.cardStep = 'learn';
      render();
      return;
    }
  } else {
    const queue = engine.getQueue(state, course);
    const idx = queue.indexOf(q.id);
    next = queue[idx + 1] || null;
    if (!next) {
      if (mode === 'grand') {
        engine.finishGrandCheck(state, course);
        ui.view = 'granddone';
      } else if (mode === 'wrong') {
        const ls = state.levelStates[state.levelId];
        if (ls.wrongIds.length === 0) {
          ui.stage = 'grand'; ui.gate = 'grand'; ui.view = 'gate';
        } else {
          ui.view = 'section'; // 还有错题，继续清
        }
      } else {
        ui.view = 'section';
      }
      ui.feedback = null;
      render();
      return;
    }
  }
  // 卡片级循环：跨过卡片边界时，先显示下一张卡片
  // （第1步图文+例子 → 第2步讲解例题 → 第3步习题），不直接甩题。
  if (mode === 'study' && next) {
    const nextQ = findQuestion(course, next);
    if (nextQ && nextQ.cardId && nextQ.cardId !== q.cardId) {
      const card = engine.cardById(course, nextQ.cardId);
      if (card) {
        ui.cardId = card.id;
        ui.cardStep = 'learn';
        ui.sectionId = card.sectionId || ui.sectionId;
        ui.view = 'card';
        ui.feedback = null;
        render();
        return;
      }
    }
  }
  goToQuestion(next);
}

function goPrev() {
  const q = currentQ();
  if (!q) return;
  const queue = engine.getQueue(state, course);
  const idx = queue.indexOf(q.id);
  if (idx > 0) goToQuestion(queue[idx - 1]);
}

async function submitAnswer(manual = false) {
  const q = currentQ();
  if (!q || ui.judging || ui.feedback) return;
  clearTimers();

  let answer;
  if (q.type === 'choice') {
    // 传选项的「内容」而不是字母——字母只是位置，可以打乱；判分只认内容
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
  const evaluation = await engine.evaluateAnswer(q, answer, state.settings);
  ui.judging = false;

  const wasCleared = state.levelStates[q.levelId].cleared;
  const result = engine.commitAnswer(state, course, q.id, answer, evaluation);
  ui.feedback = result;
  ui.selected = [];
  ui.answerDraft = '';
  render();

  engine.checkLevelClear(state, course);
  if (result.removedFromWrong && result.wrongCount === 0) {
    engine.finishGrandCheck(state, course);
    ui.celebrate = true;
    render();
    setTimeout(() => { ui.celebrate = false; render(); }, 2400);
  }

  // 答对且不弹解析：信息流自动前进（多选/单选都适用）
  if (result.correct && !result.showExplanation) {
    ui.advanceTimer = setTimeout(() => {
      if (ui.feedback) goNext();
    }, 1100);
  }

  const nowCleared = state.levelStates[q.levelId].cleared;
  if (!wasCleared && nowCleared && !manual) {
    // 过关在下一题/继续时展示，避免打断当前反馈
  }
}

function openCardQuestions(qid) {
  goToQuestion(qid);
}

function resetProgress() {
  if (!window.confirm('确定重置本课程的刷进度、错题和大检测记录吗？此操作不可撤销。')) return;
  state = engine.resetProgress(course, courseKey);
  ui.feedback = null;
  const first = course.levels[0];
  state.current = { mode: 'study', qid: null, index: 0 };
  const firstCard = engine.firstLevelCard(course, first.id);
  if (firstCard) {
    ui.cardId = firstCard.id;
    ui.sectionId = firstCard.sectionId;
    ui.cardStep = 'learn'; ui.stage = 'chapters'; ui.gate = null;
    ui.view = 'card'; // 重置后回到学习流程第一步：先学第一张卡片
  } else {
    const sec = first.sections.find((s) => s.type === 'overview') || first.sections[0];
    ui.sectionId = sec ? sec.id : null;
    ui.view = 'cards';
  }
  render();
  showToast('进度已重置，请从卡片重新学起');
}

root.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;

  if (act === 'overlay-noop') return;
  if (act === 'use-demo') {
    ui.importOpen = false; ui.coursesOpen = false;
    importMarkdown(DEMO_MARKDOWN, '内置示例课程.md');
    return;
  }
  if (act === 'open-settings') { ui.settingsOpen = true; render(); return; }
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
      .catch((e) => showToast('切换课程失败：' + (e.message || e), 'warn'));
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
    const values = {
      apiKey: document.getElementById('set-key').value.trim(),
      apiBase: document.getElementById('set-base').value.trim() || 'https://api.openai.com/v1',
      model: document.getElementById('set-model').value.trim() || 'gpt-4o-mini',
    };
    if (state) engine.saveSettings(state, values);
    else pendingSettings = values;
    ui.settingsOpen = false;
    render();
    showToast('设置已保存');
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
    ui.feedback = null;
    const lv = course.levels.find((l) => l.id === state.levelId);
    const firstCard = engine.firstLevelCard(course, lv.id);
    ui.stage = 'chapters'; ui.cardStep = 'learn'; ui.gate = null;
    if (firstCard) {
      ui.cardId = firstCard.id;
      ui.sectionId = firstCard.sectionId;
      ui.view = 'card';
    } else {
      const sec = lv.sections.find((s) => s.type === 'overview' || s.type === 'logic') || lv.sections[0];
      ui.sectionId = sec ? sec.id : null;
      ui.view = 'question';
    }
    state.current.qid = lv.questions[0]?.id || null;
    render();
    return;
  }

  if (act === 'switch-mode') {
    const mode = el.dataset.mode;
    if (mode === 'grand') {
      // 大检测不是并列入口，是流程终点：
      // 全部章节学完 → 全书综合检测做完 → 错题库清空，才开放。
      const lv = course.levels.find((l) => l.id === state.levelId);
      const chk = engine.checkLevelClear(state, course);
      if (!engine.chaptersAllDone(state, course)) {
        showToast('先把所有章节走完（卡片→例题→习题→章末练习）', 'warn');
        const card = lv.cards.find((c) => !engine.isCardRead(state, c.id)) || lv.cards[0];
        if (card) { ui.stage = 'chapters'; ui.cardId = card.id; ui.sectionId = card.sectionId; ui.cardStep = 'learn'; ui.view = 'card'; }
        else ui.view = 'section';
        render();
        return;
      }
      if (!engine.isComprehensiveDone(state, course)) {
        showToast('先完成全书综合检测（期中/期末），这是独立的一步', 'warn');
        ui.stage = 'comprehensive'; ui.gate = 'comprehensive'; ui.view = 'gate'; render();
        return;
      }
      if (!chk.wrongCleared) {
        showToast(`错题库还有 ${chk.wrongCount} 道，请先清空错题库（错题本随时可进）`, 'warn');
        ui.stage = 'clearWrong'; ui.gate = 'clearWrong'; ui.view = 'gate'; render();
        return;
      }
      engine.markGrandStarted(state);
      ui.stage = 'grand';
    } else {
      if (mode === 'wrong') ui.stage = 'clearWrong';
      if (mode === 'study') ui.stage = 'chapters';
      engine.switchMode(state, mode);
    }
    ui.feedback = null;
    if (mode === 'study') {
      const lv = course.levels.find((l) => l.id === state.levelId);
      // 学习模式永远从第一张（或第一张没学过的）卡片开始，不能直接跳去刷题
      const nextCard = lv.cards.find((c) => !engine.isCardRead(state, c.id)) || lv.cards[0];
      if (nextCard) {
        ui.cardId = nextCard.id;
        ui.sectionId = nextCard.sectionId;
        ui.cardStep = 'learn';
        ui.view = 'card';
        render();
        return;
      }
    }
    ui.view = 'question';
    const queue = engine.getQueue(state, course);
    state.current.qid = queue[0] || null;
    render();
    if (mode === 'grand' && !queue.length) showToast('暂无题目', 'warn');
    return;
  }

  if (act === 'open-section') {
    ui.sectionId = el.dataset.section;
    ui.feedback = null;
    ui.stage = 'chapters'; ui.cardStep = 'learn'; ui.gate = null;
    const lvNow = course.levels.find((l) => l.id === state.levelId);
    const secNow = lvNow?.sections.find((s) => s.id === ui.sectionId);
    const firstCard = secNow ? engine.sectionCards(course, lvNow.id, secNow.id)[0] : null;
    if (firstCard) {
      ui.cardId = firstCard.id;
      ui.view = 'card';
    } else {
      ui.view = 'cards'; // 无卡片的节（章末/综合）直接看题目入口
      const firstQ = lvNow?.questions.find((q) => q.sectionId === ui.sectionId);
      if (firstQ) state.current.qid = firstQ.id;
    }
    render();
    return;
  }

  if (act === 'show-outline') {
    ui.view = 'section';
    ui.feedback = null;
    render();
    return;
  }

  // 卡片内第 2 步：看带讲解的例题
  if (act === 'card-example') {
    ui.cardStep = 'example';
    ui.feedback = null;
    render();
    return;
  }

  // 全书综合检测（期中→期末）：各章走完后的独立一环
  if (act === 'gate-comprehensive') {
    engine.switchMode(state, 'comprehensive');
    ui.stage = 'comprehensive'; ui.gate = null; ui.feedback = null;
    const qids = engine.getQueue(state, course);
    if (!qids.length) { showToast('暂无综合检测题', 'warn'); return; }
    goToQuestion(qids[0]);
    return;
  }

  // 清错题库：进入错题模式逐道清空，清空后自动进入大检测门
  if (act === 'gate-clear-wrong') {
    engine.switchMode(state, 'wrong');
    ui.stage = 'clearWrong'; ui.gate = null; ui.feedback = null;
    const qids = engine.getQueue(state, course);
    if (!qids.length) { ui.gate = 'grand'; ui.view = 'gate'; render(); return; }
    goToQuestion(qids[0]);
    return;
  }

  // 大检测：终点，纯做题
  if (act === 'gate-grand') {
    engine.markGrandStarted(state);
    ui.stage = 'grand'; ui.gate = null; ui.feedback = null;
    const qids = engine.getQueue(state, course);
    if (!qids.length) { showToast('暂无题目', 'warn'); return; }
    goToQuestion(qids[0]);
    return;
  }

  // 卡片级循环：学完当前卡片 → 进入这张卡片自己的习题（例题已在卡片内讲解）
  if (act === 'card-done') {
    const lv = course.levels.find((l) => l.id === state.levelId);
    const card = lv.cards.find((c) => c.id === ui.cardId) || lv.cards[0];
    if (!card) { showToast('没有可学的卡片', 'warn'); return; }
    ui.stage = 'chapters'; ui.cardStep = 'learn'; ui.gate = null;
    engine.markCardRead(state, card.id);
    // 该节卡片全部学过后，同步 section 级标记（兼容大检测前置条件）
    const secCards = engine.sectionCards(course, lv.id, card.sectionId);
    if (secCards.length && secCards.every((c) => engine.isCardRead(state, c.id))) {
      engine.markCardsRead(state, card.sectionId);
    }
    engine.switchMode(state, 'study');
    const cardQs = engine.cardQuestions(course, card.id);
    const firstQ = cardQs[0] || lv.questions.find((q) => q.sectionId === card.sectionId) || lv.questions[0];
    if (!firstQ) {
      // 这张卡片没有题：看看下一张卡片
      const idx = lv.cards.findIndex((c) => c.id === card.id);
      const next = lv.cards[idx + 1];
      if (next) { ui.cardId = next.id; ui.view = 'card'; render(); }
      else { ui.view = 'section'; render(); }
      return;
    }
    ui.cardId = card.id;
    ui.sectionId = firstQ.sectionId || card.sectionId;
    goToQuestion(firstQ.id);
    return;
  }

  // 旧格式回退：整节卡片学完 → 进入该节题目
  if (act === 'cards-done') {
    if (ui.sectionId) engine.markCardsRead(state, ui.sectionId);
    engine.switchMode(state, 'study');
    const lv = course.levels.find((l) => l.id === state.levelId);
    const sec = lv.sections.find((s) => s.id === ui.sectionId);
    // 从当前节的第一题开始（不是全书第一题）
    const firstQ = lv.questions.find((q) => q.sectionId === ui.sectionId)
      || lv.questions[0];
    state.current.qid = firstQ ? firstQ.id : null;
    ui.view = 'question';
    ui.feedback = null;
    render();
    return;
  }

  if (act === 'start-studying') {
    engine.switchMode(state, 'study');
    const lv = course.levels.find((l) => l.id === state.levelId);
    const sec = lv.sections.find((s) => s.id === ui.sectionId);
    // 若当前节卡片没学完，先回卡片页（流程不能跳过）
    if (sec && engine.sectionHasCards(course, state.levelId, sec.id) && !engine.areCardsRead(state, sec.id)) {
      ui.view = 'cards';
      showToast('先学完本节知识卡片，再开始做题', 'warn');
      return;
    }
    const firstQ = lv.questions.find((q) => q.sectionId === ui.sectionId) || lv.questions[0];
    state.current.qid = firstQ ? firstQ.id : null;
    ui.view = 'question';
    ui.feedback = null;
    render();
    return;
  }

  if (act === 'jump-q') { openCardQuestions(el.dataset.qid); return; }
  if (act === 'prev-q') { goPrev(); return; }
  if (act === 'next-q') { goNext(); return; }
  if (act === 'next-after-explain') { goNext(); return; }
  if (act === 'retry-same') {
    ui.feedback = null;
    ui.answerDraft = '';
    ui.selected = [];
    render();
    return;
  }
  if (act === 'show-level-cleared') { ui.view = 'levelcleared'; render(); return; }
  if (act === 'reset-progress') { resetProgress(); return; }

  if (act === 'pick') {
    if (ui.feedback) return;
    const q = currentQ();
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
  if (e.target.id === 'answer-input') ui.answerDraft = e.target.value;
});

root.addEventListener('change', (e) => {
  if (e.target.matches('.course-select')) {
    const key = e.target.value;
    if (!key || key === courseKey) return;
    openCourse(key)
      .then(() => render())
      .catch((err) => showToast('切换课程失败：' + (err.message || err), 'warn'));
  }
});

/* ---------------- 启动 ---------------- */

// 全局错误兜底：任何未捕获错误都显示在页面上，绝不留白屏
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
  courses = await store.listCourses();
  // 有磁盘目录（或处于降级模式）时，自动恢复上次课程；否则停在欢迎页引导选目录
  if (!store.isFsSupported() || store.hasDirectory()) {
    const last = await store.getLastCourse();
    const key = last && courses.includes(last) ? last : courses[0];
    if (key) {
      try {
        await openCourse(key);
        return;
      } catch (e) {
        console.error('加载课程失败', e);
        showToast('加载课程失败：' + (e.message || e), 'warn');
      }
    }
  }
  safeRender();
})();
