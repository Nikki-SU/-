/**
 * 学习系统核心引擎：三级闯关、错题生命周期、解析规则、大检测、AI 判分。
 * 状态经 fsstore 写入本地磁盘（降级时写 localStorage）；每门课程独立存档，互不覆盖。
 * 题号来自内容本身，任何移出/重排都不改变题号。
 */

import { findQuestion } from './parser.js';
import * as store from './fsstore.js';

export const DEFAULT_SETTINGS = {
  apiKey: '',
  apiBase: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
};

/** 判题 AI 专用 prompt：强制指定输出格式，杜绝「得不到分数」 */
export const JUDGE_SYSTEM_PROMPT = `你是「学习系统」的专用阅卷 AI，只负责按给定标准判分。

【铁律 · 必须遵守】
你的回复必须且只能是一行 JSON，不要输出任何解释、Markdown、代码块、前后缀或多余文字。
JSON 字段与类型必须完全一致：
{"total":100,"score":<0到100的整数>,"full":<true或false>,"points":[{"name":"采分点原文","hit":<true或false>}],"feedback":"不超过30字的中文评语"}

【判分规则】
1. score 按采分点逐条命中给分；全部采分点命中才 score=100 且 full=true。
2. 填空题：语义等价、同义表述、中英文术语均算命中；不要死抠字面，但事实错误不算命中。
3. 简答题：只看采分点，采分点全中即满分。
4. 论述题：采分点全中但论述不充分（无展开、无逻辑、无例子）时，score 不得为 100，full=false。
5. 名词解释：要点答全才满分。
6. points 数组必须覆盖题目给出的每一个采分点/评分条目，name 用该条目原文。
7. 用户答案为空、答非所问时 score=0，full=false。
8. 只判分，不改题目、不补充知识点。

现在开始判分。`;

function freshLevelState(unlocked) {
  return {
    unlocked,
    studiedIds: [],
    wrongIds: [],
    chapterReviewIds: [],
    grandDone: false,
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
  const qs = comprehensiveQuestions(course, levelId);
  if (!qs.length) return true; // 没有综合题则此步自动满足
  const ls = state.levelStates[levelId];
  return qs.every((q) => ls.studiedIds.includes(q.id));
}

/** 各章（卡片+章末）是否全部学完——全书综合检测的前置条件 */
export function chaptersAllDone(state, course, levelId = state.levelId) {
  const lv = course.levels.find((l) => l.id === levelId);
  const ls = state.levelStates[levelId];
  if (!lv || !ls) return false;
  const chapterSections = lv.sections.filter((s) =>
    s.type === 'chapter' || (s.cardIds && s.cardIds.length) || lv.cards.some((c) => c.sectionId === s.id)
  );
  if (!chapterSections.length) return false;
  return chapterSections.every((s) => {
    const cards = lv.cards.filter((c) => c.sectionId === s.id);
    const cardsOk = cards.length === 0 ||
      cards.every((c) => (ls.readCardIds || []).includes(c.id)) ||
      !!(ls.cardsRead && ls.cardsRead[s.id]);
    const qs = lv.questions.filter((q) => q.sectionId === s.id && !isComprehensiveQuestion(q));
    return cardsOk && qs.every((q) => ls.studiedIds.includes(q.id));
  });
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
    current: { mode: 'study', qid: null, index: 0 },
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
      mergedLevelStates[id] = {
        ...base.levelStates[id],
        ...(saved.levelStates?.[id] || {}),
      };
    }
    const merged = {
      ...base,
      ...saved,
      settings: { ...base.settings, ...(saved.settings || {}) },
      levelStates: mergedLevelStates,
      attempts: saved.attempts || {},
    };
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

export function getQueue(state, course, mode = state.current.mode) {
  const qs = levelQuestions(course, state.levelId);
  // 章节学习队列不含综合题：综合题属于独立的「全书综合检测」环节
  if (mode === 'study') return qs.filter((q) => !isComprehensiveQuestion(q)).map((q) => q.id);
  // 全书综合检测：先期中、后期末
  if (mode === 'comprehensive') return comprehensiveQuestions(course, state.levelId).map((q) => q.id);
  if (mode === 'grand') return qs.map((q) => q.id);
  const ls = state.levelStates[state.levelId];
  return [...(ls?.wrongIds || [])];
}

export function canAccessLevel(state, course, levelId) {
  const idx = course.levels.findIndex((l) => l.id === levelId);
  if (idx <= 0) return true;
  const prev = course.levels[idx - 1];
  return !!state.levelStates[prev.id]?.cleared;
}

export function switchLevel(state, course, levelId) {
  if (!canAccessLevel(state, course, levelId)) return false;
  state.levelId = levelId;
  state.current = { mode: 'study', qid: null, index: 0 };
  saveState(state);
  return true;
}

export function switchMode(state, mode) {
  state.current = { mode, qid: null, index: 0 };
  saveState(state);
}

/** 学习模式下前进：章节末尾若有本章错题，先重做一遍 */
export function nextStudyId(state, course) {
  const ls = state.levelStates[state.levelId];
  const queue = getQueue(state, course, state.current.mode === 'comprehensive' ? 'comprehensive' : 'study');
  const curIdx = queue.indexOf(state.current.qid);
  const next = curIdx >= 0 ? queue[curIdx + 1] : queue[0];
  const curQ = findQuestion(course, state.current.qid);
  const nextQ = findQuestion(course, next);
  if (
    state.current.mode === 'study' &&
    curQ && nextQ &&
    curQ.sectionId !== nextQ.sectionId &&
    ls.chapterReviewIds.length
  ) {
    return ls.chapterReviewIds.shift();
  }
  return next || null;
}

export function markGrandStarted(state) {
  const ls = state.levelStates[state.levelId];
  ls.grandDone = false;
  ls.grandWrongCleared = false;
  state.current = { mode: 'grand', qid: null, index: 0 };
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
  const userMessage = `题型：${typeName}
题目：${question.content.replace(/<img[^>]*>/g, '[图片]')}
${criteriaLabel}：
${question.criteria || '（未提供）'}
用户答案：
${answer || ''}`;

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
 * - 错题库里的题做对才移出（仅在 wrong / grand 模式），题号始终不变。
 * - 普通模式做对不移出错题库，留待集中清空；章节末再重做一遍。
 */
export function commitAnswer(state, course, qid, answer, evaluation) {
  const q = findQuestion(course, qid);
  const ls = state.levelStates[q.levelId];
  const prev = state.attempts[qid] || { count: 0, history: [] };
  const count = prev.count + 1;
  const isFirst = count === 1;
  const correct = evaluation.correct === true;

  const wasWrong = ls.wrongIds.includes(qid);
  let removedFromWrong = false;
  let clearedNow = false;

  state.attempts[qid] = {
    count,
    lastCorrect: correct,
    lastScore: evaluation.score ?? 0,
    history: [...(prev.history || []), { correct, score: evaluation.score ?? 0, at: Date.now() }].slice(-20),
  };

  if (!ls.studiedIds.includes(qid)) ls.studiedIds.push(qid);

  const inWrongMode = state.current.mode === 'wrong' || state.current.mode === 'grand';

  if (!correct) {
    if (!ls.wrongIds.includes(qid)) ls.wrongIds.push(qid);
    if (state.current.mode === 'study' && !ls.chapterReviewIds.includes(qid)) {
      ls.chapterReviewIds.push(qid);
    }
  } else {
    if (inWrongMode && wasWrong) {
      ls.wrongIds = ls.wrongIds.filter((x) => x !== qid);
      removedFromWrong = true;
      clearedNow = ls.wrongIds.length === 0;
    }
    if (state.current.mode === 'study') {
      ls.chapterReviewIds = ls.chapterReviewIds.filter((x) => x !== qid);
    }
  }

  const showExplanation = isFirst || !correct;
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
    wrongCount: ls.wrongIds.length,
  };
  saveState(state);
  return result;
}

/** 大检测队列走完时调用：判定大检测是否完成、错题是否清空 */
export function finishGrandCheck(state, course) {
  const ls = state.levelStates[state.levelId];
  const all = levelQuestions(course, state.levelId).map((q) => q.id);
  const allDone = all.every((id) => state.attempts[id] && state.attempts[id].count > 0);
  const wrongCleared = ls.wrongIds.length === 0;
  const chapters = chaptersAllDone(state, course);
  const comprehensive = isComprehensiveDone(state, course);
  if (allDone && wrongCleared && chapters && comprehensive) {
    ls.grandDone = true;
    ls.grandWrongCleared = true;
    ls.comprehensiveDone = true;
  }
  saveState(state);
  return { allDone, wrongCleared, chapters, comprehensive, grandDone: ls.grandDone };
}

export function checkLevelClear(state, course, levelId = state.levelId) {
  const lv = course.levels.find((l) => l.id === levelId);
  const ls = state.levelStates[levelId];
  if (!lv || !ls) return { cleared: false, studied: false, wrongCleared: false, grand: false };
  const all = lv.questions.map((q) => q.id);
  const studied = all.length > 0 && all.every((id) => ls.studiedIds.includes(id));
  const wrongCleared = ls.wrongIds.length === 0;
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
