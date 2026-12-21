/**
 * 空章 / 空内容 不卡死的回归测试（纯 engine 层，无 DOM）。
 * 覆盖用户反馈：
 *   1) 章里没有习题时，chapterStudyComplete 仍能完成（不再要求 qs.length>0）；
 *   2) 空章能被 repairChapterCompletion 标记完成，解锁下一章；
 *   3) 章里的题全是关闭题型时，同样视为完成（题型开关不造成死锁）；
 *   4) chaptersAllDone 对空章不再误判为未完成。
 * 运行：node tests/empty-chapter.test.mjs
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

const real = parseCourse(DEMO_MARKDOWN);
const ALL = ['single', 'multi', 'fill', 'short', 'essay', 'term'];

/** 构造一门含空章的课程：ch1 有卡片+题，ch2 是空章（无卡片无题），ch3 有卡片+题 */
function courseWithEmptyChapter() {
  const lv = real.levels[0];
  const chs = engine.chapterSections(real, lv.id);
  const ch1 = chs[0], ch3 = chs[1];
  const scope1 = engine.chapterScopeIds(real, lv.id, 0);
  const scope3 = engine.chapterScopeIds(real, lv.id, 1);
  const sections = [ch1, ch3].map((s) => ({ ...s, id: s.id, title: s.title }));
  // 新增一个空章 section，插在两章之间
  const emptyCh = { id: 'chapter-EMPTY', type: 'chapter', title: '第2章 空章', lines: [] };
  sections.splice(1, 0, emptyCh);
  const questions = lv.questions.filter((q) => scope1.ids.includes(q.sectionId) || scope3.ids.includes(q.sectionId));
  const cards = lv.cards.filter((c) => scope1.ids.includes(c.sectionId) || scope3.ids.includes(c.sectionId));
  return {
    ...real,
    levels: [{
      ...lv,
      sections,
      cards,
      questions,
    }],
  };
}

/* ---------- 1. 空章完成判定 ---------- */
check('空章（无卡片无题）chapterStudyComplete 为 true', () => {
  const c = courseWithEmptyChapter();
  const st = engine.createInitialState(c, 'empty-ch-1');
  st.levelId = c.levels[0].id;
  // 空章本身不应因"没有习题"而卡住：卡片为空、题为空，直接满足
  assert.equal(engine.chapterStudyComplete(st, c, c.levels[0].id, 1), true);
});

/* ---------- 2. 空章可自愈标记完成 ---------- */
check('空章 repairChapterCompletion 标记完成并解锁下一章', () => {
  const c = courseWithEmptyChapter();
  const st = engine.createInitialState(c, 'empty-ch-2');
  st.levelId = c.levels[0].id;
  assert.equal(engine.isChapterDone(st, c, c.levels[0].id, 1), false);
  assert.equal(engine.repairChapterCompletion(st, c, c.levels[0].id, 1), true);
  assert.equal(engine.isChapterDone(st, c, c.levels[0].id, 1), true);
});

/* ---------- 3. 关闭题型不造成死锁 ---------- */
check('章里题全是关闭题型 → chapterStudyComplete 为 true', () => {
  const c = real;
  const st = engine.createInitialState(c, 'empty-ch-3');
  st.levelId = c.levels[0].id;
  const chIdx = 0;
  // 找出本章所有题型，只保留其中一种的相反集合（把本章能开的题型几乎全关）
  const scope = engine.chapterScopeIds(c, c.levels[0].id, chIdx);
  const chQs = c.levels[0].questions.filter((q) => scope.ids.includes(q.sectionId));
  const keys = [...new Set(chQs.map((q) => engine.typeKeyOf(q)).filter(Boolean))];
  // 只开一种题型，其余关掉；并且不学任何题
  st.settings = { enabledTypes: keys.slice(0, 1), debtTypes: [] };
  // 卡片仍视为未读，先把卡片标记读，隔离出"题被题型关掉"这一变量
  const cards = engine.sectionCards(c, c.levels[0].id, scope.chapterId);
  st.levelStates[st.levelId].readCardIds = cards.map((x) => x.id);
  st.levelStates[st.levelId].exampleDone = cards.filter((x) => engine.hasCardExample(x)).map((x) => x.id);
  // 开启的那一种题型里，若有题则它应能完成；把 studiedIds 也补上开启题型的题
  const enabledQs = engine.filterByEnabled(chQs, st.settings);
  st.levelStates[st.levelId].studiedIds = enabledQs.map((q) => q.id);
  assert.equal(engine.chapterStudyComplete(st, c, c.levels[0].id, chIdx), true,
    '只按开启题型判定，关掉的题型不阻塞本章完成');
});

/* ---------- 4. chaptersAllDone 对空章 ---------- */
check('空章不拖累 chaptersAllDone（旧存档推导分支）', () => {
  const c = courseWithEmptyChapter();
  const st = engine.createInitialState(c, 'empty-ch-4');
  st.levelId = c.levels[0].id;
  // 用没有 chapterDone 字段的旧存档形态，走章节推导分支
  st.levelStates[st.levelId].chapterDone = [];
  const chs = engine.chapterSections(c, c.levels[0].id);
  // ch1、ch3 的卡片与题全部完成
  [0, 2].forEach((i) => {
    const scope = engine.chapterScopeIds(c, c.levels[0].id, i);
    const cards = engine.sectionCards(c, c.levels[0].id, scope.chapterId);
    const qs = engine.chapterQuestions(c, c.levels[0].id, i);
    st.levelStates[st.levelId].readCardIds.push(...cards.map((x) => x.id));
    st.levelStates[st.levelId].exampleDone.push(...cards.filter((x) => engine.hasCardExample(x)).map((x) => x.id));
    st.levelStates[st.levelId].studiedIds.push(...qs.map((q) => q.id));
  });
  assert.equal(engine.chaptersAllDone(st, c, c.levels[0].id), true,
    '空章不应让章节全完成判定为 false');
});

console.log(`\n汇总：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
