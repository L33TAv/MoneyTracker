/**
 * @file js/money.js — Multi-Currency Precision Math, BOI FX & SHA-256 Hashing
 *
 * Designed for the Israeli financial ecosystem:
 * - Native multi-currency support: ILS (₪ / ש"ח / אגורות), USD ($), EUR (€)
 * - Bank of Israel (בנק ישראל) representative exchange rate tracking per transaction
 * - Exact Decimal.js / integer-agorot arithmetic (zero IEEE-754 float rounding drift)
 * - Cryptographic FIPS 180-4 SHA-256 transaction fingerprinting for duplicate prevention
 * - BiDi-aware currency & ticker formatting for RTL Hebrew interfaces
 */
window.Money = (() => {
  'use strict';

  // Default Bank of Israel representative fallback rates (can be updated via Quotes or Settings)
  const DEFAULT_BOI_RATES = {
    ILS: '1',
    USD: '3.6500',
    EUR: '3.9500',
    GBP: '4.6200',
  };

  const CURRENCY_SYMBOLS = {
    ILS: '₪',
    NIS: '₪',
    USD: '$',
    EUR: '€',
    GBP: '£',
  };

  const CURRENCY_SYMBOLS_RE = /[$€£₹¥₩₽₺₴₦₫₡₣₤₧₨₪₭₮₯₰₱₲₳₵₶₷₸₹₺₻₼₽₾₿﷼]/g;
  const CURRENCY_CODES_RE = /\b(USD|EUR|GBP|EGP|INR|JPY|CNY|KRW|BRL|CAD|AUD|CHF|SEK|NOK|DKK|PLN|CZK|HUF|TRY|RUB|ZAR|MXN|NZD|SGD|HKD|TWD|THB|MYR|PHP|IDR|VND|ARS|CLP|COP|PEN|UYU|BOB|PYG|KES|NGN|GHS|TZS|UGX|MAD|TND|LBP|JOD|BHD|KWD|OMR|QAR|SAR|AED|ILS|NIS|PKR|BDT|LKR|MMK|KHR|LAK|MNT)\b/gi;
  const DIGRAPH_SYMBOLS_RE = /E£/g;
  const HEBREW_CURRENCY_RE = /(ש"ח|ש״ח|ש''ח|שח|אג'|אגורות|אירו|דולר)/gi;
  // Strip Unicode BiDi control marks often embedded in Israeli bank exports (LRM, RLM, LRE, RLE, PDF, LRI, RLI, PDI)
  const BIDI_MARKS_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

  /**
   * Detect currency code from a raw amount or currency cell string.
   * @param {string} raw
   * @param {string} [fallback='ILS']
   * @returns {'ILS'|'USD'|'EUR'|'GBP'|string}
   */
  function detectCurrency(raw, fallback = 'ILS') {
    if (!raw) return fallback;
    const s = String(raw).replace(BIDI_MARKS_RE, '').trim();
    if (!s) return fallback;
    if (s.includes('₪') || /(ש"ח|ש״ח|שח|ILS|NIS)/i.test(s)) return 'ILS';
    if (s.includes('$') || /\bUSD\b|דולר/i.test(s)) return 'USD';
    if (s.includes('€') || /\bEUR\b|אירו|יורו/i.test(s)) return 'EUR';
    if (s.includes('£') || /\bGBP\b|ליש"ט/i.test(s)) return 'GBP';
    const isoMatch = s.match(/^[A-Z]{3}$/i);
    if (isoMatch) {
      const code = isoMatch[0].toUpperCase();
      return code === 'NIS' ? 'ILS' : code;
    }
    return fallback;
  }

  function stripToNumeric(s) {
    let cleaned = String(s).replace(BIDI_MARKS_RE, '');
    cleaned = cleaned.replace(HEBREW_CURRENCY_RE, '');
    cleaned = cleaned.replace(DIGRAPH_SYMBOLS_RE, '');
    cleaned = cleaned.replace(CURRENCY_SYMBOLS_RE, '');
    cleaned = cleaned.replace(CURRENCY_CODES_RE, '');
    return cleaned.trim();
  }

  function detectDecimalSeparator(cleaned) {
    const lastDotIdx = cleaned.lastIndexOf('.');
    const lastCommaIdx = cleaned.lastIndexOf(',');
    if (lastDotIdx === -1 && lastCommaIdx === -1) return null;

    if (lastDotIdx > lastCommaIdx) {
      const afterDot = cleaned.substring(lastDotIdx + 1);
      if (/^\d{1,2}$/.test(afterDot)) return '.';
      if (/^\d{3}$/.test(afterDot)) {
        const beforeDot = cleaned.substring(0, lastDotIdx);
        if (beforeDot.includes('.') || beforeDot.includes(',')) return null;
        return null;
      }
      return '.';
    } else {
      const afterComma = cleaned.substring(lastCommaIdx + 1);
      if (/^\d{1,2}$/.test(afterComma)) return ',';
      if (/^\d{3}$/.test(afterComma)) {
        const beforeComma = cleaned.substring(0, lastCommaIdx);
        if (beforeComma.includes(',') || beforeComma.includes('.')) return null;
        return null;
      }
      return ',';
    }
  }

  /**
   * Convert any formatted currency string to exact integer cents / agorot.
   * Supports Israeli trailing minus ('450.00-'), accounting parens ('(450.00)'),
   * Hebrew currency suffixes ('49.90 ש"ח'), and US/EU separators.
   *
   * @param {string|number} rawString
   * @param {'auto'|'.'|','} [decimalSeparator='auto']
   * @returns {number} integer cents (agorot)
   */
  function parseToCents(rawString, decimalSeparator = 'auto') {
    if (rawString == null || String(rawString).trim() === '') {
      throw new Error('Money.parseToCents: empty or null input');
    }

    let cleaned = stripToNumeric(String(rawString));

    let isNegative = false;
    if (/^\(.*\)$/.test(cleaned)) {
      isNegative = true;
      cleaned = cleaned.slice(1, -1).trim();
    } else if (cleaned.startsWith('-')) {
      isNegative = true;
      cleaned = cleaned.slice(1).trim();
    } else if (cleaned.endsWith('-')) {
      // Common in Bank Leumi / Discount / Hapoalim CSV exports
      isNegative = true;
      cleaned = cleaned.slice(0, -1).trim();
    } else if (cleaned.startsWith('+')) {
      cleaned = cleaned.slice(1).trim();
    }

    const decSep = decimalSeparator === 'auto'
      ? detectDecimalSeparator(cleaned)
      : decimalSeparator;

    let wholePart, fracPart;
    if (decSep === '.') {
      const idx = cleaned.lastIndexOf('.');
      wholePart = idx >= 0 ? cleaned.substring(0, idx) : cleaned;
      fracPart = idx >= 0 ? cleaned.substring(idx + 1) : '';
    } else if (decSep === ',') {
      const idx = cleaned.lastIndexOf(',');
      wholePart = idx >= 0 ? cleaned.substring(0, idx) : cleaned;
      fracPart = idx >= 0 ? cleaned.substring(idx + 1) : '';
    } else {
      wholePart = cleaned;
      fracPart = '';
    }

    wholePart = wholePart.replace(/[.,\s\u00A0']/g, '');

    if (!/^\d*$/.test(wholePart)) {
      throw new Error(`Money.parseToCents: invalid whole part "${wholePart}" from "${rawString}"`);
    }
    if (fracPart !== '' && !/^\d+$/.test(fracPart)) {
      throw new Error(`Money.parseToCents: invalid fractional part "${fracPart}" from "${rawString}"`);
    }

    if (typeof Decimal !== 'undefined') {
      const canonical = `${isNegative ? '-' : ''}${wholePart || '0'}${fracPart ? '.' + fracPart : ''}`;
      return new Decimal(canonical).toCents();
    }

    const wholeNum = wholePart === '' ? 0 : parseInt(wholePart, 10);
    let centsFromFrac = 0;
    if (fracPart !== '') {
      if (fracPart.length === 1) {
        centsFromFrac = parseInt(fracPart, 10) * 10;
      } else if (fracPart.length === 2) {
        centsFromFrac = parseInt(fracPart, 10);
      } else {
        const first3 = parseInt(fracPart.substring(0, 3), 10);
        centsFromFrac = Math.round(first3 / 10);
      }
    }
    const totalCents = wholeNum * 100 + centsFromFrac;
    return isNegative ? -totalCents : totalCents;
  }

  /**
   * Convert an amount in source currency cents to ILS (agorot) using Decimal.js
   * and the Bank of Israel representative rate.
   *
   * @param {number} amountInCents — integer minor units in `currency`
   * @param {string} [currency='ILS'] — 'ILS' | 'USD' | 'EUR' | etc.
   * @param {number|string} [boiRate] — Bank of Israel representative rate (ILS per 1 unit of FX)
   * @returns {number} exact integer agorot (ILS cents)
   */
  function convertToILSCents(amountInCents, currency = 'ILS', boiRate = null) {
    const normCurr = (currency || 'ILS').toUpperCase();
    if (normCurr === 'ILS' || normCurr === 'NIS') {
      return Math.round(amountInCents);
    }
    const rate = boiRate != null && Number(boiRate) > 0
      ? boiRate
      : (DEFAULT_BOI_RATES[normCurr] || '1');

    if (typeof Decimal !== 'undefined') {
      return Decimal.fromCents(amountInCents).mul(rate).toCents();
    }
    return Math.round(amountInCents * Number(rate));
  }

  /**
   * Convert TASE stock price quoted in Agorot (e.g. 1845 agorot = 18.45 ILS) to Decimal ILS.
   * @param {number|string} agorotPrice
   * @returns {Decimal}
   */
  function agorotToILS(agorotPrice) {
    return new Decimal(agorotPrice || 0).div(100);
  }

  /**
   * Format integer cents into a clean currency display string.
   *
   * @param {number} cents
   * @param {string} [currency='ILS']
   * @param {object} [options]
   * @returns {string}
   */
  function formatCents(cents, currency = 'ILS', options = {}) {
    const safeCents = Number.isFinite(cents) ? Math.round(cents) : 0;
    const dec = typeof Decimal !== 'undefined'
      ? Decimal.fromCents(safeCents)
      : { toNumber: () => safeCents / 100, isNegative: () => safeCents < 0, abs: () => ({ toNumber: () => Math.abs(safeCents) / 100 }) };

    const normCurr = currency === 'NIS' ? 'ILS' : (currency || 'ILS');

    if (normCurr === 'custom') {
      const symbol = options.symbol || '₪';
      const formatted = new Intl.NumberFormat(options.locale || 'he-IL', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(Math.abs(safeCents / 100));
      const sign = safeCents < 0 ? '-' : '';
      return `${sign}${symbol}${formatted}`;
    }

    const sym = CURRENCY_SYMBOLS[normCurr];
    if (sym && !options.useIntlStyle) {
      const absVal = Math.abs(safeCents) / 100;
      const formatted = new Intl.NumberFormat('en-IL', {
        minimumFractionDigits: options.decimals ?? 2,
        maximumFractionDigits: options.decimals ?? 2,
      }).format(absVal);
      const sign = safeCents < 0 ? '-' : '';
      return `${sign}${sym}${formatted}`;
    }

    const localeMap = {
      ILS: 'he-IL',
      USD: 'en-US',
      EUR: 'de-DE',
      GBP: 'en-GB',
    };
    const locale = options.locale || localeMap[normCurr] || 'he-IL';
    try {
      return new Intl.NumberFormat(locale, {
        style: 'currency',
        currency: normCurr,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(dec.toNumber());
    } catch (_) {
      const formatted = new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(Math.abs(safeCents) / 100);
      return `${safeCents < 0 ? '-' : ''}${normCurr} ${formatted}`;
    }
  }

  /**
   * Format a Decimal or numeric value with currency symbol and custom precision.
   */
  function formatDecimal(value, currency = 'ILS', decimals = 2) {
    const d = new Decimal(value || 0);
    const neg = d.isNegative();
    const absNum = d.abs().toNumber();
    const sym = CURRENCY_SYMBOLS[currency] || (currency ? currency + ' ' : '');
    const formatted = new Intl.NumberFormat('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    }).format(absNum);
    return `${neg ? '-' : ''}${sym}${formatted}`;
  }

  function addCents(...amounts) {
    let total = 0;
    for (let i = 0; i < amounts.length; i++) {
      total += Math.round(Number(amounts[i]) || 0);
    }
    return total;
  }

  function subtractCents(a, b) {
    return Math.round(Number(a) || 0) - Math.round(Number(b) || 0);
  }

  function percentOfCents(cents, total) {
    if (!total || total === 0) return 0;
    if (typeof Decimal !== 'undefined') {
      return new Decimal(cents).mul(100).div(total).toDecimalPlaces(2).toNumber();
    }
    return Math.round((cents * 10000) / total) / 100;
  }

  // ─── Date Utilities ──────────────────────────────────────────────────────────

  function compareDates(dateA, dateB) {
    if (dateA < dateB) return -1;
    if (dateA > dateB) return 1;
    return 0;
  }

  function getMonthKey(dateStr) {
    return String(dateStr || '').substring(0, 7);
  }

  function isDateInRange(dateStr, startDate, endDate) {
    return dateStr >= startDate && dateStr <= endDate;
  }

  function generateId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20, 32),
    ].join('-');
  }

  // ─── Cryptographic FIPS 180-4 SHA-256 (Sync + WebCrypto Async) ───────────────
  // Required by PRD Section 2.1: SHA-256 deduplication of bank/card statements.

  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function rotr32(x, n) {
    return ((x >>> n) | (x << (32 - n))) >>> 0;
  }

  /**
   * Synchronous, standards-compliant FIPS 180-4 SHA-256 on UTF-8 strings or Uint8Array.
   * Produces exact 64-char lowercase hex digest matching WebCrypto & Rust `sha2::Sha256`.
   *
   * @param {string|Uint8Array} input
   * @returns {string} 64-character lowercase hex SHA-256 digest
   */
  function sha256Sync(input) {
    const msg = input instanceof Uint8Array
      ? input
      : new TextEncoder().encode(String(input));

    const bitLenHi = Math.floor((msg.length * 8) / 0x100000000);
    const bitLenLo = (msg.length * 8) >>> 0;

    // Pad to 512-bit (64-byte) multiple: msg + 0x80 + zeros + 8-byte big-endian bit length
    const padLen = ((msg.length + 9 + 63) & ~63);
    const padded = new Uint8Array(padLen);
    padded.set(msg);
    padded[msg.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padLen - 8, bitLenHi, false);
    view.setUint32(padLen - 4, bitLenLo, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

    const w = new Uint32Array(64);

    for (let offset = 0; offset < padLen; offset += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = view.getUint32(offset + i * 4, false);
      }
      for (let i = 16; i < 64; i++) {
        const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }

      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;

      for (let i = 0; i < 64; i++) {
        const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        const ch = (e & f) ^ ((~e) & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;

        h = g;
        g = f;
        f = e;
        e = (d + temp1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) >>> 0;
      }

      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
      h5 = (h5 + f) >>> 0;
      h6 = (h6 + g) >>> 0;
      h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
      .map(v => v.toString(16).padStart(8, '0'))
      .join('');
  }

  /**
   * Async WebCrypto SHA-256 (falls back to sha256Sync if SubtleCrypto unavailable).
   * @param {string} input
   * @returns {Promise<string>}
   */
  async function sha256Async(input) {
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
      const data = new TextEncoder().encode(String(input));
      const hashBuf = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(hashBuf), b => b.toString(16).padStart(2, '0')).join('');
    }
    return sha256Sync(input);
  }

  /**
   * Generate a deterministic SHA-256 fingerprint for a transaction to prevent
   * duplicate imports when loading overlapping monthly statements.
   *
   * @param {string} date           — 'YYYY-MM-DD' (transaction date)
   * @param {number} amountInCents  — integer minor units
   * @param {string} rawDescription — original bank/card description
   * @param {string} [extra='']     — optional installment/voucher discriminator
   * @returns {string} 64-char SHA-256 hex digest
   */
  function hashTransaction(date, amountInCents, rawDescription, extra = '') {
    const normDesc = String(rawDescription || '')
      .replace(BIDI_MARKS_RE, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
    const absAmt = Math.abs(Math.round(Number(amountInCents) || 0));
    const payload = extra
      ? `${date}|${absAmt}|${normDesc}|${String(extra).trim()}`
      : `${date}|${absAmt}|${normDesc}`;
    return sha256Sync(payload);
  }

  return Object.freeze({
    DEFAULT_BOI_RATES,
    CURRENCY_SYMBOLS,
    detectCurrency,
    parseToCents,
    convertToILSCents,
    agorotToILS,
    formatCents,
    formatDecimal,
    addCents,
    subtractCents,
    percentOfCents,
    compareDates,
    getMonthKey,
    isDateInRange,
    generateId,
    sha256Sync,
    sha256Async,
    hashTransaction,
  });
})();
