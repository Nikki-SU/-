/**
 * 学习系统核心引擎：三级闯关、错题生命周期、解析规则、大检测、AI 判分。
 * 状态经 fsstore 写入本地磁盘（降级时写 localStorage）；每门课程独立存档，互不覆盖。
 * 题号来自内容本身，任何移出/重排都不改变题号。
 */

import { findQuestion, countBlanks, hasCardExample, parseCardExample } from './parser.js';
import { shuffleWithSeed, newShuffleSeed } from './shuffle.js';

// 严格例题解析：删除了原 deriveExampleAnswer（正则猜答案），改为显式字段。
// re-export 保持 app.js 的 import 路径不变。
export { hasCardExample, parseCardExample };
import * as store from './fsstore.js';

/** 六种题型开关的合法 key（单选/不定项分开）。顺序即 UI 展示顺序。 */
export const TYPE_KEYS = ['single', 'multi', 'fill', 'short', 'essay', 'term'];
export const TYPE_KEYS_DEFAULT = [...TYPE_KEYS];

export const DEFAULT_SETTINGS = {
  apiKey: '',
  apiBase: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  enabledTypes: [...TYPE_KEYS_DEFAULT], // 题型开关：默认全开；只保留合法 key 的子集，且非空
  debtTypes: [],                        // 新开题型产生的欠债；还清一种销账移除。默认空=无欠债
  readEnabled: true,                    // 朗读开关：开启时知识点卡片可朗读
  readAuto: false,                      // 展示卡片时自动朗读（默认关，避免未经操作的自动播放）
  readRate: 1,                          // 朗读倍速 0.5~5.0
};

/** 题目 → 题型 key。单选/不定项按 subtype 拆成 single/multi，其余直接用 q.type。未知返回 null。 */
export function typeKeyOf(q) {
  if (!q) return null;
  if (q.type === 'choice') return q.subtype === 'multi' ? 'multi' : (q.subtype === 'single' ? 'single' : null);
  return TYPE_KEYS.includes(q.type) ? q.type : null;
}

/** 规整 enabledTypes：过滤非法、去重、保序；空集回退为全开（至少开一种）。 */
export function normalizeEnabledTypes(value) {
  const arr = Array.isArray(value) ? value : [];
  const clean = TYPE_KEYS.filter((k) => arr.includes(k));
  return clean.length ? clean : [...TYPE_KEYS_DEFAULT];
}

/** 该题是否开启。 */
export function questionEnabled(q, settings) {
  const enabled = normalizeEnabledTypes(settings && settings.enabledTypes);
  const k = typeKeyOf(q);
  return k ? enabled.includes(k) : false; // 未知题型不进队列，零兜底
}

/** 只保留开启题型的题。 */
export function filterByEnabled(questions, settings) {
  return (questions || []).filter((q) => questionEnabled(q, settings));
}

/** 判题 AI 专用 prompt：强制指定输出格式，杜绝「得不到分数」；开放/封闭两套规则 */
export const JUDGE_SYSTEM_PROMPT = `你是「学习系统」的专用阅卷 AI，只负责按给定标准判分。

【铁律 · 必须遵守】
你的回复必须且只能是一行 JSON，不要输出任何解释、Markdown、代码块、前后缀或多余文字。
JSON 字段与类型必须完全一致：
{"total":100,"score":<0到100的整数>,"full":<true或false>,"points":[{"name":"要点原文","hit":<true或false>}],"feedback":"不超过30字的中文评语"}

【第一步：判断题型】
先根据题干判断本题是「封闭题」还是「开放题」，再套用对应规则判分，两套规则不可混用。
- 封闭题：答案唯一或有限确定——单选、填空中的确定事实/数值、名词解释的确定要点、有标准答案的简答。
- 开放题：题干含「列举/举出/至少 N 个/任意 N 个/举例说明/试述/概述/为什么/比较/说明…意义」等，答案不唯一；凡符合学科事实、言之有理的答案都应算对。

【封闭题规则】（严格按采分点）
1. score 按采分点逐条命中给分；全部采分点命中才 score=100 且 full=true，事实错误不命中。
2. 填空题：语义等价、同义表述、中英文术语均算命中；不要死抠字面，但事实错误不算命中。
3. 简答题：只看采分点，采分点全中即满分。
4. 论述题：采分点全中但论述不充分（无展开、无逻辑、无例子）时，score 不得为 100，full=false。
5. 名词解释：要点答全才满分。
6. points 数组必须覆盖题目给出的每一个采分点/评分条目，name 用该条目原文。
7. 用户答案为空、答非所问时 score=0，full=false。
8. 只判分，不改题目、不补充知识点。
9. 多空填空题：按题目给出的空数逐空判分，每空一项 point、name 用该空采分点原文；部分空命中时按命中比例给分且 full=false，全部命中才满分。

【开放题规则】（采分点仅供参考示例，不是唯一标准答案库）
10. 题目提供的采分点只是「参考示例」，不是「唯一标准答案库」；不得仅因用户答案不在采分点里就判错。
11. 用你自己的学科知识判断：用户答案中的每一个要点，只要符合事实、与题目要求的方向一致、表述合理，就算命中——即使它与给定采分点完全不同，也必须给分。
12. 按「有效要点数 ÷ 题目要求数」给分（题目未写明确数量时，按要点是否充分、正确覆盖题意给分）。例如要求「至少 4 个」，用户答出 4 个符合事实、特点说明正确的要点，即使与采分点列的 4 个完全不同，也应 score=100、full=true。
13. 采分点里把多个答案绑在一条的情况（如「Met；Cys」算一条），用户只答其中一个也按一个有效要点计，不能因为「没答全那一整条」扣分。
14. 事实错误、答非所问、凑数的要点不算命中，也不计入有效要点数。
15. full=true 的条件：满足题目要求的要点数量且每个要点都符合事实。
16. points 数组改为列出用户答案中实际答出的各个要点，name 用该要点在用户答案里的原文（简短），hit 按该要点是否符合事实判定；反馈展示的是「用户答对的要点」，而不是「没命中标准答案的哪几条」。

现在开始判分。`;

/** levelState 的数组/对象字段补齐：防御异常存档、手工 state、迁移中途的残缺对象 */
const LS_ARRAY_FIELDS = ['studiedIds', 'wrongIds', 'chapterReviewIds', 'chapterDone', 'exampleDone', 'readCardIds'];
function ensureLevelArrays(ls) {
  if (!ls) return ls;
  for (const f of LS_ARRAY_FIELDS) if (!Array.isArray(ls[f])) ls[f] = [];
  if (!ls.cardsRead || typeof ls.cardsRead !== 'object') ls.cardsRead = {};
  return ls;
}

function freshLevelState(unlocked) {
  return {
    unlocked,
    studiedIds: [],
    wrongIds: [],
    chapterReviewIds: [],
    // 章节级顺序：已完成章节（section id）与例题已做对的卡片（card id）
    chapterDone: [],
    exampleDone: [],
    grandDone: false,
    grandStarted: false,        // 大检测是否已开始（区分"未开始"和"进行中"）
    grandWrongCleared: false,
    cleared: false,
    // 学习流程：每个 section 的卡片是否已学完（学完才解锁该节题目）
    cardsRead: {},
    // 卡片级循环：逐张学过的卡片 id（section 级标记由它推导，兼容旧存档）
    readCardIds: [],
    // 全书综合检测（期中/期末）是否已完成——大检测前置条件之一
    comprehensiveDone: false,
  };
}

const COMPREHENSIVE_TYPES = ['midterm', 'final', 'comprehensive'];
export function isComprehensiveQuestion(q) {
  return !!q && COMPREHENSIVE_TYPES.includes(q.sectionType);
}

/** 全书综合检测题：先期中、后期末，再其它综合（按原文顺序） */
export function comprehensiveQuestions(course, levelId) {
  const lv = course.levels.find((l) => l.id === levelId);
  if (!lv) return [];
  return lv.questions
    .map((q, i) => ({ q, i }))
    .filter(({ q }) => isComprehensiveQuestion(q))
    .sort((a, b) => COMPREHENSIVE_TYPES.indexOf(a.q.sectionType) - COMPREHENSIVE_TYPES.indexOf(b.q.sectionType) || a.i - b.i)
    .map(({ q }) => q);
}

export function isComprehensiveDone(state, course, levelId = state.levelId) {
  const qs = consolidationQuestions(course, levelId, state.settings);
  if (!qs.length) return true; // 没有综合题则此步自动满足
  const ls = state.levelStates[levelId];
  const studied = (ls?.studiedIds || []);
  return qs.every((q) => studied.includes(q.id));
}

/* ---------------- 章节级顺序：一章完成才解锁下一章 ---------------- */

export function chapterSections(course, levelId) {
  const lv = course.levels.find((l) => l.id === levelId);
  return lv ? lv.sections.filter((s) => s.type === 'chapter') : [];
}

export function chapterEndSections(course, levelId) {
  const lv = course.levels.find((l) => l.id === levelId);
  return lv ? lv.sections.filter((s) => s.type === 'chapterEnd') : [];
}

/** 第 chIdx 章（0 起）的「章 + 章末」两节 id */
export function chapterScopeIds(course, levelId, chIdx) {
  const ch = chapterSections(course, levelId)[chIdx];
  if (!ch) return null;
  const end = chapterEndSections(course, levelId)[chIdx];
  return { chapterId: ch.id, endId: end ? end.id : null, ids: end ? [ch.id, end.id] : [ch.id] };
}

/** 第 chIdx 章的全部题（卡片题 + 章末题），按原文顺序 */
export function chapterQuestions(course, levelId, chIdx) {
  const scope = chapterScopeIds(course, levelId, chIdx);
  if (!scope) return [];
  const lv = course.levels.find((l) => l.id === levelId);
  if (!lv) return [];
  return lv.questions.filter((q) => scope.ids.includes(q.sectionId));
}

export function isChapterUnlocked(state, course, levelId, chIdx) {
  if (chIdx <= 0) return true;
  const prev = chapterSections(course, levelId)[chIdx - 1];
  if (!prev) return false;
  const ls = state.levelStates[levelId];
  return !!(ls && (ls.chapterDone || []).includes(prev.id));
}

export function isChapterDone(state, course, levelId, chIdx) {
  const ch = chapterSections(course, levelId)[chIdx];
  if (!ch) return false;
  const ls = state.levelStates[levelId];
  return !!(ls && (ls.chapterDone || []).includes(ch.id));
}

/** 当前应处的章节：优先存档里记录的章节，否则取第一章未完成且已解锁的 */
export function currentChapterIndex(state, course, levelId = state.levelId) {
  const chs = chapterSections(course, levelId);
  if (!chs.length) return 0;
  const explicit = state.current && state.current.chapterIdx;
  if (typeof explicit === 'number' && explicit >= 0 && explicit < chs.length &&
      isChapterUnlocked(state, course, levelId, explicit) &&
      !isChapterDone(state, course, levelId, explicit)) {
    return explicit;
  }
  for (let i = 0; i < chs.length; i++) {
    if (isChapterUnlocked(state, course, levelId, i) && !isChapterDone(state, course, levelId, i)) return i;
  }
  return chs.length - 1;
}

/**
 * 卡片例题是否处于开启题型。例题固定是选择类（单选/不定项），按 subtype 判。
 * 题型被关掉时，例题等于“跳过”，不该要求做、也不该挡住章节完成。
 */
export function cardExampleEnabled(card, settings) {
  if (!hasCardExample(card)) return false;
  const ex = parseCardExample(card);
  if (!ex) return false;
  return questionEnabled({ type: 'choice', subtype: ex.subtype }, settings);
}

/** 进入「本章错题回顾」之前的前置条件：卡片图文/例题 + 本章全部习题都做过 */
export function chapterStudyComplete(state, course, levelId, chIdx) {
  const ls = state.levelStates[levelId];
  const ch = chapterSections(course, levelId)[chIdx];
  if (!ls || !ch) return false;
  const cards = sectionCards(course, levelId, ch.id);
  // 被题型关掉的例题视为跳过，不进入“必须做完”的判定
  const cardsOk = cards.every((c) =>
    (ls.readCardIds || []).includes(c.id) &&
    (!cardExampleEnabled(c, state.settings) || (ls.exampleDone || []).includes(c.id))
  );
  // 只按开启题型判定：关掉的题型不进流程，也不该卡住本章完成。
  // 空章（没有任何可学内容）视为"无题可做"直接满足——否则用户会被永久锁死在空章。
  const qs = filterByEnabled(chapterQuestions(course, levelId, chIdx), state.settings);
  const studied = ls.studiedIds || [];
  const qsOk = qs.every((q) => studied.includes(q.id));
  return cardsOk && qsOk;
}

/**
 * 本章错题是否清空：错题库（wrongIds）里不再有属于本章的题。
 * 本章错题不单独记账，而是按题目内容（它属于哪一章）从错题库里推导——
 * 同一道题无论在哪一关做错，都只进错题库一本账，避免两本账不同步把章锁死。
 */
export function chapterReviewCleared(state, course, levelId, chIdx) {
  const scope = chapterScopeIds(course, levelId, chIdx);
  if (!scope) return true;
  const ls = state.levelStates[levelId];
  if (!ls) return false;
  const inChapter = new Set(chapterQuestions(course, levelId, chIdx).map((q) => q.id));
  return !(ls.wrongIds || []).some((id) => inChapter.has(id));
}

/** 完成一章：写入 chapterDone，并清掉错题库里本章残留的错题（章末已重做清空，这里是兜底） */
export function markChapterDone(state, course, chIdx) {
  const ch = chapterSections(course, state.levelId)[chIdx];
  if (!ch) return;
  const ls = ensureLevelArrays(state.levelStates[state.levelId]);
  if (!ls.chapterDone.includes(ch.id)) ls.chapterDone.push(ch.id);
  const inChapter = new Set(chapterQuestions(course, state.levelId, chIdx).map((q) => q.id));
  ls.wrongIds = (ls.wrongIds || []).filter((id) => !inChapter.has(id));
  saveState(state);
}

/**
 * 修复"章已实际做完但没打完成标记"的中间态。
 * 场景：做完一章最后一题后若被刷新/回看打断，没走 goNext 的 completeChapterAndAdvance，
 * chapterDone 没写入，导致下一章被 isChapterUnlocked 误锁死。
 * 若本章卡片/例题/题都做完且本章错题清空，就补打 markChapterDone。
 */
export function repairChapterCompletion(state, course, levelId, chIdx) {
  // "完成"的实质是本章正式题都做过；卡片/例题标记可能因刷新或回看丢失，不作为硬门槛
  const ls = state.levelStates[levelId];
  const ch = chapterSections(course, levelId)[chIdx];
  if (!ls || !ch || isChapterDone(state, course, levelId, chIdx)) return false;
  // 与 chapterStudyComplete 一致：只按开启题型判定；空章视为已完成，不锁死解锁链。
  const qs = filterByEnabled(chapterQuestions(course, levelId, chIdx), state.settings);
  const studied = ls.studiedIds || [];
  const allQsDone = qs.every((q) => studied.includes(q.id));
  if (!allQsDone || !chapterReviewCleared(state, course, levelId, chIdx)) return false;
  const prevLevel = state.levelId;
  state.levelId = levelId;
  markChapterDone(state, course, chIdx);
  state.levelId = prevLevel;
  return true;
}

/** 各章（卡片+例题+习题+章末+本章错题）是否全部完成 */
export function chaptersAllDone(state, course, levelId = state.levelId) {
  const chs = chapterSections(course, levelId);
  if (!chs.length) return false;
  const ls = state.levelStates[levelId];
  if (!ls) return false;
  if ((ls.chapterDone || []).length) {
    return chs.every((ch) => ls.chapterDone.includes(ch.id));
  }
  // 兼容旧存档：没有 chapterDone 字段时，按旧的卡片/题目进度推导
  return chs.every((ch, i) =>
    chapterStudyComplete(state, course, levelId, i) && chapterReviewCleared(state, course, levelId, i)
  );
}

/** 全书综合（期中→期末）之外的补漏题，并入综合总习题环节 */
export function consolidationQuestions(course, levelId, settings = null) {
  const comps = comprehensiveQuestions(course, levelId);
  const lv = course.levels.find((l) => l.id === levelId);
  if (!lv) return settings ? filterByEnabled(comps, settings) : comps;
  const extra = lv.questions.filter((q) => q.sectionType === 'other');
  return settings ? filterByEnabled([...comps, ...extra], settings) : [...comps, ...extra];
}

/* ---------------- 卡片例题：把讲解例题变成可作答的题 ---------------- */

export function isExampleDone(state, cardId) {
  const ls = state.levelStates[state.levelId];
  return !!(ls && (ls.exampleDone || []).includes(cardId));
}

export function markExampleDone(state, cardId) {
  const ls = state.levelStates[state.levelId];
  if (!ls.exampleDone) ls.exampleDone = [];
  if (cardId && !ls.exampleDone.includes(cardId)) ls.exampleDone.push(cardId);
  saveState(state);
}

/** 例题作答落库：不污染 studiedIds / wrongIds，只记例题完成状态 */
export function commitExampleAnswer(state, cardId, answer, evaluation) {
  const qid = `${cardId}-example`;
  const prev = state.attempts[qid] || { count: 0, history: [] };
  const count = prev.count + 1;
  const correct = evaluation.correct === true;
  state.attempts[qid] = {
    count,
    lastCorrect: correct,
    lastScore: evaluation.score ?? 0,
    history: [...(prev.history || []), { correct, score: evaluation.score ?? 0, at: Date.now() }].slice(-20),
  };
  if (correct) markExampleDone(state, cardId);
  saveState(state);
  return {
    correct,
    score: evaluation.score ?? 0,
    feedback: evaluation.feedback || '',
    points: evaluation.points || [],
    error: evaluation.error || null,
    isFirst: count === 1,
    showExplanation: count === 1 || !correct,
    retryInPlace: !correct,
  };
}

export function markComprehensiveDone(state) {
  const ls = state.levelStates[state.levelId];
  ls.comprehensiveDone = true;
  saveState(state);
}

/* ---------------- 卡片级学习单元 ---------------- */

export function cardById(course, cardId) {
  for (const lv of course.levels) {
    const c = lv.cards.find((x) => x.id === cardId);
    if (c) return c;
  }
  return null;
}

export function sectionCards(course, levelId, sectionId) {
  const lv = course.levels.find((l) => l.id === levelId);
  if (!lv) return [];
  return lv.cards.filter((c) => c.sectionId === sectionId);
}

export function firstLevelCard(course, levelId) {
  const lv = course.levels.find((l) => l.id === levelId);
  return lv?.cards[0] || null;
}

/** 属于某张卡片的习题（按原文顺序） */
export function cardQuestions(course, cardId) {
  for (const lv of course.levels) {
    const arr = lv.questions.filter((q) => q.cardId === cardId);
    if (arr.length) return arr;
  }
  return [];
}

export function markCardRead(state, cardId) {
  const ls = state.levelStates[state.levelId];
  if (!ls.readCardIds) ls.readCardIds = []; // 兼容旧存档
  if (cardId && !ls.readCardIds.includes(cardId)) ls.readCardIds.push(cardId);
  saveState(state);
}

export function isCardRead(state, cardId) {
  const ls = state.levelStates[state.levelId];
  return !!(ls.readCardIds && ls.readCardIds.includes(cardId));
}

/** 该节所有卡片是否都逐张学过（旧存档 readCardIds 缺失时退回 section 级标记） */
export function sectionCardsAllRead(state, course, sectionId) {
  const cards = sectionCards(course, state.levelId, sectionId);
  if (!cards.length) return true;
  const ls = state.levelStates[state.levelId];
  if (ls.readCardIds && ls.readCardIds.length) {
    return cards.every((c) => ls.readCardIds.includes(c.id));
  }
  return !!(ls.cardsRead && ls.cardsRead[sectionId]);
}


/** 标记某节的卡片已学完（学习流程：先看卡片才能做题） */
export function markCardsRead(state, sectionId) {
  const ls = state.levelStates[state.levelId];
  if (sectionId) {
    if (!ls.cardsRead) ls.cardsRead = {}; // 兼容旧存档
    ls.cardsRead[sectionId] = true;
  }
  saveState(state);
}

export function areCardsRead(state, sectionId) {
  const ls = state.levelStates[state.levelId];
  return !!(ls.cardsRead && ls.cardsRead[sectionId]); // 兼容旧存档：缺字段视为未读
}

/** 某节是否还有卡片（无卡片的节如章末/综合直接可刷） */
export function sectionHasCards(course, levelId, sectionId) {
  const lv = course.levels.find((l) => l.id === levelId);
  const sec = lv?.sections.find((s) => s.id === sectionId);
  if (!sec) return false;
  return sec.cardIds.length > 0 || lv.cards.some((c) => c.sectionId === sectionId);
}

export function createInitialState(course, courseKey = '') {
  const levelStates = {};
  course.levels.forEach((lv, i) => {
    levelStates[lv.id] = freshLevelState(i === 0);
  });
  return {
    version: 1,
    courseKey,
    levelId: course.levels[0]?.id || 'primary',
    levelStates,
    attempts: {},
    current: { mode: 'study', qid: null, index: 0, chapterIdx: 0 },
    examSeed: 1,            // 检测题序种子：每次进入大检测/终极检测重新生成
    final: { started: false, done: false, cleared: false, wrongIds: [] }, // 终极检测（三级混合）进度
    wrongExit: null,        // 错题库清空后的去向：'chapter'|'grand'|'final'，刷新不丢
    settings: { ...DEFAULT_SETTINGS },
  };
}

/**
 * 载入某课程的进度。
 * saved 由调用方从 fsstore.readProgress(courseKey) 异步取出后传入，
 * 保持本函数同步，避免改动引擎内大量同步调用点。
 */
export function loadState(course, courseKey = '', saved = null) {
  try {
    if (!saved) return createInitialState(course, courseKey);
    if (saved.version !== 1) return createInitialState(course, courseKey);
    const base = createInitialState(course, courseKey);
    // 必须深合并每个 levelState：旧版存档没有 cardsRead 等新字段，
    // 浅合并会让 saved.levelStates[id] 整个覆盖 base，导致新字段缺失 → areCardsRead 崩溃 → 白屏。
    const mergedLevelStates = {};
    for (const id of Object.keys(base.levelStates)) {
      mergedLevelStates[id] = ensureLevelArrays({
        ...base.levelStates[id],
        ...(saved.levelStates?.[id] || {}),
      });
    }
    const merged = {
      ...base,
      ...saved,
      settings: { ...base.settings, ...(saved.settings || {}) },
      levelStates: mergedLevelStates,
      attempts: saved.attempts || {},
      examSeed: saved.examSeed || 1,
      final: { ...base.final, ...(saved.final || {}) },
      wrongExit: saved.wrongExit || null,
    };
    // 迁移旧存档：此前例题不可作答、章节不分级；按已学卡片/已做题目回填新字段，
    // 避免老用户被新流程卡死。新存档原样保留。
    for (const lv of course.levels) {
      const ls = merged.levelStates[lv.id];
      const old = saved.levelStates?.[lv.id] || {};
      if (!old.exampleDone) {
        ls.exampleDone = lv.cards
          .filter((c) => hasCardExample(c) && (ls.readCardIds || []).includes(c.id))
          .map((c) => c.id);
      }
      if (!old.chapterDone) {
        ls.chapterDone = chapterSections(course, lv.id).filter((ch, i) => {
          const cards = sectionCards(course, lv.id, ch.id);
          const cardsOk = cards.every((c) => (ls.readCardIds || []).includes(c.id));
          const qs = chapterQuestions(course, lv.id, i);
          return cardsOk && qs.length > 0 && qs.every((q) => ls.studiedIds.includes(q.id));
        }).map((ch) => ch.id);
      }
    }
    if (!course.levels.some((l) => l.id === merged.levelId)) merged.levelId = course.levels[0].id;
    merged.courseKey = courseKey; // 以当前课程为准，避免存档里的旧值串课
    return merged;
  } catch {
    return createInitialState(course, courseKey);
  }
}

/**
 * 同步调用、异步落盘：把 state 写回它所属课程的 <课程名>.progress.json。
 * fsstore.writeProgress 内部已捕获异常，这里再兜一层防止意外 reject。
 */
export function saveState(state) {
  try {
    if (state && state.courseKey) store.writeProgress(state.courseKey, state).catch(() => {});
  } catch (e) {
    console.warn('保存进度失败', e);
  }
}

export function saveSettings(state, settings) {
  state.settings = { ...state.settings, ...settings };
  saveState(state);
}

export function resetProgress(course, courseKey = '') {
  const state = createInitialState(course, courseKey);
  saveState(state);
  return state;
}

/* ---------------- 队列与访问 ---------------- */

export function levelQuestions(course, levelId) {
  const lv = course.levels.find((l) => l.id === levelId);
  return lv ? lv.questions : [];
}

/**
 * 检测题池：例题 + 习题的题号列表（检测不带卡片，只做例题和习题）。
 * - levelId 给定 → 本级；不给定 → 三级全部（终极检测）。
 * 例题 id 形如 <cardId>-example，和正式题同构，findQuestion 能查到。
 */
export function examQuestionIds(course, levelId = null, settings = null) {
  const levels = levelId ? course.levels.filter((l) => l.id === levelId) : course.levels;
  const ids = [];
  for (const lv of levels) {
    // 例题按题型开关过滤：若单选/不定项都关掉，例题也不进检测池
    for (const card of lv.cards) {
      if (hasCardExample(card)) {
        const ex = parseCardExample(card);
        if (!settings || !ex || questionEnabled({ type: 'choice', subtype: ex.subtype }, settings)) {
          ids.push(`${card.id}-example`);
        }
      }
    }
    const qs = settings ? filterByEnabled(lv.questions, settings) : lv.questions;
    for (const q of qs) ids.push(q.id);
  }
  return ids;
}

/** 按种子打乱题号列表（大检测/终极检测每次进入都换种子，防止记住顺序等于记住答案） */
export function shuffledExamIds(course, levelId, seed, settings = null) {
  return shuffleWithSeed(examQuestionIds(course, levelId, settings), seed);
}

export function getQueue(state, course, mode = state.current.mode) {
  const qs = levelQuestions(course, state.levelId);
  const ls = state.levelStates[state.levelId];
  let ids;
  // 还债模式：只刷 state.debt 指定的单一题型，从该级别到当前级别的全部题；不看卡片、不走章节顺序
  if (mode === 'debt' && state.debt) {
    const { typeKey, levelId } = state.debt;
    const targetLevel = levelId || state.levelId;
    const lvQs = levelQuestions(course, targetLevel);
    ids = lvQs.filter((q) => typeKeyOf(q) === typeKey).map((q) => q.id);
    const studied = new Set(state.levelStates[targetLevel]?.studiedIds || []);
    const wrong = new Set(state.levelStates[targetLevel]?.wrongIds || []);
    ids = ids.filter((id) => !studied.has(id) || wrong.has(id));
    return ids;
  }
  // 章节学习
  if (mode === 'study') {
    const chIdx = currentChapterIndex(state, course, state.levelId);
    ids = chapterQuestions(course, state.levelId, chIdx).map((q) => q.id);
  }
  // 本章错题回顾
  else if (mode === 'chapterReview') {
    const chIdx = currentChapterIndex(state, course, state.levelId);
    const inChapter = new Set(chapterQuestions(course, state.levelId, chIdx).map((q) => q.id));
    ids = (ls?.wrongIds || []).filter((id) => inChapter.has(id));
  }
  // 全书综合
  else if (mode === 'comprehensive') ids = consolidationQuestions(course, state.levelId, state.settings).map((q) => q.id);
  // 大检测
  else if (mode === 'grand') ids = shuffledExamIds(course, state.levelId, state.examSeed || 1, state.settings);
  // 终极检测
  else if (mode === 'final') ids = shuffledExamIds(course, null, state.examSeed || 1, state.settings);
  // 错题本
  else ids = [...(ls?.wrongIds || [])];

  // 统一出口：按开启题型过滤；例题等找不到 q 的不过滤，交上层
  const byId = new Map(qs.map((q) => [q.id, q]));
  return ids.filter((id) => {
    const q = byId.get(id);
    return q ? questionEnabled(q, state.settings) : true;
  });
}

export function canAccessLevel(state, course, levelId) {
  const idx = course.levels.findIndex((l) => l.id === levelId);
  if (idx <= 0) return true;
  const prev = course.levels[idx - 1];
  return !!state.levelStates[prev.id]?.cleared;
}

/** 本级大检测是否可做：章节+综合全做完、且错题库已清（与 enterGrand 守卫一致） */
export function canEnterGrand(state, course, levelId = state.levelId) {
  const ls = state.levelStates[levelId];
  if (!ls) return false;
  return chaptersAllDone(state, course, levelId) &&
    isComprehensiveDone(state, course, levelId) &&
    ls.wrongIds.length === 0;
}

/** 终极检测是否可做：三级全部通关（作为大检测阶段下的最终环节） */
export function canEnterFinal(state, course) {
  return course.levels.every((l) => !!state.levelStates[l.id]?.cleared);
}

export function switchLevel(state, course, levelId) {
  if (!canAccessLevel(state, course, levelId)) return false;
  state.levelId = levelId;
  state.current = { mode: 'study', qid: null, index: 0, chapterIdx: 0 };
  saveState(state);
  return true;
}

export function switchMode(state, mode) {
  const chapterIdx = state.current && typeof state.current.chapterIdx === 'number' ? state.current.chapterIdx : 0;
  state.current = { mode, qid: null, index: 0, chapterIdx };
  saveState(state);
}

/**
 * 进入大检测：把本级所有检测题（例题+习题）当作全新题重做。
 * - 重新生成题序种子，打乱本级所有题目；
 * - 清空本级检测题的 attempts（否则旧的 lastCorrect 会让题显示只读答案，无法重做）；
 * - 清空错题库，从干净状态开始；
 * - 保留 studiedIds 等历史学习记录。
 * course 可选：不传时只重置标志，兼容旧调用。
 */
export function markGrandStarted(state, course) {
  const ls = ensureLevelArrays(state.levelStates[state.levelId]);
  ls.grandDone = false;
  ls.grandStarted = true;       // 标记大检测已开始，刷新续做不再重复清空
  ls.grandWrongCleared = false;
  ls.wrongIds = [];
  state.examSeed = newShuffleSeed();
  if (course) {
    const ids = new Set(examQuestionIds(course, state.levelId, state.settings));
    for (const qid of Object.keys(state.attempts)) {
      if (ids.has(qid)) delete state.attempts[qid];
    }
  }
  const chapterIdx = state.current && typeof state.current.chapterIdx === 'number' ? state.current.chapterIdx : 0;
  state.current = { mode: 'grand', qid: null, index: 0, chapterIdx };
  saveState(state);
}

/* ---------------- 判分 ---------------- */

function extractJSON(text) {
  let t = String(text || '').replace(/```(?:json)?/gi, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 选择题判分：判「内容」，不判「字母/位置」。
 * 用户选的是选项文字，正确答案也是选项文字——字母只是容器位置，
 * 软件可以任意打乱选项顺序，判分结果不受影响。
 * 记住的应该是知识内容，不是"答案在 B"这种位置。
 */
function normalizeAnswerText(s) {
  return String(s || '')
    .replace(/^[\sA-Fa-f][.．、)）]\s*/, '') // 去掉可能带的 "A." 前缀
    .replace(/\s+/g, '')
    .replace(/[。，,、；;。]/g, '')
    .toLowerCase()
    .trim();
}

export async function evaluateAnswer(question, answer, settings) {
  // 选择题：按选项内容判定（不是字母）
  if (question.type === 'choice') {
    let userTexts = [];
    let rightTexts = [];

    if (typeof answer === 'string' && answer.startsWith('text:')) {
      // 新格式：提交的是选项文字，形如 "text:文字1||文字2"
      userTexts = answer.slice(5).split('||').map(normalizeAnswerText).filter(Boolean);
      // 从 question.answer 的字母解析出正确选项文字
      const letters = String(question.answer || '').split('').filter((c) => /[A-F]/.test(c));
      rightTexts = letters
        .map((L) => question.options.find((o) => o.label === L)?.text || '')
        .map(normalizeAnswerText).filter(Boolean);
    } else {
      // 兼容旧格式：传的仍是字母，就地转成文字再比（仍按内容）
      const letters = String(answer || '').split('').filter((c) => /[A-F]/.test(c));
      userTexts = letters
        .map((L) => question.options.find((o) => o.label === L)?.text || '')
        .map(normalizeAnswerText).filter(Boolean);
      const rightLetters = String(question.answer || '').split('').filter((c) => /[A-F]/.test(c));
      rightTexts = rightLetters
        .map((L) => question.options.find((o) => o.label === L)?.text || '')
        .map(normalizeAnswerText).filter(Boolean);
    }

    const sorted = (a) => [...a].sort();
    const u = sorted(userTexts);
    const r = sorted(rightTexts);
    const correct = u.length > 0 && u.length === r.length && u.every((v, i) => v === r[i]);
    return {
      correct,
      score: correct ? 100 : 0,
      full: correct,
      points: [],
      feedback: correct ? '正确' : '再想想',
      error: null,
    };
  }

  // 非选择题：AI 判分
  if (!settings.apiKey) {
    return {
      correct: false,
      score: 0,
      full: false,
      points: [],
      feedback: '尚未配置 AI Key，无法判分',
      error: 'NO_API_KEY',
    };
  }

  const criteriaLabel = question.type === 'fill' ? '评分标准' : '采分点';
  const typeName = question.typeName || '题目';
  let criteriaText = question.criteria || '（未提供）';
  let answerText = answer || '';
  let judgeHint = '';

  // 多空填空：把「；」合并的答案拆回各空，和用户看到的输入框一一对应
  if (question.type === 'fill') {
    const n = countBlanks(question.content);
    if (n >= 2) {
      const userParts = String(answer || '').split(/[；;]/);
      const refParts = String(question.answer || '').split(/[；;]/);
      const cParts = criteriaText.split(/(?=第[一二三四五六七八九十\d]+空)/).filter(Boolean);
      const perBlank = (arr) => Array.from({ length: n }, (_, i) => `第 ${i + 1} 空：${arr[i] ?? ''}`).join('\n');

      answerText = `共 ${n} 个空，按空作答：\n${perBlank(userParts)}`;
      const lines = [`共 ${n} 个空，逐空采分：`];
      lines.push(cParts.length >= 2
        ? cParts.map((p, i) => {
            const t = p.trim();
            return /^第[一二三四五六七八九十\d]+空/.test(t) ? t : `第 ${i + 1} 空：${t}`;
          }).join('\n')
        : criteriaText);
      if (refParts.length >= 2) lines.push(`参考答案：\n${perBlank(refParts)}`);
      criteriaText = lines.join('\n');
      judgeHint = `\n\n【多空填空题判分要求】这是 ${n} 个空的填空题，必须按空逐一判分。points 数组恰好 ${n} 项、每空一项，name 用该空采分点原文；第 k 空只比对该空的答案，语义等价即命中。部分命中时按命中空数比例给分（命中 1 空给 ${Math.round(100 / n)} 分），full=false；仅全部命中才 score=100 且 full=true。`;
    }
  }

  // 提醒 AI 先判题型再套规则；开放题的采分点仅为参考示例
  const typeHint = '【先判题型】先判断本题是封闭题还是开放题，再套用 system 中对应规则判分；封闭题严格按采分点，开放题的「采分点/评分标准」仅为参考示例，按要点是否符合事实、是否满足题目要求数量给分。';
  const userMessage = `${typeHint}
题型：${typeName}
题目：${question.content.replace(/<img[^>]*>/g, '[图片]')}
${criteriaLabel}：
${criteriaText}
用户答案：
${answerText}${judgeHint}`;

  try {
    const base = String(settings.apiBase || 'https://api.openai.com/v1').replace(/\/$/, '');
    const resp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model || 'gpt-4o-mini',
        messages: [
          { role: 'system', content: JUDGE_SYSTEM_PROMPT },
          { role: 'user', content: userMessage },
        ],
        temperature: 0,
      }),
    });
    if (!resp.ok) {
      return {
        correct: false, score: 0, full: false, points: [],
        feedback: `AI 判题接口返回 ${resp.status}`,
        error: 'API_ERROR',
      };
    }
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content || '';
    const parsed = extractJSON(content);
    if (!parsed || typeof parsed.score !== 'number' || typeof parsed.full !== 'boolean') {
      return {
        correct: false, score: 0, full: false, points: [],
        feedback: 'AI 输出格式异常，请重试',
        error: 'BAD_FORMAT',
        raw: content,
      };
    }
    return {
      correct: parsed.full === true && parsed.score >= 100,
      score: Math.max(0, Math.min(100, Math.round(parsed.score))),
      full: parsed.full === true,
      points: Array.isArray(parsed.points) ? parsed.points : [],
      feedback: parsed.feedback || '',
      error: null,
    };
  } catch (e) {
    return {
      correct: false, score: 0, full: false, points: [],
      feedback: `AI 判题失败：${e.message || e}`,
      error: 'NETWORK',
    };
  }
}

/* ---------------- 结果落库 ---------------- */

/**
 * 应用一次作答结果。
 * 规则要点：
 * - 第一次作答：无论对错都弹解析；之后做对不弹、做错弹并原地重做。
 * - study：做错只记入错题库（wrongIds）；本章错题按题目所属章节从错题库推导，不另记账；
 * - chapterReview / grandWrong / wrong / grand：做对才从错题库移出，题号不变；
 * - review=true（回顾已完成章节）：只判分展示，不改任何进度/错题。
 */
export function commitAnswer(state, course, qid, answer, evaluation, review = false) {
  const q = findQuestion(course, qid);
  if (!q) return null;
  const ls = ensureLevelArrays(state.levelStates[q.levelId]);
  const prev = state.attempts[qid] || { count: 0, history: [] };
  const count = prev.count + 1;
  const isFirst = count === 1;
  const correct = evaluation.correct === true;
  const mode = state.current.mode;

  if (review) {
    // 回顾模式：绝不写 studiedIds / wrongIds，不触发过关
    return {
      correct,
      score: evaluation.score ?? 0,
      feedback: evaluation.feedback || '',
      points: evaluation.points || [],
      error: evaluation.error || null,
      isFirst,
      showExplanation: isFirst || !correct,
      retryInPlace: !correct,
      removedFromWrong: false,
      clearedNow: false,
      wrongCount: ls.wrongIds.length,
    };
  }

  // 终极检测用独立错题库（三级混合，不属于任何一级）；其它模式用本级错题库。
  const isFinal = mode === 'final' || mode === 'finalWrong';
  if (isFinal && !Array.isArray(state.final.wrongIds)) state.final.wrongIds = [];
  const wrongList = isFinal ? state.final.wrongIds : ls.wrongIds;
  const wasWrong = wrongList.includes(qid);
  let removedFromWrong = false;
  let clearedNow = false;

  state.attempts[qid] = {
    count,
    lastCorrect: correct,
    lastScore: evaluation.score ?? 0,
    history: [...(prev.history || []), { correct, score: evaluation.score ?? 0, at: Date.now() }].slice(-20),
  };

  if (!ls.studiedIds.includes(qid)) ls.studiedIds.push(qid);

  // 只有在错题库里做对才移出错题库。大检测/终极检测属于"检测轮"：
  // 做错即时更正一遍但仍留错题库，等整轮做完再统一进错题库清，所以这里不算。
  const inWrongMode = ['wrong', 'grandWrong', 'finalWrong', 'chapterReview'].includes(mode);

  if (!correct) {
    // 做错只进错题库一本账；本章错题由题目所属章节推导，无需第二本账
    if (!wrongList.includes(qid)) wrongList.push(qid);
  } else if (inWrongMode && wasWrong) {
    // study 模式做对不移出：即时改对只算纠正，要到章末错题库重做做对才算真记住
    const at = wrongList.indexOf(qid);
    if (at >= 0) wrongList.splice(at, 1);
    removedFromWrong = true;
    clearedNow = wrongList.length === 0;
  }

  // 解析弹出规则：
  // - 做错：一律弹（任何模式）
  // - 做对：普通模式仅第一次弹；检测轮（大检测/终极检测）是原题重做，做对不弹，只有错题弹
  const inExam = mode === 'grand' || mode === 'final' || mode === 'finalWrong';
  const showExplanation = !correct || (isFirst && !inExam);
  // 做错后点解析卡片一律原地重做（第一次、之后都一样），符合错题生命周期
  const retryInPlace = !correct;

  const result = {
    correct,
    score: evaluation.score ?? 0,
    feedback: evaluation.feedback || '',
    points: evaluation.points || [],
    error: evaluation.error || null,
    isFirst,
    showExplanation,
    retryInPlace,
    removedFromWrong,
    clearedNow,
    wrongCount: wrongList.length,
  };
  saveState(state);
  return result;
}

/** 大检测题全部过完：只标记「作答完成」，错题本要单独清空 */
export function markGrandQueueDone(state, course) {
  const ls = ensureLevelArrays(state.levelStates[state.levelId]);
  const all = examQuestionIds(course, state.levelId, state.settings);
  const allDone = all.every((id) => state.attempts[id] && state.attempts[id].count > 0);
  if (allDone && chaptersAllDone(state, course) && isComprehensiveDone(state, course)) {
    ls.grandDone = true;
  }
  saveState(state);
  return { allDone, grandDone: ls.grandDone };
}

/** 大检测错题本清空后才算真正通关本级 */
export function finishGrandWrongClear(state, course) {
  const ls = ensureLevelArrays(state.levelStates[state.levelId]);
  if (ls.wrongIds.length === 0 && ls.grandDone) {
    ls.grandWrongCleared = true;
    ls.comprehensiveDone = true;
  }
  saveState(state);
  checkLevelClear(state, course);
  return { grandWrongCleared: ls.grandWrongCleared, wrongCount: ls.wrongIds.length };
}

/** 兼容旧调用：大检测结束入口 */
export function finishGrandCheck(state, course) {
  const ls = ensureLevelArrays(state.levelStates[state.levelId]);
  const all = levelQuestions(course, state.levelId).map((q) => q.id);
  const allDone = all.every((id) => state.attempts[id] && state.attempts[id].count > 0);
  if (allDone && chaptersAllDone(state, course) && isComprehensiveDone(state, course)) ls.grandDone = true;
  if (ls.wrongIds.length === 0 && ls.grandDone) ls.grandWrongCleared = true;
  saveState(state);
  return { allDone, wrongCleared: ls.wrongIds.length === 0, grandDone: ls.grandDone };
}

export function checkLevelClear(state, course, levelId = state.levelId) {
  const lv = course.levels.find((l) => l.id === levelId);
  const ls = state.levelStates[levelId] ? ensureLevelArrays(state.levelStates[levelId]) : null;
  if (!lv || !ls) return { cleared: false, studied: false, wrongCleared: false, grand: false };
  // 只按「当前开启题型」判定通关；关掉的题型不参与（记录仍保留）。
  const enabledQs = filterByEnabled(lv.questions, state.settings);
  const all = enabledQs.map((q) => q.id);
  const enabledIds = new Set(all);
  const studied = all.length > 0 && all.every((id) => ls.studiedIds.includes(id));
  const wrongCleared = (ls.wrongIds || []).every((id) => !enabledIds.has(id));
  const grand = ls.grandDone && ls.grandWrongCleared;
  const chapters = chaptersAllDone(state, course, levelId);
  const comprehensive = isComprehensiveDone(state, course, levelId);
  const cleared = studied && wrongCleared && grand && chapters && comprehensive;
  if (cleared && !ls.cleared) {
    ls.cleared = true;
    const idx = course.levels.findIndex((l) => l.id === levelId);
    const next = course.levels[idx + 1];
    if (next) state.levelStates[next.id].unlocked = true;
    saveState(state);
  }
  return {
    cleared,
    studied,
    wrongCleared,
    grand,
    chapters,
    comprehensive,
    studiedCount: all.filter((id) => ls.studiedIds.includes(id)).length,
    total: all.length,
    wrongCount: ls.wrongIds.length,
  };
}

/* ---------------- 终极检测：三级所有题目随机混合 ---------------- */

/** 进入终极检测：重新生成题序种子、清空终极错题库与历史作答，从头过一遍三级题目 */
export function markFinalStarted(state, course) {
  if (!state.final || typeof state.final !== 'object') state.final = { started: false, done: false, cleared: false, wrongIds: [] };
  state.final.started = true;
  state.final.done = false;
  state.final.cleared = false;
  state.final.wrongIds = [];
  state.examSeed = newShuffleSeed();
  const ids = new Set(examQuestionIds(course, null, state.settings));
  for (const qid of Object.keys(state.attempts)) {
    if (ids.has(qid)) delete state.attempts[qid];
  }
  state.current = { mode: 'final', qid: null, index: 0, chapterIdx: 0 };
  saveState(state);
}

/** 终极检测全部题目作答完成 */
export function markFinalQueueDone(state, course) {
  const all = examQuestionIds(course, null, state.settings);
  const allDone = all.every((id) => state.attempts[id] && state.attempts[id].count > 0);
  state.final.done = allDone;
  saveState(state);
  return { allDone, done: state.final.done };
}

/** 终极检测错题库清空 → 课程通关 */
export function finishFinalClear(state, course) {
  if (!Array.isArray(state.final.wrongIds)) state.final.wrongIds = [];
  if (state.final.wrongIds.length === 0 && state.final.done) state.final.cleared = true;
  saveState(state);
  return { cleared: state.final.cleared, wrongCount: state.final.wrongIds.length };
}

/** 只清空终极检测进度（保留前面三级的学习进度），可反复刷终极检测 */
export function resetFinalOnly(state) {
  if (!state.final || typeof state.final !== 'object') state.final = {};
  state.final.started = false;
  state.final.done = false;
  state.final.cleared = false;
  state.final.wrongIds = [];
  state.examSeed = newShuffleSeed();
  state.current = { mode: 'study', qid: null, index: 0, chapterIdx: 0 };
  state.wrongExit = null;
  saveState(state);
  return state;
}


/* ---------------- 题型开关：按题型还债 ---------------- */

const TYPE_KEY_LABEL = { single: '单选', multi: '不定项', fill: '填空', short: '简答', essay: '论述', term: '名词解释' };
export function typeKeyLabel(k) { return TYPE_KEY_LABEL[k] || k; }

/**
 * 欠债：只算 settings.debtTypes 里明确标记「新开」的题型（还清一种就销账移除）。
 * 没有 debtTypes（老存档/默认全开）→ 无欠债，正常学习，不误伤。
 */
export function computeDebt(state, course, settings = state.settings) {
  const VALID = TYPE_KEYS;
  const enabled = Array.isArray(settings && settings.debtTypes)
    ? VALID.filter((k) => settings.debtTypes.includes(k)) : [];
  if (!enabled.length) return [];
  const curIdx = course.levels.findIndex((l) => l.id === state.levelId);
  const upto = curIdx < 0 ? course.levels.length - 1 : curIdx;
  const report = [];
  for (let li = 0; li <= upto; li++) {
    const lv = course.levels[li];
    const ls = ensureLevelArrays(state.levelStates[lv.id]);
    if (!ls) continue;
    const studied = new Set(ls.studiedIds || []);
    const wrong = new Set(ls.wrongIds || []);
    for (const typeKey of enabled) {
      const qs = lv.questions.filter((q) => typeKeyOf(q) === typeKey);
      if (!qs.length) continue;
      const missing = qs.filter((q) => !studied.has(q.id)).length;
      const wrongN = qs.filter((q) => wrong.has(q.id)).length;
      if (missing > 0 || wrongN > 0) {
        report.push({ levelId: lv.id, levelName: lv.name, levelIndex: li,
          typeKey, typeName: TYPE_KEY_LABEL[typeKey] || typeKey,
          missing, wrong: wrongN, total: qs.length });
      }
    }
  }
  return report;
}

/** 还债入口：取最低级别、第一个欠债题型，进入只刷该题型的状态。 */
export function startDebt(state, course, settings = state.settings) {
  const debt = computeDebt(state, course, settings);
  if (!debt.length) return null;
  const target = debt[0];
  state.debt = {
    typeKey: target.typeKey, levelId: target.levelId,
    originLevelId: state.levelId,
    originMode: state.current ? state.current.mode : 'study',
  };
  state.levelId = target.levelId;
  state.current = { mode: 'debt', qid: null, index: 0, chapterIdx: 0 };
  saveState(state);
  return target;
}

/** 推进还债：补到 origin 级别为止；还清则销账、回原级别原模式。 */
export function advanceDebt(state, course) {
  if (!state.debt) return { done: true, next: null };
  const { typeKey, originLevelId, originMode } = state.debt;
  const curIdx = course.levels.findIndex((l) => l.id === state.levelId);
  const originIdx = course.levels.findIndex((l) => l.id === originLevelId);
  const limit = originIdx < 0 ? course.levels.length - 1 : originIdx;
  let nextLevel = null;
  for (let li = curIdx + 1; li <= limit; li++) {
    const lv = course.levels[li];
    const ls = ensureLevelArrays(state.levelStates[lv.id]);
    const studied = new Set(ls.studiedIds || []);
    const wrong = new Set(ls.wrongIds || []);
    const qs = lv.questions.filter((q) => typeKeyOf(q) === typeKey);
    if (qs.some((q) => !studied.has(q.id) || wrong.has(q.id))) { nextLevel = lv; break; }
  }
  if (nextLevel) {
    state.levelId = nextLevel.id;
    state.debt.levelId = nextLevel.id;
    state.current = { mode: 'debt', qid: null, index: 0, chapterIdx: 0 };
    saveState(state);
    return { done: false, next: nextLevel };
  }
  if (Array.isArray(state.settings.debtTypes)) {
    state.settings.debtTypes = state.settings.debtTypes.filter((k) => k !== typeKey);
  }
  state.levelId = originLevelId;
  state.current = { mode: originMode, qid: null, index: 0, chapterIdx: 0 };
  delete state.debt;
  saveState(state);
  for (const lv of course.levels) checkLevelClear(state, course, lv.id);
  return { done: true, next: null, clearedType: typeKey };
}

/** 题型开关变化后：重算所有级别通关。 */
export function recomputeAllClears(state, course) {
  for (const lv of course.levels) checkLevelClear(state, course, lv.id);
  return state.levelStates;
}
