/**
 * @file js/parser.js — Israeli Bank & Credit Card Statement Parser (CSV / XLS / XLSX)
 *
 * Implements PRD Section 1.2, Section 2.1 & Section 4:
 * - Native support for UTF-8 and legacy Israeli Windows-1255 (CP1255 / ISO-8859-8) encodings
 * - Built-in profile detection for Israeli Banks:
 *     בנק לאומי, בנק הפועלים, בנק דיסקונט, מזרחי-טפחות, הבנק הבינלאומי, וואן זירו (One Zero)
 *   and Credit Card Companies:
 *     כאל (Cal), מקס (Max), ישראכרט / אמריקן אקספרס (Isracard)
 * - Automatic separation between Transaction Date (מועד עסקה) & Monthly Billing Date (מועד חיוב)
 * - Automatic detection & parsing of Installment Transactions (עסקאות תשלומים, e.g. תשלום 2 מתוך 6)
 * - Foreign currency & transaction hour extraction + SHA-256 deduplication
 */
'use strict';

window.Parser = (() => {

  const BANK_PREFIXES = [
    'VISA DDA PUR', 'POS PURCHASE', 'POS DEBIT', 'ACH DEBIT', 'ACH CREDIT',
    'CHECKCARD', 'DEBIT CARD PURCHASE', 'EFTPOS', 'INTERNET TRANSFER', 'DIRECT DEBIT',
    'העברה בביט', 'העברה בפייבוקס', 'העברה ב-bit', 'העברה ב-Paybox', 'העב. בביט',
    'הוראת קבע', 'הו"ק', 'ה.קבע', 'חיוב כרטיס', 'עסקת כרטיס', 'משיכת מזומן',
    'הפקדת שיק', 'העברה בנקאית', 'העב.', 'תשלום באמצעות', 'רכישה רגילה',
  ];

  const MONTH_MAP = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
    apr: 4, april: 4, may: 5, jun: 6, june: 6,
    jul: 7, july: 7, aug: 8, august: 8, sep: 9, september: 9,
    oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
  };

  const BIDI_MARKS_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

  const pad2 = (n) => String(n).padStart(2, '0');

  const resolve4DigitYear = (y) => {
    if (y >= 100) return y;
    return y <= 49 ? 2000 + y : 1900 + y;
  };

  const parseMonth = (token) => {
    const num = parseInt(token, 10);
    if (!isNaN(num) && num >= 1 && num <= 12) return num;
    return MONTH_MAP[token.toLowerCase()] ?? NaN;
  };

  const looksNumeric = (s) => /^[(\s₪$€£]*-?\s*[\d.,]+\s*-?[)\s₪$€£]*$/.test(String(s || '').trim());

  const looksLikeDate = (s) => {
    const v = String(s || '').replace(BIDI_MARKS_RE, '').trim();
    if (!v) return false;
    if (/^\d{4}-\d{1,2}-\d{1,2}/.test(v)) return true;
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(v)) return true;
    if (/^\d{1,2}\.\d{1,2}\.\d{2,4}/.test(v)) return true;
    if (/^\d{1,2}-\d{1,2}-\d{2,4}/.test(v)) return true;
    if (/^\d{1,2}[- ][A-Za-z]{3,9}[- ]\d{2,4}$/.test(v)) return true;
    return false;
  };

  const titleCase = (s) =>
    s.replace(/[A-Za-z]+/g, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());

  // --------------------------------------------------------------------------
  // Encoding Detection (UTF-8 vs Windows-1255 Hebrew) & PapaParse-grade CSV
  // --------------------------------------------------------------------------

  /**
   * Decode an ArrayBuffer into a JavaScript string, auto-detecting UTF-8, UTF-16LE/BE,
   * and legacy Israeli Windows-1255 (CP1255) used by Israeli bank CSV exports.
   *
   * @param {ArrayBuffer} buffer
   * @returns {{ text: string, encoding: string }}
   */
  function decodeBufferSmart(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'UTF-8-BOM' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'UTF-16LE' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'UTF-16BE' };
    }

    // Attempt strict UTF-8 first
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { text, encoding: 'UTF-8' };
    } catch (_) {
      // Fallback to Windows-1255 (Israeli Hebrew legacy encoding)
      try {
        const text = new TextDecoder('windows-1255').decode(bytes);
        return { text, encoding: 'Windows-1255' };
      } catch (__) {
        return { text: new TextDecoder('iso-8859-8').decode(bytes), encoding: 'ISO-8859-8' };
      }
    }
  }

  /**
   * RFC-4180 compliant CSV / TSV parser with delimiter auto-detection (`,`, `;`, `\t`).
   * Preserves quoted newlines, escaped quotes `""`, and Hebrew strings without Excel mangling.
   *
   * @param {string} csvText
   * @returns {string[][]}
   */
  function parseCsvString(csvText) {
    const cleanText = String(csvText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const firstLines = cleanText.split('\n').slice(0, 10).join('\n');

    // Auto-detect delimiter
    const commaCount = (firstLines.match(/,/g) || []).length;
    const semiCount = (firstLines.match(/;/g) || []).length;
    const tabCount = (firstLines.match(/\t/g) || []).length;

    let delimiter = ',';
    if (tabCount > commaCount && tabCount > semiCount) delimiter = '\t';
    else if (semiCount > commaCount) delimiter = ';';

    const rows = [];
    let currentRow = [];
    let currentCell = '';
    let inQuotes = false;

    for (let i = 0; i < cleanText.length; i++) {
      const ch = cleanText[i];
      const next = cleanText[i + 1];

      if (inQuotes) {
        if (ch === '"' && next === '"') {
          currentCell += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          currentCell += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === delimiter) {
          currentRow.push(currentCell.replace(BIDI_MARKS_RE, '').trim());
          currentCell = '';
        } else if (ch === '\n') {
          currentRow.push(currentCell.replace(BIDI_MARKS_RE, '').trim());
          if (currentRow.some(c => c.length > 0)) {
            rows.push(currentRow);
          }
          currentRow = [];
          currentCell = '';
        } else {
          currentCell += ch;
        }
      }
    }

    if (currentCell.length > 0 || currentRow.length > 0) {
      currentRow.push(currentCell.replace(BIDI_MARKS_RE, '').trim());
      if (currentRow.some(c => c.length > 0)) {
        rows.push(currentRow);
      }
    }

    return rows;
  }

  // --------------------------------------------------------------------------
  // Israeli Institution Profile Detection
  // --------------------------------------------------------------------------

  /**
   * Detect the Israeli bank or credit card issuer from metadata banners & column headers.
   * @param {string[][]} allRows
   * @param {string[]} headers
   * @returns {string}
   */
  function detectIsraeliInstitution(allRows, headers) {
    const banner = allRows.slice(0, 6).map(r => r.join(' ')).join(' ').toLowerCase();
    const hJoined = headers.join(' ').toLowerCase();

    if (banner.includes('לאומי') || (hJoined.includes('היתרה בש"ח') && hJoined.includes('תאריך ערך'))) {
      return 'בנק לאומי';
    }
    if (banner.includes('הפועלים') || (hJoined.includes('תיאור הפעולה') && hJoined.includes('אסמכתא'))) {
      return 'בנק הפועלים';
    }
    if (banner.includes('דיסקונט') || hJoined.includes('תיאור התנועה')) {
      return 'בנק דיסקונט';
    }
    if (banner.includes('מזרחי') || banner.includes('טפחות') || hJoined.includes('סוג תנועה')) {
      return 'מזרחי-טפחות';
    }
    if (banner.includes('הבינלאומי') || banner.includes('fibi')) {
      return 'הבנק הבינלאומי';
    }
    if (banner.includes('one zero') || banner.includes('וואן זירו')) {
      return 'בנק וואן זירו (One Zero)';
    }
    if (banner.includes('מקס') || banner.includes('max') || (hJoined.includes('שם בית העסק') && hJoined.includes('סכום עסקה מקורי'))) {
      return 'מקס (Max)';
    }
    if (banner.includes('כאל') || banner.includes('cal') || (hJoined.includes('שם בית עסק') && hJoined.includes('מועד חיוב') && hJoined.includes('פירוט נוסף'))) {
      return 'כאל (Cal)';
    }
    if (banner.includes('ישראכרט') || banner.includes('isracard') || banner.includes('אמריקן אקספרס') || hJoined.includes('תאריך רכישה')) {
      return 'ישראכרט (Isracard)';
    }
    if (/[\u0590-\u05FF]/.test(hJoined)) {
      return 'בנק / אשראי ישראלי';
    }
    return 'דוח תנועות כללי';
  }

  // --------------------------------------------------------------------------
  // 1. parseFile
  // --------------------------------------------------------------------------

  async function parseFile(file) {
    const buffer = await file.arrayBuffer();
    const lowerName = (file.name || '').toLowerCase();
    let allRows = [];
    let encoding = 'UTF-8';

    if (lowerName.endsWith('.csv') || lowerName.endsWith('.tsv') || lowerName.endsWith('.txt')) {
      const decoded = decodeBufferSmart(buffer);
      encoding = decoded.encoding;
      allRows = parseCsvString(decoded.text);
    } else {
      // Excel XLS / XLSX via SheetJS with CP1255 Hebrew codepage support
      const workbook = XLSX.read(buffer, { type: 'array', raw: true, codepage: 1255 });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rawRows = XLSX.utils.sheet_to_json(sheet, {
        header: 1,
        defval: '',
        raw: false,
        blankrows: false,
      });
      allRows = rawRows.map((row) =>
        row.map((cell) => (cell == null ? '' : String(cell).replace(BIDI_MARKS_RE, '').trim()))
      );
      encoding = 'Excel (XLS/XLSX)';
    }

    // Locate the true table header row (skipping Israeli bank title banners at top of sheet)
    const headerSignalWords = [
      'תאריך', 'תיאור', 'חובה', 'זכות', 'סכום', 'בית עסק', 'בית העסק', 'יתרה',
      'date', 'description', 'amount', 'debit', 'credit', 'merchant',
    ];

    let headerIdx = 0;
    for (let i = 0; i < Math.min(allRows.length, 20); i++) {
      const row = allRows[i];
      const nonEmpty = row.filter((c) => c.length > 0).length;
      const joined = row.join(' ').toLowerCase();
      const hits = headerSignalWords.filter(kw => joined.includes(kw)).length;
      if (nonEmpty >= 3 && hits >= 2) {
        headerIdx = i;
        break;
      }
    }
    // Fallback: first row with >= 3 non-empty cells
    if (headerIdx === 0 && allRows.length > 0 && allRows[0].filter(c => c.length > 0).length < 3) {
      for (let i = 0; i < allRows.length; i++) {
        if (allRows[i].filter(c => c.length > 0).length >= 3) {
          headerIdx = i;
          break;
        }
      }
    }

    const headers = allRows[headerIdx] || [];
    const rows = allRows.slice(headerIdx + 1).filter(r => {
      const joined = r.join(' ').trim();
      if (!joined) return false;
      // Skip summary/total footer rows in Israeli credit card sheets ("סה"כ חיוב בש"ח", "סה״כ")
      if (/^(סה"כ|סה״כ|סך הכל|total)\b/i.test(joined)) return false;
      return true;
    });

    const institution = detectIsraeliInstitution(allRows, headers);

    return { headers, rows, filename: file.name, encoding, institution };
  }

  // --------------------------------------------------------------------------
  // 2. autoDetectColumns
  // --------------------------------------------------------------------------

  function autoDetectColumns(headers, sampleRows = []) {
    const mapping = {
      dateCol: null,
      billingDateCol: null,
      descriptionCol: null,
      amountCol: null,
      originalAmountCol: null,
      currencyCol: null,
      debitCol: null,
      creditCol: null,
      categoryCol: null,
      balanceCol: null,
      accountCol: null,
      notesCol: null,
      timeCol: null,
      installmentCol: null,
      confidence: 'low',
    };

    const lowerHeaders = headers.map((h) => String(h || '').replace(BIDI_MARKS_RE, '').toLowerCase().trim());

    // 1. Transaction Date vs Billing Date (PRD Section 1.2)
    const txDatePriority = ['תאריך עסקה', 'תאריך רכישה', 'תאריך תנועה', 'transaction date', 'date', 'תאריך'];
    const billingDateKeywords = ['תאריך חיוב', 'מועד חיוב', 'תאריך ערך', 'יום ערך', 'billing date', 'value date'];

    for (let i = 0; i < lowerHeaders.length; i++) {
      const h = lowerHeaders[i];
      if (billingDateKeywords.some(kw => h.includes(kw))) {
        if (mapping.billingDateCol === null) mapping.billingDateCol = i;
      }
    }

    for (const kw of txDatePriority) {
      const idx = lowerHeaders.findIndex((h, i) => i !== mapping.billingDateCol && h.includes(kw));
      if (idx !== -1) {
        mapping.dateCol = idx;
        break;
      }
    }

    if (mapping.dateCol === null && mapping.billingDateCol !== null) {
      mapping.dateCol = mapping.billingDateCol;
      mapping.billingDateCol = null;
    }

    if (mapping.dateCol === null) {
      for (let i = 0; i < lowerHeaders.length; i++) {
        const sampleVals = sampleRows.map((r) => r[i] || '').filter(Boolean);
        if (sampleVals.length > 0 && sampleVals.every(looksLikeDate)) {
          mapping.dateCol = i;
          break;
        }
      }
    }

    // 2. Description / Merchant Name
    const descKeywords = [
      'שם בית העסק', 'שם בית עסק', 'בית עסק', 'תיאור הפעולה', 'תיאור התנועה',
      'תיאור פעולה', 'תיאור', 'פרטים', 'מוטב', 'שם העסק', 'שם עסק',
      'description', 'merchant', 'payee', 'memo', 'details', 'narrative',
    ];
    for (const kw of descKeywords) {
      const idx = lowerHeaders.findIndex((h, i) => i !== mapping.dateCol && i !== mapping.billingDateCol && h.includes(kw));
      if (idx !== -1) {
        mapping.descriptionCol = idx;
        break;
      }
    }

    if (mapping.descriptionCol === null && sampleRows.length > 0) {
      let bestCol = -1, bestLen = 0;
      for (let i = 0; i < lowerHeaders.length; i++) {
        if (i === mapping.dateCol || i === mapping.billingDateCol) continue;
        const vals = sampleRows.map((r) => r[i] || '');
        if (vals.filter(Boolean).every(looksNumeric)) continue;
        const avgLen = vals.reduce((sum, v) => sum + v.length, 0) / vals.length;
        if (avgLen > bestLen) { bestLen = avgLen; bestCol = i; }
      }
      if (bestCol >= 0) mapping.descriptionCol = bestCol;
    }

    // 3. Billing Amount, Original Amount, Split Debit/Credit & Currency
    const debitKeywords = ['בחובה', 'חובה', 'משיכה', 'הוצאה', 'debit', 'withdrawal'];
    const creditKeywords = ['בזכות', 'זכות', 'הפקדה', 'הכנסה', 'credit', 'deposit'];
    const billedAmountKeywords = ['סכום חיוב', 'סכום לחיוב', 'חיוב בש"ח', 'סכום בש"ח'];
    const origAmountKeywords = ['סכום עסקה מקורי', 'סכום מקורי', 'סכום עסקה'];
    const genericAmountKeywords = ['סכום', 'amount', 'sum', 'value'];

    for (let i = 0; i < lowerHeaders.length; i++) {
      const h = lowerHeaders[i];
      if (debitKeywords.some(kw => h === kw || h.includes(kw))) {
        if (mapping.debitCol === null) mapping.debitCol = i;
        continue;
      }
      if (creditKeywords.some(kw => h === kw || h.includes(kw))) {
        if (mapping.creditCol === null) mapping.creditCol = i;
        continue;
      }
    }

    if (mapping.debitCol === null && mapping.creditCol === null) {
      // Credit card / single-amount exports: distinguish billed amount vs original deal amount
      for (let i = 0; i < lowerHeaders.length; i++) {
        const h = lowerHeaders[i];
        if (billedAmountKeywords.some(kw => h.includes(kw)) && mapping.amountCol === null) {
          mapping.amountCol = i;
        } else if (origAmountKeywords.some(kw => h.includes(kw)) && mapping.originalAmountCol === null) {
          mapping.originalAmountCol = i;
        }
      }
      if (mapping.amountCol === null && mapping.originalAmountCol !== null) {
        mapping.amountCol = mapping.originalAmountCol;
        mapping.originalAmountCol = null;
      }
      if (mapping.amountCol === null) {
        for (let i = 0; i < lowerHeaders.length; i++) {
          if (genericAmountKeywords.some(kw => lowerHeaders[i].includes(kw))) {
            mapping.amountCol = i;
            break;
          }
        }
      }
    }

    // Fallback numeric column
    if (mapping.amountCol === null && mapping.debitCol === null && mapping.creditCol === null && sampleRows.length > 0) {
      for (let i = 0; i < lowerHeaders.length; i++) {
        if (i === mapping.dateCol || i === mapping.descriptionCol) continue;
        const vals = sampleRows.map(r => r[i] || '').filter(Boolean);
        if (vals.length > 0 && vals.every(looksNumeric)) {
          mapping.amountCol = i;
          break;
        }
      }
    }

    // 4. Currency, Category, Balance, Account, Notes/Installments, Time
    for (let i = 0; i < lowerHeaders.length; i++) {
      const h = lowerHeaders[i];
      if (mapping.currencyCol === null && (h.includes('מטבע מקור') || h.includes('מטבע עסקה') || h === 'מטבע' || h === 'currency')) {
        mapping.currencyCol = i;
      }
      if (mapping.categoryCol === null && ['קטגוריה', 'ענף', 'category', 'group'].some(kw => h.includes(kw))) {
        mapping.categoryCol = i;
      }
      if (mapping.balanceCol === null && ['יתרה', 'היתרה', 'balance'].some(kw => h.includes(kw))) {
        mapping.balanceCol = i;
      }
      if (mapping.accountCol === null && ['חשבון', 'כרטיס', 'account', 'card'].some(kw => h.includes(kw)) && i !== mapping.descriptionCol) {
        mapping.accountCol = i;
      }
      if (mapping.installmentCol === null && ['תשלומים', 'מספר תשלום', 'סוג עסקה', 'פירוט נוסף', 'הערות', 'notes'].some(kw => h.includes(kw))) {
        mapping.installmentCol = i;
      }
      if (mapping.timeCol === null && (h === 'שעה' || h.includes('שעת עסקה') || h === 'time')) {
        mapping.timeCol = i;
      }
    }

    const foundDate = mapping.dateCol !== null;
    const foundDesc = mapping.descriptionCol !== null;
    const foundAmount = mapping.amountCol !== null || (mapping.debitCol !== null && mapping.creditCol !== null);

    mapping.confidence = (foundDate && foundDesc && foundAmount)
      ? 'high'
      : (foundDate && foundAmount) ? 'medium' : 'low';

    return mapping;
  }

  // --------------------------------------------------------------------------
  // 3. Date & Installment Helpers
  // --------------------------------------------------------------------------

  function detectDateFormat(sampleValues) {
    const values = (sampleValues || [])
      .map((v) => String(v || '').replace(BIDI_MARKS_RE, '').trim().split(/\s+/)[0])
      .filter(Boolean);
    if (values.length === 0) return 'DD/MM/YYYY';

    if (values.every((v) => /^\d{4}-\d{1,2}-\d{1,2}$/.test(v))) return 'YYYY-MM-DD';
    if (values.every((v) => /^\d{1,2}[- ][A-Za-z]{3,9}[- ]\d{2,4}$/.test(v))) return 'DD-Mon-YYYY';
    if (values.every((v) => /^\d{1,2}\.\d{1,2}\.\d{2,4}$/.test(v))) return 'DD.MM.YYYY';

    if (values.every((v) => /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(v))) {
      let firstPartMax = 0, secondPartMax = 0;
      for (const v of values) {
        const parts = v.split('/');
        const a = parseInt(parts[0], 10);
        const b = parseInt(parts[1], 10);
        if (a > firstPartMax) firstPartMax = a;
        if (b > secondPartMax) secondPartMax = b;
      }
      if (firstPartMax > 12) return 'DD/MM/YYYY';
      if (secondPartMax > 12) return 'MM/DD/YYYY';
      // Default to Israeli DD/MM/YYYY!
      return 'DD/MM/YYYY';
    }

    if (values.every((v) => /^\d{1,2}-\d{1,2}-\d{2,4}$/.test(v))) {
      return 'DD/MM/YYYY';
    }

    return 'DD/MM/YYYY';
  }

  function parseDate(raw, format) {
    let s = String(raw || '').replace(BIDI_MARKS_RE, '').trim();
    if (!s) return null;
    // Strip trailing time if present (e.g. "15/08/2026 03:18")
    s = s.split(/\s+/)[0];

    let year, month, day;

    switch (format) {
      case 'YYYY-MM-DD': {
        const parts = s.split('-');
        if (parts.length < 3) return null;
        year = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
        day = parseInt(parts[2], 10);
        break;
      }
      case 'DD/MM/YYYY': {
        const parts = s.split(/[\/\-]/);
        if (parts.length < 3) return null;
        day = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
        year = parseInt(parts[2], 10);
        break;
      }
      case 'MM/DD/YYYY': {
        const parts = s.split('/');
        if (parts.length < 3) return null;
        month = parseInt(parts[0], 10);
        day = parseInt(parts[1], 10);
        year = parseInt(parts[2], 10);
        break;
      }
      case 'DD-Mon-YYYY': {
        const parts = s.split(/[- ]+/);
        if (parts.length < 3) return null;
        day = parseInt(parts[0], 10);
        month = parseMonth(parts[1]);
        year = parseInt(parts[2], 10);
        break;
      }
      case 'DD.MM.YYYY': {
        const parts = s.split('.');
        if (parts.length < 3) return null;
        day = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
        year = parseInt(parts[2], 10);
        break;
      }
      default:
        return parseDate(s, 'YYYY-MM-DD')
          ?? parseDate(s, 'DD/MM/YYYY')
          ?? parseDate(s, 'DD.MM.YYYY')
          ?? parseDate(s, 'MM/DD/YYYY')
          ?? parseDate(s, 'DD-Mon-YYYY')
          ?? null;
    }

    if (isNaN(year) || isNaN(month) || isNaN(day)) return null;
    year = resolve4DigitYear(year);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;

    return `${year}-${pad2(month)}-${pad2(day)}`;
  }

  function detectDecimalSeparator(sampleValues) {
    let dotVotes = 0, commaVotes = 0;
    for (const raw of (sampleValues || [])) {
      const s = String(raw || '').replace(/[()$€£¥₹₪\s-]/g, '').trim();
      if (!s) continue;
      const lastDot = s.lastIndexOf('.');
      const lastComma = s.lastIndexOf(',');
      if (lastDot > lastComma) {
        const afterDot = s.substring(lastDot + 1);
        if (afterDot.length <= 2 && /^\d+$/.test(afterDot)) dotVotes++;
      } else if (lastComma > lastDot) {
        const afterComma = s.substring(lastComma + 1);
        if (afterComma.length <= 2 && /^\d+$/.test(afterComma)) commaVotes++;
      }
    }
    return commaVotes > dotVotes ? ',' : '.';
  }

  /**
   * Extract Israeli installment metadata ("תשלום 2 מתוך 6", "2/6 תשלומים", etc.)
   * @param {string} text
   * @returns {{ current: number, total: number } | null}
   */
  function parseInstallments(text) {
    if (!text) return null;
    const s = String(text);
    // Pattern 1: "תשלום 2 מתוך 6" / "תשלום 2 מ-6" / "תשלום 02 מ 12"
    const m1 = s.match(/תשלום\s*(\d{1,2})\s*(?:מתוך|מ-|מ)\s*(\d{1,2})/);
    if (m1) {
      const cur = parseInt(m1[1], 10);
      const tot = parseInt(m1[2], 10);
      if (cur >= 1 && tot >= 2 && cur <= tot) return { current: cur, total: tot };
    }
    // Pattern 2: "תשלומים 2/6" or "(2/6)"
    const m2 = s.match(/(?:תשלומים|תשלום)\s*(\d{1,2})\s*\/\s*(\d{1,2})/) ||
               s.match(/\((\d{1,2})\s*\/\s*(\d{1,2})\)/);
    if (m2) {
      const cur = parseInt(m2[1], 10);
      const tot = parseInt(m2[2], 10);
      if (cur >= 1 && tot >= 2 && cur <= tot && tot <= 60) return { current: cur, total: tot };
    }
    return null;
  }

  /**
   * Extract transaction hour 'HH:MM' if present in time cell or raw description/date.
   */
  function extractTransactionTime(...texts) {
    for (const t of texts) {
      if (!t) continue;
      const m = String(t).match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b/);
      if (m) {
        return `${pad2(parseInt(m[1], 10))}:${m[2]}`;
      }
    }
    return null;
  }

  function parseNumericToCents(raw, decimalSep) {
    const s = String(raw || '').trim();
    if (!s) return 0;
    try {
      return Money.parseToCents(s, decimalSep || 'auto');
    } catch (_) {
      return 0;
    }
  }

  // --------------------------------------------------------------------------
  // 6. buildTransactions
  // --------------------------------------------------------------------------

  /**
   * Convert parsed spreadsheet/CSV rows into rich Israeli transaction records.
   *Note on Credit Card single-amount sign convention:
   * - In Israeli credit card statements (Max, Cal, Isracard), a positive `סכום חיוב` (e.g. `125.00`)
   *   is an EXPENSE (charge), while a negative amount (`-125.00`) is a refund/credit!
   * - In English/international bank statements (e.g. `-45.00` expense, `+2750.00` payroll),
   *   negative amounts are expenses and positive amounts are income.
   * We auto-detect whether the single-amount column is an Israeli credit-card charge column
   * (all/mostly positive or header contains 'חיוב') vs signed bank statement!
   */
  function buildTransactions(rows, columnMapping, dateFormat, decimalSeparator, importBatchId, options = {}) {
    const {
      dateCol,
      billingDateCol = null,
      descriptionCol,
      amountCol,
      originalAmountCol = null,
      currencyCol = null,
      debitCol,
      creditCol,
      categoryCol,
      accountCol = null,
      installmentCol = null,
      timeCol = null,
    } = columnMapping;

    // Determine if single-amount column is a Credit Card Charge column (positive = expense)
    let singleColPositiveIsExpense = Boolean(options.creditCardMode);
    if (amountCol !== null && debitCol === null && creditCol === null && !singleColPositiveIsExpense) {
      let negCount = 0, posCount = 0;
      for (const r of rows) {
        const v = parseNumericToCents(r[amountCol] || '', decimalSeparator);
        if (v < 0) negCount++;
        else if (v > 0) posCount++;
      }
      // If there are NO negative numbers in the entire file, it's an Israeli credit card charge list!
      if (posCount > 0 && negCount === 0) {
        singleColPositiveIsExpense = true;
      }
    }

    const transactions = [];

    for (const row of rows) {
      const nonEmpty = row.filter((c) => String(c || '').length > 0).length;
      if (nonEmpty === 0) continue;

      const rawDateCell = dateCol !== null ? (row[dateCol] || '') : '';
      const date = parseDate(rawDateCell, dateFormat);
      if (!date) continue;

      const rawBillingCell = billingDateCol !== null ? (row[billingDateCol] || '') : '';
      const billingDate = parseDate(rawBillingCell, dateFormat) || date;

      const rawDescription = descriptionCol !== null ? (row[descriptionCol] || '') : '';
      const cleaned = cleanDescription(rawDescription);
      const normalizedMerchant = (window.Rules && typeof window.Rules.normalizeMerchant === 'function')
        ? window.Rules.normalizeMerchant(rawDescription || cleaned)
        : cleaned;

      let amountInCents = 0;
      let type = 'expense';

      if (amountCol !== null) {
        const rawAmount = row[amountCol] || '';
        const signedCents = parseNumericToCents(rawAmount, decimalSeparator);
        if (singleColPositiveIsExpense) {
          type = signedCents >= 0 ? 'expense' : 'income';
        } else {
          type = signedCents >= 0 ? 'income' : 'expense';
        }
        amountInCents = Math.abs(signedCents);
      } else if (debitCol !== null || creditCol !== null) {
        const rawDebit = debitCol !== null ? (row[debitCol] || '') : '';
        const rawCredit = creditCol !== null ? (row[creditCol] || '') : '';
        const debitCents = parseNumericToCents(rawDebit, decimalSeparator);
        const creditCents = parseNumericToCents(rawCredit, decimalSeparator);

        if (Math.abs(debitCents) > 0) {
          amountInCents = Math.abs(debitCents);
          type = 'expense';
        } else if (Math.abs(creditCents) > 0) {
          amountInCents = Math.abs(creditCents);
          type = 'income';
        }
      }

      // Original currency & original deal amount (for FX & Installments)
      const rawOrigAmt = originalAmountCol !== null ? (row[originalAmountCol] || '') : '';
      const rawCurrCell = currencyCol !== null ? (row[currencyCol] || '') : '';
      const detectedCurr = Money.detectCurrency(rawCurrCell || rawOrigAmt || (amountCol !== null ? row[amountCol] : ''), 'ILS');
      const parsedOrigCents = rawOrigAmt ? Math.abs(parseNumericToCents(rawOrigAmt, decimalSeparator)) : amountInCents;

      // Installment detection
      const installNote = installmentCol !== null ? (row[installmentCol] || '') : '';
      const inst = parseInstallments(`${rawDescription} ${installNote}`);

      // Compute implied BOI FX rate if billed in ILS from foreign currency
      let boiRate = '1';
      if (detectedCurr !== 'ILS' && parsedOrigCents > 0 && amountInCents > 0 && parsedOrigCents !== amountInCents) {
        boiRate = new Decimal(amountInCents).div(parsedOrigCents).toFixed(4);
      } else if (detectedCurr !== 'ILS') {
        boiRate = Money.DEFAULT_BOI_RATES[detectedCurr] || '1';
      }

      // Transaction time
      const txTime = extractTransactionTime(
        timeCol !== null ? row[timeCol] : '',
        rawDateCell,
        installNote
      );

      const categoryId =
        categoryCol !== null && row[categoryCol]
          ? row[categoryCol].trim().toLowerCase()
          : 'uncategorized';

      const rowAccount = accountCol !== null && row[accountCol] ? row[accountCol].trim() : '';

      // SHA-256 fingerprint (includes installment index if present so payment 2/6 != payment 3/6 on same date, while preventing duplicate re-imports)
      const hashExtra = inst ? `inst:${inst.current}/${inst.total}` : '';
      const hash = Money.hashTransaction(date, amountInCents, rawDescription, hashExtra);

      transactions.push({
        id: Money.generateId(),
        importBatchId,
        date,
        billingDate,
        rawDescription,
        cleanDescription: cleaned,
        normalizedMerchant,
        amountInCents,
        originalAmountInCents: parsedOrigCents || amountInCents,
        originalCurrency: detectedCurr,
        boiRate,
        type,
        currency: 'ILS',
        categoryId,
        account: rowAccount,
        installmentCurrent: inst ? inst.current : null,
        installmentTotal: inst ? inst.total : null,
        transactionTime: txTime,
        hash,
        isExcludedFromTotals: false,
        flagged: false,
        notes: installNote || '',
      });
    }

    return transactions;
  }

  // --------------------------------------------------------------------------
  // 7. findDuplicates (SHA-256)
  // --------------------------------------------------------------------------

  function findDuplicates(newTransactions, existingHashes) {
    const hashSet = existingHashes instanceof Set ? existingHashes : new Set(existingHashes);
    const seenInBatch = new Set();
    const unique = [];
    const duplicates = [];

    for (const txn of newTransactions) {
      if (hashSet.has(txn.hash) || seenInBatch.has(txn.hash)) {
        duplicates.push(txn);
      } else {
        seenInBatch.add(txn.hash);
        unique.push(txn);
      }
    }

    return { unique, duplicates };
  }

  // --------------------------------------------------------------------------
  // 8. cleanDescription
  // --------------------------------------------------------------------------

  function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function cleanDescription(raw) {
    let s = String(raw || '').replace(BIDI_MARKS_RE, '').trim();
    if (!s) return '';

    for (const prefix of BANK_PREFIXES) {
      const re = new RegExp('^' + escapeRegex(prefix) + '[\\s:\\-]*', 'i');
      s = s.replace(re, '');
    }

    // Remove installment suffix from clean display name (stored separately in installmentCurrent/Total)
    s = s.replace(/\s*-?\s*תשלום\s*\d{1,2}\s*(?:מתוך|מ-|מ)\s*\d{1,2}/g, '');
    s = s.replace(/\s+[xX*]{1,4}\d{4}\s*$/g, '');
    s = s.replace(/\bCARD\s*\d{4}\b/gi, '');
    s = s.replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, '');
    s = s.replace(/\b\d{1,2}[- ](JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)([- ]\d{2,4})?\b/gi, '');
    s = s.replace(/\b\d{6,}\b/g, '');
    s = s.replace(/\s{2,}/g, ' ').trim();

    if (s.length > 0) {
      s = titleCase(s);
    }
    return s;
  }

  return Object.freeze({
    parseFile,
    parseCsvString,
    decodeBufferSmart,
    detectIsraeliInstitution,
    autoDetectColumns,
    detectDateFormat,
    parseDate,
    detectDecimalSeparator,
    parseInstallments,
    extractTransactionTime,
    buildTransactions,
    findDuplicates,
    cleanDescription,
  });
})();
