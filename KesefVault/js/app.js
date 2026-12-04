/**
 * @file js/app.js — Main RTL-Native Application Orchestrator for Israel Wealth Vault
 *
 * Connects all Zero-Trust & Financial Modules:
 * - Vault Security (Argon2id + AES-256-GCM, WebAuthn Biometrics, `.vault` Sync, Air-Gapped Mode)
 * - Israeli Bank & Credit Card Import Wizard (UTF-8 / Windows-1255, Installments, Tx vs Billing Date, SHA-256)
 * - Expense Analytics, Normalized Merchant Table & 4-Detector Anomaly Engine
 * - Equities (TASE Agorot/ILS & US/EU), Options Ledger (US & MAOF), FIFO/Weighted-Avg, TWR,
 *   Israeli Capital Gains Tax Simulator (25% Real / 15% Nominal + Loss Offset) & 6-Month Decision Journal
 * - Savings Buckets, +₪500 Compound Interest Simulator & 15-Minute Monthly Closing Ritual
 */

/* global Decimal, Money, TauriBridge, Vault, DB, Parser, Rules, Analytics, Investments, Chart */

(function () {
  'use strict';

  const HEBREW_MONTHS = [
    'ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני',
    'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר',
  ];

  const EMOTION_LABELS = {
    strategy: { label: '🎯 אסטרטגיה סדורה', cls: 'tag-success' },
    value:    { label: '📊 ניתוח פונדמנטלי', cls: 'tag-info' },
    index:    { label: '🌐 פיזור מדדי פסיבי', cls: 'tag-info' },
    intuition:{ label: '💡 תחושת בטן / שמועה', cls: 'tag-warning' },
    fomo:     { label: '🔥 רגש / FOMO', cls: 'tag-danger' },
  };

  const RITUAL_STEPS_DEF = [
    { key: 'vault',       title: '1. אבטחת הכספת',         desc: 'וידוא סיסמת מאסטר ופתיחה ביומטרית', targetView: 'vault' },
    { key: 'import',      title: '2. טעינת דפי בנק ואשראי', desc: 'גרירת קובצי החודש וסינון כפילויות', targetView: 'import' },
    { key: 'anomalies',   title: '3. בדיקת אנומליות וספקים', desc: 'סקירת חיובים חשודים ומנויים מיותרים', targetView: 'insights' },
    { key: 'investments', title: '4. עדכון תיק ואופציות',   desc: 'תיעוד פעולות, שערים ויומן החלטות', targetView: 'investments' },
    { key: 'goals_sync',  title: '5. יעדי צמיחה וגיבוי .vault', desc: 'בדיקת דליי חיסכון וייצוא גיבוי מוצפן', targetView: 'budgets' },
  ];

  const state = {
    currentView: 'dashboard',
    currency: 'ILS',
    theme: 'light',
    monthStartDay: 1,
    dateMode: 'transaction',      // 'transaction' | 'billing'
    costBasisMethod: 'FIFO',      // 'FIFO' | 'WEIGHTED_AVG'
    airGappedMode: false,
    boiRateUSD: '3.6500',
    boiRateEUR: '3.9500',
    currentCpiIndex: '108.4',

    dashboardMonth: getCurrentMonthKey(),

    // Transactions pagination & sort
    txPage: 1,
    txPerPage: 50,
    txSortField: 'date',
    txSortDir: 'desc',

    // Import wizard
    importParsed: null,
    importMapping: null,
    importDateFormat: 'DD/MM/YYYY',
    importDecimalSep: '.',
    importAccount: '',
    importTransactions: null,
    importDuplicates: null,

    // Vault transfer pending file
    pendingVaultImportText: null,

    // Charts
    pieChart: null,
    trendChart: null,
    compoundChart: null,

    // Cached categories & tax simulator selection
    categories: [],
    categoryMap: {},
    selectedTaxSimKeys: new Set(),
    cachedMerchantTable: [],
  };

  // ──────────────────────────────────────────────
  //  DOM & Formatting Utilities
  // ──────────────────────────────────────────────

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  const escapeDiv = document.createElement('div');
  function escapeHtml(str) {
    escapeDiv.textContent = str == null ? '' : String(str);
    return escapeDiv.innerHTML;
  }

  function getCurrentMonthKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  function formatMonthDisplay(monthKey) {
    const [year, month] = String(monthKey).split('-');
    const idx = Math.max(0, Math.min(11, parseInt(month, 10) - 1));
    return `${HEBREW_MONTHS[idx]} ${year}`;
  }

  function shiftMonth(monthKey, delta) {
    let [year, month] = monthKey.split('-').map(Number);
    month += delta;
    if (month > 12) { month = 1; year++; }
    if (month < 1) { month = 12; year--; }
    return `${year}-${String(month).padStart(2, '0')}`;
  }

  function getMonthDateRange(monthKey) {
    const [year, month] = monthKey.split('-').map(Number);
    const startDay = state.monthStartDay || 1;
    if (startDay === 1) {
      const lastDay = new Date(year, month, 0).getDate();
      return {
        startDate: `${year}-${String(month).padStart(2, '0')}-01`,
        endDate: `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
      };
    }
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    return {
      startDate: `${prevYear}-${String(prevMonth).padStart(2, '0')}-${String(startDay).padStart(2, '0')}`,
      endDate: `${year}-${String(month).padStart(2, '0')}-${String(startDay - 1).padStart(2, '0')}`,
    };
  }

  function fmtCents(cents, curr = null) {
    return Money.formatCents(cents, curr || state.currency || 'ILS');
  }

  function parseId(val) {
    if (val === undefined || val === null || val === '') return null;
    if (typeof val === 'number') return val;
    const str = String(val).trim();
    return /^-?\d+$/.test(str) ? parseInt(str, 10) : str;
  }

  function showToast(message, type = 'info', duration = 3500) {
    const container = $('#toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), duration);
  }

  function openModal(id) {
    const overlay = $(`#${id}`);
    if (overlay) overlay.classList.add('active');
  }

  function closeModal(id) {
    const overlay = $(`#${id}`);
    if (overlay) overlay.classList.remove('active');
  }

  document.addEventListener('click', (e) => {
    if (e.target.classList.contains('modal-overlay')) {
      e.target.classList.remove('active');
    }
    const closeBtn = e.target.closest('.modal-close');
    if (closeBtn?.dataset?.modal) {
      closeModal(closeBtn.dataset.modal);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const active = document.querySelector('.modal-overlay.active');
      if (active) active.classList.remove('active');
    }
  });

  // ──────────────────────────────────────────────
  //  Categories & Navigation
  // ──────────────────────────────────────────────

  async function refreshCategories() {
    state.categories = await DB.getCategories();
    state.categoryMap = {};
    state.categories.forEach(c => { state.categoryMap[c.id] = c; });
  }

  function getCategoryName(id) {
    return state.categoryMap[id]?.name || 'לא מסווג';
  }
  function getCategoryColor(id) {
    return state.categoryMap[id]?.color || '#94A3B8';
  }
  function getCategoryIcon(id) {
    return state.categoryMap[id]?.icon || '📦';
  }

  function populateCategorySelect(selectEl, type = null, includeAll = false) {
    if (!selectEl) return;
    const prev = selectEl.value;
    selectEl.innerHTML = '';
    if (includeAll) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'כל הקטגוריות';
      selectEl.appendChild(opt);
    }
    const cats = type ? state.categories.filter(c => c.type === type) : state.categories;
    cats.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = `${c.icon} ${c.name}`;
      selectEl.appendChild(opt);
    });
    if (prev && Array.from(selectEl.options).some(o => o.value === prev)) {
      selectEl.value = prev;
    }
  }

  function navigateTo(viewName) {
    state.currentView = viewName;
    $$('.nav-item').forEach(item => item.classList.toggle('active', item.dataset.view === viewName));
    $$('.view').forEach(view => view.classList.toggle('active', view.id === `view-${viewName}`));

    switch (viewName) {
      case 'dashboard': renderDashboard(); break;
      case 'transactions': renderTransactions(); break;
      case 'import': renderImportHistory(); break;
      case 'insights': renderInsights(); break;
      case 'investments': renderInvestments(); break;
      case 'budgets': renderBudgetsAndGoals(); break;
    }
  }

  $$('.nav-item').forEach(item => {
    item.addEventListener('click', () => navigateTo(item.dataset.view));
  });

  // ──────────────────────────────────────────────
  //  Security Header, Vault Lock & Air-Gap Controls
  // ──────────────────────────────────────────────

  function updateSecurityHeaderUI() {
    const airBtn = $('#btn-toggle-airgap');
    const airIcon = $('#airgap-icon');
    const airLabel = $('#airgap-label');

    if (state.airGappedMode) {
      airBtn.classList.add('airgap-on');
      airIcon.textContent = '🛡️';
      airLabel.textContent = 'כספת סגורה (אופליין)';
    } else {
      airBtn.classList.remove('airgap-on');
      airIcon.textContent = '🌐';
      airLabel.textContent = 'Worker שערים אנונימי';
    }

    const vBtn = $('#btn-vault-status');
    const vIcon = $('#vault-status-icon');
    const vLabel = $('#vault-status-label');

    vBtn.classList.remove('vault-locked', 'vault-unlocked');
    if (!Vault.isConfigured()) {
      vIcon.textContent = '🔓';
      vLabel.textContent = 'הגדר סיסמת כספת';
      vBtn.classList.add('vault-locked');
    } else if (Vault.isUnlocked()) {
      vIcon.textContent = '🔐';
      vLabel.textContent = 'כספת מוצפנת (פתוחה)';
      vBtn.classList.add('vault-unlocked');
    } else {
      vIcon.textContent = '🔒';
      vLabel.textContent = 'כספת נעולה';
      vBtn.classList.add('vault-locked');
    }
  }

  function showLockOverlayIfNeeded() {
    const overlay = $('#vault-lock-overlay');
    if (Vault.isConfigured() && !Vault.isUnlocked()) {
      overlay.classList.remove('hidden');
      const bioBtn = $('#btn-unlock-biometric');
      if (Vault.hasBiometricRegistered() && Vault.isBiometricSupported()) {
        bioBtn.classList.remove('hidden');
      } else {
        bioBtn.classList.add('hidden');
      }
      setTimeout(() => $('#unlock-vault-password')?.focus(), 80);
    } else {
      overlay.classList.add('hidden');
    }
    updateSecurityHeaderUI();
  }

  $('#btn-toggle-airgap').addEventListener('click', async () => {
    state.airGappedMode = !state.airGappedMode;
    await DB.setSetting('airGappedMode', state.airGappedMode);
    updateSecurityHeaderUI();
    showToast(
      state.airGappedMode
        ? '🛡️ הופעל מצב כספת סגורה (אופליין מוחלט — אפס גישת רשת)'
        : '🌐 שואב שערים אנונימי פעיל (Zero-Knowledge)',
      state.airGappedMode ? 'success' : 'info'
    );
  });

  $('#btn-vault-status').addEventListener('click', () => openVaultSetupModal());
  $('#btn-setup-vault-cta')?.addEventListener('click', () => openVaultSetupModal());

  function openVaultSetupModal() {
    $('#setup-vault-pwd').value = '';
    $('#setup-vault-pwd-confirm').value = '';
    $('#pwd-strength-bar').style.width = '0%';
    $('#pwd-strength-label').textContent = 'חוזק סיסמה: טרם הוזנה';
    $('#btn-lock-vault-now').classList.toggle('hidden', !Vault.isConfigured() || !Vault.isUnlocked());
    openModal('modal-vault-setup');
  }

  $('#setup-vault-pwd').addEventListener('input', () => {
    const val = $('#setup-vault-pwd').value;
    const { score, label, level } = Vault.evaluatePasswordStrength(val);
    const bar = $('#pwd-strength-bar');
    bar.style.width = `${score}%`;
    bar.className = `progress-fill ${level === 'strong' ? 'success' : level === 'medium' ? 'warning' : 'over-budget'}`;
    $('#pwd-strength-label').textContent = `חוזק סיסמה: ${label}`;
  });

  $('#btn-save-vault-pwd').addEventListener('click', async () => {
    const p1 = $('#setup-vault-pwd').value;
    const p2 = $('#setup-vault-pwd-confirm').value;
    if (!p1 || p1.length < 6) {
      showToast('סיסמת המאסטר חייבת להכיל לפחות 6 תווים', 'error');
      return;
    }
    if (p1 !== p2) {
      showToast('אימות הסיסמה אינו תואם', 'error');
      return;
    }
    try {
      await Vault.setupVault(p1);
      // Mark step 1 of monthly ritual complete
      await toggleRitualStep('vault', true);
      closeModal('modal-vault-setup');
      updateSecurityHeaderUI();
      renderDashboard();
      showToast('🛡️ הכספת המקומית הוצפנה בהצלחה (Argon2id + AES-256-GCM)!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#btn-lock-vault-now').addEventListener('click', () => {
    Vault.lock();
    closeModal('modal-vault-setup');
    showLockOverlayIfNeeded();
  });

  $('#btn-unlock-vault').addEventListener('click', async () => {
    const pwd = $('#unlock-vault-password').value;
    const errEl = $('#unlock-error-msg');
    errEl.classList.add('hidden');
    try {
      await Vault.unlockVault(pwd);
      $('#unlock-vault-password').value = '';
      showLockOverlayIfNeeded();
      navigateTo(state.currentView);
      showToast('🔓 הכספת נפתחה בהצלחה', 'success');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('#unlock-vault-password').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#btn-unlock-vault').click();
  });

  $('#btn-register-biometric').addEventListener('click', async () => {
    try {
      if (!Vault.isUnlocked()) {
        showToast('שמור תחילה סיסמת מאסטר לכספת לפני הפעלת זיהוי ביומטרי', 'warning');
        return;
      }
      await Vault.registerBiometricUnlock();
      showToast('🫆 פתיחה ביומטרית הופעלה בהצלחה במכשיר זה!', 'success');
    } catch (err) {
      showToast(err.message, 'warning');
    }
  });

  $('#btn-unlock-biometric').addEventListener('click', async () => {
    try {
      await Vault.unlockWithBiometrics();
      showLockOverlayIfNeeded();
      navigateTo(state.currentView);
      showToast('🫆 אימות ביומטרי הושלם — הכספת פתוחה', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // ──────────────────────────────────────────────
  //  1. DASHBOARD & 15-MIN MONTHLY RITUAL
  // ──────────────────────────────────────────────

  async function toggleRitualStep(stepKey, forceValue = null) {
    const mk = state.dashboardMonth;
    const rec = await DB.getMonthlyRitual(mk);
    const steps = { ...(rec.steps || {}) };
    steps[stepKey] = forceValue !== null ? forceValue : !steps[stepKey];
    await DB.saveMonthlyRitual(mk, steps);
  }

  async function renderMonthlyRitual(monthKey) {
    const rec = await DB.getMonthlyRitual(monthKey);
    const steps = rec.steps || {};
    if (Vault.isConfigured()) steps.vault = true;

    const doneCount = RITUAL_STEPS_DEF.filter(s => steps[s.key]).length;
    $('#ritual-progress-text').textContent = `${doneCount} / ${RITUAL_STEPS_DEF.length} הושלמו (${formatMonthDisplay(monthKey)})`;

    const listEl = $('#ritual-steps-list');
    listEl.innerHTML = RITUAL_STEPS_DEF.map(s => {
      const done = Boolean(steps[s.key]);
      return `
        <div class="ritual-step ${done ? 'completed' : ''}" data-ritual-key="${s.key}" data-target-view="${s.targetView}">
          <input type="checkbox" class="ritual-cb" data-ritual-key="${s.key}" ${done ? 'checked' : ''} style="margin-top:3px">
          <div>
            <div class="font-bold">${escapeHtml(s.title)}</div>
            <div class="text-secondary">${escapeHtml(s.desc)}</div>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.ritual-step').forEach(card => {
      card.addEventListener('click', async (e) => {
        const key = card.dataset.ritualKey;
        if (e.target.classList.contains('ritual-cb')) {
          await toggleRitualStep(key, e.target.checked);
          renderMonthlyRitual(monthKey);
          return;
        }
        const target = card.dataset.targetView;
        if (target === 'vault') openVaultSetupModal();
        else navigateTo(target);
      });
    });
  }

  async function renderDashboard() {
    const monthKey = state.dashboardMonth;
    $('#dashboard-month-title').textContent = formatMonthDisplay(monthKey);

    $('#date-mode-tx').classList.toggle('active', state.dateMode !== 'billing');
    $('#date-mode-billing').classList.toggle('active', state.dateMode === 'billing');

    // Onboarding banner if vault is completely empty
    const totalAllTx = await DB._dexie.transactions.count();
    const totalStocks = await DB._dexie.stockTrades.count();
    $('#onboarding-banner').classList.toggle('hidden', totalAllTx > 0 || totalStocks > 0);

    await renderMonthlyRitual(monthKey);

    const { startDate, endDate } = getMonthDateRange(monthKey);
    const useBilling = state.dateMode === 'billing';
    const allTx = await DB.getTransactions({ startDate, endDate, useBillingDate: useBilling });
    const tx = allTx.filter(t => !t.isExcludedFromTotals);

    let totalIncome = 0, totalExpense = 0;
    const catTotals = {};

    tx.forEach(t => {
      const amt = Math.abs(t.amountInCents | 0);
      if (t.type === 'income') {
        totalIncome = Money.addCents(totalIncome, amt);
      } else if (t.type === 'expense') {
        totalExpense = Money.addCents(totalExpense, amt);
        const cid = t.categoryId || 'other';
        catTotals[cid] = Money.addCents(catTotals[cid] || 0, amt);
      }
    });

    const net = Money.subtractCents(totalIncome, totalExpense);
    const savingsRate = totalIncome > 0 ? Money.percentOfCents(net, totalIncome) : 0;

    $('#stat-income').textContent = fmtCents(totalIncome);
    $('#stat-expense').textContent = fmtCents(totalExpense);
    $('#stat-net').textContent = fmtCents(net);
    $('#stat-net').className = `stat-value ${net >= 0 ? 'income' : 'expense'}`;
    $('#stat-savings-rate').textContent = `שיעור חיסכון מההכנסה: ${savingsRate.toFixed(1)}%`;
    $('#stat-count').textContent = `${tx.length} תנועות (${useBilling ? 'לפי מועד חיוב' : 'לפי מועד עסקה'})`;

    // Quick anomaly count
    const anomalies = await Analytics.scanAllAnomalies(monthKey);
    const anomalyCount = anomalies.all.length;
    $('#stat-anomaly-badge').innerHTML = anomalyCount > 0
      ? `<span class="text-danger font-bold" style="cursor:pointer" id="dash-anomaly-link">🚨 ${anomalyCount} התראות חריגה לבדיקה</span>`
      : '✅ אפס חריגות בחודש זה';
    $('#dash-anomaly-link')?.addEventListener('click', () => navigateTo('insights'));

    // Portfolio total KPI
    const [trades, optionsList, quoteMap] = await Promise.all([
      DB.getStockTrades(),
      DB.getOptionsLedger(),
      DB.getQuoteMap(),
    ]);
    const portfolio = Investments.computePortfolio(trades, quoteMap, {
      method: state.costBasisMethod,
      boiRates: { USD: state.boiRateUSD, EUR: state.boiRateEUR },
      currentCpi: state.currentCpiIndex,
    });
    const optSummary = Investments.computeOptionsSummary(optionsList, quoteMap, {
      USD: state.boiRateUSD,
      EUR: state.boiRateEUR,
    });

    $('#stat-portfolio-val').textContent = fmtCents(portfolio.totals.marketValueILSCents, 'ILS');
    const totalUnr = portfolio.totals.unrealizedNominalILSCents + optSummary.totals.unrealizedILSCents;
    $('#stat-portfolio-sub').innerHTML = `${portfolio.openPositions.length} ניירות • ${optSummary.openItems.length} אופציות • רווח פתוח: <span class="bidi-ltr ${totalUnr >= 0 ? 'text-success' : 'text-danger'}">${fmtCents(totalUnr, 'ILS')}</span>`;

    renderCategoryPieChart(catTotals, totalExpense);
    await renderMonthlyTrendChart(monthKey);
    renderTopMerchants(tx);
  }

  function renderCategoryPieChart(catTotals, totalExpense) {
    const entries = Object.entries(catTotals)
      .map(([catId, cents]) => ({
        catId,
        name: getCategoryName(catId),
        color: getCategoryColor(catId),
        cents,
        pct: Money.percentOfCents(cents, totalExpense),
      }))
      .sort((a, b) => b.cents - a.cents);

    const canvas = $('#chart-category-pie');
    const ctx = canvas.getContext('2d');
    if (state.pieChart) state.pieChart.destroy();

    if (entries.length === 0) {
      state.pieChart = null;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.font = '14px Segoe UI, sans-serif';
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'center';
      ctx.fillText('אין נתוני הוצאות בחודש זה', canvas.width / 2, canvas.height / 2);
      return;
    }

    const textColor = getComputedStyle(document.documentElement).getPropertyValue('--text-primary').trim();
    const cardBg = getComputedStyle(document.documentElement).getPropertyValue('--bg-card').trim();

    state.pieChart = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: entries.map(e => `${e.name.split('(')[0].trim()} (${e.pct}%)`),
        datasets: [{
          data: entries.map(e => e.cents / 100),
          backgroundColor: entries.map(e => e.color),
          borderWidth: 2,
          borderColor: cardBg,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'bottom',
            rtl: true,
            labels: {
              padding: 12,
              usePointStyle: true,
              font: { size: 11 },
              color: textColor,
            },
          },
          tooltip: {
            rtl: true,
            callbacks: {
              label: (context) => {
                const entry = entries[context.dataIndex];
                return ` ${entry.name}: ${fmtCents(entry.cents)} (${entry.pct}%)`;
              },
            },
          },
        },
      },
    });
  }

  async function renderMonthlyTrendChart(currentMonth) {
    const months = [];
    let mk = currentMonth;
    for (let i = 0; i < 6; i++) {
      months.unshift(mk);
      mk = shiftMonth(mk, -1);
    }

    const incomeData = [];
    const expenseData = [];
    const useBilling = state.dateMode === 'billing';

    for (const m of months) {
      const { startDate, endDate } = getMonthDateRange(m);
      const tx = await DB.getTransactions({ startDate, endDate, useBillingDate: useBilling });
      let income = 0, expense = 0;
      tx.forEach(t => {
        if (t.isExcludedFromTotals) return;
        const amt = Math.abs(t.amountInCents | 0);
        if (t.type === 'income') income = Money.addCents(income, amt);
        else if (t.type === 'expense') expense = Money.addCents(expense, amt);
      });
      incomeData.push(income / 100);
      expenseData.push(expense / 100);
    }

    const canvas = $('#chart-monthly-trend');
    const ctx = canvas.getContext('2d');
    if (state.trendChart) state.trendChart.destroy();

    const textColor = getComputedStyle(document.documentElement).getPropertyValue('--text-secondary').trim();
    const gridColor = getComputedStyle(document.documentElement).getPropertyValue('--border-color').trim();

    state.trendChart = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: months.map(m => formatMonthDisplay(m)),
        datasets: [
          {
            label: 'הכנסות',
            data: incomeData,
            backgroundColor: 'rgba(22, 163, 74, 0.78)',
            borderRadius: 6,
          },
          {
            label: 'הוצאות',
            data: expenseData,
            backgroundColor: 'rgba(220, 38, 38, 0.78)',
            borderRadius: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: {
            beginAtZero: true,
            ticks: { color: textColor },
            grid: { color: gridColor },
          },
          x: {
            ticks: { color: textColor },
            grid: { display: false },
          },
        },
        plugins: {
          legend: {
            rtl: true,
            labels: { color: textColor, usePointStyle: true },
          },
          tooltip: {
            rtl: true,
            callbacks: {
              label: (c) => ` ${c.dataset.label}: ${fmtCents(Math.round(c.raw * 100))}`,
            },
          },
        },
      },
    });
  }

  function renderTopMerchants(transactions) {
    const container = $('#top-merchants-list');
    const expenses = transactions.filter(t => t.type === 'expense');

    const merchants = {};
    expenses.forEach(t => {
      const brand = t.normalizedMerchant || Rules.normalizeMerchant(t.rawDescription || t.cleanDescription);
      if (!merchants[brand]) merchants[brand] = { name: brand, totalCents: 0, count: 0 };
      merchants[brand].totalCents = Money.addCents(merchants[brand].totalCents, Math.abs(t.amountInCents | 0));
      merchants[brand].count++;
    });

    const sorted = Object.values(merchants).sort((a, b) => b.totalCents - a.totalCents).slice(0, 8);
    if (sorted.length === 0) {
      container.innerHTML = '<div class="empty-state"><div class="text-sm">אין הוצאות להצגה בחודש זה</div></div>';
      return;
    }

    container.innerHTML = sorted.map(m => `
      <div class="flex items-center justify-between" style="padding: 9px 0; border-bottom: 1px solid var(--border-color)">
        <div>
          <div class="text-sm font-semibold">${escapeHtml(m.name)}</div>
          <div class="text-xs text-secondary">${m.count} חיובים החודש</div>
        </div>
        <div class="text-sm amount expense">${fmtCents(m.totalCents)}</div>
      </div>
    `).join('');
  }

  $('#btn-prev-month').addEventListener('click', () => {
    state.dashboardMonth = shiftMonth(state.dashboardMonth, -1);
    renderDashboard();
  });
  $('#btn-next-month').addEventListener('click', () => {
    state.dashboardMonth = shiftMonth(state.dashboardMonth, 1);
    renderDashboard();
  });
  $('#btn-curr-month').addEventListener('click', () => {
    state.dashboardMonth = getCurrentMonthKey();
    renderDashboard();
  });

  $('#date-mode-tx').addEventListener('click', async () => {
    state.dateMode = 'transaction';
    await DB.setSetting('dateMode', 'transaction');
    renderDashboard();
  });
  $('#date-mode-billing').addEventListener('click', async () => {
    state.dateMode = 'billing';
    await DB.setSetting('dateMode', 'billing');
    renderDashboard();
  });
  $('#btn-goto-merchant-table').addEventListener('click', () => navigateTo('insights'));

  // ──────────────────────────────────────────────
  //  2. TRANSACTIONS VIEW & CSV EXPORT
  // ──────────────────────────────────────────────

  async function renderTransactions() {
    populateCategorySelect($('#filter-category'), null, true);

    const filters = {
      search: $('#filter-search').value || undefined,
      type: $('#filter-type').value || undefined,
      categoryId: $('#filter-category').value ? parseInt($('#filter-category').value, 10) : undefined,
      startDate: $('#filter-date-start').value || undefined,
      endDate: $('#filter-date-end').value || undefined,
    };

    const allTx = await DB.getTransactions(filters);

    allTx.sort((a, b) => {
      let cmp = 0;
      switch (state.txSortField) {
        case 'date': cmp = Money.compareDates(a.date, b.date); break;
        case 'description': cmp = (a.normalizedMerchant || a.cleanDescription || '').localeCompare(b.normalizedMerchant || b.cleanDescription || '', 'he'); break;
        case 'amount': cmp = a.amountInCents - b.amountInCents; break;
        case 'category': cmp = getCategoryName(a.categoryId).localeCompare(getCategoryName(b.categoryId), 'he'); break;
      }
      return state.txSortDir === 'desc' ? -cmp : cmp;
    });

    const total = allTx.length;
    const totalPages = Math.ceil(total / state.txPerPage) || 1;
    if (state.txPage > totalPages) state.txPage = totalPages;
    const start = (state.txPage - 1) * state.txPerPage;
    const pageTx = allTx.slice(start, start + state.txPerPage);

    const tbody = $('#transactions-tbody');
    const empty = $('#transactions-empty');
    const tableContainer = $('#transactions-table-container');
    const pagination = $('#transactions-pagination');

    if (total === 0) {
      tableContainer.classList.add('hidden');
      pagination.classList.add('hidden');
      empty.classList.remove('hidden');
      return;
    }

    tableContainer.classList.remove('hidden');
    pagination.classList.remove('hidden');
    empty.classList.add('hidden');

    tbody.innerHTML = pageTx.map(tx => {
      const cat = state.categoryMap[tx.categoryId];
      const typeClass = tx.type === 'income' ? 'income' : tx.type === 'transfer' ? 'transfer' : 'expense';
      const sign = tx.type === 'income' ? '+' : tx.type === 'transfer' ? '↔ ' : '-';
      const brand = tx.normalizedMerchant || Rules.normalizeMerchant(tx.rawDescription || tx.cleanDescription);
      const showRawSub = tx.rawDescription && tx.rawDescription !== brand;
      const billingDiffers = tx.billingDate && tx.billingDate !== tx.date;

      const badges = [];
      if (tx.installmentCurrent && tx.installmentTotal) {
        badges.push(`<span class="tag tag-info">תשלום ${tx.installmentCurrent}/${tx.installmentTotal}</span>`);
      }
      if (tx.originalCurrency && tx.originalCurrency !== 'ILS') {
        badges.push(`<span class="tag tag-warning bidi-ltr">${tx.originalCurrency} • יציג ${tx.boiRate || ''}</span>`);
      }
      if (tx.transactionTime) {
        badges.push(`<span class="tag bidi-ltr">🕒 ${escapeHtml(tx.transactionTime)}</span>`);
      }
      if (tx.flagged) {
        badges.push(`<span class="tag tag-danger">⚠️ לבדיקה</span>`);
      }

      return `
        <tr data-tx-id="${tx.id}" class="tx-row" style="cursor:pointer">
          <td>
            <div class="text-sm font-semibold tabular-nums">${escapeHtml(tx.date)}</div>
            ${billingDiffers ? `<div class="text-xs text-secondary">חיוב: <span class="bidi-ltr">${escapeHtml(tx.billingDate)}</span></div>` : ''}
          </td>
          <td>
            <div class="text-sm font-semibold">${escapeHtml(brand)}</div>
            ${showRawSub ? `<div class="text-xs text-secondary truncate" style="max-width:260px">${escapeHtml(tx.rawDescription)}</div>` : ''}
            ${badges.length > 0 ? `<div class="flex gap-sm flex-wrap mt-sm">${badges.join('')}</div>` : ''}
          </td>
          <td>
            <span class="category-badge">
              <span class="category-dot" style="background:${cat?.color || '#94A3B8'}"></span>
              ${cat?.icon || '📦'} ${escapeHtml((cat?.name || 'לא מסווג').split('(')[0].trim())}
            </span>
          </td>
          <td class="text-xs text-secondary">${escapeHtml(tx.account || '—')}</td>
          <td class="amount ${typeClass}">${sign}${fmtCents(Math.abs(tx.amountInCents | 0))}</td>
          <td>
            <button class="btn btn-ghost btn-sm" data-tx-id="${tx.id}">✏️</button>
          </td>
        </tr>
      `;
    }).join('');

    $('#pagination-info').textContent = `מציג ${start + 1}–${Math.min(start + state.txPerPage, total)} מתוך ${total} תנועות`;
    $('#btn-prev-page').disabled = state.txPage <= 1;
    $('#btn-next-page').disabled = state.txPage >= totalPages;
  }

  let filterTimeout;
  $('#filter-search').addEventListener('input', () => {
    clearTimeout(filterTimeout);
    filterTimeout = setTimeout(renderTransactions, 250);
  });
  ['#filter-type', '#filter-category', '#filter-date-start', '#filter-date-end'].forEach(sel => {
    $(sel).addEventListener('change', renderTransactions);
  });

  $$('#transactions-table-container th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const field = th.dataset.sort;
      if (state.txSortField === field) {
        state.txSortDir = state.txSortDir === 'desc' ? 'asc' : 'desc';
      } else {
        state.txSortField = field;
        state.txSortDir = field === 'date' ? 'desc' : 'asc';
      }
      renderTransactions();
    });
  });

  $('#btn-prev-page').addEventListener('click', () => { state.txPage--; renderTransactions(); });
  $('#btn-next-page').addEventListener('click', () => { state.txPage++; renderTransactions(); });
  $('#btn-goto-import').addEventListener('click', () => navigateTo('import'));
  $('#btn-add-transaction').addEventListener('click', () => openTransactionEditor(null));

  $('#transactions-tbody').addEventListener('click', (e) => {
    const row = e.target.closest('.tx-row');
    if (row) openTransactionEditor(parseId(row.dataset.txId));
  });

  // Export CSV with UTF-8 BOM for Hebrew Excel compatibility
  $('#btn-export-tx-csv').addEventListener('click', async () => {
    const txs = await DB.getTransactions({});
    if (txs.length === 0) {
      showToast('אין תנועות לייצוא', 'warning');
      return;
    }
    const header = ['תאריך עסקה', 'תאריך חיוב', 'בית עסק מנורמל', 'תיאור מקורי', 'קטגוריה', 'סוג', 'סכום בש"ח', 'מטבע מקור', 'שער יציג', 'תשלומים', 'חשבון'];
    const lines = [header.join(',')];
    for (const t of txs) {
      const instStr = t.installmentTotal ? `${t.installmentCurrent}/${t.installmentTotal}` : '';
      const row = [
        t.date,
        t.billingDate || t.date,
        `"${String(t.normalizedMerchant || '').replace(/"/g, '""')}"`,
        `"${String(t.rawDescription || '').replace(/"/g, '""')}"`,
        `"${getCategoryName(t.categoryId).replace(/"/g, '""')}"`,
        t.type,
        (Math.abs(t.amountInCents | 0) / 100).toFixed(2),
        t.originalCurrency || 'ILS',
        t.boiRate || '1',
        instStr,
        `"${String(t.account || '').replace(/"/g, '""')}"`,
      ];
      lines.push(row.join(','));
    }
    // Prepend UTF-8 BOM (\uFEFF) so Microsoft Excel opens Hebrew RTL cleanly!
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `israel-wealth-transactions-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('📤 דוח התנועות יוצא בהצלחה לקובץ CSV (מותאם לעברית באקסל)', 'success');
  });

  async function openTransactionEditor(txId) {
    const isNew = !txId;
    $('#modal-transaction-title').textContent = isNew ? 'הוספת תנועה ידנית' : 'עריכת תנועה';
    $('#btn-delete-tx').style.display = isNew ? 'none' : '';
    populateCategorySelect($('#edit-tx-category'));

    if (isNew) {
      const today = new Date().toISOString().slice(0, 10);
      $('#edit-tx-id').value = '';
      $('#edit-tx-date').value = today;
      $('#edit-tx-billing-date').value = today;
      $('#edit-tx-description').value = '';
      $('#edit-tx-amount').value = '';
      $('#edit-tx-type').value = 'expense';
      $('#edit-tx-orig-currency').value = 'ILS';
      $('#edit-tx-boi-rate').value = '1';
      $('#edit-tx-account').value = '';
      $('#edit-tx-inst-curr').value = '';
      $('#edit-tx-inst-total').value = '';
      $('#edit-tx-time').value = '';
      $('#edit-tx-notes').value = '';
      $('#edit-tx-flagged').checked = false;
      $('#edit-tx-exclude').checked = false;
    } else {
      const all = await DB.getTransactions({});
      const tx = all.find(t => String(t.id) === String(txId));
      if (!tx) return;
      $('#edit-tx-id').value = tx.id;
      $('#edit-tx-date').value = tx.date;
      $('#edit-tx-billing-date').value = tx.billingDate || tx.date;
      $('#edit-tx-description').value = tx.cleanDescription || tx.rawDescription || '';
      $('#edit-tx-amount').value = (Math.abs(tx.amountInCents | 0) / 100).toFixed(2);
      $('#edit-tx-type').value = tx.type;
      $('#edit-tx-orig-currency').value = tx.originalCurrency || 'ILS';
      $('#edit-tx-boi-rate').value = tx.boiRate || '1';
      $('#edit-tx-category').value = tx.categoryId || '';
      $('#edit-tx-account').value = tx.account || '';
      $('#edit-tx-inst-curr').value = tx.installmentCurrent || '';
      $('#edit-tx-inst-total').value = tx.installmentTotal || '';
      $('#edit-tx-time').value = tx.transactionTime || '';
      $('#edit-tx-notes').value = tx.notes || '';
      $('#edit-tx-flagged').checked = !!tx.flagged;
      $('#edit-tx-exclude').checked = !!tx.isExcludedFromTotals;
    }
    openModal('modal-transaction');
  }

  $('#edit-tx-orig-currency').addEventListener('change', () => {
    const c = $('#edit-tx-orig-currency').value;
    if (c === 'ILS') $('#edit-tx-boi-rate').value = '1';
    else if (c === 'USD') $('#edit-tx-boi-rate').value = state.boiRateUSD;
    else if (c === 'EUR') $('#edit-tx-boi-rate').value = state.boiRateEUR;
    else $('#edit-tx-boi-rate').value = Money.DEFAULT_BOI_RATES[c] || '1';
  });

  $('#btn-save-tx').addEventListener('click', async () => {
    const id = $('#edit-tx-id').value;
    const amountRaw = parseFloat($('#edit-tx-amount').value);
    const desc = $('#edit-tx-description').value.trim();
    const date = $('#edit-tx-date').value;

    if (!date || !desc || isNaN(amountRaw) || amountRaw < 0) {
      showToast('נא למלא תאריך, תיאור וסכום תקין', 'error');
      return;
    }

    const instCurr = parseInt($('#edit-tx-inst-curr').value, 10) || null;
    const instTotal = parseInt($('#edit-tx-inst-total').value, 10) || null;
    const origCurr = $('#edit-tx-orig-currency').value || 'ILS';
    const boiRate = $('#edit-tx-boi-rate').value || '1';
    const cents = new Decimal(amountRaw).toCents();

    const data = {
      date,
      billingDate: $('#edit-tx-billing-date').value || date,
      cleanDescription: desc,
      rawDescription: desc,
      normalizedMerchant: Rules.normalizeMerchant(desc),
      amountInCents: cents,
      originalAmountInCents: cents,
      originalCurrency: origCurr,
      boiRate,
      type: $('#edit-tx-type').value,
      categoryId: parseInt($('#edit-tx-category').value, 10) || null,
      account: $('#edit-tx-account').value.trim(),
      installmentCurrent: instCurr,
      installmentTotal: instTotal,
      transactionTime: $('#edit-tx-time').value || null,
      notes: $('#edit-tx-notes').value.trim(),
      flagged: $('#edit-tx-flagged').checked,
      isExcludedFromTotals: $('#edit-tx-exclude').checked,
    };

    try {
      if (id) {
        const parsedId = parseId(id);
        const oldTx = await DB._dexie.transactions.get(parsedId);
        await DB.updateTransaction(parsedId, data);
        if (oldTx && data.categoryId && oldTx.categoryId !== data.categoryId) {
          suggestRuleToast({ ...oldTx, ...data });
        }
        showToast('התנועה עודכנה', 'success');
      } else {
        data.id = Money.generateId();
        data.hash = Money.hashTransaction(data.date, data.amountInCents, data.rawDescription);
        data.importBatchId = 'manual';
        data.currency = 'ILS';
        await DB.addTransactions([data]);
        showToast('התנועה נוספה לכספת', 'success');
      }
      closeModal('modal-transaction');
      renderTransactions();
    } catch (err) {
      showToast('שגיאה בשמירה: ' + err.message, 'error');
    }
  });

  $('#btn-delete-tx').addEventListener('click', async () => {
    const id = parseId($('#edit-tx-id').value);
    if (!id || !confirm('למחוק תנועה זו לצמיתות?')) return;
    await DB.deleteTransaction(id);
    closeModal('modal-transaction');
    renderTransactions();
    showToast('התנועה נמחקה', 'success');
  });

  function suggestRuleToast(tx) {
    const suggested = Rules.suggestRule(tx);
    if (!suggested || !suggested.value) return;
    const catName = getCategoryName(tx.categoryId);
    const toast = document.createElement('div');
    toast.className = 'toast toast-info';
    toast.innerHTML = `
      <div style="flex:1">
        <div class="text-xs">לסווג תמיד את "<strong>${escapeHtml(suggested.value)}</strong>" תחת <strong>${escapeHtml(catName)}</strong>?</div>
        <div class="flex gap-sm mt-sm">
          <button class="btn btn-primary btn-sm btn-accept-rule">צור כלל אוטומטי</button>
          <button class="btn btn-sm btn-close-rule">לא תודה</button>
        </div>
      </div>
    `;
    $('#toast-container').appendChild(toast);
    toast.querySelector('.btn-accept-rule').addEventListener('click', async () => {
      await DB.addRule({
        field: suggested.field,
        operator: suggested.operator,
        value: suggested.value,
        targetCategory: tx.categoryId,
        priority: 40,
      });
      toast.remove();
      showToast('כלל הסיווג נשמר!', 'success');
    });
    toast.querySelector('.btn-close-rule').addEventListener('click', () => toast.remove());
    setTimeout(() => { if (toast.parentNode) toast.remove(); }, 9000);
  }

  // ──────────────────────────────────────────────
  //  3. IMPORT WIZARD (Israeli Banks & Credit Cards)
  // ──────────────────────────────────────────────

  async function renderImportHistory() {
    const batches = await DB.getImportBatches();
    const container = $('#import-history-list');
    if (!batches || batches.length === 0) {
      container.innerHTML = '<div class="text-sm text-secondary" style="padding:8px 0">טרם בוצעו ייבואי קבצים</div>';
      return;
    }

    container.innerHTML = batches.map(b => `
      <div class="flex items-center justify-between flex-wrap gap-sm" style="padding:10px 0; border-bottom:1px solid var(--border-color)">
        <div>
          <div class="text-sm font-semibold">${escapeHtml(b.filename)} ${b.institution ? `<span class="tag tag-info">${escapeHtml(b.institution)}</span>` : ''}</div>
          <div class="text-xs text-secondary">${b.rowCount} תנועות נקלטו • <span class="bidi-ltr">${escapeHtml((b.importedAt || '').slice(0, 16).replace('T', ' '))}</span></div>
        </div>
        <button class="btn btn-sm btn-danger btn-rollback-import" data-batch-id="${b.id}">↩ בטל ייבוא (Rollback)</button>
      </div>
    `).join('');

    container.querySelectorAll('.btn-rollback-import').forEach(btn => {
      btn.addEventListener('click', async () => {
        const batchId = parseId(btn.dataset.batchId);
        if (!confirm('לבטל ייבוא זה ולמחוק את כל התנועות שנקלטו ממנו?')) return;
        await DB.rollbackImport(batchId);
        showToast('הייבוא בוטל בהצלחה', 'success');
        renderImportHistory();
      });
    });
  }

  const dropZone = $('#drop-zone');
  const fileInput = $('#file-input');

  $('#btn-browse-file').addEventListener('click', (e) => { e.stopPropagation(); fileInput.click(); });
  dropZone.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    fileInput.click();
  });
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    if (e.dataTransfer.files.length > 0) handleFileUpload(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      handleFileUpload(fileInput.files[0]);
      fileInput.value = '';
    }
  });

  // Quick sample file loaders (works both on HTTP and file:// via embedded fallback!)
  $('#btn-sample-bank').addEventListener('click', async (e) => {
    e.stopPropagation();
    const csv = getSampleHouseholdCsvText();
    const file = new File([csv], 'sample_israeli_household.csv', { type: 'text/csv' });
    await handleFileUpload(file);
  });

  $('#btn-sample-card').addEventListener('click', async (e) => {
    e.stopPropagation();
    const csv = getSampleCreditCardCsvText();
    const file = new File([csv], 'sample_credit_card_max.csv', { type: 'text/csv' });
    await handleFileUpload(file);
  });

  async function handleFileUpload(file) {
    try {
      const parsed = await Parser.parseFile(file);
      state.importParsed = parsed;

      const sampleRows = parsed.rows.slice(0, 12);
      state.importMapping = Parser.autoDetectColumns(parsed.headers, sampleRows);

      if (state.importMapping.dateCol !== null) {
        const dateSamples = sampleRows.map(r => r[state.importMapping.dateCol]).filter(Boolean);
        state.importDateFormat = Parser.detectDateFormat(dateSamples) || 'DD/MM/YYYY';
      }

      const amtCol = state.importMapping.amountCol ?? state.importMapping.debitCol;
      if (amtCol !== null) {
        const amtSamples = sampleRows.map(r => r[amtCol]).filter(Boolean);
        state.importDecimalSep = Parser.detectDecimalSeparator(amtSamples) || '.';
      }

      $('#detected-institution-badge').textContent = `${parsed.institution || 'דוח בנק/אשראי'} • קידוד ${parsed.encoding || 'UTF-8'}`;
      if (!$('#map-account').value && parsed.institution && parsed.institution !== 'דוח תנועות כללי') {
        $('#map-account').value = parsed.institution;
      }

      populateColumnMapper(parsed.headers);
      renderPreviewTable(parsed.headers, sampleRows);
      showImportStep(2);
    } catch (err) {
      showToast('שגיאה בפענוח הקובץ: ' + err.message, 'error');
    }
  }

  function populateColumnMapper(headers) {
    const mapFields = [
      ['map-date', 'dateCol'],
      ['map-billing-date', 'billingDateCol'],
      ['map-description', 'descriptionCol'],
      ['map-amount', 'amountCol'],
      ['map-debit', 'debitCol'],
      ['map-credit', 'creditCol'],
      ['map-orig-amount', 'originalAmountCol'],
      ['map-currency', 'currencyCol'],
      ['map-category', 'categoryCol'],
      ['map-installments', 'installmentCol'],
      ['map-time', 'timeCol'],
    ];

    for (const [elId, mapKey] of mapFields) {
      const sel = $(`#${elId}`);
      sel.innerHTML = '<option value="">— ללא —</option>';
      headers.forEach((h, i) => {
        const opt = document.createElement('option');
        opt.value = i;
        opt.textContent = `${i + 1}: ${h}`;
        sel.appendChild(opt);
      });
      const val = state.importMapping[mapKey];
      if (val !== null && val !== undefined) sel.value = String(val);
    }

    $('#map-date-format').value = state.importDateFormat || 'auto';
  }

  function renderPreviewTable(headers, rows) {
    $('#preview-thead-row').innerHTML = headers.map((h, i) => `<th>${i + 1}: ${escapeHtml(h)}</th>`).join('');
    $('#preview-tbody').innerHTML = rows.slice(0, 5).map(r =>
      '<tr>' + headers.map((_, idx) => `<td>${escapeHtml(r[idx] || '')}</td>`).join('') + '</tr>'
    ).join('');
  }

  function showImportStep(stepNum) {
    $$('.import-step').forEach(s => s.classList.add('hidden'));
    $(`#import-step-${stepNum}`).classList.remove('hidden');
    $$('#import-wizard-steps .wizard-step').forEach(s => {
      const sNum = parseInt(s.dataset.step, 10);
      s.classList.remove('active', 'done');
      if (sNum < stepNum) s.classList.add('done');
      if (sNum === stepNum) s.classList.add('active');
    });
  }

  $('#btn-import-back-1').addEventListener('click', () => showImportStep(1));
  $('#btn-import-back-2').addEventListener('click', () => showImportStep(2));

  function resolveCategoryFromText(rawText) {
    if (!rawText) return null;
    const lower = rawText.toLowerCase().trim();
    for (const cat of state.categories) {
      if (cat.name.toLowerCase().includes(lower) || lower.includes(cat.name.split('(')[0].trim().toLowerCase())) {
        return cat.id;
      }
    }
    const branchMap = [
      { keywords: ['מזון', 'סופר', 'שיווק', 'מכולת'], catKey: 'מזון' },
      { keywords: ['מסעדות', 'קפה', 'מזון מהיר', 'אוכל'], catKey: 'מסעדות' },
      { keywords: ['דלק', 'תחבורה', 'חניה', 'רכב'], catKey: 'תחבורה' },
      { keywords: ['פארם', 'תרופות', 'רפואה', 'בריאות', 'קופ"ח'], catKey: 'בריאות' },
      { keywords: ['הלבשה', 'הנעלה', 'מחשבים', 'אלקטרוניקה', 'קניות', 'ריהוט'], catKey: 'קניות' },
      { keywords: ['תקשורת', 'אינטרנט', 'טלוויזיה', 'סלולר'], catKey: 'תקשורת' },
      { keywords: ['חשמל', 'מים', 'גז'], catKey: 'חשבונות' },
      { keywords: ['עירייה', 'ארנונה', 'דיור', 'משכנתא'], catKey: 'דיור' },
      { keywords: ['ועד בית'], catKey: 'ועד בית' },
      { keywords: ['ביטוח', 'פנסיה', 'עמלות'], catKey: 'ביטוח' },
      { keywords: ['מנויים', 'סטרימינג', 'פנאי', 'בילוי'], catKey: 'מנויים' },
      { keywords: ['חינוך', 'חוגים', 'צהרון', 'גן'], catKey: 'חינוך' },
      { keywords: ['חופשה', 'תיירות', 'טיסות', 'מלון'], catKey: 'חופשות' },
      { keywords: ['משכורת', 'שכר'], catKey: 'משכורת' },
      { keywords: ['קצבאות', 'ביטוח לאומי'], catKey: 'קצבאות' },
    ];
    for (const b of branchMap) {
      if (b.keywords.some(kw => lower.includes(kw))) {
        const matched = state.categories.find(c => c.name.includes(b.catKey));
        if (matched) return matched.id;
      }
    }
    return null;
  }

  $('#btn-import-next-2').addEventListener('click', async () => {
    const valOrNull = (id) => ($(`#${id}`).value !== '' ? parseInt($(`#${id}`).value, 10) : null);
    const mapping = {
      dateCol: valOrNull('map-date'),
      billingDateCol: valOrNull('map-billing-date'),
      descriptionCol: valOrNull('map-description'),
      amountCol: valOrNull('map-amount'),
      debitCol: valOrNull('map-debit'),
      creditCol: valOrNull('map-credit'),
      originalAmountCol: valOrNull('map-orig-amount'),
      currencyCol: valOrNull('map-currency'),
      categoryCol: valOrNull('map-category'),
      installmentCol: valOrNull('map-installments'),
      timeCol: valOrNull('map-time'),
      accountCol: state.importMapping?.accountCol ?? null,
    };

    if (mapping.dateCol === null || mapping.descriptionCol === null) {
      showToast('חובה למפות עמודת תאריך ועמודת שם בית עסק/תיאור', 'error');
      return;
    }
    if (mapping.amountCol === null && mapping.debitCol === null) {
      showToast('חובה למפות עמודת סכום חיוב או עמודת חובה', 'error');
      return;
    }

    const chosenFormat = $('#map-date-format').value;
    const batchId = Money.generateId();
    state.importAccount = $('#map-account').value.trim();

    const isCardIssuer = ['מקס', 'כאל', 'ישראכרט'].some(k => (state.importParsed.institution || '').includes(k));

    let transactions = Parser.buildTransactions(
      state.importParsed.rows,
      mapping,
      chosenFormat === 'auto' ? state.importDateFormat : chosenFormat,
      state.importDecimalSep,
      batchId,
      { creditCardMode: isCardIssuer }
    );

    transactions.forEach(tx => {
      if (!tx.account && state.importAccount) tx.account = state.importAccount;
      if (typeof tx.categoryId === 'string') {
        tx.categoryId = resolveCategoryFromText(tx.categoryId);
      }
    });

    const rules = await DB.getRules();
    let categorized = 0;
    if (rules.length > 0) {
      categorized = await Rules.applyRules(transactions, rules);
    }

    const existingTx = await DB.getTransactions({});
    const existingHashes = new Set(existingTx.map(t => t.hash));
    const { unique, duplicates } = Parser.findDuplicates(transactions, existingHashes);

    state.importTransactions = unique;
    state.importDuplicates = duplicates;

    $('#review-total').textContent = transactions.length;
    $('#review-new').textContent = unique.length;
    $('#review-duplicates').textContent = duplicates.length;
    $('#review-categorized').textContent = categorized || transactions.filter(t => t.categoryId != null).length;

    if (duplicates.length > 0) {
      $('#review-duplicates-section').classList.remove('hidden');
      $('#review-duplicates-tbody').innerHTML = duplicates.map((tx, i) => `
        <tr>
          <td><input type="checkbox" class="dup-checkbox" data-dup-idx="${i}"></td>
          <td class="text-xs tabular-nums">${escapeHtml(tx.date)}</td>
          <td class="text-xs">${escapeHtml(tx.normalizedMerchant || tx.cleanDescription)}</td>
          <td class="text-xs amount expense">${fmtCents(tx.amountInCents)}</td>
          <td class="text-xs font-mono bidi-ltr">${escapeHtml(tx.hash.slice(0, 14))}…</td>
        </tr>
      `).join('');
    } else {
      $('#review-duplicates-section').classList.add('hidden');
    }

    $('#review-transactions-tbody').innerHTML = unique.slice(0, 60).map(tx => `
      <tr>
        <td class="text-xs tabular-nums">
          ${escapeHtml(tx.date)}
          ${tx.billingDate && tx.billingDate !== tx.date ? `<div class="text-secondary">חיוב: ${escapeHtml(tx.billingDate)}</div>` : ''}
        </td>
        <td class="text-xs font-semibold">${escapeHtml(tx.normalizedMerchant || tx.cleanDescription)}</td>
        <td class="text-xs">
          <span class="category-badge">
            <span class="category-dot" style="background:${getCategoryColor(tx.categoryId)}"></span>
            ${escapeHtml(getCategoryName(tx.categoryId).split('(')[0].trim())}
          </span>
        </td>
        <td class="text-xs">
          ${tx.installmentTotal ? `<span class="tag tag-info">תשלום ${tx.installmentCurrent}/${tx.installmentTotal}</span> ` : ''}
          ${tx.originalCurrency !== 'ILS' ? `<span class="tag tag-warning bidi-ltr">${tx.originalCurrency} (${tx.boiRate})</span>` : '₪ שקל'}
        </td>
        <td class="text-xs amount ${tx.type}">${tx.type === 'income' ? '+' : '-'}${fmtCents(tx.amountInCents)}</td>
      </tr>
    `).join('');

    showImportStep(3);
  });

  $('#btn-confirm-import').addEventListener('click', async () => {
    try {
      const toImport = [...(state.importTransactions || [])];
      if (state.importDuplicates?.length > 0) {
        $$('.dup-checkbox:checked').forEach(cb => {
          toImport.push(state.importDuplicates[parseInt(cb.dataset.dupIdx, 10)]);
        });
      }
      if (toImport.length === 0) {
        showToast('אין תנועות חדשות לייבוא', 'warning');
        return;
      }

      let totalDebited = 0, totalCredited = 0;
      toImport.forEach(tx => {
        if (tx.type === 'expense') totalDebited += tx.amountInCents;
        else totalCredited += tx.amountInCents;
      });

      const batchId = toImport[0].importBatchId;
      await DB._dexie.importBatches.add({
        id: batchId,
        filename: state.importParsed.filename,
        institution: state.importParsed.institution || '',
        importedAt: new Date().toISOString(),
        rowCount: toImport.length,
        totalDebited,
        totalCredited,
      });

      await DB.addTransactions(toImport);
      await toggleRitualStep('import', true);

      // Jump dashboard month to the latest imported month so user sees imported data immediately
      const latestDate = toImport.reduce((m, t) => (t.date > m ? t.date : m), toImport[0].date);
      if (latestDate) state.dashboardMonth = Money.getMonthKey(latestDate);

      showToast(`✅ נקלטו בהצלחה ${toImport.length} תנועות לכספת המקומית!`, 'success');
      state.importParsed = null;
      state.importTransactions = null;
      showImportStep(1);
      renderImportHistory();
    } catch (err) {
      showToast('שגיאה בקליטת התנועות: ' + err.message, 'error');
    }
  });

  // ──────────────────────────────────────────────
  //  4. INSIGHTS, 4-ANOMALY ENGINE, COACH & MERCHANT TABLE
  // ──────────────────────────────────────────────

  async function renderInsights() {
    const monthKey = state.dashboardMonth;
    $('#coach-month-subtitle').textContent = `ניתוח עבור ${formatMonthDisplay(monthKey)} (ניתן לשנות חודש במרכז השליטה)`;

    const [coach, anomalies, merchantTable, subs, cuts] = await Promise.all([
      Analytics.getMonthlyCoachReport(monthKey),
      Analytics.scanAllAnomalies(monthKey),
      Analytics.getMerchantSpendTable(monthKey),
      Analytics.detectRecurringCharges(6),
      Analytics.suggestCuts(monthKey, 4),
    ]);

    state.cachedMerchantTable = merchantTable;

    // 1. Self-Improvement Coach
    $('#coach-savings-badge').textContent = `שיעור חיסכון: ${coach.savingsRatePct}%`;
    $('#coach-savings-badge').className = `tag ${coach.savingsRatePct >= 20 ? 'tag-success' : coach.savingsRatePct >= 5 ? 'tag-warning' : 'tag-danger'}`;
    $('#coach-headline').textContent = coach.coachHeadline;

    if (coach.top3GrowingCategories.length === 0) {
      $('#coach-top3-list').innerHTML = '<div class="text-xs text-secondary">אין קטגוריות שצמחו ביחס לחודש הקודם.</div>';
    } else {
      $('#coach-top3-list').innerHTML = coach.top3GrowingCategories.map((c, idx) => `
        <div class="flex items-center justify-between text-xs" style="padding:6px 0; border-bottom:1px solid var(--border-color)">
          <span><strong>#${idx + 1}</strong> ${c.icon} ${escapeHtml(c.name.split('(')[0].trim())}</span>
          <span class="text-danger font-bold bidi-ltr">+${fmtCents(c.diffCents)} (+${c.percentChange.toFixed(0)}%)</span>
        </div>
      `).join('');
    }

    $('#coach-metrics-box').innerHTML = `
      <div class="text-xs" style="padding:6px 0; border-bottom:1px solid var(--border-color)">
        הכנסה פנויה החודש: <strong class="bidi-ltr text-success">${fmtCents(coach.disposableIncomeCents)}</strong>
      </div>
      <div class="text-xs" style="padding:6px 0; border-bottom:1px solid var(--border-color)">
        חיסכון חודשי נטו: <strong class="bidi-ltr ${coach.netSavedCents >= 0 ? 'text-success' : 'text-danger'}">${fmtCents(coach.netSavedCents)} (${coach.savingsRatePct}%)</strong>
      </div>
      <div class="text-xs" style="padding:6px 0">
        יתרת התחייבויות בעסקאות תשלומים: <strong class="bidi-ltr">${fmtCents(coach.futureInstallmentsCents)}</strong> (${coach.activeInstallmentDeals} עסקאות פעילות)
      </div>
    `;

    // 2. 4-Detector Anomaly Engine
    $('#anomaly-counts-badges').innerHTML = `
      <span class="tag ${anomalies.duplicates.length ? 'tag-danger' : ''}">חיובים כפולים: ${anomalies.duplicates.length}</span>
      <span class="tag ${anomalies.hikes.length ? 'tag-warning' : ''}">התייקרות מנויים: ${anomalies.hikes.length}</span>
      <span class="tag ${anomalies.twoSigma.length ? 'tag-warning' : ''}">חריגות >2σ: ${anomalies.twoSigma.length}</span>
      <span class="tag ${anomalies.timeOrFx.length ? 'tag-danger' : ''}">שעות/מט"ח חריגים: ${anomalies.timeOrFx.length}</span>
    `;

    const alertsList = $('#insights-alerts-list');
    const alertsEmpty = $('#insights-alerts-empty');
    if (anomalies.all.length === 0) {
      alertsList.innerHTML = '';
      alertsEmpty.classList.remove('hidden');
    } else {
      alertsEmpty.classList.add('hidden');
      const detectorLabels = {
        DUPLICATE_CHARGE: { icon: '🔁', badge: 'חיוב כפול חשוד' },
        SILENT_SUBSCRIPTION_HIKE: { icon: '📈', badge: 'זינוק שקט במנוי קבוע' },
        TWO_SIGMA_CATEGORY: { icon: '📊', badge: 'חריגה סטטיסטית (>2σ בקטגוריה)' },
        TWO_SIGMA_TRANSACTION: { icon: '⚡', badge: 'עסקה חריגה (>2σ)' },
        UNUSUAL_TIME_OR_FX: { icon: '🌙', badge: 'שעה חריגה / מט"ח לא מוכר' },
      };

      alertsList.innerHTML = anomalies.all.map(a => {
        const meta = detectorLabels[a.detector] || { icon: '⚠️', badge: 'התראה' };
        return `
          <div class="anomaly-item ${a.severity === 'danger' ? 'danger' : ''}">
            <div style="font-size:1.5rem">${meta.icon}</div>
            <div class="flex-1">
              <div class="flex items-center gap-sm mb-sm">
                <span class="tag ${a.severity === 'danger' ? 'tag-danger' : 'tag-warning'}">${meta.badge}</span>
              </div>
              <div class="text-sm">${escapeHtml(a.reason)}</div>
            </div>
          </div>
        `;
      }).join('');
    }

    // 3. Merchant Spend Table
    renderMerchantSpendRows($('#merchant-search-input').value);

    // 4. Subscriptions & Cut Suggestions
    const subsList = $('#insights-subscriptions-list');
    if (subs.length === 0) {
      subsList.innerHTML = '<div class="text-xs text-secondary">לא זוהו עדיין מנויים חודשיים חוזרים (נדרשים לפחות 3 חודשי היסטוריה).</div>';
    } else {
      subsList.innerHTML = subs.map(s => `
        <div class="flex items-center justify-between" style="padding:8px 0; border-bottom:1px solid var(--border-color)">
          <div>
            <div class="text-sm font-semibold">${escapeHtml(s.merchantName)}</div>
            <div class="text-xs text-secondary">מחזוריות ~${s.frequencyDays} ימים • ${s.occurrences} חיובים</div>
          </div>
          <div class="text-left">
            <div class="text-sm amount expense">${fmtCents(s.amountCents)} / חודש</div>
            <div class="text-xs text-secondary bidi-ltr">~${fmtCents(s.estimatedAnnualCents)} / שנה</div>
          </div>
        </div>
      `).join('');
    }

    const cutsEl = $('#insights-cut-suggestions');
    if (cuts.length === 0) {
      cutsEl.innerHTML = '<div class="text-xs text-secondary">אין חריגות צמיחה חדות להמלצת קיצוץ החודש.</div>';
    } else {
      cutsEl.innerHTML = cuts.map(c => `
        <div class="flex items-center justify-between gap-sm" style="padding:8px 0; border-bottom:1px solid var(--border-color)">
          <div class="flex-1">
            <div class="text-sm font-semibold">${getCategoryIcon(c.categoryId)} ${escapeHtml(c.categoryName.split('(')[0].trim())}</div>
            <div class="text-xs text-secondary">${escapeHtml(c.suggestion)}</div>
          </div>
          <span class="tag tag-success bidi-ltr">חיסכון ${fmtCents(c.potentialSavingsCents)}</span>
        </div>
      `).join('');
    }
  }

  function renderMerchantSpendRows(query = '') {
    const q = String(query || '').toLowerCase().trim();
    const rows = state.cachedMerchantTable.filter(m =>
      !q || m.merchantName.toLowerCase().includes(q) || m.categoryName.toLowerCase().includes(q)
    );
    const tbody = $('#merchant-spend-tbody');
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="text-center text-secondary">אין בתי עסק להצגה</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map(m => `
      <tr>
        <td class="font-semibold">${escapeHtml(m.merchantName)}</td>
        <td class="text-xs">${m.categoryIcon} ${escapeHtml(m.categoryName.split('(')[0].trim())}</td>
        <td class="amount expense">${fmtCents(m.currentMonthCents)}</td>
        <td class="amount">${fmtCents(m.monthlyAvgCents)}</td>
        <td class="amount font-bold">${fmtCents(m.cumulative12mCents)} <span class="text-xs text-secondary">(קצב: ${fmtCents(m.annualizedCents)})</span></td>
        <td class="tabular-nums">${m.chargeCount}</td>
        <td>${m.isRecurring ? '<span class="tag tag-warning">🔁 מנוי / קבוע</span>' : '<span class="text-xs text-secondary">משתנה</span>'}</td>
      </tr>
    `).join('');
  }

  $('#merchant-search-input').addEventListener('input', (e) => renderMerchantSpendRows(e.target.value));

  // ──────────────────────────────────────────────
  //  5. INVESTMENTS, OPTIONS, TAX SIMULATOR & JOURNAL
  // ──────────────────────────────────────────────

  async function renderInvestments() {
    $('#btn-method-fifo').classList.toggle('active', state.costBasisMethod === 'FIFO');
    $('#btn-method-wavg').classList.toggle('active', state.costBasisMethod === 'WEIGHTED_AVG');

    $('#boi-usd-display').textContent = `₪${Number(state.boiRateUSD).toFixed(4)}`;
    $('#boi-eur-display').textContent = `₪${Number(state.boiRateEUR).toFixed(4)}`;
    $('#cpi-display').textContent = state.currentCpiIndex;

    const [trades, optionsList, quoteMap] = await Promise.all([
      DB.getStockTrades(),
      DB.getOptionsLedger(),
      DB.getQuoteMap(),
    ]);

    const boiRates = { USD: state.boiRateUSD, EUR: state.boiRateEUR };
    const portfolio = Investments.computePortfolio(trades, quoteMap, {
      method: state.costBasisMethod,
      boiRates,
      currentCpi: state.currentCpiIndex,
    });

    const optSummary = Investments.computeOptionsSummary(optionsList, quoteMap, boiRates);
    const twr = Investments.computeTWR(trades, portfolio.totals.marketValueILSCents, quoteMap, boiRates);

    // Update KPI cards
    $('#inv-stat-value').textContent = fmtCents(portfolio.totals.marketValueILSCents, 'ILS');
    $('#inv-stat-cost').textContent = `עלות מקורית: ${fmtCents(portfolio.totals.costBasisILSCents, 'ILS')}`;

    const totalUnrNom = portfolio.totals.unrealizedNominalILSCents + optSummary.totals.unrealizedILSCents;
    $('#inv-stat-unrealized').textContent = `${totalUnrNom >= 0 ? '+' : ''}${fmtCents(totalUnrNom, 'ILS')}`;
    $('#inv-stat-unrealized').className = `stat-value ${totalUnrNom >= 0 ? 'income' : 'expense'}`;
    $('#inv-stat-unrealized-real').textContent = `רווח ריאלי (מנוכה הצמדה): ${fmtCents(portfolio.totals.unrealizedRealILSCents, 'ILS')}`;

    const totalRealizedNet = portfolio.totals.netRealizedAfterFeesILSCents + optSummary.totals.realizedILSCents;
    $('#inv-stat-realized').textContent = `${totalRealizedNet >= 0 ? '+' : ''}${fmtCents(totalRealizedNet, 'ILS')}`;
    $('#inv-stat-realized').className = `stat-value ${totalRealizedNet >= 0 ? 'income' : 'expense'}`;
    const allFees = portfolio.totals.commissionsILSCents + portfolio.totals.mgmtFeesILSCents;
    $('#inv-stat-fees').textContent = `עמלות ודמי ניהול מצטברים: ${fmtCents(allFees, 'ILS')}`;

    $('#inv-stat-twr').textContent = `${twr >= 0 ? '+' : ''}${twr.toFixed(2)}%`;
    $('#inv-stat-twr').className = `stat-value ${twr >= 0 ? 'income' : 'expense'}`;

    // Render Stocks & Bonds Positions Table
    const posTbody = $('#stocks-positions-tbody');
    if (portfolio.positions.length === 0) {
      posTbody.innerHTML = '<tr><td colspan="8" class="text-center text-secondary" style="padding:20px">טרם הוזנו ניירות ערך. לחץ על "+ הזן פעולה בנייר ערך" כדי להתחיל.</td></tr>';
    } else {
      posTbody.innerHTML = portfolio.positions.map(p => {
        const isAgorot = p.priceUnit === 'AGOROT';
        const costStr = isAgorot
          ? `${p.avgUnitCostAgorot.toFixed(1)} אג׳ (₪${p.avgUnitCostNative.toFixed(2)})`
          : Money.formatDecimal(p.avgUnitCostNative, p.currency, 2);
        const priceStr = isAgorot
          ? `${p.currentPriceAgorot.toFixed(1)} אג׳ (₪${p.currentUnitPriceNative.toFixed(2)})`
          : Money.formatDecimal(p.currentUnitPriceNative, p.currency, 2);
        const unrCents = Math.round(p.unrealizedNominalILS * 100);
        const realAndDivCents = Math.round((p.realizedNominalILS + p.dividendsILS) * 100);
        const taxLabel = p.assetClass === 'BOND_UNLINKED' ? '15% נומינלי' : '25% ריאלי';

        return `
          <tr>
            <td>
              <div class="flex items-center gap-sm">
                <span class="ticker-badge">${escapeHtml(p.symbol)}</span>
                <span class="font-semibold text-sm">${escapeHtml(p.nameHe)}</span>
              </div>
            </td>
            <td class="text-xs">
              <div>${p.market === 'TASE' ? '🇮🇱 בורסת ת"א' : p.market === 'EU' ? '🇪🇺 אירופה' : '🇺🇸 ארה"ב'}</div>
              <div class="text-secondary">${taxLabel}</div>
            </td>
            <td class="tabular-nums font-semibold">${p.openQty}</td>
            <td class="text-xs bidi-ltr">${escapeHtml(costStr)}</td>
            <td class="text-xs bidi-ltr">${escapeHtml(priceStr)}</td>
            <td class="amount">${fmtCents(Math.round(p.marketValueILS * 100), 'ILS')}</td>
            <td class="amount ${unrCents >= 0 ? 'income' : 'expense'}">
              ${unrCents >= 0 ? '+' : ''}${fmtCents(unrCents, 'ILS')} (${p.unrealizedPct >= 0 ? '+' : ''}${p.unrealizedPct}%)
            </td>
            <td class="amount ${realAndDivCents >= 0 ? 'income' : 'expense'}">${fmtCents(realAndDivCents, 'ILS')}</td>
          </tr>
        `;
      }).join('');
    }

    // Render Stock Trade History
    const trTbody = $('#stocks-trades-tbody');
    trTbody.innerHTML = trades.slice().reverse().map(tr => `
      <tr>
        <td class="text-xs tabular-nums">${escapeHtml(tr.date)}</td>
        <td class="text-xs font-bold">${escapeHtml(tr.action)}</td>
        <td><span class="ticker-badge">${escapeHtml(tr.symbol || '—')}</span></td>
        <td class="text-xs tabular-nums">${tr.quantity ?? '—'}</td>
        <td class="text-xs bidi-ltr">${tr.priceRaw} ${escapeHtml(tr.priceUnit || tr.currency)}</td>
        <td class="text-xs bidi-ltr">${tr.commission || 0}</td>
        <td class="text-xs bidi-ltr">${tr.boiRate || '1'}</td>
        <td><button class="btn btn-ghost btn-sm btn-del-stock-trade" data-id="${tr.id}">🗑️</button></td>
      </tr>
    `).join('');

    trTbody.querySelectorAll('.btn-del-stock-trade').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('למחוק פעולה זו מיומן ההשקעות?')) return;
        await DB.deleteStockTrade(parseInt(btn.dataset.id, 10));
        renderInvestments();
      });
    });

    // Render Options Ledger
    const optTbody = $('#options-ledger-tbody');
    if (optSummary.items.length === 0) {
      optTbody.innerHTML = '<tr><td colspan="8" class="text-center text-secondary" style="padding:18px">יומן האופציות ריק. ניתן לתעד חוזי Call / Put בארה"ב ובמעו"ף ת"א.</td></tr>';
    } else {
      const statusMap = {
        OPEN: { label: 'פתוחה (Open)', cls: 'tag-info' },
        EXPIRED: { label: 'פקיעה (Expired)', cls: 'tag-success' },
        CLOSED_EARLY: { label: 'סגירה מוקדמת', cls: 'tag-warning' },
        EXERCISED: { label: 'מימוש (Exercised)', cls: 'tag-danger' },
      };
      optTbody.innerHTML = optSummary.items.map(opt => {
        const st = statusMap[opt.status] || { label: opt.status, cls: '' };
        const dteStr = opt.status === 'OPEN' && opt.dte !== null
          ? `(${opt.dte >= 0 ? opt.dte + ' ימים' : 'פג תוקף'})`
          : '';
        return `
          <tr>
            <td>
              <span class="ticker-badge">${escapeHtml(opt.underlying)} ${opt.optionType} ${opt.strikePrice}</span>
            </td>
            <td class="text-xs">
              <strong>${opt.side === 'WRITE' ? 'כתיבה (Short)' : 'קנייה (Long)'}</strong>
              <div class="text-secondary">${opt.market === 'TASE_MAOF' ? '🇮🇱 מעו"ף ת"א' : '🇺🇸 ארה"ב'}</div>
            </td>
            <td class="text-xs bidi-ltr">${opt.contracts} × ${opt.multiplier}</td>
            <td class="text-xs tabular-nums">${escapeHtml(opt.expirationDate || '—')} <span class="text-secondary">${dteStr}</span></td>
            <td class="text-xs bidi-ltr">${Money.formatDecimal(opt.premiumPerUnit, opt.currency, 2)}</td>
            <td><span class="tag ${st.cls}">${st.label}</span></td>
            <td class="amount ${opt.pnlILSCents >= 0 ? 'income' : 'expense'}">${opt.pnlILSCents >= 0 ? '+' : ''}${fmtCents(opt.pnlILSCents, 'ILS')}</td>
            <td><button class="btn btn-ghost btn-sm btn-edit-opt" data-id="${opt.id}">✏️</button></td>
          </tr>
        `;
      }).join('');

      optTbody.querySelectorAll('.btn-edit-opt').forEach(btn => {
        btn.addEventListener('click', () => openOptionEditor(parseInt(btn.dataset.id, 10)));
      });
    }

    // Render Israeli Capital Gains Tax Simulator
    renderTaxSimulatorUI(portfolio, optSummary);

    // Render 6-Month Investment Decision Journal
    renderDecisionJournal(trades, optSummary.items, portfolio);
  }

  function renderTaxSimulatorUI(portfolio, optSummary) {
    const listEl = $('#tax-sim-positions-list');
    const selectableStocks = portfolio.openPositions;
    const selectableOpts = optSummary.openItems;

    if (selectableStocks.length === 0 && selectableOpts.length === 0) {
      listEl.innerHTML = '<div class="text-xs text-secondary">אין פוזיציות פתוחות לסימולציית מס.</div>';
      $('#tax-sim-results').innerHTML = '<div class="text-xs text-secondary">הוסף מניות או אופציות כדי לחשב חבות מס רווחי הון וקיזוז הפסדים רעיוני.</div>';
      return;
    }

    // Default: select all open positions on first view
    if (state.selectedTaxSimKeys.size === 0) {
      selectableStocks.forEach(p => state.selectedTaxSimKeys.add(`s:${p.symbol}`));
      selectableOpts.forEach(o => state.selectedTaxSimKeys.add(`o:${o.id}`));
    }

    listEl.innerHTML = [
      ...selectableStocks.map(p => {
        const key = `s:${p.symbol}`;
        const realCents = Math.round(p.unrealizedRealILS * 100);
        return `
          <label class="flex items-center justify-between text-xs" style="padding:6px 4px; border-bottom:1px solid var(--border-color); cursor:pointer">
            <span class="flex items-center gap-sm">
              <input type="checkbox" class="tax-sim-cb" data-key="${escapeHtml(key)}" ${state.selectedTaxSimKeys.has(key) ? 'checked' : ''}>
              <span class="ticker-badge">${escapeHtml(p.symbol)}</span>
              <span>${escapeHtml(p.nameHe)}</span>
            </span>
            <span class="bidi-ltr font-bold ${realCents >= 0 ? 'text-success' : 'text-danger'}">
              ריאלי: ${realCents >= 0 ? '+' : ''}${fmtCents(realCents, 'ILS')}
            </span>
          </label>
        `;
      }),
      ...selectableOpts.map(o => {
        const key = `o:${o.id}`;
        return `
          <label class="flex items-center justify-between text-xs" style="padding:6px 4px; border-bottom:1px solid var(--border-color); cursor:pointer">
            <span class="flex items-center gap-sm">
              <input type="checkbox" class="tax-sim-cb" data-key="${escapeHtml(key)}" ${state.selectedTaxSimKeys.has(key) ? 'checked' : ''}>
              <span class="ticker-badge">${escapeHtml(o.underlying)} ${o.optionType}</span>
            </span>
            <span class="bidi-ltr font-bold ${o.pnlILSCents >= 0 ? 'text-success' : 'text-danger'}">
              ${o.pnlILSCents >= 0 ? '+' : ''}${fmtCents(o.pnlILSCents, 'ILS')}
            </span>
          </label>
        `;
      }),
    ].join('');

    const runSim = () => {
      const chosenStocks = selectableStocks.filter(p => state.selectedTaxSimKeys.has(`s:${p.symbol}`));
      const chosenOpts = selectableOpts.filter(o => state.selectedTaxSimKeys.has(`o:${o.id}`));
      const manualCarryoverILS = parseFloat($('#tax-sim-carryover').value) || 0;
      const realizedLossShield = Math.max(0, -portfolio.totals.realizedRealILSCents);

      const sim = Investments.simulateIsraeliCapitalGainsTax({
        selectedStockPositions: chosenStocks,
        selectedOptionItems: chosenOpts,
        carryoverLossILSCents: Math.round(manualCarryoverILS * 100) + realizedLossShield,
        deductibleMgmtFeesILSCents: portfolio.totals.mgmtFeesILSCents,
      });

      $('#tax-sim-results').innerHTML = `
        <div style="background:var(--bg-secondary); padding:14px; border-radius:var(--radius-md); border:1px solid var(--border-color)">
          <div class="flex justify-between text-xs mb-sm">
            <span>תמורת מימוש ברוטו:</span>
            <strong class="bidi-ltr">${fmtCents(sim.grossProceedsILSCents, 'ILS')}</strong>
          </div>
          <div class="flex justify-between text-xs mb-sm">
            <span>רווח אינפלציוני פטור ממס (הצמדה לשער יציג / מדד):</span>
            <strong class="bidi-ltr text-success">${fmtCents(sim.inflationaryShieldILSCents, 'ILS')}</strong>
          </div>
          <div class="flex justify-between text-xs mb-sm">
            <span>רווח חייב במס (25% ריאלי + 15% נומינלי):</span>
            <strong class="bidi-ltr">${fmtCents(sim.grossRealGains25ILSCents + sim.grossNominalGains15ILSCents, 'ILS')}</strong>
          </div>
          <div class="flex justify-between text-xs mb-sm">
            <span>קיזוז הפסדים רעיוני ודמי ניהול שנוצלו:</span>
            <strong class="bidi-ltr text-success">-${fmtCents(sim.lossesUsedILSCents, 'ILS')} (חסך ${fmtCents(sim.taxSavedByOffsetILSCents, 'ILS')} מס!)</strong>
          </div>
          <hr style="border:none; border-top:1px solid var(--border-color); margin:8px 0">
          <div class="flex justify-between text-sm font-bold mb-sm">
            <span>מס רווחי הון משוער לתשלום:</span>
            <span class="bidi-ltr text-danger">${fmtCents(sim.estimatedTaxILSCents, 'ILS')}</span>
          </div>
          <div class="flex justify-between text-sm font-bold">
            <span>תמורה נטו לכיס לאחר מס:</span>
            <span class="bidi-ltr text-success">${fmtCents(sim.netCashAfterTaxILSCents, 'ILS')}</span>
          </div>
        </div>
      `;
    };

    listEl.querySelectorAll('.tax-sim-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        if (cb.checked) state.selectedTaxSimKeys.add(cb.dataset.key);
        else state.selectedTaxSimKeys.delete(cb.dataset.key);
        runSim();
      });
    });

    $('#tax-sim-carryover').oninput = runSim;
    runSim();
  }

  function renderDecisionJournal(stockTrades, optionItems, portfolio) {
    const entries = Investments.getDecisionJournalEntries(stockTrades, optionItems, portfolio);
    const container = $('#decision-journal-list');

    if (entries.length === 0) {
      container.innerHTML = '<div class="text-xs text-secondary">טרם תועדו נימוקים ביומן ההחלטות. הוסף משפט קצר בעת הזנת קניית מניה או אופציה.</div>';
      return;
    }

    container.innerHTML = entries.map(e => {
      const em = EMOTION_LABELS[e.emotionTag] || EMOTION_LABELS.strategy;
      return `
        <div class="anomaly-item" style="border-inline-start-color:${e.dueFor6MonthReview ? 'var(--accent)' : 'var(--border-color)'}">
          <div class="flex-1">
            <div class="flex items-center justify-between flex-wrap gap-sm mb-sm">
              <div class="flex items-center gap-sm flex-wrap">
                <span class="ticker-badge">${escapeHtml(e.symbol)}</span>
                <span class="text-xs text-secondary tabular-nums">${escapeHtml(e.date)} (לפני ${e.daysElapsed} ימים)</span>
                <span class="tag ${em.cls}">${em.label}</span>
                ${e.dueFor6MonthReview ? '<span class="tag tag-warning">⏰ עברו 6+ חודשים — זמן לבחינת החלטה!</span>' : ''}
              </div>
              ${e.currentReturnPct !== null ? `<span class="text-xs font-bold bidi-ltr ${e.currentReturnPct >= 0 ? 'text-success' : 'text-danger'}">תשואה נוכחית: ${e.currentReturnPct >= 0 ? '+' : ''}${e.currentReturnPct}%</span>` : ''}
            </div>
            <div class="text-sm">"${escapeHtml(e.thesis || 'ללא פירוט מילולי')}"</div>
            ${e.reviewNotes ? `<div class="text-xs text-success mt-sm">✅ מסקנת בחינה בדיעבד: ${escapeHtml(e.reviewNotes)}</div>` : ''}
            ${e.dueFor6MonthReview && e.source === 'stock' ? `
              <button class="btn btn-sm mt-sm btn-review-decision" data-id="${e.rawId}">✍️ תעד מסקנת 6 חודשים (אסטרטגיה מול רגש)</button>
            ` : ''}
          </div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.btn-review-decision').forEach(btn => {
      btn.addEventListener('click', async () => {
        const note = prompt('עברו מעל 6 חודשים ממועד הקנייה! האם בדיעבד פעלת לפי אסטרטגיה סדורה או מתוך רגש/FOMO? מה למדת?');
        if (note === null) return;
        await DB.updateStockTrade(parseInt(btn.dataset.id, 10), {
          reviewed6m: true,
          reviewNotes: note.trim(),
        });
        showToast('מסקנת יומן ההחלטות נשמרה!', 'success');
        renderInvestments();
      });
    });
  }

  // Cost Basis Toggle
  $('#btn-method-fifo').addEventListener('click', async () => {
    state.costBasisMethod = 'FIFO';
    await DB.setSetting('costBasisMethod', 'FIFO');
    renderInvestments();
  });
  $('#btn-method-wavg').addEventListener('click', async () => {
    state.costBasisMethod = 'WEIGHTED_AVG';
    await DB.setSetting('costBasisMethod', 'WEIGHTED_AVG');
    renderInvestments();
  });

  // Refresh Anonymous Market Quotes (PRD Section 2 Channel 2)
  $('#btn-refresh-quotes').addEventListener('click', async () => {
    const trades = await DB.getStockTrades();
    const symbols = Array.from(new Set([
      'USDILS=X',
      'EURILS=X',
      ...trades.map(t => t.symbol).filter(Boolean),
    ]));

    showToast('שולח בקשת שערים אנונימית (סימולים בלבד)...', 'info');
    const res = await TauriBridge.fetchAnonymousQuotes(symbols, state.airGappedMode);

    if (res.blockedByAirGap) {
      showToast(res.errors?.[0]?.message || 'מצב כספת סגורה פעיל', 'warning');
      return;
    }

    if (res.ok && res.quotes?.length > 0) {
      await DB.upsertMarketQuotes(res.quotes);
      state.boiRateUSD = await DB.getSetting('boiRateUSD') || state.boiRateUSD;
      state.boiRateEUR = await DB.getSetting('boiRateEUR') || state.boiRateEUR;
      renderInvestments();
      showToast(`✅ עודכנו ${res.quotes.length} שערי סגירה באופן אנונימי!`, 'success');
    } else {
      showToast('לא התקבלו שערים מהרשת (אופליין או חסימת דפדפן מקומית). ניתן לטעון קובץ שערים ידני!', 'warning', 4500);
    }
  });

  // Manual Offline Quotes File Upload (PRD Section 2 Channel 3)
  $('#btn-upload-quotes').addEventListener('click', () => $('#quotes-file-input').click());
  $('#quotes-file-input').addEventListener('change', async () => {
    const file = $('#quotes-file-input').files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const quotes = Investments.parseManualQuotesFileText(text);
      if (quotes.length === 0) throw new Error('לא נמצאו שורות שערים תקינות בקובץ');
      await DB.upsertMarketQuotes(quotes);
      state.boiRateUSD = await DB.getSetting('boiRateUSD') || state.boiRateUSD;
      state.boiRateEUR = await DB.getSetting('boiRateEUR') || state.boiRateEUR;
      state.currentCpiIndex = await DB.getSetting('currentCpiIndex') || state.currentCpiIndex;
      renderInvestments();
      showToast(`✅ נטענו ${quotes.length} שערים מקובץ אופליין!`, 'success');
    } catch (err) {
      showToast('שגיאה בטעינת קובץ שערים: ' + err.message, 'error');
    }
    $('#quotes-file-input').value = '';
  });

  // Edit BOI FX & CPI inline
  $('#btn-edit-fx-rates').addEventListener('click', async () => {
    const usd = prompt('שער דולר יציג (USD/ILS):', state.boiRateUSD);
    if (usd && !isNaN(parseFloat(usd))) {
      state.boiRateUSD = String(parseFloat(usd));
      await DB.upsertMarketQuotes([{ symbol: 'USDILS=X', price: parseFloat(usd), currency: 'ILS', priceUnit: 'ILS' }]);
    }
    const eur = prompt('שער אירו יציג (EUR/ILS):', state.boiRateEUR);
    if (eur && !isNaN(parseFloat(eur))) {
      state.boiRateEUR = String(parseFloat(eur));
      await DB.upsertMarketQuotes([{ symbol: 'EURILS=X', price: parseFloat(eur), currency: 'ILS', priceUnit: 'ILS' }]);
    }
    const cpi = prompt('מדד המחירים לצרכן נוכחי:', state.currentCpiIndex);
    if (cpi && !isNaN(parseFloat(cpi))) {
      state.currentCpiIndex = String(parseFloat(cpi));
      await DB.setSetting('currentCpiIndex', state.currentCpiIndex);
    }
    renderInvestments();
  });

  // Zero-Knowledge Audit Log Modal
  $('#btn-open-audit-log').addEventListener('click', () => {
    const log = TauriBridge.getNetworkAuditLog();
    const list = $('#audit-log-list');
    if (log.length === 0) {
      list.innerHTML = '<div class="text-sm text-secondary">אפס פניות רשת בוצעו עד כה (100% מקומי).</div>';
    } else {
      list.innerHTML = log.map(entry => `
        <div style="padding:10px; border-bottom:1px solid var(--border-color)" class="text-xs">
          <div class="flex justify-between font-bold">
            <span class="bidi-ltr">${escapeHtml(entry.timestamp.slice(0, 19).replace('T', ' '))}</span>
            <span class="tag ${entry.status === 'BLOCKED_AIRGAP' ? 'tag-success' : 'tag-info'}">${escapeHtml(entry.status)}</span>
          </div>
          <div class="mt-sm">סימולים שנשלחו: <span class="font-mono bidi-ltr">${escapeHtml((entry.symbolsSent || []).join(', ') || 'ללא')}</span></div>
          <div class="text-secondary mt-sm">${escapeHtml(entry.payloadNote || '')}</div>
        </div>
      `).join('');
    }
    openModal('modal-audit-log');
  });

  // Add Stock Trade Modal
  $('#btn-add-stock-trade').addEventListener('click', () => {
    $('#st-date').value = new Date().toISOString().slice(0, 10);
    $('#st-symbol').value = '';
    $('#st-name-he').value = '';
    $('#st-qty').value = '';
    $('#st-price').value = '';
    $('#st-commission').value = '0';
    $('#st-market').value = 'TASE';
    $('#st-price-unit').value = 'AGOROT';
    $('#st-boi-rate').value = '1';
    $('#st-cpi').value = state.currentCpiIndex;
    $('#st-thesis').value = '';
    openModal('modal-stock-trade');
  });

  $('#st-market').addEventListener('change', () => {
    const m = $('#st-market').value;
    if (m === 'TASE') {
      $('#st-price-unit').value = 'AGOROT';
      $('#st-boi-rate').value = '1';
    } else if (m === 'US') {
      $('#st-price-unit').value = 'USD';
      $('#st-boi-rate').value = state.boiRateUSD;
    } else {
      $('#st-price-unit').value = 'EUR';
      $('#st-boi-rate').value = state.boiRateEUR;
    }
  });

  $('#btn-save-stock-trade').addEventListener('click', async () => {
    const action = $('#st-action').value;
    const symbol = $('#st-symbol').value.trim().toUpperCase();
    const date = $('#st-date').value;
    const priceRaw = parseFloat($('#st-price').value);
    const qty = parseFloat($('#st-qty').value) || 0;

    if (!date || isNaN(priceRaw) || (action !== 'MGMT_FEE' && !symbol)) {
      showToast('נא למלא סימול, תאריך ושער ביצוע', 'error');
      return;
    }

    const priceUnit = $('#st-price-unit').value;
    const currency = (priceUnit === 'AGOROT' || priceUnit === 'ILS') ? 'ILS' : priceUnit;

    await DB.addStockTrade({
      symbol: symbol || 'PORTFOLIO_FEE',
      nameHe: $('#st-name-he').value.trim() || symbol,
      market: $('#st-market').value,
      assetClass: $('#st-asset-class').value,
      action,
      date,
      quantity: qty,
      priceRaw,
      priceUnit,
      currency,
      commission: parseFloat($('#st-commission').value) || 0,
      boiRate: $('#st-boi-rate').value || '1',
      cpiIndex: $('#st-cpi').value || state.currentCpiIndex,
      thesis: $('#st-thesis').value.trim(),
      emotionTag: $('#st-emotion').value,
    });

    // Also seed quote if new symbol
    if (symbol && (action === 'BUY' || action === 'SELL')) {
      const qm = await DB.getQuoteMap();
      if (!qm[symbol]) {
        await DB.upsertMarketQuotes([{ symbol, price: priceRaw, priceUnit, currency, asOf: date, source: 'שער עסקה אחרון' }]);
      }
    }

    await toggleRitualStep('investments', true);
    closeModal('modal-stock-trade');
    renderInvestments();
    showToast('📈 הפעולה נוספה לתיק ההשקעות!', 'success');
  });

  // Options Ledger Modal
  $('#btn-add-option-trade').addEventListener('click', () => openOptionEditor(null));

  $('#opt-market').addEventListener('change', () => {
    const m = $('#opt-market').value;
    $('#opt-boi-rate').value = m === 'TASE_MAOF' ? '1' : state.boiRateUSD;
  });

  async function openOptionEditor(optId) {
    const isNew = !optId;
    $('#modal-option-title').textContent = isNew ? '⚡ תיעוד חוזה אופציות חדש' : '✏️ עריכת / סגירת חוזה אופציות';
    $('#btn-delete-option').classList.toggle('hidden', isNew);

    if (isNew) {
      const today = new Date().toISOString().slice(0, 10);
      $('#opt-id').value = '';
      $('#opt-market').value = 'TASE_MAOF';
      $('#opt-type').value = 'CALL';
      $('#opt-side').value = 'BUY';
      $('#opt-underlying').value = '';
      $('#opt-strike').value = '';
      $('#opt-expiration').value = '';
      $('#opt-contracts').value = '1';
      $('#opt-multiplier').value = '100';
      $('#opt-premium').value = '';
      $('#opt-open-date').value = today;
      $('#opt-commission').value = '0';
      $('#opt-boi-rate').value = '1';
      $('#opt-status').value = 'OPEN';
      $('#opt-close-premium').value = '0';
      $('#opt-close-comm').value = '0';
      $('#opt-thesis').value = '';
    } else {
      const all = await DB.getOptionsLedger();
      const opt = all.find(o => o.id === optId);
      if (!opt) return;
      $('#opt-id').value = opt.id;
      $('#opt-market').value = opt.market || 'TASE_MAOF';
      $('#opt-type').value = opt.optionType || 'CALL';
      $('#opt-side').value = opt.side || 'BUY';
      $('#opt-underlying').value = opt.underlying || '';
      $('#opt-strike').value = opt.strikePrice ?? '';
      $('#opt-expiration').value = opt.expirationDate || '';
      $('#opt-contracts').value = opt.contracts || 1;
      $('#opt-multiplier').value = opt.multiplier || 100;
      $('#opt-premium').value = opt.premiumPerUnit ?? '';
      $('#opt-open-date').value = opt.openDate || '';
      $('#opt-commission').value = opt.commission || 0;
      $('#opt-boi-rate').value = opt.boiRate || '1';
      $('#opt-status').value = opt.status || 'OPEN';
      $('#opt-close-premium').value = opt.closePremiumPerUnit || 0;
      $('#opt-close-comm').value = opt.closeCommission || 0;
      $('#opt-thesis').value = opt.thesis || '';
    }
    openModal('modal-option-trade');
  }

  $('#btn-save-option-trade').addEventListener('click', async () => {
    const id = $('#opt-id').value;
    const underlying = $('#opt-underlying').value.trim().toUpperCase();
    const strikePrice = parseFloat($('#opt-strike').value);
    const premiumPerUnit = parseFloat($('#opt-premium').value);
    const market = $('#opt-market').value;

    if (!underlying || isNaN(strikePrice) || isNaN(premiumPerUnit)) {
      showToast('נא למלא סימול נכס בסיס, מחיר מימוש (Strike) ופרמיה', 'error');
      return;
    }

    const data = {
      market,
      currency: market === 'TASE_MAOF' ? 'ILS' : 'USD',
      optionType: $('#opt-type').value,
      side: $('#opt-side').value,
      underlying,
      strikePrice,
      expirationDate: $('#opt-expiration').value || null,
      contracts: parseInt($('#opt-contracts').value, 10) || 1,
      multiplier: parseInt($('#opt-multiplier').value, 10) || 100,
      premiumPerUnit,
      openDate: $('#opt-open-date').value || new Date().toISOString().slice(0, 10),
      commission: parseFloat($('#opt-commission').value) || 0,
      boiRate: $('#opt-boi-rate').value || '1',
      status: $('#opt-status').value,
      closePremiumPerUnit: parseFloat($('#opt-close-premium').value) || 0,
      closeCommission: parseFloat($('#opt-close-comm').value) || 0,
      thesis: $('#opt-thesis').value.trim(),
      emotionTag: 'strategy',
    };

    if (id) {
      await DB.updateOptionTrade(parseInt(id, 10), data);
    } else {
      await DB.addOptionTrade(data);
    }
    closeModal('modal-option-trade');
    renderInvestments();
    showToast('⚡ חוזה האופציות נשמר ביומן!', 'success');
  });

  $('#btn-delete-option').addEventListener('click', async () => {
    const id = parseInt($('#opt-id').value, 10);
    if (!id || !confirm('למחוק חוזה אופציה זה?')) return;
    await DB.deleteOptionTrade(id);
    closeModal('modal-option-trade');
    renderInvestments();
  });

  // ──────────────────────────────────────────────
  //  6. SAVINGS BUCKETS, +₪500 COMPOUND SIMULATOR & BUDGETS
  // ──────────────────────────────────────────────

  async function renderBudgetsAndGoals() {
    const [budgets, goals] = await Promise.all([
      DB.getBudgets(),
      DB.getGoals(),
    ]);

    const monthKey = state.dashboardMonth;
    const { startDate, endDate } = getMonthDateRange(monthKey);

    // 1. Goals (Savings Buckets)
    const goalList = $('#goals-list');
    const goalEmpty = $('#goals-empty');
    const simSelect = $('#sim-goal-select');
    simSelect.innerHTML = '<option value="">הזנה חופשית / בחר מתוך דליי החיסכון...</option>';

    if (!goals || goals.length === 0) {
      goalList.innerHTML = '';
      goalEmpty.classList.remove('hidden');
    } else {
      goalEmpty.classList.add('hidden');
      goals.forEach(g => {
        const opt = document.createElement('option');
        opt.value = g.id;
        opt.textContent = `${g.name} (יעד ${fmtCents(g.targetAmountCents, 'ILS')})`;
        simSelect.appendChild(opt);
      });

      goalList.innerHTML = goals.map(g => {
        const pct = Money.percentOfCents(g.currentAmountCents, g.targetAmountCents);
        const sim = Analytics.simulateSavingsGoal({
          targetAmountCents: g.targetAmountCents,
          currentAmountCents: g.currentAmountCents,
          monthlyContributionCents: g.monthlyContributionCents || 150000,
          annualReturnPct: g.annualReturnPct ?? 6,
          extraMonthlyCents: 50000, // +₪500
        });

        const etaText = sim.reachableBaseline
          ? `צפי הגעה: ${sim.baselineMonths} חודשים • הגדלה ב-₪500/חודש מקצרת ב-${sim.monthsSaved} חודשים!`
          : 'הגדר הפקדה חודשית לחישוב זמן הגעה';

        return `
          <div class="flex items-center gap-md" style="padding:14px 0; border-bottom:1px solid var(--border-color)">
            <div style="position:relative; width:60px; height:60px; flex-shrink:0">
              <svg class="progress-ring" width="60" height="60" viewBox="0 0 60 60">
                <circle class="progress-ring-bg" cx="30" cy="30" r="25" stroke-width="5"/>
                <circle class="progress-ring-fill" cx="30" cy="30" r="25" stroke-width="5"
                  stroke-dasharray="${2 * Math.PI * 25}"
                  stroke-dashoffset="${2 * Math.PI * 25 * (1 - Math.min(pct, 100) / 100)}"
                  style="stroke:${g.color || 'var(--accent)'}"/>
              </svg>
              <div class="bidi-ltr" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700">${pct.toFixed(0)}%</div>
            </div>
            <div class="flex-1">
              <div class="font-bold text-sm">${escapeHtml(g.name)}</div>
              <div class="text-xs text-secondary bidi-ltr">${fmtCents(g.currentAmountCents, 'ILS')} / ${fmtCents(g.targetAmountCents, 'ILS')}</div>
              <div class="text-xs text-success mt-sm">🚀 ${escapeHtml(etaText)}</div>
            </div>
            <div class="flex gap-sm">
              <button class="btn btn-sm btn-sim-this-goal" data-goal-id="${g.id}">בסימולטור</button>
              <button class="btn btn-ghost btn-sm btn-edit-goal" data-goal-id="${g.id}">✏️</button>
            </div>
          </div>
        `;
      }).join('');

      goalList.querySelectorAll('.btn-edit-goal').forEach(btn => {
        btn.addEventListener('click', () => openGoalEditor(parseInt(btn.dataset.goalId, 10)));
      });
      goalList.querySelectorAll('.btn-sim-this-goal').forEach(btn => {
        btn.addEventListener('click', () => {
          const g = goals.find(x => x.id === parseInt(btn.dataset.goalId, 10));
          if (!g) return;
          simSelect.value = String(g.id);
          loadGoalIntoSimulator(g);
        });
      });
    }

    simSelect.onchange = () => {
      const g = goals.find(x => String(x.id) === simSelect.value);
      if (g) loadGoalIntoSimulator(g);
    };

    renderCompoundGrowthSimulator();

    // 2. Budgets
    const budgetList = $('#budgets-list');
    const budgetEmpty = $('#budgets-empty');
    if (!budgets || budgets.length === 0) {
      budgetList.innerHTML = '';
      budgetEmpty.classList.remove('hidden');
    } else {
      budgetEmpty.classList.add('hidden');
      const tx = await DB.getTransactions({ startDate, endDate, type: 'expense' });
      const catSpend = {};
      tx.forEach(t => {
        if (!t.isExcludedFromTotals) {
          catSpend[t.categoryId] = Money.addCents(catSpend[t.categoryId] || 0, Math.abs(t.amountInCents | 0));
        }
      });

      budgetList.innerHTML = budgets.map(b => {
        const spent = catSpend[b.categoryId] || 0;
        const pct = Money.percentOfCents(spent, b.monthlyLimitCents);
        const status = pct >= 100 ? 'over-budget' : pct >= 80 ? 'warning' : 'success';
        const cat = state.categoryMap[b.categoryId];
        return `
          <div style="padding:12px 0; border-bottom:1px solid var(--border-color)">
            <div class="flex items-center justify-between mb-sm">
              <span class="text-sm font-semibold">${cat?.icon || '📦'} ${escapeHtml((cat?.name || 'קטגוריה').split('(')[0].trim())}</span>
              <span class="text-sm bidi-ltr">
                <strong class="${pct >= 100 ? 'text-danger' : ''}">${fmtCents(spent)}</strong> / ${fmtCents(b.monthlyLimitCents)}
              </span>
            </div>
            <div class="progress-bar">
              <div class="progress-fill ${status}" style="width:${Math.min(pct, 100)}%"></div>
            </div>
            <div class="flex items-center justify-between mt-sm">
              <span class="text-xs text-secondary">${pct.toFixed(0)}% נוצל בחודש ${formatMonthDisplay(monthKey)}</span>
              <button class="btn btn-ghost btn-sm btn-delete-budget" data-budget-id="${b.id}">🗑️</button>
            </div>
          </div>
        `;
      }).join('');

      budgetList.querySelectorAll('.btn-delete-budget').forEach(btn => {
        btn.addEventListener('click', async () => {
          await DB.deleteBudget(parseInt(btn.dataset.budgetId, 10));
          renderBudgetsAndGoals();
        });
      });
    }
  }

  function loadGoalIntoSimulator(g) {
    $('#sim-target').value = Math.round(g.targetAmountCents / 100);
    $('#sim-current').value = Math.round(g.currentAmountCents / 100);
    $('#sim-monthly').value = Math.round((g.monthlyContributionCents || 150000) / 100);
    $('#sim-return').value = g.annualReturnPct ?? 6.0;
    renderCompoundGrowthSimulator();
  }

  function renderCompoundGrowthSimulator() {
    const targetILS = parseFloat($('#sim-target').value) || 0;
    const currentILS = parseFloat($('#sim-current').value) || 0;
    const monthlyILS = parseFloat($('#sim-monthly').value) || 0;
    const annualReturn = parseFloat($('#sim-return').value) || 0;
    const extraILS = parseFloat($('#sim-extra').value) || 500;

    const sim = Analytics.simulateSavingsGoal({
      targetAmountCents: Math.round(targetILS * 100),
      currentAmountCents: Math.round(currentILS * 100),
      monthlyContributionCents: Math.round(monthlyILS * 100),
      annualReturnPct: annualReturn,
      extraMonthlyCents: Math.round(extraILS * 100),
    });

    const fmtMonths = (m) => {
      if (!Number.isFinite(m) || m >= 600) return 'מעל 50 שנה';
      const yrs = Math.floor(m / 12);
      const mos = m % 12;
      if (yrs === 0) return `${mos} חודשים`;
      if (mos === 0) return `${yrs} שנים`;
      return `${yrs} שנים ו-${mos} חוד׳`;
    };

    $('#sim-summary-cards').innerHTML = `
      <div class="stat-card">
        <div class="stat-label">זמן הגעה במסלול הנוכחי</div>
        <div class="stat-value" style="direction:rtl">${fmtMonths(sim.baselineMonths)}</div>
        <div class="stat-sub">ריבית דריבית שתצטבר: <span class="bidi-ltr">${fmtCents(sim.baselineInterestCents, 'ILS')}</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-label">זמן הגעה עם +₪${extraILS} לחודש</div>
        <div class="stat-value income" style="direction:rtl">${fmtMonths(sim.boostedMonths)}</div>
        <div class="stat-sub">הפקדה מואצת של ₪${(monthlyILS + extraILS).toLocaleString()} בחודש</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">קיצור זמן ההגעה ליעד!</div>
        <div class="stat-value balance" style="direction:rtl">${sim.monthsSaved} חודשים פחות</div>
        <div class="stat-sub">חיסכון של ${(sim.monthsSaved / 12).toFixed(1)} שנים בדרך ליעד</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">תוספת הון בתום התקופה</div>
        <div class="stat-value income">+${fmtCents(sim.extraWealthAtHorizonCents, 'ILS')}</div>
        <div class="stat-sub">אפקט ריבית דריבית מצטבר</div>
      </div>
    `;

    const canvas = $('#chart-compound-growth');
    const ctx = canvas.getContext('2d');
    if (state.compoundChart) state.compoundChart.destroy();

    // Sample points nicely so X-axis is clean
    const step = Math.max(1, Math.ceil(sim.chartHorizonMonths / 24));
    const labels = [];
    const basePoints = [];
    const boostPoints = [];

    for (let m = 0; m <= sim.chartHorizonMonths; m += step) {
      labels.push(m === 0 ? 'היום' : `חודש ${m}`);
      basePoints.push((sim.chartBaseCents[m] || 0) / 100);
      boostPoints.push((sim.chartBoostCents[m] || 0) / 100);
    }

    const textColor = getComputedStyle(document.documentElement).getPropertyValue('--text-secondary').trim();
    const gridColor = getComputedStyle(document.documentElement).getPropertyValue('--border-color').trim();

    state.compoundChart = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: `מסלול מואץ (+₪${extraILS} לחודש)`,
            data: boostPoints,
            borderColor: '#16a34a',
            backgroundColor: 'rgba(22, 163, 74, 0.12)',
            fill: true,
            tension: 0.25,
          },
          {
            label: 'מסלול נוכחי',
            data: basePoints,
            borderColor: '#2563eb',
            backgroundColor: 'rgba(37, 99, 235, 0.06)',
            fill: true,
            tension: 0.25,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: { ticks: { color: textColor }, grid: { color: gridColor } },
          x: { ticks: { color: textColor }, grid: { display: false } },
        },
        plugins: {
          legend: { rtl: true, labels: { color: textColor, usePointStyle: true } },
          tooltip: {
            rtl: true,
            callbacks: {
              label: (c) => ` ${c.dataset.label}: ${fmtCents(Math.round(c.raw * 100), 'ILS')}`,
            },
          },
        },
      },
    });
  }

  ['#sim-target', '#sim-current', '#sim-monthly', '#sim-return', '#sim-extra'].forEach(sel => {
    $(sel).addEventListener('input', renderCompoundGrowthSimulator);
  });

  // Goal Modal & Templates
  const GOAL_TEMPLATES = {
    emergency: { name: 'קרן חירום (6 חודשי מחיה)', target: 90000, monthly: 2000, ret: 4.5 },
    apartment: { name: 'הון עצמי לדירה', target: 650000, monthly: 5500, ret: 6.5 },
    vacation:  { name: 'חופשה משפחתית בחו"ל', target: 28000, monthly: 1500, ret: 4.0 },
    fire:      { name: 'תיק עצמאות כלכלית', target: 3500000, monthly: 7000, ret: 8.0 },
  };

  $('#edit-goal-template').addEventListener('change', () => {
    const tpl = GOAL_TEMPLATES[$('#edit-goal-template').value];
    if (tpl) {
      $('#edit-goal-name').value = tpl.name;
      $('#edit-goal-target').value = tpl.target;
      $('#edit-goal-monthly').value = tpl.monthly;
      $('#edit-goal-return').value = tpl.ret;
    }
  });

  $('#btn-add-goal').addEventListener('click', () => openGoalEditor(null));

  async function openGoalEditor(goalId) {
    const isNew = !goalId;
    $('#modal-goal-title').textContent = isNew ? 'הוספת דלי חיסכון ייעודי' : 'עריכת דלי חיסכון';
    $('#btn-delete-goal').classList.toggle('hidden', isNew);

    if (isNew) {
      $('#edit-goal-id').value = '';
      $('#edit-goal-template').value = 'emergency';
      const tpl = GOAL_TEMPLATES.emergency;
      $('#edit-goal-name').value = tpl.name;
      $('#edit-goal-target').value = tpl.target;
      $('#edit-goal-current').value = '15000';
      $('#edit-goal-monthly').value = tpl.monthly;
      $('#edit-goal-return').value = tpl.ret;
      $('#edit-goal-deadline').value = '';
    } else {
      const g = await DB._dexie.goals.get(goalId);
      if (!g) return;
      $('#edit-goal-id').value = g.id;
      $('#edit-goal-template').value = g.bucketType || 'custom';
      $('#edit-goal-name').value = g.name;
      $('#edit-goal-target').value = Math.round(g.targetAmountCents / 100);
      $('#edit-goal-current').value = Math.round(g.currentAmountCents / 100);
      $('#edit-goal-monthly').value = Math.round((g.monthlyContributionCents || 150000) / 100);
      $('#edit-goal-return').value = g.annualReturnPct ?? 6.0;
      $('#edit-goal-deadline').value = g.deadline || '';
    }
    openModal('modal-goal');
  }

  $('#btn-save-goal').addEventListener('click', async () => {
    const id = $('#edit-goal-id').value;
    const name = $('#edit-goal-name').value.trim();
    const target = parseFloat($('#edit-goal-target').value);
    const current = parseFloat($('#edit-goal-current').value) || 0;
    const monthly = parseFloat($('#edit-goal-monthly').value) || 0;
    const ret = parseFloat($('#edit-goal-return').value) || 0;

    if (!name || isNaN(target) || target <= 0) {
      showToast('נא להזין שם יעד וסכום יעד תקין', 'error');
      return;
    }

    const data = {
      name,
      bucketType: $('#edit-goal-template').value,
      targetAmountCents: Math.round(target * 100),
      currentAmountCents: Math.round(current * 100),
      monthlyContributionCents: Math.round(monthly * 100),
      annualReturnPct: ret,
      deadline: $('#edit-goal-deadline').value || null,
      color: '#2563eb',
    };

    if (id) await DB.updateGoal(parseInt(id, 10), data);
    else await DB.addGoal(data);

    closeModal('modal-goal');
    renderBudgetsAndGoals();
    showToast('דלי החיסכון נשמר!', 'success');
  });

  $('#btn-delete-goal').addEventListener('click', async () => {
    const id = parseInt($('#edit-goal-id').value, 10);
    if (!id || !confirm('למחוק דלי חיסכון זה?')) return;
    await DB.deleteGoal(id);
    closeModal('modal-goal');
    renderBudgetsAndGoals();
  });

  // Budgets Modal
  $('#btn-add-budget').addEventListener('click', () => {
    populateCategorySelect($('#edit-budget-category'), 'expense');
    $('#edit-budget-id').value = '';
    $('#edit-budget-limit').value = '';
    openModal('modal-budget');
  });

  $('#btn-save-budget').addEventListener('click', async () => {
    const catId = parseInt($('#edit-budget-category').value, 10);
    const limit = parseFloat($('#edit-budget-limit').value);
    if (!catId || isNaN(limit) || limit <= 0) {
      showToast('נא לבחור קטגוריה ולהזין תקרה חודשית', 'error');
      return;
    }
    await DB.setBudget(catId, Math.round(limit * 100));
    closeModal('modal-budget');
    renderBudgetsAndGoals();
    showToast('התקציב נשמר!', 'success');
  });

  // ──────────────────────────────────────────────
  //  7. ENCRYPTED `.vault` EXPORT & IMPORT (Desktop <-> Mobile)
  // ──────────────────────────────────────────────

  function promptEncryptedVaultExport() {
    $('#vault-transfer-mode').value = 'export';
    $('#vault-transfer-title').textContent = '🔐 ייצוא קובץ כספת מוצפן (.vault)';
    $('#vault-transfer-desc').textContent = 'בחר סיסמה להצפנת קובץ ה-.vault (Argon2id + AES-256-GCM). תידרש להזין סיסמה זו בעת הייבוא במכשיר השני.';
    $('#vault-transfer-pwd').value = '';
    openModal('modal-vault-transfer');
  }

  $('#btn-export-vault-main').addEventListener('click', promptEncryptedVaultExport);
  $('#btn-export-vault-settings').addEventListener('click', () => {
    closeModal('modal-settings');
    promptEncryptedVaultExport();
  });

  $('#btn-import-vault-main').addEventListener('click', () => $('#vault-file-input').click());
  $('#btn-import-vault-settings').addEventListener('click', () => {
    closeModal('modal-settings');
    $('#vault-file-input').click();
  });

  $('#vault-file-input').addEventListener('change', async () => {
    const file = $('#vault-file-input').files[0];
    if (!file) return;
    state.pendingVaultImportText = await file.text();
    $('#vault-file-input').value = '';

    $('#vault-transfer-mode').value = 'import';
    $('#vault-transfer-title').textContent = `📲 פענוח וייבוא קובץ כספת (${file.name})`;
    $('#vault-transfer-desc').textContent = 'הזן את סיסמת המאסטר שבה הוצפן קובץ ה-.vault. שלמות הנתונים תאומת קריפטוגרפית לפני השחזור.';
    $('#vault-transfer-pwd').value = '';
    openModal('modal-vault-transfer');
  });

  $('#btn-confirm-vault-transfer').addEventListener('click', async () => {
    const mode = $('#vault-transfer-mode').value;
    const pwd = $('#vault-transfer-pwd').value;
    if (!pwd || pwd.length < 4) {
      showToast('נא להזין סיסמה תקפה (לפחות 4 תווים)', 'error');
      return;
    }

    try {
      if (mode === 'export') {
        showToast('מצפין מסד נתונים באמצעות Argon2id + AES-256-GCM...', 'info');
        const vaultContent = await DB.exportEncryptedVault(pwd);
        const blob = new Blob([vaultContent], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `israel-wealth-${new Date().toISOString().slice(0, 10)}.vault`;
        a.click();
        URL.revokeObjectURL(url);
        await toggleRitualStep('goals_sync', true);
        closeModal('modal-vault-transfer');
        showToast('✅ קובץ ה-.vault המוצפן נשמר! מוכן להעברה לנייד או למחשב נוסף.', 'success');
      } else {
        showToast('מאמת חתימת שלמות ומפענח קובץ .vault...', 'info');
        await DB.importEncryptedVault(state.pendingVaultImportText, pwd);
        state.pendingVaultImportText = null;
        await refreshCategories();
        closeModal('modal-vault-transfer');
        navigateTo(state.currentView);
        showToast('✅ קובץ הכספת אומת ושוחזר בהצלחה!', 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // ──────────────────────────────────────────────
  //  8. SETTINGS, RULES, CATEGORIES & ISRAELI DEMO SEEDER
  // ──────────────────────────────────────────────

  $('#btn-settings').addEventListener('click', async () => {
    $('#setting-currency').value = await DB.getSetting('currency') || 'ILS';
    $('#setting-theme').value = await DB.getSetting('theme') || 'light';
    $('#setting-month-start').value = await DB.getSetting('monthStartDay') || 1;
    openModal('modal-settings');
  });

  const settingsObserver = new MutationObserver(async (mutations) => {
    for (const m of mutations) {
      if (m.target.id === 'modal-settings' && !m.target.classList.contains('active')) {
        const currency = $('#setting-currency').value;
        const theme = $('#setting-theme').value;
        const monthStart = parseInt($('#setting-month-start').value, 10) || 1;
        await DB.setSetting('currency', currency);
        await DB.setSetting('theme', theme);
        await DB.setSetting('monthStartDay', monthStart);
        state.currency = currency;
        state.theme = theme;
        state.monthStartDay = monthStart;
        applyTheme(theme);
        navigateTo(state.currentView);
      }
    }
  });
  settingsObserver.observe($('#modal-settings'), { attributes: true, attributeFilter: ['class'] });

  function applyTheme(theme) {
    if (theme === 'auto') {
      const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    } else {
      document.documentElement.dataset.theme = theme;
    }
  }

  $('#btn-theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    state.theme = next;
    DB.setSetting('theme', next);
    navigateTo(state.currentView);
  });

  $('#btn-export-backup').addEventListener('click', async () => {
    const data = await DB.exportAll();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wealth-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('גיבוי JSON יוצא בהצלחה', 'success');
  });

  $('#btn-import-backup').addEventListener('click', () => $('#backup-file-input').click());
  $('#backup-file-input').addEventListener('change', async () => {
    const file = $('#backup-file-input').files[0];
    if (!file) return;
    if (!confirm('פעולה זו תחליף את כל הנתונים הקיימים בגיבוי. להמשיך?')) return;
    try {
      const data = JSON.parse(await file.text());
      await DB.importAll(data);
      await refreshCategories();
      navigateTo(state.currentView);
      showToast('הנתונים שוחזרו בהצלחה', 'success');
    } catch (err) {
      showToast('שגיאה בשחזור: ' + err.message, 'error');
    }
    $('#backup-file-input').value = '';
  });

  $('#btn-clear-data').addEventListener('click', async () => {
    if (!confirm('⚠️ פעולה זו תמחק לצמיתות את כל הנתונים מהכספת המקומית. להמשיך?')) return;
    await DB.clearAll();
    await refreshCategories();
    await seedDefaultRules();
    closeModal('modal-settings');
    navigateTo('dashboard');
    showToast('כל הנתונים אופסו', 'success');
  });

  // Rules & Categories Managers
  async function seedDefaultRules() {
    const defaults = Rules.getDefaultRules();
    const matchers = {
      supermarket:     ['מזון', 'סופר'],
      dining:          ['מסעדות', 'משלוחים'],
      transport:       ['תחבורה', 'דלק'],
      housing:         ['דיור', 'ארנונה'],
      utilities:       ['חשבונות', 'חשמל'],
      telecom:         ['תקשורת', 'אינטרנט'],
      health:          ['בריאות', 'פארם'],
      education:       ['חינוך', 'חוגים'],
      house_committee: ['ועד בית'],
      shopping:        ['קניות', 'ביגוד'],
      subscriptions:   ['מנויים', 'סטרימינג'],
      insurance:       ['ביטוח', 'עמלות'],
      travel:          ['חופשות'],
      salary:          ['משכורת', 'שכר'],
      allowances:      ['קצבאות', 'ביטוח לאומי'],
    };

    for (const rule of defaults) {
      const keys = matchers[rule.targetCategory] || [String(rule.targetCategory)];
      const found = state.categories.find(c => keys.some(k => c.name.includes(k)));
      const catId = found ? found.id : state.categories[0]?.id;
      if (catId) {
        await DB.addRule({
          field: rule.field,
          operator: rule.operator,
          value: rule.value,
          targetCategory: catId,
          priority: rule.priority,
        });
      }
    }
  }

  $('#btn-manage-rules').addEventListener('click', async () => {
    await renderRulesTable();
    openModal('modal-rules');
  });

  async function renderRulesTable() {
    const rules = await DB.getRules();
    const tbody = $('#rules-tbody');
    if (rules.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="text-center text-secondary">אין כללים מוגדרים</td></tr>';
      return;
    }
    tbody.innerHTML = rules.map(r => `
      <tr>
        <td class="text-xs">${r.priority}</td>
        <td class="text-xs font-mono">${escapeHtml(r.field)}</td>
        <td class="text-xs">${escapeHtml(r.operator)}</td>
        <td class="text-xs font-semibold">${escapeHtml(r.value)}</td>
        <td class="text-xs">${getCategoryIcon(r.targetCategory)} ${escapeHtml(getCategoryName(r.targetCategory).split('(')[0].trim())}</td>
        <td><button class="btn btn-ghost btn-sm btn-del-rule" data-id="${r.id}">🗑️</button></td>
      </tr>
    `).join('');
    tbody.querySelectorAll('.btn-del-rule').forEach(btn => {
      btn.addEventListener('click', async () => {
        await DB.deleteRule(parseInt(btn.dataset.id, 10));
        renderRulesTable();
      });
    });
  }

  $('#btn-add-rule').addEventListener('click', async () => {
    const val = prompt('הזן מילת מפתח לזיהוי בבית העסק (לדוגמה: "מאפיית לחמים"):');
    if (!val) return;
    const cats = state.categories;
    const menu = cats.map((c, i) => `${i + 1}. ${c.icon} ${c.name}`).join('\n');
    const idx = parseInt(prompt(`בחר מספר קטגוריה:\n${menu}`), 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= cats.length) return;
    await DB.addRule({
      field: 'cleanDescription',
      operator: 'contains',
      value: val.trim(),
      targetCategory: cats[idx].id,
      priority: 30,
    });
    renderRulesTable();
    showToast('כלל הסיווג נוסף!', 'success');
  });

  $('#btn-load-default-rules').addEventListener('click', async () => {
    await seedDefaultRules();
    showToast('כללי הסיווג הישראליים נטענו!', 'success');
  });

  $('#btn-manage-categories').addEventListener('click', async () => {
    await renderCategoriesModal();
    openModal('modal-categories');
  });

  async function renderCategoriesModal() {
    const cats = await DB.getCategories();
    $('#categories-list').innerHTML = cats.map(c => `
      <div class="flex items-center gap-sm" style="padding:8px 0; border-bottom:1px solid var(--border-color)">
        <span class="category-dot" style="background:${c.color}; width:12px; height:12px"></span>
        <span>${c.icon}</span>
        <span class="text-sm flex-1">${escapeHtml(c.name)}</span>
        <span class="tag">${c.type === 'income' ? 'הכנסה' : 'הוצאה'}</span>
        ${!c.isSystem ? `<button class="btn btn-ghost btn-sm btn-del-cat" data-id="${c.id}">🗑️</button>` : ''}
      </div>
    `).join('');
    $('#categories-list').querySelectorAll('.btn-del-cat').forEach(btn => {
      btn.addEventListener('click', async () => {
        await DB.deleteCategory(parseInt(btn.dataset.id, 10));
        await refreshCategories();
        renderCategoriesModal();
      });
    });
  }

  $('#btn-add-category').addEventListener('click', async () => {
    const name = prompt('שם הקטגוריה החדשה:');
    if (!name) return;
    const type = confirm('אישור = קטגוריית הוצאה | ביטול = קטגוריית הכנסה') ? 'expense' : 'income';
    const icon = prompt('אמוג׳י לקטגוריה:', '🏷️') || '🏷️';
    await DB.addCategory({ name: name.trim(), color: '#3b82f6', icon, type, isSystem: false });
    await refreshCategories();
    renderCategoriesModal();
  });

  // ──────────────────────────────────────────────
  //  9. FULL ISRAELI DEMO DATASET SEEDER (1-Click Showcase)
  // ──────────────────────────────────────────────

  function getSampleHouseholdCsvText() {
    return [
      'תאריך עסקה,תאריך חיוב,שם בית עסק,חובה,זכות,ענף,חשבון,פירוט נוסף,שעה',
      '01/09/2026,01/09/2026,משכורת חודשית אלביט מערכות,,21500.00,משכורת,עו"ש לאומי,,08:30',
      '01/09/2026,01/09/2026,משכורת משרד החינוך,,12400.00,משכורת,עו"ש לאומי,,08:30',
      '02/09/2026,02/09/2026,ארנונה עיריית תל אביב,1480.00,,דיור,עו"ש לאומי,,10:00',
      '04/09/2026,10/10/2026,שופרסל דיל סניף רמת אביב,940.50,,מזון,כרטיס מקס,,18:20',
      '05/09/2026,10/10/2026,NETFLIX.COM,54.90,,מנויים,כרטיס כאל,,09:00',
      '07/09/2026,10/10/2026,APPLE.COM/BILL,39.90,,מנויים,כרטיס כאל,,11:15',
      '10/09/2026,10/10/2026,פרטנר תקשורת סיבים וסלולר,119.00,,תקשורת,כרטיס מקס,,10:00',
      '12/09/2026,10/10/2026,מכבי שירותי בריאות הו"ק,248.00,,בריאות,עו"ש לאומי,,09:00',
      '15/09/2026,10/10/2026,הראל חברה לביטוח חיים,310.00,,ביטוח,כרטיס מקס,,12:00',
      '18/09/2026,10/10/2026,וולט WOLT TEL AVIV,210.00,,מסעדות,כרטיס מקס,,20:45',
      '22/09/2026,10/10/2026,סונול תחנת דלק,340.00,,דלק,כרטיס מקס,,17:10',
      '01/10/2026,01/10/2026,משכורת חודשית אלביט מערכות,,21500.00,משכורת,עו"ש לאומי,,08:30',
      '01/10/2026,01/10/2026,משכורת משרד החינוך,,12400.00,משכורת,עו"ש לאומי,,08:30',
      '02/10/2026,02/10/2026,ארנונה עיריית תל אביב,1480.00,,דיור,עו"ש לאומי,,10:00',
      '04/10/2026,10/11/2026,שופרסל אונליין משלוח,1020.00,,מזון,כרטיס מקס,,19:00',
      '05/10/2026,10/11/2026,NETFLIX.COM,54.90,,מנויים,כרטיס כאל,,09:00',
      '07/10/2026,10/11/2026,APPLE.COM/BILL ITUNES,39.90,,מנויים,כרטיס כאל,,11:15',
      '10/10/2026,10/11/2026,פרטנר תקשורת סיבים וסלולר,119.00,,תקשורת,כרטיס מקס,,10:00',
      '12/10/2026,10/11/2026,מכבי שב"ן שירותי בריאות,248.00,,בריאות,עו"ש לאומי,,09:00',
      '15/10/2026,10/11/2026,הראל ביטוח בריאות,310.00,,ביטוח,כרטיס מקס,,12:00',
      '19/10/2026,10/11/2026,AMZN MKTP US*2K81A,265.00,,קניות,כרטיס כאל,,16:30',
      '23/10/2026,10/11/2026,רמי לוי שיווק השקמה,790.00,,מזון,כרטיס מקס,,18:05',
      '01/11/2026,01/11/2026,משכורת חודשית אלביט מערכות,,21500.00,משכורת,עו"ש לאומי,,08:30',
      '01/11/2026,01/11/2026,משכורת משרד החינוך,,12400.00,משכורת,עו"ש לאומי,,08:30',
      '02/11/2026,02/11/2026,ארנונה עיריית תל אביב,1480.00,,דיור,עו"ש לאומי,,10:00',
      '04/11/2026,10/12/2026,שופרסל שלי תל אביב,985.00,,מזון,כרטיס מקס,,17:40',
      '05/11/2026,10/12/2026,NETFLIX.COM,54.90,,מנויים,כרטיס כאל,,09:00',
      '07/11/2026,10/12/2026,APPLE.COM/BILL,39.90,,מנויים,כרטיס כאל,,11:15',
      '10/11/2026,10/12/2026,פרטנר תקשורת סיבים וסלולר,119.00,,תקשורת,כרטיס מקס,,10:00',
      '12/11/2026,10/12/2026,מכבי שירותי בריאות,248.00,,בריאות,עו"ש לאומי,,09:00',
      '15/11/2026,10/12/2026,הראל ביטוח חיים,310.00,,ביטוח,כרטיס מקס,,12:00',
      '20/11/2026,10/12/2026,וולט משלוח מסעדה,245.00,,מסעדות,כרטיס מקס,,21:00',
      '01/12/2026,01/12/2026,משכורת חודשית אלביט מערכות,,21500.00,משכורת,עו"ש לאומי,,08:30',
      '01/12/2026,01/12/2026,משכורת משרד החינוך,,12400.00,משכורת,עו"ש לאומי,,08:30',
      '01/12/2026,01/12/2026,ביטוח לאומי קצבת ילדים,,338.00,קצבאות,עו"ש לאומי,,08:00',
      '02/12/2026,02/12/2026,ארנונה עיריית תל אביב,1480.00,,דיור,עו"ש לאומי,,10:00',
      '02/12/2026,10/01/2027,איקאה ראשל"צ ריהוט סלון,750.00,,קניות,כרטיס מקס,תשלום 2 מתוך 6,14:20',
      '02/12/2026,10/01/2027,קפה גולדה גלידה,56.00,,מסעדות,כרטיס מקס,,20:15',
      '03/12/2026,10/01/2027,קפה גולדה גלידה,56.00,,מסעדות,כרטיס מקס,,20:18',
      '03/12/2026,10/01/2027,KSP מחשבים מקבוק פרו חדש,6490.00,,קניות,כרטיס מקס,תשלום 1 מתוך 4,15:40',
      '03/12/2026,10/01/2027,NETFLIX.COM,69.90,,מנויים,כרטיס כאל,,09:00',
      '04/12/2026,10/01/2027,פרטנר תקשורת סיבים וסלולר,149.00,,תקשורת,כרטיס מקס,,10:00',
      '04/12/2026,10/01/2027,AMZN MKTP DE*9941,420.00,,קניות,כרטיס כאל,,13:10',
      '04/12/2026,10/01/2027,ISTANBUL DUTY BAZAAR,890.00,,קניות,כרטיס כאל,חיוב מטבע זר TRY,03:22',
    ].join('\n');
  }

  function getSampleCreditCardCsvText() {
    return [
      'תאריך עסקה,תאריך חיוב,שם בית העסק,קטגוריה,סוג עסקה,סכום חיוב,מטבע חיוב,סכום עסקה מקורי,מטבע מקור,הערות,שעה',
      '28/11/2026,10/12/2026,מחסני חשמל סניף ירקון,מוצרי חשמל,תשלומים,650.00,ILS,3900.00,ILS,תשלום 2 מתוך 6,17:30',
      '30/11/2026,10/12/2026,AMZN MKTP US*81A2,קניות אונליין,רגילה,365.00,ILS,100.00,USD,,21:15',
      '01/12/2026,10/01/2027,APPLE.COM/BILL,מנויים,הוראת קבע,39.90,ILS,39.90,ILS,,08:05',
      '02/12/2026,10/01/2027,סופר-פארם קניון עזריאלי,פארם,רגילה,242.80,ILS,242.80,ILS,,19:12',
    ].join('\n');
  }

  async function seedFullIsraeliDemo() {
    showToast('בונה סביבת הדגמה ישראלית מלאה...', 'info');
    await refreshCategories();
    const existingRules = await DB.getRules();
    if (existingRules.length === 0) await seedDefaultRules();

    // 1. Parse and insert household statement (includes TRY currency & 03:22 night anomaly + hike + >2sigma + duplicate!)
    const csvText = getSampleHouseholdCsvText();
    const rows = Parser.parseCsvString(csvText);
    const headers = rows[0];
    const dataRows = rows.slice(1);
    const mapping = Parser.autoDetectColumns(headers, dataRows);
    const batchId = 'demo-israeli-household';

    const txs = Parser.buildTransactions(dataRows, mapping, 'DD/MM/YYYY', '.', batchId);
    // Mark the Istanbul 03:22 tx with TRY originalCurrency explicitly
    txs.forEach(t => {
      if (t.rawDescription.includes('ISTANBUL')) {
        t.originalCurrency = 'TRY';
        t.boiRate = '0.1100';
      }
      if (typeof t.categoryId === 'string') {
        t.categoryId = resolveCategoryFromText(t.categoryId);
      }
    });
    const rules = await DB.getRules();
    await Rules.applyRules(txs, rules);

    const existingHashes = new Set((await DB.getTransactions({})).map(t => t.hash));
    const { unique } = Parser.findDuplicates(txs, existingHashes);

    if (unique.length > 0) {
      await DB._dexie.importBatches.put({
        id: batchId,
        filename: 'דוח_משק_בית_ישראלי_לאומי_ומקס.csv',
        institution: 'בנק לאומי + מקס',
        importedAt: new Date().toISOString(),
        rowCount: unique.length,
        totalDebited: unique.filter(t => t.type === 'expense').reduce((s, t) => s + t.amountInCents, 0),
        totalCredited: unique.filter(t => t.type === 'income').reduce((s, t) => s + t.amountInCents, 0),
      });
      await DB.addTransactions(unique);
    }

    // 2. Seed Stock & Bond Trades (TASE in Agorot + US in USD + Unlinked Bond + >6 months old Decision Journal!)
    const currentStocks = await DB.getStockTrades();
    if (currentStocks.length === 0) {
      const demoTrades = [
        {
          symbol: 'TEVA.TA', nameHe: 'טבע תעשיות פרמצבטיות', market: 'TASE', assetClass: 'STOCK',
          action: 'BUY', date: '2026-04-15', quantity: 250, priceRaw: 5120, priceUnit: 'AGOROT',
          currency: 'ILS', commission: 15, boiRate: '1', cpiIndex: '106.2',
          thesis: 'שיפור ברווחיות התפעולית וצמצום החוב — החזקת ערך לטווח ארוך לפי אסטרטגיה.',
          emotionTag: 'value',
        },
        {
          symbol: 'LUMI.TA', nameHe: 'בנק לאומי', market: 'TASE', assetClass: 'STOCK',
          action: 'BUY', date: '2026-05-10', quantity: 300, priceRaw: 3250, priceUnit: 'AGOROT',
          currency: 'ILS', commission: 15, boiRate: '1', cpiIndex: '106.8',
          thesis: 'מכפיל הון אטרקטיבי ותשואת דיבידנד גבוהה בבנקאות הישראלית.',
          emotionTag: 'strategy',
        },
        {
          symbol: 'LUMI.TA', nameHe: 'בנק לאומי', market: 'TASE', assetClass: 'STOCK',
          action: 'DIVIDEND', date: '2026-09-15', quantity: 1, priceRaw: 420, priceUnit: 'ILS',
          currency: 'ILS', commission: 0, boiRate: '1', cpiIndex: '107.9',
          thesis: '', emotionTag: 'strategy',
        },
        {
          symbol: 'AAPL', nameHe: 'אפל (Apple Inc)', market: 'US', assetClass: 'STOCK',
          action: 'BUY', date: '2026-05-20', quantity: 25, priceRaw: 192.00, priceUnit: 'USD',
          currency: 'USD', commission: 2.5, boiRate: '3.5200', cpiIndex: '106.8',
          thesis: 'כניסה מדורגת לחברת ענק עם מערכת אקולוגית חזקה ושירותים צומחים.',
          emotionTag: 'strategy',
        },
        {
          symbol: 'NVDA', nameHe: 'אנבידיה (NVIDIA)', market: 'US', assetClass: 'STOCK',
          action: 'BUY', date: '2026-05-28', quantity: 15, priceRaw: 148.00, priceUnit: 'USD',
          currency: 'USD', commission: 2.5, boiRate: '3.6800', cpiIndex: '107.0',
          thesis: 'קנייה מהירה בעקבות כותרות בחדשות מחשש לפספס את העליות (לבדיקה מול FOMO).',
          emotionTag: 'fomo',
        },
        {
          symbol: 'ILGOV1028.TA', nameHe: 'ממשלתי שקלי לא צמוד 1028', market: 'TASE', assetClass: 'BOND_UNLINKED',
          action: 'BUY', date: '2026-07-01', quantity: 15000, priceRaw: 98.5, priceUnit: 'AGOROT',
          currency: 'ILS', commission: 12, boiRate: '1', cpiIndex: '107.4',
          thesis: 'עוגן סולידי שקלי במיסוי 15% נומינלי לאיזון תיק המניות.',
          emotionTag: 'strategy',
        },
      ];
      for (const tr of demoTrades) await DB.addStockTrade(tr);

      await DB.upsertMarketQuotes([
        { symbol: 'TEVA.TA', price: 6480, priceUnit: 'AGOROT', currency: 'ILS', asOf: '2026-12-04', source: 'שער סגירה ת"א' },
        { symbol: 'LUMI.TA', price: 3940, priceUnit: 'AGOROT', currency: 'ILS', asOf: '2026-12-04', source: 'שער סגירה ת"א' },
        { symbol: 'AAPL', price: 236.50, priceUnit: 'USD', currency: 'USD', asOf: '2026-12-04', source: 'NASDAQ EOD' },
        { symbol: 'NVDA', price: 134.20, priceUnit: 'USD', currency: 'USD', asOf: '2026-12-04', source: 'NASDAQ EOD' },
        { symbol: 'ILGOV1028.TA', price: 103.2, priceUnit: 'AGOROT', currency: 'ILS', asOf: '2026-12-04', source: 'בורסת ת"א אג"ח' },
        { symbol: 'TA35.TA', price: 2380, priceUnit: 'ILS', currency: 'ILS', asOf: '2026-12-04', source: 'מדד ת"א 35' },
        { symbol: 'USDILS=X', price: 3.6500, priceUnit: 'ILS', currency: 'ILS', asOf: '2026-12-04', source: 'יציג בנק ישראל' },
        { symbol: 'EURILS=X', price: 3.9500, priceUnit: 'ILS', currency: 'ILS', asOf: '2026-12-04', source: 'יציג בנק ישראל' },
      ]);
    }

    // 3. Seed Options Ledger (TASE MAOF & US Covered Call)
    const currentOpts = await DB.getOptionsLedger();
    if (currentOpts.length === 0) {
      await DB.addOptionTrade({
        market: 'TASE_MAOF', currency: 'ILS', optionType: 'PUT', side: 'BUY',
        underlying: 'TA35.TA', strikePrice: 2300, expirationDate: '2026-12-25',
        contracts: 2, multiplier: 100, premiumPerUnit: 8.40, openDate: '2026-11-15',
        commission: 12, boiRate: '1', status: 'OPEN', closePremiumPerUnit: 0, closeCommission: 0,
        thesis: 'הגנת Put על תיק המניות הישראלי מפני תנודתיות סוף שנה.', emotionTag: 'strategy',
      });
      await DB.addOptionTrade({
        market: 'US', currency: 'USD', optionType: 'CALL', side: 'WRITE',
        underlying: 'AAPL', strikePrice: 250, expirationDate: '2026-11-20',
        contracts: 1, multiplier: 100, premiumPerUnit: 3.20, openDate: '2026-10-15',
        commission: 1.5, boiRate: '3.6400', status: 'EXPIRED', closePremiumPerUnit: 0, closeCommission: 0,
        thesis: 'כתיבת Covered Call להכנסה שוטפת מפרמיה — פקעה ללא שווי ברווח מלא.', emotionTag: 'strategy',
      });
    }

    // 4. Seed Dedicated Savings Buckets & Monthly Budgets
    const currentGoals = await DB.getGoals();
    if (currentGoals.length === 0) {
      await DB.addGoal({
        name: 'קרן חירום משפחתית', bucketType: 'emergency',
        targetAmountCents: 10000000, currentAmountCents: 6800000,
        monthlyContributionCents: 200000, annualReturnPct: 4.5, deadline: '2027-12-31', color: '#0d9488',
      });
      await DB.addGoal({
        name: 'שדרוג הון עצמי לדירה', bucketType: 'apartment',
        targetAmountCents: 55000000, currentAmountCents: 21000000,
        monthlyContributionCents: 450000, annualReturnPct: 7.0, deadline: '2030-06-01', color: '#2563eb',
      });
    }

    const currentBudgets = await DB.getBudgets();
    if (currentBudgets.length === 0) {
      const foodCat = state.categories.find(c => c.name.includes('מזון'));
      const shopCat = state.categories.find(c => c.name.includes('קניות'));
      if (foodCat) await DB.setBudget(foodCat.id, 320000);
      if (shopCat) await DB.setBudget(shopCat.id, 250000);
    }

    state.dashboardMonth = '2026-12';
    closeModal('modal-settings');
    navigateTo(state.currentView);
    showToast('🇮🇱 נתוני ההדגמה הישראליים נטענו! בדוק את לשוניות "תובנות ואנומליות", "תיק השקעות" ו-"יעדים וצמיחה".', 'success', 5000);
  }

  $('#btn-load-israeli-demo')?.addEventListener('click', seedFullIsraeliDemo);
  $('#btn-seed-demo-settings')?.addEventListener('click', seedFullIsraeliDemo);

  // User Guide navigation & quick actions
  $('#btn-open-guide')?.addEventListener('click', () => navigateTo('guide'));
  $('#guide-btn-demo')?.addEventListener('click', seedFullIsraeliDemo);
  $('#guide-btn-vault')?.addEventListener('click', openVaultSetupModal);

  $$('[data-guide-nav]').forEach(btn => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.guideNav));
  });
  $$('[data-guide-action="vault"]').forEach(btn => {
    btn.addEventListener('click', openVaultSetupModal);
  });

  // ──────────────────────────────────────────────
  //  APP INITIALIZATION
  // ──────────────────────────────────────────────

  async function init() {
    try {
      await DB.init();
      await DB.requestPersistence();

      state.currency = await DB.getSetting('currency') || 'ILS';
      state.theme = await DB.getSetting('theme') || 'light';
      state.monthStartDay = await DB.getSetting('monthStartDay') || 1;
      state.dateMode = await DB.getSetting('dateMode') || 'transaction';
      state.costBasisMethod = await DB.getSetting('costBasisMethod') || 'FIFO';
      state.airGappedMode = Boolean(await DB.getSetting('airGappedMode'));
      state.boiRateUSD = await DB.getSetting('boiRateUSD') || '3.6500';
      state.boiRateEUR = await DB.getSetting('boiRateEUR') || '3.9500';
      state.currentCpiIndex = await DB.getSetting('currentCpiIndex') || '108.4';

      applyTheme(state.theme);
      await refreshCategories();

      const existingRules = await DB.getRules();
      if (existingRules.length === 0) {
        await seedDefaultRules();
      }

      showLockOverlayIfNeeded();
      if (!Vault.isConfigured() || Vault.isUnlocked()) {
        navigateTo('dashboard');
      }
    } catch (err) {
      console.error('Initialization error:', err);
    }
  }

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.theme === 'auto') applyTheme('auto');
  });

  init();
})();
