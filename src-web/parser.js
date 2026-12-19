/**
 * 学习系统内容解析器（严格版 · 题库格式契约 v1.1）
 *
 * 职责：把符合《题库格式契约 v1.1》的 Markdown 解析为课程结构。
 * 原则：零兜底——不猜、不补、不静默。任何契约违反都抛 CourseFormatError，
 *       携带精确位置（课程/级别/卡片/题号/字段），由 UI 显示"课程数据损坏"。
 *
 * parseCourse 同时是生产端"往返校验"和软件端 G2/G3 的同一个入口：
 * 合规样例通过它 = 契约可满足；违规样例通过它 = 契约失守（必须抛错）。
 */

/** 契约违反错误，携带可定位位置 */
export class CourseFormatError extends Error {
  constructor(message, loc = '') {
    super(loc ? `${loc}：${message}` : message);
    this.name = 'CourseFormatError';
    this.loc = loc;
  }
}

export const LEVELS = [
  { id: 'primary', name: '初级', desc: '小白入门 · 建立全书框架' },
  { id: 'intermediate', name: '中级', desc: '应用级 · 掌握全部主要内容' },
  { id: 'advanced', name: '高级', desc: '精通级 · 打通逻辑与迁移' },
];

const LEVEL_ID_BY_NAME = { 初级: 'primary', 中级: 'intermediate', 高级: 'advanced' };
const LEVEL_RANK = { primary: 0, intermediate: 1, advanced: 2 };

export const TYPE_NAME = {
  single: '单选题',
  multi: '不定项',
  fill: '填空题',
  short: '简答题',
  essay: '论述题',
  term: '名词解释',
};

/** 题目前缀 → {kind, idPrefix, subtype}。前缀决定题型，不靠答案字母数猜。 */
const PREFIX_MAP = {
  '': { kind: 'choice', idPrefix: 'choice', subtype: 'single' },
  多: { kind: 'choice', idPrefix: 'multiChoice', subtype: 'multi' },
  填: { kind: 'fill', idPrefix: 'fill', subtype: null },
  简: { kind: 'short', idPrefix: 'short', subtype: null },
  论: { kind: 'essay', idPrefix: 'essay', subtype: null },
  名: { kind: 'term', idPrefix: 'term', subtype: null },
};

/** 数出题干里的空位数：契约只认 ____（≥4 个连续半角下划线） */
export function countBlanks(content) {
  const text = String(content || '');
  return (text.match(/_{4,}/g) || []).length;
}

/**
 * 题型声明行 → 内部题型集合。
 * 合法值固定：单选/不定项/填空/简答/论述/名词解释；别名一律报错。
 */
export function parseDeclaredTypes(line, loc = '') {
  if (!line) return null;
  const text = String(line).replace(/^.*?[：:]/, '');
  if (/(多选|选择|问答|名词)(?!解释)/.test(text)) {
    throw new CourseFormatError(`题型声明含已废弃别名（合法值：单选/不定项/填空/简答/论述/名词解释）：${line}`, loc);
  }
  const map = [
    [/^单选$/, 'single'],
    [/^不定项$/, 'multi'],
    [/^填空$/, 'fill'],
    [/^简答$/, 'short'],
    [/^论述$/, 'essay'],
    [/^名词解释$/, 'term'],
  ];
  const set = new Set();
  for (const part of text.split('+').map((s) => s.trim()).filter(Boolean)) {
    const hit = map.find(([re]) => re.test(part));
    if (!hit) throw new CourseFormatError(`题型声明含非法值：${part}`, loc);
    set.add(hit[1]);
  }
  return set.size ? set : null;
}

/** 级别标题严格只认 初级/中级/高级（无别名、无后缀） */
function levelIdFromTitle(title, loc) {
  const t = String(title).trim();
  const id = LEVEL_ID_BY_NAME[t];
  if (!id) return null; // 非级别标题 → 交给调用方当文档标题处理
  return id;
}

/** section 关键词表（写死）；不匹配返回 null */
function sectionTypeFromTitle(title) {
  const t = String(title);
  if (/第\s*\d+\s*章|第\s*[一二三四五六七八九十百]+\s*章/.test(t)) return 'chapter';
  if (/章末|本章练习/.test(t)) return 'chapterEnd';
  if (/期中/.test(t)) return 'midterm';
  if (/期末/.test(t)) return 'final';
  if (/综合/.test(t)) return 'comprehensive';
  if (/全书概览|概览|目录|总览/.test(t)) return 'overview';
  if (/逻辑讲解|逻辑体系|全书逻辑/.test(t)) return 'logic';
  return null;
}

/**
 * 题目标题严格匹配 `^(多|填|简|论|名)?第(\d+)题`（前缀+第+阿拉伯数字+题）。
 * `问第N题` 命中"废弃别名"报错；其它不匹配返回 null。
 */
function questionHeader(title, loc) {
  const t = String(title).trim();
  const m = t.match(/^(多|填|简|论|名|问)?第\s*(\d+)\s*题$/);
  if (!m) return null;
  if (m[1] === '问') throw new CourseFormatError('题目前缀「问」已废弃，请改用「简」或「论」', loc);
  const spec = PREFIX_MAP[m[1] || ''];
  return { ...spec, prefix: m[1] || '', number: parseInt(m[2], 10) };
}

function cleanTitle(raw) {
  return String(raw).replace(/^#{1,6}\s*/, '').replace(/\*\*/g, '').trim();
}

/** 严格字段解析：字段前缀（全角冒号）、选项位置、答案单行、顺序 */
function splitFields(lines, loc) {
  let contentLines = [];
  const options = [];
  let answer = '';
  let criteriaLines = [];
  let explanationLines = [];
  let source = '';
  let currentField = null;
  const seen = [];
  const ORDER = { answer: 0, criteria: 1, explanation: 2, source: 3 };

  for (const raw of lines) {
    const line = String(raw).trim();
    if (!line) continue;

    // 契约 §4.5：来源必须独立成行；内嵌 〔来源：…〕/[来源：…] 一律报错
    if (/[〔\[]来源[：:]/.test(line)) {
      throw new CourseFormatError(`来源内嵌在正文/解析里（如〔来源：…〕），请改为独立「来源：」行：${line}`, loc);
    }

    let field = null;
    let value = '';
    if (/^答案：/.test(line)) { field = 'answer'; value = line.slice(3).trim(); }
    else if (/^评分标准：/.test(line)) { field = 'criteria'; value = line.slice(5).trim(); }
    else if (/^采分点：/.test(line)) { field = 'criteria'; value = line.slice(4).trim(); }
    else if (/^解析：/.test(line)) { field = 'explanation'; value = line.slice(3).trim(); }
    else if (/^来源：/.test(line)) { field = 'source'; value = line.slice(3).trim(); }
    else if (/^(答案|评分标准|采分点|解析|来源)[:：]/.test(line)) {
      throw new CourseFormatError(`字段行必须用中文全角冒号：${line}`, loc);
    }

    if (field) {
      if (seen.length && ORDER[field] < Math.max(...seen.map((f) => ORDER[f]))) {
        throw new CourseFormatError(`字段顺序错误（应为 答案→评分标准/采分点→解析→来源）：${line}`, loc);
      }
      seen.push(field);
      currentField = field;
      if (field === 'answer') {
        if (!value) throw new CourseFormatError('答案不能为空', loc);
        answer = value;
      } else if (field === 'criteria') {
        criteriaLines = value ? [value] : [];
      } else if (field === 'explanation') {
        explanationLines = value ? [value] : [];
      } else if (field === 'source') {
        if (!value) throw new CourseFormatError('来源行不能为空', loc);
        source = value;
      }
      continue;
    }

    const opt = line.match(/^([A-F])[.．、)）]\s*(.*)$/);
    if (opt) {
      if (currentField !== null) throw new CourseFormatError(`选项必须写在字段行之前：${line}`, loc);
      options.push({ label: opt[1], text: opt[2].trim() });
      continue;
    }

    if (currentField === 'criteria') criteriaLines.push(line);
    else if (currentField === 'explanation') explanationLines.push(line);
    else if (currentField === 'answer') throw new CourseFormatError(`答案必须单行，出现续行：${line}`, loc);
    else if (currentField === 'source') throw new CourseFormatError(`来源必须单行：${line}`, loc);
    else contentLines.push(line);
  }

  return {
    content: contentLines.join('\n').trim(),
    options,
    answer,
    criteria: criteriaLines.join('\n').trim(),
    explanation: explanationLines.join('\n').trim(),
    source,
  };
}

function finalizeQuestion(q, section, card, level, usedIds, courseTitle) {
  const id = `${level.id}-${q.idPrefix}-${q.number}`;
  const loc = `${courseTitle || '课程'} / ${level.name} / 第${q.number}题`;
  if (usedIds.has(id)) throw new CourseFormatError(`题目 ID 重复（前缀与题号冲突）：${id}`, loc);
  usedIds.add(id);

  return {
    id,
    levelId: level.id,
    sectionId: section ? section.id : null,
    sectionType: section ? section.type : 'other',
    cardId: card ? card.id : null,
    number: q.number,
    type: q.kind,
    subtype: q.subtype,
    typeName: q.kind === 'choice' ? (q.subtype === 'multi' ? '不定项' : '单选') : TYPE_NAME[q.kind],
    title: `第${q.number}题`,
    content: q.content,
    options: q.options,
    answer: q.answer,
    criteria: q.criteria,
    explanation: q.explanation,
    source: q.source,
    rawKind: q.prefix,
  };
}

/** G3 结构断言：禁止"结构合法但内容违规" */
function assertCourseContract(course) {
  if (!course.levels.length) throw new CourseFormatError('没有任何级别（缺少 # 初级/# 中级/# 高级）');

  let totalCards = 0;
  let totalQuestions = 0;

  course.levels.forEach((lv, i) => {
    const expected = ['primary', 'intermediate', 'advanced'][i];
    if (lv.id !== expected) {
      throw new CourseFormatError(`级别顺序/组成错误：第 ${i + 1} 个级别应为 ${expected}，实际 ${lv.id}（不允许跳级、重复、倒序）`);
    }
    if (!lv.declaredTypes || !lv.declaredTypes.size) {
      throw new CourseFormatError(`级别缺少题型声明行（本级别题型：…）`, lv.name);
    }

    for (const q of lv.questions) {
      const loc = `${lv.name} / 第${q.number}题`;
      totalQuestions++;
      if (!q.content) throw new CourseFormatError('题干为空', loc);
      if (!q.explanation) throw new CourseFormatError('缺解析', loc);

      const key = q.type === 'choice' ? q.subtype : q.type;
      if (!lv.declaredTypes.has(key)) throw new CourseFormatError(`题型「${TYPE_NAME[key] || key}」不在本级别题型声明内`, loc);

      if (q.type === 'choice') {
        if (!q.options.length) throw new CourseFormatError('选择题无选项', loc);
        q.options.forEach((o, idx) => {
          if (o.label !== String.fromCharCode(65 + idx)) throw new CourseFormatError(`选项必须从 A 起连续编号（第 ${idx + 1} 项应为 ${String.fromCharCode(65 + idx)}）`, loc);
        });
        if (!/^[A-F]+$/.test(q.answer)) throw new CourseFormatError(`选择题答案必须是纯 A-F 大写字母，实际：${q.answer}`, loc);
        const labels = q.options.map((o) => o.label);
        for (const ch of q.answer) {
          if (!labels.includes(ch)) throw new CourseFormatError(`答案字母 ${ch} 不在选项范围内`, loc);
        }
        if (q.subtype === 'single' && q.answer.length !== 1) throw new CourseFormatError(`单选题答案必须恰好 1 个字母，实际 ${q.answer}`, loc);
        if (q.subtype === 'multi' && q.answer.length < 2) throw new CourseFormatError(`不定项答案必须 ≥2 个字母，实际 ${q.answer}`, loc);
      }

      if (q.type === 'fill') {
        const n = countBlanks(q.content);
        if (n < 1) throw new CourseFormatError('填空题题干缺 ____ 空标记', loc);
        if (!q.answer) throw new CourseFormatError('填空题缺答案行（单空也必须写）', loc);
        const parts = q.answer.split('；').filter((s) => s.trim());
        if (parts.length !== n) throw new CourseFormatError(`填空空位数不符：题干 ${n} 空，答案 ${parts.length} 项`, loc);
        const marks = (q.criteria.match(/第[一二三四五六七八九十\d]+空/g) || []).length;
        if (marks !== n) throw new CourseFormatError(`填空空位数不符：题干 ${n} 空，评分标准 ${marks} 处「第N空」标注`, loc);
      }

      if (['short', 'essay', 'term'].includes(q.type) && !q.criteria) {
        throw new CourseFormatError('主观题缺采分点', loc);
      }
    }

    for (const card of lv.cards) {
      totalCards++;
      if (!card.title) throw new CourseFormatError('学习卡片缺标题', `${lv.name} / ${card.id}`);
      // 例题若在卡片内，必须显式合法（G4 前移到此，避免渲染期才炸）
      if (hasCardExample(card)) parseCardExample(card);
    }
  });

  if (totalCards === 0 && totalQuestions === 0) {
    throw new CourseFormatError('解析结果为空壳（0 张卡片且 0 道题）');
  }
}

export function parseCourse(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  const course = { title: '', levels: [], hasMidterm: false };
  let level = null;
  let section = null;
  let card = null;
  let question = null;
  let docTitle = '';
  let docTitleSeen = false;
  let lastLevelRank = -1;
  const usedIds = new Set();

  const flushQuestion = () => {
    if (!question) return;
    if (!level) throw new CourseFormatError('题目出现在任何级别之前', `第${question.number}题`);
    const parsed = splitFields(question.lines, `第${question.number}题`);
    const finalQ = finalizeQuestion({ ...question, ...parsed }, section, card, level, usedIds, course.title);
    level.questions.push(finalQ);
    if (section) section.questionIds.push(finalQ.id);
    if (card) card.questionIds.push(finalQ.id);
    question = null;
  };

  const flushCard = () => {
    if (card) {
      card.content = card.lines.join('\n').trim();
      delete card.lines;
      level.cards.push(card);
      if (section) section.cardIds.push(card.id);
    }
    card = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (/^#\s+/.test(rawLine)) {
      flushQuestion();
      flushCard();
      const title = cleanTitle(rawLine);
      const id = levelIdFromTitle(title, title);
      if (id) {
        const rank = LEVEL_RANK[id];
        if (rank <= lastLevelRank) {
          throw new CourseFormatError(`级别重复或顺序错误：# ${title}`, title);
        }
        lastLevelRank = rank;
        level = {
          id,
          name: LEVELS.find((l) => l.id === id).name,
          declaredTypes: null,
          introLines: [],
          sections: [],
          cards: [],
          questions: [],
        };
        course.levels.push(level);
        section = null;
      } else {
        if (docTitleSeen) throw new CourseFormatError(`出现第二个非级别一级标题：# ${title}`, title);
        if (level) throw new CourseFormatError(`文档标题必须写在所有级别之前：# ${title}`, title);
        docTitle = title;
        docTitleSeen = true;
      }
      continue;
    }

    if (/^###\s+/.test(rawLine)) {
      flushQuestion();
      flushCard(); // 先落上一张卡，使本 section 的计数更新
      const rawTitle = cleanTitle(rawLine);
      const m = rawTitle.match(/^学习卡片(\d+)：(.+)$/);
      if (!m) throw new CourseFormatError(`三级标题必须是「### 学习卡片N：标题」（中文全角冒号）：${rawTitle}`, rawTitle);
      if (!level) throw new CourseFormatError('学习卡片出现在任何级别之前', rawTitle);
      const n = parseInt(m[1], 10);
      // 换章重置：按 section 内连续编号（section 为 null 时按级别内计数）
      const countInSection = section ? section.cardIds.length : level.cards.filter((c) => c.sectionId === null).length;
      if (n !== countInSection + 1) {
        throw new CourseFormatError(`卡片编号必须在本章内从 1 连续（本章应为 ${countInSection + 1}，实际 ${n}）`, rawTitle);
      }
      card = {
        id: `${level.id}-card-${level.cards.length + 1}`,
        levelId: level.id,
        sectionId: section ? section.id : null,
        title: m[2].trim(),
        lines: [],
        content: '',
        questionIds: [],
      };
      continue;
    }

    if (/^##\s+/.test(rawLine)) {
      flushQuestion();
      const title = cleanTitle(rawLine);
      const h = questionHeader(title, title);
      if (h && level) {
        question = { ...h, lines: [] };
      } else if (h && !level) {
        throw new CourseFormatError('题目出现在任何级别之前', title);
      } else {
        flushCard();
        const type = sectionTypeFromTitle(title);
        if (!type) {
          throw new CourseFormatError(`二级标题既不是合法题目也不是已知 section 关键词：${title}`, title);
        }
        if (type === 'midterm') course.hasMidterm = true;
        section = {
          id: `${level ? level.id : 'x'}-sec-${level ? level.sections.length + 1 : 1}`,
          levelId: level ? level.id : null,
          type,
          title,
          lines: [],
          cardIds: [],
          questionIds: [],
        };
        if (level) level.sections.push(section);
      }
      continue;
    }

    if (line === '---') {
      flushQuestion();
      continue;
    }

    if (/^本级别题型[：:]/.test(line)) {
      if (!level) throw new CourseFormatError('题型声明必须写在级别内', line);
      if (level.declaredTypes) throw new CourseFormatError('每级别只能有一行题型声明', line);
      if (question) throw new CourseFormatError('题型声明必须写在题目之前的级别开头', line);
      level.declaredTypes = parseDeclaredTypes(line, line);
      continue;
    }

    if (question) question.lines.push(rawLine);
    else if (card) card.lines.push(rawLine);
    else if (section) section.lines.push(rawLine);
    else if (level) level.introLines.push(rawLine);
  }

  flushQuestion();
  flushCard();
  course.title = docTitle || '我的课程';

  assertCourseContract(course);
  return course;
}

export function allQuestions(course) {
  return course.levels.flatMap((l) => l.questions);
}

export function findQuestion(course, id) {
  for (const level of course.levels) {
    const q = level.questions.find((x) => x.id === id);
    if (q) return q;
  }
  // 讲解例题也作为可作答题目（大检测/终极检测要用），id 形如 <cardId>-example
  if (typeof id === 'string' && id.endsWith('-example')) {
    for (const level of course.levels) {
      for (const card of level.cards) {
        if (card.id + '-example' === id && hasCardExample(card)) return parseCardExample(card);
      }
    }
  }
  return null;
}

/* ---------------- 卡片例题：严格解析（删除正则猜答案） ---------------- */

export function hasCardExample(card) {
  return !!card && String(card.content || '').includes('**讲解例题：');
}

/**
 * 从卡片正文解析例题块。格式由契约 §5 钉死，缺字段即抛错，不猜。
 * 返回与正式题同构对象，供 UI 复用作答/判分流程。
 */
export function parseCardExample(card) {
  if (!hasCardExample(card)) return null;
  const content = String(card.content || '');
  const lines = content.split('\n');
  const startIdx = lines.findIndex((l) => l.includes('**讲解例题：'));
  const first = lines[startIdx].trim();
  const m = first.match(/\*\*讲解例题：(.+?)\*\*\s*$/);
  if (!m) throw new CourseFormatError('例题题干必须用 **讲解例题：题干** 格式（题干后紧跟 **）', `${card.id} 例题`);
  const stem = m[1].trim();
  if (!stem) throw new CourseFormatError('例题题干为空', `${card.id} 例题`);

  const rest = lines.slice(startIdx + 1);
  const options = [];
  let typeLine = '';
  let answer = '';
  let explanation = '';
  let source = '';
  let field = null;
  for (const raw of rest) {
    const line = String(raw).trim();
    if (!line) continue;
    if (line === '---') break;
    if (/^题型：/.test(line)) { typeLine = line.slice(3).trim(); field = 'type'; continue; }
    if (/^答案：/.test(line)) { answer = line.slice(3).trim(); field = 'answer'; continue; }
    if (/^解析：/.test(line)) { explanation = line.slice(3).trim(); field = 'explanation'; continue; }
    if (/^来源：/.test(line)) { source = line.slice(3).trim(); field = 'source'; continue; }
    const opt = line.match(/^([A-F])[.．、)）]\s*(.*)$/);
    if (opt) {
      if (field !== null) throw new CourseFormatError('例题选项必须写在字段行之前', `${card.id} 例题`);
      options.push({ label: opt[1], text: opt[2].trim() });
      continue;
    }
    if (field === 'explanation') explanation += '\n' + line;
    else throw new CourseFormatError(`例题块内无法识别或字段续行的内容：${line}`, `${card.id} 例题`);
  }

  if (typeLine !== '单选' && typeLine !== '不定项') throw new CourseFormatError('例题缺「题型：单选」或「题型：不定项」', `${card.id} 例题`);
  if (!/^[A-F]+$/.test(answer)) throw new CourseFormatError(`例题答案必须是纯 A-F 字母，实际：${answer}`, `${card.id} 例题`);
  if (!explanation) throw new CourseFormatError('例题缺解析', `${card.id} 例题`);
  if (!options.length) throw new CourseFormatError('例题无选项', `${card.id} 例题`);

  const subtype = typeLine === '单选' ? 'single' : 'multi';
  if (subtype === 'single' && answer.length !== 1) throw new CourseFormatError(`单选例题答案必须恰好 1 个字母，实际 ${answer}`, `${card.id} 例题`);
  if (subtype === 'multi' && answer.length < 2) throw new CourseFormatError(`不定项例题答案必须 ≥2 个字母，实际 ${answer}`, `${card.id} 例题`);
  const labels = options.map((o) => o.label);
  options.forEach((o, idx) => {
    if (o.label !== String.fromCharCode(65 + idx)) throw new CourseFormatError('例题选项必须从 A 起连续', `${card.id} 例题`);
  });
  for (const ch of answer) {
    if (!labels.includes(ch)) throw new CourseFormatError(`例题答案字母 ${ch} 不在选项范围内`, `${card.id} 例题`);
  }

  return {
    id: `${card.id}-example`,
    isExample: true,
    cardId: card.id,
    levelId: card.levelId,
    sectionId: card.sectionId,
    type: 'choice',
    subtype,
    typeName: subtype === 'multi' ? '例题·不定项' : '例题·单选',
    content: stem,
    options,
    answer,
    criteria: explanation,
    explanation,
    source,
    number: 0,
  };
}
