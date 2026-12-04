/**
 * @file js/investments.js — Israeli & Global Equities, Options Ledger (US & MAOF),
 *                           FIFO / Weighted Average Cost Basis, TWR & Israeli Capital Gains Tax Simulator
 *
 * Implements PRD Section 1.3, Section 1.4, Section 3.ב & Section 3.ג:
 * - TASE (בורסת ת"א) securities priced in Agorot or ILS + US/European securities in USD/EUR
 * - Bank of Israel representative exchange rate (`boiRate`) & CPI (`cpiIndex`) per transaction
 * - Exact Decimal.js cost-basis engine supporting both `FIFO` (תקן מס הכנסה בישראל)
 *   and `WEIGHTED_AVG` (ממוצע משוקלל)
 * - Realized vs Unrealized P&L (both in native currency and in real/nominal ILS)
 * - Time-Weighted Return (`TWR`) neutralizing external cash-flow timing
 * - Options Ledger (`Call` / `Put`, `BUY` / `WRITE`, multipliers, US & TASE MAOF,
 *   Open / Expired / Exercised / Closed Early)
 * - Israeli Capital Gains Tax Simulator:
 *     * 25% Real Tax (ריאלי) neutralizing BOI FX / CPI linkage inflation
 *     * 15% Nominal Tax (נומינלי) on unlinked shekel bonds (אג"ח שקלי לא צמוד)
 *     * Notional Loss Offset / Tax-Loss Harvesting (קיזוז הפסדים רעיוני ומגן מס)
 * - Investment Decision Journal with 6-month (180-day) strategy vs emotion review
 */

/* global Decimal, Money, DB */

window.Investments = (() => {
  'use strict';

  /**
   * Convert a raw trade unit price into major currency units (ILS, USD, EUR) as Decimal.
   * Specifically handles TASE stocks quoted in Agorot (100 Agorot = 1 ILS).
   */
  function normalizeUnitPrice(priceRaw, priceUnit, currency) {
    const p = new Decimal(priceRaw || 0);
    if (String(priceUnit || '').toUpperCase() === 'AGOROT' || String(currency || '').toUpperCase() === 'ILA') {
      return p.div(100);
    }
    return p;
  }

  function resolveCurrentBoiRate(currency, quoteMap = {}, settingsRates = {}) {
    const c = String(currency || 'ILS').toUpperCase();
    if (c === 'ILS' || c === 'NIS' || c === 'ILA') return new Decimal(1);
    if (c === 'USD') {
      const q = quoteMap['USDILS=X'] || quoteMap['USD/ILS'] || quoteMap['USD'];
      if (q && q.price > 0) return new Decimal(q.price);
      if (settingsRates.USD) return new Decimal(settingsRates.USD);
      return new Decimal(Money.DEFAULT_BOI_RATES.USD);
    }
    if (c === 'EUR') {
      const q = quoteMap['EURILS=X'] || quoteMap['EUR/ILS'] || quoteMap['EUR'];
      if (q && q.price > 0) return new Decimal(q.price);
      if (settingsRates.EUR) return new Decimal(settingsRates.EUR);
      return new Decimal(Money.DEFAULT_BOI_RATES.EUR);
    }
    return new Decimal(Money.DEFAULT_BOI_RATES[c] || 1);
  }

  /**
   * Compute statutory Israeli real vs inflationary gain for a closed/simulated lot.
   *
   * Rules per Israeli Income Tax Ordinance (פקודת מס הכנסה — חלק ה'):
   * 1. Unlinked Shekel Bond (`BOND_UNLINKED`): 15% tax on Nominal ILS Gain.
   * 2. Foreign Currency Asset (`USD` / `EUR`):
   *    - Original Cost in ILS = Cost_FX * BOI_Rate_Buy
   *    - Proceeds in ILS = Proceeds_FX * BOI_Rate_Sell
   *    - Nominal ILS Gain = Proceeds_ILS - Cost_ILS
   *    - Adjusted Cost in ILS (linked to FX rate): Cost_ILS * (BOI_Rate_Sell / BOI_Rate_Buy) = Cost_FX * BOI_Rate_Sell
   *    - Real Gain in ILS:
   *        * If Nominal ILS Gain > 0: if BOI_Rate rose, inflationary gain (exempt) = Cost_ILS * (BOI_Sell/BOI_Buy - 1);
   *          Real Taxable Gain = max(0, min(Nominal_ILS_Gain, Proceeds_ILS - Adjusted_Cost_ILS)).
   *        * If Real/Nominal is negative: Capital Loss = Proceeds_ILS - Cost_ILS (or FX loss in ILS, capped so phantom FX rise doesn't create artificial loss).
   *    - Tax Rate = 25% on positive Real Gain.
   * 3. Israeli ILS Stock / Linked Bond (`STOCK` / `BOND_LINKED` in ILS):
   *    - Linked to Israeli CPI (`cpiIndex`): IndexRatio = max(1, CPI_Sell / CPI_Buy).
   *    - Adjusted Cost in ILS = Cost_ILS * IndexRatio.
   *    - Real Taxable Gain = Nominal_ILS_Gain > 0 ? max(0, Proceeds_ILS - Adjusted_Cost_ILS) : Nominal_ILS_Gain.
   *    - Tax Rate = 25%.
   */
  function computeIsraeliLotTaxComponents({
    costNative,
    proceedsNative,
    currency,
    assetClass = 'STOCK',
    buyBoiRate = 1,
    sellBoiRate = 1,
    buyCpi = 100,
    sellCpi = 100,
  }) {
    const curr = String(currency || 'ILS').toUpperCase();
    const bRate = curr === 'ILS' ? new Decimal(1) : new Decimal(buyBoiRate || 1);
    const sRate = curr === 'ILS' ? new Decimal(1) : new Decimal(sellBoiRate || 1);

    const costILS = new Decimal(costNative).mul(bRate);
    const proceedsILS = new Decimal(proceedsNative).mul(sRate);
    const nominalGainILS = proceedsILS.minus(costILS);

    // Case 1: 15% Nominal Unlinked Shekel Bond
    if (assetClass === 'BOND_UNLINKED' && curr === 'ILS') {
      const taxRate = new Decimal('0.15');
      const taxableGainILS = nominalGainILS;
      const grossTaxILS = taxableGainILS.gt(0) ? taxableGainILS.mul(taxRate) : new Decimal(0);
      return {
        costILS,
        adjustedCostILS: costILS,
        proceedsILS,
        nominalGainILS,
        inflationaryExemptILS: new Decimal(0),
        realTaxableGainILS: taxableGainILS,
        taxRatePct: 15,
        taxRegime: '15% נומינלי (אג"ח שקלי לא צמוד)',
        grossTaxILS,
      };
    }

    // Case 2: 25% Real Capital Gains (FX-linked for foreign securities, CPI-linked for ILS securities)
    let indexRatio = new Decimal(1);
    if (curr !== 'ILS' && bRate.gt(0)) {
      indexRatio = sRate.div(bRate);
    } else if (curr === 'ILS') {
      const bCpi = new Decimal(buyCpi || 100);
      const sCpi = new Decimal(sellCpi || bCpi);
      if (bCpi.gt(0) && sCpi.gt(bCpi)) {
        indexRatio = sCpi.div(bCpi);
      }
    }

    // In Israeli tax law, positive indexation shields inflationary gains;
    // for FX securities, real gain in ILS equals (proceeds_FX - cost_FX) * sRate when FX rose
    const adjustedCostILS = indexRatio.gt(1) ? costILS.mul(indexRatio) : costILS;
    let realTaxableGainILS;
    let inflationaryExemptILS = new Decimal(0);

    if (nominalGainILS.gt(0)) {
      const afterLinkage = proceedsILS.minus(adjustedCostILS);
      if (afterLinkage.lte(0)) {
        // Entire nominal profit was merely currency/CPI inflation -> 0 real gain!
        realTaxableGainILS = new Decimal(0);
        inflationaryExemptILS = nominalGainILS;
      } else {
        realTaxableGainILS = Decimal.min(nominalGainILS, afterLinkage);
        inflationaryExemptILS = nominalGainILS.minus(realTaxableGainILS);
      }
    } else {
      // Capital loss: allowable offset loss is the real/nominal loss (cannot inflate a loss via CPI rise)
      const realDiff = proceedsILS.minus(adjustedCostILS);
      realTaxableGainILS = Decimal.max(nominalGainILS, realDiff); // closer to 0 (no artificial inflation loss)
    }

    const taxRate = new Decimal('0.25');
    const grossTaxILS = realTaxableGainILS.gt(0) ? realTaxableGainILS.mul(taxRate) : new Decimal(0);

    return {
      costILS,
      adjustedCostILS,
      proceedsILS,
      nominalGainILS,
      inflationaryExemptILS,
      realTaxableGainILS,
      taxRatePct: 25,
      taxRegime: curr !== 'ILS' ? '25% ריאלי (צמוד שער יציג בנק ישראל)' : '25% ריאלי (צמוד מדד המחירים לצרכן)',
      grossTaxILS,
    };
  }

  // ─── 1. Stock & Bond Portfolio Engine (FIFO & Weighted Average) ────────────

  /**
   * Compute complete portfolio positions, realized P&L, unrealized P&L, dividends,
   * management fees, and Israeli tax basis using either 'FIFO' or 'WEIGHTED_AVG'.
   *
   * @param {Array<object>} trades — sorted or unsorted stockTrades array
   * @param {object} quoteMap — symbol -> { price, priceUnit, currency }
   * @param {object} [options]
   * @param {'FIFO'|'WEIGHTED_AVG'} [options.method='FIFO']
   * @param {object} [options.boiRates] — { USD: '3.65', EUR: '3.95' }
   * @param {string|number} [options.currentCpi='108.4']
   */
  function computePortfolio(trades = [], quoteMap = {}, options = {}) {
    const method = options.method === 'WEIGHTED_AVG' ? 'WEIGHTED_AVG' : 'FIFO';
    const currentCpi = new Decimal(options.currentCpi || '108.4');
    const boiRates = options.boiRates || {};

    const sorted = [...trades].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : (a.id || 0) - (b.id || 0)
    );

    const bySymbol = {};
    const realizedEvents = [];
    let totalDividendsILS = new Decimal(0);
    let totalMgmtFeesILS = new Decimal(0);
    let totalCommissionsILS = new Decimal(0);

    for (const tr of sorted) {
      const action = String(tr.action || 'BUY').toUpperCase();
      const curr = String(tr.currency || (tr.market === 'TASE' ? 'ILS' : 'USD')).toUpperCase();
      const txBoiRate = curr === 'ILS'
        ? new Decimal(1)
        : new Decimal(tr.boiRate || resolveCurrentBoiRate(curr, quoteMap, boiRates));
      const txCpi = new Decimal(tr.cpiIndex || currentCpi);
      const commission = new Decimal(tr.commission || 0);
      totalCommissionsILS = totalCommissionsILS.plus(commission.mul(txBoiRate));

      if (action === 'MGMT_FEE') {
        const feeAmt = normalizeUnitPrice(tr.priceRaw || tr.amount || 0, tr.priceUnit || curr, curr);
        totalMgmtFeesILS = totalMgmtFeesILS.plus(feeAmt.plus(commission).mul(txBoiRate));
        continue;
      }

      const sym = String(tr.symbol || '').trim().toUpperCase();
      if (!sym) continue;

      if (!bySymbol[sym]) {
        bySymbol[sym] = {
          symbol: sym,
          nameHe: tr.nameHe || sym,
          market: tr.market || (sym.endsWith('.TA') ? 'TASE' : 'US'),
          assetClass: tr.assetClass || 'STOCK',
          currency: curr,
          priceUnit: tr.priceUnit || (sym.endsWith('.TA') ? 'AGOROT' : curr),
          lots: [], // FIFO lots: { qty: Decimal, totalCostNative: Decimal, boiRate: Decimal, cpi: Decimal, date }
          avgQty: new Decimal(0),
          avgTotalCostNative: new Decimal(0),
          avgTotalCostILS: new Decimal(0),
          avgWeightedBoiRate: txBoiRate,
          avgWeightedCpi: txCpi,
          realizedNominalNative: new Decimal(0),
          realizedNominalILS: new Decimal(0),
          realizedRealILS: new Decimal(0),
          dividendsNative: new Decimal(0),
          dividendsILS: new Decimal(0),
        };
      }

      const pos = bySymbol[sym];
      if (tr.nameHe) pos.nameHe = tr.nameHe;
      const qty = new Decimal(tr.quantity || 0);
      const unitPriceMajor = normalizeUnitPrice(tr.priceRaw || 0, tr.priceUnit || pos.priceUnit, curr);

      if (action === 'BUY') {
        if (qty.lte(0)) continue;
        const totalCostNative = qty.mul(unitPriceMajor).plus(commission);
        pos.lots.push({
          qty,
          totalCostNative,
          boiRate: txBoiRate,
          cpi: txCpi,
          date: tr.date,
        });

        // Weighted Average state update
        const prevCostILS = pos.avgTotalCostILS;
        const addedCostILS = totalCostNative.mul(txBoiRate);
        const newQty = pos.avgQty.plus(qty);
        pos.avgTotalCostNative = pos.avgTotalCostNative.plus(totalCostNative);
        pos.avgTotalCostILS = prevCostILS.plus(addedCostILS);
        if (pos.avgTotalCostNative.gt(0) && curr !== 'ILS') {
          pos.avgWeightedBoiRate = pos.avgTotalCostILS.div(pos.avgTotalCostNative);
        }
        if (newQty.gt(0)) {
          pos.avgWeightedCpi = pos.avgWeightedCpi.mul(pos.avgQty).plus(txCpi.mul(qty)).div(newQty);
        }
        pos.avgQty = newQty;

      } else if (action === 'BONUS') {
        // Bonus shares / stock split: adds shares at zero additional cost, diluting per-unit cost!
        if (qty.lte(0)) continue;
        pos.lots.push({
          qty,
          totalCostNative: new Decimal(0),
          boiRate: txBoiRate,
          cpi: txCpi,
          date: tr.date,
        });
        pos.avgQty = pos.avgQty.plus(qty);

      } else if (action === 'DIVIDEND') {
        // Gross dividend (if quantity given & priceRaw is per-share, or if quantity=1 & priceRaw is total)
        const grossNative = qty.gt(0) ? qty.mul(unitPriceMajor) : unitPriceMajor;
        const netNative = Decimal.max(0, grossNative.minus(commission));
        const netILS = netNative.mul(txBoiRate);
        pos.dividendsNative = pos.dividendsNative.plus(netNative);
        pos.dividendsILS = pos.dividendsILS.plus(netILS);
        totalDividendsILS = totalDividendsILS.plus(netILS);

      } else if (action === 'SELL') {
        if (qty.lte(0)) continue;
        const netProceedsNative = qty.mul(unitPriceMajor).minus(commission);

        if (method === 'FIFO') {
          let remainingToSell = qty;
          let matchedCostNative = new Decimal(0);
          let matchedNominalGainILS = new Decimal(0);
          let matchedRealGainILS = new Decimal(0);

          while (remainingToSell.gt(0) && pos.lots.length > 0) {
            const lot = pos.lots[0];
            const take = Decimal.min(remainingToSell, lot.qty);
            const fraction = take.div(lot.qty);
            const lotSliceCostNative = lot.totalCostNative.mul(fraction);
            const sliceProceedsNative = netProceedsNative.mul(take.div(qty));

            const taxComp = computeIsraeliLotTaxComponents({
              costNative: lotSliceCostNative,
              proceedsNative: sliceProceedsNative,
              currency: curr,
              assetClass: pos.assetClass,
              buyBoiRate: lot.boiRate,
              sellBoiRate: txBoiRate,
              buyCpi: lot.cpi,
              sellCpi: txCpi,
            });

            matchedCostNative = matchedCostNative.plus(lotSliceCostNative);
            matchedNominalGainILS = matchedNominalGainILS.plus(taxComp.nominalGainILS);
            matchedRealGainILS = matchedRealGainILS.plus(taxComp.realTaxableGainILS);

            lot.qty = lot.qty.minus(take);
            lot.totalCostNative = lot.totalCostNative.minus(lotSliceCostNative);
            remainingToSell = remainingToSell.minus(take);

            if (lot.qty.lte('0.00000001')) {
              pos.lots.shift();
            }
          }

          const gainNative = netProceedsNative.minus(matchedCostNative);
          pos.realizedNominalNative = pos.realizedNominalNative.plus(gainNative);
          pos.realizedNominalILS = pos.realizedNominalILS.plus(matchedNominalGainILS);
          pos.realizedRealILS = pos.realizedRealILS.plus(matchedRealGainILS);

          realizedEvents.push({
            symbol: sym,
            date: tr.date,
            qtySold: qty.toNumber(),
            currency: curr,
            gainNative: gainNative.toNumber(),
            nominalGainILS: matchedNominalGainILS.toNumber(),
            realGainILS: matchedRealGainILS.toNumber(),
            assetClass: pos.assetClass,
          });

          // Also keep avg state synced so switching or hybrid queries stay consistent
          if (pos.avgQty.gt(0)) {
            const sellFrac = Decimal.min(1, qty.div(pos.avgQty));
            pos.avgTotalCostNative = pos.avgTotalCostNative.mul(new Decimal(1).minus(sellFrac));
            pos.avgTotalCostILS = pos.avgTotalCostILS.mul(new Decimal(1).minus(sellFrac));
            pos.avgQty = Decimal.max(0, pos.avgQty.minus(qty));
          }
        } else {
          // WEIGHTED_AVG method
          const sellFrac = pos.avgQty.gt(0) ? Decimal.min(1, qty.div(pos.avgQty)) : new Decimal(0);
          const costBasisNative = pos.avgTotalCostNative.mul(sellFrac);
          const taxComp = computeIsraeliLotTaxComponents({
            costNative: costBasisNative,
            proceedsNative: netProceedsNative,
            currency: curr,
            assetClass: pos.assetClass,
            buyBoiRate: pos.avgWeightedBoiRate,
            sellBoiRate: txBoiRate,
            buyCpi: pos.avgWeightedCpi,
            sellCpi: txCpi,
          });

          const gainNative = netProceedsNative.minus(costBasisNative);
          pos.realizedNominalNative = pos.realizedNominalNative.plus(gainNative);
          pos.realizedNominalILS = pos.realizedNominalILS.plus(taxComp.nominalGainILS);
          pos.realizedRealILS = pos.realizedRealILS.plus(taxComp.realTaxableGainILS);

          pos.avgTotalCostNative = pos.avgTotalCostNative.minus(costBasisNative);
          pos.avgTotalCostILS = pos.avgTotalCostILS.mul(new Decimal(1).minus(sellFrac));
          pos.avgQty = Decimal.max(0, pos.avgQty.minus(qty));

          // Also consume FIFO lots proportionally so open lots mirror remaining quantity
          let rem = qty;
          while (rem.gt(0) && pos.lots.length > 0) {
            const l = pos.lots[0];
            const tk = Decimal.min(rem, l.qty);
            l.totalCostNative = l.totalCostNative.mul(new Decimal(1).minus(tk.div(l.qty)));
            l.qty = l.qty.minus(tk);
            rem = rem.minus(tk);
            if (l.qty.lte('0.00000001')) pos.lots.shift();
          }

          realizedEvents.push({
            symbol: sym,
            date: tr.date,
            qtySold: qty.toNumber(),
            currency: curr,
            gainNative: gainNative.toNumber(),
            nominalGainILS: taxComp.nominalGainILS.toNumber(),
            realGainILS: taxComp.realTaxableGainILS.toNumber(),
            assetClass: pos.assetClass,
          });
        }
      }
    }

    // Build open & closed position summaries with live market quotes
    const positions = [];
    let totalMarketValueILS = new Decimal(0);
    let totalCostBasisILS = new Decimal(0);
    let totalUnrealizedNominalILS = new Decimal(0);
    let totalUnrealizedRealILS = new Decimal(0);
    let totalRealizedNominalILS = new Decimal(0);
    let totalRealizedRealILS = new Decimal(0);

    for (const pos of Object.values(bySymbol)) {
      const openQty = method === 'FIFO'
        ? pos.lots.reduce((s, l) => s.plus(l.qty), new Decimal(0))
        : pos.avgQty;

      const openCostNative = method === 'FIFO'
        ? pos.lots.reduce((s, l) => s.plus(l.totalCostNative), new Decimal(0))
        : pos.avgTotalCostNative;

      const avgUnitCostNative = openQty.gt(0) ? openCostNative.div(openQty) : new Decimal(0);

      // Lookup latest quote
      const q = quoteMap[pos.symbol];
      const currentUnitPriceNative = q
        ? normalizeUnitPrice(q.price, q.priceUnit || pos.priceUnit, pos.currency)
        : avgUnitCostNative;

      const currentBoiRate = resolveCurrentBoiRate(pos.currency, quoteMap, boiRates);
      const marketValueNative = openQty.mul(currentUnitPriceNative);
      const marketValueILS = marketValueNative.mul(currentBoiRate);

      // Compute unrealized nominal & real P&L across open lots
      let openCostILS = new Decimal(0);
      let unrealizedNominalILS = new Decimal(0);
      let unrealizedRealILS = new Decimal(0);
      let unrealizedInflationaryILS = new Decimal(0);

      if (openQty.gt(0)) {
        if (method === 'FIFO') {
          for (const lot of pos.lots) {
            const lotValNative = lot.qty.mul(currentUnitPriceNative);
            const tc = computeIsraeliLotTaxComponents({
              costNative: lot.totalCostNative,
              proceedsNative: lotValNative,
              currency: pos.currency,
              assetClass: pos.assetClass,
              buyBoiRate: lot.boiRate,
              sellBoiRate: currentBoiRate,
              buyCpi: lot.cpi,
              sellCpi: currentCpi,
            });
            openCostILS = openCostILS.plus(tc.costILS);
            unrealizedNominalILS = unrealizedNominalILS.plus(tc.nominalGainILS);
            unrealizedRealILS = unrealizedRealILS.plus(tc.realTaxableGainILS);
            unrealizedInflationaryILS = unrealizedInflationaryILS.plus(tc.inflationaryExemptILS);
          }
        } else {
          const tc = computeIsraeliLotTaxComponents({
            costNative: openCostNative,
            proceedsNative: marketValueNative,
            currency: pos.currency,
            assetClass: pos.assetClass,
            buyBoiRate: pos.avgWeightedBoiRate,
            sellBoiRate: currentBoiRate,
            buyCpi: pos.avgWeightedCpi,
            sellCpi: currentCpi,
          });
          openCostILS = tc.costILS;
          unrealizedNominalILS = tc.nominalGainILS;
          unrealizedRealILS = tc.realTaxableGainILS;
          unrealizedInflationaryILS = tc.inflationaryExemptILS;
        }
      }

      const unrealizedNative = marketValueNative.minus(openCostNative);
      const unrealizedPct = openCostNative.gt(0)
        ? unrealizedNative.mul(100).div(openCostNative).toDecimalPlaces(2).toNumber()
        : 0;

      totalMarketValueILS = totalMarketValueILS.plus(marketValueILS);
      totalCostBasisILS = totalCostBasisILS.plus(openCostILS);
      totalUnrealizedNominalILS = totalUnrealizedNominalILS.plus(unrealizedNominalILS);
      totalUnrealizedRealILS = totalUnrealizedRealILS.plus(unrealizedRealILS);
      totalRealizedNominalILS = totalRealizedNominalILS.plus(pos.realizedNominalILS);
      totalRealizedRealILS = totalRealizedRealILS.plus(pos.realizedRealILS);

      positions.push({
        symbol: pos.symbol,
        nameHe: pos.nameHe,
        market: pos.market,
        assetClass: pos.assetClass,
        currency: pos.currency,
        priceUnit: pos.priceUnit,
        openQty: openQty.toNumber(),
        avgUnitCostNative: avgUnitCostNative.toNumber(),
        avgUnitCostAgorot: pos.priceUnit === 'AGOROT' ? avgUnitCostNative.mul(100).toNumber() : null,
        currentUnitPriceNative: currentUnitPriceNative.toNumber(),
        currentPriceAgorot: pos.priceUnit === 'AGOROT' ? currentUnitPriceNative.mul(100).toNumber() : null,
        currentBoiRate: currentBoiRate.toNumber(),
        openCostNative: openCostNative.toNumber(),
        openCostILS: openCostILS.toNumber(),
        marketValueNative: marketValueNative.toNumber(),
        marketValueILS: marketValueILS.toNumber(),
        unrealizedNative: unrealizedNative.toNumber(),
        unrealizedNominalILS: unrealizedNominalILS.toNumber(),
        unrealizedRealILS: unrealizedRealILS.toNumber(),
        unrealizedInflationaryILS: unrealizedInflationaryILS.toNumber(),
        unrealizedPct,
        realizedNominalNative: pos.realizedNominalNative.toNumber(),
        realizedNominalILS: pos.realizedNominalILS.toNumber(),
        realizedRealILS: pos.realizedRealILS.toNumber(),
        dividendsILS: pos.dividendsILS.toNumber(),
        quoteAsOf: q?.asOf || null,
      });
    }

    positions.sort((a, b) => b.marketValueILS - a.marketValueILS);

    return {
      method,
      positions,
      openPositions: positions.filter(p => p.openQty > 0),
      realizedEvents,
      totals: {
        marketValueILSCents: totalMarketValueILS.toCents(),
        costBasisILSCents: totalCostBasisILS.toCents(),
        unrealizedNominalILSCents: totalUnrealizedNominalILS.toCents(),
        unrealizedRealILSCents: totalUnrealizedRealILS.toCents(),
        realizedNominalILSCents: totalRealizedNominalILS.toCents(),
        realizedRealILSCents: totalRealizedRealILS.toCents(),
        dividendsILSCents: totalDividendsILS.toCents(),
        mgmtFeesILSCents: totalMgmtFeesILS.toCents(),
        commissionsILSCents: totalCommissionsILS.toCents(),
        netRealizedAfterFeesILSCents: totalRealizedNominalILS.plus(totalDividendsILS).minus(totalMgmtFeesILS).toCents(),
      },
    };
  }

  // ─── 2. Options Ledger Engine (US & TASE MAOF — Call / Put, Buy / Write) ───

  function computeOptionsSummary(optionsList = [], quoteMap = {}, boiRates = {}) {
    let openNetExposureILS = new Decimal(0);
    let realizedOptionsILS = new Decimal(0);
    let unrealizedOptionsILS = new Decimal(0);

    const todayIso = new Date().toISOString().slice(0, 10);

    const enriched = optionsList.map((opt) => {
      const curr = String(opt.currency || (opt.market === 'TASE_MAOF' ? 'ILS' : 'USD')).toUpperCase();
      const contracts = new Decimal(opt.contracts || 1);
      const multiplier = new Decimal(opt.multiplier || 100);
      const premOpen = new Decimal(opt.premiumPerUnit || 0);
      const commOpen = new Decimal(opt.commission || 0);
      const openBoi = curr === 'ILS' ? new Decimal(1) : new Decimal(opt.boiRate || resolveCurrentBoiRate(curr, quoteMap, boiRates));
      const currBoi = resolveCurrentBoiRate(curr, quoteMap, boiRates);

      const grossOpenPremium = contracts.mul(multiplier).mul(premOpen);
      const isBuy = String(opt.side || 'BUY').toUpperCase() === 'BUY';
      const status = String(opt.status || 'OPEN').toUpperCase();

      // Cash outflow (negative) for BUY, net cash inflow (positive) for WRITE
      const entryNetCashNative = isBuy
        ? grossOpenPremium.plus(commOpen).neg()
        : grossOpenPremium.minus(commOpen);

      let pnlNative = new Decimal(0);
      let pnlILS = new Decimal(0);
      let isRealized = status !== 'OPEN';

      if (status === 'EXPIRED') {
        // Option expired worthless: buyer loses premium+comm, writer keeps net premium!
        pnlNative = entryNetCashNative;
        pnlILS = pnlNative.mul(currBoi);
      } else if (status === 'CLOSED_EARLY' || status === 'EXERCISED') {
        const closePrem = new Decimal(opt.closePremiumPerUnit || 0);
        const closeComm = new Decimal(opt.closeCommission || 0);
        const closeBoi = curr === 'ILS' ? new Decimal(1) : new Decimal(opt.closeBoiRate || currBoi);
        const grossClose = contracts.mul(multiplier).mul(closePrem);

        // If we bought to open, we sell to close (+grossClose - closeComm).
        // If we wrote to open, we buy to close (-grossClose - closeComm).
        const exitCashNative = isBuy
          ? grossClose.minus(closeComm)
          : grossClose.plus(closeComm).neg();

        pnlNative = entryNetCashNative.plus(exitCashNative);
        pnlILS = entryNetCashNative.mul(openBoi).plus(exitCashNative.mul(closeBoi));
      } else {
        // OPEN option: estimate intrinsic value from underlying market quote if available, else mark at entry
        const uSym = String(opt.underlying || '').toUpperCase();
        const uQuote = quoteMap[uSym] || quoteMap[uSym + '.TA'];
        let markPrem = premOpen;
        if (uQuote && uQuote.price > 0) {
          const spot = normalizeUnitPrice(uQuote.price, uQuote.priceUnit, uQuote.currency);
          const strike = new Decimal(opt.strikePrice || 0);
          const intrinsic = String(opt.optionType || 'CALL').toUpperCase() === 'CALL'
            ? Decimal.max(0, spot.minus(strike))
            : Decimal.max(0, strike.minus(spot));
          if (opt.currentOptionMark != null) {
            markPrem = new Decimal(opt.currentOptionMark);
          } else if (intrinsic.gt(premOpen)) {
            markPrem = intrinsic;
          }
        } else if (opt.currentOptionMark != null) {
          markPrem = new Decimal(opt.currentOptionMark);
        }

        const markGross = contracts.mul(multiplier).mul(markPrem);
        const hypExitNative = isBuy ? markGross : markGross.neg();
        pnlNative = entryNetCashNative.plus(hypExitNative);
        pnlILS = pnlNative.mul(currBoi);
        openNetExposureILS = openNetExposureILS.plus(markGross.mul(currBoi));
      }

      if (isRealized) {
        realizedOptionsILS = realizedOptionsILS.plus(pnlILS);
      } else {
        unrealizedOptionsILS = unrealizedOptionsILS.plus(pnlILS);
      }

      // Days to expiration
      let dte = null;
      if (opt.expirationDate) {
        const pExp = opt.expirationDate.split('-').map(Number);
        const pNow = todayIso.split('-').map(Number);
        dte = Math.round((Date.UTC(pExp[0], pExp[1] - 1, pExp[2]) - Date.UTC(pNow[0], pNow[1] - 1, pNow[2])) / 86400000);
      }

      return {
        ...opt,
        currency: curr,
        grossOpenPremiumNative: grossOpenPremium.toNumber(),
        entryNetCashNative: entryNetCashNative.toNumber(),
        pnlNative: pnlNative.toNumber(),
        pnlILS: pnlILS.toNumber(),
        pnlILSCents: pnlILS.toCents(),
        isRealized,
        dte,
      };
    });

    return {
      items: enriched,
      openItems: enriched.filter(i => !i.isRealized),
      closedItems: enriched.filter(i => i.isRealized),
      totals: {
        realizedILSCents: realizedOptionsILS.toCents(),
        unrealizedILSCents: unrealizedOptionsILS.toCents(),
        openExposureILSCents: openNetExposureILS.toCents(),
      },
    };
  }

  // ─── 3. Time-Weighted Return (`TWR` — תשואה משוקללת-זמן) ───────────────────

  /**
   * Compute Time-Weighted Return (TWR) across portfolio cash flows using Modified Dietz /
   * sub-period geometric linking so external cash injections/withdrawals do not distort return.
   *
   * Formula: TWR = [ Prod_{i=1..n} (1 + r_i) ] - 1
   *
   * @param {Array<object>} stockTrades
   * @param {number} endingMarketValueILSCents
   * @param {object} quoteMap
   * @param {object} boiRates
   * @returns {number} TWR percentage (e.g. 14.25 for +14.25%)
   */
  function computeTWR(stockTrades = [], endingMarketValueILSCents = 0, quoteMap = {}, boiRates = {}) {
    if (!stockTrades || stockTrades.length === 0) return 0;

    const sorted = [...stockTrades].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const firstDate = sorted[0].date;
    const today = new Date().toISOString().slice(0, 10);

    const spanDays = Math.max(1, Math.round((Date.parse(today) - Date.parse(firstDate)) / 86400000));

    // Group external cash flows in ILS by date:
    // BUY = external inflow into portfolio (+CF), SELL / DIVIDEND = outflow to cash (-CF)
    let netExternalFlowsILS = new Decimal(0);
    let weightedFlowsILS = new Decimal(0);
    let firstDayInvestmentILS = new Decimal(0);

    // Also support exact sub-period linking when valuation snapshots exist (`valuationBeforeFlowILS`)
    const hasExplicitValuations = sorted.every(t => t.portfolioValueBeforeILS != null);
    if (hasExplicitValuations) {
      let compound = new Decimal(1);
      let prevVal = new Decimal(0);
      let prevFlow = new Decimal(0);
      for (const tr of sorted) {
        const curr = String(tr.currency || 'ILS').toUpperCase();
        const rate = curr === 'ILS' ? new Decimal(1) : new Decimal(tr.boiRate || resolveCurrentBoiRate(curr, quoteMap, boiRates));
        const unitP = normalizeUnitPrice(tr.priceRaw || 0, tr.priceUnit, curr);
        const qty = new Decimal(tr.quantity || 0);
        const comm = new Decimal(tr.commission || 0);
        const valBefore = new Decimal(tr.portfolioValueBeforeILS);

        const denom = prevVal.plus(prevFlow);
        if (denom.gt(0)) {
          const periodR = valBefore.minus(denom).div(denom);
          compound = compound.mul(new Decimal(1).plus(periodR));
        }

        const act = String(tr.action || 'BUY').toUpperCase();
        if (act === 'BUY') prevFlow = qty.mul(unitP).plus(comm).mul(rate);
        else if (act === 'SELL') prevFlow = qty.mul(unitP).minus(comm).mul(rate).neg();
        else prevFlow = new Decimal(0);
        prevVal = valBefore;
      }

      const finalDenom = prevVal.plus(prevFlow);
      if (finalDenom.gt(0)) {
        const endVal = Decimal.fromCents(endingMarketValueILSCents);
        const lastR = endVal.minus(finalDenom).div(finalDenom);
        compound = compound.mul(new Decimal(1).plus(lastR));
      }
      return compound.minus(1).mul(100).toDecimalPlaces(2).toNumber();
    }

    // Time-weighted Modified Dietz geometric linking across trade dates
    for (const tr of sorted) {
      const act = String(tr.action || 'BUY').toUpperCase();
      const curr = String(tr.currency || (tr.market === 'TASE' ? 'ILS' : 'USD')).toUpperCase();
      const rate = curr === 'ILS' ? new Decimal(1) : new Decimal(tr.boiRate || resolveCurrentBoiRate(curr, quoteMap, boiRates));
      const unitP = normalizeUnitPrice(tr.priceRaw || 0, tr.priceUnit || curr, curr);
      const qty = new Decimal(tr.quantity || 0);
      const comm = new Decimal(tr.commission || 0);

      let flowILS = new Decimal(0);
      if (act === 'BUY') {
        flowILS = qty.mul(unitP).plus(comm).mul(rate);
      } else if (act === 'SELL') {
        flowILS = qty.mul(unitP).minus(comm).mul(rate).neg();
      } else if (act === 'DIVIDEND') {
        const gross = qty.gt(0) ? qty.mul(unitP) : unitP;
        flowILS = gross.minus(comm).mul(rate).neg();
      } else if (act === 'MGMT_FEE') {
        flowILS = unitP.plus(comm).mul(rate);
      } else {
        continue;
      }

      const daysElapsed = Math.max(0, Math.round((Date.parse(tr.date) - Date.parse(firstDate)) / 86400000));
      const weight = new Decimal(Math.max(0, spanDays - daysElapsed)).div(spanDays);

      if (daysElapsed === 0 && flowILS.gt(0)) {
        firstDayInvestmentILS = firstDayInvestmentILS.plus(flowILS);
      } else {
        netExternalFlowsILS = netExternalFlowsILS.plus(flowILS);
        weightedFlowsILS = weightedFlowsILS.plus(flowILS.mul(weight));
      }
    }

    const endValILS = Decimal.fromCents(endingMarketValueILSCents);
    const totalInvestedDenom = firstDayInvestmentILS.plus(weightedFlowsILS);
    if (totalInvestedDenom.lte(0)) return 0;

    const totalGainILS = endValILS.minus(firstDayInvestmentILS).minus(netExternalFlowsILS);
    return totalGainILS.mul(100).div(totalInvestedDenom).toDecimalPlaces(2).toNumber();
  }

  // ─── 4. Israeli Capital Gains Tax Simulator (25% Real / 15% Nominal + Loss Offset) ──

  /**
   * Simulate Israeli Capital Gains Tax & Notional Loss Offset (`קיזוז הפסדים רעיוני`)
   * when planning to realize selected stock and/or option positions.
   *
   * @param {object} params
   * @param {Array<object>} params.selectedStockPositions — subset of openPositions from computePortfolio
   * @param {Array<object>} [params.selectedOptionItems=[]] — subset of openItems from computeOptionsSummary
   * @param {number} [params.carryoverLossILSCents=0] — prior realized/carryover capital loss shield in agorot
   * @param {number} [params.deductibleMgmtFeesILSCents=0] — deductible broker fees in agorot
   */
  function simulateIsraeliCapitalGainsTax({
    selectedStockPositions = [],
    selectedOptionItems = [],
    carryoverLossILSCents = 0,
    deductibleMgmtFeesILSCents = 0,
  }) {
    let grossProceedsILS = new Decimal(0);
    let originalCostILS = new Decimal(0);
    let inflationaryShieldILS = new Decimal(0);
    let realGains25ILS = new Decimal(0);
    let nominalGains15ILS = new Decimal(0);
    let simulatedLossesILS = new Decimal(0);

    const lineItems = [];

    for (const pos of selectedStockPositions) {
      const proceeds = new Decimal(pos.marketValueILS || 0);
      const cost = new Decimal(pos.openCostILS || 0);
      const nomGain = new Decimal(pos.unrealizedNominalILS || 0);
      const realGain = new Decimal(pos.unrealizedRealILS || 0);
      const infShield = new Decimal(pos.unrealizedInflationaryILS || 0);
      const is15Nominal = pos.assetClass === 'BOND_UNLINKED' && pos.currency === 'ILS';

      grossProceedsILS = grossProceedsILS.plus(proceeds);
      originalCostILS = originalCostILS.plus(cost);
      inflationaryShieldILS = inflationaryShieldILS.plus(infShield);

      if (realGain.lt(0)) {
        simulatedLossesILS = simulatedLossesILS.plus(realGain.abs());
      } else if (is15Nominal) {
        nominalGains15ILS = nominalGains15ILS.plus(realGain);
      } else {
        realGains25ILS = realGains25ILS.plus(realGain);
      }

      lineItems.push({
        label: `${pos.symbol} (${pos.nameHe || pos.symbol})`,
        type: is15Nominal ? 'אג"ח לא צמוד (15% נומינלי)' : 'מניה / צמוד (25% ריאלי)',
        proceedsILSCents: proceeds.toCents(),
        costILSCents: cost.toCents(),
        nominalGainILSCents: nomGain.toCents(),
        inflationaryShieldILSCents: infShield.toCents(),
        taxableGainOrLossILSCents: realGain.toCents(),
        ratePct: is15Nominal ? 15 : 25,
      });
    }

    for (const opt of selectedOptionItems) {
      const pnl = new Decimal(opt.pnlILS || 0);
      if (pnl.lt(0)) {
        simulatedLossesILS = simulatedLossesILS.plus(pnl.abs());
      } else {
        realGains25ILS = realGains25ILS.plus(pnl);
      }
      lineItems.push({
        label: `אופציה ${opt.underlying} ${opt.optionType} ${opt.strikePrice}`,
        type: 'אופציה / מעו"ף (25% ריאלי)',
        proceedsILSCents: Math.max(0, opt.pnlILSCents || 0),
        costILSCents: 0,
        nominalGainILSCents: pnl.toCents(),
        inflationaryShieldILSCents: 0,
        taxableGainOrLossILSCents: pnl.toCents(),
        ratePct: 25,
      });
    }

    const priorLossILS = Decimal.fromCents(Math.max(0, carryoverLossILSCents || 0));
    const feesShieldILS = Decimal.fromCents(Math.max(0, deductibleMgmtFeesILSCents || 0));
    let availableLossPool = simulatedLossesILS.plus(priorLossILS).plus(feesShieldILS);

    const grossTaxBeforeOffset = realGains25ILS.mul('0.25').plus(nominalGains15ILS.mul('0.15'));

    // Optimal Israeli loss offset order: offset 25%-taxed gains first, then 15%-taxed gains!
    const offsetUsedOn25 = Decimal.min(realGains25ILS, availableLossPool);
    const netTaxable25 = realGains25ILS.minus(offsetUsedOn25);
    availableLossPool = availableLossPool.minus(offsetUsedOn25);

    const offsetUsedOn15 = Decimal.min(nominalGains15ILS, availableLossPool);
    const netTaxable15 = nominalGains15ILS.minus(offsetUsedOn15);
    availableLossPool = availableLossPool.minus(offsetUsedOn15);

    const totalOffsetUsedILS = offsetUsedOn25.plus(offsetUsedOn15);
    const finalTaxILS = netTaxable25.mul('0.25').plus(netTaxable15.mul('0.15'));
    const taxSavedByOffsetILS = grossTaxBeforeOffset.minus(finalTaxILS);
    const netCashAfterTaxILS = Decimal.max(0, grossProceedsILS.minus(finalTaxILS));

    return {
      lineItems,
      grossProceedsILSCents: grossProceedsILS.toCents(),
      originalCostILSCents: originalCostILS.toCents(),
      inflationaryShieldILSCents: inflationaryShieldILS.toCents(),
      grossRealGains25ILSCents: realGains25ILS.toCents(),
      grossNominalGains15ILSCents: nominalGains15ILS.toCents(),
      totalAvailableLossesILSCents: simulatedLossesILS.plus(priorLossILS).plus(feesShieldILS).toCents(),
      lossesUsedILSCents: totalOffsetUsedILS.toCents(),
      remainingLossCarryforwardILSCents: availableLossPool.toCents(),
      grossTaxBeforeOffsetILSCents: grossTaxBeforeOffset.toCents(),
      taxSavedByOffsetILSCents: taxSavedByOffsetILS.toCents(),
      estimatedTaxILSCents: finalTaxILS.toCents(),
      netCashAfterTaxILSCents: netCashAfterTaxILS.toCents(),
    };
  }

  // ─── 5. Investment Decision Journal (6-Month Review — PRD Section 3.ג) ────

  function getDecisionJournalEntries(stockTrades = [], optionsList = [], portfolioResult = null) {
    const todayMs = Date.now();
    const posMap = {};
    if (portfolioResult && Array.isArray(portfolioResult.positions)) {
      for (const p of portfolioResult.positions) {
        posMap[p.symbol] = p;
      }
    }

    const entries = [];

    for (const tr of stockTrades) {
      if (!tr.thesis && !tr.emotionTag) continue;
      const daysElapsed = Math.max(0, Math.floor((todayMs - Date.parse(tr.date)) / 86400000));
      const pos = posMap[String(tr.symbol || '').toUpperCase()];

      entries.push({
        id: `stock-${tr.id}`,
        rawId: tr.id,
        source: 'stock',
        symbol: tr.symbol,
        action: tr.action,
        date: tr.date,
        daysElapsed,
        dueFor6MonthReview: daysElapsed >= 180,
        thesis: tr.thesis || '',
        emotionTag: tr.emotionTag || 'strategy',
        reviewed6m: Boolean(tr.reviewed6m),
        reviewNotes: tr.reviewNotes || '',
        currentReturnPct: pos ? pos.unrealizedPct : null,
        currentPnlILSCents: pos ? Math.round((pos.unrealizedNominalILS + pos.realizedNominalILS) * 100) : null,
      });
    }

    for (const opt of optionsList) {
      if (!opt.thesis && !opt.emotionTag) continue;
      const daysElapsed = Math.max(0, Math.floor((todayMs - Date.parse(opt.openDate)) / 86400000));
      entries.push({
        id: `opt-${opt.id}`,
        rawId: opt.id,
        source: 'option',
        symbol: `${opt.underlying} ${opt.optionType} ${opt.strikePrice}`,
        action: opt.side,
        date: opt.openDate,
        daysElapsed,
        dueFor6MonthReview: daysElapsed >= 180,
        thesis: opt.thesis || '',
        emotionTag: opt.emotionTag || 'strategy',
        reviewed6m: Boolean(opt.reviewed6m),
        reviewNotes: opt.reviewNotes || '',
        currentReturnPct: null,
        currentPnlILSCents: opt.pnlILSCents ?? null,
      });
    }

    entries.sort((a, b) => (b.dueFor6MonthReview - a.dueFor6MonthReview) || (b.date > a.date ? 1 : -1));
    return entries;
  }

  /**
   * Parse manual market quotes CSV/JSON file (PRD Section 2 Channel 3 — Closed Vault Mode).
   * Supports CSV rows like: `symbol,price,currency,priceUnit,asOf`
   * e.g. `TEVA.TA,6580,ILS,AGOROT,2026-12-04` or `AAPL,238.40,USD,USD,2026-12-04`
   */
  function parseManualQuotesFileText(fileText) {
    const trimmed = String(fileText || '').trim();
    if (!trimmed) return [];

    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed) ? parsed : (parsed.quotes || []);
      return arr.map(q => ({
        symbol: String(q.symbol || '').trim().toUpperCase(),
        price: Number(q.price),
        currency: String(q.currency || 'ILS').toUpperCase(),
        priceUnit: String(q.priceUnit || (String(q.symbol || '').endsWith('.TA') ? 'AGOROT' : (q.currency || 'ILS'))).toUpperCase(),
        asOf: q.asOf || new Date().toISOString().slice(0, 10),
        source: 'טעינת קובץ שערים ידני (אופליין)',
      })).filter(q => q.symbol && Number.isFinite(q.price));
    }

    const rows = window.Parser ? window.Parser.parseCsvString(trimmed) : trimmed.split('\n').map(l => l.split(','));
    if (rows.length === 0) return [];

    // Detect if first row is header
    let startIdx = 0;
    const firstJoined = rows[0].join(' ').toLowerCase();
    if (firstJoined.includes('symbol') || firstJoined.includes('סימול') || firstJoined.includes('price') || firstJoined.includes('שער')) {
      startIdx = 1;
    }

    const quotes = [];
    for (let i = startIdx; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r.length < 2) continue;
      const sym = String(r[0] || '').trim().toUpperCase();
      const price = parseFloat(String(r[1] || '').replace(/,/g, ''));
      if (!sym || !Number.isFinite(price)) continue;

      const rawCurr = String(r[2] || '').trim().toUpperCase();
      const rawUnit = String(r[3] || '').trim().toUpperCase();
      const isAgorot = rawCurr === 'ILA' || rawCurr === 'AGOROT' || rawUnit === 'AGOROT' || (!rawCurr && sym.endsWith('.TA') && price > 200);
      const currency = isAgorot ? 'ILS' : (rawCurr || (sym.endsWith('.TA') ? 'ILS' : 'USD'));
      const priceUnit = isAgorot ? 'AGOROT' : (rawUnit || currency);
      const asOf = r[4] ? String(r[4]).trim() : new Date().toISOString().slice(0, 10);

      quotes.push({
        symbol: sym,
        price,
        currency,
        priceUnit,
        asOf,
        source: 'טעינת קובץ שערים ידני (אופליין)',
      });
    }
    return quotes;
  }

  return Object.freeze({
    normalizeUnitPrice,
    resolveCurrentBoiRate,
    computeIsraeliLotTaxComponents,
    computePortfolio,
    computeOptionsSummary,
    computeTWR,
    simulateIsraeliCapitalGainsTax,
    getDecisionJournalEntries,
    parseManualQuotesFileText,
  });
})();
