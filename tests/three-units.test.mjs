/**
 * 三单元 × 每单元三卡片 的可用性端到端测试（纯 engine 层，无 DOM）。
 *
 * 目的：用真实 parser 解析一份"每级 3 张卡片"的合法题库，然后驱动 engine 状态机
 *       走完「学卡片 → 例题 → 习题 → 章末 → 本章回顾 → 综合 → 全书错题 → 大检测 →
 *       大检测错题 → 通关」全链路，验证：
 *   1) 三级都能顺序解锁、最终全部通关；
 *   2) 答错进错题库、订正后能被清掉；
 *   3) 状态在 loadState 往返后不丢字段（刷新持久化）。
 *
 * 运行：node tests/three-units.test.mjs
 */
import assert from 'node:assert/strict';
import { parseCourse, findQuestion } from '../src-web/parser.js';
import * as engine from '../src-web/engine.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e)); fail++; }
}

/* ---------------- 假数据：3 单元 × 每单元 3 张卡片 ---------------- */
function makeUnit(levelName, topic) {
  let unit = '';
  for (let i = 1; i <= 3; i++) {
    // 每张卡片后紧跟属于它的题（契约 §1 规则 4：题归属最近的卡片）
    unit += `### 学习卡片${i}：${topic}概念${i}\n这是${topic}的第 ${i} 个知识点：${topic}_${i}。\n**讲解例题：${topic}概念${i}下列属于哪项？**\nA. 错误项甲\nB. 正确项${i}\nC. 错误项乙\nD. 错误项丙\n题型：单选\n答案：B\n解析：B 是${topic}概念${i}的正确描述。\n---\n\n`;
    unit += `## 第${i}题\n关于${topic}概念${i}，正确的是？\nA. 错误项甲\nB. 正确项${i}\nC. 错误项乙\nD. 错误项丙\n答案：B\n解析：正确项${i}符合${topic}概念${i}。\n---\n\n`;
  }
  return `# ${levelName}\n\n本级别题型：单选\n\n## 第1章 ${topic}基础\n\n${unit}## 章末练习\n\n## 第4题\n${topic}本章综合正确的是？\nA. 错误项甲\nB. ${topic}正确\nC. 错误项乙\nD. 错误项丙\n答案：B\n解析：本章综合考点。\n---\n\n## 期末综合\n\n## 第5题\n${topic}全书综合正确的是？\nA. 错误项甲\nB. ${topic}全书正确\nC. 错误项乙\nD. 错误项丙\n答案：B\n解析：全书综合考点。\n---\n`;
}

const MD = makeUnit('初级', '基础一') + makeUnit('中级', '应用二') + makeUnit('高级', '精通三');
const course = parseCourse(MD);

check('题库结构：3 级 × 每级 3 卡 + 例题 + 习题', () => {
  assert.equal(course.levels.length, 3);
  for (const lv of course.levels) {
    assert.equal(lv.cards.length, 3, lv.id + ' 卡片数');
    const cardsWithExample = lv.cards.filter((c) => engine.hasCardExample(c));
    assert.equal(cardsWithExample.length, 3, lv.id + ' 例题数');
    assert.equal(lv.questions.length, 5, lv.id + ' 题目数(3习题+1章末+1综合)');
  }
});

/* ---------------- 判分桩：选择题按答案字母判定 ---------------- */
const evalCorrect = { correct: true, score: 100, full: true, points: [], feedback: 'ok', error: null };
const evalWrong = { correct: false, score: 0, full: false, points: [], feedback: 'no', error: null };

/** 模拟 app.js 里"学完一张卡：读卡 + 做例题 + 做卡的习题" */
function learnCard(state, card, correctEval) {
  engine.markCardRead(state, card.id);
  if (engine.hasCardExample(card)) engine.commitExampleAnswer(state, card.id, 'text:正确项', correctEval);
  for (const q of card.questionIds.map((id) => findQuestion(course, id)).filter(Boolean)) {
    state.current.qid = q.id;
    engine.commitAnswer(state, course, q.id, 'text:正确项' + q.number, correctEval);
  }
}

/** 模拟完整通关一级（全对） */
function clearLevelFully(state, levelId, correctEval = evalCorrect) {
  state.levelId = levelId;
  const lv = course.levels.find((l) => l.id === levelId);
  const chapters = engine.chapterSections(course, levelId);
  for (let ci = 0; ci < chapters.length; ci++) {
    state.current.chapterIdx = ci;
    const cards = engine.sectionCards(course, levelId, chapters[ci].id);
    cards.forEach((c) => learnCard(state, c, correctEval));
    // 章末题
    for (const q of engine.chapterQuestions(course, levelId, ci)) {
      if (state.attempts[q.id]) continue;
      state.current.qid = q.id;
      engine.commitAnswer(state, course, q.id, 'text:' + q.answer, correctEval);
    }
    if (!engine.isChapterDone(state, course, levelId, ci)) engine.markChapterDone(state, course, ci);
  }
  // 综合题
  state.current.mode = 'comprehensive';
  for (const q of engine.consolidationQuestions(course, levelId)) {
    state.current.qid = q.id;
    engine.commitAnswer(state, course, q.id, 'text:' + q.answer, correctEval);
  }
  engine.markComprehensiveDone(state);
  // 大检测：所有题重做
  engine.markGrandStarted(state);
  for (const q of lv.questions) {
    state.current.qid = q.id;
    engine.commitAnswer(state, course, q.id, 'text:' + q.answer, correctEval);
  }
  engine.markGrandQueueDone(state, course);
  engine.finishGrandWrongClear(state, course);
  return engine.checkLevelClear(state, course, levelId);
}

/* ---------------- 测试 1：全对，三级依次通关 ---------------- */
let state = engine.createInitialState(course, '三单元测试');

check('顺序解锁：初始只解锁第一级', () => {
  assert.equal(engine.canAccessLevel(state, course, 'primary'), true);
  assert.equal(engine.canAccessLevel(state, course, 'intermediate'), false);
  assert.equal(engine.canAccessLevel(state, course, 'advanced'), false);
});

check('第一级可完整通关', () => {
  const r = clearLevelFully(state, 'primary');
  assert.equal(r.cleared, true, JSON.stringify(r));
});

check('第一级通关后解锁第二级', () => {
  assert.equal(engine.canAccessLevel(state, course, 'intermediate'), true);
});

check('第二级可完整通关', () => {
  const r = clearLevelFully(state, 'intermediate');
  assert.equal(r.cleared, true, JSON.stringify(r));
});

check('第二级通关后解锁第三级', () => {
  assert.equal(engine.canAccessLevel(state, course, 'advanced'), true);
});

check('第三级可完整通关', () => {
  const r = clearLevelFully(state, 'advanced');
  assert.equal(r.cleared, true, JSON.stringify(r));
});

/* ---------------- 测试 2：答错进错题本，订正后清掉 ---------------- */
let state2 = engine.createInitialState(course, '错题测试');

check('study 答错进错题库 + 本章回顾队列', () => {
  const lv = course.levels[0];
  const card = lv.cards[0];
  engine.markCardRead(state2, card.id);
  const q = findQuestion(course, card.questionIds[0]);
  state2.current.mode = 'study';
  state2.current.qid = q.id;
  engine.commitAnswer(state2, course, q.id, 'text:错误项甲', evalWrong);
  const ls = state2.levelStates.primary;
  assert(ls.wrongIds.includes(q.id), '应进全书错题库');
  assert(ls.chapterReviewIds.includes(q.id), '应进本章回顾');
});

check('chapterReview 做对后从两个错题队列移除', () => {
  const q = findQuestion(course, course.levels[0].cards[0].questionIds[0]);
  state2.current.mode = 'chapterReview';
  state2.current.qid = q.id;
  const r = engine.commitAnswer(state2, course, q.id, 'text:正确项1', evalCorrect);
  const ls = state2.levelStates.primary;
  assert(!ls.chapterReviewIds.includes(q.id), '应从本章回顾移除');
  assert.equal(r.removedFromWrong, true, '应从全书错题库移除');
  assert.deepEqual(ls.wrongIds, [], '全书错题库应清空');
});

/* ---------------- 测试 3：存档往返不丢字段（刷新持久化） ---------------- */
check('loadState 往返：进度字段完整保留', () => {
  const saved = JSON.parse(JSON.stringify(state));
  const restored = engine.loadState(course, '三单元测试', saved);
  assert.equal(restored.levelStates.primary.cleared, true);
  assert.equal(restored.levelStates.advanced.cleared, true);
  assert.equal(restored.attempts[course.levels[0].questions[0].id].count > 0, true);
});

check('loadState 旧存档兼容：缺新字段不崩', () => {
  // 模拟旧存档：levelStates 里缺 chapterDone/exampleDone/readCardIds
  const legacy = {
    version: 1, courseKey: '旧存档', levelId: 'primary',
    levelStates: {
      primary: { studiedIds: [course.levels[0].questions[0].id], wrongIds: [], attempts: {} },
    },
    attempts: {}, current: { mode: 'study', qid: null, index: 0, chapterIdx: 0 },
  };
  const restored = engine.loadState(course, '旧存档', legacy);
  assert(Array.isArray(restored.levelStates.primary.chapterDone), '应补 chapterDone');
  assert(Array.isArray(restored.levelStates.primary.exampleDone), '应补 exampleDone');
  assert(Array.isArray(restored.levelStates.primary.readCardIds), '应补 readCardIds');
  for (const lid of ['intermediate', 'advanced']) {
    assert(restored.levelStates[lid], '缺失的级别状态应补齐：' + lid);
  }
});

/* ---------------- 测试 4：残缺 levelState 直接调用不崩（nil 保护反向用例） ---------------- */
check('残缺 levelState：commitAnswer 自动补齐数组字段', () => {
  const broken = engine.createInitialState(course, '残缺测试');
  const q = course.levels[0].questions[0];
  // 人为破坏：把所有数组字段设为 undefined（模拟异常存档/手工 state）
  for (const f of ['studiedIds', 'wrongIds', 'chapterReviewIds', 'chapterDone', 'exampleDone', 'readCardIds']) {
    broken.levelStates.primary[f] = undefined;
  }
  broken.current.mode = 'study';
  broken.current.qid = q.id;
  let result;
  assert.doesNotThrow(() => {
    result = engine.commitAnswer(broken, course, q.id, 'text:正确项', evalCorrect);
  });
  assert.equal(result.correct, true);
  assert(broken.levelStates.primary.studiedIds.includes(q.id), '应自动补齐并写入 studiedIds');
});

check('残缺 levelState：checkLevelClear / isComprehensiveDone 不崩', () => {
  const broken = engine.createInitialState(course, '残缺测试2');
  for (const f of ['studiedIds', 'wrongIds', 'chapterReviewIds']) {
    broken.levelStates.primary[f] = undefined;
  }
  assert.doesNotThrow(() => engine.checkLevelClear(broken, course, 'primary'));
  assert.doesNotThrow(() => engine.isComprehensiveDone(broken, course, 'primary'));
});

console.log(`\n========== 汇总: ${pass} PASS / ${fail} FAIL ==========`);
process.exit(fail ? 1 : 0);
