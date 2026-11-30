/**
 * 学习系统内容解析器
 * 把按「Prompt文档.md」生成的标准 Markdown 解析为课程结构。
 * 严格按格式解析：# 级别 / ## 章节或题目 / ### 学习卡片 / --- 题目分隔。
 */

export const LEVELS = [
  { id: 'primary', name: '初级', desc: '小白入门 · 建立全书框架' },
  { id: 'intermediate', name: '中级', desc: '应用级 · 掌握全部主要内容' },
  { id: 'advanced', name: '高级', desc: '精通级 · 打通逻辑与迁移' },
];

const TYPE_NAME = {
  single: '单选题',
  multi: '不定项',
  fill: '填空题',
  short: '简答题',
  essay: '论述题',
  term: '名词解释',
};

export { TYPE_NAME };

/**
 * 数出题干里的空位数。
 * 兼容 ____（4 个及以上半角下划线）、＿＿＿＿（全角下划线）、
 * [ ] / ［ ］ /（ ）/ ( ) / 【 】 这类括号空。
 * 括号空先整体替换掉，避免 [____] 里的下划线被重复计数。
 */
export function countBlanks(content) {
  const text = String(content || '');
  const bracketRe = /[\[［（(【]\s*(?:[＿_]{2,}|\s+)\s*[\]］）)】]/g;
  const brackets = text.match(bracketRe) || [];
  const rest = text.replace(bracketRe, ' ');
  const underscores = rest.match(/(?:_{4,}|＿{2,})/g) || [];
  return brackets.length + underscores.length;
}

/** 把「本级别题型」声明文本映射为内部题型集合 */
export function parseDeclaredTypes(line) {
  if (!line) return null;
  const text = line.replace(/^.*?[：:]/, '');
  const map = [
    [/不定项|多选/, 'multi'],
    [/单选|选择/, 'single'],
    [/填空/, 'fill'],
    [/论述/, 'essay'],
    [/简答|问答/, 'short'],
    [/名词解释|名词/, 'term'],
  ];
  const set = new Set();
  for (const [re, type] of map) if (re.test(text)) set.add(type);
  return set.size ? set : null;
}

function levelIdFromTitle(title) {
  // 只认以级别名开头的标题，避免「从零到精通」这类文档标题被误判
  const t = String(title).replace(/^第\s*[一二三123]\s*级\s*/, '').trim();
  const m = t.match(/^(初级|低级|入门级|中级|应用级|高级|精通级)(?=$|[\s：:·\-—、])/);
  if (!m) return null;
  if (/初级|低级|入门/.test(m[1])) return 'primary';
  if (/中级|应用/.test(m[1])) return 'intermediate';
  return 'advanced';
}

function sectionTypeFromTitle(title) {
  if (/全书概览|概览|目录|总览/.test(title)) return 'overview';
  if (/逻辑讲解|逻辑体系|全书逻辑|从\s*0\s*到\s*1/.test(title)) return 'logic';
  if (/章末|本章练习/.test(title)) return 'chapterEnd';
  if (/期中/.test(title)) return 'midterm';
  if (/期末/.test(title)) return 'final';
  if (/综合/.test(title)) return 'comprehensive';
  if (/第\s*\d+\s*章|第\s*[一二三四五六七八九十]+\s*章/.test(title)) return 'chapter';
  return 'other';
}

/** 识别题目二级标题，返回 {prefix, number, rawPrefix} */
function questionHeader(title) {
  const m = title.match(/^(填|简|论|名|问)?第?\s*(\d+)\s*题/);
  if (!m) return null;
  const prefixMap = { '': 'choice', 填: 'fill', 简: 'short', 论: 'essay', 名: 'term', 问: 'short' };
  const kind = prefixMap[m[1] || ''] || 'choice';
  return { kind, number: parseInt(m[2], 10), prefix: m[1] || '' };
}

function cleanTitle(raw) {
  return raw.replace(/^#{1,6}\s*/, '').replace(/\*\*/g, '').trim();
}

function extractSource(text) {
  const m = text.match(/[〔\[]来源[：:]\s*([^\〕\]]+)[〕\]]/);
  return m ? m[1].trim() : '';
}

function splitFields(lines) {
  let contentLines = [];
  const options = [];
  let answer = '';
  let criteriaLines = [];
  let explanationLines = [];
  let currentField = null;

  const fieldStart = (t) =>
    /^(答案|正确答案|参考答案)[：:]/.test(t) ||
    /^评分标准[：:]/.test(t) ||
    /^采分点[：:]/.test(t) ||
    /^解析[：:]/.test(t) ||
    /^来源[：:]/.test(t);

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (fieldStart(line)) {
      if (/^(答案|正确答案|参考答案)[：:]/.test(line)) {
        answer = line.replace(/^.*?[：:]\s*/, '').trim();
        currentField = 'answer';
      } else if (/^评分标准[：:]/.test(line)) {
        criteriaLines = [line.replace(/^评分标准[：:]\s*/, '')];
        currentField = 'criteria';
      } else if (/^采分点[：:]/.test(line)) {
        criteriaLines = [line.replace(/^采分点[：:]\s*/, '')];
        currentField = 'criteria';
      } else if (/^解析[：:]/.test(line)) {
        explanationLines = [line.replace(/^解析[：:]\s*/, '')];
        currentField = 'explanation';
      } else {
        currentField = 'source';
      }
      continue;
    }

    const opt = line.match(/^([A-F])[.．、)）]\s*(.*)$/);
    if (opt && currentField === null) {
      options.push({ label: opt[1], text: opt[2].trim() });
      continue;
    }

    if (currentField === 'criteria') {
      // 采分点常分条列出，保留原行
      criteriaLines.push(line);
    } else if (currentField === 'explanation') {
      explanationLines.push(line);
    } else if (currentField === 'answer') {
      // 答案后若有续行，忽略（避免污染题干）
    } else if (currentField === 'source') {
      // 忽略
    } else {
      contentLines.push(line);
    }
  }

  const explanation = explanationLines.join('\n').trim();
  return {
    content: contentLines.join('\n').trim(),
    options,
    answer: answer.replace(/[。\s]/g, '').toUpperCase(),
    criteria: criteriaLines.join('\n').trim(),
    explanation,
    source: extractSource(explanation),
  };
}

function finalizeQuestion(q, section, card, level, existingIds) {
  let id = `${level.id}-${q.kind}-${q.number}`;
  let suffix = 2;
  while (existingIds.has(id)) id = `${level.id}-${q.kind}-${q.number}-${suffix++}`;
  existingIds.add(id);

  const type = q.kind;
  const subtype = type === 'choice' ? (q.answer.length > 1 ? 'multi' : 'single') : null;

  return {
    id,
    levelId: level.id,
    sectionId: section ? section.id : null,
    sectionType: section ? section.type : 'other',
    cardId: card ? card.id : null,
    number: q.number,
    type,
    subtype,
    typeName: type === 'choice' ? (subtype === 'multi' ? '不定项' : '单选') : TYPE_NAME[type],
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

export function parseCourse(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  const course = {
    title: '',
    levels: [],
    hasMidterm: false,
  };

  let level = null;
  let section = null;
  let card = null;
  let question = null;
  let docTitle = '';
  const existingIds = new Set();

  const flushQuestion = () => {
    if (!question) return;
    const parsed = splitFields(question.lines);
    const finalQ = finalizeQuestion(
      { ...question, ...parsed },
      section,
      card,
      level,
      existingIds
    );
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

    // 一级标题：级别边界
    if (/^#\s+/.test(rawLine)) {
      flushQuestion();
      flushCard();
      const title = cleanTitle(rawLine);
      const lid = levelIdFromTitle(title);
      if (lid) {
        // 连续的同级别标题（如正文 + 补漏文件都标"高级"）合并到同一级别，避免重复关卡
        const last = course.levels[course.levels.length - 1];
        if (last && last.id === lid) {
          level = last; // 紧接着上一个级别、且 id 相同 → 合并
        } else {
          level = {
            id: lid,
            name: LEVELS.find((l) => l.id === lid)?.name || title,
            declaredTypes: null,
            introLines: [],
            sections: [],
            cards: [],
            questions: [],
          };
          course.levels.push(level);
        }
        section = null;
        card = null;
      } else if (!docTitle) {
        docTitle = title;
      }
      continue;
    }

    // 三级标题：学习卡片（只把"学习卡片N："开头的识别为卡片）
    if (/^###\s+/.test(rawLine)) {
      flushQuestion();
      const rawTitle = cleanTitle(rawLine);
      if (!/^学习卡片\d*[：:.]/.test(rawTitle)) {
        // 三级标题里的"期中/期末综合"：识别为特殊 section
        flushCard();
        const t = sectionTypeFromTitle(rawTitle);
        if (t === 'midterm' || t === 'final' || t === 'comprehensive') {
          if (t === 'midterm') course.hasMidterm = true;
          section = {
            id: `${level ? level.id : 'x'}-sec-${level ? level.sections.length + 1 : 1}`,
            levelId: level ? level.id : null,
            type: t,
            title: rawTitle,
            lines: [],
            cardIds: [],
            questionIds: [],
          };
          if (level) level.sections.push(section);
          continue;
        }
        // 其它三级标题（如"本章例题与习题"）当普通内容行处理
        if (card) card.lines.push(rawLine);
        else if (question) question.lines.push(rawLine);
        else if (section) section.lines.push(rawLine);
        else if (level) level.introLines.push(rawLine);
        continue;
      }
      flushCard(); // 关键：保存上一张卡片，否则会被覆盖丢失
      const title = rawTitle.replace(/^学习卡片\d*[：:.]?\s*/, '');
      card = {
        id: `${level ? level.id : 'x'}-card-${level ? level.cards.length + 1 : 1}`,
        levelId: level ? level.id : null,
        sectionId: section ? section.id : null,
        title,
        lines: [],
        content: '',
        questionIds: [],
      };
      continue;
    }

    // 二级标题：章节 或 题目
    if (/^##\s+/.test(rawLine)) {
      flushQuestion();
      const title = cleanTitle(rawLine);
      const h = questionHeader(title);
      if (h && level) {
        // 卡片级学习单元：题目紧跟在「学习卡片N」之后，归属于该卡片。
        // 这里刻意不 flushCard —— card 保持存活，finalizeQuestion 会把 cardId 写进题目，
        // flushQuestion 也会把题 id 追加到 card.questionIds。
        question = { ...h, lines: [] };
      } else {
        // 非题目的二级标题（章、章末练习、综合）才是卡片边界：
        // 结束上一张卡片，使其后的题目不再归属于任何卡片。
        flushCard();
        const type = sectionTypeFromTitle(title);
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

    // 独占一行的 --- 表示题目块结束
    if (line === '---') {
      flushQuestion();
      continue;
    }

    if (question) {
      question.lines.push(rawLine);
    } else if (card) {
      card.lines.push(rawLine);
    } else if (section) {
      section.lines.push(rawLine);
    } else if (level) {
      level.introLines.push(rawLine);
      const declared = parseDeclaredTypes(line);
      if (declared) level.declaredTypes = declared;
    }
  }
  flushQuestion();
  flushCard();

  course.title = docTitle || '我的课程';

  // 应用「题型声明」过滤：没声明的题型不渲染
  for (const lv of course.levels) {
    if (lv.declaredTypes && lv.declaredTypes.size) {
      lv.questions = lv.questions.filter((q) => {
        const key = q.type === 'choice' ? q.subtype : q.type;
        return lv.declaredTypes.has(key);
      });
    }
    for (const q of lv.questions) {
      if (!lv.declaredTypes) continue;
    }
  }

  // 若内容没有显式的级别标题，容错：创建一个默认级别
  if (!course.levels.length) {
    course.levels.push({
      id: 'primary',
      name: '初级',
      declaredTypes: null,
      introLines: [],
      sections: [],
      cards: [],
      questions: [],
    });
  }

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
  return null;
}
