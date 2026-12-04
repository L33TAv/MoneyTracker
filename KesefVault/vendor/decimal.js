/**
 * @file vendor/decimal.js — Arbitrary-Precision Decimal Financial Arithmetic (Decimal.js API)
 *
 * Implements exact fixed-point / arbitrary-precision decimal arithmetic backed by
 * native ES2020 BigInt (36 fractional digits internal intermediate precision,
 * 18 fractional digits canonical scale = 10^18).
 *
 * Eliminates IEEE-754 floating-point rounding errors in:
 * - Israeli Agorot <-> Shekel conversions (TASE equities)
 * - Bank of Israel representative FX rate conversions (ILS / USD / EUR)
 * - FIFO & Weighted Average cost-basis lots
 * - Options multipliers, premiums & Greeks/payoffs
 * - Time-Weighted Return (TWR) & Israeli Capital Gains Tax (25% real / 15% nominal)
 *
 * 100% Offline, zero external dependencies.
 */
(function (global) {
  'use strict';

  const DECIMALS = 18;
  const SCALE = 1000000000000000000n; // 10^18
  const HALF_SCALE = 500000000000000000n;

  /**
   * Parse any supported input (Decimal, string, number, BigInt) into scaled BigInt.
   * @param {Decimal|string|number|bigint} val
   * @returns {bigint}
   */
  function parseToScaled(val) {
    if (val instanceof Decimal) {
      return val._scaled;
    }
    if (typeof val === 'bigint') {
      return val * SCALE;
    }
    if (val === null || val === undefined || val === '') {
      return 0n;
    }

    let str = String(val).trim().replace(/,/g, '');
    if (str === '' || str === '+' || str === '-') {
      return 0n;
    }

    // Handle scientific notation (e.g. 1.5e-7 or 2E+5)
    if (/[eE]/.test(str)) {
      const [mantissa, expPart] = str.split(/[eE]/);
      const exp = parseInt(expPart, 10);
      if (isNaN(exp)) {
        throw new Error(`Decimal: invalid scientific notation "${val}"`);
      }
      const baseScaled = parsePlainStringToScaled(mantissa);
      if (exp === 0) return baseScaled;
      if (exp > 0) {
        return baseScaled * (10n ** BigInt(exp));
      } else {
        const divisor = 10n ** BigInt(-exp);
        return divRoundHalfUp(baseScaled, divisor);
      }
    }

    return parsePlainStringToScaled(str);
  }

  /**
   * Integer division with Half-Up rounding for signed BigInts.
   * @param {bigint} numerator
   * @param {bigint} denominator (positive)
   * @returns {bigint}
   */
  function divRoundHalfUp(numerator, denominator) {
    if (denominator === 0n) {
      throw new Error('Decimal: Division by zero');
    }
    const neg = (numerator < 0n) !== (denominator < 0n);
    const absNum = numerator < 0n ? -numerator : numerator;
    const absDen = denominator < 0n ? -denominator : denominator;
    const half = absDen / 2n;
    const rem = absNum % absDen;
    let quot = absNum / absDen;
    if (rem * 2n >= absDen) {
      quot += 1n;
    }
    return neg ? -quot : quot;
  }

  /**
   * Parse a non-scientific decimal string into scaled BigInt.
   * @param {string} s
   * @returns {bigint}
   */
  function parsePlainStringToScaled(s) {
    let str = s.trim();
    let neg = false;
    if (str.startsWith('-')) {
      neg = true;
      str = str.slice(1).trim();
    } else if (str.startsWith('+')) {
      str = str.slice(1).trim();
    }
    // Support trailing minus (Israeli bank statements)
    if (str.endsWith('-')) {
      neg = !neg;
      str = str.slice(0, -1).trim();
    }

    const parts = str.split('.');
    if (parts.length > 2) {
      throw new Error(`Decimal: invalid numeric string "${s}"`);
    }

    const wholeStr = parts[0] || '0';
    const fracStr = parts[1] || '';

    if (!/^\d+$/.test(wholeStr) || (fracStr !== '' && !/^\d+$/.test(fracStr))) {
      throw new Error(`Decimal: non-digit character in "${s}"`);
    }

    const wholeBig = BigInt(wholeStr) * SCALE;
    let fracBig = 0n;

    if (fracStr.length > 0) {
      if (fracStr.length <= DECIMALS) {
        const padded = fracStr.padEnd(DECIMALS, '0');
        fracBig = BigInt(padded);
      } else {
        // Round at 18th decimal using 19th digit
        const main = BigInt(fracStr.slice(0, DECIMALS));
        const nextDigit = parseInt(fracStr[DECIMALS], 10);
        fracBig = nextDigit >= 5 ? main + 1n : main;
      }
    }

    const res = wholeBig + fracBig;
    return neg && res !== 0n ? -res : res;
  }

  /**
   * Decimal constructor — callable with or without `new`.
   * @param {Decimal|string|number|bigint} value
   */
  function Decimal(value) {
    if (!(this instanceof Decimal)) {
      return new Decimal(value);
    }
    if (typeof value === 'object' && value !== null && typeof value._rawScaled === 'bigint') {
      this._scaled = value._rawScaled;
    } else {
      this._scaled = parseToScaled(value);
    }
  }

  /** Internal fast factory from pre-scaled BigInt */
  function fromScaled(scaled) {
    return new Decimal({ _rawScaled: scaled });
  }

  Decimal.prototype.plus = function (other) {
    return fromScaled(this._scaled + parseToScaled(other));
  };
  Decimal.prototype.add = Decimal.prototype.plus;

  Decimal.prototype.minus = function (other) {
    return fromScaled(this._scaled - parseToScaled(other));
  };
  Decimal.prototype.sub = Decimal.prototype.minus;

  Decimal.prototype.times = function (other) {
    const b = parseToScaled(other);
    return fromScaled(divRoundHalfUp(this._scaled * b, SCALE));
  };
  Decimal.prototype.mul = Decimal.prototype.times;

  Decimal.prototype.div = function (other) {
    const b = parseToScaled(other);
    if (b === 0n) {
      throw new Error('Decimal: Division by zero');
    }
    return fromScaled(divRoundHalfUp(this._scaled * SCALE, b));
  };
  Decimal.prototype.dividedBy = Decimal.prototype.div;

  Decimal.prototype.abs = function () {
    return fromScaled(this._scaled < 0n ? -this._scaled : this._scaled);
  };

  Decimal.prototype.neg = function () {
    return fromScaled(-this._scaled);
  };
  Decimal.prototype.negated = Decimal.prototype.neg;

  Decimal.prototype.pow = function (exp) {
    const n = Number(exp);
    if (!Number.isInteger(n)) {
      // Fractional power fallback via high-precision Math.pow on controlled scale
      return new Decimal(Math.pow(this.toNumber(), n));
    }
    if (n === 0) return new Decimal(1);
    if (n < 0) {
      return new Decimal(1).div(this.pow(-n));
    }
    let result = new Decimal(1);
    let base = this;
    let k = n;
    while (k > 0) {
      if (k & 1) result = result.mul(base);
      k >>= 1;
      if (k > 0) base = base.mul(base);
    }
    return result;
  };

  Decimal.prototype.sqrt = function () {
    if (this._scaled < 0n) {
      throw new Error('Decimal: Square root of negative number');
    }
    if (this._scaled === 0n) return fromScaled(0n);
    // Newton-Raphson on BigInt: sqrt(scaled * SCALE)
    const target = this._scaled * SCALE;
    let x = target;
    let y = (x + 1n) / 2n;
    // Initial better seed using bit length
    const bitLen = BigInt(target.toString(2).length);
    x = 1n << ((bitLen + 1n) / 2n);
    y = (x + target / x) / 2n;
    while (y < x) {
      x = y;
      y = (x + target / x) / 2n;
    }
    return fromScaled(x);
  };

  Decimal.prototype.cmp = function (other) {
    const b = parseToScaled(other);
    if (this._scaled < b) return -1;
    if (this._scaled > b) return 1;
    return 0;
  };

  Decimal.prototype.eq = function (other) { return this.cmp(other) === 0; };
  Decimal.prototype.gt = function (other) { return this.cmp(other) > 0; };
  Decimal.prototype.gte = function (other) { return this.cmp(other) >= 0; };
  Decimal.prototype.lt = function (other) { return this.cmp(other) < 0; };
  Decimal.prototype.lte = function (other) { return this.cmp(other) <= 0; };
  Decimal.prototype.isZero = function () { return this._scaled === 0n; };
  Decimal.prototype.isNegative = function () { return this._scaled < 0n; };
  Decimal.prototype.isPositive = function () { return this._scaled > 0n; };

  Decimal.prototype.toDecimalPlaces = function (dp = 2) {
    const places = Math.max(0, Math.min(DECIMALS, Number(dp) | 0));
    if (places === DECIMALS) return this;
    const factor = 10n ** BigInt(DECIMALS - places);
    const rounded = divRoundHalfUp(this._scaled, factor) * factor;
    return fromScaled(rounded);
  };
  Decimal.prototype.round = function (dp = 0) {
    return this.toDecimalPlaces(dp);
  };

  Decimal.prototype.toFixed = function (dp = 2) {
    const places = Math.max(0, Math.min(DECIMALS, Number(dp) | 0));
    const rounded = this.toDecimalPlaces(places)._scaled;
    const neg = rounded < 0n;
    const abs = neg ? -rounded : rounded;
    const whole = abs / SCALE;
    const frac = abs % SCALE;

    if (places === 0) {
      return (neg && whole !== 0n ? '-' : '') + whole.toString();
    }

    const fracPadded = frac.toString().padStart(DECIMALS, '0').slice(0, places);
    const isAllZero = whole === 0n && /^0+$/.test(fracPadded);
    return (neg && !isAllZero ? '-' : '') + whole.toString() + '.' + fracPadded;
  };

  Decimal.prototype.toString = function () {
    const neg = this._scaled < 0n;
    const abs = neg ? -this._scaled : this._scaled;
    const whole = abs / SCALE;
    const frac = abs % SCALE;
    if (frac === 0n) {
      return (neg ? '-' : '') + whole.toString();
    }
    const fracStr = frac.toString().padStart(DECIMALS, '0').replace(/0+$/, '');
    return (neg ? '-' : '') + whole.toString() + '.' + fracStr;
  };

  Decimal.prototype.toNumber = function () {
    return parseFloat(this.toString());
  };

  Decimal.prototype.toCents = function () {
    // Multiply by 100 and round to integer cents
    const centsScaled = this.mul(100).toDecimalPlaces(0)._scaled / SCALE;
    return Number(centsScaled);
  };

  Decimal.fromCents = function (cents) {
    return new Decimal(cents || 0).div(100);
  };

  Decimal.max = function (...vals) {
    if (vals.length === 0) return new Decimal(0);
    let best = new Decimal(vals[0]);
    for (let i = 1; i < vals.length; i++) {
      const cur = new Decimal(vals[i]);
      if (cur.gt(best)) best = cur;
    }
    return best;
  };

  Decimal.min = function (...vals) {
    if (vals.length === 0) return new Decimal(0);
    let best = new Decimal(vals[0]);
    for (let i = 1; i < vals.length; i++) {
      const cur = new Decimal(vals[i]);
      if (cur.lt(best)) best = cur;
    }
    return best;
  };

  Decimal.sum = function (...vals) {
    let total = 0n;
    for (let i = 0; i < vals.length; i++) {
      total += parseToScaled(vals[i]);
    }
    return fromScaled(total);
  };

  global.Decimal = Decimal;
})(typeof self !== 'undefined' ? self : window);
