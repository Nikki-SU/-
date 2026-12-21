/**
 * "跳过 ≠ 做完" 状态机回归测试（纯 engine 层，无 DOM）。
 * 背景：题型关掉后，章末题/例题被跳过。若把它们当成"已做"或反过来要求做，
 *       都会导致状态机错乱——做完一章又打转回第一章开头。
 * 覆盖：
 *   1) 卡片的例题题型被关掉时，cardExampleEnabled=false，不要求做例题也能结章；
 *   2) 章末题被题型关掉时，正文做完即可 repair 标记完成、解锁下一章；
 *   3) 加载时修复已完成章节（loadMarkdown 调用 repair）后 currentChapterIndex 前移。
 * 运行：node tests/skip-not-complete.test.mjs
 */
import assert from 'node:assert/strict';
import { parseCourse } from '../src-web/parser.js';
import { DEMO_MARKDOWN } from '../src-web/demo-content.js';
import * as engine from '../src-web/engine.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e)); fail++; }
}

const course = parseCourse(DEMO_MARKDOWN);
const lv = course.levels[0];
const fillOnly = { enabledTypes: ['fill'], debtTypes: [] };

/** 构造：第一章卡片已读、例题(单选)被关没做、正文填空做完、章末(单选)被跳过 */
function stateChapter0Done() {
  const st = engine.createInitialState(course, 'skip-test');
  st.settings = { ...fillOnly };
  const ls = st.levelStates.primary;
  ls.readCardIds = ['primary-card-1', 'primary-card-2', 'primary-card-3'];
  ls.exampleDone = []; // 例题是单选被关掉，跳过不做
  ls.studiedIds = ['primary-fill-1', 'primary-fill-2', 'primary-fill-3'];
  ls.chapterDone = []; ls.wrongIds = [];
  st.current = { mode: 'study', qid: 'primary-fill-3', index: 0, chapterIdx: 0 };
  return st;
}

/* ---------- 1. 例题题型被关 -> 视为跳过 ---------- */
check('cardExampleEnabled：例题题型被关时为 false，开启时为 true', () => {
  const card = lv.cards[0];
  assert.equal(engine.cardExampleEnabled(card, fillOnly), false, '只留填空时单选例题被跳过');
  assert.equal(engine.cardExampleEnabled(card, { enabledTypes: engine.TYPE_KEYS_DEFAULT, debtTypes: [] }), true, '全开时例题开启');
});

check('例题被关没做，chapterStudyComplete 仍能为 true（不挡结章）', () => {
  const st = stateChapter0Done();
  assert.equal(engine.chapterStudyComplete(st, course, 'primary', 0), true,
    '例题(单选)被跳过 + 正文填空做完 + 章末(单选)被跳过 => 本章完成');
});

/* ---------- 2. 章末被跳过 -> 正文做完即可结章解锁 ---------- */
check('repair 标记第一章完成并解锁第二章（章末被跳过不算未完成）', () => {
  const st = stateChapter0Done();
  assert.equal(engine.repairChapterCompletion(st, course, 'primary', 0), true);
  assert.ok(st.levelStates.primary.chapterDone.includes('primary-sec-3'), '第一章被标记完成');
  assert.equal(engine.currentChapterIndex(st, course, 'primary'), 1, '前进到第二章');
  assert.equal(engine.isChapterUnlocked(st, course, 'primary', 1), true, '第二章解锁');
});

check('没做完正文时不会误判完成（跳过不等于无脑放行）', () => {
  const st = stateChapter0Done();
  st.levelStates.primary.studiedIds = ['primary-fill-1', 'primary-fill-2']; // 少做一道
  assert.equal(engine.chapterStudyComplete(st, course, 'primary', 0), false, '正文没做完不能结章');
  assert.equal(engine.repairChapterCompletion(st, course, 'primary', 0), false, '不能 repair 成已完成');
});

/* ---------- 3. 章末被跳过后不计入进度分母 ---------- */
check('进度只统计开启题型题（章末被跳过的题不进分母）', () => {
  const st = stateChapter0Done();
  const r = engine.checkLevelClear(st, course, 'primary');
  // 本级 2 章 × 3 填空 = 6；章末单选不计入
  assert.equal(r.total, 6, `开启题型总数应为 6，实际 ${r.total}`);
});

console.log(`\n汇总：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
