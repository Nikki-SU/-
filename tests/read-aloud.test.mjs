/**
 * 朗读功能回归测试（针对 src-web/*.js）。
 * 运行：node --experimental-default-type=module tests/read-aloud.test.mjs
 *
 * 覆盖：
 *   1. 默认设置含朗读字段
 *   2. 设置弹窗含朗读开关/自动朗读/倍速滑块/试听按钮
 *   3. 保存设置持久化朗读字段到全局 localStorage
 *   4. 卡片视图含「朗读本卡」按钮，正文逐行包裹可高亮元素
 *   5. 文档里 click 事件注册了 toggle-read / test-read-rate
 *   6. 跳过（换卡 / 离开卡片）会停止朗读
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name); console.log('      ' + (e && e.message ? e.message : e)); fail++; }
}

const app = read('src-web/app.js');
const engine = read('src-web/engine.js');
const fsstore = read('src-web/fsstore.js');

check('默认设置含 readEnabled / readAuto / readRate', () => {
  assert.match(engine, /readEnabled:\s*true/);
  assert.match(engine, /readAuto:\s*false/);
  assert.match(engine, /readRate:\s*1/);
});

check('全局设置白名单包含朗读字段并限制倍速 0.5~5', () => {
  assert.match(fsstore, /'readEnabled' in settings/);
  assert.match(fsstore, /'readAuto' in settings/);
  assert.match(fsstore, /'readRate' in settings/);
  assert.match(fsstore, /Math\.min\(5,\s*Math\.max\(0\.5,\s*r\)\)/);
});

check('设置弹窗含朗读开关/自动朗读/倍速/试听', () => {
  assert.match(app, /id="set-read-enabled"/);
  assert.match(app, /id="set-read-auto"/);
  assert.match(app, /id="set-read-rate"/);
  assert.match(app, /data-act="test-read-rate"/);
  assert.match(app, /min="0\.5" max="5" step="0\.1"/);
});

check('保存设置写入朗读字段', () => {
  assert.match(app, /readEnabled:\s*document\.getElementById\('set-read-enabled'\)/);
  assert.match(app, /readAuto:/);
  assert.match(app, /readRate:\s*clampRate/);
});

check('卡片视图含朗读按钮与逐行可高亮元素', () => {
  assert.match(app, /data-act="toggle-read"/);
  assert.match(app, /class="read-line" data-line=/);
  assert.match(app, /\.read-line\.reading/);
});

check('朗读引擎：逐行高亮 + 跳过即 cancel', () => {
  assert.match(app, /function startReading/);
  assert.match(app, /function speakLine/);
  assert.match(app, /function stopReading/);
  assert.match(app, /function highlightReadLine/);
  assert.match(app, /function playReadSample/);
  assert.match(app, /speechSynthesis\.cancel\(\)/);
  assert.match(app, /function maybeAutoRead/);
  assert.match(app, /function syncReadingBeforeRender/);
});

check('离开卡片 / 换卡会停止朗读（跳过不续读）', () => {
  assert.match(app, /syncReadingBeforeRender\(\);/);
  assert.match(app, /readState\.active && \(ui\.view !== 'card' \|\| readState\.cardId !== ui\.cardId\)/);
});

check('事件：toggle-read 与 test-read-rate 已注册', () => {
  assert.match(app, /act === 'toggle-read'/);
  assert.match(app, /act === 'test-read-rate'/);
  assert.match(app, /e\.target\.id === 'set-read-rate'/);
});

check('自动朗读在重绘后按新卡片触发', () => {
  assert.match(app, /maybeAutoRead\(\);/);
  assert.match(app, /ui\.autoReadCardId === ui\.cardId/);
});

console.log(`\n========== 汇总: ${pass} PASS / ${fail} FAIL ==========`);
if (fail) process.exitCode = 1;
