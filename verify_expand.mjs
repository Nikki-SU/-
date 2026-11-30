import fs from 'fs';
import path from 'path';
import { parseCourse } from './parser.mjs';
import { hasCardExample, parseCardExample } from './engine.mjs';

const OUT = 'f:/workbuddy工作区/2026-11-30-00-24-25/output';
let fail = 0;
const check = (cond, msg) => { if (!cond) { fail++; console.log('  FAIL: ' + msg); } };
const key = s => String(s || '').replace(/\s+/g, '');

function numbering(questions, label) {
  for (const kind of ['choice', 'fill', 'short']) {
    const nums = questions.filter(q => q.type === kind && q.number < 100).map(q => q.number).sort((a, b) => a - b);
    const ok = nums.every((n, i) => n === i + 1);
    check(ok, `${label} ${kind} 题号不连续(1..${nums.length}): ${nums.slice(0, 12).join(',')}`);
    console.log(`    ${kind}: ${nums.length}题 ${ok ? '连续 1..' + nums.length : '不连续'}`);
  }
}

function noDupStems(questions, label) {
  const seen = new Set();
  for (const q of questions) {
    const k = key(q.content);
    check(!seen.has(k), `${label} 重复题干: ${q.content.slice(0, 40)}`);
    seen.add(k);
  }
}

function checkLevel(lv, label, expectCards) {
  check(lv.cards.length === expectCards, `${label} 卡片数=${lv.cards.length} 应为${expectCards}`);
  const byId = new Map(lv.questions.map(q => [q.id, q]));
  let minC = 99, minF = 99, minS = 99;
  let noImg = 0, noEx = 0, noEgs = 0, badBind = 0, badCriteria = 0;
  for (const c of lv.cards) {
    const cq = c.questionIds.map(id => byId.get(id)).filter(Boolean);
    const choice = cq.filter(q => q.type === 'choice').length;
    const fill = cq.filter(q => q.type === 'fill').length;
    const short = cq.filter(q => q.type === 'short').length;
    const ex = hasCardExample(c);
    const choiceTotal = choice + (ex ? 1 : 0);
    minC = Math.min(minC, choiceTotal); minF = Math.min(minF, fill); minS = Math.min(minS, short);
    check(choiceTotal >= 2, `${label} 卡「${c.title}」选择题不足: ${choiceTotal}`);
    check(fill >= 1, `${label} 卡「${c.title}」填空题不足: ${fill}`);
    check(short >= 1, `${label} 卡「${c.title}」简答题不足: ${short}`);
    if (!ex) { noEx++; check(false, `${label} 卡「${c.title}」无讲解例题`); }
    const exObj = parseCardExample(c);
    check(!!exObj && exObj.content.length > 5, `${label} 卡「${c.title}」讲解例题解析失败`);
    if (!/<img\b/.test(c.content)) { noImg++; check(false, `${label} 卡「${c.title}」无内嵌图`); }
    if (!/例子/.test(c.content)) { noEgs++; check(false, `${label} 卡「${c.title}」缺例子`); }
    for (const q of cq) {
      check(q.cardId === c.id, `${label} 绑定题 ${q.id} cardId=${q.cardId} 应为${c.id}`);
      check(q.sectionId === c.sectionId, `${label} 绑定题 ${q.id} sectionId 与卡片不一致`);
      if (exObj) check(key(q.content) !== key(exObj.content), `${label} 卡「${c.title}」习题与例题题干重复`);
      if (q.type === 'fill' || q.type === 'short') {
        const cr = String(q.criteria || '').trim();
        if (!cr || cr.length < 8 || !/[1-9一二三四五①-⑤]/.test(cr)) {
          badCriteria++;
          check(false, `${label} 题 ${q.id} 采分点不足: "${cr.slice(0, 30)}"`);
        }
      }
    }
  }
  console.log(`  [${label}] 卡${lv.cards.length} 题${lv.questions.length} 最少/卡: 选${minC} 填${minF} 简${minS}  图缺${noImg} 例题缺${noEx} 例子缺${noEgs} 采分点不足${badCriteria}`);
  const zero = lv.cards.filter(c => c.questionIds.length === 0);
  check(zero.length === 0, `${label} 零习题卡=${zero.length}`);
}

const specs = [
  ['初级.md', 'primary', 30],
  ['中级.md', 'intermediate', 32],
  ['高级.md', 'advanced', 30],
];

console.log('================ 三套分级题库 ================');
for (const [file, lid, n] of specs) {
  console.log(`\n===== ${file} =====`);
  const course = parseCourse(fs.readFileSync(path.join(OUT, file), 'utf8'));
  check(course.levels.length === 1, `${file} 关卡数=${course.levels.length}`);
  const lv = course.levels[0];
  checkLevel(lv, file, n);
  numbering(lv.questions, file);
  noDupStems(lv.questions, file);
}

console.log('\n================ 完整课程 ================');
const full = parseCourse(fs.readFileSync(path.join(OUT, '生物化学_完整课程.md'), 'utf8'));
check(full.levels.length === 3, `完整课程关卡数=${full.levels.length}`);
const names = ['初级', '中级', '高级'];
full.levels.forEach((lv, i) => {
  console.log(`\n===== 完整课程/${lv.name} =====`);
  checkLevel(lv, '完整课程/' + names[i], specs[i][2]);
  const main = lv.questions.filter(q => q.sectionType !== 'other' && q.number < 100);
  const supp = lv.questions.filter(q => q.sectionType === 'other');
  numbering(main, '完整课程/' + names[i] + '/主池');
  numbering(supp, '完整课程/' + names[i] + '/本级补漏练习');
  noDupStems(lv.questions, '完整课程/' + names[i]);
  const suppSec = lv.sections.filter(s => s.type === 'other' && /本级补漏练习/.test(s.title));
  check(suppSec.length === 1, `${names[i]} 本级补漏练习节数=${suppSec.length}`);
  console.log(`  补漏题: ${supp.length}题  综合题(101+): ${lv.questions.filter(q => q.number >= 100).length}题`);
});

console.log(`\n========== 总计失败项: ${fail} ==========`);
process.exit(fail ? 1 : 0);
