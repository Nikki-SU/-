/**
 * 空内容运行时测试：用 DOM 桩加载 app.js，验证空题视图有“跳过并继续”出口。
 * 运行：node --experimental-default-type=module tests/empty-chapter.runtime.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name); console.log('      ' + (e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n      ') : e)); fail++; }
}

/* ---------- DOM / 存储桩 ---------- */
const ls = new Map();
globalThis.localStorage = {
  getItem: (k) => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: (k) => ls.delete(k),
  clear: () => ls.clear(),
};
class El {
  constructor(id = '') { this.id = id; this._html = ''; this.dataset = {}; this.value = ''; this.checked = false; this.files = []; this.listeners = {}; this.selectionStart = 0; this.selectionEnd = 0; }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  dispatch(t, ev) { (this.listeners[t] || []).forEach((fn) => fn(ev)); }
  closest() { return null; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  getBoundingClientRect() { return { left: 0, width: 800 }; }
  focus() {}
  scrollIntoView() {}
}
const root = new El('app');
const els = {};
for (const id of ['answer-input', 'set-provider', 'set-key', 'set-base', 'set-model-pick', 'set-model', 'md-file',
  'set-read-enabled', 'set-read-auto', 'set-read-rate', 'read-rate-value']) els[id] = new El(id);
globalThis.document = {
  getElementById: (id) => (id === 'app' ? root : els[id] || null),
  createElement: () => new El(), body: new El(), elementFromPoint: () => null, addEventListener: () => {},
};
globalThis.window = { addEventListener: () => {}, confirm: () => true, speechSynthesis: undefined };
globalThis.SpeechSynthesisUtterance = undefined;
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: null }, configurable: true, writable: true });
globalThis.FileReader = class { readAsText(file) { this.result = file.content; if (this.onload) this.onload(); } };
globalThis.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"total":100,"score":100,"full":true,"points":[],"feedback":"ok"}' } }] }) });

const flush = async (n = 15) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
function click(act, extra = {}) {
  const el = { dataset: { act, ...extra }, nodeType: 1, parentElement: null };
  const target = { nodeType: 1, parentElement: null, classList: { contains: () => false }, closest: (sel) => (sel === '[data-act]' ? el : null) };
  root.dispatch('click', { target, clientX: 0 });
}

await import(pathToFileURL(path.join(ROOT, 'src-web/app.js')).href + '?t=' + Date.now());
await flush(30);

await check('空题视图包含“跳过并继续”按钮（不再是一句死胡同）', async () => {
  // 直接读取源码校验渲染分支：空题分支必须带 data-act="skip-empty"
  const src = fs.readFileSync(path.join(ROOT, 'src-web/app.js'), 'utf8');
  const m = src.match(/function renderQuestionView\(lv, q\)[\s\S]*?\n}/);
  assert.ok(m, '找到 renderQuestionView');
  assert.match(m[0], /data-act="skip-empty"/, '空题视图提供跳过出口');
  assert.doesNotMatch(m[0], /请返回学习流程，或切换其它课程/, '旧死胡同文案已移除');
});

await check('goNext 在 !q 时推进而非直接 return', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src-web/app.js'), 'utf8');
  const seg = src.slice(src.indexOf('function goNext()'), src.indexOf('function goNext()') + 1200);
  assert.match(seg, /if \(!q\) \{[\s\S]*?resumeFlow\(\); return;/, '空题时走 resumeFlow 推进');
  assert.doesNotMatch(seg, /if \(!q\) return;/, '旧的直接 return 已移除');
});

await check('存在 skip-empty 点击处理，空章按完成推进', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src-web/app.js'), 'utf8');
  assert.match(src, /act === 'skip-empty'/);
  assert.match(src, /completeChapterAndAdvance\(chIdx\)[\s\S]{0,120}resumeFlow\(\)/);
});

await check('空章推进辅助函数存在并跳过空章', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src-web/app.js'), 'utf8');
  assert.match(src, /function chapterHasContent\(/);
  assert.match(src, /function enterChapterStudy\(/);
  assert.match(src, /function advanceToNextChapter\(/);
  assert.match(src, /if \(!chapterHasContent\(lv, i\)\)[\s\S]*?markChapterDone/);
});

console.log(`\n汇总：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
