/**
 * 题型开关 UI 层回归测试：锁住“开关必须真正在界面上生效”的关键路径。
 * 背景：曾出现 getQueue 过滤了但进度条/流程条/欠债门禁没过滤，
 *       导致用户关闭题型后界面毫无变化，看起来像前端空壳。
 * 运行：node --experimental-default-type=module tests/type-filter.ui.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, '../src-web/app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e)); fail++; }
}

/** 截取某个函数开始的若干行 */
function fnSlice(name, chars = 1400) {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `找到函数 ${name}`);
  return src.slice(i, i + chars);
}

check('进度条按开启题型统计（不再用 lv.questions.length）', () => {
  const seg = fnSlice('render', 2200);
  assert.match(seg, /filterByEnabled\(lv\.questions, state\.settings\)/, '分母按开启题型');
  assert.doesNotMatch(seg, /const total = lv\.questions\.length/, '旧全量分母已移除');
});

check('流程条卡片题/章末题/例题按开启题型过滤', () => {
  const seg = fnSlice('buildFlow', 2200);
  assert.match(seg, /filterByEnabled\(engine\.cardQuestions\(course, card\.id\), state\.settings\)/);
  assert.match(seg, /filterByEnabled\(lv\.questions\.filter\(\(q\) => q\.sectionId === scope\.endId\), state\.settings\)/);
  assert.match(seg, /questionEnabled\(\{ type: 'choice', subtype: ex\.subtype \}, state\.settings\)/);
});

check('设置保存后题型立即生效（当前题被关掉时切到新队列）', () => {
  const i = src.indexOf("if (act === 'save-settings')");
  assert.ok(i >= 0);
  const seg = src.slice(i, i + 3800);
  assert.match(seg, /questionEnabled\(curQ, values\)/, '检查当前题是否被关掉');
  assert.match(seg, /resumeFlow\(\)/, '被关掉时立即重定位');
  assert.doesNotMatch(seg, /做完当前题生效/, '不再要求等做完当前题');
});

check('设置里显示每种题型在本课程的题数', () => {
  assert.match(src, /function courseTypeCounts\(/);
  const i = src.indexOf('function renderSettings(');
  const seg = src.slice(i, i + 1600);
  assert.match(seg, /class="type-count"/, '题型开关旁显示题数');
});

check('欠债门禁进入时把欠债队列第一题填入 qid（不落空题视图）', () => {
  const seg = fnSlice('enforceDebtGate', 900);
  assert.match(seg, /getQueue\(state, course, 'debt'\)/);
  assert.match(seg, /state\.current\.qid = qids\[0\] \|\| null/);
  assert.match(src, /const inDebt = state\.current && state\.current\.mode === 'debt'/);
});

check('finishCardLearn / enterComprehensive / goNext 补题均按题型过滤', () => {
  const a = fnSlice('finishCardLearn', 1400);
  assert.match(a, /filterByEnabled\(engine\.cardQuestions\(course, card\.id\), state\.settings\)/);
  const b = fnSlice('enterComprehensive', 700);
  assert.match(b, /filterByEnabled\(engine\.consolidationQuestions\(course, lv\.id, state\.settings\), state\.settings\)/);
  const c = fnSlice('goNext', 3600);
  assert.match(c, /filterByEnabled\(engine\.chapterQuestions\(course, state\.levelId, chIdx\), state\.settings\)/);
});

console.log(`\n汇总：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
