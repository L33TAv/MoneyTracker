/**
 * @file js/db.js — Encrypted Local Vault Database Module (Dexie / IndexedDB)
 *
 * Manages all persistent Local-First storage for the Israeli Wealth Platform:
 * - Transactions (multi-currency ILS/USD/EUR, BOI FX rate, tx date vs billing date, installments)
 * - Import Batches (with 1-click atomic rollback)
 * - Categories & Auto-Categorization Rules
 * - Budgets & Dedicated Savings Buckets (דליי חיסכון וסימולטור צמיחה)
 * - Stock & Bond Trades (בורסת ת"א באגורות/שקלים + ארה"ב ואירופה + יומן החלטות השקעה)
 * - Options Ledger (Call / Put, קנייה / כתיבה, מעו"ף וארה"ב)
 * - Market Quotes & Bank of Israel Representative Rates / CPI Index
 * - At-Rest AES-256-GCM Vault Snapshot & `.vault` E2EE Backup/Restore
 */

/* global Dexie, Vault, Money */

(function () {
  'use strict';

  const db = new Dexie('MoneyTrackerDB');

  // Version 1 kept for smooth upgrade compatibility
  db.version(1).stores({
    transactions:
      '++id, importBatchId, hash, date, rawDescription, cleanDescription, ' +
      'amountInCents, type, currency, categoryId, account, ' +
      'isExcludedFromTotals, flagged, notes, [date+type]',
    importBatches:
      '++id, filename, importedAt, rowCount, totalDebited, totalCredited',
    categories:
      '++id, name, color, icon, type, isSystem',
    rules:
      '++id, field, operator, value, targetCategory, priority',
    budgets:
      '++id, categoryId, monthlyLimitCents, period',
    goals:
      '++id, name, targetAmountCents, currentAmountCents, deadline, color',
    settings:
      'key',
  });

  // Version 2: Full Israeli Wealth, Investments, Options, Quotes & Multi-Currency Vault Schema
  db.version(2).stores({
    transactions:
      '++id, importBatchId, hash, date, billingDate, rawDescription, cleanDescription, ' +
      'normalizedMerchant, amountInCents, originalAmountInCents, originalCurrency, boiRate, ' +
      'type, currency, categoryId, account, installmentCurrent, installmentTotal, ' +
      'transactionTime, isExcludedFromTotals, flagged, notes, [date+type]',
    importBatches:
      '++id, filename, institution, importedAt, rowCount, totalDebited, totalCredited',
    categories:
      '++id, name, color, icon, type, isSystem',
    rules:
      '++id, field, operator, value, targetCategory, priority',
    budgets:
      '++id, categoryId, monthlyLimitCents, period',
    goals:
      '++id, name, bucketType, targetAmountCents, currentAmountCents, ' +
      'monthlyContributionCents, annualReturnPct, deadline, color',
    stockTrades:
      '++id, symbol, market, assetClass, action, date, currency',
    optionsLedger:
      '++id, underlying, optionType, side, market, status, openDate, expirationDate',
    marketQuotes:
      'symbol, currency, asOf',
    monthlyRituals:
      'monthKey',
    settings:
      'key',
  });

  // ──────────────────────────────────────────────
  //  Default Israeli Seed Data
  // ──────────────────────────────────────────────

  const DEFAULT_EXPENSE_CATEGORIES = [
    { name: 'מזון וסופרמרקט (Food & Supermarket)',       color: '#EF4444', icon: '🛒', type: 'expense', isSystem: true },
    { name: 'מסעדות ומשלוחים (Dining & Delivery)',       color: '#F97316', icon: '🍔', type: 'expense', isSystem: true },
    { name: 'תחבורה, חניה ודלק (Transport & Fuel)',      color: '#06B6D4', icon: '🚗', type: 'expense', isSystem: true },
    { name: 'דיור, משכנתא וארנונה (Housing & Arnona)',   color: '#10B981', icon: '🏠', type: 'expense', isSystem: true },
    { name: 'חשבונות: חשמל, מים וגז (Utilities)',        color: '#EAB308', icon: '💡', type: 'expense', isSystem: true },
    { name: 'תקשורת ואינטרנט (Telecom & Internet)',      color: '#8B5CF6', icon: '📱', type: 'expense', isSystem: true },
    { name: 'בריאות, קופ"ח ופארם (Health & Pharm)',      color: '#14B8A6', icon: '💊', type: 'expense', isSystem: true },
    { name: 'חינוך, גנים וחוגים (Education & Kids)',     color: '#F59E0B', icon: '📚', type: 'expense', isSystem: true },
    { name: 'ועד בית (House Committee)',                 color: '#3B82F6', icon: '🏢', type: 'expense', isSystem: true },
    { name: 'קניות, ביגוד ולבית (Shopping & Home)',      color: '#0EA5E9', icon: '🛍️', type: 'expense', isSystem: true },
    { name: 'מנויים וסטרימינג (Subscriptions)',          color: '#EC4899', icon: '🎬', type: 'expense', isSystem: true },
    { name: 'ביטוח ועמלות פיננסיות (Insurance & Fees)',  color: '#6366F1', icon: '🛡️', type: 'expense', isSystem: true },
    { name: 'חופשות ונסיעות לחו"ל (Travel)',             color: '#38BDF8', icon: '✈️', type: 'expense', isSystem: true },
    { name: 'מתנות ותרומות (Gifts & Donations)',         color: '#FB7185', icon: '🎁', type: 'expense', isSystem: true },
    { name: 'שונות (Other)',                             color: '#94A3B8', icon: '📦', type: 'expense', isSystem: true },
  ];

  const DEFAULT_INCOME_CATEGORIES = [
    { name: 'משכורת ושכר עבודה (Salary)',                color: '#22C55E', icon: '💰', type: 'income', isSystem: true },
    { name: 'קצבאות וביטוח לאומי (Allowances)',          color: '#16A34A', icon: '🏛️', type: 'income', isSystem: true },
    { name: 'הכנסה מעסק / עצמאי (Freelance)',            color: '#0D9488', icon: '💻', type: 'income', isSystem: true },
    { name: 'דיבידנדים, שכירות והון (Investments)',      color: '#D97706', icon: '📈', type: 'income', isSystem: true },
    { name: 'העברות, ביט ופייבוקס (Transfers & Bit)',    color: '#2563EB', icon: '📲', type: 'income', isSystem: true },
    { name: 'הכנסה אחרת (Other Income)',                 color: '#4ADE80', icon: '💵', type: 'income', isSystem: true },
  ];

  const DEFAULT_SETTINGS = [
    { key: 'currency',        value: 'ILS' },
    { key: 'theme',           value: 'light' },
    { key: 'monthStartDay',   value: 1 },
    { key: 'dateMode',        value: 'transaction' }, // 'transaction' (מועד עסקה) | 'billing' (מועד חיוב)
    { key: 'costBasisMethod', value: 'FIFO' },        // 'FIFO' | 'WEIGHTED_AVG'
    { key: 'airGappedMode',   value: false },         // מצב כספת סגורה (אופליין מוחלט)
    { key: 'boiRateUSD',      value: '3.6500' },
    { key: 'boiRateEUR',      value: '3.9500' },
    { key: 'currentCpiIndex', value: '108.4' },       // מדד המחירים לצרכן לחישוב מס ריאלי
  ];

  const DEFAULT_QUOTES = [
    { symbol: 'USDILS=X', price: 3.6500, priceUnit: 'ILS',    currency: 'ILS', asOf: '2026-12-01', source: 'שער יציג בנק ישראל (ברירת מחדל)' },
    { symbol: 'EURILS=X', price: 3.9500, priceUnit: 'ILS',    currency: 'ILS', asOf: '2026-12-01', source: 'שער יציג בנק ישראל (ברירת מחדל)' },
    { symbol: 'TEVA.TA',  price: 6420,   priceUnit: 'AGOROT', currency: 'ILS', asOf: '2026-12-01', source: 'בורסת ת"א (אגורות)' },
    { symbol: 'LUMI.TA',  price: 3890,   priceUnit: 'AGOROT', currency: 'ILS', asOf: '2026-12-01', source: 'בורסת ת"א (אגורות)' },
    { symbol: 'NICE.TA',  price: 64500,  priceUnit: 'AGOROT', currency: 'ILS', asOf: '2026-12-01', source: 'בורסת ת"א (אגורות)' },
    { symbol: 'TA35.TA',  price: 2345,   priceUnit: 'ILS',    currency: 'ILS', asOf: '2026-12-01', source: 'מדד ת"א 35 (מעו"ף)' },
    { symbol: 'AAPL',     price: 232.50, priceUnit: 'USD',    currency: 'USD', asOf: '2026-12-01', source: 'NASDAQ' },
    { symbol: 'MSFT',     price: 428.80, priceUnit: 'USD',    currency: 'USD', asOf: '2026-12-01', source: 'NASDAQ' },
    { symbol: 'CSP1.DE',  price: 518.40, priceUnit: 'EUR',    currency: 'EUR', asOf: '2026-12-01', source: 'XETRA Europe' },
  ];

  async function seedDefaults() {
    await db.categories.bulkPut([
      ...DEFAULT_EXPENSE_CATEGORIES,
      ...DEFAULT_INCOME_CATEGORIES,
    ]);
    // Preserve existing user settings if present, only seed missing keys
    for (const s of DEFAULT_SETTINGS) {
      const existing = await db.settings.get(s.key);
      if (!existing) {
        await db.settings.put(s);
      }
    }
    const qCount = await db.marketQuotes.count();
    if (qCount === 0) {
      await db.marketQuotes.bulkPut(DEFAULT_QUOTES);
    }
  }

  // Encrypt sensitive free-text note/thesis fields at rest when Local Vault is unlocked
  async function sealSensitiveText(text) {
    if (!text) return '';
    if (typeof Vault !== 'undefined' && Vault.isConfigured() && Vault.isUnlocked()) {
      const enc = await Vault.encryptRecord({ v: String(text) });
      return JSON.stringify(enc);
    }
    return String(text);
  }

  async function unsealSensitiveText(stored) {
    if (!stored || typeof stored !== 'string') return stored || '';
    if (stored.startsWith('{"__encrypted":true')) {
      try {
        if (typeof Vault !== 'undefined' && Vault.isUnlocked()) {
          const dec = await Vault.decryptRecord(JSON.parse(stored));
          return dec.v || '';
        }
        return '🔒 [מוצפן בכספת]';
      } catch (_) {
        return '🔒 [מוצפן בכספת]';
      }
    }
    return stored;
  }

  window.DB = {
    _dexie: db,

    async init() {
      await db.open();
      const categoryCount = await db.categories.count();
      if (categoryCount === 0) {
        await seedDefaults();
      } else {
        // Ensure any new v2 settings/quotes exist
        for (const s of DEFAULT_SETTINGS) {
          const ex = await db.settings.get(s.key);
          if (!ex) await db.settings.put(s);
        }
        const qCount = await db.marketQuotes.count();
        if (qCount === 0) await db.marketQuotes.bulkPut(DEFAULT_QUOTES);
      }
    },

    // ────────── Transactions ──────────

    async addTransactions(txArray) {
      if (!Array.isArray(txArray) || txArray.length === 0) return [];
      const prepared = [];
      for (const tx of txArray) {
        const copy = { ...tx };
        if (copy.notes) {
          copy.notes = await sealSensitiveText(copy.notes);
        }
        if (!copy.billingDate) copy.billingDate = copy.date;
        if (!copy.originalCurrency) copy.originalCurrency = copy.currency || 'ILS';
        if (copy.originalAmountInCents == null) copy.originalAmountInCents = copy.amountInCents;
        if (!copy.boiRate) copy.boiRate = copy.originalCurrency === 'ILS' ? '1' : (Money.DEFAULT_BOI_RATES[copy.originalCurrency] || '1');
        prepared.push(copy);
      }
      return db.transactions.bulkAdd(prepared, { allKeys: true });
    },

    async getTransactions(filters = {}) {
      const {
        startDate,
        endDate,
        categoryId,
        type,
        account,
        search,
        flagged,
        useBillingDate = false,
      } = filters;

      const dateField = useBillingDate ? 'billingDate' : 'date';
      let collection;

      if (startDate && endDate && !useBillingDate) {
        collection = db.transactions.where('date').between(startDate, endDate, true, true);
      } else if (startDate && !useBillingDate) {
        collection = db.transactions.where('date').aboveOrEqual(startDate);
      } else if (endDate && !useBillingDate) {
        collection = db.transactions.where('date').belowOrEqual(endDate);
      } else if (categoryId !== undefined && categoryId !== null) {
        collection = db.transactions.where('categoryId').equals(categoryId);
      } else if (type) {
        collection = db.transactions.where('type').equals(type);
      } else if (account) {
        collection = db.transactions.where('account').equals(account);
      } else {
        collection = db.transactions.toCollection();
      }

      if (useBillingDate && (startDate || endDate)) {
        collection = collection.and((tx) => {
          const d = tx.billingDate || tx.date;
          if (startDate && d < startDate) return false;
          if (endDate && d > endDate) return false;
          return true;
        });
      }

      if (categoryId !== undefined && categoryId !== null) {
        collection = collection.and((tx) => tx.categoryId === categoryId);
      }
      if (type) {
        collection = collection.and((tx) => tx.type === type);
      }
      if (account) {
        collection = collection.and((tx) => tx.account === account);
      }
      if (flagged) {
        collection = collection.and((tx) => tx.flagged === true);
      }
      if (search) {
        const needle = search.toLowerCase();
        collection = collection.and((tx) => {
          const clean = (tx.cleanDescription || '').toLowerCase();
          const raw = (tx.rawDescription || '').toLowerCase();
          const norm = (tx.normalizedMerchant || '').toLowerCase();
          const acc = (tx.account || '').toLowerCase();
          return clean.includes(needle) || raw.includes(needle) || norm.includes(needle) || acc.includes(needle);
        });
      }

      const results = await collection.toArray();
      for (const r of results) {
        if (r.notes) r.notes = await unsealSensitiveText(r.notes);
      }

      results.sort((a, b) => {
        const da = a[dateField] || a.date;
        const dbDate = b[dateField] || b.date;
        if (dbDate > da) return 1;
        if (dbDate < da) return -1;
        return String(b.id || '').localeCompare(String(a.id || ''));
      });

      return results;
    },

    async updateTransaction(id, changes) {
      const copy = { ...changes };
      if (copy.notes !== undefined) {
        copy.notes = await sealSensitiveText(copy.notes);
      }
      return db.transactions.update(id, copy);
    },

    async deleteTransaction(id) {
      return db.transactions.delete(id);
    },

    // ────────── Import Batches ──────────

    async rollbackImport(batchId) {
      return db.transaction('rw', db.transactions, db.importBatches, async () => {
        const txsToDelete = await db.transactions
          .where('importBatchId')
          .equals(batchId)
          .toArray();
        const ids = txsToDelete.map((tx) => tx.id);
        await db.transactions.bulkDelete(ids);
        await db.importBatches.delete(batchId);
        return ids.length;
      });
    },

    async getImportBatches() {
      const batches = await db.importBatches.toArray();
      batches.sort((a, b) => (b.importedAt > a.importedAt ? 1 : b.importedAt < a.importedAt ? -1 : 0));
      return batches;
    },

    // ────────── Categories ──────────

    async getCategories(type) {
      if (type) return db.categories.where('type').equals(type).toArray();
      return db.categories.toArray();
    },

    async addCategory(cat) {
      return db.categories.add({ ...cat, isSystem: cat.isSystem || false });
    },

    async updateCategory(id, changes) {
      return db.categories.update(id, changes);
    },

    async deleteCategory(id) {
      const cat = await db.categories.get(id);
      if (!cat) return;
      if (cat.isSystem) {
        throw new Error(`לא ניתן למחוק קטגוריית מערכת "${cat.name}".`);
      }
      return db.categories.delete(id);
    },

    // ────────── Rules ──────────

    async getRules() {
      return db.rules.orderBy('priority').toArray();
    },

    async addRule(rule) {
      return db.rules.add(rule);
    },

    async updateRule(id, changes) {
      return db.rules.update(id, changes);
    },

    async deleteRule(id) {
      return db.rules.delete(id);
    },

    // ────────── Budgets & Savings Buckets (Goals) ──────────

    async getBudgets() {
      return db.budgets.toArray();
    },

    async setBudget(categoryId, limitCents, period = 'monthly') {
      const existing = await db.budgets.where('categoryId').equals(categoryId).first();
      if (existing) {
        await db.budgets.update(existing.id, { monthlyLimitCents: limitCents, period });
        return existing.id;
      }
      return db.budgets.add({ categoryId, monthlyLimitCents: limitCents, period });
    },

    async deleteBudget(id) {
      return db.budgets.delete(id);
    },

    async getGoals() {
      return db.goals.toArray();
    },

    async addGoal(goal) {
      return db.goals.add({
        currentAmountCents: 0,
        monthlyContributionCents: 150000, // ₪1,500 default
        annualReturnPct: 6.0,
        bucketType: 'custom',
        ...goal,
      });
    },

    async updateGoal(id, changes) {
      return db.goals.update(id, changes);
    },

    async deleteGoal(id) {
      return db.goals.delete(id);
    },

    // ────────── Investments: Stocks, Bonds & Decision Journal ──────────

    async getStockTrades() {
      const rows = await db.stockTrades.toArray();
      for (const r of rows) {
        if (r.thesis) r.thesis = await unsealSensitiveText(r.thesis);
      }
      rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.id || 0) - (b.id || 0)));
      return rows;
    },

    async addStockTrade(trade) {
      const copy = { ...trade };
      if (copy.thesis) copy.thesis = await sealSensitiveText(copy.thesis);
      return db.stockTrades.add(copy);
    },

    async updateStockTrade(id, changes) {
      const copy = { ...changes };
      if (copy.thesis !== undefined) copy.thesis = await sealSensitiveText(copy.thesis);
      return db.stockTrades.update(id, copy);
    },

    async deleteStockTrade(id) {
      return db.stockTrades.delete(id);
    },

    // ────────── Investments: Options Ledger (ארה"ב ומעו"ף ת"א) ──────────

    async getOptionsLedger() {
      const rows = await db.optionsLedger.toArray();
      for (const r of rows) {
        if (r.thesis) r.thesis = await unsealSensitiveText(r.thesis);
      }
      rows.sort((a, b) => (b.openDate > a.openDate ? 1 : b.openDate < a.openDate ? -1 : 0));
      return rows;
    },

    async addOptionTrade(opt) {
      const copy = { ...opt };
      if (copy.thesis) copy.thesis = await sealSensitiveText(copy.thesis);
      return db.optionsLedger.add(copy);
    },

    async updateOptionTrade(id, changes) {
      const copy = { ...changes };
      if (copy.thesis !== undefined) copy.thesis = await sealSensitiveText(copy.thesis);
      return db.optionsLedger.update(id, copy);
    },

    async deleteOptionTrade(id) {
      return db.optionsLedger.delete(id);
    },

    // ────────── Market Quotes & BOI FX Rates ──────────

    async getMarketQuotes() {
      return db.marketQuotes.toArray();
    },

    async getQuoteMap() {
      const all = await db.marketQuotes.toArray();
      const map = {};
      for (const q of all) {
        map[String(q.symbol).toUpperCase()] = q;
      }
      return map;
    },

    async upsertMarketQuotes(quotesArray) {
      if (!Array.isArray(quotesArray) || quotesArray.length === 0) return;
      const normalized = quotesArray.map(q => ({
        symbol: String(q.symbol || '').trim().toUpperCase(),
        price: Number(q.price),
        priceUnit: q.priceUnit || (q.currency === 'ILA' ? 'AGOROT' : (q.currency || 'ILS')),
        currency: q.currency === 'ILA' ? 'ILS' : (q.currency || 'ILS'),
        asOf: q.asOf || new Date().toISOString().slice(0, 10),
        source: q.source || 'עדכון ידני',
      })).filter(q => q.symbol && Number.isFinite(q.price));

      await db.marketQuotes.bulkPut(normalized);

      // Sync BOI representative FX shortcuts if USDILS=X / EURILS=X updated
      for (const q of normalized) {
        if (q.symbol === 'USDILS=X' || q.symbol === 'USD/ILS' || q.symbol === 'USD') {
          await db.settings.put({ key: 'boiRateUSD', value: String(q.price) });
        }
        if (q.symbol === 'EURILS=X' || q.symbol === 'EUR/ILS' || q.symbol === 'EUR') {
          await db.settings.put({ key: 'boiRateEUR', value: String(q.price) });
        }
        if (q.symbol === 'CPI_IL' || q.symbol === 'CPI') {
          await db.settings.put({ key: 'currentCpiIndex', value: String(q.price) });
        }
      }
    },

    // ────────── Monthly Closing Ritual ("טקס סגירת חודש") ──────────

    async getMonthlyRitual(monthKey) {
      const rec = await db.monthlyRituals.get(monthKey);
      return rec || { monthKey, steps: {} };
    },

    async saveMonthlyRitual(monthKey, steps) {
      return db.monthlyRituals.put({ monthKey, steps, updatedAt: new Date().toISOString() });
    },

    // ────────── Settings ──────────

    async getSetting(key) {
      const record = await db.settings.get(key);
      return record ? record.value : undefined;
    },

    async setSetting(key, value) {
      return db.settings.put({ key, value });
    },

    // ────────── Full Export / Restore (Plain JSON & Encrypted `.vault`) ──────────

    async exportAll() {
      const [
        transactions,
        categories,
        rules,
        budgets,
        goals,
        settings,
        importBatches,
        stockTrades,
        optionsLedger,
        marketQuotes,
        monthlyRituals,
      ] = await Promise.all([
        this.getTransactions({}),
        db.categories.toArray(),
        db.rules.toArray(),
        db.budgets.toArray(),
        db.goals.toArray(),
        db.settings.toArray(),
        db.importBatches.toArray(),
        this.getStockTrades(),
        this.getOptionsLedger(),
        db.marketQuotes.toArray(),
        db.monthlyRituals.toArray(),
      ]);

      return {
        schemaVersion: 2,
        transactions,
        categories,
        rules,
        budgets,
        goals,
        settings,
        importBatches,
        stockTrades,
        optionsLedger,
        marketQuotes,
        monthlyRituals,
        exportedAt: new Date().toISOString(),
      };
    },

    async importAll(json) {
      const requiredKeys = [
        'transactions',
        'categories',
        'rules',
        'budgets',
        'goals',
        'settings',
        'importBatches',
      ];

      for (const key of requiredKeys) {
        if (!json[key] || !Array.isArray(json[key])) {
          throw new Error(`קובץ גיבוי לא תקין: חסרה טבלה "${key}".`);
        }
      }

      await db.transaction(
        'rw',
        [
          db.transactions,
          db.categories,
          db.rules,
          db.budgets,
          db.goals,
          db.settings,
          db.importBatches,
          db.stockTrades,
          db.optionsLedger,
          db.marketQuotes,
          db.monthlyRituals,
        ],
        async () => {
          await Promise.all([
            db.transactions.clear(),
            db.categories.clear(),
            db.rules.clear(),
            db.budgets.clear(),
            db.goals.clear(),
            db.settings.clear(),
            db.importBatches.clear(),
            db.stockTrades.clear(),
            db.optionsLedger.clear(),
            db.marketQuotes.clear(),
            db.monthlyRituals.clear(),
          ]);

          await Promise.all([
            db.transactions.bulkAdd(json.transactions),
            db.categories.bulkAdd(json.categories),
            db.rules.bulkAdd(json.rules),
            db.budgets.bulkAdd(json.budgets),
            db.goals.bulkAdd(json.goals),
            db.settings.bulkPut(json.settings),
            db.importBatches.bulkAdd(json.importBatches),
            Array.isArray(json.stockTrades) && json.stockTrades.length > 0
              ? db.stockTrades.bulkAdd(json.stockTrades)
              : Promise.resolve(),
            Array.isArray(json.optionsLedger) && json.optionsLedger.length > 0
              ? db.optionsLedger.bulkAdd(json.optionsLedger)
              : Promise.resolve(),
            Array.isArray(json.marketQuotes) && json.marketQuotes.length > 0
              ? db.marketQuotes.bulkPut(json.marketQuotes)
              : db.marketQuotes.bulkPut(DEFAULT_QUOTES),
            Array.isArray(json.monthlyRituals) && json.monthlyRituals.length > 0
              ? db.monthlyRituals.bulkPut(json.monthlyRituals)
              : Promise.resolve(),
          ]);
        }
      );
    },

    async exportEncryptedVault(password) {
      const dump = await this.exportAll();
      return Vault.createEncryptedVaultFile(dump, password);
    },

    async importEncryptedVault(vaultText, password) {
      const dump = await Vault.openEncryptedVaultFile(vaultText, password);
      await this.importAll(dump);
      return dump;
    },

    async clearAll() {
      await db.transaction(
        'rw',
        [
          db.transactions,
          db.categories,
          db.rules,
          db.budgets,
          db.goals,
          db.settings,
          db.importBatches,
          db.stockTrades,
          db.optionsLedger,
          db.marketQuotes,
          db.monthlyRituals,
        ],
        async () => {
          await Promise.all([
            db.transactions.clear(),
            db.categories.clear(),
            db.rules.clear(),
            db.budgets.clear(),
            db.goals.clear(),
            db.settings.clear(),
            db.importBatches.clear(),
            db.stockTrades.clear(),
            db.optionsLedger.clear(),
            db.marketQuotes.clear(),
            db.monthlyRituals.clear(),
          ]);
        }
      );
      await seedDefaults();
    },

    async requestPersistence() {
      if (navigator.storage && navigator.storage.persist) {
        return navigator.storage.persist();
      }
      return false;
    },
  };
})();
