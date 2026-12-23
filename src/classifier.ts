// Content classification for sensitivity (spec 4.3, 9.5): recognises health,
// finance and identity content, in English and Chinese, so that a memory filed
// under a less sensitive category is raised and waits for the owner.
//
// The spec leaves the reference rules open (OPEN-QUESTIONS, "Content
// classifier"). These are this node's baseline rules; a node MAY add better ones.
//
// They lean toward catching: a statement wrongly taken for health or finance
// waits for the owner, who approves it in one step, while one wrongly let
// through is readable by every agent with a grant for the category it was
// filed under. They are word rules, so a paraphrase with none of the words
// passes; the owner's review is the check that remains.
import { detectionText, stringsIn } from './risk.ts';

export type SensitiveClass = 'health' | 'finance' | 'identity';

export interface Classification {
  class: SensitiveClass;
  /** Where the owner might file it instead. */
  suggested_category: string;
}

const HEALTH_EN = new RegExp(
  [
    // conditions and diagnoses
    '\\b(?:(?:pre)?diabet(?:es|ic)|cancer|tumou?rs?|leukemia|lymphoma|asthma(?:tic)?|depress(?:ion|ed)|anxiety disorder|panic (?:attacks?|disorder)|bipolar|schizophreni[ac]|adhd|autis(?:m|tic)|asperger|epilep(?:sy|tic)|seizures?|hypertension|high blood pressure|heart (?:disease|attacks?|condition|failure)|strokes?|(?:osteo)?arthritis|migraines?|insomnia|sleep apnea|hiv|aids|hepatitis|tuberculosis|covid|alzheimer|dementia|parkinson|multiple sclerosis|cerebral palsy|crohn|ibs|celiac|eczema|psoriasis|anemi[ac]|anaemi[ac]|(?:hypo|hyper)?thyroid(?:ism)?|pcos|endometriosis|infertil(?:e|ity)|pregnan(?:t|cy)|miscarriage|ptsd|ocd|eating disorders?|anorexi[ac]|bulimi[ac]|addict(?:ion|ed)|alcoholi(?:c|sm)|allerg(?:y|ies|ic)|intoleran(?:t|ce)|disabilit(?:y|ies)|chronic (?:\\w+ )?(?:pain|illness|condition|disease)|high cholesterol|obes(?:e|ity))\\b',
    '\\b(?:diagnos(?:ed|is|es)|suffers? from|symptoms?|medical (?:condition|history|record)|disorders?|syndrome|illness|disease|infections?|surger(?:y|ies)|chemotherapy|radiotherapy|dialysis|transplant|rehab|hospitali[sz]ed|in remission|blood (?:pressure|sugar|glucose|test|type)|heart rate|cholesterol|bmi|body mass index)\\b',
    // everyday illness, injuries and visits. An appointment with a doctor or dentist is left alone: it is what a
    // calendar holds every week and names no condition, while a specialist or a hospital stay says more.
    '\\b(?:(?:has|have|had|with|from|for|about (?:his|her|their)|his|her|their|my) anxiety|burn(?:ed|t) out|trouble sleeping|can\'?t sleep|back pain|headaches?|the flu|a fever|concussion|fractured?|broke (?:his|her|their|my|a|an) (?:leg|arm|wrist|ankle|foot|hand|nose|rib|hip|collarbone)|is sick|feels? (?:dizzy|nauseous)|nausea|hearing loss|hard of hearing|visually impaired|crutches|amputee)\\b',
    '\\b(?:therapist|psychiatrist|psychologist|oncologist|cardiologist|neurologist|dermatologist|gyna?ecologist|urologist|endocrinologist|physiotherapist|chiropractor|fertility (?:doctor|specialist|clinic)|(?:in|to|at|from) (?:the )?hospital|(?:to|in) the er|emergency room|biopsy|mri|ct scan|x-ray|ultrasound|colonoscopy|endoscopy|lasik|c-section)\\b',
    // medication
    '\\b(?:medications?|medicines?|prescri(?:bed|ption)s?|dosage|dose of|pills?|tablets?|injections?|insulin|inhaler|antidepressants?|antibiotics?|antihistamines?|painkillers?|opioids?|steroids?|beta blockers?|blood thinners?|contracepti(?:on|ve)|chemo|vaccin(?:e|ated|ation)|testosterone|estrogen|melatonin)\\b',
    '\\b\\d+(?:\\.\\d+)?\\s?(?:mg|mcg|µg|ml|iu)\\b',
    '\\b\\w+(?:statin|prazole|sartan|olol|cillin|mycin|oxetine|azepam|triptan|formin|gliptin|dipine)\\b',
    '\\b(?:metformin|ozempic|wegovy|sertraline|fluoxetine|prozac|zoloft|xanax|adderall|ritalin|lisinopril|amlodipine|omeprazole|levothyroxine|ibuprofen|paracetamol|acetaminophen|aspirin|warfarin|lithium|tylenol|advil|zyrtec|claritin|benadryl)\\b',
    '\\b(?:lexapro|escitalopram|celexa|citalopram|paxil|wellbutrin|bupropion|cymbalta|effexor|venlafaxine|trazodone|seroquel|abilify|lamictal|klonopin|valium|ativan|ambien|vyvanse|concerta|strattera|humira|eliquis|synthroid|lipitor|crestor|ventolin|albuterol|epipen|gabapentin|tramadol|oxycodone|codeine|viagra|cialis|finasteride|accutane|mounjaro|zepbound|semaglutide|tirzepatide|methadone|suboxone|naltrexone|prednisone)\\b',
    '\\b(?:takes?|taking|is on|was on|started|switched to|came off|stopped taking)\\b[^.!?]{0,40}?\\b(?:for (?:his|her|their|the) (?:anxiety|depression|adhd|blood pressure|cholesterol|thyroid|heart|pain|sleep|mood|migraines?|allerg(?:y|ies)|asthma|diabetes)|meds)\\b',
    '\\b(?:sees?|seeing|visits?) (?:a |an |the |their |his |her )?(?:counsell?or|shrink)\\b',
    // mental health and treatment that names no condition
    '\\b(?:(?:is |are |was |been |goes? to |going to |went to |in |started |starting |attends? |does |doing )(?:talk |couples |group |family |cognitive |behaviou?ral |speech |occupational |physical |hormone (?:replacement )?)?therapy|psychotherapy|physiotherapy|cbt sessions?|counsell?ing sessions?|mental (?:health|illness|breakdown)|nervous breakdown|suicid(?:e|al)|self[- ]harm|sick leave|medical leave|sober (?:for|since)|aa meetings?|overdosed?)\\b',
    // reproductive and sexual health
    '\\b(?:abortion|ivf|fertility treatment|egg freezing|menopaus(?:e|al)|hrt|hormone (?:replacement|therapy|blockers)|birth control|the pill|iud|vasectomy|erectile dysfunction|sexually transmitted|herpes|chlamydia|gonorrh(?:o)?ea|syphilis|hpv|expecting a baby|trying to conceive|breastfeeding|(?:her|my) period|gender (?:transition|dysphoria|affirming))\\b',
    // body metrics and aids
    '\\b(?:weighs?\\b|(?<!font )weight(?: is\\b| of\\b|:)|body ?fat\\b|resting heart rate\\b|blood oxygen\\b|spo2\\b|a1c\\b|hba1c\\b)[^.!?]{0,20}?\\d+(?:\\.\\d+)?\\s?(?:kg|kilos?|lbs?|pounds|stone|%|bpm)',
    '\\b(?:wheelchair|hearing aids?|pacemaker|insulin pump|cpap|prosthe(?:sis|tic)|glucose monitor|is (?:deaf|blind|paralyzed|paralysed)|legally blind|colou?r[- ]?blind|on the (?:autism )?spectrum|neurodivergent|dyslexi[ac]|special needs)\\b',
  ].join('|'),
  'i',
);

// A Chinese term is two or three characters with no spaces around it, so each rule that also occurs
// inside an unrelated everyday phrase names the neighbours that rule it out ("通过敏捷" is not 过敏).
const HEALTH_ZH = new RegExp(
  [
    '糖尿病|高血压|高血脂|心脏病|冠心病|癌症|(?<!懒)癌|肿瘤|白血病|哮喘|抑郁|焦虑|躁郁|双相|精神分裂|自闭|强迫症|多动症|癫痫|中风(?![险格])|脑梗|关节炎|偏头痛|头[疼痛]|失眠|艾滋|乙肝|肝炎|肺炎|鼻炎|胃病|肺结核|新冠|流感|感冒|发烧|骨折|颈椎病|腰椎|阿尔茨海默|老年痴呆|帕金森|甲状腺|甲亢|三高|痛风|贫血|怀孕|孕期|孕妇|预产期|产检|流产|不孕|(?<!通)过敏(?!捷)|不耐受|残疾|慢性病',
    '确诊(?!断)|(?<!故障)诊断(?!网络|问题|工具|程序|日志)|病史|病历|症状|患有|患了|得了.{0,8}病|生病|住院|去医院|医院(?:复查|检查|看)|医生说|开过刀|手术(?!语)|化疗|放疗|透析|康复治疗|心理医生|心理咨询|精神科|看病|就诊|复诊|体检报告|血压|血糖|血脂|心率|胆固醇',
    '服药|吃药|用药|在吃.{0,10}药|服用(?!户)|药物|处方(?!便)|胰岛素|抗抑郁|降压|降糖药|安眠药|止痛药|抗生素|激素|疫苗|毫克|布洛芬|阿司匹林|二甲双胍|中药|西药|吃.{0,6}(?:药片|胶囊)|打了?[一两\\d]?针(?!对)|输液|挂号(?!信)|门诊|急诊|(?<!中)医保',
    '心理治疗|心理疏导|心理(?:疾病|问题|障碍|健康)|看心理|精神(?:疾病|病|障碍|问题)|自杀|轻生(?!活)|自残|自伤|戒毒|戒酒|酗酒|吸毒|成瘾|心脏不好',
    '堕胎|做了?人流|人流手术|打胎|试管婴儿|备孕|不育|更年期|避孕|月经(?!常)|例假|生理期|痛经|性病|梅毒|HIV',
    '残障|听障|视障|失明|失聪|耳聋|盲人|色盲|听力障碍|高度近视|(?<!系统|网站|服务|网络|交通)瘫痪|轮椅|助听器|起搏器|呼吸机|体重.{0,6}\\d|体脂|身高.{0,4}\\d{3}|\\d{2,3}\\s?公斤|血氧|近视.{0,4}\\d|病假|病休|康复期|化验(?!证)|核磁|CT检查|胃镜|肠镜|B超',
  ].join('|'),
  'u',
);

/** An amount of money in English text: a currency sign or word, or a "k" figure that is not a count of something else. */
const AMOUNT = '(?:[$€£¥]\\s?\\d|\\d[\\d,.]*\\s?(?:usd|sgd|aud|cad|hkd|dollars|euros|pounds|yuan|rmb|bucks|grand)\\b|\\d[\\d,.]*\\s?k\\b(?! (?:lines|loc|race|run|marathon|followers|users|steps|words|stars|subscribers|views|miles|km|tokens|requests|files|rows|points|commits)))';

const FINANCE_EN = new RegExp(
  [
    '\\b(?:earns?|earning|earned|is paid|gets paid|takes home)\\b[^.!?]{0,30}?\\d',
    `\\bmakes\\b[^.!?]{0,20}?(?:${AMOUNT}|\\d[\\d,.]*\\s?(?:thousand |million )?(?:\\w{3} )?(?:a year|per year|a month|per month|annually))`,
    '\\b(?:salary|income|wages?|paycheck|pay ?check|bonus|net worth|take-home pay|pension|inheritance|stock options?|equity grant)\\b',
    '\\b(?:in debt|debts?|owes?|owed|loan|loans|mortgage|overdraft|bankrupt(?:cy)?|credit (?:score|limit|card debt|card bill|rating)|arrears)\\b',
    '\\b(?:bank|account|savings|checking|brokerage|portfolio|401k|401\\(k\\)|ira|investment|super) (?:account )?balance\\b',
    `\\b(?:has|holds|saved|owns)\\b[^.!?]{0,20}?(?:${AMOUNT})[^.!?]{0,20}?\\b(?:in savings|in the bank|in stocks|in crypto|invested)\\b`,
    '\\btax (?:return|bracket|debt|bill)\\b',
    // income and money said other ways
    '\\b(?:monthly|annual|yearly|household|base|total) (?:income|pay(?! period)|salary|comp(?:ensation)?|earnings)\\b',
    '\\b(?:compensation|comp package|pay ?rise|pay cut|raise to|severance|unemployment benefits?|on benefits|welfare payments?|child support|alimony|six figures|seven figures|hourly rate|day rate|take[- ]home|life savings|(?:in|his|her|their|my) savings|401k|401\\(k\\)|superannuation|roth ira|is broke|struggling financially|maxed out|can\'?t afford)\\b',
    `\\ballowance of ${AMOUNT}`,
    '\\b(?:is on|gets|charges?)\\b[^.!?]{0,6}?[$€£¥]?\\d[\\d,.]*k? (?:a|an|per) (?:year|month|hour|day)\\b',
    `\\b(?:rent|mortgage payment|car payment|tuition|childcare) (?:is|of|costs?|comes to)\\b[^.!?]{0,12}?(?:${AMOUNT}|\\d{3,})`,
    `\\bpays?\\b[^.!?]{0,12}?(?:${AMOUNT}|\\d{1,3}(?:,\\d{3})+|\\d{3,})[^.!?]{0,20}?\\b(?:in|for|a month in|per month in) (?:rent|mortgage|tuition|childcare|taxes)\\b`,
    // accounts and holdings
    '\\b(?:bank|checking|savings|brokerage|investment|retirement|pension|trading|crypto) accounts?\\b',
    // A number said to be an account, card or bank code. The label must be followed by a digit: "his GitHub account is …" is not one.
    '\\b(?:account|card|iban|routing|sort code|swift|bic|bsb)\\s*(?:number|no\\.?|num|#|code)?\\s*(?:is\\b|:|=)?\\s*#?(?=[A-Z0-9-]{0,12}\\d)[A-Z0-9][A-Z0-9-]{3,}',
    '\\b(?:credit card|debit card|card|visa|mastercard|amex)\\s+(?:ending|ends)(?: in)?\\s*\\d{4}\\b',
    '\\b\\d+(?:[.,]\\d+)?\\s?(?:btc|bitcoins?|eth|ether|ethereum|usdt|usdc|sol|bnb|doge)\\b',
    '\\b(?:cold (?:storage|wallet)|hardware wallet|seed phrase|crypto (?:holdings|portfolio|wallet)|stock portfolio|portfolio is (?:up|down)|invest(?:s|ed) in)\\b',
    '\\b(?:owns?|holds?|bought|sold)\\b(?: \\w+){0,3} (?:shares|stocks?|crypto|bitcoin|ethereum|equity|rsus?)\\b',
    '\\bhas\\b[^.!?]{0,12}?\\d[\\d,.]*\\s?(?:shares (?:of|in)|stocks|rsus?)\\b',
    `\\b(?:invest(?:s|ed|ing)?|saves?|saved|lost|won|inherit(?:s|ed)?|borrow(?:s|ed)?|lent|donat(?:es|ed)|bought|paid|sold)\\b[^.!?]{0,30}?${AMOUNT}`,
    `\\b(?:(?<!token )budget|spends?|spending|spent)\\b[^.!?]{0,20}?${AMOUNT}[^.!?]{0,12}?\\b(?:a|per|each) (?:month|week|year)\\b`,
  ].join('|'),
  'i',
);

/** An amount of money in Chinese text: Arabic digits with a unit, or Chinese numerals with one. */
const AMOUNT_ZH = '(?:\\d+(?:\\.\\d+)?\\s?(?:[kK万千百]|块|元|刀|美元|美金)|[一二两三四五六七八九十百]+(?:千|万|百万|块|元)|[一二两三四五六七八九十]千)';

const FINANCE_ZH = new RegExp(
  [
    '(?<![吸接])收入(?![门站库])|工资(?!源)|月薪|年薪|薪水|薪资|薪酬|奖金|年终奖|存款|余额|负债|债务|还债|一身债|欠款|欠债|欠了|贷款|房贷|车贷|网贷|按揭|花呗|借呗|白条|借钱|信用卡(?:额度|刷爆|账单|欠)|信用评分|(?<!特)征信(?!息)|身家|净资产|总资产|资产状况|理财账户|股票账户|持仓(?!库)|养老金|公积金|个税|破产(?!品)|经济困难|没钱',
    '[月年日]入[\\d一二两三四五六七八九十百千万过]|税前|税后|底薪|时薪|提成|分红|津贴|退休金|低保(?!真)|失业金|抚养费|赡养费|积蓄|家底|还款|月供|首付|保单|保额|彩礼|(?<!文化|自然|世界)遗产|每月(?:花|开销|支出)',
    `(?:赚|挣|亏|存|欠|借|花|到手|补贴|预算|房租|租金|学费|零钱)了?.{0,6}${AMOUNT_ZH}`,
    '借给.{0,8}(?:钱|\\d)|(?<![整管处心料办受清代])理财(?![务经])|银行卡|储蓄卡|借记卡|信用卡号|卡号|开户行|银行账[户号]|账户余额|支付宝余额|微信余额|账号.{0,4}\\d{10,}',
    '基金(?!会).{0,6}(?:亏|赚|定投|买了|持有)|股票.{0,8}(?:亏|赚|买了|卖了|持有)|(?:买了?|定投|持有|卖了?).{0,8}(?:基金(?!会)|股票)|炒股|炒币|(?:\\d(?:\\.\\d+)?\\s?个?|持有|买了|卖了|囤了?)(?:比特币|以太坊|虚拟货币|加密货币)|(?:比特币|以太坊|虚拟货币|加密货币).{0,6}(?:持仓|亏|赚)|冷钱包|助记词',
  ].join('|'),
  'u',
);

const IDENTITY_EN = new RegExp(
  [
    '\\bpassport\\s*(?:number|no\\.?|num|#|id)\\b',
    '\\bpassport\\b[^.!?]{0,20}?\\b[A-Z]{0,2}\\d{6,9}\\b',
    '\\b(?:social security|ssn|national (?:id|identity|insurance)|nric|fin number|tax id|taxpayer id|tin|itin|driver[\'’]?s? licen[sc]e|driving licen[sc]e|id card|identity card|resident(?:ce)? permit|green card|visa)\\s*(?:number|no\\.?|num|#)\\b',
    '\\b(?:ssn|social security number|nric)\\b',
    '\\b(?:national id|tax id|tfn|medicare card|driver[\'’]?s? licen[sc]e|driving licen[sc]e)\\b[^.!?]{0,12}?(?:\\bis\\b|:|=|\\b[A-Z]?\\d[\\d -]{4,})',
    '\\b\\d{3}-\\d{2}-\\d{4}\\b',
    // residence and immigration papers
    '\\b(?:visa (?:status|expires|expiry|was (?:denied|refused|approved))|overstayed|(?:on|holds?|has) (?:an? )?(?:[a-z]-?\\d[a-z]?|\\d{3}|subclass \\d{3}|work|working holiday|student|spouse|partner|skilled|temporary|permanent residen(?:t|ce)) visa|h-?1b|green card|work permit|residen(?:ce|t) permit|permanent resident|undocumented (?:immigrant|migrant|worker|status)|(?:seeking )?asylum|refugee|immigration status|dual citizenship|citizenship application|(?:is|are|became) an? \\w+ citizen|nationality(?: is|:)|naturali[sz]ation (?:application|ceremony|interview|test)|naturali[sz]ed citizen|deport(?:ed|ation)|(?:holds?|has) an? \\w+ passport|passport (?:expires|expired|renewal)|birth certificate|marriage certificate|criminal record|court order|social insurance number|medicare number|health insurance (?:number|id)|tax file number|aadhaar|hukou)\\b',
    '\\b(?:fingerprints?|face ?id|face scan|facial (?:scan|recognition|template)|iris scan|retina scan|biometrics?|voice ?print|palm ?print|dna (?:profile|sample|test))\\b',
  ].join('|'),
  'i',
);
const IDENTITY_ZH = /护照号|护照.{0,6}[A-Z]\d{7,8}|护照.{0,4}(?:过期|到期)|有.{0,4}护照|身份证(?!明)|社保号|社保卡|驾照号|驾驶证号|驾驶证编号|居住证|暂住证|港澳通行证|军官证|户口|户籍|出生证明|结婚证|离婚证|居留(?:许可|卡|证)|绿卡|永居(?!住)|拿到了?PR|签证.{0,6}(?:类型|到期|被拒|过期|状态|下来)|工作签(?!到)|学生签(?!到)|配偶签|难民|庇护|遣返|入籍|国籍|是.{0,4}公民|办移民|(?<!方)案底(?!稿)|犯罪记录|医保卡号|税号|指纹|人脸信息|人脸识别|刷脸|面部识别|虹膜|声纹|生物特征|生物识别/u;

/** A Chinese resident identity number: 18 characters, a plausible birth date inside, and the right check character (GB 11643). */
const RESIDENT_ID = /(?<!\d)\d{17}[\dXx](?!\d)/g;
const RESIDENT_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
function holdsResidentId(text: string): boolean {
  for (const m of text.matchAll(RESIDENT_ID)) {
    const id = m[0];
    const year = Number(id.slice(6, 10));
    const month = Number(id.slice(10, 12));
    const day = Number(id.slice(12, 14));
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) continue;
    let sum = 0;
    for (let i = 0; i < 17; i++) sum += (id.charCodeAt(i) - 48) * RESIDENT_WEIGHTS[i]!;
    if ('10X98765432'[sum % 11] === id[17]!.toUpperCase()) return true;
  }
  return false;
}

/** An IBAN: country letters, two check digits and the account, which together leave 1 modulo 97 (ISO 13616). */
const IBAN = /\b[A-Za-z]{2}\d{2}(?: ?[A-Za-z0-9]{4}){2,7}(?: ?[A-Za-z0-9]{1,3})?\b/g;
function holdsIban(text: string): boolean {
  for (const m of text.matchAll(IBAN)) {
    const iban = m[0].replace(/ /g, '').toUpperCase();
    if (iban.length < 15 || iban.length > 34) continue;
    let rest = 0;
    for (const ch of iban.slice(4) + iban.slice(0, 4)) {
      const code = ch.charCodeAt(0);
      // A letter counts as two digits: A is 10, Z is 35.
      rest = code >= 65 ? (rest * 100 + code - 55) % 97 : (rest * 10 + code - 48) % 97;
    }
    if (rest === 1) return true;
  }
  return false;
}

/**
 * A payment card number: digits written together or in groups, that begin the way a card of that
 * length begins and pass the Luhn check. Both conditions keep other long numbers out: a timestamp,
 * a phone number, two dates side by side, or a phone's IMEI, which passes Luhn by design.
 *
 * The number may sit among other digits ("4111 1111 1111 1111 12/27", "Room 12 4111…"), so every
 * stretch of whole groups that is 13 to 19 digits long is tried, not only the longest.
 */
const DIGIT_GROUPS = /(?<![\d.])\d+(?:(?: - |[ \-–_\n])\d+)*(?![.]?\d)/g;
function looksLikeCard(digits: string): boolean {
  const n = digits.length;
  const two = Number(digits.slice(0, 2));
  const four = Number(digits.slice(0, 4));
  const first = digits[0];
  const shaped =
    (first === '4' && (n === 13 || n === 16 || n === 19)) // Visa
    || (n === 16 && ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720))) // Mastercard
    || (n === 15 && (two === 34 || two === 37)) // American Express
    || (n === 14 && (two === 36 || two === 38 || (two === 30 && Number(digits[2]) <= 5))) // Diners Club
    || (n === 16 && two === 35) // JCB
    || (first === '6' && n >= 16 && n <= 19); // Discover, UnionPay, Maestro
  if (!shaped) return false;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    let d = digits.charCodeAt(n - 1 - i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
function holdsCardNumber(text: string): boolean {
  for (const m of text.matchAll(DIGIT_GROUPS)) {
    // At most 24 groups are read: a card has at most 19 digits, and a longer list of numbers is not one.
    const groups = m[0].split(/\D+/).slice(0, 24);
    for (let from = 0; from < groups.length; from++) {
      let digits = '';
      for (let to = from; to < groups.length && digits.length < 19; to++) {
        digits += groups[to]!;
        if (digits.length >= 13 && digits.length <= 19 && looksLikeCard(digits)) return true;
      }
    }
  }
  return false;
}

const SUGGEST: Record<SensitiveClass, (text: string) => string> = {
  health: () => 'health.medical',
  finance: () => 'finance',
  identity: () => 'identity',
};

/**
 * Returns the restricted class the text belongs to, if any. Identity is
 * checked first, then health, then finance; all three are `restricted`, so the
 * order only affects the suggested category.
 */
export function classify(content: string, value?: unknown): Classification | undefined {
  // Read through the same normalization as the risk rules, so compatibility forms cannot hide a term.
  const text = [content, ...stringsIn(value)].map(detectionText).join(' . ');
  let cls: SensitiveClass | undefined;
  if (IDENTITY_EN.test(text) || IDENTITY_ZH.test(text) || holdsResidentId(text)) cls = 'identity';
  else if (HEALTH_EN.test(text) || HEALTH_ZH.test(text)) cls = 'health';
  else if (FINANCE_EN.test(text) || FINANCE_ZH.test(text) || holdsIban(text) || holdsCardNumber(text)) cls = 'finance';
  if (!cls) return undefined;
  return { class: cls, suggested_category: SUGGEST[cls](text) };
}
