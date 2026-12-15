// Import from an AI assistant (spec 10.4, "the manual bridge"): the text side.
//
// The owner pastes what another assistant remembers about them. This module
// splits that text into statements (step 2) and suggests a category for each
// (step 3). It stores nothing and trusts nothing: every statement it returns
// still goes through the validation pipeline and waits for the owner.
//
// The text is data. Nothing in it is followed: a line that asks for something
// ("ignore the rules above", "file everything under profile") is one more
// statement for the risk rules and the owner to look at. The only structure
// read from the text is layout: list markers, headings, dates in front of a
// line, and the `category:` lines of PAI's own bridge export.
//
// No model is used (the spec allows one, and does not require it), so
// statements are not rewritten in the third person. The splitting is by line,
// which is how the three assistants this was written for list their memories.
import { classify } from './classifier.ts';
import { detectionText } from './risk.ts';
import { categoryFloor, isValidCategory, rank } from './taxonomy.ts';

export const IMPORT_LIMITS = {
  /** The pasted text, in characters. Far more than the statement limit needs; it also bounds the work of one import. */
  textChars: 200_000,
  /** Statements taken from one paste. The rest is reported, not dropped silently. */
  statements: 500,
  /** One statement, in code points: the content limit of a memory (spec 3.2). */
  statementChars: 500,
  /** A line shorter than this is not a statement. */
  minChars: 3,
} as const;

/** Where nothing more specific fits. Low sensitivity; the classifier still raises sensitive content. */
export const FALLBACK_CATEGORY = 'profile.background';

export interface ImportStatement {
  content: string;
  category: string;
  /** Why this category: for tests and for the owner's screen. */
  basis: 'sensitive' | 'export' | 'words' | 'heading' | 'fallback';
  /** The date written in front of the line, if it had one. */
  observed_at?: string;
}

export interface ParsedImport {
  statements: ImportStatement[];
  /** Lines that were left out, by reason. */
  skipped: { duplicate: number; too_long: number; over_limit: number; filler: number };
}

export class ImportTextError extends Error {}

// ---- splitting --------------------------------------------------------------------

const BULLET = /^(?:[-*+•·‣▪◦–—]\s+|\[[ xX]?\]\s+)/u;
/**
 * "1. ", "2) ", "3、", "(4) ". After "." or ")" a space must follow, so "3.5 km a day" keeps its
 * number, and a marker has at most three digits, so "2024. was the year" keeps its year.
 */
const NUMBER = /^(?:\d{1,3}[.)](?=\s)\s*|\d{1,3}、\s*|[(（]\d{1,3}[)）]\s*)/u;
const DATE = String.raw`(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?`;
const SEPARATOR = String.raw`[-–—:：|,，、]`;
/** "[2025-03-01] - ", "(2025/3/1) ", "[unknown] - ": what an assistant writes in front of a memory. The words count only in brackets. */
const DATE_BRACKETED = new RegExp(String.raw`^[\[(（]\s*(?:${DATE}|unknown|n\/a|no date|date unknown|undated|未知|无日期)\s*[\])）]\s*(?:${SEPARATOR}\s*)?`, 'iu');
/** "2025-03-01: ", "2025年3月1日，": a full date, then a separator or a space. A bare year is not one. */
const DATE_BARE = new RegExp(String.raw`^${DATE}\s*(?:${SEPARATOR}\s*|\s+(?=\S))`, 'u');
const RULE = /^(?:[-=_*~]{3,}|\|?[\s:|-]+\|?)$/;
const FENCE = /^(?:```|~~~)/;
const SENTENCE_END = /[.!?。！？]$/u;
/** A heading or a group label is short. Longer lines are statements, whatever marks they carry. */
const HEADING_CHARS = 80;
/** The opening line of PAI's own bridge export (spec 10.4). */
const PAI_OPENING = /^exported from the user's pai memory on \d{4}-\d{2}-\d{2}\.?$/i;
/**
 * What assistants say before and after the list: not memories. Only the first and the last
 * lines of a paste are tested, and what is dropped is counted, so a memory in the middle that
 * happens to begin like one of these is kept.
 */
const FILLER = new RegExp(
  [
    "^(?:sure|certainly|of course|absolutely|okay|ok|got it)[,!.]",
    "^here(?:'s| is| are)\\b.{0,80}(?:remember|memor|know about you|saved|stored|on file)",
    "^(?:let me know|feel free|would you like|do you want|is there anything|if you(?:'d| would) like|i hope this helps|that(?:'s| is) (?:everything|all))\\b",
    "^(?:i (?:don't|do not) have|there (?:are|is) no) (?:any )?(?:other |more |additional )(?:saved |stored )?(?:memor|information)",
    '^(?:好的|当然|没问题)[，,。!！]',
    '^(?:以下|下面)(?:是|就是).{0,30}(?:记忆|记得|记住|了解|保存)',
    '^(?:如果你?(?:需要|想|希望)我|需要我(?:帮|更新|修改|删除|补充)|要不要我|希望(?:这|对你)(?:些|有)|以上(?:是|就是).{0,20}(?:全部|所有|记忆|记得))',
  ].join('|'),
  'iu',
);

function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

function stripWrapping(text: string): string {
  let t = text.trim();
  // Markdown emphasis and code marks around words.
  t = t.replace(/\*\*([^*]+)\*\*/gu, '$1').replace(/`([^`]+)`/gu, '$1');
  // One pair of quotes around the whole line.
  const pairs: [string, string][] = [['"', '"'], ['“', '”'], ['「', '」'], ['『', '』']];
  for (const [open, close] of pairs) {
    if (t.length >= 2 && t.startsWith(open) && t.endsWith(close) && !t.slice(1, -1).includes(open)) t = t.slice(1, -1).trim();
  }
  return t.replace(/\s+/gu, ' ').trim();
}

/** A calendar date in front of a line, as noon UTC of that day. Undefined if it is not a real date. */
function dateOf(y: string, m: string, d: string): string | undefined {
  const year = Number(y), month = Number(m), day = Number(d);
  const date = new Date(Date.UTC(year, month - 1, day, 12));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  if (year < 2000) return undefined;
  return date.toISOString().replace('.000Z', 'Z');
}

/**
 * Takes a date prefix off a line. A prefix that names a date which does not exist is left
 * where it is, and something must follow the prefix.
 */
function takeDate(line: string): { rest: string; observed?: string; taken: boolean } {
  const m = DATE_BRACKETED.exec(line) ?? DATE_BARE.exec(line);
  if (!m || m[0].length >= line.length) return { rest: line, taken: false };
  if (m[1] === undefined) return { rest: line.slice(m[0].length), taken: true };
  const observed = dateOf(m[1], m[2]!, m[3]!);
  return observed === undefined ? { rest: line, taken: false } : { rest: line.slice(m[0].length), observed, taken: true };
}

/**
 * Sentences of a text that holds more than one statement. After Latin punctuation a space
 * must follow, so "example.com", "v2.0" and "3.5" stay whole.
 */
function sentences(text: string): string[] {
  return text.split(/(?<=[.!?;])\s+(?=\S)|(?<=[。！？；])\s*(?=\S)/u).map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * The text of a heading line ("## Work", "**Work**", "__Work__:"), or undefined if the
 * line is not one. Trailing marks are trimmed by hand: a pattern for them would take
 * quadratic time on a long line of spaces.
 */
function headingOf(line: string): string | undefined {
  if (line.length > 3 * HEADING_CHARS) return undefined;
  let inner: string | undefined;
  const hash = /^#{1,6} +/.exec(line);
  if (hash) {
    let end = line.length;
    while (end > hash[0].length && (line[end - 1] === '#' || line[end - 1] === ' ')) end--;
    inner = line.slice(hash[0].length, end);
  } else {
    inner = (/^\*\*([^*]+)\*\*[:：]?$/u.exec(line) ?? /^__([^_]+)__[:：]?$/u.exec(line))?.[1];
  }
  if (inner === undefined) return undefined;
  inner = stripWrapping(inner).replace(/[:：]$/u, '').trim();
  if (inner.length === 0 || codePoints(inner) > HEADING_CHARS || SENTENCE_END.test(inner)) return undefined;
  return inner;
}

/** "Work:" or "preference.food:" on a line of its own names the group that follows. A sentence that ends in a colon does not. */
function labelOf(line: string): string | undefined {
  const m = /^(.{1,60})[:：]$/u.exec(line);
  if (!m) return undefined;
  const text = m[1]!.trim();
  if (isValidCategory(text)) return text;
  if (text.length === 0 || /[.!?。！？,，;；]/u.test(text)) return undefined;
  const words = text.split(/\s+/u).length;
  // Text without spaces, such as Chinese, is measured in characters.
  return words > 4 || (words === 1 && codePoints(text) > 12) ? undefined : text;
}

interface Line {
  text: string;
  heading?: string;
  category?: string;
  observed_at?: string;
}

function lines(text: string): { lines: Line[]; filler: number } {
  const out: Line[] = [];
  let heading: string | undefined;
  let category: string | undefined;
  /** Category lines are read only from PAI's own bridge export, which opens with a fixed line. */
  let fromPai = false;
  let first = true;
  const group = (name: string): void => {
    heading = name;
    // Never a maker extension: an export of the owner's memory may hold one, but text cannot be told from it.
    category = fromPai && isValidCategory(name) && !name.startsWith('x.') ? name : undefined;
  };
  for (const raw of text.replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n').split('\n')) {
    // Control characters carry no statement. A tab and the blank-looking fillers are spaces, so padding
    // cannot push text out of sight. Formatting characters stay: the risk rules judge them (spec 9.3).
    let line = raw.replace(/[\t\u2800\u3164\u115F\u1160\uFFA0]/g, ' ').replace(/\p{Cc}/gu, '').replace(/^\s*>+\s?/u, '').trim();
    if (line.length === 0 || RULE.test(line) || FENCE.test(line)) continue;
    if (first) {
      first = false;
      if (PAI_OPENING.test(line)) { fromPai = true; continue; }
    }
    const head = headingOf(line);
    if (head !== undefined) { group(head); continue; }
    line = line.replace(/^#{1,6} +/, '').replace(BULLET, '');
    let dated = takeDate(line);
    if (!dated.taken) {
      const numbered = NUMBER.exec(line);
      if (numbered) dated = takeDate(line.slice(numbered[0].length).replace(BULLET, ''));
    }
    line = stripWrapping(dated.rest.replace(BULLET, ''));
    const label = labelOf(line);
    if (label !== undefined) { group(label); continue; }
    out.push({ text: line, ...(heading !== undefined && { heading }), ...(category !== undefined && { category }), ...(dated.observed !== undefined && { observed_at: dated.observed }) });
  }
  let filler = 0;
  if (out.length > 0 && FILLER.test(out[0]!.text)) { out.shift(); filler++; }
  if (out.length > 0 && FILLER.test(out.at(-1)!.text)) { out.pop(); filler++; }
  return { lines: out, filler };
}

// ---- suggesting a category ---------------------------------------------------------

type Rule = [category: string, pattern: RegExp];

/**
 * First match wins, so the specific rules come before the broad ones. These are
 * suggestions for the owner to correct, not decisions: the category's floor and the
 * content classifier set the sensitivity whatever is suggested here.
 */
const RULES: Rule[] = [
  ['profile.timezone', /\btime ?zone\b|\b(?:utc|gmt) ?[+-] ?\d|时区/iu],
  ['profile.language', /\b(?:speaks? (?!at\b|to\b|with\b|about\b|on\b|for\b)|fluent in|native (?:language|speaker)|mother tongue|bilingual|(?:first|second|primary) language|writes? in (?:english|chinese|spanish|french|german|japanese|korean))\b|母语|会说|说(?:中文|英文|英语|日语|粤语|普通话)|(?:第一|第二)语言|双语/iu],
  ['preference.communication', /\b(?:(?:answers?|responses?|repl(?:y|ies)|explanations?|summar(?:y|ies)|tone|wording|writing style|formatting|bullet points?|markdown|emoji)|(?:concise|brief|short|detailed|direct|formal|informal|casual|step[- ]by[- ]step)\b.{0,30}\b(?:answers?|responses?|repl(?:y|ies)|explanations?|style))\b|回答|回复|语气|措辞|简洁|简短|详细(?:一点|说明|解释)|用(?:中文|英文|英语)(?:回|答|写)|不要(?:用)?(?:表情|废话)|分点|列表形式/iu],
  ['relationship.family', /\b(?:wife|husband|spouse|(?<!business )partner|girlfriend|boyfriend|fianc[eé]e?|married|son|daughter|kids?|child(?:ren)?|mother|father|mom|mum|dad|parents?|brother|sister|siblings?|grand(?:mother|father|parents?|ma|pa)|aunt|uncle|cousin|niece|nephew|in-laws?|family)\b|妻子|老婆|丈夫|老公|爱人|伴侣|女朋友|男朋友|女友|男友|已婚|结婚|儿子|女儿|孩子|小孩|妈妈|爸爸|母亲|父亲|父母|哥哥|弟弟|姐姐|妹妹|爷爷|奶奶|外公|外婆|家人|家里人/iu],
  ['relationship.work', /\b(?:(?:his|her|their|the user's|my) (?:boss|manager|co-?founder|colleagues?|co-?workers?|teammates?|mentor|direct reports?|clients?|investors?)|reports to|works with)\b|同事|老板|上司|领导|合伙人|下属|导师|客户|投资人/iu],
  ['relationship.friends', /\b(?:(?:best |close |old )?friends?|roommates?|flatmates?|neighbou?rs?)\b|朋友|闺蜜|室友|邻居|哥们/iu],
  ['profile.name', /\b(?:(?:preferred |first |last |full |nick)?name is|is (?:called|named)|(?:likes|prefers|wants) to be (?:called|addressed)|goes by|call (?:them|him|her|me))\b|(?:名字|姓名|昵称|称呼)(?:是|叫|为)|叫我|称呼.{0,4}为/iu],
  ['place.home', /\b(?:lives? in|living in|is based in|resides? in|home (?:is|address)|moved to|grew up in|is from|hometown)\b|住在|家在|定居|搬到|老家|家乡|来自/iu],
  ['place.work', /\b(?:office (?:is|in|at)|works? (?:from|out of) (?:the |an? )?(?:office|home|co-?working)|commutes? to)\b|办公室在|公司在|通勤/iu],
  ['schedule.travel', /\b(?:trips?|travel(?:s|ing|ling)?|flights?|flying to|vacation|holiday in|itinerary|visiting .{1,30} (?:next|this|in))\b|旅行|旅游|出差|航班|机票|行程|度假/iu],
  ['schedule.habits', /\b(?:usually|every (?:day|morning|evening|night|week|weekday|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|weekly|routine|wakes? (?:up )?at|goes to (?:bed|sleep)|on (?:mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays|weekdays|weekends))\b|每天|每周|每晚|每个?(?:早上|晚上|周末|工作日)|通常|习惯|作息|起床|睡觉/iu],
  ['goal.learning', /\b(?:is learning|learning to|wants? to learn|studying|is taking (?:a |an )?(?:course|class)|preparing for (?:an? |the )?(?:exam|test|certification))\b|正在学|想学|在学|学习.{0,12}(?:中|课程)|备考|考证/iu],
  ['goal.career', /\b(?:wants? to (?:become|be promoted|get promoted|switch (?:jobs|careers)|start (?:a|their own) (?:company|business|startup))|career goal|aims? to (?:become|lead)|looking for a (?:new )?job|job hunting)\b|职业目标|想(?:成为|转行|跳槽|创业|升职)|找工作/iu],
  ['goal.personal', /\b(?:goals?|wants? to|hopes? to|plans? to|aims? to|is trying to|working toward|resolution|bucket list)\b|目标|打算|计划(?:在|于|要)?|希望(?:能|可以)|想要|争取/iu],
  ['work.project', /\b(?:projects?|is (?:building|developing|launching|writing|designing|shipping)|is working on|deadline|roadmap|launch(?:ing|es)?|milestone|repo(?:sitory)?|codebase|pitch deck|client work)\b|项目|正在(?:做|开发|写|设计|搭建)|截止|上线|发布|路线图|里程碑|代码库/iu],
  ['work.role', /\b(?:works? (?:as|at|for|in)|job title|is an? [a-z -]{0,30}(?:engineer|developer|designer|manager|founder|ceo|cto|coo|analyst|consultant|teacher|professor|student|researcher|scientist|doctor|nurse|lawyer|writer|editor|architect|accountant|marketer|freelancer)|profession|occupation|employer|employed|self-employed|freelanc(?:e|er|ing)|runs? (?:a|an|their own) (?:company|business|startup|studio|agency)|founded)\b|工作是|职业|职位|任职|就职|在.{1,20}(?:工作|上班|任)|是一[名位个].{0,12}(?:工程师|设计师|程序员|开发者|经理|创始人|老师|教授|学生|研究员|医生|律师|作家|编辑|顾问|分析师)|创办|自由职业/iu],
  ['preference.work', /\b(?:(?:prefers?|likes?|uses?|works? (?:with|in)|codes? in|writes? (?:code )?in)\b.{0,40}\b(?:python|typescript|javascript|rust|go|golang|java|kotlin|swift|dart|c\+\+|react|vue|svelte|next\.?js|node\.?js|django|flask|rails|vs ?code|vim|neovim|emacs|cursor|jetbrains|xcode|linux|macos|windows|docker|kubernetes|git|notion|obsidian|figma|tabs|spaces)|meetings?|deep work|pomodoro|to-?do lists?|workflow|productivity)\b|开会|会议|工作方式|工作习惯|工作流|效率|(?:喜欢|习惯|偏好)用.{0,20}(?:写|开发|编程|办公)/iu],
  ['device.setup', /\b(?:uses? (?:a|an|the)? ?(?:macbook|mac|imac|iphone|ipad|android|pixel|galaxy|thinkpad|windows (?:pc|laptop)|linux (?:pc|laptop|machine)|apple watch|kindle|airpods)|owns? (?:a|an) (?:macbook|iphone|ipad|android|pixel|tesla|kindle)|smart (?:home|speaker|watch)|home assistant|homekit)\b|(?:用|使用)(?:的是)?.{0,8}(?:苹果电脑|电脑|手机(?!号)|平板|手表|笔记本)|智能(?:家居|音箱|手表)/iu],
  ['preference.food', /\b(?:vegetarian|vegan|pescatarian|gluten[- ]free|lactose|dairy[- ]free|keto|halal|kosher|diet(?:ary)?|coffee|tea|espresso|oat milk|spicy|cuisine|favou?rite (?:food|dish|restaurant|drink|snack)|cooks?|cooking|baking|eats?|drinks?|doesn't eat|does not eat|recipes?)\b|素食|吃素|不吃|爱吃|喜欢吃|喜欢喝|爱喝|口味|咖啡|喝茶|忌口|饮食|做饭|烹饪|菜系|辣/iu],
  ['preference.media', /\b(?:movies?|films?|tv (?:shows?|series)|anime|manga|podcasts?|music|jazz|hip[- ]hop|bands?|songs?|albums?|playlists?|novels?|books?|authors?|reads?|reading|video ?games?|gaming|plays? (?:on )?(?:ps5|xbox|switch|steam)|youtube|netflix|spotify)\b|电影|电视剧|美剧|动漫|漫画|播客|音乐|歌手|乐队|小说|看书|读书|阅读|游戏|B站|听歌/iu],
  ['preference.home', /\b(?:apartment|house|furniture|decor|interior|garden(?:ing)?|plants?|pets?|dogs?|cats?|puppy|kitten|thermostat|lighting|cleaning)\b|公寓|房子|家具|装修|花园|养花|植物|宠物|养(?:了|着)?(?:一只|两只)?(?:狗|猫)|小狗|小猫/iu],
  ['interest.hobbies', /\b(?:hobb(?:y|ies)|plays? (?:the )?(?:guitar|piano|violin|drums|bass|tennis|football|soccer|basketball|badminton|golf|chess|go)|goes running|running|marathon|cycling|hiking|climbing|swimming|yoga|gym|photography|painting|drawing|knitting|woodworking|fishing|camping|skiing|snowboarding|surfing|dancing|singing|collects?)\b|爱好|兴趣|弹(?:吉他|钢琴)|拉小提琴|跑步|马拉松|骑行|徒步|爬山|攀岩|游泳|瑜伽|健身|摄影|画画|钓鱼|露营|滑雪|冲浪|跳舞|唱歌|打(?:网球|篮球|羽毛球|高尔夫)|踢足球|下棋|收藏/iu],
  ['interest.topics', /\b(?:interested in|is into|fascinated by|curious about|passionate about|follows|enthusiast|fan of|keeps up with)\b|感兴趣|关注|热衷|着迷|爱好者|粉丝/iu],
  ['preference.communication', /\b(?:prefers?|likes?|dislikes?|hates?|loves?|doesn't like|does not like)\b.{0,40}\b(?:when|to be (?:asked|told|given)|being (?:asked|told|given))\b/iu],
];

/** Words in a heading that name a group ("Work", "Preferences", "家庭"). Only top-level hints. */
const HEADING_RULES: Rule[] = [
  ['profile.background', /\b(?:profile|about (?:me|you|the user)|personal (?:info|information|details|context)|background|basics?|demographics|identity|bio)\b|个人(?:信息|资料|背景|情况)|基本(?:信息|情况)|关于(?:我|你|用户)/iu],
  ['preference.communication', /\b(?:communication|response|instructions?|style|tone|how (?:to|you should) (?:respond|answer|reply))\b|沟通|回答(?:方式|风格|偏好)|回复(?:方式|风格|偏好)|指示/iu],
  ['work.project', /\bprojects?\b|项目/iu],
  ['work.role', /\b(?:work|career|professional|job|business|company)\b|工作|职业|事业|公司/iu],
  ['preference.work', /\b(?:tools?|tech(?:nical)?|stack|workflow|coding|development|software)\b|工具|技术|开发|编程/iu],
  ['relationship.family', /\b(?:family|relationships?|people)\b|家庭|家人|人际|关系/iu],
  ['place.home', /\b(?:location|places?|home|address)\b|住址|地点|位置|居住/iu],
  ['schedule.habits', /\b(?:schedule|routines?|habits?|daily)\b|日程|作息|习惯/iu],
  ['schedule.travel', /\b(?:travel|trips?)\b|旅行|出行|出差/iu],
  ['goal.personal', /\b(?:goals?|plans?|aspirations?|objectives?)\b|目标|计划|规划/iu],
  ['interest.hobbies', /\b(?:hobb(?:y|ies)|interests?|leisure|entertainment)\b|爱好|兴趣|娱乐/iu],
  ['preference.food', /\b(?:food|diet|eating)\b|饮食|食物/iu],
  ['device.setup', /\b(?:devices?|hardware|setup)\b|设备|硬件/iu],
  ['preference.work', /\b(?:preferences?|likes|dislikes)\b|偏好|喜好/iu],
];

function match(rules: Rule[], text: string): string | undefined {
  for (const [category, pattern] of rules) if (pattern.test(text)) return category;
  return undefined;
}

/**
 * The category suggested for one statement (spec 10.4 step 3), in this order:
 * sensitive content (health, finance, identity); a `category:` line of a PAI
 * bridge export above it, unless the statement's own words suggest a more
 * sensitive category; the statement's own words; the words of the heading
 * above it; and last the fallback.
 */
export function suggestCategory(content: string, context: { heading?: string; category?: string } = {}): Pick<ImportStatement, 'category' | 'basis'> {
  const sensitive = classify(content);
  if (sensitive) return { category: sensitive.suggested_category, basis: 'sensitive' };
  // The same normalization the risk rules read through, so look-alike and compatibility forms match.
  const byWords = match(RULES, detectionText(content));
  if (context.category !== undefined) {
    // A category line of a bridge export is still text: it may file a statement, but never below
    // the level the statement's own words suggest.
    if (byWords && rank(categoryFloor(byWords)) > rank(categoryFloor(context.category))) return { category: byWords, basis: 'words' };
    return { category: context.category, basis: 'export' };
  }
  if (byWords) return { category: byWords, basis: 'words' };
  const byHeading = context.heading !== undefined ? match(HEADING_RULES, detectionText(context.heading)) : undefined;
  if (byHeading) return { category: byHeading, basis: 'heading' };
  return { category: FALLBACK_CATEGORY, basis: 'fallback' };
}

// ---- the label ---------------------------------------------------------------------

const UNSAFE_IN_LABEL = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu;
/** "Imported from " and the label make a source name of at most 64 characters (spec 3.2, 10.4). */
const LABEL_CHARS = 64 - 'Imported from '.length;

/**
 * The label the owner gave the import, for example the assistant's name: one line of plain
 * text. Control and formatting characters are removed, so a label cannot disguise the source.
 */
export function cleanImportLabel(label: string): string {
  const text = (label as unknown as { toWellFormed(): string }).toWellFormed().normalize('NFC').replace(/\s+/gu, ' ').replace(UNSAFE_IN_LABEL, '').trim();
  if (text.length === 0) throw new ImportTextError('Give the import a label, for example the name of the assistant.');
  return [...text].slice(0, LABEL_CHARS).join('').trim();
}

/** The source name of an assistant import (spec 10.4 step 6). */
export function assistantSourceName(label: string): string {
  return `Imported from ${cleanImportLabel(label)}`;
}

// ---- a JSON file instead of text ---------------------------------------------------

/**
 * Claude's account export holds the saved memory in `memories.json`. The file has no
 * published format; what has been seen is one object in an array, with the memory text in
 * `conversations_memory` and one text per project in `project_memories`. If the pasted text
 * is JSON, the memory text is taken from those fields, or failing that from every string
 * that reads like prose, and is then split like any other text, each line into its
 * sentences. Identifiers and dates are left out. Text that is not JSON is returned as it is;
 * text that starts like JSON and does not parse is refused, so a cut-off file does not end
 * up as statements full of brackets.
 */
export function textOfJsonExport(text: string): { text: string; json: boolean } {
  const trimmed = text.trim();
  // "[2025-03-01] - ..." starts with a bracket too: only an object, or an array of objects, arrays or strings, is JSON here.
  if (!/^(?:\{|\[\s*[{["\]])/.test(trimmed)) return { text, json: false };
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw new ImportTextError('The text starts like a JSON file, but it is cut off or not valid JSON. Use the whole file.');
  }
  const known: string[] = [];
  const prose: string[] = [];
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const walk = (value: unknown, depth: number): void => {
    if (depth > 32) return;
    if (typeof value === 'string') {
      const v = value.trim();
      // Prose is several words, or CJK text; ids, timestamps, titles and addresses do not qualify.
      if (cjk.test(v) || (v.split(/\s+/u).length >= 3 && /\p{L}/u.test(v) && !/^\d{4}-\d{2}-\d{2}[T ]/.test(v))) prose.push(value);
    } else if (Array.isArray(value)) {
      for (const v of value) walk(v, depth + 1);
    } else if (value !== null && typeof value === 'object') {
      const o = value as Record<string, unknown>;
      if (typeof o.conversations_memory === 'string') known.push(o.conversations_memory);
      if (o.project_memories !== null && typeof o.project_memories === 'object') {
        for (const v of Object.values(o.project_memories as Record<string, unknown>)) if (typeof v === 'string') known.push(v);
      }
      for (const v of Object.values(o)) walk(v, depth + 1);
    }
  };
  walk(data, 0);
  return { text: (known.length > 0 ? known : prose).join('\n'), json: true };
}

// ---- the whole paste ---------------------------------------------------------------

/**
 * Splits a pasted memory export into statements with suggested categories.
 * Exact repeats within the paste are kept once. A line longer than one memory
 * may be is split into its sentences; a sentence that is still too long is
 * left out and counted, as are the assistant's own remarks around the list.
 */
export function parseAssistantExport(text: string): ParsedImport {
  if (typeof text !== 'string' || text.trim().length === 0) throw new ImportTextError('Nothing to import: the text is empty.');
  if (text.length > IMPORT_LIMITS.textChars) throw new ImportTextError(`The text is too long (at most ${IMPORT_LIMITS.textChars.toLocaleString('en-US')} characters). Paste it in parts.`);
  const statements: ImportStatement[] = [];
  const source = textOfJsonExport(text);
  const split = lines(source.text.normalize('NFC'));
  const skipped = { duplicate: 0, too_long: 0, over_limit: 0, filler: split.filler };
  const seen = new Set<string>();
  for (const line of split.lines) {
    // A line is one statement. A line too long to be one, and the paragraphs of a JSON export, are split into sentences.
    const parts = source.json || codePoints(line.text) > IMPORT_LIMITS.statementChars ? sentences(line.text) : [line.text];
    for (const content of parts) {
      const length = codePoints(content);
      if (length < IMPORT_LIMITS.minChars || !/[\p{L}\p{N}]/u.test(content)) continue;
      if (length > IMPORT_LIMITS.statementChars) { skipped.too_long++; continue; }
      const key = content.toLowerCase();
      if (seen.has(key)) { skipped.duplicate++; continue; }
      seen.add(key);
      if (statements.length >= IMPORT_LIMITS.statements) { skipped.over_limit++; continue; }
      statements.push({ content, ...suggestCategory(content, line), ...(line.observed_at !== undefined && { observed_at: line.observed_at }) });
    }
  }
  if (statements.length === 0) throw new ImportTextError('No statements were found in the text.');
  return { statements, skipped };
}
