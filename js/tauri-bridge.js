/**
 * @file js/tauri-bridge.js — Unified Runtime Bridge (Tauri v2 Rust Core <-> Browser/PWA)
 *
 * Automatically detects whether the app is running inside the native Tauri v2 shell
 * (`window.__TAURI_INTERNALS__`) or directly as a Local-First Browser/PWA app.
 *
 * Enforces Zero-Trust isolation & Air-Gapped Vault controls across both runtimes.
 */
window.TauriBridge = (() => {
  'use strict';

  const AUDIT_LOG_KEY = 'iw_network_audit_log_v1';

  function isNative() {
    return typeof window !== 'undefined' &&
      (typeof window.__TAURI_INTERNALS__?.invoke === 'function' ||
       typeof window.__TAURI__?.core?.invoke === 'function');
  }

  async function invokeRust(cmd, args = {}) {
    if (typeof window.__TAURI__?.core?.invoke === 'function') {
      return window.__TAURI__.core.invoke(cmd, args);
    }
    if (typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
      return window.__TAURI_INTERNALS__.invoke(cmd, args);
    }
    throw new Error(`Tauri runtime not active for command: ${cmd}`);
  }

  function getNetworkAuditLog() {
    try {
      return JSON.parse(localStorage.getItem(AUDIT_LOG_KEY) || '[]');
    } catch (_) {
      return [];
    }
  }

  function appendAuditEntry(entry) {
    const log = getNetworkAuditLog();
    log.unshift(entry);
    if (log.length > 50) log.length = 50;
    localStorage.setItem(AUDIT_LOG_KEY, JSON.stringify(log));
  }

  async function deriveKeyArgon2id(password, saltHex, memoryKiB, iterations, parallelism) {
    return invokeRust('derive_key_argon2id', {
      password,
      saltHex,
      memoryKib: memoryKiB,
      iterations,
      parallelism,
    });
  }

  /**
   * Fetch anonymous closing quotes for public symbols ONLY.
   * Never accepts holdings objects — caller passes string array, and we strip again here.
   *
   * @param {string[]} symbols
   * @param {boolean} airGappedMode
   */
  async function fetchAnonymousQuotes(symbols, airGappedMode = false) {
    const cleanSymbols = Array.from(new Set(
      (symbols || [])
        .map(s => String(s || '').trim().toUpperCase())
        .filter(s => /^[A-Z0-9.\-=^]{1,15}$/.test(s))
    ));

    if (airGappedMode) {
      const entry = {
        timestamp: new Date().toISOString(),
        runtime: isNative() ? 'Tauri Rust Core' : 'Browser Sandbox',
        status: 'BLOCKED_AIRGAP',
        symbolsSent: [],
        payloadNote: 'מצב כספת סגורה פעיל — בקשת הרשת נחסמה מקומית.',
      };
      appendAuditEntry(entry);
      return {
        ok: false,
        blockedByAirGap: true,
        quotes: [],
        errors: [{ symbol: '*', message: entry.payloadNote }],
        auditEntry: entry,
      };
    }

    // 1. Native Tauri v2 Rust Outbound Worker
    if (isNative()) {
      const res = await invokeRust('fetch_anonymous_quotes', {
        symbols: cleanSymbols,
        airGapped: Boolean(airGappedMode),
      });
      if (res?.auditEntry) appendAuditEntry(res.auditEntry);
      return res;
    }

    // 2. Browser Web Worker (falls back cleanly if Worker is restricted on `file://`)
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (result?.auditEntry) appendAuditEntry(result.auditEntry);
        resolve(result);
      };

      try {
        const worker = new Worker('js/quote-worker.js');
        const requestId = Money.generateId();
        const timer = setTimeout(() => {
          worker.terminate();
          finish({
            ok: false,
            quotes: [],
            errors: [{ symbol: '*', message: 'תם הזמן הקצוב לפנייה לשרת הציבורי' }],
            auditEntry: {
              timestamp: new Date().toISOString(),
              runtime: 'Web Worker',
              status: 'TIMEOUT',
              symbolsSent: cleanSymbols,
            },
          });
        }, 12000);

        worker.onmessage = (ev) => {
          if (ev.data?.requestId !== requestId) return;
          clearTimeout(timer);
          worker.terminate();
          finish(ev.data);
        };

        worker.onerror = () => {
          clearTimeout(timer);
          worker.terminate();
          // Fallback when Chrome blocks `new Worker()` on local `file://` URLs:
          fetchQuotesDirectAnonymous(cleanSymbols).then(finish);
        };

        worker.postMessage({
          requestId,
          action: 'FETCH_QUOTES',
          symbols: cleanSymbols,
          airGapped: Boolean(airGappedMode),
        });
      } catch (_) {
        // Direct anonymous fetch fallback for `file://` protocol
        fetchQuotesDirectAnonymous(cleanSymbols).then(finish);
      }
    });
  }

  async function fetchQuotesDirectAnonymous(cleanSymbols) {
    const quotes = [];
    const errors = [];
    for (const sym of cleanSymbols) {
      try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=5d`;
        const resp = await fetch(url, {
          method: 'GET',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        const meta = json?.chart?.result?.[0]?.meta;
        if (!meta || meta.regularMarketPrice == null) throw new Error('חסר מחיר סגירה');
        quotes.push({
          symbol: sym,
          price: Number(meta.regularMarketPrice),
          currency: meta.currency || (sym.endsWith('.TA') ? 'ILA' : 'USD'),
          asOf: new Date((meta.regularMarketTime || Date.now() / 1000) * 1000).toISOString().slice(0, 10),
          source: 'Yahoo Finance (Zero-Knowledge)',
        });
      } catch (e) {
        errors.push({ symbol: sym, message: e.message || 'חסום ע"י מדיניות דפדפן מקומית (CORS)' });
      }
    }
    const auditEntry = {
      timestamp: new Date().toISOString(),
      runtime: 'Browser Anonymous Fetch',
      status: quotes.length > 0 ? 'SUCCESS' : 'OFFLINE_OR_CORS',
      symbolsSent: cleanSymbols,
      receivedCount: quotes.length,
      payloadNote: 'Zero-Knowledge: נשלחו סימולים בלבד ללא פרטים מזהים או כמויות.',
    };
    return { ok: quotes.length > 0, quotes, errors, auditEntry };
  }

  return Object.freeze({
    isNative,
    invokeRust,
    deriveKeyArgon2id,
    fetchAnonymousQuotes,
    getNetworkAuditLog,
    appendAuditEntry,
  });
})();
