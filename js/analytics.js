/**
 * @file js/analytics.js — Israeli Expense Analytics, Merchant Spend Table,
 *                         4-Detector Anomaly Engine, Savings Simulator & Monthly Coach
 *
 * Implements PRD Section 3.א & Section 3.ג:
 * 1. Merchant Spend Table ("כמה אני משלם לכל אתר/חברה"): monthly & cumulative annual totals
 *    per normalized brand (unifying APPLE.COM/BILL, AMZN MKTP, HMOs, insurance, chains).
 * 2. 4-Detector Suspicious Expense & Anomaly Engine:
 *    (1) Duplicate charge (same amount & merchant within short day window)
 *    (2) Silent subscription hike ("זינוק שקט במנוי קבוע" — telecom/insurance/streaming price creep)
 *    (3) Statistical outlier > 2 standard deviations (mu + 2*sigma) above category monthly mean
 *        (plus IQR single-tx outlier detector)
 *    (4) Unusual hours (00:30–05:00) or unfamiliar foreign currency transactions
 * 3. Dedicated Savings Buckets & Compound Interest Simulator (including +500 ILS/month acceleration)
 * 4. Monthly Self-Improvement Coach (Top 3 fastest-growing categories, Savings Rate)
 */

/* global Money, DB, Rules, Decimal */

window.Analytics = (() => {
  'use strict';

  const DISCRETIONARY_KEYWORDS = ['קניות', 'shopping', 'מסעדות', 'dining', 'מנויים', 'subscriptions', 'חופשות', 'travel', 'פנאי'];
  const ESSENTIAL_KEYWORDS = ['דיור', 'housing', 'ארנונה', 'חשמל', 'utilities', 'בריאות', 'health', 'חינוך', 'education'];
  const SUBSCRIPTION_SECTOR_KEYWORDS = ['תקשורת', 'telecom', 'מנויים', 'subscriptions', 'ביטוח', 'insurance', 'בריאות', 'health'];
  const FAMILIAR_CURRENCIES = new Set(['ILS', 'NIS', 'USD', 'EUR']);

  // ─── Date Helpers ───────────────────────────────────────────────────────────

  function monthStart(monthKey) {
    return `${monthKey}-01`;
  }

  function monthEnd(monthKey) {
    const [yearStr, monStr] = monthKey.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monStr, 10);
    const lastDay = new Date(year, month, 0).getDate();
    return `${monthKey}-${String(lastDay).padStart(2, '0')}`;
  }

  function shiftMonthKey(monthKey, delta) {
    let [year, month] = monthKey.split('-').map(Number);
    month += delta;
    while (month > 12) { month -= 12; year += 1; }
    while (month < 1) { month += 12; year -= 1; }
    return `${year}-${String(month).padStart(2, '0')}`;
  }

  function previousMonthKey(monthKey) {
    return shiftMonthKey(monthKey, -1);
  }

  function getLastNMonthKeys(numMonths, anchorMonthKey = null) {
    let year, month;
    if (anchorMonthKey && /^\d{4}-\d{2}$/.test(anchorMonthKey)) {
      [year, month] = anchorMonthKey.split('-').map(Number);
    } else {
      const now = new Date();
      year = now.getFullYear();
      month = now.getMonth() + 1;
    }

    const keys = [];
    for (let i = 0; i < numMonths; i++) {
      keys.push(`${year}-${String(month).padStart(2, '0')}`);
      month -= 1;
      if (month < 1) {
        month = 12;
        year -= 1;
      }
    }
    keys.reverse();
    return keys;
  }

  function dateDiffDays(dateA, dateB) {
    const pA = String(dateA).split('-').map(Number);
    const pB = String(dateB).split('-').map(Number);
    const d1 = Date.UTC(pA[0], pA[1] - 1, pA[2]);
    const d2 = Date.UTC(pB[0], pB[1] - 1, pB[2]);
    return Math.abs(Math.round((d2 - d1) / 86400000));
  }

  // ─── Statistical Helpers ────────────────────────────────────────────────────

  function computeMedian(sortedArr) {
    const n = sortedArr.length;
    if (n === 0) return 0;
    const mid = Math.floor(n / 2);
    if (n % 2 === 1) return sortedArr[mid];
    return Math.round((sortedArr[mid - 1] + sortedArr[mid]) / 2);
  }

  function computeIQR(sortedArr) {
    const n = sortedArr.length;
    if (n < 4) return 0;
    const mid = Math.floor(n / 2);
    const lowerHalf = sortedArr.slice(0, mid);
    const upperHalf = n % 2 === 1 ? sortedArr.slice(mid + 1) : sortedArr.slice(mid);
    return computeMedian(upperHalf) - computeMedian(lowerHalf);
  }

  /**
   * Compute arithmetic mean and population standard deviation using Decimal.js.
   * @param {number[]} values
   * @returns {{ mean: number, stdDev: number }}
   */
  function computeMeanAndStdDev(values) {
    if (!values || values.length === 0) return { mean: 0, stdDev: 0 };
    const n = values.length;
    const sum = Decimal.sum(...values);
    const meanDec = sum.div(n);

    if (n < 2) {
      return { mean: meanDec.toNumber(), stdDev: 0 };
    }

    let varianceSum = new Decimal(0);
    for (const v of values) {
      const diff = new Decimal(v).minus(meanDec);
      varianceSum = varianceSum.plus(diff.mul(diff));
    }
    // Sample standard deviation (Bessel's correction n - 1 when n >= 2)
    const variance = varianceSum.div(n - 1);
    const stdDec = variance.sqrt();
    return {
      mean: Math.round(meanDec.toNumber()),
      stdDev: Math.round(stdDec.toNumber()),
    };
  }

  // ─── Core Aggregation ──────────────────────────────────────────────────────

  async function buildCategoryMap() {
    const cats = await DB.getCategories();
    const map = new Map();
    for (const cat of cats) {
      map.set(cat.id, { name: cat.name, color: cat.color, icon: cat.icon, type: cat.type });
    }
    return map;
  }

  async function getMonthTransactions(monthKey, useBillingDate = false) {
    const txs = await DB.getTransactions({
      startDate: monthStart(monthKey),
      endDate: monthEnd(monthKey),
      useBillingDate,
    });
    return txs.filter((tx) => !tx.isExcludedFromTotals);
  }

  function getCanonicalMerchant(tx) {
    if (tx.normalizedMerchant) return tx.normalizedMerchant;
    if (window.Rules && typeof Rules.normalizeMerchant === 'function') {
      return Rules.normalizeMerchant(tx.rawDescription || tx.cleanDescription || '');
    }
    return (tx.cleanDescription || tx.rawDescription || 'לא ידוע').trim();
  }

  async function getMonthlySummary(monthKey) {
    const useBilling = (await DB.getSetting('dateMode')) === 'billing';
    const txs = await getMonthTransactions(monthKey, useBilling);
    const categoryMap = await buildCategoryMap();

    let totalIncomeCents = 0;
    let totalExpenseCents = 0;
    const catAccum = {};
    const merchantAccum = {};

    for (const tx of txs) {
      const amount = Math.abs(tx.amountInCents | 0);
      if (tx.type === 'income') {
        totalIncomeCents = Money.addCents(totalIncomeCents, amount);
      } else if (tx.type === 'expense') {
        totalExpenseCents = Money.addCents(totalExpenseCents, amount);
        const catId = tx.categoryId;
        if (catId != null) {
          if (!catAccum[catId]) catAccum[catId] = { totalCents: 0, count: 0 };
          catAccum[catId].totalCents = Money.addCents(catAccum[catId].totalCents, amount);
          catAccum[catId].count += 1;
        }
        const merchant = getCanonicalMerchant(tx);
        if (!merchantAccum[merchant]) merchantAccum[merchant] = { totalCents: 0, count: 0 };
        merchantAccum[merchant].totalCents = Money.addCents(merchantAccum[merchant].totalCents, amount);
        merchantAccum[merchant].count += 1;
      }
    }

    const byCategory = {};
    for (const [catIdStr, accum] of Object.entries(catAccum)) {
      const catId = Number(catIdStr);
      const catInfo = categoryMap.get(catId) || { name: 'לא מסווג', color: '#94A3B8' };
      byCategory[catId] = {
        name: catInfo.name,
        color: catInfo.color,
        totalCents: accum.totalCents,
        count: accum.count,
        percentage: Money.percentOfCents(accum.totalCents, totalExpenseCents),
      };
    }

    const topMerchants = Object.entries(merchantAccum)
      .map(([name, data]) => ({ name, totalCents: data.totalCents, count: data.count }))
      .sort((a, b) => b.totalCents - a.totalCents)
      .slice(0, 10);

    return {
      monthKey,
      totalIncomeCents,
      totalExpenseCents,
      netCents: Money.subtractCents(totalIncomeCents, totalExpenseCents),
      transactionCount: txs.length,
      byCategory,
      topMerchants,
    };
  }

  async function getMonthlyTrend(numMonths, anchorMonthKey = null) {
    const keys = getLastNMonthKeys(numMonths, anchorMonthKey);
    const results = [];
    for (const mk of keys) {
      const txs = await getMonthTransactions(mk);
      let totalIncomeCents = 0, totalExpenseCents = 0;
      for (const tx of txs) {
        const amount = Math.abs(tx.amountInCents | 0);
        if (tx.type === 'income') totalIncomeCents = Money.addCents(totalIncomeCents, amount);
        else if (tx.type === 'expense') totalExpenseCents = Money.addCents(totalExpenseCents, amount);
      }
      results.push({
        monthKey: mk,
        totalIncomeCents,
        totalExpenseCents,
        netCents: Money.subtractCents(totalIncomeCents, totalExpenseCents),
      });
    }
    return results;
  }

  async function getBudgetStatus(monthKey) {
    const [budgets, categoryMap, txs] = await Promise.all([
      DB.getBudgets(),
      buildCategoryMap(),
      getMonthTransactions(monthKey),
    ]);
    if (budgets.length === 0) return [];

    const spendByCategory = {};
    for (const tx of txs) {
      if (tx.type !== 'expense' || tx.categoryId == null) continue;
      spendByCategory[tx.categoryId] = Money.addCents(
        spendByCategory[tx.categoryId] || 0,
        Math.abs(tx.amountInCents | 0)
      );
    }

    return budgets.map((budget) => {
      const catInfo = categoryMap.get(budget.categoryId) || { name: 'לא ידוע', color: '#94A3B8' };
      const limitCents = budget.monthlyLimitCents | 0;
      const spentCents = spendByCategory[budget.categoryId] || 0;
      const remainingCents = Money.subtractCents(limitCents, spentCents);
      const percentUsed = limitCents > 0 ? Money.percentOfCents(spentCents, limitCents) : 0;
      const status = percentUsed > 100 ? 'over' : percentUsed >= 80 ? 'warning' : 'ok';
      return {
        categoryId: budget.categoryId,
        categoryName: catInfo.name,
        color: catInfo.color,
        limitCents,
        spentCents,
        remainingCents,
        percentUsed,
        status,
      };
    });
  }

  // ─── Merchant Spend Table ("כמה אני משלם לכל אתר/חברה" — PRD 3.א) ─────────

  /**
   * Build cumulative annual & monthly spend table grouped by normalized merchant brand.
   *
   * @param {string} referenceMonthKey — 'YYYY-MM'
   * @returns {Promise<Array<{
   *   merchantName: string,
   *   categoryId: number|null,
   *   categoryName: string,
   *   categoryIcon: string,
   *   currentMonthCents: number,
   *   cumulative12mCents: number,
   *   annualizedCents: number,
   *   monthlyAvgCents: number,
   *   chargeCount: number,
   *   activeMonthsCount: number,
   *   isRecurring: boolean
   * }>>}
   */
  async function getMerchantSpendTable(referenceMonthKey) {
    const keys12 = getLastNMonthKeys(12, referenceMonthKey);
    const start12 = monthStart(keys12[0]);
    const end12 = monthEnd(keys12[keys12.length - 1]);

    const [allTxs, categoryMap] = await Promise.all([
      DB.getTransactions({ startDate: start12, endDate: end12 }),
      buildCategoryMap(),
    ]);

    const expenses = allTxs.filter(t => !t.isExcludedFromTotals && t.type === 'expense');
    const allDistinctMonths = new Set(expenses.map(t => Money.getMonthKey(t.date)));
    const observedSpanMonths = Math.max(1, allDistinctMonths.size);

    const byMerchant = {};

    for (const tx of expenses) {
      const brand = getCanonicalMerchant(tx);
      const amt = Math.abs(tx.amountInCents | 0);
      const mk = Money.getMonthKey(tx.date);

      if (!byMerchant[brand]) {
        byMerchant[brand] = {
          merchantName: brand,
          categoryId: tx.categoryId || null,
          currentMonthCents: 0,
          cumulative12mCents: 0,
          chargeCount: 0,
          monthsSet: new Set(),
        };
      }
      const rec = byMerchant[brand];
      if (!rec.categoryId && tx.categoryId) rec.categoryId = tx.categoryId;
      rec.cumulative12mCents = Money.addCents(rec.cumulative12mCents, amt);
      if (mk === referenceMonthKey) {
        rec.currentMonthCents = Money.addCents(rec.currentMonthCents, amt);
      }
      rec.chargeCount += 1;
      rec.monthsSet.add(mk);
    }

    return Object.values(byMerchant)
      .map(rec => {
        const cat = categoryMap.get(rec.categoryId) || { name: 'לא מסווג', icon: '📦' };
        const activeMonthsCount = rec.monthsSet.size;
        const monthlyAvgCents = Math.round(rec.cumulative12mCents / Math.max(1, observedSpanMonths));
        const annualizedCents = observedSpanMonths >= 12
          ? rec.cumulative12mCents
          : monthlyAvgCents * 12;
        const isSubscriptionSector = SUBSCRIPTION_SECTOR_KEYWORDS.some(k => cat.name.toLowerCase().includes(k));
        const isRecurring = activeMonthsCount >= 2 && (isSubscriptionSector || activeMonthsCount >= Math.min(3, observedSpanMonths));

        return {
          merchantName: rec.merchantName,
          categoryId: rec.categoryId,
          categoryName: cat.name,
          categoryIcon: cat.icon || '🏷️',
          currentMonthCents: rec.currentMonthCents,
          cumulative12mCents: rec.cumulative12mCents,
          annualizedCents,
          monthlyAvgCents,
          chargeCount: rec.chargeCount,
          activeMonthsCount,
          isRecurring,
        };
      })
      .sort((a, b) => b.cumulative12mCents - a.cumulative12mCents);
  }

  // ─── 4-Detector Suspicious Expense & Anomaly Engine (PRD Section 3.א) ─────

  function areDescriptionsSimilar(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    const tokensA = a.split(/\s+/);
    const tokensB = b.split(/\s+/);
    const shorter = tokensA.length <= tokensB.length ? tokensA : tokensB;
    const longerSet = new Set(tokensA.length > tokensB.length ? tokensA : tokensB);
    if (shorter.length === 0) return false;
    let matches = 0;
    for (const token of shorter) {
      if (longerSet.has(token)) matches++;
    }
    return matches / shorter.length >= 0.8;
  }

  /**
   * Detector (1): חיוב כפול — Same amount & same/similar merchant within 0–4 days.
   * Excludes legitimate installment slices (`installmentCurrent` differs).
   */
  function detectDuplicateCharges(transactions) {
    if (!transactions || transactions.length < 2) return [];

    const expenses = transactions.filter(t => t.type !== 'income' && !t.isExcludedFromTotals);
    const sorted = [...expenses].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.id || '').localeCompare(String(b.id || ''))
    );

    const duplicates = [];
    const flaggedPairs = new Set();

    for (let i = 0; i < sorted.length; i++) {
      const txA = sorted[i];
      const absA = Math.abs(txA.amountInCents | 0);
      if (absA === 0) continue;
      const brandA = getCanonicalMerchant(txA).toLowerCase();
      const descA = (txA.cleanDescription || txA.rawDescription || '').toLowerCase().trim();

      for (let j = i + 1; j < sorted.length; j++) {
        const txB = sorted[j];
        if (txA.id && txB.id && txA.id === txB.id) continue;

        const dayDiff = dateDiffDays(txA.date, txB.date);
        if (dayDiff > 4) break;

        const absB = Math.abs(txB.amountInCents | 0);
        if (absA !== absB) continue;

        // Ignore distinct installment payments
        if (txA.installmentCurrent && txB.installmentCurrent && txA.installmentCurrent !== txB.installmentCurrent) {
          continue;
        }

        const brandB = getCanonicalMerchant(txB).toLowerCase();
        const descB = (txB.cleanDescription || txB.rawDescription || '').toLowerCase().trim();
        if (brandA !== brandB && !areDescriptionsSimilar(descA, descB)) continue;

        const pairKey = `${txA.id || i}-${txB.id || j}`;
        if (flaggedPairs.has(pairKey)) continue;
        flaggedPairs.add(pairKey);

        duplicates.push({
          detector: 'DUPLICATE_CHARGE',
          severity: 'danger',
          transaction: txB,
          possibleDuplicate: txA,
          dayDiff,
          reason: `חיוב כפול חשוד בסך ${Money.formatCents(absA, 'ILS')} אצל "${getCanonicalMerchant(txB)}" בהפרש של ${dayDiff === 0 ? 'אותו יום' : dayDiff + ' ימים'} (${txA.date} ו-${txB.date}).`,
        });
      }
    }

    return duplicates;
  }

  /**
   * Detector (2): זינוק שקט במנוי קבוע (Silent Subscription Price Hike)
   * Detects unannounced price increases in recurring vendors (telecom, insurance, HMO, streaming, etc.).
   */
  async function detectSilentSubscriptionHikes(referenceMonthKey = null) {
    const allTxs = await DB.getTransactions({});
    const categoryMap = await buildCategoryMap();
    const expenses = allTxs.filter(t => !t.isExcludedFromTotals && t.type === 'expense');

    const byMerchant = {};
    for (const tx of expenses) {
      const brand = getCanonicalMerchant(tx);
      if (!byMerchant[brand]) byMerchant[brand] = [];
      byMerchant[brand].push(tx);
    }

    const hikes = [];

    for (const [brand, list] of Object.entries(byMerchant)) {
      if (list.length < 3) continue;
      // Group by month (take single recurring charge or monthly sum for fixed subscriptions)
      list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

      const catInfo = categoryMap.get(list[list.length - 1].categoryId) || { name: '' };
      const isSubSector = SUBSCRIPTION_SECTOR_KEYWORDS.some(kw => catInfo.name.toLowerCase().includes(kw));

      // Check monthly intervals or subscription sector
      const byMonth = {};
      for (const tx of list) {
        const mk = Money.getMonthKey(tx.date);
        if (!byMonth[mk]) byMonth[mk] = [];
        byMonth[mk].push(tx);
      }
      const monthKeys = Object.keys(byMonth).sort();
      if (monthKeys.length < 3) continue;

      const latestMk = referenceMonthKey && byMonth[referenceMonthKey]
        ? referenceMonthKey
        : monthKeys[monthKeys.length - 1];
      const latestIdx = monthKeys.indexOf(latestMk);
      if (latestIdx < 2) continue;

      const priorMonths = monthKeys.slice(Math.max(0, latestIdx - 4), latestIdx);
      // Only consider single-charge-per-month style subscriptions (or fixed bills)
      if (!priorMonths.every(m => byMonth[m].length === 1) || byMonth[latestMk].length !== 1) {
        if (!isSubSector) continue;
      }

      const priorAmounts = priorMonths.map(m =>
        byMonth[m].reduce((s, t) => s + Math.abs(t.amountInCents | 0), 0)
      );
      const sortedPrior = [...priorAmounts].sort((a, b) => a - b);
      const baselineCents = computeMedian(sortedPrior);
      if (baselineCents <= 0) continue;

      // Prior charges must have been relatively consistent (within 8% of baseline)
      const maxPriorDev = Math.max(...priorAmounts.map(a => Math.abs(a - baselineCents)));
      if ((maxPriorDev * 100) / baselineCents > 8) continue;

      const latestTx = byMonth[latestMk][0];
      const latestCents = byMonth[latestMk].reduce((s, t) => s + Math.abs(t.amountInCents | 0), 0);
      const diffCents = latestCents - baselineCents;
      const pctJump = Money.percentOfCents(diffCents, baselineCents);

      if (diffCents >= 300 && pctJump >= 4) {
        hikes.push({
          detector: 'SILENT_SUBSCRIPTION_HIKE',
          severity: 'warning',
          merchantName: brand,
          transaction: latestTx,
          previousCents: baselineCents,
          newCents: latestCents,
          diffCents,
          annualImpactCents: diffCents * 12,
          pctJump,
          reason: `זינוק שקט במנוי קבוע "${brand}": התייקרות של +${pctJump.toFixed(1)}% (מ-${Money.formatCents(baselineCents, 'ILS')} ל-${Money.formatCents(latestCents, 'ILS')} לחודש — נזק שנתי של ${Money.formatCents(diffCents * 12, 'ILS')}).`,
        });
      }
    }

    return hikes.sort((a, b) => b.annualImpactCents - a.annualImpactCents);
  }

  /**
   * Detector (3): חריגה סטטיסטית מעל 2 סטיות תקן (mu + 2*sigma) מהממוצע החודשי של המשתמש בקטגוריה
   * (PRD Section 3.א bullet 2 item 3).
   */
  async function detectTwoSigmaCategoryAnomalies(monthKey, lookbackMonths = 6) {
    const categoryMap = await buildCategoryMap();
    const priorKeys = [];
    let cursor = monthKey;
    for (let i = 0; i < lookbackMonths; i++) {
      cursor = previousMonthKey(cursor);
      priorKeys.push(cursor);
    }

    const currentTxs = await getMonthTransactions(monthKey);
    const currentByCat = {};
    const largestTxByCat = {};

    for (const tx of currentTxs) {
      if (tx.type !== 'expense' || tx.categoryId == null) continue;
      const amt = Math.abs(tx.amountInCents | 0);
      currentByCat[tx.categoryId] = Money.addCents(currentByCat[tx.categoryId] || 0, amt);
      if (!largestTxByCat[tx.categoryId] || amt > Math.abs(largestTxByCat[tx.categoryId].amountInCents | 0)) {
        largestTxByCat[tx.categoryId] = tx;
      }
    }

    // Gather historical monthly totals per category across active prior months
    const historyByCat = {};
    const allHistoricalTxsByCat = {};
    let activePriorMonths = 0;

    for (const pk of priorKeys) {
      const pTxs = await getMonthTransactions(pk);
      const pExpenses = pTxs.filter(t => t.type === 'expense');
      if (pExpenses.length === 0) continue;
      activePriorMonths++;

      const monthCatMap = {};
      for (const tx of pExpenses) {
        if (tx.categoryId == null) continue;
        const amt = Math.abs(tx.amountInCents | 0);
        monthCatMap[tx.categoryId] = Money.addCents(monthCatMap[tx.categoryId] || 0, amt);
        if (!allHistoricalTxsByCat[tx.categoryId]) allHistoricalTxsByCat[tx.categoryId] = [];
        allHistoricalTxsByCat[tx.categoryId].push(amt);
      }

      for (const [cid, tot] of Object.entries(monthCatMap)) {
        if (!historyByCat[cid]) historyByCat[cid] = [];
        historyByCat[cid].push(tot);
      }
    }

    const anomalies = [];

    // 3A. Monthly Category Spend > mu + 2*sigma
    for (const [catIdStr, currentTotal] of Object.entries(currentByCat)) {
      const catId = Number(catIdStr);
      const hist = historyByCat[catId] || [];
      const catInfo = categoryMap.get(catId) || { name: 'קטגוריה' };

      if (hist.length >= 2) {
        const { mean, stdDev } = computeMeanAndStdDev(hist);
        // When prior months were identical (stdDev === 0), use 15% of mean as minimum sigma floor
        const effectiveSigma = stdDev > 0 ? stdDev : Math.round(mean * 0.15);
        const threshold = mean + 2 * effectiveSigma;

        if (mean > 0 && currentTotal > threshold) {
          const zScore = effectiveSigma > 0 ? ((currentTotal - mean) / effectiveSigma).toFixed(1) : '2.5';
          anomalies.push({
            detector: 'TWO_SIGMA_CATEGORY',
            severity: 'warning',
            categoryId: catId,
            categoryName: catInfo.name,
            transaction: largestTxByCat[catId] || null,
            currentCents: currentTotal,
            meanCents: mean,
            stdDevCents: effectiveSigma,
            thresholdCents: threshold,
            zScore: Number(zScore),
            reason: `חריגה סטטיסטית (${zScore}σ): ההוצאה בקטגוריית "${catInfo.name}" החודש (${Money.formatCents(currentTotal, 'ILS')}) חרגה מעל 2 סטיות תקן מהממוצע החודשי שלך (${Money.formatCents(mean, 'ILS')}, סף התראה ${Money.formatCents(threshold, 'ILS')}).`,
          });
          continue;
        }
      }

      // 3B. Single-Transaction > mu + 2*sigma within category (catches giant one-off purchase like KSP phone!)
      const txPool = [
        ...(allHistoricalTxsByCat[catId] || []),
        ...currentTxs.filter(t => t.type === 'expense' && t.categoryId === catId).map(t => Math.abs(t.amountInCents | 0)),
      ];
      if (txPool.length >= 4) {
        const { mean: txMean, stdDev: txSigma } = computeMeanAndStdDev(txPool);
        const thresholdTx = txMean + 2 * txSigma;
        for (const tx of currentTxs) {
          if (tx.type !== 'expense' || tx.categoryId !== catId) continue;
          const amt = Math.abs(tx.amountInCents | 0);
          if (txSigma > 0 && amt > thresholdTx && amt >= 50000) {
            const z = ((amt - txMean) / txSigma).toFixed(1);
            anomalies.push({
              detector: 'TWO_SIGMA_TRANSACTION',
              severity: 'warning',
              categoryId: catId,
              categoryName: catInfo.name,
              transaction: tx,
              currentCents: amt,
              meanCents: txMean,
              stdDevCents: txSigma,
              thresholdCents: thresholdTx,
              zScore: Number(z),
              reason: `עסקה חריגה סטטיסטית (${z}σ מעל ממוצע הקטגוריה "${catInfo.name}"): "${getCanonicalMerchant(tx)}" בסך ${Money.formatCents(amt, 'ILS')} (ממוצע עסקה: ${Money.formatCents(txMean, 'ILS')}).`,
            });
          }
        }
      }
    }

    return anomalies;
  }

  /**
   * Detector (4): עסקאות בשעות חריגות (00:30–05:00) או במט"ח לא מוכר (PRD Section 3.א item 4).
   */
  function detectUnusualTimeOrCurrency(transactions, knownCurrencies = FAMILIAR_CURRENCIES) {
    if (!transactions || transactions.length === 0) return [];
    const flags = [];

    for (const tx of transactions) {
      if (tx.type !== 'expense' || tx.isExcludedFromTotals) continue;
      const reasons = [];

      // Check unusual night hour (00:30 - 05:00)
      if (tx.transactionTime) {
        const [hh, mm] = String(tx.transactionTime).split(':').map(Number);
        const totalMins = hh * 60 + (mm || 0);
        if (totalMins >= 30 && totalMins <= 300) {
          reasons.push(`בוצעה בשעת לילה חריגה (${tx.transactionTime})`);
        }
      }

      // Check unfamiliar foreign currency
      const origCurr = (tx.originalCurrency || tx.currency || 'ILS').toUpperCase();
      if (origCurr !== 'ILS' && origCurr !== 'NIS' && !knownCurrencies.has(origCurr)) {
        reasons.push(`בוצעה במט"ח זר לא מוכר (${origCurr})`);
      }

      if (reasons.length > 0) {
        flags.push({
          detector: 'UNUSUAL_TIME_OR_FX',
          severity: 'danger',
          transaction: tx,
          reason: `התראת אבטחה ב-"${getCanonicalMerchant(tx)}" (${Money.formatCents(Math.abs(tx.amountInCents | 0), 'ILS')} בתאריך ${tx.date}): ${reasons.join(' + ')}.`,
        });
      }
    }

    return flags;
  }

  /**
   * Backwards-compatible IQR outlier detector (preserved for existing test suite).
   */
  async function detectOutliers(transactions, lookbackMonths = 3) {
    if (!transactions || transactions.length === 0) return [];
    const anchorMonth = Money.getMonthKey(transactions[0].date) || null;
    const monthKeys = getLastNMonthKeys(lookbackMonths, anchorMonth);
    const startDate = monthStart(monthKeys[0]);
    const endDate = monthEnd(monthKeys[monthKeys.length - 1]);

    const baselineTxs = await DB.getTransactions({ startDate, endDate });
    const filtered = baselineTxs.filter((tx) => !tx.isExcludedFromTotals && tx.type === 'expense');

    const categoryAmounts = {};
    for (const tx of filtered) {
      if (tx.categoryId == null) continue;
      if (!categoryAmounts[tx.categoryId]) categoryAmounts[tx.categoryId] = [];
      categoryAmounts[tx.categoryId].push(Math.abs(tx.amountInCents | 0));
    }
    for (const catId of Object.keys(categoryAmounts)) {
      categoryAmounts[catId].sort((a, b) => a - b);
    }

    const outliers = [];
    for (const tx of transactions) {
      if (tx.type !== 'expense' || tx.categoryId == null) continue;
      const amounts = categoryAmounts[tx.categoryId];
      if (!amounts || amounts.length < 4) continue;
      const median = computeMedian(amounts);
      const iqr = computeIQR(amounts);
      if (iqr === 0) continue;

      const threshold = median + Math.round(1.5 * iqr);
      const absAmount = Math.abs(tx.amountInCents | 0);
      if (absAmount > threshold) {
        const desc = getCanonicalMerchant(tx);
        outliers.push({
          transaction: tx,
          categoryMedianCents: median,
          thresholdCents: threshold,
          reason: `"${desc}" (${Money.formatCents(absAmount, 'ILS')}) חורגת מסף הקטגוריה ${Money.formatCents(threshold, 'ILS')} (חציון ${Money.formatCents(median, 'ILS')} + 1.5×IQR)`,
        });
      }
    }
    return outliers;
  }

  /**
   * Run all 4 PRD Anomaly Detectors on a given month and return unified alerts.
   */
  async function scanAllAnomalies(monthKey) {
    const monthTxs = await getMonthTransactions(monthKey);
    const [hikes, twoSigma] = await Promise.all([
      detectSilentSubscriptionHikes(monthKey),
      detectTwoSigmaCategoryAnomalies(monthKey, 6),
    ]);
    const duplicates = detectDuplicateCharges(monthTxs);
    const timeOrFx = detectUnusualTimeOrCurrency(monthTxs);

    return {
      duplicates,
      hikes,
      twoSigma,
      timeOrFx,
      all: [...duplicates, ...timeOrFx, ...hikes, ...twoSigma],
    };
  }

  /**
   * Detect recurring monthly subscriptions across lookback window.
   */
  async function detectRecurringCharges(lookbackMonths = 6) {
    const allTxs = await DB.getTransactions({});
    const expenses = allTxs.filter((tx) => !tx.isExcludedFromTotals && tx.type === 'expense');
    if (expenses.length === 0) return [];

    // Anchor to latest transaction month in DB so historical datasets work regardless of clock date
    const latestDate = expenses.reduce((max, t) => (t.date > max ? t.date : max), expenses[0].date);
    const anchorMk = Money.getMonthKey(latestDate);
    const monthKeys = getLastNMonthKeys(Math.max(lookbackMonths, 6), anchorMk);
    const startDate = monthStart(monthKeys[0]);
    const endDate = monthEnd(monthKeys[monthKeys.length - 1]);

    const windowExpenses = expenses.filter(t => t.date >= startDate && t.date <= endDate);

    const byMerchant = {};
    for (const tx of windowExpenses) {
      const name = getCanonicalMerchant(tx);
      if (!name) continue;
      if (!byMerchant[name]) byMerchant[name] = [];
      byMerchant[name].push(tx);
    }

    const recurring = [];
    for (const [merchant, merchantTxs] of Object.entries(byMerchant)) {
      if (merchantTxs.length < 3) continue;
      merchantTxs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

      const intervals = [];
      for (let i = 1; i < merchantTxs.length; i++) {
        const diffDays = dateDiffDays(merchantTxs[i - 1].date, merchantTxs[i].date);
        if (diffDays > 0) intervals.push(diffDays);
      }
      if (intervals.length === 0) continue;

      const medianInterval = computeMedian([...intervals].sort((a, b) => a - b));
      if (medianInterval < 25 || medianInterval > 35) continue;

      const amounts = merchantTxs.map((tx) => Math.abs(tx.amountInCents | 0));
      const medianAmount = computeMedian([...amounts].sort((a, b) => a - b));
      if (medianAmount === 0) continue;

      // Allow up to 25% deviation so even hiked subscriptions show up in subscriptions list
      const maxDeviation = Math.max(...amounts.map((a) => Math.abs(a - medianAmount)));
      if ((maxDeviation * 100) / medianAmount > 25) continue;

      const latestAmount = amounts[amounts.length - 1];
      recurring.push({
        merchantName: merchant,
        amountCents: latestAmount,
        medianAmountCents: medianAmount,
        frequencyDays: medianInterval,
        occurrences: merchantTxs.length,
        estimatedAnnualCents: latestAmount * 12,
      });
    }

    recurring.sort((a, b) => b.estimatedAnnualCents - a.estimatedAnnualCents);
    return recurring;
  }

  // ─── Savings Buckets & Compound Interest Simulator (+500 ILS) (PRD 3.ג) ───

  /**
   * Simulate compound growth for a savings bucket, comparing baseline monthly savings
   * vs increasing monthly savings by `extraMonthlyCents` (default 50,000 agorot = ₪500).
   *
   * @param {object} params
   * @param {number} params.targetAmountCents
   * @param {number} params.currentAmountCents
   * @param {number} params.monthlyContributionCents
   * @param {number} [params.annualReturnPct=6]
   * @param {number} [params.extraMonthlyCents=50000] — default +₪500/month per PRD!
   */
  function simulateSavingsGoal({
    targetAmountCents,
    currentAmountCents = 0,
    monthlyContributionCents = 100000,
    annualReturnPct = 6,
    extraMonthlyCents = 50000,
  }) {
    const target = Decimal.fromCents(Math.max(0, targetAmountCents || 0));
    const initial = Decimal.fromCents(Math.max(0, currentAmountCents || 0));
    const pmtBase = Decimal.fromCents(Math.max(0, monthlyContributionCents || 0));
    const pmtBoost = pmtBase.plus(Decimal.fromCents(Math.max(0, extraMonthlyCents || 0)));
    const rMonthly = new Decimal(annualReturnPct || 0).div(100).div(12);

    const MAX_MONTHS = 600; // 50 years cap

    function runCurve(pmt) {
      let balance = initial;
      let contributed = initial;
      let months = 0;
      const series = [balance.toCents()];

      if (balance.gte(target)) {
        return { months: 0, finalCents: balance.toCents(), interestCents: 0, series, reachable: true };
      }
      if (pmt.lte(0) && (balance.lte(0) || rMonthly.lte(0))) {
        return { months: Infinity, finalCents: balance.toCents(), interestCents: 0, series, reachable: false };
      }

      while (balance.lt(target) && months < MAX_MONTHS) {
        balance = balance.mul(new Decimal(1).plus(rMonthly)).plus(pmt);
        contributed = contributed.plus(pmt);
        months++;
        series.push(balance.toCents());
      }

      const interest = Decimal.max(0, balance.minus(contributed));
      return {
        months,
        finalCents: balance.toCents(),
        contributedCents: contributed.toCents(),
        interestCents: interest.toCents(),
        series,
        reachable: balance.gte(target),
      };
    }

    const base = runCurve(pmtBase);
    const boosted = runCurve(pmtBoost);

    // Pad shorter series to same length for dual-line charting up to baseline completion
    const horizon = Math.min(MAX_MONTHS, Math.max(base.reachable ? base.months : 120, boosted.months, 12));
    const chartBase = [];
    const chartBoost = [];
    let b1 = initial, b2 = initial;
    chartBase.push(b1.toCents());
    chartBoost.push(b2.toCents());
    for (let m = 1; m <= horizon; m++) {
      b1 = b1.mul(new Decimal(1).plus(rMonthly)).plus(pmtBase);
      b2 = b2.mul(new Decimal(1).plus(rMonthly)).plus(pmtBoost);
      chartBase.push(b1.toCents());
      chartBoost.push(b2.toCents());
    }

    const monthsSaved = (base.reachable && boosted.reachable)
      ? Math.max(0, base.months - boosted.months)
      : 0;

    return {
      baselineMonths: base.months,
      boostedMonths: boosted.months,
      monthsSaved,
      baselineInterestCents: base.interestCents,
      boostedInterestCents: boosted.interestCents,
      extraWealthAtHorizonCents: chartBoost[chartBoost.length - 1] - chartBase[chartBase.length - 1],
      reachableBaseline: base.reachable,
      reachableBoosted: boosted.reachable,
      chartHorizonMonths: horizon,
      chartBaseCents: chartBase,
      chartBoostCents: chartBoost,
    };
  }

  // ─── Monthly Self-Improvement Coach ("מאמן שיפור עצמי חודשי" — PRD 3.ג) ──

  async function getMonthOverMonthComparison(monthKey) {
    const prevKey = previousMonthKey(monthKey);
    const categoryMap = await buildCategoryMap();
    const [currentTxs, prevTxs] = await Promise.all([
      getMonthTransactions(monthKey),
      getMonthTransactions(prevKey),
    ]);

    function aggregate(txs) {
      let total = 0;
      const byCat = {};
      for (const tx of txs) {
        if (tx.type !== 'expense') continue;
        const abs = Math.abs(tx.amountInCents | 0);
        total = Money.addCents(total, abs);
        if (tx.categoryId != null) {
          byCat[tx.categoryId] = Money.addCents(byCat[tx.categoryId] || 0, abs);
        }
      }
      return { total, byCat };
    }

    const current = aggregate(currentTxs);
    const prev = aggregate(prevTxs);
    const totalDiffCents = Money.subtractCents(current.total, prev.total);
    const percentChange = prev.total > 0
      ? Money.percentOfCents(totalDiffCents, prev.total)
      : (current.total > 0 ? 100 : 0);

    const allCatIds = new Set([
      ...Object.keys(current.byCat).map(Number),
      ...Object.keys(prev.byCat).map(Number),
    ]);

    const categoryChanges = [];
    for (const catId of allCatIds) {
      const currentCents = current.byCat[catId] || 0;
      const previousCents = prev.byCat[catId] || 0;
      const diffCents = Money.subtractCents(currentCents, previousCents);
      const catInfo = categoryMap.get(catId) || { name: 'לא ידוע', icon: '📦' };
      categoryChanges.push({
        categoryId: catId,
        name: catInfo.name,
        icon: catInfo.icon || '📦',
        currentCents,
        previousCents,
        diffCents,
        percentChange: previousCents > 0
          ? Money.percentOfCents(diffCents, previousCents)
          : (currentCents > 0 ? 100 : 0),
      });
    }

    categoryChanges.sort((a, b) => Math.abs(b.diffCents) - Math.abs(a.diffCents));
    return {
      currentMonth: monthKey,
      previousMonth: prevKey,
      totalDiffCents,
      percentChange,
      categoryChanges,
    };
  }

  /**
   * Generate the end-of-month Self-Improvement Coach Snapshot (PRD Section 3.ג bullet 2):
   * - Top 3 fastest-growing categories
   * - Savings Rate out of disposable income
   * - Future installment commitments
   * - Concrete Hebrew coaching recommendation
   */
  async function getMonthlyCoachReport(monthKey) {
    const [summary, mom] = await Promise.all([
      getMonthlySummary(monthKey),
      getMonthOverMonthComparison(monthKey),
    ]);

    const disposableIncomeCents = summary.totalIncomeCents;
    const netSavedCents = Money.subtractCents(disposableIncomeCents, summary.totalExpenseCents);
    const savingsRatePct = disposableIncomeCents > 0
      ? new Decimal(netSavedCents).mul(100).div(disposableIncomeCents).toDecimalPlaces(1).toNumber()
      : 0;

    // Top 3 categories that grew the most in Shekels this month
    const top3GrowingCategories = mom.categoryChanges
      .filter(c => c.diffCents > 0)
      .sort((a, b) => b.diffCents - a.diffCents)
      .slice(0, 3);

    // Remaining future installments across active installment transactions in this month
    const monthTxs = await getMonthTransactions(monthKey);
    let futureInstallmentsCents = 0;
    let activeInstallmentDeals = 0;
    for (const tx of monthTxs) {
      if (tx.installmentCurrent && tx.installmentTotal && tx.installmentTotal > tx.installmentCurrent) {
        const remainingPayments = tx.installmentTotal - tx.installmentCurrent;
        futureInstallmentsCents += Math.abs(tx.amountInCents | 0) * remainingPayments;
        activeInstallmentDeals++;
      }
    }

    let coachHeadline = 'הזן או ייבא תנועות חודשיות כדי לקבל אימון פיננסי מותאם אישית.';
    let coachTone = 'neutral';
    if (disposableIncomeCents > 0 || summary.totalExpenseCents > 0) {
      if (savingsRatePct >= 25) {
        coachHeadline = `מצוין! שיעור החיסכון שלך עומד על ${savingsRatePct}% מההכנסה הפנויה (${Money.formatCents(netSavedCents, 'ILS')}). שקול להפנות את העודף לדליי החיסכון או לתיק ההשקעות.`;
        coachTone = 'positive';
      } else if (savingsRatePct >= 10) {
        coachHeadline = `שיעור החיסכון החודשי הוא ${savingsRatePct}% (${Money.formatCents(netSavedCents, 'ILS')}). צמצום מתון ב-3 הקטגוריות שצמחו החודש יאפשר להגדיל את ההפקדה החודשית ב-₪500+ ולקצר משמעותית את יעדי ההון.`;
        coachTone = 'balanced';
      } else {
        coachHeadline = `שיעור החיסכון החודש נמוך (${savingsRatePct}%). מומלץ לבדוק את 3 הקטגוריות שזינקו החודש ולבחון ביטול מנויים כפולים או מתייקרים.`;
        coachTone = 'alert';
      }
    }

    return {
      monthKey,
      disposableIncomeCents,
      totalExpenseCents: summary.totalExpenseCents,
      netSavedCents,
      savingsRatePct,
      top3GrowingCategories,
      futureInstallmentsCents,
      activeInstallmentDeals,
      coachHeadline,
      coachTone,
    };
  }

  async function suggestCuts(monthKey, numSuggestions = 5) {
    const categoryMap = await buildCategoryMap();
    const currentTxs = await getMonthTransactions(monthKey);
    const currentSpend = {};
    for (const tx of currentTxs) {
      if (tx.type !== 'expense' || tx.categoryId == null) continue;
      currentSpend[tx.categoryId] = Money.addCents(currentSpend[tx.categoryId] || 0, Math.abs(tx.amountInCents | 0));
    }

    const prevTotals = {};
    let prevMk = monthKey;
    let activePrevMonths = 0;
    for (let m = 0; m < 3; m++) {
      prevMk = previousMonthKey(prevMk);
      const prevTxs = await getMonthTransactions(prevMk);
      const exps = prevTxs.filter(t => t.type === 'expense');
      if (exps.length > 0) activePrevMonths++;
      for (const tx of exps) {
        if (tx.categoryId == null) continue;
        prevTotals[tx.categoryId] = Money.addCents(prevTotals[tx.categoryId] || 0, Math.abs(tx.amountInCents | 0));
      }
    }

    const divisor = Math.max(1, activePrevMonths);
    const candidates = [];

    for (const [catIdStr, spent] of Object.entries(currentSpend)) {
      const catId = Number(catIdStr);
      const avg = prevTotals[catId] ? Math.round(prevTotals[catId] / divisor) : 0;
      if (avg === 0) continue;

      const diffCents = Money.subtractCents(spent, avg);
      const pctIncrease = Money.percentOfCents(diffCents, avg);
      if (pctIncrease <= 15) continue;

      const catInfo = categoryMap.get(catId) || { name: 'שונות' };
      const lowerName = catInfo.name.toLowerCase();
      const isDiscretionary = DISCRETIONARY_KEYWORDS.some(k => lowerName.includes(k));
      const isEssential = ESSENTIAL_KEYWORDS.some(k => lowerName.includes(k));
      const weight = isDiscretionary ? 2 : isEssential ? 0.5 : 1;

      candidates.push({
        categoryId: catId,
        categoryName: catInfo.name,
        suggestion: `עלייה של ${pctIncrease.toFixed(1)}% לעומת הממוצע הרב-חודשי (${Money.formatCents(avg, 'ILS')}). חזרה לרמת ההוצאה הרגילה תחסוך כ-${Money.formatCents(diffCents, 'ILS')} בחודש.`,
        potentialSavingsCents: diffCents,
        score: diffCents * weight,
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, numSuggestions).map(({ score, ...rest }) => rest);
  }

  return Object.freeze({
    getMonthlySummary,
    getMonthlyTrend,
    getBudgetStatus,
    getMerchantSpendTable,
    detectOutliers,
    detectRecurringCharges,
    detectDuplicateCharges,
    detectSilentSubscriptionHikes,
    detectTwoSigmaCategoryAnomalies,
    detectUnusualTimeOrCurrency,
    scanAllAnomalies,
    simulateSavingsGoal,
    getMonthlyCoachReport,
    suggestCuts,
    getMonthOverMonthComparison,
    computeMedian,
    computeIQR,
    computeMeanAndStdDev,
  });
})();
