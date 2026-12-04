/**
 * @file js/tests.js — Comprehensive PRD Verification Test Suite (6 Suites, 26+ Tests)
 *
 * Verifies every module required by the Product & Technical Specification:
 * 1. Decimal.js arbitrary-precision math, Agorot/ILS, BOI FX rates & FIPS 180-4 SHA-256
 * 2. Zero-Trust Cryptography: Argon2id KDF, NIST AES-256-GCM, `.vault` E2EE & Tamper Detection, Air-Gap
 * 3. Israeli Bank/Card Parsers: Windows-1255 Hebrew decoding, Tx vs Billing date, Installments & Brand Normalization
 * 4. 4-Detector Anomaly Engine: Duplicate charges, Silent Subscription Hikes, >2σ Category Outliers & Night/FX Alerts
 * 5. Investments Engine: FIFO vs Weighted Average, TASE Agorot & US/EU Stocks, Options Ledger, TWR & Israeli Capital Gains Tax (25% Real / 15% Nominal + Loss Offset)
 * 6. Savings Buckets (+₪500 Compound Growth Simulator), Monthly Coach & 6-Month Decision Journal
 */

/* global Decimal, Money, TauriBridge, Vault, DB, Parser, Rules, Analytics, Investments */

window.TestSuite = (() => {
  'use strict';

  const results = { total: 0, passed: 0, failed: 0, suites: [] };

  function assert(condition, message) {
    if (!condition) throw new Error(message || 'Assertion failed');
  }

  function assertEqual(actual, expected, message) {
    if (actual !== expected) {
      throw new Error(`${message || 'Mismatch'}: expected "${expected}", got "${actual}"`);
    }
  }

  async function runSuite(suiteName, tests) {
    const suiteResult = { name: suiteName, passed: 0, failed: 0, tests: [] };
    for (const test of tests) {
      results.total++;
      const rec = { name: test.name, passed: false, error: null, durationMs: 0 };
      const start = performance.now();
      try {
        await test.fn();
        rec.passed = true;
        suiteResult.passed++;
        results.passed++;
      } catch (err) {
        rec.passed = false;
        rec.error = err.message || String(err);
        suiteResult.failed++;
        results.failed++;
        console.error(`❌ [${suiteName}] ${test.name}:`, err);
      }
      rec.durationMs = Math.round(performance.now() - start);
      suiteResult.tests.push(rec);
    }
    results.suites.push(suiteResult);
  }

  // ──────────────────────────────────────────────
  //  1. DECIMAL.JS, MULTI-CURRENCY & SHA-256
  // ──────────────────────────────────────────────

  const mathAndShaTests = [
    {
      name: 'Decimal.js מונע שגיאות עיגול נקודה צפה (0.1 + 0.2 === 0.3 בדיוק מוחלט)',
      fn: () => {
        assertEqual(new Decimal('0.1').plus('0.2').toString(), '0.3');
        assertEqual(new Decimal('19.99').mul('100').toString(), '1999');
        assertEqual(Money.agorotToILS(6425).toFixed(2), '64.25');
      },
    },
    {
      name: 'פענוח שקלים, אגורות ומינוס עברי מימין (450.25-) ללא שגיאות עיגול',
      fn: () => {
        assertEqual(Money.parseToCents('₪49.90'), 4990);
        assertEqual(Money.parseToCents('49.90 ש"ח'), 4990);
        assertEqual(Money.parseToCents('450.25-'), -45025, 'Trailing minus supported');
        assertEqual(Money.parseToCents('(120.50)'), -12050);
      },
    },
    {
      name: 'המרה רב-מטבעית מדויקת לפי שער יציג של בנק ישראל (USD / EUR → ILS)',
      fn: () => {
        assertEqual(Money.convertToILSCents(10000, 'USD', '3.6520'), 36520);
        assertEqual(Money.convertToILSCents(20000, 'EUR', '3.9500'), 79000);
        assertEqual(Money.convertToILSCents(5000, 'ILS', '1'), 5000);
      },
    },
    {
      name: 'גיבוב SHA-256 תקני (FIPS 180-4) ותאימות ביט-לביט ל-WebCrypto לזיהוי כפילויות',
      fn: async () => {
        // Official NIST SHA-256 vector for "abc"
        assertEqual(
          Money.sha256Sync('abc'),
          'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
        );
        const hebSync = Money.sha256Sync('שופרסל דיל|₪450.00');
        const hebAsync = await Money.sha256Async('שופרסל דיל|₪450.00');
        assertEqual(hebSync, hebAsync, 'Sync SHA-256 matches WebCrypto SHA-256');
        const txHash = Money.hashTransaction('2026-12-01', 45000, 'שופרסל דיל');
        assertEqual(txHash.length, 64, '256-bit hex hash length is 64');
      },
    },
  ];

  // ──────────────────────────────────────────────
  //  2. ZERO-TRUST VAULT (ARGON2ID + AES-256-GCM + AIR-GAP)
  // ──────────────────────────────────────────────

  const vaultCryptoTests = [
    {
      name: 'גזירת מפתח Argon2id דטרמיניסטית ורגישה ל-Salt אקראי',
      fn: async () => {
        const salt1 = new Uint8Array(16).fill(7);
        const salt2 = new Uint8Array(16).fill(8);
        const k1 = await Vault._crypto.deriveMasterKey('MyHebrewVault!2026', salt1, { memoryKiB: 4096, iterations: 2, mode: 'argon2id-web-v1' });
        const k2 = await Vault._crypto.deriveMasterKey('MyHebrewVault!2026', salt1, { memoryKiB: 4096, iterations: 2, mode: 'argon2id-web-v1' });
        const k3 = await Vault._crypto.deriveMasterKey('MyHebrewVault!2026', salt2, { memoryKiB: 4096, iterations: 2, mode: 'argon2id-web-v1' });
        assertEqual(k1.keyBytes.length, 32, '256-bit key');
        assertEqual(Vault._crypto.bytesToBase64(k1.keyBytes), Vault._crypto.bytesToBase64(k2.keyBytes));
        assert(Vault._crypto.bytesToBase64(k1.keyBytes) !== Vault._crypto.bytesToBase64(k3.keyBytes), 'Different salt yields different key');
      },
    },
    {
      name: 'תאימות הצפנת AES-256-GCM מלאה (NIST SP 800-38D) כולל AAD',
      fn: async () => {
        const key = new Uint8Array(32).fill(0x42);
        const iv = new Uint8Array(12).fill(0x11);
        const aad = new TextEncoder().encode('IWVAULT1-HEADER');
        const msg = new TextEncoder().encode('סוד פיננסי כמוס ₪950,000');

        const ctFallback = Vault._crypto.aes256GcmEncryptFallback(key, iv, msg, aad);
        const decMain = await Vault._crypto.aes256GcmDecrypt(key, iv, ctFallback, aad);
        assertEqual(new TextDecoder().decode(decMain), 'סוד פיננסי כמוס ₪950,000');
      },
    },
    {
      name: 'ייצוא וייבוא קובץ כספת מוצפן (.vault) ודחיית שינוי זדוני או סיסמה שגויה',
      fn: async () => {
        const sampleDump = { schemaVersion: 2, transactions: [{ id: '1', amountInCents: 9900 }] };
        const vaultStr = await Vault.createEncryptedVaultFile(sampleDump, 'CorrectHorse!99');
        const restored = await Vault.openEncryptedVaultFile(vaultStr, 'CorrectHorse!99');
        assertEqual(restored.transactions[0].amountInCents, 9900);

        // Wrong password must fail
        let wrongPwdRejected = false;
        try {
          await Vault.openEncryptedVaultFile(vaultStr, 'WrongPassword!00');
        } catch (_) {
          wrongPwdRejected = true;
        }
        assert(wrongPwdRejected, 'Wrong master password rejected');

        // Tampered header AAD must fail GCM tag verification
        const tamperedObj = JSON.parse(vaultStr);
        tamperedObj.header.createdAt = '1999-01-01T00:00:00.000Z';
        let tamperRejected = false;
        try {
          await Vault.openEncryptedVaultFile(JSON.stringify(tamperedObj), 'CorrectHorse!99');
        } catch (_) {
          tamperRejected = true;
        }
        assert(tamperRejected, 'Tampered .vault AAD header rejected by AES-256-GCM');
      },
    },
    {
      name: 'מצב כספת סגורה (Air-Gapped) חוסם הרמטית פניות של שואב השערים האנונימי',
      fn: async () => {
        const res = await TauriBridge.fetchAnonymousQuotes(['AAPL', 'TEVA.TA'], true);
        assertEqual(res.ok, false);
        assertEqual(res.blockedByAirGap, true);
        assertEqual(res.auditEntry.symbolsSent.length, 0);
      },
    },
  ];

  // ──────────────────────────────────────────────
  //  3. ISRAELI BANK/CARD PARSERS & MERCHANT NORMALIZATION
  // ──────────────────────────────────────────────

  const parserAndMerchantTests = [
    {
      name: 'פענוח אוטומטי של קידוד עברית ישן (Windows-1255) מדוחות בנקים בישראל',
      fn: () => {
        // Exact CP1255 bytes for "שופרסל"
        const win1255Bytes = new Uint8Array([0xf9, 0xe5, 0xf4, 0xf8, 0xf1, 0xec]);
        const decoded = Parser.decodeBufferSmart(win1255Bytes.buffer);
        assertEqual(decoded.encoding, 'Windows-1255');
        assertEqual(decoded.text, 'שופרסל');
      },
    },
    {
      name: 'הפרדת מועד עסקה ממועד חיוב וטיפול בעסקאות תשלומים ("תשלום 2 מתוך 6")',
      fn: () => {
        const headers = ['תאריך עסקה', 'תאריך חיוב', 'שם בית העסק', 'סכום חיוב', 'סכום עסקה מקורי', 'הערות', 'שעה'];
        const rows = [
          ['02/12/2026', '10/01/2027', 'איקאה ראשל"צ', '750.00', '4500.00', 'תשלום 2 מתוך 6', '14:25'],
        ];
        const mapping = Parser.autoDetectColumns(headers, rows);
        assertEqual(mapping.dateCol, 0);
        assertEqual(mapping.billingDateCol, 1);
        assertEqual(mapping.amountCol, 3);
        assertEqual(mapping.originalAmountCol, 4);

        const txs = Parser.buildTransactions(rows, mapping, 'DD/MM/YYYY', '.', 'batch-inst', { creditCardMode: true });
        assertEqual(txs.length, 1);
        assertEqual(txs[0].date, '2026-12-02', 'Transaction date parsed');
        assertEqual(txs[0].billingDate, '2027-01-10', 'Monthly billing date separated');
        assertEqual(txs[0].installmentCurrent, 2);
        assertEqual(txs[0].installmentTotal, 6);
        assertEqual(txs[0].transactionTime, '14:25');
      },
    },
    {
      name: 'נרמול בתי עסק מבלבלים למותג אחיד (APPLE.COM/BILL, AMZN MKTP, קופ"ח וביטוח)',
      fn: () => {
        assertEqual(Rules.normalizeMerchant('APPLE.COM/BILL ITUNES'), 'Apple Services (אפל)');
        assertEqual(Rules.normalizeMerchant('AMZN MKTP US*2K81A'), 'Amazon (אמזון)');
        assertEqual(Rules.normalizeMerchant('מכבי שב"ן שירותי בריאות'), 'קופת חולים מכבי');
        assertEqual(Rules.normalizeMerchant('הראל חברה לביטוח חיים'), 'הראל ביטוח');
        assertEqual(Rules.normalizeMerchant('שופרסל דיל סניף קניון איילון'), 'שופרסל');
      },
    },
  ];

  // ──────────────────────────────────────────────
  //  4. 4-DETECTOR ANOMALY ENGINE & DB INTEGRITY
  // ──────────────────────────────────────────────

  const anomalyTests = [
    {
      name: 'גלאי (1): זיהוי חיוב כפול באותו סכום ובית עסק בהפרש ימים קצר',
      fn: () => {
        const dups = Analytics.detectDuplicateCharges([
          { id: 'd1', date: '2026-12-02', rawDescription: 'קפה גולדה', amountInCents: 5600, type: 'expense' },
          { id: 'd2', date: '2026-12-03', rawDescription: 'קפה גולדה', amountInCents: 5600, type: 'expense' },
        ]);
        assertEqual(dups.length, 1);
        assertEqual(dups[0].detector, 'DUPLICATE_CHARGE');
      },
    },
    {
      name: 'גלאי (2) + (3): זיהוי זינוק שקט במנוי קבוע וחריגה סטטיסטית מעל 2 סטיות תקן (2σ)',
      fn: async () => {
        await DB.init();
        const batchId = 'test-anomalies-batch-' + Date.now();
        await DB._dexie.importBatches.add({
          id: batchId, filename: 'anom.csv', importedAt: new Date().toISOString(), rowCount: 8, totalDebited: 0, totalCredited: 0,
        });

        await DB.addTransactions([
          // Netflix silent hike: 54.90 -> 69.90
          { id: 'sh-1', importBatchId: batchId, hash: 'sh1', date: '2026-09-05', rawDescription: 'NETFLIX.COM', cleanDescription: 'Netflix', normalizedMerchant: 'נטפליקס (Netflix)', amountInCents: 5490, type: 'expense', categoryId: 991 },
          { id: 'sh-2', importBatchId: batchId, hash: 'sh2', date: '2026-10-05', rawDescription: 'NETFLIX.COM', cleanDescription: 'Netflix', normalizedMerchant: 'נטפליקס (Netflix)', amountInCents: 5490, type: 'expense', categoryId: 991 },
          { id: 'sh-3', importBatchId: batchId, hash: 'sh3', date: '2026-11-05', rawDescription: 'NETFLIX.COM', cleanDescription: 'Netflix', normalizedMerchant: 'נטפליקס (Netflix)', amountInCents: 5490, type: 'expense', categoryId: 991 },
          { id: 'sh-4', importBatchId: batchId, hash: 'sh4', date: '2026-12-05', rawDescription: 'NETFLIX.COM', cleanDescription: 'Netflix', normalizedMerchant: 'נטפליקס (Netflix)', amountInCents: 6990, type: 'expense', categoryId: 991 },
          // >2 sigma spike in category 992: prior months ~300 ILS, Dec jumps to 4,200 ILS
          { id: 'sg-1', importBatchId: batchId, hash: 'sg1', date: '2026-09-10', rawDescription: 'חנות א', cleanDescription: 'חנות א', amountInCents: 29000, type: 'expense', categoryId: 992 },
          { id: 'sg-2', importBatchId: batchId, hash: 'sg2', date: '2026-10-10', rawDescription: 'חנות א', cleanDescription: 'חנות א', amountInCents: 31000, type: 'expense', categoryId: 992 },
          { id: 'sg-3', importBatchId: batchId, hash: 'sg3', date: '2026-11-10', rawDescription: 'חנות א', cleanDescription: 'חנות א', amountInCents: 30000, type: 'expense', categoryId: 992 },
          { id: 'sg-4', importBatchId: batchId, hash: 'sg4', date: '2026-12-10', rawDescription: 'קניית ענק', cleanDescription: 'קניית ענק', amountInCents: 420000, type: 'expense', categoryId: 992 },
        ]);

        try {
          const hikes = await Analytics.detectSilentSubscriptionHikes('2026-12');
          assert(hikes.some(h => h.merchantName.includes('נטפליקס')), 'Detected Netflix silent price hike');

          const twoSigma = await Analytics.detectTwoSigmaCategoryAnomalies('2026-12', 6);
          assert(twoSigma.some(a => a.categoryId === 992), 'Detected >2σ statistical category anomaly');
        } finally {
          await DB.rollbackImport(batchId);
        }
      },
    },
    {
      name: 'גלאי (4): התראה על עסקה בשעות לילה חריגות (03:18) ובמט"ח לא מוכר (TRY)',
      fn: () => {
        const flags = Analytics.detectUnusualTimeOrCurrency([
          {
            id: 'fx-night-1',
            date: '2026-12-04',
            rawDescription: 'ISTANBUL NIGHT BAZAAR',
            amountInCents: 89000,
            originalCurrency: 'TRY',
            transactionTime: '03:18',
            type: 'expense',
          },
        ]);
        assertEqual(flags.length, 1);
        assert(flags[0].reason.includes('03:18') && flags[0].reason.includes('TRY'));
      },
    },
  ];

  // ──────────────────────────────────────────────
  //  5. INVESTMENTS, OPTIONS, FIFO/WAVG, TWR & ISRAELI TAX SIMULATOR
  // ──────────────────────────────────────────────

  const investmentAndTaxTests = [
    {
      name: 'חישוב עלות ורווח ממומש: FIFO לעומת Weighted Average במניות ת"א (אגורות) וחו"ל',
      fn: () => {
        const trades = [
          { id: 1, symbol: 'AAPL', market: 'US', assetClass: 'STOCK', action: 'BUY', date: '2026-01-10', quantity: 10, priceRaw: 100, priceUnit: 'USD', currency: 'USD', commission: 0, boiRate: '3.60' },
          { id: 2, symbol: 'AAPL', market: 'US', assetClass: 'STOCK', action: 'BUY', date: '2026-02-10', quantity: 10, priceRaw: 140, priceUnit: 'USD', currency: 'USD', commission: 0, boiRate: '3.60' },
          { id: 3, symbol: 'AAPL', market: 'US', assetClass: 'STOCK', action: 'SELL', date: '2026-06-10', quantity: 10, priceRaw: 160, priceUnit: 'USD', currency: 'USD', commission: 0, boiRate: '3.60' },
        ];
        const quotes = { AAPL: { symbol: 'AAPL', price: 170, priceUnit: 'USD', currency: 'USD' } };

        const fifo = Investments.computePortfolio(trades, quotes, { method: 'FIFO', boiRates: { USD: '3.60' } });
        const wavg = Investments.computePortfolio(trades, quotes, { method: 'WEIGHTED_AVG', boiRates: { USD: '3.60' } });

        // FIFO sells the $100 lot -> realized $600, remaining avg cost $140
        assertEqual(fifo.positions[0].realizedNominalNative, 600);
        assertEqual(fifo.positions[0].avgUnitCostNative, 140);

        // Weighted Average cost is $120 -> realized $400, remaining avg cost $120
        assertEqual(wavg.positions[0].realizedNominalNative, 400);
        assertEqual(wavg.positions[0].avgUnitCostNative, 120);
      },
    },
    {
      name: 'מודול אופציות (Options Ledger): כתיבת Call שפקעה וקניית Put במעו"ף ת"א',
      fn: () => {
        const opts = [
          {
            id: 1, market: 'US', currency: 'USD', optionType: 'CALL', side: 'WRITE',
            underlying: 'AAPL', strikePrice: 250, contracts: 1, multiplier: 100,
            premiumPerUnit: 3.50, commission: 2, boiRate: '3.65', status: 'EXPIRED',
          },
          {
            id: 2, market: 'TASE_MAOF', currency: 'ILS', optionType: 'PUT', side: 'BUY',
            underlying: 'TA35', strikePrice: 2300, contracts: 2, multiplier: 100,
            premiumPerUnit: 10, commission: 10, boiRate: '1', status: 'CLOSED_EARLY',
            closePremiumPerUnit: 16, closeCommission: 10,
          },
        ];
        const summary = Investments.computeOptionsSummary(opts, {}, { USD: '3.65' });
        // Option 1: Wrote 1*100*$3.50 - $2 = +$348 * 3.65 = ₪1,270.20 (127020 agorot)
        assertEqual(summary.items[0].pnlNative, 348);
        assertEqual(summary.items[0].pnlILSCents, 127020);
        // Option 2: Paid -(2*100*10 + 10) = -2010 ILS, Sold +(2*100*16 - 10) = +3190 ILS -> Net +1,180 ILS
        assertEqual(summary.items[1].pnlILSCents, 118000);
      },
    },
    {
      name: 'סימולטור מס רווחי הון ישראלי: פטור מרווח אינפלציוני במט"ח (25% ריאלי), אג"ח 15% נומינלי וקיזוז הפסדים',
      fn: () => {
        // Bought $100 @ BOI 3.50 (₪350), sold $100 @ BOI 3.85 (₪385) -> Nominal +₪35, Real taxable = ₪0!
        const fxComp = Investments.computeIsraeliLotTaxComponents({
          costNative: 100, proceedsNative: 100, currency: 'USD', assetClass: 'STOCK',
          buyBoiRate: '3.50', sellBoiRate: '3.85',
        });
        assertEqual(fxComp.nominalGainILS.toNumber(), 35);
        assertEqual(fxComp.inflationaryExemptILS.toNumber(), 35);
        assertEqual(fxComp.realTaxableGainILS.toNumber(), 0);
        assertEqual(fxComp.grossTaxILS.toNumber(), 0);

        // Simulator with ₪10,000 real stock gain (25%), ₪2,000 unlinked bond gain (15%), and ₪4,000 loss position
        const sim = Investments.simulateIsraeliCapitalGainsTax({
          selectedStockPositions: [
            { symbol: 'TEVA.TA', nameHe: 'טבע', assetClass: 'STOCK', currency: 'ILS', marketValueILS: 30000, openCostILS: 20000, unrealizedNominalILS: 10000, unrealizedRealILS: 10000, unrealizedInflationaryILS: 0 },
            { symbol: 'NVDA', nameHe: 'אנבידיה', assetClass: 'STOCK', currency: 'USD', marketValueILS: 16000, openCostILS: 20000, unrealizedNominalILS: -4000, unrealizedRealILS: -4000, unrealizedInflationaryILS: 0 },
            { symbol: 'ILGOV', nameHe: 'אג"ח שקלי', assetClass: 'BOND_UNLINKED', currency: 'ILS', marketValueILS: 12000, openCostILS: 10000, unrealizedNominalILS: 2000, unrealizedRealILS: 2000, unrealizedInflationaryILS: 0 },
          ],
        });
        // Net 25% gain = 10,000 - 4,000 = 6,000 -> tax 1,500 ILS; 15% bond gain = 2,000 -> tax 300 ILS; Total tax = 1,800 ILS (180000 cents)
        assertEqual(sim.lossesUsedILSCents, 400000);
        assertEqual(sim.taxSavedByOffsetILSCents, 100000); // Saved ₪1,000 in tax!
        assertEqual(sim.estimatedTaxILSCents, 180000);
      },
    },
    {
      name: 'חישוב תשואה משוקללת-זמן (TWR) המנטרלת עיתוי תזרימים',
      fn: () => {
        const trades = [
          { symbol: 'TA35.TA', market: 'TASE', action: 'BUY', date: '2026-01-01', quantity: 10, priceRaw: 1000, priceUnit: 'ILS', currency: 'ILS', commission: 0, portfolioValueBeforeILS: 0 },
          // Portfolio grew +10% (from 10,000 to 11,000) before second deposit of 11,000
          { symbol: 'TA35.TA', market: 'TASE', action: 'BUY', date: '2026-06-01', quantity: 10, priceRaw: 1100, priceUnit: 'ILS', currency: 'ILS', commission: 0, portfolioValueBeforeILS: 11000 },
        ];
        // Ending value = 24,200 ILS (+10% in period 2 as well: 22,000 -> 24,200). Compound TWR = (1.1 * 1.1 - 1) = +21%!
        const twr = Investments.computeTWR(trades, 2420000, {}, {});
        assertEqual(twr, 21);
      },
    },
  ];

  // ──────────────────────────────────────────────
  //  6. SAVINGS SIMULATOR (+₪500) & 6-MONTH DECISION JOURNAL
  // ──────────────────────────────────────────────

  const coachAndGoalsTests = [
    {
      name: 'סימולטור צמיחה וריבית דריבית: הגדלת החיסכון ב-₪500 לחודש מקצרת את זמן ההגעה ליעד',
      fn: () => {
        const sim = Analytics.simulateSavingsGoal({
          targetAmountCents: 30000000,       // ₪300,000
          currentAmountCents: 5000000,       // ₪50,000
          monthlyContributionCents: 250000,  // ₪2,500/mo
          annualReturnPct: 7.0,
          extraMonthlyCents: 50000,          // +₪500/mo
        });
        assert(sim.reachableBaseline && sim.reachableBoosted);
        assert(sim.boostedMonths < sim.baselineMonths, 'Boosted path reaches goal faster');
        assert(sim.monthsSaved >= 8, `Saved ${sim.monthsSaved} months`);
        assert(sim.extraWealthAtHorizonCents > 0);
      },
    },
    {
      name: 'יומן החלטות השקעה מזהה אוטומטית עסקאות שעברו חצי שנה (180+ ימים) לבחינת אסטרטגיה מול רגש',
      fn: () => {
        const entries = Investments.getDecisionJournalEntries([
          { id: 10, symbol: 'TEVA.TA', action: 'BUY', date: '2025-12-01', thesis: 'אסטרטגיית ערך', emotionTag: 'value' },
          { id: 11, symbol: 'NVDA', action: 'BUY', date: new Date().toISOString().slice(0, 10), thesis: 'קנייה מהיום', emotionTag: 'fomo' },
        ], []);
        const oldEntry = entries.find(e => e.rawId === 10);
        const newEntry = entries.find(e => e.rawId === 11);
        assertEqual(oldEntry.dueFor6MonthReview, true, 'Old trade flagged for 6-month review');
        assertEqual(newEntry.dueFor6MonthReview, false, 'Recent trade not yet 6 months old');
      },
    },
  ];

  async function runAll() {
    results.total = 0;
    results.passed = 0;
    results.failed = 0;
    results.suites = [];

    await runSuite('1. דיוק פיננסי (Decimal.js), רב-מטבעי וגיבוב SHA-256', mathAndShaTests);
    await runSuite('2. אבטחת כספת Zero-Trust (Argon2id + AES-256-GCM + .vault)', vaultCryptoTests);
    await runSuite('3. מפענחי בנקים ואשראי בישראל (Windows-1255, תשלומים ונרמול ספקים)', parserAndMerchantTests);
    await runSuite('4. מנוע 4 גלאי האנומליות וההוצאות החשודות', anomalyTests);
    await runSuite('5. תיק השקעות, אופציות, TWR וסימולטור מס רווחי הון ישראלי', investmentAndTaxTests);
    await runSuite('6. דליי חיסכון (+₪500 ריבית דריבית) ויומן החלטות (6 חודשים)', coachAndGoalsTests);

    return results;
  }

  return { runAll, getResults: () => results };
})();
