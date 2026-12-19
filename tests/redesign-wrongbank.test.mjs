/**
 * 回归测试：错题流程重做
 *
 * 设计（用户确认）：
 *  1) 第一次做错 → 原地立刻改一遍（即时纠正），但改对后题仍留在错题库；
 *  2) 章末不另安排原题重做，直接进错题库清错；清完错题库才进下一章；
 *  3) 本章错题按题目所属章节从错题库推导，不维护第二本账（chapterReviewIds）；
 *  4) 选项顺序每次进入题目/重做都重新打乱，判分只比对选项内容，与顺序无关。
 *
 * 用用户实际导入的题库（三级各 5 章、无章末题）验证，确保无章末题也能走通。
 * 运行： node tests/redesign-wrongbank.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseCourse } from '../src-web/parser.js';
import { shuffleWithSeed, newShuffleSeed } from '../src-web/shuffle.js';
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

check('用户导入题库：三级、每级 5 章、无章末题', () => {
  assert.equal(course.levels.length, 3);
  for (const lv of course.levels) {
    assert.equal(engine.chapterSections(course, lv.id).length, 5, lv.id + ' 章数');
    assert.equal(engine.chapterEndSections(course, lv.id).length, 0, lv.id + ' 应无章末题');
  }
});

/** 走完某级第 0 章：卡片读掉、例题做对、题全做对；但把其中一题先做错再"原地改对" */
function studyChapterWithOneMistake(state, levelId, chIdx) {
  state.levelId = levelId;
  state.current.chapterIdx = chIdx;
  const ls = state.levelStates[levelId];
  const ch = engine.chapterSections(course, levelId)[chIdx];
  // 卡片 + 例题
  for (const card of engine.sectionCards(course, levelId, ch.id)) {
    engine.markCardRead(state, card.id);
    if (engine.hasCardExample(card)) engine.markExampleDone(state, card.id);
  }
  // 本章题：第一题做错→原地改对（study 模式），其余做对
  const qs = engine.chapterQuestions(course, levelId, chIdx);
  assert(qs.length > 0, '本章应有题');
  const mistake = qs[0];
  state.current.mode = 'study';
  state.current.qid = mistake.id;
  engine.commitAnswer(state, course, mistake.id, 'text:错', evalWrong);      // 第一次做错
  engine.commitAnswer(state, course, mistake.id, 'text:对', evalCorrect);   // 原地改对
  for (const q of qs.slice(1)) {
    state.current.qid = q.id;
    engine.commitAnswer(state, course, q.id, 'text:对', evalCorrect);
  }
  return mistake;
}

for (const levelId of ['primary', 'intermediate', 'advanced']) {
  check(`${levelId}：做错→原地改对仍留错题库；章末清错→清空→解锁下一章`, () => {
    const s = engine.createInitialState(course, levelId + '-回归');
    // 非第一级需先解锁本级（前置级标 cleared）
    const idx = course.levels.findIndex((l) => l.id === levelId);
    for (let i = 0; i < idx; i++) s.levelStates[course.levels[i].id].cleared = true;
    const mistake = studyChapterWithOneMistake(s, levelId, 0);
    const ls = s.levelStates[levelId];

    // 本章已学完、但还没标记完成
    assert.equal(engine.chapterStudyComplete(s, course, levelId, 0), true, '本章应已学完');
    assert.equal(engine.isChapterDone(s, course, levelId, 0), false, '还没清错，不应已完成');

    // 关键：原地改对后，题仍在错题库（即时纠正不等于真记住）
    assert(ls.wrongIds.includes(mistake.id), '原地改对后题仍应在错题库');

    // 本章错题按内容从错题库推导（第二本账 chapterReviewIds 不再参与）
    s.current.mode = 'chapterReview';
    assert(engine.getQueue(s, course, 'chapterReview').includes(mistake.id), '本章错题应能从错题库推导');
    assert.equal(engine.chapterReviewCleared(s, course, levelId, 0), false, '错题未清，本章错题未清空');

    // 章末进错题库重做，做对 → 从错题库移除
    s.current.mode = 'wrong';
    const r = engine.commitAnswer(s, course, mistake.id, 'text:对', evalCorrect);
    assert.equal(r.removedFromWrong, true, '错题库做对应移出错题库');
    assert.equal(engine.chapterReviewCleared(s, course, levelId, 0), true, '清完后本章错题应清空');

    // 清完错题库 → 完成本章 → 解锁下一章
    engine.markChapterDone(s, course, 0);
    assert.equal(engine.isChapterUnlocked(s, course, levelId, 1), true, '清完错题库应解锁下一章');
  });
}

check('原 bug 场景：错题库做对后不再死锁（chapterReviewCleared 按内容推导）', () => {
  const s = engine.createInitialState(course, '死锁回归');
  const q = engine.chapterQuestions(course, 'primary', 0)[0];
  s.current.mode = 'study';
  engine.commitAnswer(s, course, q.id, 'text:错', evalWrong);
  engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect); // 原地改对：wrongIds 仍留
  // 模拟用户"去错题库清空"：wrong 模式做对
  s.current.mode = 'wrong';
  engine.commitAnswer(s, course, q.id, 'text:对', evalCorrect);
  // 旧实现：chapterReviewIds 残留 → 死锁；新实现：从 wrongIds 推导，已清空
  assert.equal(s.levelStates.primary.wrongIds.includes(q.id), false, '错题库应已清空');
  assert.equal(engine.chapterReviewCleared(s, course, 'primary', 0), true, '不应再因残留标记卡死');
});

check('选项打乱：不同种子顺序不同；同种子稳定；判分只看内容', () => {
  const q = {
    options: [
      { label: 'A', text: '增长、界限与滞后叠加' },
      { label: 'B', text: '正常波动' },
      { label: 'C', text: '线性增长' },
      { label: 'D', text: '必然崩溃' },
    ],
  };
  const s1 = shuffleWithSeed(q.options, 11).map((o) => o.text);
  const s2 = shuffleWithSeed(q.options, 22).map((o) => o.text);
  const s1again = shuffleWithSeed(q.options, 11).map((o) => o.text);
  assert.deepEqual(s1, s1again, '同一种子顺序应稳定（保证提交映射一致）');
  assert.notDeepEqual(s1, s2, '不同种子顺序应不同（防止记住位置）');
  const a = newShuffleSeed(), b = newShuffleSeed();
  assert.notEqual(a, b, '连续两次新种子应不同');
});

// 判分只看内容：evaluateAnswer 按选中项文字 vs 正确答案文字比对，与顺序/字母无关
const judgeCheck = await engine.evaluateAnswer(
  { type: 'choice', answer: 'A', options: [
    { label: 'A', text: '增长、界限与滞后叠加' },
    { label: 'B', text: '正常波动' },
  ] },
  'text:增长、界限与滞后叠加',
  {},
).then((evaluated) => {
  assert.equal(evaluated.correct, true, '选中的内容等于正确内容即判对，与位置无关');
  console.log('PASS  判分只看内容，与选项顺序/字母无关');
  pass++;
}).catch((e) => {
  console.log('FAIL  判分只看内容，与选项顺序/字母无关\n      ' + e.message);
  fail++;
});

console.log(`\n========== 汇总: ${pass} PASS / ${fail} FAIL ==========`);
process.exit(fail ? 1 : 0);
