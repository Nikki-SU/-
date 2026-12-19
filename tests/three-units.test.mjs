/**
 * 真实内置示例课程 的可用性端到端测试（纯 engine 层，无 DOM）。
 *
 * 课程规格（scripts/gen_demo.js 生成）：
 *   每个级别覆盖同一批章节（蛋白质、酶），只是难度层次不同；
 *   每章 3 个知识点（卡片）× 每点 1 单选 + 1 填空 + 1 例题，
 *   每章 3 道章末题，全书 3 道期末题；每级 21 道正式题。
 *
 * 验证：
 *   1) 真实内置课程能被严格 parser 解析、结构符合规格；
 *   2) 三级都能顺序解锁、走完「卡片→例题→习题→章末→综合→大检测(重做原题)→通关」；
 *   3) 答错进错题库、订正后能被清掉；
 *   4) 状态在 loadState 往返后不丢字段（刷新持久化）。
 *
 * 运行：node tests/three-units.test.mjs
 */
import assert from 'node:assert/strict';
import { parseCourse, findQuestion } from '../src-web/parser.js';
import { DEMO_MARKDOWN } from '../src-web/demo-content.js';
import * as engine from '../src-web/engine.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e)); fail++; }
}

// 主流程用真实内置课程（不是临时假数据），测试才覆盖真正交付的题库
const course = parseCourse(DEMO_MARKDOWN);

check('真实内置课程结构：3 级 × 每级 2 章 × 3 卡 × (1单选+1填空) + 3章末 + 3期末', () => {
  assert.equal(course.levels.length, 3);
  for (const lv of course.levels) {
    const chapters = engine.chapterSections(course, lv.id);
    assert.equal(chapters.length, 2, lv.id + ' 章节数');
    assert.equal(lv.cards.length, 6, lv.id + ' 卡片数(2章×3)');
    const withExample = lv.cards.filter((c) => engine.hasCardExample(c));
    assert.equal(withExample.length, 6, lv.id + ' 例题数');
    assert.equal(lv.questions.length, 21, lv.id + ' 题目数(12卡题+6章末+3期末)');
    assert.equal(lv.questions.filter((q) => q.sectionType === 'chapterEnd').length, 6, lv.id + ' 章末题(2章×3)');
    assert.equal(lv.questions.filter((q) => q.sectionType === 'final').length, 3, lv.id + ' 期末题');
    // 三级覆盖同一批章节（章名一致，只是难度层次不同）
    assert.deepEqual(chapters.map((c) => c.title), ['第1章 蛋白质', '第2章 酶'], lv.id + ' 章节名');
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
  // 大检测：本级所有例题+习题重做（不带卡片，与首次对错无关）
  const examIds = engine.examQuestionIds(course, lv.id);
  // 进入大检测前：本级所有检测题（含例题）都应已作答（例题在第一遍学习时已做）
  const beforeGrandDone = examIds.filter((id) => state.attempts[id]).length;
  assert.equal(beforeGrandDone, examIds.length, lv.id + ' 大检测前应已做完所有检测题(含例题)');
  engine.markGrandStarted(state, course);
  // 大检测开始后：旧作答记录必须清空，所有检测题重新变成未做
  const afterGrandClear = examIds.filter((id) => state.attempts[id]).length;
  assert.equal(afterGrandClear, 0, lv.id + ' 大检测开始应清空旧作答进度');
  assert.equal(state.levelStates[lv.id].grandStarted, true, lv.id + ' 大检测开始应置 grandStarted');
  // 刷新续做：再次 markGrandStarted 不应在有进度时被调用（grandStarted 已置位即为续做依据）
  state.current.mode = 'grand';
  for (const id of examIds) {
    state.current.qid = id;
    engine.commitAnswer(state, course, id, 'text:正确项', correctEval);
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
  assert(ls.wrongIds.includes(q.id), '应进错题库');
  state2.current.mode = 'chapterReview';
  assert(engine.getQueue(state2, course, 'chapterReview').includes(q.id), '本章错题应能从错题库按内容推导');
});

check('chapterReview 做对后从错题库移除', () => {
  const q = findQuestion(course, course.levels[0].cards[0].questionIds[0]);
  state2.current.mode = 'chapterReview';
  state2.current.qid = q.id;
  const r = engine.commitAnswer(state2, course, q.id, 'text:正确项1', evalCorrect);
  const ls = state2.levelStates.primary;
  assert(!ls.wrongIds.includes(q.id), '应从错题库移除');
  assert.equal(r.removedFromWrong, true, 'removedFromWrong 应为 true');
  assert.deepEqual(ls.wrongIds, [], '错题库应清空');
});

/* ---------------- 测试 3：存档往返不丢字段（刷新持久化） ---------------- */
check('loadState 往返：进度字段完整保留', () => {
  const saved = JSON.parse(JSON.stringify(state));
  const restored = engine.loadState(course, '三单元测试', saved);
  assert.equal(restored.levelStates.primary.cleared, true);
  assert.equal(restored.levelStates.advanced.cleared, true);
  assert.equal(restored.attempts[course.levels[0].questions[0].id].count > 0, true);
  assert.equal(restored.levelStates.primary.grandStarted, true, '刷新后 grandStarted 应保留');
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

/* ---------------- 测试 5：大检测重做闭环 + 大检测错题 ---------------- */
check('大检测：清空旧进度后重做，答错的题进大检测错题本', () => {
  const s = engine.createInitialState(course, '大检测测试');
  const lv = course.levels[0];
  const qid = lv.questions[0].id;
  // 模拟：正常学习阶段已把此题做对
  s.current.mode = 'study';
  engine.commitAnswer(s, course, qid, 'text:X', evalCorrect);
  assert.equal(s.attempts[qid].lastCorrect, true, '学习阶段做对');
  // 进大检测：清空旧进度
  engine.markGrandStarted(s, course);
  assert(!s.attempts[qid], '大检测应清空旧作答');
  assert.equal(s.levelStates.primary.grandStarted, true);
  // 大检测重做，故意做错
  s.current.mode = 'grand';
  const r = engine.commitAnswer(s, course, qid, 'text:X', evalWrong);
  assert.equal(r.correct, false);
  assert(s.levelStates.primary.wrongIds.includes(qid), '大检测做错应进错题库');
  assert.equal(s.attempts[qid].count, 1, '重做后计次从 1 重新开始');
  // 再做对：从错题库移除
  s.current.mode = 'grandWrong';
  engine.commitAnswer(s, course, qid, 'text:X', evalCorrect);
  assert(!s.levelStates.primary.wrongIds.includes(qid), '订正后移出错题库');
});

check('大检测刷新续做：grandStarted 为真时不重复清空', () => {
  const s = engine.createInitialState(course, '大检测续做测试');
  const lv = course.levels[0];
  const qid = lv.questions[0].id;
  engine.markGrandStarted(s, course);
  s.current.mode = 'grand';
  engine.commitAnswer(s, course, qid, 'text:X', evalCorrect);
  const saved = JSON.parse(JSON.stringify(s));
  const restored = engine.loadState(course, '大检测续做测试', saved);
  // 刷新后 grandStarted 保留，作答进度也保留 → app 层据此不再调 markGrandStarted
  assert.equal(restored.levelStates.primary.grandStarted, true);
  assert.equal(restored.attempts[qid].count, 1, '刷新后大检测作答进度应保留');
});

console.log(`\n========== 汇总: ${pass} PASS / ${fail} FAIL ==========`);
process.exit(fail ? 1 : 0);
