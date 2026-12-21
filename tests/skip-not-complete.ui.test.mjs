/**
 * "跳过 ≠ 做完" UI 层回归测试（静态断言）。
 * 运行：node --experimental-default-type=module tests/skip-not-complete.ui.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = fs.readFileSync(path.resolve(__dirname, '../src-web/app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e)); fail++; }
}

check('loadMarkdown 会修复已完成章节（刷新不回退到第一章开头）', () => {
  const i = app.indexOf('function loadMarkdown(');
  const seg = app.slice(i, i + 1400);
  assert.match(seg, /repairChapterCompletion\(state, course, first\.id, i\)/, '加载时自愈已完成章节');
});

check('goNext 找未做例题时跳过被关题型的例题（不打转回卡片）', () => {
  const i = app.indexOf('function goNext()');
  const seg = app.slice(i, i + 4500);
  assert.match(seg, /cardExampleEnabled\(c, state\.settings\) && !engine\.isExampleDone\(state, c\.id\)/,
    '只把开启题型的例题当作必须做');
});

check('卡片视图：例题题型被关时不显示“做本卡例题”按钮', () => {
  const i = app.indexOf('function renderCardView(');
  const seg = app.slice(i, i + 1600);
  assert.match(seg, /cardExampleEnabled\(card, s\)/, '用 cardExampleEnabled 决定按钮');
  assert.match(seg, /exampleOn\s*\n?\s*\?/, '按钮根据 exampleOn 条件渲染');
});

console.log(`\n汇总：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
