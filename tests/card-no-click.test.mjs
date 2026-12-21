/**
 * 知识点卡片“正文不可点翻页、按钮放大”回归测试（静态断言）。
 * 背景：卡片正文点击曾触发 contentNavSide 左右半区翻页，用户误触就跳到莫名其妙的地方。
 * 运行：node --experimental-default-type=module tests/card-no-click.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'src-web/app.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e)); fail++; }
}

check('知识点卡片视图禁止内容区点击翻页', () => {
  const i = app.indexOf('function contentNavSide(');
  assert.ok(i >= 0);
  const seg = app.slice(i, i + 600);
  assert.match(seg, /ui\.view === 'card' \|\| ui\.view === 'cards'/, 'card/cards 视图直接返回 0 不翻页');
});

check('卡片前进按钮带 data-act，不受翻页排除误伤', () => {
  assert.match(app, /data-act="card-example"/);
  assert.match(app, /data-act="card-done"/);
  assert.match(app, /NAV_EXCLUDE = '[^']*\[data-act\]/, '带 data-act 的元素被排除在点击翻页之外');
});

check('卡片视图所有非按钮元素都被翻页排除（正文/标题/容器/提示）', () => {
  // 除了 contentNavSide 里的 ui.view 判断这层总闸，再确认卡片正文/标题等没有自己的 click 翻页监听
  const cardBody = app.match(/class="learn-card-body[^"]*"[^>]*>/);
  assert.ok(cardBody, '找到卡片正文容器');
  assert.doesNotMatch(cardBody[0], /data-act|onclick/, '卡片正文不带点击动作');
  // 卡片的点击动作只挂在按钮上（做例题/学完/朗读）
  const acts = [...app.matchAll(/data-act="(card-example|card-done|toggle-read|cards-done)"/g)].map((m) => m[1]);
  assert.ok(acts.includes('card-example') && acts.includes('card-done') && acts.includes('toggle-read'),
    '前进与朗读动作只来自按钮');
});

check('卡片操作区按钮放大（min-height ≥ 46px）', () => {
  const m = css.match(/\.card-actions \.btn\s*\{[^}]*\}/);
  assert.ok(m, '存在 .card-actions .btn 样式');
  const h = m[0].match(/min-height:\s*(\d+)px/);
  assert.ok(h && Number(h[1]) >= 46, `主按钮 min-height=${h && h[1]}px 应≥46`);
  const sm = css.match(/\.card-actions \.btn\.sm\s*\{[^}]*\}/);
  assert.ok(sm, '存在朗读按钮 sm 放大样式');
  const hs = sm[0].match(/min-height:\s*(\d+)px/);
  assert.ok(hs && Number(hs[1]) >= 46, `朗读按钮 min-height=${hs && hs[1]}px 应≥46`);
});

console.log(`\n汇总：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
