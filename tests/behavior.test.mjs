/**
 * 行为回归测试（针对真正运行的 src-web/*.js，而非过时的根目录 *.mjs 副本）。
 *
 * 运行：
 *   node --experimental-default-type=module tests/behavior.test.mjs
 *
 * 覆盖：
 *   a) 错题库做对一题 -> 立即从视图移除、数量 -1、自动进下一题/关口
 *   b) 完成一章 -> 自动进入下一章第一张卡；最后一章进综合关口
 *   c) 单选点选即判、多选 4 秒 + 立即确认、例题按答案字母数判单多选
 *   d) 无 key 主观题不判错、有 key 判分走正确 base/model
 *   e) 换课程/刷新后 API key 仍在
 *   f) 反馈浮层点任意处前进、答错原地重做
 *   g) 题库怪题已清理
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BANK = path.resolve('F:/workbuddy工作区/2026-11-30-00-24-25/output');

let pass = 0, fail = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log('PASS  ' + name);
    pass++;
  } catch (e) {
    console.log('FAIL  ' + name);
    console.log('      ' + String(e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e));
    fail++;
  }
}

/* ---------------- DOM / 存储桩 ---------------- */

const ls = new Map();
globalThis.localStorage = {
  getItem: (k) => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: (k) => ls.delete(k),
  clear: () => ls.clear(),
};

class El {
  constructor(id = '') {
    this.id = id;
    this._html = '';
    this.dataset = {};
    this.value = '';
    this.files = [];
    this.listeners = {};
    this.selectionStart = 0;
    this.selectionEnd = 0;
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  dispatch(t, ev) { (this.listeners[t] || []).forEach((fn) => fn(ev)); }
  closest() { return null; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  getBoundingClientRect() { return { left: 0, width: 800 }; }
  focus() {}
}

const root = new El('app');
const els = {};
for (const id of ['answer-input', 'set-provider', 'set-key', 'set-base', 'set-model-pick', 'set-model', 'md-file']) {
  els[id] = new El(id);
}
globalThis.document = {
  getElementById: (id) => (id === 'app' ? root : els[id] || null),
  createElement: () => new El(),
  body: new El(),
  elementFromPoint: () => null,
  addEventListener: () => {},
};
globalThis.window = {
  addEventListener: () => {},
  confirm: () => true,
};
Object.defineProperty(globalThis, 'navigator', {
  value: { clipboard: null }, configurable: true, writable: true,
});
globalThis.FileReader = class {
  readAsText(file) {
    this.result = file.content;
    if (this.onload) this.onload();
  }
};

// fetch 桩：默认返回满分判卷结果；测试 d 可改写
let fetchImpl = async () => ({
  ok: true,
  json: async () => ({
    choices: [{ message: { content: '{"total":100,"score":100,"full":true,"points":[],"feedback":"ok"}' } }],
  }),
});
const fetchCalls = [];
globalThis.fetch = async (url, opts) => {
  fetchCalls.push({ url, opts });
  return fetchImpl(url, opts);
};

// 捕获 4 秒多选计时器，便于测试而不真的等待 4 秒
const multiTimers = [];
const origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms === 4000) { multiTimers.push(fn); return -1; }
  return origSetTimeout(fn, ms, ...args);
};

/* ---------------- helpers ---------------- */

function click(act, extra = {}) {
  const el = { dataset: { act, ...extra } };
  const target = { closest: (sel) => (sel === '[data-act]' ? el : null) };
  root.dispatch('click', { target, clientX: 0 });
}
const flush = async (n = 12) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
async function waitFor(pred, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('waitFor 超时');
}
const sleep = (ms) => new Promise((r) => origSetTimeout(r, ms));
function overlayAct() {
  const m = root.innerHTML.match(/<div class="overlay" data-act="([^"]+)"/);
  return m ? m[1] : null;
}
function stem() {
  const m = root.innerHTML.match(/<div class="q-content">([\s\S]*?)<\/div>/);
  return m ? m[1] : '';
}
function wrongBadge() {
  const m = root.innerHTML.match(/data-entry="wrong"[^>]*>[\s\S]*?<span class="badge">(\d+)<\/span>/);
  return m ? Number(m[1]) : 0;
}
const isGate = () => root.innerHTML.includes('gate-view');
const isCard = () => root.innerHTML.includes('card-study');
const pick = (label) => click('pick', { label });
// 选项被确定性打乱，不能假设某个字母就是正确答案；按选项文字反查当前 displayLabel
function pickByText(text) {
  const re = /<button class="option[^"]*" data-act="pick" data-label="([A-F])"[^>]*>[\s\S]*?<span class="opt-text">([^<]*)<\/span>/g;
  let m;
  while ((m = re.exec(root.innerHTML))) {
    if (m[2].includes(text)) { pick(m[1]); return m[1]; }
  }
  throw new Error('找不到选项文字：' + text + '\n' + root.innerHTML.slice(0, 600));
}

async function importCourse(md) {
  els['md-file'].files = [{ name: 'flow-test.md', content: md }];
  multiTimers.length = 0;
  click('do-import');
  await waitFor(() => isCard() || isGate() || root.innerHTML.includes('q-content'));
  await flush();
}

/* ---------------- 测试课程 ---------------- */

const FLOW_MD = `# 初级

本级别题型：单选

## 第一章 测试章一

### 学习卡片1：卡片一
这是第一张卡片的内容。
**讲解例题：单选例题题干？**
A. 错误一
B. 正确项
C. 错误二
D. 错误三
题型：单选
答案：B
解析：B 正确。
---

## 第1题
第一题题干？
A. 甲项
B. 乙项
答案：B
解析：解析一。
---

## 本章练习

## 第2题
章末题题干？
A. 丙项
B. 丁项
答案：B
解析：解析二。
---

## 第二章 测试章二

### 学习卡片1：卡片二
这是第二张卡片的内容。
**讲解例题：例题二题干？**
A. 错
B. 对
C. 错二
D. 错三
题型：单选
答案：B
解析：B 对。
---

## 第3题
第二题题干？
A. 戊项
B. 己项
答案：B
解析：解析三。
---

## 本章练习

## 第4题
章末题二题干？
A. 庚项
B. 辛项
答案：B
解析：解析四。
---
`;

const MULTI_MD = `# 初级

本级别题型：不定项

## 第一章 多选章

### 学习卡片1：多选卡片
多选卡片内容。

## 多第1题
多选题题干？
A. 选项甲
B. 选项乙
C. 选项丙
D. 选项丁
答案：AB
解析：选甲乙。
---
`;

/* ---------------- 启动被测模块 ---------------- */

await import('../src-web/app.js');
await waitFor(() => root.innerHTML.includes('welcome'));

/* ---------------- 测试 ---------------- */

await check('a) 错题库做对一题 -> 立即移除、数量 -1、自动进下一题', async () => {
  await importCourse(FLOW_MD);
  click('card-example'); await flush();
  pickByText('正确项'); await flush();            // 例题答对
  click(overlayAct()); await flush();             // -> 第1题

  pickByText('甲项'); await flush();              // 第1题答错
  assert.equal(overlayAct(), 'retry-same');
  click('retry-same'); await flush();
  pickByText('乙项'); await flush();              // 原地做对
  await sleep(1300);                              // 自动前进 1100ms
  assert(stem().includes('章末题题干'), '应自动进入第2题');

  pickByText('丙项'); await flush();              // 第2题答错
  click('retry-same'); await flush();
  pickByText('丁项'); await flush();
  await sleep(1300);
  assert(stem().includes('第一题题干'), 'study 结束应自动进入本章错题回顾');

  click('entry', { entry: 'wrong' }); await flush();
  assert.equal(wrongBadge(), 2, '错题库应有 2 题');
  assert(stem().includes('第一题题干'));

  pickByText('乙项'); await flush();              // 错题1做对
  assert.equal(wrongBadge(), 1, '做对一题后数量应立即 -1');
  await sleep(1300);
  assert(stem().includes('章末题题干'), '应自动进入下一道错题，不能重新显示刚做对的题');

  pickByText('丁项'); await flush();              // 错题2做对
  assert.equal(wrongBadge(), 0, '最后一题做对后错题库应清空');
  await sleep(1300);
  // 错题库清空后应自动离开错题库往下走（不再停在手点关口、也不重显刚做对的题）
  assert(!stem().includes('章末题题干'), '错题库清空后不应再显示刚做过的错题');
});

await check('b) 做完一章自动进入下一章第一张卡', async () => {
  await importCourse(FLOW_MD);
  assert(isCard() && root.innerHTML.includes('卡片一'));
  click('card-example'); await flush();
  pickByText('正确项'); await flush();
  click(overlayAct()); await flush();             // -> 第1题
  assert(stem().includes('第一题题干'));
  pickByText('乙项'); await flush();
  click(overlayAct()); await flush();             // -> 第2题
  assert(stem().includes('章末题题干'));
  pickByText('丁项'); await flush();
  click(overlayAct()); await flush();             // study 结束 -> 下一章
  assert(isCard(), '完成一章后应显示卡片视图');
  assert(root.innerHTML.includes('卡片二'), '应自动进入第二章第一张卡');
});

await check('c1) 单选点选即判', async () => {
  await importCourse(FLOW_MD);
  click('card-example'); await flush();
  pickByText('正确项'); await flush();
  assert.equal(overlayAct(), 'next-after-explain', '单选点选应立即判分并弹反馈');
});

await check('c2) 多选 4 秒计时 + 立即确认按钮', async () => {
  await importCourse(MULTI_MD);
  click('cards-done'); await flush();
  assert(stem().includes('多选题题干'));
  assert(root.innerHTML.includes('multi-confirm'), '应渲染多选立即确认按钮');

  pick('A'); await flush();
  assert.equal(overlayAct(), null, '多选点选不应立即提交');
  assert(multiTimers.length > 0, '应设置 4 秒自动提交计时器');

  const timer = multiTimers[multiTimers.length - 1];
  timer(); await flush();                          // 手动触发 4 秒计时
  assert(overlayAct() !== null, '4 秒后应自动提交并弹反馈');

  // 立即确认按钮
  await importCourse(MULTI_MD);
  click('cards-done'); await flush();
  pick('A'); await flush();
  click('submit-answer'); await flush();
  assert(overlayAct() !== null, '点立即确认应立即提交');
});

await check('c3) 例题显式题型/答案决定单多选（不靠猜）', async () => {
  const { parseCardExample } = await import('../src-web/engine.js');
  const single = { id: 'c1', content: '**讲解例题：单选？**\nA. a\nB. b\nC. c\n题型：单选\n答案：B\n解析：选B。\n---' };
  const multi = { id: 'c2', content: '**讲解例题：多选？**\nA. a\nB. b\nC. c\nD. d\n题型：不定项\n答案：AB\n解析：选AB。\n---' };
  assert.equal(parseCardExample(single).subtype, 'single');
  assert.equal(parseCardExample(multi).subtype, 'multi');
  // 缺显式答案必须报错，不再猜
  const noAnswer = { id: 'c3', content: '**讲解例题：单选？**\nA. a\nB. b\n题型：单选\n解析：故选B。\n---' };
  assert.throws(() => parseCardExample(noAnswer), /答案/);
});

await check('d1) 无 AI Key 的主观题不判错', async () => {
  const { evaluateAnswer } = await import('../src-web/engine.js');
  const q = { type: 'short', content: '简答？', criteria: '要点', answer: '', options: [] };
  const r = await evaluateAnswer(q, '我的答案', { apiKey: '' });
  assert.equal(r.error, 'NO_API_KEY');
  assert.equal(r.correct, false);
});

await check('d2) 有 Key 判分走正确的 base/model', async () => {
  const { evaluateAnswer } = await import('../src-web/engine.js');
  const q = { type: 'short', content: '简答？', criteria: '要点', answer: '', options: [] };
  fetchCalls.length = 0;
  fetchImpl = async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: '{"total":100,"score":100,"full":true,"points":[],"feedback":"ok"}' } }] }),
  });
  const r = await evaluateAnswer(q, '答案', {
    apiKey: 'sk-x', apiBase: 'https://example.com/v1/', model: 'my-model',
  });
  assert.equal(r.correct, true);
  assert(fetchCalls[0].url.includes('https://example.com/v1/chat/completions'), 'base 应去掉尾斜杠并拼对路径');
  assert.equal(JSON.parse(fetchCalls[0].opts.body).model, 'my-model', 'model 应透传');
  assert(fetchCalls[0].opts.headers.Authorization.includes('sk-x'), 'Key 应放进 Authorization');
});

await check('e) 换课程 / 刷新后 API Key 仍在', async () => {
  const { writeGlobalSettings, readGlobalSettings } = await import('../src-web/fsstore.js');
  writeGlobalSettings({ apiKey: 'sk-persist', apiBase: 'https://x/v1', model: 'm', provider: 'custom' });
  assert.equal(readGlobalSettings().apiKey, 'sk-persist');
  ls.set('xuexi-system-state-v1:courseA', JSON.stringify({ settings: { apiKey: 'old' } }));
  assert.equal(readGlobalSettings().apiKey, 'sk-persist', '课程进度不应覆盖全局 Key');

  els['set-key'].value = 'sk-from-ui';
  els['set-base'].value = 'https://b/v1';
  els['set-model'].value = 'm2';
  els['set-provider'].value = 'custom';
  els['set-model-pick'].value = '__custom__';
  click('save-settings'); await flush();
  assert.equal(readGlobalSettings().apiKey, 'sk-from-ui', '设置保存应写全局 localStorage');
});

await check('f) 反馈浮层点任意处前进、答错原地重做', async () => {
  await importCourse(FLOW_MD);
  click('card-example'); await flush();
  pickByText('正确项'); await flush();             // 例题答对
  click(overlayAct()); await flush();              // -> 第1题
  assert(stem().includes('第一题题干'));

  pickByText('甲项'); await flush();               // 第1题答错
  assert.equal(overlayAct(), 'retry-same');
  click(overlayAct()); await flush();
  assert(stem().includes('第一题题干'), '答错后应原地重做同一题');

  pickByText('乙项'); await flush();               // 第1题答对（首次）
  assert.equal(overlayAct(), 'next-after-explain');
  click(overlayAct()); await flush();
  assert(stem().includes('章末题题干'), '点浮层任意处应前进到下一题');
});

await check('g) 题库怪题已清理', async () => {
  for (const f of ['生物化学_完整课程.md', '中级.md', '高级.md']) {
    const txt = fs.readFileSync(path.join(BANK, f), 'utf8');
    assert(!txt.includes('"some（-some）"含义是'), f + ' 仍有 -some 词根怪题');
    assert(!txt.includes('"ribo-"意为核糖'), f + ' 仍有 ribo- 词根怪题');
    assert(!txt.includes('"apo-"（如 apoprotein）的含义是'), f + ' 仍有 apo- 词根怪题');
  }
  const full = fs.readFileSync(path.join(BANK, '生物化学_完整课程.md'), 'utf8');
  assert(full.includes('核糖体、核小体、染色体在化学组成上的共同点是'), '新替换题应存在');
  assert(full.includes('脱辅基蛋白（apoprotein）指的是'), '新替换例题应存在');
});

/* ================= G5：内容契约断言（合规通过 + 违规必被拦） ================= */

const { parseCourse: parseStrict, CourseFormatError } = await import('../src-web/parser.js');
const { DEMO_MARKDOWN: GOLDEN } = await import('../src-web/demo-content.js');

await check('g1) 黄金 demo 通过严格 parseCourse（G2+G3+G4）', async () => {
  const c = parseStrict(GOLDEN);
  assert.equal(c.levels.length, 3);
  // 新规格：每级 2 章 × 3 卡 × 2 题 + 6 章末 + 3 期末 = 21 题
  for (const lv of c.levels) {
    assert.equal(lv.questions.length, 21, lv.id + ' 题数');
    assert.equal(lv.cards.length, 6, lv.id + ' 卡片数');
    assert.equal(lv.questions.filter((q) => q.sectionType === 'final').length, 3, lv.id + ' 期末题');
  }
});

// 反向用例：每个已从宽改为严的容错点都必须抛 CourseFormatError
const baseQ = (extra = '') => `# 初级\n\n本级别题型：单选\n\n## 第1章 测试\n\n## 第1题\n题干？\nA. 甲\nB. 乙\n答案：B\n解析：因为乙。\n${extra}`;
const mustReject = (name, md, pattern) => check(name, async () => {
  assert.throws(() => parseStrict(md), (e) => e.name === 'CourseFormatError' && (!pattern || pattern.test(e.message)));
});

await mustReject('g2) 缺题型声明 → 报错', '# 初级\n\n## 第1章 测试\n\n## 第1题\n题干？\nA. 甲\nB. 乙\n答案：B\n解析：因为。\n', /题型声明/);
await mustReject('g3) 级别别名（入门级）→ 报错', '# 入门级\n\n本级别题型：单选\n\n## 第1章 测试\n\n## 第1题\n题干？\nA. 甲\nB. 乙\n答案：B\n解析：因为。\n', /级别/);
await mustReject('g4) 跳级（初级→高级）→ 报错', '# 初级\n\n本级别题型：单选\n\n## 第1章 测试\n\n## 第1题\n题干？\nA. 甲\nB. 乙\n答案：B\n解析：因为。\n---\n\n# 高级\n\n本级别题型：单选\n\n## 第1章 测试\n\n## 第1题\n题干？\nA. 甲\nB. 乙\n答案：B\n解析：因为。\n', /级别/);
await mustReject('g5) 答案带杂字符 → 报错', baseQ().replace('答案：B', '答案：B（选B，因为A错）'), /纯 A-F|答案/);
await mustReject('g6) 答案续行 → 报错', '# 初级\n\n本级别题型：单选\n\n## 第1章 测试\n\n## 第1题\n题干？\nA. 甲\nB. 乙\n答案：B\n续行答案。\n解析：因为。\n', /续行/);
await mustReject('g7) 题型声明不含题目题型 → 报错', '# 初级\n\n本级别题型：填空\n\n## 第1章 测试\n\n## 第1题\n题干？\nA. 甲\nB. 乙\n答案：B\n解析：因为。\n', /声明/);
await mustReject('g8) 单选答案多字母 → 报错', baseQ().replace('答案：B', '答案：AB'), /恰好 1/);
await mustReject('g9) 问第N题废弃前缀 → 报错', '# 初级\n\n本级别题型：简答\n\n## 第1章 测试\n\n## 问第1题\n题干？\n采分点：\n1. 要点\n解析：因为。\n', /问/);
await mustReject('g10) 填空空数不符 → 报错', '# 初级\n\n本级别题型：填空\n\n## 第1章 测试\n\n## 填第1题\n甲 ____ 乙 ____。\n答案：氨基酸\n评分标准：\n第1空：氨基酸算对。\n解析：因为。\n', /空位/);
await mustReject('g11) 来源内嵌在解析 → 报错', baseQ().replace('解析：因为乙。', '解析：因为乙。〔来源：第一节〕'), /来源|字段/);
await mustReject('g12) 卡片标题非「学习卡片N：」→ 报错', '# 初级\n\n本级别题型：单选\n\n## 第1章 测试\n\n### 卡片1：错误的标题\n内容。\n', /学习卡片/);

// g13 需要例题语境，单独写
await check('g13) 例题缺显式题型/答案 → parseCardExample 报错', async () => {
  const { parseCardExample } = await import('../src-web/engine.js');
  const bad = { id: 'c', content: '**讲解例题：单选？**\nA. a\nB. b\n题型：单选\n解析：故选B。' };
  assert.throws(() => parseCardExample(bad), /答案/);
});

await check('g14) 空壳内容（0 卡 0 题）→ 报错', async () => {
  assert.throws(() => parseStrict('# 初级\n\n本级别题型：单选\n\n## 全书概览\n只有概览没有题。\n'), /0 张卡片|空壳|解析结果为空/);
});

/* ================= BUG 回归：例题必做 + 大检测守卫标题 ================= */

await check('h1) 有例题的卡片不出现「跳过，直接做题」按钮', async () => {
  await importCourse(FLOW_MD);
  // FLOW_MD 第一张卡有讲解例题；卡片视图里只应能「做本卡例题」，不应有跳过
  assert(!root.innerHTML.includes('跳过，直接做题'), '有例题时不应出现跳过按钮');
  assert(root.innerHTML.includes('做本卡例题'), '应出现做本卡例题按钮');
});

await check('h2) 未解锁大检测时点入口，顶栏不应显示「大检测」', async () => {
  await importCourse(FLOW_MD);
  // 全新课程：前面没做完，大检测未解锁
  const grandBtn = root.innerHTML.match(/data-act="entry" data-entry="grand"/);
  assert(grandBtn, '应有大检测入口');
  click('entry', { entry: 'grand' }); await flush();
  const label = root.innerHTML.match(/class="stage-label">([^<]*)</);
  assert(label, '应渲染阶段标签');
  assert(!/大检测/.test(label[1]), '守卫拦住后顶栏不应仍显示大检测，实际=' + label[1]);
});

console.log(`\n========== 汇总: ${pass} PASS / ${fail} FAIL ==========`);
process.exit(fail ? 1 : 0);
