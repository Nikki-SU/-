/**
 * 朗读功能运行时测试：用 DOM 桩真正加载 app.js，验证设置渲染/保存与卡片朗读按钮。
 * 运行：node --experimental-default-type=module tests/read-aloud.runtime.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BANK = path.resolve('F:/workbuddy工作区/2026-11-30-00-24-25/output');

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name); console.log('      ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n      ') : e)); fail++; }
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
  'set-read-enabled', 'set-read-auto', 'set-read-rate', 'read-rate-value']) {
  els[id] = new El(id);
}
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
  const target = {
    nodeType: 1,
    parentElement: null,
    classList: { contains: () => false },
    closest: (sel) => (sel === '[data-act]' ? el : null),
  };
  root.dispatch('click', { target, clientX: 0 });
}

// 加载 app.js（boot 会异步跑）
await import(pathToFileURL(path.join(ROOT, 'src-web/app.js')).href + '?t=' + Date.now());
await flush(30);

await check('欢迎页渲染成功', () => {
  assert.match(root.innerHTML, /使用内置示例课程/);
});

await check('打开设置后渲染朗读开关/自动朗读/倍速/试听', () => {
  click('open-settings');
  assert.match(root.innerHTML, /id="set-read-enabled"/);
  assert.match(root.innerHTML, /id="set-read-auto"/);
  assert.match(root.innerHTML, /id="set-read-rate"/);
  assert.match(root.innerHTML, /data-act="test-read-rate"/);
  assert.match(root.innerHTML, /1\.0×/);
});

await check('保存设置持久化朗读字段到全局 localStorage', () => {
  els['set-read-enabled'].checked = false;
  els['set-read-auto'].checked = true;
  els['set-read-rate'].value = '3.2';
  click('save-settings');
  const raw = localStorage.getItem('xuexi-system-global-settings');
  const g = raw ? JSON.parse(raw) : null;
  assert.ok(g, '应写入全局设置');
  assert.equal(g.readEnabled, false);
  assert.equal(g.readAuto, true);
  assert.equal(g.readRate, 3.2);
});

await check('写入全局设置时倍速被限制在 0.5~5', async () => {
  const store = await import(pathToFileURL(path.join(ROOT, 'src-web/fsstore.js')).href + '?v=' + Date.now());
  store.writeGlobalSettings({ readRate: 99 });
  let g = JSON.parse(localStorage.getItem('xuexi-system-global-settings'));
  assert.equal(g.readRate, 5);
  store.writeGlobalSettings({ readRate: 0.1 });
  g = JSON.parse(localStorage.getItem('xuexi-system-global-settings'));
  assert.equal(g.readRate, 0.5);
});

// 恢复朗读开启后导入课程，验证卡片视图渲染朗读按钮与逐行可高亮元素
await check('卡片视图含朗读按钮与 read-line 行容器', async () => {
  localStorage.setItem('xuexi-system-global-settings', JSON.stringify({ readEnabled: true, readAuto: false, readRate: 1 }));
  click('use-demo');
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && !root.innerHTML.includes('card-study')) {
    await new Promise((r) => setImmediate(r));
  }
  assert.match(root.innerHTML, /card-study/);
  assert.match(root.innerHTML, /data-act="toggle-read"/);
  assert.match(root.innerHTML, /class="read-line" data-line=/);
  assert.match(root.innerHTML, /🔊 朗读本卡/);
});

await check('关闭朗读后卡片视图不显示朗读按钮', () => {
  localStorage.setItem('xuexi-system-global-settings', JSON.stringify({ readEnabled: false, readAuto: false, readRate: 1 }));
  click('open-settings');
  click('save-settings');
  // save 会重绘；若当前在卡片视图，按钮不应出现
  assert.doesNotMatch(root.innerHTML, /data-act="toggle-read"/);
});

console.log(`\n========== 汇总: ${pass} PASS / ${fail} FAIL ==========`);
if (fail) process.exitCode = 1;
