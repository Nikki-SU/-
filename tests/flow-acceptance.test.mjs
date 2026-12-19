/**
 * 学习流程验收测试：针对用户提出的 5 项要求，用样板题库（真实内置课程）逐条验证。
 *
 * 1) 章节顺序：第一章没做完，不能进第二章（isChapterUnlocked）
 * 2) 大检测权限：前面内容没做完，不能进大检测（enterGrand 守卫）
 * 3) 错题库机制：错第一次即收录；即使原位改对也仍留在错题库；在错题库做对才移出
 * 4) 阶段跳转与回看：初级做完→中级→高级；可回看已完成章/级，不能跳到未解锁的后面阶段
 * 5) 解析弹出：做错每次弹；做对仅第一次弹；大检测只有错题弹、做对不弹
 *
 * 运行： node tests/flow-acceptance.test.mjs
 */
import assert from 'node:assert/strict';
import { parseCourse, findQuestion } from '../src-web/parser.js';
import { DEMO_MARKDOWN } from '../src-web/demo-content.js';
import * as engine from '../src-web/engine.js';

let pass = 0, fail = 0;
const results = [];
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; results.push([name, true, '']); }
  catch (e) {
    console.log('FAIL  ' + name + '\n      ' + String(e.message || e).split('\n')[0]);
    fail++; results.push([name, false, String(e.message || e).split('\n')[0]]);
  }
}

const course = parseCourse(DEMO_MARKDOWN);
const evalCorrect = { correct: true, score: 100, full: true, points: [], feedback: 'ok', error: null };
const evalWrong = { correct: false, score: 0, full: false, points: [], feedback: 'no', error: null };

function fresh(key) { return engine.createInitialState(course, key); }
function firstQ(levelId = 'primary') { return course.levels.find((l) => l.id === levelId).questions[0]; }

/* ============ 1. 章节顺序 ============ */
check('1a 初始：第2章锁定、第1章解锁', () => {
  const s = fresh('章节');
  assert.equal(engine.isChapterUnlocked(s, course, 'primary', 0), true, '第1章应解锁');
  assert.equal(engine.isChapterUnlocked(s, course, 'primary', 1), false, '第1章没做完，第2章应锁定');
});

check('1b 第1章未做完时即便把 chapterIdx 指到 1，currentChapterIndex 仍应回到第1章', () => {
  const s = fresh('章节2');
  s.current.chapterIdx = 1; // 试图跳到第2章
  const idx = engine.currentChapterIndex(s, course, 'primary');
  assert.equal(idx, 0, '未解锁时 currentChapterIndex 不应停在第2章');
});

check('1c 第1章标记完成后第2章解锁', () => {
  const s = fresh('章节3');
  engine.markChapterDone(s, course, 0);
  assert.equal(engine.isChapterUnlocked(s, course, 'primary', 1), true, '第1章 done 后第2章应解锁');
});

/* ============ 2. 大检测权限 ============ */
// 复刻 app.js enterGrand 的守卫（app:1242）
function canEnterGrand(s) {
  const chk = engine.checkLevelClear(s, course);
  return engine.chaptersAllDone(s, course) && engine.isComprehensiveDone(s, course) && chk.wrongCleared;
}
check('2a 初始：前面没做完，不能进大检测', () => {
  const s = fresh('大检测权限');
  assert.equal(canEnterGrand(s), false, '全新状态不应能进大检测');
});
check('2b 只做完章节但综合没做完，不能进大检测', () => {
  const s = fresh('大检测权限2');
  const chs = engine.chapterSections(course, 'primary');
  chs.forEach((_, i) => engine.markChapterDone(s, course, i));
  assert.equal(engine.chaptersAllDone(s, course), true);
  assert.equal(engine.isComprehensiveDone(s, course), false, '综合题未做完');
  assert.equal(canEnterGrand(s), false, '综合没做完不应能进大检测');
});
check('2c 章节+综合都做完但错题库没清，不能进大检测', () => {
  const s = fresh('大检测权限3');
  const chs = engine.chapterSections(course, 'primary');
  chs.forEach((_, i) => engine.markChapterDone(s, course, i));
  engine.markComprehensiveDone(s);
  s.levelStates.primary.wrongIds.push(firstQ().id); // 制造一道错题
  assert.equal(canEnterGrand(s), false, '错题库没清不应能进大检测');
});

/* ============ 3. 错题库机制 ============ */
check('3a study 答错第一次即进错题库；本章错题按所属章节从错题库推导', () => {
  const s = fresh('错题1');
  const q = firstQ();
  s.current.mode = 'study'; s.current.qid = q.id;
  engine.commitAnswer(s, course, q.id, 'text:X', evalWrong);
  const ls = s.levelStates.primary;
  assert(ls.wrongIds.includes(q.id), '错第一次应进错题库');
  // 不再单独记 chapterReviewIds；本章错题由题目所属章节从错题库推导
  s.current.mode = 'chapterReview';
  assert(engine.getQueue(s, course, 'chapterReview').includes(q.id), '本章错题应能从错题库按内容推导出来');
});

check('3b 关键：study 做错后，即使在同一位置再做对，仍应留在错题库（移到回顾才清）', () => {
  const s = fresh('错题2');
  const q = firstQ();
  s.current.mode = 'study'; s.current.qid = q.id;
  engine.commitAnswer(s, course, q.id, 'text:错', evalWrong);
  assert(s.levelStates.primary.wrongIds.includes(q.id), '先做错应进错题库');
  // 在原位（study 模式）做对
  s.current.mode = 'study'; s.current.qid = q.id;
  const r = engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect);
  // 用户要求：即便改对了，仍要留在错题库（要到错题库里做对才移出）
  assert(s.levelStates.primary.wrongIds.includes(q.id), '原位改对后仍应留在全书错题库');
  assert.equal(r.removedFromWrong, false, 'study 模式做对不应移出错题库');
});

check('3c 在错题库(wrong 模式)做对 → 移出错题库', () => {
  const s = fresh('错题3');
  const q = firstQ();
  s.current.mode = 'study'; s.current.qid = q.id;
  engine.commitAnswer(s, course, q.id, 'text:错', evalWrong);
  assert(s.levelStates.primary.wrongIds.includes(q.id));
  s.current.mode = 'wrong'; s.current.qid = q.id;
  const r = engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect);
  assert(!s.levelStates.primary.wrongIds.includes(q.id), '错题库做对应移出');
  assert.equal(r.removedFromWrong, true);
});

/* ============ 4. 阶段跳转与回看 ============ */
check('4a 级别顺序：初始只有初级可进', () => {
  const s = fresh('阶段');
  assert.equal(engine.canAccessLevel(s, course, 'primary'), true);
  assert.equal(engine.canAccessLevel(s, course, 'intermediate'), false);
  assert.equal(engine.canAccessLevel(s, course, 'advanced'), false);
});
check('4b 初级通关后解锁中级；中级通关后解锁高级', () => {
  const s = fresh('阶段2');
  s.levelStates.primary.cleared = true;
  assert.equal(engine.canAccessLevel(s, course, 'intermediate'), true);
  assert.equal(engine.canAccessLevel(s, course, 'advanced'), false, '初级通关不应直接解锁高级');
  s.levelStates.intermediate.cleared = true;
  assert.equal(engine.canAccessLevel(s, course, 'advanced'), true);
});
check('4c 回看：已进入高级后，仍可回看初级/中级（canAccessLevel 对前面级别为真）', () => {
  const s = fresh('阶段3');
  s.levelStates.primary.cleared = true;
  s.levelStates.intermediate.cleared = true;
  assert.equal(engine.canAccessLevel(s, course, 'primary'), true, '可回看初级');
  assert.equal(engine.canAccessLevel(s, course, 'intermediate'), true, '可回看中级');
});
check('4d 不能跳到后面的阶段：switchLevel 拒绝未解锁级别', () => {
  const s = fresh('阶段4');
  assert.equal(engine.switchLevel(s, course, 'advanced'), false, '未解锁的高级应拒绝进入');
  assert.equal(s.levelId, 'primary', '被拒绝后级别不应改变');
});

/* ============ 5. 解析弹出规则 ============ */
check('5a 做错：每次都弹解析', () => {
  const s = fresh('解析1');
  const q = firstQ();
  s.current.mode = 'study';
  const r1 = engine.commitAnswer(s, course, q.id, 'text:错', evalWrong);
  assert.equal(r1.showExplanation, true, '第一次做错应弹');
  const r2 = engine.commitAnswer(s, course, q.id, 'text:又错', evalWrong);
  assert.equal(r2.showExplanation, true, '再次做错仍应弹');
});
check('5b 做对：只有第一次弹', () => {
  const s = fresh('解析2');
  const q = firstQ();
  s.current.mode = 'study';
  const r1 = engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect);
  assert.equal(r1.showExplanation, true, '第一次做对应弹');
  const r2 = engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect);
  assert.equal(r2.showExplanation, false, '第二次做对不应弹');
});
check('5c 大检测：做对不弹解析（当前引擎 marGrandStarted 清空 attempts 后 isFirst 会变 true）', () => {
  const s = fresh('解析3');
  const lv = course.levels[0];
  const q = lv.questions[0];
  // 学习阶段做对该题
  s.current.mode = 'study';
  engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect);
  // 进入大检测：清空 attempts
  engine.markGrandStarted(s, course);
  assert(!s.attempts[q.id], '大检测应清空旧作答');
  // 大检测做对
  s.current.mode = 'grand';
  const r = engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect);
  // 用户要求：大检测做对不弹解析
  assert.equal(r.showExplanation, false, '大检测做对不应弹解析');
});
check('5d 大检测：做错弹解析', () => {
  const s = fresh('解析4');
  const q = course.levels[0].questions[0];
  engine.markGrandStarted(s, course);
  s.current.mode = 'grand';
  const r = engine.commitAnswer(s, course, q.id, 'text:错', evalWrong);
  assert.equal(r.showExplanation, true, '大检测做错应弹解析');
});

/* ============ 6. 刷新/回看打断后自动补章完成标记（阻塞 bug 回归） ============ */
check('6a 章内题全做完但 chapterDone 缺失时，repairChapterCompletion 补标记并解锁下一章', () => {
  const s = engine.createInitialState(course, '章完成修复');
  const ch0 = engine.chapterSections(course, 'primary')[0];
  // 模拟：把第1章所有卡片读掉、题都做对，但没走 goNext 的 markChapterDone
  const cards = engine.sectionCards(course, 'primary', ch0.id);
  cards.forEach((c) => {
    engine.markCardRead(s, c.id);
    if (engine.hasCardExample(c)) engine.markExampleDone(s, c.id);
  });
  engine.chapterQuestions(course, 'primary', 0).forEach((q) => {
    s.current.mode = 'study'; s.current.qid = q.id;
    engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect);
  });
  assert.equal(engine.isChapterDone(s, course, 'primary', 0), false, '前置：还没打完成标记');
  assert.equal(engine.isChapterUnlocked(s, course, 'primary', 1), false, '前置：第2章还锁着');
  // 修复函数应补标记
  engine.repairChapterCompletion(s, course, 'primary', 0);
  assert.equal(engine.isChapterDone(s, course, 'primary', 0), true, '应补上第1章完成标记');
  assert.equal(engine.isChapterUnlocked(s, course, 'primary', 1), true, '第2章应解锁');
});

console.log('\n========== 汇总: ' + pass + ' PASS / ' + fail + ' FAIL ==========');
console.log(JSON.stringify(results, null, 2));
process.exit(fail ? 1 : 0);
