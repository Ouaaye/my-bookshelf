'use strict';

// 查重三层（9.4）：
// 1. sha256 字节哈希（消费阶段②结果，不自己算）
// 2. 归一化精确键（NFKC + 去全部标点空白 + 全半角统一）
// 3. bge 每本一次向量 + 纯 CPU 两两余弦（缓存键带模型名 + 版本 + 归一化输入）
// 只出候选清单，不决定合并或删除。同系列分卷 / 作者明显不同要显式降级。

const fs = require('fs');
const path = require('path');
const { scheduler } = require('./modelScheduler');

function normalize(s) {
  if (!s) return '';
  return String(s)
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]/gu, '') // 去全部标点、符号、空白
    .toLowerCase();
}
function fullHalf(s) {
  return String(s || '').replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
}
function titleAuthorKey(title, author) {
  return normalize(fullHalf(title || '')) + '|' + normalize(fullHalf(author || ''));
}

// 9.13.1：书名/作者第一版只从文件名解析。去扩展名、去 (z-lib.org) 类后缀、
// 去书名号与出版信息括号；作者按「书名 - 作者」/「[国]作者 书名」猜，猜不到留空。
const KNOWN_EXT_TAIL = /\.(epub|pdf|mobi|azw3|fb2|md|txt|docx|rtf|html|jpg|jpeg|png)$/i;
const SITE_DOMAIN_RE = /(?:^|[\s,;，；/()（）\[\]【】-])(?:[a-z0-9-]+\.)*(?:z[-_ ]?lib(?:rary)?|1lib|libgen|annas[-_ ]?archive)(?:\.[a-z0-9-]+)+/i;
const SITE_TOKEN_RE = /(z[-_ ]?lib(?:rary)?|zlib|1lib|libgen|annas[-_ ]?archive)/i;
const ZLIB_SUFFIX = /\s*[\(（\[【][^)\）\]】]*(z[-_ ]?lib(?:rary)?|zlib|1lib|libgen|annas[-_ ]?archive|epub|pdf|azw3|mobi)[^)\）\]】]*[\)）\]】]\s*/gi;
const BARE_SITE_SUFFIX = /\s*(?:[-–—_]\s*|\s+)(?:(?:[a-z0-9-]+\.)*(?:z[-_ ]?lib(?:rary)?|1lib|libgen|annas[-_ ]?archive)(?:\.[a-z0-9-]+)+|z[-_ ]?library)\b\s*/gi;
const PUB_BRACKET = /\s*[\(（\[【][^)\）\]】]*(?:出版社|出版|修订版|典藏版|纪念版|珍藏版|精装版|文字版|扫描版|影印版|无水印|第[0-9一二三四五六七八九十百]+版|(?:\b\d{4}\b(?:\s*[,，]\s*[^)\）\]】]{1,24})?)|^\s*\d{1,3}\s*$|^\s*(?:epub|pdf|mobi|azw3|fb2|txt|md|docx|rtf|html|new)\s*)[^)\）\]】]*[\)）\]】]\s*/gi;
const STATUS_PREFIX = /^\s*(?:已读|在读|想读)\s*[-–—_:：]\s*/;
const STATUS_BRACKET_WORD = /(?:阅读完|想阅读|阅读中|已读)/g;
const AUTHOR_TAIL_ROLE = /\s*(?:主编|著|编|绘|译|翻译)\s*$/;
const AUTHOR_LEADING_NATION = /^\s*[\[【［〔][^\[\]【】［］〔〕]{1,4}[\]】］〕]\s*/;
const AUTHOR_FORBIDDEN = /[0-9０-９]|z[-_ ]?lib|libgen|1lib|annas|版|\bnew\b/i;
const AUTHOR_CHARS_ONLY = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}A-Za-zÀ-ÖØ-öø-ÿ·・．•.,，、;；:：\s-]+$/u;
// 括注里的多人名：分隔符只认常见人名分隔（R065）。西文倒装只允许两段纯拉丁名。
const AUTHOR_SEPARATOR = /[，、,;；：:]/;
const AUTHOR_HAN_SEGMENT = /^[\p{Script=Han}·・•．－-]+$/u;
const AUTHOR_LATIN_SEGMENT = /^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'’.·\-\s]*$/;
// 「中文名（英文原名）」单层嵌套：内层只认纯拉丁人名字符，剥内层留中文名。
const AUTHOR_NESTED_SHAPE = /^([^()（）]+)[（(]([^()（）]+)[）)]$/;
const AUTHOR_NESTED_BASE = /^[\p{Script=Han}·・]{2,10}$/u;
const AUTHOR_NESTED_INNER = /^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'’.\-\s]{1,23}$/;
// 多人名段里出现这些词说明是描述/版次括注，不是人名（只用于带分隔符的候选）。
const AUTHOR_SEGMENT_STOP = /(?:简介|内容|套装|全集|系列|丛书|文库|出版|印刷|册|导读|前言|附录|插图|彩图|双语|对照|修订|典藏|珍藏|纪念|平装|精装|全新|上卷|中卷|下卷|续编|补遗|外传|前传|译注|笺注|校注|入门|教程|指南|大全|手册|读本|绘本|图鉴|百科|词典|字典|讲义|真题|试题|习题|答案|解析|题解)|\b(?:contents|index|volume|vol|edition|press|series|part|chapter|introduction|preface|appendix|notes|translated|edited|by)\b/i;
// 冒号在人名括注里极少见，多半是「主题词：副题展开」这类副标题；只有出现著/编/绘/译
// 角色词时才按人名串处理（R065 反例守卫）。
const AUTHOR_ROLE_WORD = /[著编绘译]/;
const AUTHOR_MAX_LEN = 20;
const AUTHOR_MULTI_MAX_LEN = 32;
const AUTHOR_MULTI_MAX_SEGMENTS = 5;
const AUTHOR_LATIN_FUNCTION_WORD = /^(?:the|of|and|in|on|for|with|to|a|an|by|from)$/i;
// 中文描述性子句的常见连接词/指示词：出现在人名段里即判为描述而非姓名（R065 反例守卫）。
const AUTHOR_HAN_STOP = /[的之是为与及等]|全书|本书|作者|读者/;
// 描述性子句常含动词，人名极少；只收几乎不可能出现在姓名里的高频动词字（R065 反例守卫）。
const AUTHOR_HAN_VERB_STOP = /[说讲谈看读听写做买卖吃喝玩跑走]/;
// 数量单位：必须紧跟数字或「全」才判为册数/卷次括注，避免误伤「章」等姓氏用字。
const AUTHOR_HAN_UNIT_STOP = /(?:[0-9０-９一二三四五六七八九十百千两]+|[全])[册卷辑集篇章节本部件种套]/;
// R069：卷次/序数的另一种写法「卷一」「第2册」——量词在前、序数在后，上面那条规则抓不到。
const AUTHOR_HAN_ORDINAL_STOP = /^(?:第[0-9０-９一二三四五六七八九十百千两]+[册卷辑集篇章节本部件种套]?|[册卷辑集篇章节本部件种套][0-9０-９一二三四五六七八九十百千两]+)$/;
// 多人名串里的纯汉字段：常规 2~4 字；5 字只允许出现在首位（日式/转写长名多居首），
// 且整串最多容忍一个 4 字以上的汉字段——两段四字并列多半是「拿来即用，附赠导图」这类短语。
const AUTHOR_HAN_PLAIN = /^[\p{Script=Han}]+$/u;
const AUTHOR_HAN_MULTI_MAX_PLAIN = 4;
const AUTHOR_HAN_MULTI_LEAD_MAX = 5;
const AUTHOR_HAN_MULTI_LONG_MIN = 4;
// 冒号前必须是角色标签（「译者：示例甲」），否则是「主题词：副题展开 著」这类副标题。
const AUTHOR_ROLE_LABEL_END = /(?:作者|译者|编者|绘者|主编|著|编|绘|译|翻译)\s*$/;
const CJK_CHAR = /[\u4e00-\u9fff]/;

// 双语副标题右段常以 (著者/译者括注) 收尾，这类括注不算副标题正文；
// 只去掉尾部括注，其余任何位置出现 CJK 都按「右段含 CJK」整串保留。
function rightSideHasCjk(raw) {
  const closerToOpener = { ')': '(', '）': '（', ']': '[', '】': '【' };
  let out = String(raw || '').trim();
  for (let round = 0; round < 3; round++) {
    const closer = out[out.length - 1];
    const opener = closerToOpener[closer];
    if (!opener) break;
    let depth = 0;
    let start = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i] === closer) depth++;
      else if (out[i] === opener && --depth === 0) { start = i; break; }
    }
    if (start < 0) break;
    out = out.slice(0, start).trim();
  }
  return CJK_CHAR.test(out);
}

function stripExtensionChain(raw) {
  let out = String(raw || '').trim();
  for (let i = 0; i < 3; i++) {
    const next = out.replace(KNOWN_EXT_TAIL, '');
    if (next === out) break;
    out = next.trim();
  }
  return out;
}

function stripStatusMarkers(raw) {
  let out = String(raw || '');
  out = out.replace(STATUS_PREFIX, '');
  out = out.replace(/([\[【\(（])([^\]】\)）]*)([\]】\)）])/g, (full, open, inner, close) => {
    if (!STATUS_BRACKET_WORD.test(inner)) return full;
    STATUS_BRACKET_WORD.lastIndex = 0;
    const rest = inner.replace(STATUS_BRACKET_WORD, ' ').replace(/\s+/g, ' ').trim();
    if (!rest) return ' ';
    return `${open}${rest}${close}`;
  });
  return out;
}

function stripNoiseBracketsAndSites(raw) {
  let out = String(raw || '');
  out = out.replace(/[\(（\[【]([^)\）\]】]*)[\)）\]】]/g, (full, inner) => {
    const trimmed = inner.trim();
    if (!trimmed) return ' ';
    if (SITE_TOKEN_RE.test(trimmed) || SITE_DOMAIN_RE.test(trimmed)) return ' ';
    if (KNOWN_EXT_TAIL.test(trimmed)) return ' ';
    if (/^(?:\d{4}(?:\s*[,，]\s*[^,，]{1,24})?|\d{1,3}|epub|pdf|mobi|azw3|fb2|txt|md|docx|rtf|html|new)$/i.test(trimmed)) return ' ';
    if (/^(?:第[0-9一二三四五六七八九十百]+版|修订版|典藏版|纪念版|珍藏版|精装版|文字版|扫描版|影印版|高清版|完整版|无水印)$/.test(trimmed)) return ' ';
    if (/(?:出版社|出版|修订版|典藏版|纪念版|第[0-9一二三四五六七八九十百]+版|扫描版)/.test(trimmed)) return ' ';
    return full;
  });
  out = out.replace(ZLIB_SUFFIX, ' ');
  out = out.replace(PUB_BRACKET, ' ');
  out = out.replace(BARE_SITE_SUFFIX, ' ');
  return out;
}

function stripUnmatchedBrackets(raw) {
  const pairs = [['(', ')'], ['（', '）'], ['[', ']'], ['【', '】']];
  let out = String(raw || '');
  for (const [open, close] of pairs) {
    const opens = [];
    const drop = new Set();
    for (let i = 0; i < out.length; i++) {
      if (out[i] === open) opens.push(i);
      else if (out[i] === close) {
        if (opens.length) opens.pop();
        else drop.add(i);
      }
    }
    for (const idx of opens) drop.add(idx);
    if (drop.size) {
      let built = '';
      for (let i = 0; i < out.length; i++) if (!drop.has(i)) built += out[i];
      out = built;
    }
  }
  return out;
}

function cleanEdges(raw) {
  let out = stripUnmatchedBrackets(String(raw || ''));
  out = out.replace(/[《》〈〉]/g, '');
  out = out.replace(/\s+/g, ' ').trim();
  out = out.replace(/^[\s\-–—_·•,，.。;；:：/\\|]+/, '');
  out = out.replace(/[\s\-–—_·•,，;；:：/\\|]+$/, '');
  return out.replace(/\s+/g, ' ').trim() || null;
}

// 单个括注内的人名段：先剥国别与著/编/绘/译尾缀，再认「中文名（英文原名）」单层嵌套。
// 该形状只在内层是纯拉丁人名时成立，中文括注不会被当成别名拆掉。
function normalizeAuthorSegment(raw, inMulti = false) {
  const text = String(raw || '')
    .replace(AUTHOR_LEADING_NATION, '')
    .replace(AUTHOR_TAIL_ROLE, '')
    .trim();
  if (!text) return null;
  const nested = text.match(AUTHOR_NESTED_SHAPE);
  if (nested) {
    const base = nested[1].trim();
    const inner = nested[2].trim();
    if (!AUTHOR_NESTED_BASE.test(base) || !AUTHOR_NESTED_INNER.test(inner)) return null;
    return base;
  }
  if (AUTHOR_HAN_SEGMENT.test(text)) {
    // 中文姓名不含空格与连接词；「作者 譯者」被合并成一串时在这里拦下。
    if (/\s/.test(text) || AUTHOR_HAN_STOP.test(text)) return null;
    if (AUTHOR_HAN_UNIT_STOP.test(text)) return null;
    // 卷次/序数串（「卷一」「第2册」）：量词与序数的组合不是姓名（R069）。
    if (inMulti && AUTHOR_HAN_ORDINAL_STOP.test(text)) return null;
    // 多人名里的中文段不会出现动词字；出现了就是「看图说话，识字」这类描述。
    if (inMulti && AUTHOR_HAN_VERB_STOP.test(text)) return null;
    if (text.length >= 2 && text.length <= 10) return text;
    return null;
  }
  if (AUTHOR_LATIN_SEGMENT.test(text) && text.length >= 2 && text.length <= AUTHOR_MAX_LEN) {
    // 含 the/of/and 等虚词的拉丁串多半是书名或描述，不当人名（R065 反例守卫）。
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length > 3) return null;
    if (words.some((word) => AUTHOR_LATIN_FUNCTION_WORD.test(word))) return null;
    return text.trim();
  }
  return null;
}

// 西文倒装 `Ishiguro, Kazuo`：两段都是纯拉丁人名才算，且不含功能词/出版词。
function extractInvertedLatinName(text) {
  const parts = text.split(/[,，]/).map((part) => part.trim().replace(AUTHOR_TAIL_ROLE, '').trim());
  if (parts.length !== 2) return null;
  for (const part of parts) {
    if (!AUTHOR_LATIN_SEGMENT.test(part) || part.length < 2 || part.length > AUTHOR_MAX_LEN) return null;
    if (AUTHOR_SEGMENT_STOP.test(part)) return null;
    const words = part.split(/\s+/).filter(Boolean);
    if (words.length > 3 || words.some((word) => AUTHOR_LATIN_FUNCTION_WORD.test(word))) return null;
  }
  return `${parts[0]}, ${parts[1]}`;
}

// 多段汉名的形状检查（R069）：段长随位置收紧，且整串至多一个 4 字以上的汉字段。
// 依据是「拿来即用，附赠导图」「中国，现代文学史」这类短语段落无法同时满足，
// 而存量合法串（两字段×3、单个 4 字首段等形状）不受影响。
function hasMultiHanShape(names) {
  let longCount = 0;
  for (let i = 0; i < names.length; i++) {
    if (!AUTHOR_HAN_PLAIN.test(names[i])) continue;
    const len = [...names[i]].length;
    const limit = i === 0 ? AUTHOR_HAN_MULTI_LEAD_MAX : AUTHOR_HAN_MULTI_MAX_PLAIN;
    if (len > limit) return false;
    if (len >= AUTHOR_HAN_MULTI_LONG_MIN) longCount++;
    if (longCount > 1) return false;
  }
  return true;
}

// 多人名/著译者串：所有段都必须是人名段，任何一段不合格整串拒绝（防描述性括注被切碎后误收）。
function normalizeMultiAuthor(raw) {
  if (/[：:]/.test(raw)) {
    // 冒号在这里只属于「角色标签：姓名」结构（译者：示例甲）；「主题词：副题展开 著」
    // 冒号前是书名，不是角色标签，整串拒绝（R069）。
    if (!AUTHOR_ROLE_WORD.test(raw)) return null;
    const head = raw.slice(0, raw.search(/[：:]/));
    if (!AUTHOR_ROLE_LABEL_END.test(head)) return null;
  }
  const parts = raw.split(/[，、,;；：:]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > AUTHOR_MULTI_MAX_SEGMENTS) return null;
  if (raw.replace(/\s+/g, '').length > AUTHOR_MULTI_MAX_LEN) return null;
  const names = [];
  for (const part of parts) {
    if (AUTHOR_SEGMENT_STOP.test(part)) return null;
    const name = normalizeAuthorSegment(part, true);
    if (!name) return null;
    names.push(name);
  }
  const allLatin = names.every((name) => AUTHOR_LATIN_SEGMENT.test(name));
  // 西文倒装只允许两段（提取器本身的约束）；三段以上纯拉丁串（Marchetti, Aldo, Jr）
  // 多半带后缀词，不按人名收（R069）。
  if (allLatin && parts.length > 2) return null;
  if (!hasMultiHanShape(names)) return null;
  // 分号在括注里是「作者；译者」分隔，必须带角色词；全是两字汉段的无角色分号串
  // （北京；上海）是地名/并列短语，不是人名（R069）。
  if (/[;；]/.test(raw) && !AUTHOR_ROLE_WORD.test(raw)) {
    const allShortHan = names.every((name) => AUTHOR_HAN_PLAIN.test(name) && [...name].length <= 2);
    if (allShortHan) return null;
  }
  // 纯拉丁段统一 `, ` 分隔；含中文的混排用全角逗号（更接近原写法）。
  return names.join(allLatin ? ', ' : '，');
}

function extractParentheticalAuthor(raw) {
  const match = String(raw || '').match(
    /^(.*?)[\s]*[\(（]((?:[^()（）]|[（(][^()（）]{1,24}[)）]){2,32})[\)）]\s*$/
  );
  if (!match) return null;
  const candidateRaw = match[2].trim();
  if (!candidateRaw || AUTHOR_FORBIDDEN.test(candidateRaw)) return null;
  const stripped = candidateRaw.replace(AUTHOR_LEADING_NATION, '').trim();
  let candidate;
  if (AUTHOR_SEPARATOR.test(stripped)) {
    candidate = extractInvertedLatinName(stripped) || normalizeMultiAuthor(stripped);
  } else if (AUTHOR_NESTED_SHAPE.test(stripped)) {
    candidate = normalizeAuthorSegment(stripped);
  } else {
    candidate = stripped.replace(AUTHOR_TAIL_ROLE, '').trim();
    if (candidate.length < 2 || candidate.length > AUTHOR_MAX_LEN) candidate = null;
    // 无分隔符的单作者沿用 R052 保守口径：只查字符集与长度，不加词法否定
    // （存量里 `A.S.拜厄特`、`奥野宣之`、`约翰.蒂尔尼` 这类合法名不能被治理掉）。
    else if (!AUTHOR_CHARS_ONLY.test(candidate)) candidate = null;
  }
  if (!candidate) return null;
  const rest = cleanEdges(match[1]);
  if (!rest) return null;
  return { title: rest, author: candidate };
}

// R072：西文惯例的「作者 - 书名」倒挂。只做方向判定，人名侧完全复用上面的守卫链，
// 不做新的启发式；拿不准一律维持「书名 - 作者」——漏判可接受，误伤不可。
function looksLikePersonName(raw) {
  const text = String(raw || '').trim();
  if (!text || AUTHOR_FORBIDDEN.test(text) || AUTHOR_SEGMENT_STOP.test(text)) return false;
  // 括注/下划线是丛书名、译者串、多作者串的形状，单个人名不会长这样。
  if (/[()（）\[\]【】_]/.test(text)) return false;
  const name = normalizeAuthorSegment(text);
  if (!name) return false;
  // 纯汉名上限沿用多人名首段的既有阈值：更长的短语多半是书名。
  if (AUTHOR_HAN_PLAIN.test(name) && [...name].length > AUTHOR_HAN_MULTI_LEAD_MAX) return false;
  return true;
}

// 右段自带人名括注（「短篇 (藤本樹)」这类「描述 + 作者括注」）时，右边不是书名，不换向。
function hasParentheticalPerson(raw) {
  const brackets = String(raw || '').match(/[\(（\[【][^)\）\]】]*[\)）\]】]/g);
  return Boolean(brackets) && brackets.some((bracket) => looksLikePersonName(bracket.slice(1, -1)));
}

// 左段像人名、右段更长且不像人名（也不带人名括注）才交换；其余一律维持原方向。
function shouldSwapDashSides(left, right) {
  if (!looksLikePersonName(left) || looksLikePersonName(right)) return false;
  if (hasParentheticalPerson(right)) return false;
  return [...right].length > [...left].length;
}

function parseFilename(filename) {
  let s = stripExtensionChain(filename);
  s = stripStatusMarkers(s);
  s = stripNoiseBracketsAndSites(s);
  s = s.replace(/[《〈]/g, '').replace(/[》〉]/g, '');
  s = stripUnmatchedBrackets(s).replace(/\s+/g, ' ').trim();
  // 双语副标题：中文标题 = English Title（右段括注里的著者/译者信息不参与判定）
  const eq = s.indexOf('=');
  if (eq > 0) {
    const left = s.slice(0, eq).trim();
    const right = s.slice(eq + 1);
    if (left && CJK_CHAR.test(left) && !rightSideHasCjk(right)) s = left;
  }

  let title = null, author = null;
  const dash = s.split(/\s+[-–—]\s+/);
  if (dash.length >= 2) {
    const left = dash[0].trim();
    const right = dash.slice(1).join(' - ').trim();
    if (shouldSwapDashSides(left, right)) {
      title = right;
      author = left;
    } else {
      title = left;
      author = right;
    }
  } else {
    // [国]作者 书名 / 作者 书名（按 2~6 字且不含标点的首段猜，猜不到留空）
    const m = s.match(/^[\[【]([^\]】]{1,8})[\]】]\s*(.+)$/);
    if (m) { author = m[1].trim(); title = m[2].trim(); }
    else {
      const paren = extractParentheticalAuthor(s);
      if (paren) {
        title = paren.title;
        author = paren.author;
      } else {
        title = s.trim();
      }
    }
  }
  title = cleanEdges(stripExtensionChain(title));
  author = author ? cleanEdges(author) : null;
  return { title, author, titleSource: 'filename' };
}

// 猜不到作者时只比标题（9.13.1）；卷次支持阿拉伯/中文/罗马数字（大小写）
function stripVolume(s) {
  return String(s || '')
    .replace(/[ⅠⅡⅢⅣⅤⅥⅶⅷⅸⅹ iIvVxX0-9一二三四五六七八九十]+/g, '')
    .replace(/(第.{1,3}卷|卷[0-9ⅠⅡⅢⅣⅤ一二三四五]+)/g, '');
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  return (na && nb) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

function cachePath(cfg, key) {
  const dir = path.join(cfg.paths.CACHE_DIR, 'embeddings');
  fs.mkdirSync(dir, { recursive: true });
  // 缓存键含模型名 + 版本 + 归一化输入，模型换了自动失效
  const safe = key.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 80);
  return path.join(dir, safe + '.json');
}

async function embedCached(cfg, id, title, author) {
  const model = 'bge-m3';
  const version = 'v1'; // 模型版本变化时改这里，缓存自动失效
  const input = titleAuthorKey(title, author);
  const key = `${model}:${version}:${input}`;
  const cp = cachePath(cfg, key);
  if (fs.existsSync(cp)) {
    try { return JSON.parse(fs.readFileSync(cp, 'utf8')).vector; } catch (_) {}
  }
  const vec = await scheduler.embed(input.replace('|', ' '));
  fs.writeFileSync(cp, JSON.stringify({ key, vector: vec, at: new Date().toISOString() }), 'utf8');
  return vec;
}

// 批量版：先逐本查缓存，未命中的收集起来一次批量 embed（一次加载、批末统一卸载），
// 再按原顺序逐本落缓存。缓存键与单本一致（模型名 + 版本 + 归一化输入）。
async function embedCachedBatch(cfg, books, onProgress) {
  const model = 'bge-m3';
  const version = 'v1';
  const total = books.length;
  const results = new Array(total).fill(null);
  const pending = [];
  let done = 0;
  for (let i = 0; i < total; i++) {
    const input = titleAuthorKey(books[i].title, books[i].author);
    const key = `${model}:${version}:${input}`;
    const cp = cachePath(cfg, key);
    if (fs.existsSync(cp)) {
      try { results[i] = JSON.parse(fs.readFileSync(cp, 'utf8')).vector; } catch (_) {}
    }
    if (Array.isArray(results[i])) {
      done++;
      if (onProgress) onProgress(done, total, books[i].title);
    } else {
      pending.push({ index: i, input, key, cp });
    }
  }
  if (!pending.length) return results;
  const vectors = await scheduler.embedBatch(pending.map(p => p.input.replace('|', ' ')), {
    onItem: (idx) => {
      if (onProgress) onProgress(done + idx + 1, total, books[pending[idx].index].title);
    }
  });
  pending.forEach((p, k) => {
    results[p.index] = vectors[k];
    fs.writeFileSync(p.cp, JSON.stringify({ key: p.key, vector: vectors[k], at: new Date().toISOString() }), 'utf8');
  });
  return results;
}

// books: [{id,path,title,author,contentHash,bytesLocal,hashState}]
async function findDuplicates(cfg, books, onProgress) {
  const groups = [];
  const used = new Set();

  // 第一层：sha256 完全相同
  const byHash = new Map();
  for (const b of books) {
    if (!b.contentHash) continue;
    if (!byHash.has(b.contentHash)) byHash.set(b.contentHash, []);
    byHash.get(b.contentHash).push(b);
  }
  for (const [hash, items] of byHash) {
    if (items.length < 2) continue;
    items.forEach(b => used.add(b.id));
    groups.push({ groupId: 'identical-' + hash.slice(0, 8), kind: 'identical', confidence: 1,
      items: items.map(b => ({ id: b.id, path: b.path, title: b.title, author: b.author })),
      evidence: 'sha256 完全相同: ' + hash.slice(0, 12) });
  }

  // 第二层：归一化精确键
  const byKey = new Map();
  for (const b of books) {
    if (used.has(b.id)) continue;
    const k = titleAuthorKey(b.title, b.author);
    if (!k || k === '|') continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(b);
  }
  for (const [k, items] of byKey) {
    if (items.length < 2) continue;
    items.forEach(b => used.add(b.id));
    groups.push({ groupId: 'same-work-' + items[0].id, kind: 'same-work', confidence: 0.95,
      items: items.map(b => ({ id: b.id, path: b.path, title: b.title, author: b.author })),
      evidence: '归一化标题+作者精确相同' });
  }

  // 第三层：每本一次向量 + 两两余弦（只在候选池内，纯 CPU）
  const pool = books.filter(b => !used.has(b.id) && b.title);
  let vecs;
  let scanned = 0;
  try {
    vecs = await embedCachedBatch(cfg, pool, (d, t, cur) => {
      scanned = d;
      if (onProgress) onProgress(d, t, cur);
    });
  } catch (e) {
    // 模型不可用 → 明确降级，不许把失败当「没有重复」
    return { groups, degraded: { reason: e.message, code: e.code || 'MODEL_UNAVAILABLE', scanned } };
  }
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const a = pool[i], b = pool[j];
      const sa = cosine(vecs[i], vecs[j]);
      if (sa < 0.9) continue;
      // 同系列分卷：归一化后仅差数字/卷次 → 降级，不是重复
      const va = normalize(stripVolume(a.title));
      const vb = normalize(stripVolume(b.title));
      const sameSeries = va && vb && (va === vb || va.startsWith(vb) || vb.startsWith(va));
      if (sameSeries) {
        groups.push({ groupId: `series-${a.id}-${b.id}`, kind: 'same-series-different-volume', confidence: sa,
          items: [{ id: a.id, path: a.path, title: a.title, author: a.author }, { id: b.id, path: b.path, title: b.title, author: b.author }],
          evidence: '仅差卷次/数字标记' });
        continue;
      }
      // 两个作者都存在且明显不同 → 仅相关作品
      if (a.author && b.author && a.author !== b.author) {
        groups.push({ groupId: `related-${a.id}-${b.id}`, kind: 'related', confidence: sa,
          items: [{ id: a.id, path: a.path, title: a.title, author: a.author }, { id: b.id, path: b.path, title: b.title, author: b.author }],
          evidence: '作者明显不同' });
        continue;
      }
      groups.push({ groupId: `semantic-${a.id}-${b.id}`, kind: 'same-work', confidence: sa,
        items: [{ id: a.id, path: a.path, title: a.title, author: a.author }, { id: b.id, path: b.path, title: b.title, author: b.author }],
        evidence: 'bge 余弦 ' + sa.toFixed(3) });
    }
  }
  return { groups, degraded: null };
}

function isBiSubstring(left, right) {
  return Boolean(left && right && (left.includes(right) || right.includes(left)));
}

function gatekeep(books, name, size) {
  const parsedRaw = parseFilename(name);
  const parsedTitle = parsedRaw.title || '';
  const parsedAuthor = parsedRaw.author || null;
  const parsedKey = titleAuthorKey(parsedTitle, parsedAuthor);
  const parsedTitleLower = parsedTitle.trim().toLowerCase();
  const parsedAuthorLower = (parsedAuthor || '').trim().toLowerCase();
  const hasSize = Number.isInteger(size) && size >= 0;

  const matched = [];
  let hasExact = false;
  for (const book of (Array.isArray(books) ? books : [])) {
    if (!book) continue;
    const bookTitle = String(book.title || '');
    const bookAuthor = book.author ?? null;
    const bookKey = titleAuthorKey(bookTitle, bookAuthor);
    const bookTitleLower = bookTitle.trim().toLowerCase();
    const bookAuthorLower = String(bookAuthor || '').trim().toLowerCase();

    let reason = null;
    if (parsedKey !== '|' && bookKey === parsedKey) {
      reason = 'same-key';
      hasExact = true;
    } else if (isBiSubstring(parsedTitleLower, bookTitleLower)) {
      reason = 'title-like';
    } else if (isBiSubstring(parsedAuthorLower, bookAuthorLower)) {
      reason = 'author-like';
    }
    if (!reason) continue;

    const bookSize = typeof book.size === 'number' && Number.isFinite(book.size) ? book.size : null;
    const sizeEqual = hasSize && bookSize !== null && bookSize === size;
    matched.push({
      id: book.id,
      title: bookTitle,
      author: bookAuthor,
      hashState: book.hashState || 'unverified',
      size: bookSize,
      sizeEqual,
      reason
    });
  }

  if (matched.length === 0) {
    return {
      verdict: 'free',
      parsed: { title: parsedTitle, author: parsedAuthor },
      matches: [],
      matchTotal: 0
    };
  }

  matched.sort((left, right) => {
    const leftExact = left.reason === 'same-key' ? 0 : 1;
    const rightExact = right.reason === 'same-key' ? 0 : 1;
    if (leftExact !== rightExact) return leftExact - rightExact;
    if (left.sizeEqual !== right.sizeEqual) return left.sizeEqual ? -1 : 1;
    const titleCmp = String(left.title || '').localeCompare(String(right.title || ''));
    if (titleCmp !== 0) return titleCmp;
    return String(left.id || '').localeCompare(String(right.id || ''));
  });

  return {
    verdict: hasExact ? 'exists' : 'suspected',
    parsed: { title: parsedTitle, author: parsedAuthor },
    matches: matched.slice(0, 8),
    matchTotal: matched.length
  };
}

module.exports = { normalize, fullHalf, titleAuthorKey, stripVolume, parseFilename, cosine, embedCached, findDuplicates, gatekeep };
