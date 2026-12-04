/**
 * @file js/rules.js — Merchant Normalization ("כמה אני משלם לכל אתר/חברה") & Auto-Categorization
 *
 * Implements PRD Section 3.א:
 * - Local Merchant Normalization Algorithm unifying noisy billing lines
 *   (e.g., `APPLE.COM/BILL`, `AMZN MKTP`, HMO clinics, insurance carriers, supermarket branches)
 *   into crystal-clear canonical brand names.
 * - Priority-ordered Rule Engine & Smart Rule Suggestion for Israeli & global merchants.
 */
'use strict';

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'at', 'to', 'in', 'on', 'of', 'for', 'and', 'or',
  'is', 'it', 'by', 'from', 'with', 'inc', 'llc', 'ltd', 'co', 'corp',
  'payment', 'purchase', 'pos', 'debit', 'credit', 'card', 'transaction',
  'בע"מ', 'בעמ', 'סניף', 'קניון', 'ישראל', 'תשלום', 'הוראת', 'קבע',
]);

/**
 * Canonical brand unification dictionary (PRD Section 3.א bullet 1).
 * Ordered from most specific to general.
 */
const BRAND_NORMALIZATION_MAP = [
  // Global Tech & E-Commerce
  { patterns: ['apple.com/bill', 'itunes.com', 'apple services', 'אפל'], brand: 'Apple Services (אפל)' },
  { patterns: ['amzn mktp', 'amazon.com', 'amzn.com', 'amz*', 'prime video', 'אמזון'], brand: 'Amazon (אמזון)' },
  { patterns: ['google *youtube', 'youtube premium', 'youtube.com', 'יוטיוב'], brand: 'YouTube' },
  { patterns: ['google *', 'google one', 'google play', 'google storage'], brand: 'Google Services' },
  { patterns: ['netflix', 'נטפליקס'], brand: 'נטפליקס (Netflix)' },
  { patterns: ['spotify', 'ספוטיפיי'], brand: 'ספוטיפיי (Spotify)' },
  { patterns: ['disney plus', 'disney+', 'דיסני'], brand: 'דיסני+ (Disney+)' },
  { patterns: ['openai', 'chatgpt'], brand: 'OpenAI / ChatGPT' },
  { patterns: ['aliexpress', 'עלי אקספרס', 'אלי אקספרס'], brand: 'AliExpress (עלי אקספרס)' },
  { patterns: ['shein', 'שיין'], brand: 'SHEIN' },
  { patterns: ['booking.com', 'בוקינג'], brand: 'Booking.com' },
  { patterns: ['airbnb'], brand: 'Airbnb' },

  // Israeli HMOs (קופות חולים)
  { patterns: ['מכבי שירותי בריאות', 'מכבי שב"ן', 'מכבידנט', 'מכבי טבעי', 'קופ"ח מכבי', 'maccabi'], brand: 'קופת חולים מכבי' },
  { patterns: ['שירותי בריאות כללית', 'כללית מושלם', 'כללית סמייל', 'קופ"ח כללית', 'clalit'], brand: 'שירותי בריאות כללית' },
  { patterns: ['קופת חולים מאוחדת', 'מאוחדת שירותי', 'מאוחדת עדיף', 'מאוחדת'], brand: 'קופת חולים מאוחדת' },
  { patterns: ['לאומית שירותי בריאות', 'קופ"ח לאומית'], brand: 'לאומית שירותי בריאות' },

  // Israeli Insurance Companies (ביטוח)
  { patterns: ['הראל חברה לביטוח', 'הראל ביטוח', 'הראל בריאות', 'הראל חיים'], brand: 'הראל ביטוח' },
  { patterns: ['מגדל חברה לביטוח', 'מגדל ביטוח'], brand: 'מגדל ביטוח' },
  { patterns: ['הפניקס', 'פניקס ביטוח'], brand: 'הפניקס ביטוח' },
  { patterns: ['מנורה מבטחים', 'מנורה ביטוח'], brand: 'מנורה מבטחים' },
  { patterns: ['כלל חברה לביטוח', 'כלל ביטוח'], brand: 'כלל ביטוח' },
  { patterns: ['ביטוח ישיר', 'איי.די.איי', 'idi ביטוח'], brand: 'ביטוח ישיר (IDI)' },
  { patterns: ['ליברה חברה לביטוח', 'ליברה ביטוח', 'ליברה'], brand: 'ליברה ביטוח' },
  { patterns: ['aig ישראל', 'aig ביטוח', 'aig'], brand: 'AIG ביטוח' },

  // Israeli Supermarkets (רשתות שיווק)
  { patterns: ['שופרסל', 'shufersal'], brand: 'שופרסל' },
  { patterns: ['רמי לוי', 'rami levi', 'rami levy'], brand: 'רמי לוי שיווק השקמה' },
  { patterns: ['יוחננוף', 'yohananof'], brand: 'יוחננוף' },
  { patterns: ['ויקטורי', 'victory'], brand: 'ויקטורי' },
  { patterns: ['אושר עד', 'osher ad'], brand: 'אושר עד' },
  { patterns: ['טיב טעם', 'tiv taam'], brand: 'טיב טעם' },
  { patterns: ['חצי חינם'], brand: 'חצי חינם' },
  { patterns: ['קרפור', 'carrefour'], brand: 'קרפור (Carrefour)' },
  { patterns: ['מחסני השוק'], brand: 'מחסני השוק' },
  { patterns: ['am:pm', 'ampm'], brand: 'AM:PM' },
  { patterns: ['סופר יודה'], brand: 'סופר יודה' },

  // Dining & Delivery (משלוחים ובתי קפה)
  { patterns: ['wolt', 'וולט'], brand: 'וולט (Wolt)' },
  { patterns: ['תן ביס', '10bis'], brand: 'תן ביס (10bis)' },
  { patterns: ['משלוחה'], brand: 'משלוחה' },
  { patterns: ['ארומה', 'aroma'], brand: 'ארומה' },
  { patterns: ['לנדוור', 'landwer'], brand: 'קפה לנדוור' },
  { patterns: ['גולדה', 'golda'], brand: 'גלידה גולדה' },
  { patterns: ['רולדין', 'roladin'], brand: 'רולדין' },
  { patterns: ['מקדונלד', 'mcdonald'], brand: 'מקדונלד׳ס' },

  // Pharm & Retail
  { patterns: ['סופר-פארם', 'סופר פארם', 'super-pharm', 'super pharm'], brand: 'סופר-פארם' },
  { patterns: ['be פארם', 'בי פארם', 'be pharm'], brand: 'Be פארם' },
  { patterns: ['ksp', 'קיי.אס.פי'], brand: 'KSP מחשבים וסלולר' },
  { patterns: ['אייבורי', 'ivory'], brand: 'אייבורי (Ivory)' },
  { patterns: ['איקאה', 'ikea'], brand: 'איקאה (IKEA)' },
  { patterns: ['זארה', 'zara'], brand: 'זארה (Zara)' },
  { patterns: ['טרמינל איקס', 'terminal x'], brand: 'Terminal X' },

  // Telecom, TV & Utilities (תקשורת ותשתיות)
  { patterns: ['חברת החשמל', 'חברת חשמל', 'iec'], brand: 'חברת החשמל' },
  { patterns: ['מי אביבים'], brand: 'מי אביבים (מים)' },
  { patterns: ['פזגז'], brand: 'פזגז' },
  { patterns: ['אמישראגז'], brand: 'אמישראגז' },
  { patterns: ['סופרגז'], brand: 'סופרגז' },
  { patterns: ['בזק בינלאומי'], brand: 'בזק בינלאומי' },
  { patterns: ['בזק', 'bezeq'], brand: 'בזק' },
  { patterns: ['הוט מובייל', 'hot mobile'], brand: 'הוט מובייל' },
  { patterns: ['הוט טלקום', 'הוט נט', 'hot net'], brand: 'הוט (HOT)' },
  { patterns: ['יס טלוויזיה', 'yes tv', 'sting tv', 'סטינג'], brand: 'יס / STING TV' },
  { patterns: ['פרטנר', 'partner'], brand: 'פרטנר (Partner)' },
  { patterns: ['סלקום', 'cellcom'], brand: 'סלקום (Cellcom)' },
  { patterns: ['פלאפון', 'pelephone'], brand: 'פלאפון' },
  { patterns: ['גולן טלקום'], brand: 'גולן טלקום' },

  // Transport & Fuel
  { patterns: ['פנגו', 'pango'], brand: 'פנגו (Pango)' },
  { patterns: ['סלופארק', 'cellopark'], brand: 'סלופארק' },
  { patterns: ['רב-קו', 'רב קו', 'rav kav'], brand: 'רב-קו' },
  { patterns: ['רכבת ישראל'], brand: 'רכבת ישראל' },
  { patterns: ['סונול', 'sonol'], brand: 'סונול' },
  { patterns: ['דור אלון'], brand: 'דור אלון' },
  { patterns: ['פז תחנת', 'פז ילו', 'yellow'], brand: 'פז / Yellow' },
  { patterns: ['כביש 6', 'דרך ארץ'], brand: 'כביש 6' },
  { patterns: ['גט טקסי', 'gett'], brand: 'Gett מוניות' },
  { patterns: ['יאנגו', 'yango'], brand: 'Yango מוניות' },
];

function buildMatcher(rule) {
  const op = rule.operator;
  const val = String(rule.value || '');
  if (op === 'regex') {
    const re = new RegExp(val, 'i');
    return (text) => re.test(text);
  }
  const lowerVal = val.toLowerCase();
  if (op === 'contains') return (text) => text.toLowerCase().includes(lowerVal);
  if (op === 'equals') return (text) => text.toLowerCase() === lowerVal;
  if (op === 'startsWith') return (text) => text.toLowerCase().startsWith(lowerVal);
  return () => false;
}

function extractKeywords(description) {
  if (!description) return [];
  const tokens = description
    .toLowerCase()
    .replace(/[^a-z0-9\u0590-\u05FF\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .filter((t) => !/^\d+$/.test(t))
    .filter((t) => !STOP_WORDS.has(t));

  const seen = new Set();
  const unique = [];
  for (const t of tokens) {
    if (!seen.has(t)) {
      seen.add(t);
      unique.push(t);
    }
  }
  unique.sort((a, b) => b.length - a.length);
  return unique;
}

window.Rules = {

  /**
   * Normalize messy Israeli/global billing lines into a clean canonical merchant brand.
   * Powers the "כמה אני משלם לכל אתר/חברה" cumulative monthly & annual vendor table.
   *
   * @param {string} rawOrCleanDescription
   * @returns {string}
   */
  normalizeMerchant(rawOrCleanDescription) {
    if (!rawOrCleanDescription) return 'לא ידוע';
    let s = String(rawOrCleanDescription)
      .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
      .trim();

    // Strip PAYPAL * wrapper first to expose underlying vendor
    s = s.replace(/^PAYPAL\s*\*\s*/i, '');

    const lower = s.toLowerCase();
    for (const entry of BRAND_NORMALIZATION_MAP) {
      if (entry.patterns.some(p => lower.includes(p))) {
        return entry.brand;
      }
    }

    // Heuristic cleanup for unrecognized merchants: strip branch IDs, store numbers, trailing cities, Ltd
    let cleaned = (window.Parser && window.Parser.cleanDescription)
      ? window.Parser.cleanDescription(s)
      : s;

    cleaned = cleaned
      .replace(/\s*#\s*\d+/g, '')
      .replace(/\s*\*\s*[A-Za-z0-9]+/g, '')
      .replace(/\b(בע"מ|בעמ|ltd\.?|inc\.?|corp\.?)\b/gi, '')
      .replace(/\s+סניף\s+\S+(\s+\S+)?$/g, '')
      .replace(/\s*-\s*תשלום.*$/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();

    return cleaned || s || 'לא ידוע';
  },

  async applyRules(transactions, rules) {
    if (!transactions || transactions.length === 0) return 0;

    if (!rules) {
      rules = await window.DB.getRules();
    }
    rules = rules
      .filter((r) => r.enabled !== false)
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));

    if (rules.length === 0) return 0;

    const compiled = rules.map((r) => ({
      matcher: buildMatcher(r),
      field: r.field,
      categoryId: r.targetCategory,
    }));

    let categorized = 0;

    for (const tx of transactions) {
      // Ensure normalizedMerchant is populated as well
      if (!tx.normalizedMerchant) {
        tx.normalizedMerchant = this.normalizeMerchant(tx.rawDescription || tx.cleanDescription);
      }
      for (const { matcher, field, categoryId } of compiled) {
        const text = tx[field] || tx.rawDescription || tx.cleanDescription;
        if (text != null && matcher(text)) {
          tx.categoryId = categoryId;
          categorized++;
          break;
        }
      }
    }

    return categorized;
  },

  suggestRule(transaction) {
    if (!transaction || !transaction.categoryId) return null;
    const keywords = extractKeywords(transaction.cleanDescription || transaction.rawDescription);
    if (keywords.length === 0) return null;
    const keyword = keywords[0];

    return {
      field: 'cleanDescription',
      operator: 'contains',
      value: keyword,
      targetCategory: transaction.categoryId,
      priority: 50,
      enabled: true,
      label: `כלל אוטומטי: "${keyword}"`,
    };
  },

  testRule(rule, transactions) {
    const matcher = buildMatcher(rule);
    const matches = [];
    const falsePositives = [];

    for (const tx of transactions) {
      const text = tx[rule.field];
      if (text != null && matcher(text)) {
        matches.push(tx);
        if (tx.categoryId != null && tx.categoryId !== rule.targetCategory) {
          falsePositives.push(tx);
        }
      }
    }
    return { matches, falsePositives };
  },

  getDefaultRules() {
    const r = (value, targetCategory, priority, label, field = 'cleanDescription') => ({
      field,
      operator: 'contains',
      value,
      targetCategory,
      priority,
      enabled: true,
      label: label || value,
    });

    return [
      /* ---- מזון וסופרמרקט ---- */
      r('שופרסל',          'supermarket', 10, 'שופרסל → מזון וסופר'),
      r('shufersal',       'supermarket', 10, 'Shufersal → מזון וסופר'),
      r('רמי לוי',         'supermarket', 10, 'רמי לוי → מזון וסופר'),
      r('rami levi',       'supermarket', 10, 'Rami Levi → מזון וסופר'),
      r('rami levy',       'supermarket', 10, 'Rami Levy → מזון וסופר'),
      r('יוחננוף',         'supermarket', 10, 'יוחננוף → מזון וסופר'),
      r('ויקטורי',         'supermarket', 10, 'ויקטורי → מזון וסופר'),
      r('אושר עד',         'supermarket', 10, 'אושר עד → מזון וסופר'),
      r('טיב טעם',         'supermarket', 10, 'טיב טעם → מזון וסופר'),
      r('חצי חינם',        'supermarket', 10, 'חצי חינם → מזון וסופר'),
      r('קרפור',           'supermarket', 10, 'קרפור → מזון וסופר'),
      r('carrefour',       'supermarket', 10, 'Carrefour → מזון וסופר'),
      r('מחסני השוק',      'supermarket', 10, 'מחסני השוק → מזון וסופר'),
      r('am:pm',           'supermarket', 10, 'AM:PM → מזון וסופר'),
      r('סופר יודה',       'supermarket', 10, 'סופר יודה → מזון וסופר'),
      r('מכולת',           'supermarket', 15, 'מכולת → מזון וסופר'),

      /* ---- מסעדות ומשלוחים ---- */
      r('wolt',            'dining', 10, 'Wolt → מסעדות ומשלוחים'),
      r('וולט',            'dining', 10, 'וולט → מסעדות ומשלוחים'),
      r('תן ביס',          'dining', 10, 'תן ביס → מסעדות ומשלוחים'),
      r('10bis',           'dining', 10, '10bis → מסעדות ומשלוחים'),
      r('משלוחה',          'dining', 10, 'משלוחה → מסעדות ומשלוחים'),
      r('ארומה',           'dining', 10, 'ארומה → בתי קפה'),
      r('גרג',             'dining', 10, 'קפה גרג → בתי קפה'),
      r('לנדוור',          'dining', 10, 'לנדוור → מסעדות'),
      r('מקדונלד',         'dining', 10, 'מקדונלדס → מזון מהיר'),
      r('גולדה',           'dining', 10, 'גולדה → גלידה ומסעדות'),
      r('רולדין',          'dining', 10, 'רולדין → מאפייה'),

      /* ---- תחבורה, חניה ודלק ---- */
      r('פנגו',            'transport', 10, 'פנגו → חניה ותחבורה'),
      r('pango',           'transport', 10, 'Pango → חניה ותחבורה'),
      r('סלופארק',         'transport', 10, 'סלופארק → חניה'),
      r('רב-קו',           'transport', 10, 'רב-קו → תחבורה ציבורית'),
      r('רב קו',           'transport', 10, 'רב קו → תחבורה ציבורית'),
      r('רכבת ישראל',      'transport', 10, 'רכבת ישראל → תחבורה'),
      r('סונול',           'transport', 10, 'סונול → דלק'),
      r('דור אלון',        'transport', 10, 'דור אלון → דלק'),
      r('פז',              'transport', 15, 'פז → דלק'),
      r('דלק',             'transport', 20, 'דלק → דלק'),
      r('כביש 6',          'transport', 10, 'כביש 6 → אגרות כביש'),
      r('דרך ארץ',         'transport', 10, 'כביש 6 → אגרות כביש'),
      r('יאנגו',           'transport', 10, 'יאנגו → מוניות'),
      r('gett',            'transport', 10, 'Gett → מוניות'),

      /* ---- דיור, משכנתא וארנונה ---- */
      r('ארנונה',          'housing', 10, 'ארנונה → דיור'),
      r('עיריית',          'housing', 10, 'עירייה → ארנונה ודיור'),
      r('שכר דירה',        'housing', 10, 'שכר דירה → דיור'),
      r('משכנתא',          'housing', 10, 'משכנתא → דיור'),

      /* ---- חשבונות: חשמל, מים, גז ---- */
      r('חברת חשמל',       'utilities', 10, 'חברת החשמל → חשבונות'),
      r('חברת החשמל',      'utilities', 10, 'חברת החשמל → חשבונות'),
      r('חשמל',            'utilities', 15, 'חשמל → חשבונות'),
      r('מי אביבים',       'utilities', 10, 'מי אביבים → מים'),
      r('תאגיד מים',       'utilities', 10, 'תאגיד מים → מים'),
      r('פזגז',            'utilities', 10, 'פזגז → גז'),
      r('אמישראגז',        'utilities', 10, 'אמישראגז → גז'),
      r('סופרגז',          'utilities', 10, 'סופרגז → גז'),

      /* ---- תקשורת ואינטרנט ---- */
      r('בזק',             'telecom', 10, 'בזק → תקשורת'),
      r('הוט',             'telecom', 10, 'הוט → תקשורת ואינטרנט'),
      r('יס טלוויזיה',     'telecom', 10, 'יס → טלוויזיה'),
      r('פרטנר',           'telecom', 10, 'פרטנר → תקשורת'),
      r('סלקום',           'telecom', 10, 'סלקום → תקשורת'),
      r('פלאפון',          'telecom', 10, 'פלאפון → תקשורת'),
      r('גולן טלקום',      'telecom', 10, 'גולן טלקום → תקשורת'),

      /* ---- בריאות, קופ"ח ופארם ---- */
      r('סופר-פארם',       'health', 10, 'סופר-פארם → בריאות ופארם'),
      r('סופר פארם',       'health', 10, 'סופר-פארם → בריאות ופארם'),
      r('מכבי',            'health', 12, 'קופ"ח מכבי → בריאות'),
      r('כללית',           'health', 12, 'קופ"ח כללית → בריאות'),
      r('מאוחדת',          'health', 12, 'קופ"ח מאוחדת → בריאות'),
      r('לאומית',          'health', 15, 'לאומית → בריאות'),
      r('הולמס פלייס',     'health', 10, 'הולמס פלייס → כושר ובריאות'),

      /* ---- חינוך וחוגים ---- */
      r('צהרון',           'education', 10, 'צהרון → חינוך'),
      r('גן ילדים',        'education', 10, 'גן ילדים → חינוך'),
      r('מעון יום',        'education', 10, 'מעון יום → חינוך'),
      r('חוג',             'education', 15, 'חוגים → חינוך'),
      r('מתנ"ס',           'education', 15, 'מתנ"ס → חינוך'),

      /* ---- ועד בית ---- */
      r('ועד בית',         'house_committee', 5, 'ועד בית → ועד בית'),

      /* ---- קניות ולבית ---- */
      r('איקאה',           'shopping', 10, 'איקאה → לבית'),
      r('זארה',            'shopping', 10, 'זארה → ביגוד'),
      r('פוקס',            'shopping', 10, 'פוקס → ביגוד'),
      r('קסטרו',           'shopping', 10, 'קסטרו → ביגוד'),
      r('ksp',             'shopping', 10, 'KSP → אלקטרוניקה'),
      r('אייבורי',         'shopping', 10, 'אייבורי → מחשבים'),
      r('amzn',            'shopping', 10, 'AMZN MKTP → קניות אונליין', 'rawDescription'),
      r('amazon',          'shopping', 12, 'Amazon → קניות אונליין'),
      r('aliexpress',      'shopping', 12, 'AliExpress → קניות אונליין'),
      r('shein',           'shopping', 12, 'SHEIN → ביגוד אונליין'),

      /* ---- מנויים וסטרימינג ---- */
      r('נטפליקס',         'subscriptions', 10, 'נטפליקס → מנויים'),
      r('netflix',         'subscriptions', 10, 'Netflix → מנויים'),
      r('ספוטיפיי',        'subscriptions', 10, 'ספוטיפיי → מנויים'),
      r('spotify',         'subscriptions', 10, 'Spotify → מנויים'),
      r('youtube',         'subscriptions', 10, 'YouTube → מנויים'),
      r('disney',          'subscriptions', 10, 'Disney+ → מנויים'),
      r('apple.com/bill',  'subscriptions', 8,  'Apple Services → מנויים', 'rawDescription'),
      r('openai',          'subscriptions', 10, 'ChatGPT → מנויים'),

      /* ---- ביטוח ועמלות ---- */
      r('הראל',            'insurance', 10, 'הראל → ביטוח'),
      r('מגדל ביטוח',      'insurance', 10, 'מגדל → ביטוח'),
      r('הפניקס',          'insurance', 10, 'הפניקס → ביטוח'),
      r('מנורה מבטחים',    'insurance', 10, 'מנורה → ביטוח'),
      r('כלל ביטוח',       'insurance', 10, 'כלל → ביטוח'),
      r('ביטוח ישיר',      'insurance', 10, 'ביטוח ישיר → ביטוח'),
      r('ליברה',           'insurance', 10, 'ליברה → ביטוח'),
      r('aig',             'insurance', 10, 'AIG → ביטוח'),
      r('עמלת',            'insurance', 15, 'עמלות בנק/כרטיס → פיננסים'),

      /* ---- משכורת והכנסות ---- */
      r('משכורת',          'salary', 5, 'משכורת → הכנסה'),
      r('שכר עבודה',       'salary', 5, 'שכר עבודה → הכנסה'),
      r('salary',          'salary', 5, 'Salary → הכנסה'),
      r('ביטוח לאומי',     'allowances', 5, 'ביטוח לאומי → קצבאות'),
    ];
  },
};
