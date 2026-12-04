/**
 * @file js/quote-worker.js — Zero-Knowledge Anonymous Outbound Market Quote Worker
 *
 * Implements PRD Section 2, Channel 2 ("שואב שערי מניות אנונימי"):
 * - Runs in an isolated Web Worker thread with ZERO access to IndexedDB, DOM, or Vault state.
 * - Accepts ONLY sanitized ticker strings (e.g., ["TEVA.TA", "AAPL", "USDILS=X"]).
 * - Strictly validates every symbol against `/^[A-Z0-9.\-=^]{1,15}$/` and shuffles order
 *   so no portfolio structure, share quantities, cost basis, or user identity can ever leak.
 * - Queries public closing-price endpoints ONLY when Air-Gapped Mode is disabled.
 */
'use strict';

const SAFE_TICKER_RE = /^[A-Z0-9.\-=^]{1,15}$/;

function sanitizeAndShuffleTickers(rawSymbols) {
  if (!Array.isArray(rawSymbols)) return [];
  const cleanSet = new Set();
  for (const item of rawSymbols) {
    if (typeof item !== 'string') continue;
    const sym = item.trim().toUpperCase();
    if (SAFE_TICKER_RE.test(sym)) {
      cleanSet.add(sym);
    }
  }
  const arr = Array.from(cleanSet);
  // Fisher-Yates shuffle to break deterministic ordering
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function fetchYahooClosingQuote(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const json = await response.json();
  const result = json?.chart?.result?.[0];
  const meta = result?.meta;
  if (!meta || meta.regularMarketPrice == null) {
    throw new Error('No quote in response');
  }
  return {
    symbol,
    price: Number(meta.regularMarketPrice),
    currency: meta.currency || (symbol.endsWith('.TA') ? 'ILA' : 'USD'),
    asOf: new Date((meta.regularMarketTime || Date.now() / 1000) * 1000).toISOString().slice(0, 10),
    source: 'Yahoo Finance (Anonymous Worker)',
  };
}

self.addEventListener('message', async (event) => {
  const { requestId, action, symbols, airGapped } = event.data || {};

  if (action !== 'FETCH_QUOTES') return;

  // Enforce Channel 3 Air-Gapped Closed Vault Mode inside the worker as well
  if (airGapped) {
    self.postMessage({
      requestId,
      ok: false,
      blockedByAirGap: true,
      error: 'מצב כספת סגורה (אופליין מוחלט) פעיל — כל תקשורת החוצה חסומה. ניתן לטעון קובץ שערים ידני.',
      auditEntry: {
        timestamp: new Date().toISOString(),
        status: 'BLOCKED_AIRGAP',
        symbolsSent: [],
      },
    });
    return;
  }

  const sanitized = sanitizeAndShuffleTickers(symbols);
  const auditEntry = {
    timestamp: new Date().toISOString(),
    status: 'OUTBOUND_ANONYMOUS',
    symbolsSent: sanitized,
    payloadNote: 'Zero-Knowledge: נשלחו סימולים ציבוריים בלבד ללא כמות יחידות, שווי או מזהה.',
  };

  if (sanitized.length === 0) {
    self.postMessage({
      requestId,
      ok: true,
      quotes: [],
      errors: [],
      auditEntry,
    });
    return;
  }

  const quotes = [];
  const errors = [];

  for (const sym of sanitized) {
    try {
      const q = await fetchYahooClosingQuote(sym);
      quotes.push(q);
    } catch (err) {
      errors.push({ symbol: sym, message: err.message || 'Network/CORS blocked' });
    }
  }

  auditEntry.receivedCount = quotes.length;
  auditEntry.failedCount = errors.length;

  self.postMessage({
    requestId,
    ok: quotes.length > 0,
    quotes,
    errors,
    auditEntry,
  });
});
