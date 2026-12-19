/**
 * 回归测试：大检测 + 终极检测（用户确认的设计）
 *
 * 大检测 = 超级章末检测，和章末是同一套机制：
 *  - 进之前错题已清完；不带卡片，只做例题+习题；
 *  - 打乱本级所有题目（防记住顺序=记住答案）；与首次对错无关，全部重做；
 *  - 做错即时更正一遍但仍留错题库；整轮做完再统一进错题库清错；清完进下一级。
 * 终极检测 = 三级都过之后，三级所有题目随机混合；做完统一清错题库 → 课程通关。
 * 通关后：保留数据 / 清空进度重做 / 只清终极检测进度（可反复刷）。
 *
 * 运行： node tests/exam.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseCourse } from '../src-web/parser.js';
import * as engine from '../src-web/engine.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e)); fail++; }
}

const MD_PATH = 'C:/Users/Rosa/Desktop/人口理论与思想读书报告/交付产物/人口理论与思想题库.md';
const course = parseCourse(fs.readFileSync(MD_PATH, 'utf8'));
const evalCorrect = { correct: true, score: 100, full: true, points: [], feedback: 'ok', error: null };
const evalWrong = { correct: false, score: 0, full: false, points: [], feedback: 'no', error: null };

check('检测题池 = 例题 + 习题，不含卡片', () => {
  for (const lv of course.levels) {
    const ids = engine.examQuestionIds(course, lv.id);
    const exCount = lv.cards.filter((c) => engine.hasCardExample(c)).length;
    assert.equal(ids.length, lv.questions.length + exCount, lv.id + ' 题池应含例题+习题');
    assert(ids.some((id) => id.endsWith('-example')), lv.id + ' 题池应含例题');
  }
  const all = engine.examQuestionIds(course, null);
  assert.equal(all.length, course.levels.reduce((n, lv) => n + lv.questions.length + lv.cards.filter((c) => engine.hasCardExample(c)).length, 0), '终极池=三级全部');
});

check('大检测打乱：不同种子顺序不同，同种子稳定', () => {
  const a = engine.shuffledExamIds(course, 'primary', 11);
  const b = engine.shuffledExamIds(course, 'primary', 22);
  const a2 = engine.shuffledExamIds(course, 'primary', 11);
  assert.deepEqual(a, a2, '同种子顺序稳定');
  assert.notDeepEqual(a, b, '不同种子顺序不同');
  assert.equal(a.length, engine.examQuestionIds(course, 'primary').length, '打乱不改变题数');
});

check('每次进入检测题目顺序都不同（大检测与终极检测各自换种子）', () => {
  // 大检测：每进入一次 markGrandStarted 生成新种子 → 队列顺序不同
  const s1 = engine.createInitialState(course, '换种子1');
  engine.markGrandStarted(s1, course);
  const q1 = engine.getQueue(s1, course, 'grand');
  const s2 = engine.createInitialState(course, '换种子2');
  engine.markGrandStarted(s2, course);
  const q2 = engine.getQueue(s2, course, 'grand');
  assert.notDeepEqual(q1, q2, '两次进入大检测题目顺序应不同');
  // 终极检测：resetFinalOnly / markFinalStarted 每次换种子
  const f1 = engine.createInitialState(course, '换种子f1');
  engine.markFinalStarted(f1, course);
  const fq1 = engine.getQueue(f1, course, 'final');
  engine.resetFinalOnly(f1);
  engine.markFinalStarted(f1, course);
  const fq2 = engine.getQueue(f1, course, 'final');
  assert.notDeepEqual(fq1, fq2, '反复刷终极检测题目顺序应每次不同');
});

check('大检测：做错即时更正仍留错题库；整轮做完才标记完成', () => {
  const s = engine.createInitialState(course, '大检测回归');
  engine.markGrandStarted(s, course);
  const ids = engine.examQuestionIds(course, 'primary');
  const qid = ids[0];
  s.current.mode = 'grand';
  // 做错 → 即时更正（原地做对）
  engine.commitAnswer(s, course, qid, 'text:错', evalWrong);
  engine.commitAnswer(s, course, qid, 'text:对', evalCorrect);
  assert(s.levelStates.primary.wrongIds.includes(qid), '即时更正后题仍在错题库');
  // 其余题全做对（即时更正的这题留在错题库，不因做对移出）
  for (const id of ids.slice(1)) engine.commitAnswer(s, course, id, 'text:对', evalCorrect);
  const r = engine.markGrandQueueDone(s, course);
  assert.equal(r.allDone, true, '整轮做完应标记大检测完成');
  assert(s.levelStates.primary.wrongIds.includes(qid), '大检测做错的题仍留在错题库，等统一清');
});

check('大检测错题库清空 → 本级通关 → 解锁下一级', () => {
  const s = engine.createInitialState(course, '大检测解锁');
  // 造成本级已完成的前提
  const lv = course.levels[0];
  for (const ch of engine.chapterSections(course, lv.id)) engine.markChapterDone(s, course, engine.chapterSections(course, lv.id).indexOf(ch));
  engine.markComprehensiveDone(s);
  engine.markGrandStarted(s, course);
  s.current.mode = 'grand';
  for (const id of engine.examQuestionIds(course, lv.id)) engine.commitAnswer(s, course, id, 'text:对', evalCorrect);
  engine.markGrandQueueDone(s, course);
  // 错题库为空 → 收尾
  engine.finishGrandWrongClear(s, course);
  const chk = engine.checkLevelClear(s, course, lv.id);
  assert.equal(chk.cleared, true, '错题库清空后本级应通关');
  assert.equal(engine.canAccessLevel(s, course, course.levels[1].id), true, '应解锁下一级');
});

check('终极检测：三级题目混合、独立错题库、打乱', () => {
  const s = engine.createInitialState(course, '终极检测');
  // 先把三级都标通关
  for (const lv of course.levels) s.levelStates[lv.id].cleared = true;
  engine.markFinalStarted(s, course);
  assert.equal(s.final.started, true);
  assert.equal(s.current.mode, 'final');
  const qids = engine.getQueue(s, course, 'final');
  assert.equal(qids.length, engine.examQuestionIds(course, null).length, '终极队列=三级全部题目');
  // 做错进入终极独立错题库
  const qid = qids[0];
  s.current.mode = 'final';
  engine.commitAnswer(s, course, qid, 'text:错', evalWrong);
  assert(s.final.wrongIds.includes(qid), '终极做错应进终极独立错题库');
  assert(!s.levelStates.primary.wrongIds.includes(qid), '不应污染本级错题库');
});

check('终极检测：整轮做完 + 终极错题库清空 → 课程通关', () => {
  const s = engine.createInitialState(course, '终极通关');
  for (const lv of course.levels) s.levelStates[lv.id].cleared = true;
  engine.markFinalStarted(s, course);
  const ids = engine.examQuestionIds(course, null);
  s.current.mode = 'final';
  for (const id of ids) engine.commitAnswer(s, course, id, 'text:对', evalCorrect);
  const r = engine.markFinalQueueDone(s, course);
  assert.equal(r.done, true, '终极检测整轮做完');
  const c = engine.finishFinalClear(s, course);
  assert.equal(c.cleared, true, '终极错题库清空 → 课程通关');
});

check('入口禁用态：大检测/终极检测在做不了时判定为不可进入', () => {
  const s = engine.createInitialState(course, '入口禁用');
  // 初始：大检测不可进（章节没做完），终极检测不可进（三级没通关）
  assert.equal(engine.canEnterGrand(s, course, 'primary'), false, '初始大检测不可进');
  assert.equal(engine.canEnterFinal(s, course), false, '初始终极检测不可进');
  // 把本级章节+综合做完、错题库清空 → 大检测可进
  const lv = course.levels[0];
  engine.chapterSections(course, lv.id).forEach((_, i) => engine.markChapterDone(s, course, i));
  engine.markComprehensiveDone(s);
  assert.equal(engine.canEnterGrand(s, course, lv.id), true, '做完章节+综合后大检测可进');
  // 制造一道错题 → 大检测又不可进
  const q = lv.questions[0];
  s.current.mode = 'study';
  engine.commitAnswer(s, course, q.id, 'text:错', evalWrong);
  assert.equal(engine.canEnterGrand(s, course, lv.id), false, '错题库未清时大检测不可进');
  // 三级全通关 → 终极检测可进
  for (const l of course.levels) s.levelStates[l.id].cleared = true;
  assert.equal(engine.canEnterFinal(s, course), true, '三级通关后终极检测可进');
});

check('通关后：只清终极检测进度，保留三级学习进度，可反复刷', () => {
  const s = engine.createInitialState(course, '只清终极');
  for (const lv of course.levels) s.levelStates[lv.id].cleared = true;
  s.final = { started: true, done: true, cleared: true, wrongIds: ['x'] };
  const studiedBefore = JSON.stringify(s.levelStates.primary.studiedIds);
  engine.resetFinalOnly(s);
  assert.equal(s.final.cleared, false, '终极检测进度应清空');
  assert.equal(s.final.started, false);
  assert.deepEqual(s.final.wrongIds, []);
  assert.equal(JSON.stringify(s.levelStates.primary.studiedIds), studiedBefore, '三级学习进度应保留');
  assert.equal(s.levelStates.primary.cleared, true, '三级通关标记应保留');
});

check('通关后：全量重置回到初始状态', () => {
  const s = engine.createInitialState(course, '全量重置');
  for (const lv of course.levels) s.levelStates[lv.id].cleared = true;
  s.final = { started: true, done: true, cleared: true, wrongIds: ['x'] };
  const fresh = engine.resetProgress(course, '全量重置');
  assert.equal(fresh.final.cleared, false, '通关标记应清空');
  assert.equal(fresh.levelStates.primary.cleared, false, '三级通关标记应清空');
});

console.log(`\n========== 汇总: ${pass} PASS / ${fail} FAIL ==========`);
process.exit(fail ? 1 : 0);
