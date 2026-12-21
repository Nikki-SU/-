/**
 * 题型开关 + 按题型还债 的逻辑测试（纯 engine 层，无 DOM）。
 * 用真实内置课程（single + fill 两种题型）验证：
 *   1) 题型 key 与归一化；
 *   2) 关题型 → 不进队列、不参与通关判定（enabledTypes）；
 *   3) 欠债只算 debtTypes（明确标记的新开题型），老存档无 debtTypes 不误伤；
 *   4) 还债只刷该题型、不看卡片；还清销账；回原级别；
 *   5) 关掉的题型记录保留，再打开只补未做。
 * 运行：node tests/type-toggle.test.mjs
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
const ALL_TYPES = ['single', 'multi', 'fill', 'short', 'essay', 'term'];
// enabled：开启的题型（队列/通关）；debt：有欠债的题型（门禁）。默认无债务。
function settingsWith(enabled, debt = []) { return { enabledTypes: enabled, debtTypes: debt }; }

/* ---------- 1. 题型 key 与归一化 ---------- */
check('typeKeyOf：单选/填空正确，未知题型返回 null', () => {
  const single = course.levels[0].questions.find((q) => q.type === 'choice' && q.subtype === 'single');
  const fill = course.levels[0].questions.find((q) => q.type === 'fill');
  assert.equal(engine.typeKeyOf(single), 'single');
  assert.equal(engine.typeKeyOf(fill), 'fill');
  assert.equal(engine.typeKeyOf({ type: 'weird' }), null);
});

check('normalizeEnabledTypes：过滤非法、去重、空回退全开', () => {
  assert.deepEqual(engine.normalizeEnabledTypes(['single', 'xxx', 'fill']), ['single', 'fill']);
  assert.deepEqual(engine.normalizeEnabledTypes([]), engine.TYPE_KEYS_DEFAULT);
  assert.deepEqual(engine.normalizeEnabledTypes(null), engine.TYPE_KEYS_DEFAULT);
});

/* ---------- 2. 关题型 → 队列过滤 / 通关判定 ---------- */
check('关掉填空 → study 队列里没有填空题', () => {
  const st = engine.createInitialState(course, 'toggle-test');
  st.settings = settingsWith(['single']);
  const q = engine.getQueue(st, course, 'study');
  const byId = new Map(course.levels[0].questions.map((x) => [x.id, x]));
  assert.ok(q.length > 0, '队列非空');
  assert.ok(q.every((id) => engine.typeKeyOf(byId.get(id)) === 'single'), '队列全是单选');
});

check('关掉题型 → 通关判定不计该题型（total 变小）', () => {
  const st = engine.createInitialState(course, 'toggle-test');
  st.settings = settingsWith(['single']);
  const r = engine.checkLevelClear(st, course, 'primary');
  const all = engine.checkLevelClear({ ...st, settings: settingsWith(ALL_TYPES) }, course, 'primary');
  assert.ok(r.total < all.total, `只开单选 total(${r.total}) < 全开 total(${all.total})`);
});

/* ---------- 3. 欠债只算 debtTypes ---------- */
check('无 debtTypes（老存档/默认全开）→ 无欠债，正常学习不误伤', () => {
  const st = engine.createInitialState(course, 'no-debt-test');
  st.levelId = 'primary';
  assert.equal(engine.computeDebt(st, course, settingsWith(ALL_TYPES)).length, 0, '无债务');
  assert.equal(engine.computeDebt(st, course, {}).length, 0, '空设置无债务');
});

check('新开题型（debtTypes 标记）→ 按级别报欠债（初级到当前）', () => {
  const st = engine.createInitialState(course, 'debt-test');
  const primary = course.levels[0];
  const singleIds = primary.questions.filter((q) => engine.typeKeyOf(q) === 'single').map((q) => q.id);
  st.levelStates.primary.studiedIds = [...singleIds]; // 单选已做完
  st.levelId = 'primary';
  const debt = engine.computeDebt(st, course, settingsWith(['single', 'fill'], ['fill'])); // 新开填空
  const fillDebt = debt.find((d) => d.typeKey === 'fill' && d.levelId === 'primary');
  assert.ok(fillDebt, '初级填空有欠债');
  assert.equal(fillDebt.missing, primary.questions.filter((q) => q.type === 'fill').length, '填空全没做');
  assert.ok(!debt.some((d) => d.typeKey === 'single'), '未标债的单选不报债');
});

check('欠债只算到当前级别，不报更高级别', () => {
  const st = engine.createInitialState(course, 'scope-test');
  st.levelId = 'primary';
  const debt = engine.computeDebt(st, course, settingsWith(ALL_TYPES, ['single']));
  assert.ok(debt.length > 0, '初级有欠债');
  assert.ok(debt.every((d) => d.levelIndex === 0), '只报初级，不报中级/高级');
});

/* ---------- 4. 还债只刷该题型、还清销账 ---------- */
check('startDebt → debt 模式只放该题型没做过的题', () => {
  const st = engine.createInitialState(course, 'debt-test');
  st.levelId = 'primary';
  const target = engine.startDebt(st, course, settingsWith(['single', 'fill'], ['single', 'fill']));
  assert.ok(target, '有欠债目标');
  assert.equal(target.typeKey, 'single');
  assert.equal(st.current.mode, 'debt');
  assert.ok(st.debt, '有 debt 状态');
  const q = engine.getQueue(st, course, 'debt');
  const byId = new Map(course.levels[0].questions.map((x) => [x.id, x]));
  assert.ok(q.length > 0, '债务队列非空');
  assert.ok(q.every((id) => engine.typeKeyOf(byId.get(id)) === target.typeKey), '债务队列全是该题型');
});

check('还清后 advanceDebt 回原级别、清 debt 状态、从 debtTypes 销账', () => {
  const st = engine.createInitialState(course, 'debt-test');
  st.levelId = 'primary';
  st.current = { mode: 'study', qid: null, index: 0, chapterIdx: 0 };
  st.settings = settingsWith(['single', 'fill'], ['single']);
  engine.startDebt(st, course, st.settings);
  const origin = st.debt.originLevelId;
  const singleIds = course.levels[0].questions.filter((q) => engine.typeKeyOf(q) === 'single').map((q) => q.id);
  st.levelStates.primary.studiedIds = [...singleIds];
  const r = engine.advanceDebt(st, course);
  assert.equal(r.done, true, '债务还清');
  assert.equal(st.levelId, origin, '回到原级别');
  assert.equal(st.current.mode, 'study', '回到原模式');
  assert.equal(st.debt, undefined, 'debt 状态清除');
  assert.ok(!st.settings.debtTypes.includes('single'), 'single 已从债务清单销账');
});

/* ---------- 5. 记录保留，再打开只补未做 ---------- */
check('关掉题型记录保留，再标债只补未做的', () => {
  const st = engine.createInitialState(course, 'keep-test');
  const primary = course.levels[0];
  const fillQs = primary.questions.filter((q) => q.type === 'fill');
  const half = fillQs.slice(0, Math.floor(fillQs.length / 2)).map((q) => q.id);
  st.levelStates.primary.studiedIds = [...half];
  st.levelId = 'primary';
  const afterClose = engine.computeDebt(st, course, settingsWith(['single']));
  assert.equal(afterClose.length, 0, '关填空不报债');
  assert.deepEqual(st.levelStates.primary.studiedIds, half, '关掉时记录没删');
  const afterOpen = engine.computeDebt(st, course, settingsWith(['single', 'fill'], ['fill']));
  const fd = afterOpen.find((d) => d.typeKey === 'fill');
  assert.ok(fd, '再开有欠债');
  assert.equal(fd.missing, fillQs.length - half.length, '只补未做的');
});

/* ---------- 6. 全链路题型过滤（防止 UI/检测池绕过开关） ---------- */
check('examQuestionIds：按开启题型过滤习题与例题', () => {
  const st = engine.createInitialState(course, 'all-filter');
  st.settings = settingsWith(['fill']);
  const ids = engine.examQuestionIds(course, 'primary', st.settings);
  const all = engine.examQuestionIds(course, 'primary');
  assert.ok(ids.length < all.length, '只开填空后检测池变小');
  const qMap = new Map(course.levels[0].questions.map((q) => [q.id, q]));
  assert.ok(ids.every((id) => !qMap.has(id) || engine.typeKeyOf(qMap.get(id)) === 'fill'), '检测池只有填空题');
  assert.ok(ids.every((id) => !id.endsWith('-example')), '单选/不定项关掉后例题也不进池');
});

check('getQueue：study / comprehensive / grand / final 全部按题型过滤', () => {
  const st = engine.createInitialState(course, 'all-filter-queue');
  st.settings = settingsWith(['single']);
  for (const mode of ['study', 'comprehensive', 'grand', 'final']) {
    const ids = engine.getQueue(st, course, mode);
    const qMap = new Map(course.levels.flatMap((l) => l.questions.map((q) => [q.id, q])));
    const bad = ids.filter((id) => qMap.has(id) && engine.typeKeyOf(qMap.get(id)) !== 'single');
    assert.equal(bad.length, 0, `${mode} 队列不含关闭题型`);
  }
});

check('consolidationQuestions 传 settings 后按题型过滤', () => {
  const all = engine.consolidationQuestions(course, 'primary');
  const only = engine.consolidationQuestions(course, 'primary', settingsWith(['fill']));
  assert.ok(only.length < all.length, '综合题池按题型缩小');
  assert.ok(only.every((q) => engine.typeKeyOf(q) === 'fill'), '只剩开启题型');
});

check('markGrandQueueDone / markFinalQueueDone 只要求开启题型做完', () => {
  const st = engine.createInitialState(course, 'grand-filter');
  st.settings = settingsWith(['single']);
  st.levelId = 'primary';
  // 只把开启题型（单选）标记做过，填空题不做
  const enabledIds = engine.examQuestionIds(course, 'primary', st.settings);
  for (const id of enabledIds) st.attempts[id] = { count: 1 };
  const r = engine.markGrandQueueDone(st, course);
  assert.equal(r.allDone, true, '开启题型做完即视为大检测完成，不被关闭题型卡住');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
