// ================= МОДУЛЬ «ФИНАНСЫ» (ЧЕРЕЗ ZALTHOOKS, БЕЗ ДВОЙНОГО УЧЁТА РЕИНВЕСТА) =================
const FIN_PCT_KEY = 'zalt_fin_pct_v1';
const FIN_ACTIONS = [
  'addFinanceEntry',
  'deleteFinanceEntry',
  'fixProfitSplit',
  'addSelfPayout',
  'deleteFinanceSplit',
  'syncSoldOrdersToFinance',
  'syncBatchesToFinance'
];

const FIN_SOURCES = ['Оборот', 'Подушка', 'Прочее', 'Прибыль'];
const FIN_WORKING_DEFAULT_CATS = ['Закуп', 'Карго', 'Упаковка'];

const FIN_CATEGORIES = {
  'Доход': [
    'Продажа',
    'Пополнение / Вложение',
    'Возврат от поставщика',
    'Кэшбэк / Бонус',
    'Прочий доход'
  ],
  'Расход': [
    'Закуп',
    'Карго',
    'Упаковка',
    'Доставка РФ',
    'Реклама / Авито',
    'Прочий расход'
  ]
};

let finPct = safeStorageGet(FIN_PCT_KEY, {
  reinvest: 50,
  self: 30,
  reserve: 15,
  other: 5
});

let lastSourceSelectSig = '';
let lastFilterCatSig = '';
let finTabNeedsRender = true;

function isFinanceTabActive() {
  if (typeof getActiveTab === 'function') return getActiveTab() === 'finance';
  const panel = $('tab-finance');
  return Boolean(panel && panel.classList.contains('active'));
}

function isSummaryObj(val) {
  return Boolean(val && typeof val === 'object' && typeof val.workingCapital === 'number');
}

function ensureFinanceState() {
  if (!Array.isArray(state.finance)) state.finance = [];
  if (!Array.isArray(state.financeSplits)) state.financeSplits = [];
}

function normFinRef(v) {
  return String(v || '').trim().toUpperCase();
}

function isInternalReinvestEntry(item) {
  if (!item) return false;
  const type = String(item.type || '').trim();
  const cat = String(item.category || '').trim();
  return type === 'Перевод' || cat === 'Реинвест';
}

function normalizeFinSource(type, rawSource, category) {
  if (type !== 'Расход') return '';
  const s = String(rawSource || '').trim();
  if (s === 'Прибыль') return 'Прибыль';
  if (s === 'Оборот' || s === 'Реинвест') return 'Оборот';
  if (s === 'Подушка' || s === 'Прочее') return s;
  return FIN_WORKING_DEFAULT_CATS.includes(String(category || '').trim()) ? 'Оборот' : 'Прибыль';
}

function getFinanceSummary() {
  ensureFinanceState();

  let incomeSales = 0;
  let capitalTopups = 0;
  let supplierRefunds = 0;
  let extraProfitIncome = 0;

  let spentWorking = 0;
  let spentReserve = 0;
  let spentOther = 0;
  let opExpenses = 0;

  state.finance.forEach(item => {
    const amt = Math.round(Number(item.amount) || 0);
    if (amt <= 0 || isInternalReinvestEntry(item)) return;

    const cat = String(item.category || '').trim();
    if (item.type === 'Доход') {
      if (cat === 'Продажа') incomeSales += amt;
      else if (cat === 'Пополнение / Вложение') capitalTopups += amt;
      else if (cat === 'Возврат от поставщика') supplierRefunds += amt;
      else extraProfitIncome += amt;
    } else if (item.type === 'Расход') {
      const src = normalizeFinSource(item.type, item.source, cat);
      if (src === 'Оборот') spentWorking += amt;
      else if (src === 'Подушка') spentReserve += amt;
      else if (src === 'Прочее') spentOther += amt;
      else opExpenses += amt;
    }
  });

  const income = Math.round(incomeSales + capitalTopups + supplierRefunds + extraProfitIncome);
  const spentFunds = Math.round(spentReserve + spentOther);
  const expense = Math.round(spentWorking + spentFunds + opExpenses);

  let ordersNetProfit = 0;
  let soldCogsReturn = 0;
  let ordersRevenue = 0;
  let soldQty = 0;

  (state.orders || []).forEach(o => {
    if (isSoldStatus(o.status)) {
      const qty = Math.max(1, Number(o.qty) || 1);
      ordersNetProfit += Number(o.profit) || 0;
      soldCogsReturn += (Number(o.unit_cost) || 0) * qty;
      ordersRevenue += (Number(o.sale_price) || 0) * qty;
      soldQty += qty;
    }
  });

  let fixedTotal = 0;
  let accruedReinvest = 0;
  let accruedSelf = 0;
  let accruedReserve = 0;
  let accruedOther = 0;
  let selfPaid = 0;

  state.financeSplits.forEach(sp => {
    if (sp.record_type === 'Выплата себе') {
      selfPaid += Number(sp.amount) || 0;
    } else {
      fixedTotal += Number(sp.amount) || 0;
      accruedReinvest += Number(sp.reinvest_rub) || 0;
      accruedSelf += Number(sp.self_rub) || 0;
      accruedReserve += Number(sp.reserve_rub) || 0;
      accruedOther += Number(sp.other_rub) || 0;
    }
  });

  const workingCapital = Math.round(
    capitalTopups + supplierRefunds + soldCogsReturn + accruedReinvest - spentWorking
  );
  const netProfit = Math.round(ordersNetProfit + extraProfitIncome - opExpenses);
  const unfixedProfit = Math.round(netProfit - fixedTotal);
  const balReserve = Math.round(accruedReserve - spentReserve);
  const balOther = Math.round(accruedOther - spentOther);
  const unpaidSelf = Math.round(accruedSelf - selfPaid);

  const loggedSaleRefs = {};
  const loggedBatchRefs = {};
  state.finance.forEach(f => {
    if (f.type === 'Доход' && f.category === 'Продажа' && f.ref_id) {
      loggedSaleRefs[normFinRef(f.ref_id)] = true;
    }
    if (f.type === 'Расход' && f.category === 'Закуп' && f.ref_id) {
      loggedBatchRefs[normFinRef(f.ref_id)] = true;
    }
  });

  let unsyncedSoldCount = 0;
  (state.orders || []).forEach(o => {
    const rev = Math.round((Number(o.sale_price) || 0) * (Number(o.qty) || 1));
    if (isSoldStatus(o.status) && rev > 0 && !loggedSaleRefs[normFinRef(o.order_id)]) {
      unsyncedSoldCount += 1;
    }
  });

  let unsyncedBatchesCount = 0;
  [...(state.batches || []), ...(state.rfBatches || [])].forEach(b => {
    const total = Math.round(Number(b.total_cost_rub) || 0);
    if (total > 0 && b.batch_id && !loggedBatchRefs[normFinRef(b.batch_id)]) {
      unsyncedBatchesCount += 1;
    }
  });

  return {
    workingCapital,
    capitalTopups: Math.round(capitalTopups),
    supplierRefunds: Math.round(supplierRefunds),
    soldCogsReturn: Math.round(soldCogsReturn),
    income,
    incomeSales: Math.round(incomeSales),
    extraProfitIncome: Math.round(extraProfitIncome),
    expense,
    spentWorking: Math.round(spentWorking),
    spentFunds,
    opExpenses: Math.round(opExpenses),
    ordersRevenue: Math.round(ordersRevenue),
    ordersNetProfit: Math.round(ordersNetProfit),
    soldQty,
    netProfit,
    fixedTotal: Math.round(fixedTotal),
    unfixedProfit,
    accruedReinvest: Math.round(accruedReinvest),
    accruedSelf: Math.round(accruedSelf),
    selfPaid: Math.round(selfPaid),
    unpaidSelf,
    accruedReserve: Math.round(accruedReserve),
    spentReserve: Math.round(spentReserve),
    balReserve,
    accruedOther: Math.round(accruedOther),
    spentOther: Math.round(spentOther),
    balOther,
    unsyncedSoldCount,
    unsyncedBatchesCount
  };
}

function buildDemoSaleComment(ord) {
  const qty = Math.max(1, Number(ord.qty) || 1);
  const colorPart = ord.color ? ` (${ord.color})` : '';
  return `Авто: ${ord.model}${colorPart}, ${ord.size} × ${qty} · чист. приб. ${Math.round(Number(ord.profit) || 0)} ₽`;
}

function demoUpsertAutoSale(ord) {
  ensureFinanceState();
  const qty = Math.max(1, Number(ord.qty) || 1);
  const revenue = Math.round((Number(ord.sale_price) || 0) * qty);
  const targetRef = normFinRef(ord.order_id);

  if (revenue <= 0) {
    demoRemoveAutoFinance(ord.order_id, 'Продажа');
    return;
  }

  const dateStr = new Date().toISOString().slice(0, 10);
  const comment = buildDemoSaleComment(ord);

  const existing = state.finance.find(
    f => f.type === 'Доход' && f.category === 'Продажа' && normFinRef(f.ref_id) === targetRef
  );
  if (existing) {
    existing.date = dateStr;
    existing.amount = revenue;
    existing.comment = comment;
    if (window._isOptimisticPass) existing._pending = true;
    return;
  }

  state.finance.unshift({
    entry_id: nextDemoId(state.finance, 'entry_id', 'FIN-', 4),
    date: dateStr,
    type: 'Доход',
    category: 'Продажа',
    ref_id: String(ord.order_id),
    amount: revenue,
    comment,
    created_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
    source: '',
    _pending: Boolean(window._isOptimisticPass)
  });
}

function demoUpsertAutoBatchExpense(batch, origin) {
  ensureFinanceState();
  const amount = Math.round(Number(batch.total_cost_rub) || 0);
  const targetRef = normFinRef(batch.batch_id);

  if (amount <= 0) {
    state.finance = state.finance.filter(
      f => !(f.type === 'Расход' && f.category === 'Закуп' && normFinRef(f.ref_id) === targetRef)
    );
    return;
  }

  const dateStr = String(batch.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const comment = `Авто (${origin}): ${batch.name || batch.batch_id} · ${batch.model || ''} (${batch.qty || 0} шт)`;

  const existing = state.finance.find(
    f => f.type === 'Расход' && f.category === 'Закуп' && normFinRef(f.ref_id) === targetRef
  );
  if (existing) {
    existing.date = dateStr;
    existing.amount = amount;
    existing.comment = comment;
    if (!existing.source) existing.source = 'Оборот';
    if (window._isOptimisticPass) existing._pending = true;
    return;
  }

  state.finance.unshift({
    entry_id: nextDemoId(state.finance, 'entry_id', 'FIN-', 4),
    date: dateStr,
    type: 'Расход',
    category: 'Закуп',
    ref_id: String(batch.batch_id),
    amount,
    comment,
    created_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
    source: 'Оборот',
    _pending: Boolean(window._isOptimisticPass)
  });
}

function demoRemoveAutoFinance(refId, category) {
  ensureFinanceState();
  const target = normFinRef(refId);
  if (!target) return;
  state.finance = state.finance.filter(
    f => !((f.type === 'Доход' || f.type === 'Перевод') && f.category === category && normFinRef(f.ref_id) === target)
  );
}

function demoRefreshSoldFinanceComments(onlyOrderIds = null) {
  ensureFinanceState();
  const filterSet = Array.isArray(onlyOrderIds) && onlyOrderIds.length > 0
    ? new Set(onlyOrderIds.map(normFinRef))
    : null;

  const soldById = {};
  (state.orders || []).forEach(o => {
    const idNorm = normFinRef(o.order_id);
    if (isSoldStatus(o.status) && (!filterSet || filterSet.has(idNorm))) {
      soldById[idNorm] = o;
    }
  });

  state.finance.forEach(f => {
    if (f.type === 'Доход' && f.category === 'Продажа' && f.ref_id) {
      const ord = soldById[normFinRef(f.ref_id)];
      if (ord) {
        f.comment = buildDemoSaleComment(ord);
        if (window._isOptimisticPass) f._pending = true;
      }
    }
  });
}

function runFinanceDemoAction(action, p, metaOut = {}) {
  ensureFinanceState();

  if (action === 'syncSoldOrdersToFinance') {
    let added = 0;
    (state.orders || []).forEach(o => {
      if (!isSoldStatus(o.status)) return;
      const target = normFinRef(o.order_id);
      const exists = state.finance.some(
        f => f.type === 'Доход' && f.category === 'Продажа' && normFinRef(f.ref_id) === target
      );
      if (!exists) {
        demoUpsertAutoSale(o);
        added += 1;
      }
    });
    demoRefreshSoldFinanceComments();
    return added > 0 ? `Подтянуто прошлых продаж: ${added}` : 'Все продажи уже есть в отчёте';
  }

  if (action === 'syncBatchesToFinance') {
    let added = 0;
    const syncList = (arr, origin) => {
      (arr || []).forEach(b => {
        const total = Math.round(Number(b.total_cost_rub) || 0);
        if (total <= 0) return;
        const target = normFinRef(b.batch_id);
        const exists = state.finance.some(
          f => f.type === 'Расход' && f.category === 'Закуп' && normFinRef(f.ref_id) === target
        );
        if (!exists) {
          demoUpsertAutoBatchExpense(b, origin);
          added += 1;
        }
      });
    };
    syncList(state.batches, 'Китай');
    syncList(state.rfBatches, 'РФ');
    return added > 0 ? `Подтянуто прошлых партий: ${added}` : 'Все партии уже учтены в расходах';
  }

  if (action === 'addFinanceEntry') {
    const type = String(p.type || '').trim();
    if (type !== 'Доход' && type !== 'Расход') throw new Error('Неверный тип операции');
    const amount = Math.round(Number(p.amount) || 0);
    if (amount <= 0) throw new Error('Сумма должна быть больше 0');

    const category = String(p.category || (type === 'Доход' ? 'Прочий доход' : 'Прочий расход')).trim();
    const source = normalizeFinSource(type, p.source, category);
    const id = nextDemoId(state.finance, 'entry_id', 'FIN-', 4);
    state.finance.unshift({
      entry_id: id,
      date: String(p.date || new Date().toISOString().slice(0, 10)).slice(0, 10),
      type,
      category,
      ref_id: String(p.ref_id || '').trim(),
      amount,
      comment: String(p.comment || '').trim(),
      created_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
      source,
      _pending: Boolean(window._isOptimisticPass)
    });
    metaOut.entryId = id;
    return source
      ? `${type} ${amount} ₽ (${category}, источник: ${source}) добавлен`
      : `${type} ${amount} ₽ (${category}) добавлен`;
  }

  if (action === 'deleteFinanceEntry') {
    const idx = state.finance.findIndex(x => normFinRef(x.entry_id) === normFinRef(p.entry_id));
    if (idx === -1) throw new Error('Запись не найдена');
    const row = state.finance[idx];
    if (isInternalReinvestEntry(row) && normFinRef(row.ref_id).startsWith('SPL-')) {
      throw new Error(`Перевод реинвеста ${row.ref_id} удаляется только через карточку «Сплит чистой прибыли»`);
    }
    state.finance.splice(idx, 1);
    return `Запись ${row.entry_id} удалена`;
  }

  if (action === 'fixProfitSplit') {
    const amount = Math.round(Number(p.amount) || 0);
    if (amount <= 0) throw new Error('Сумма для фиксации должна быть больше 0');

    const pR = Number(p.pct_reinvest) || 0;
    const pS = Number(p.pct_self) || 0;
    const pP = Number(p.pct_reserve) || 0;
    const pO = Number(p.pct_other) || 0;
    if (pR < 0 || pS < 0 || pP < 0 || pO < 0) {
      throw new Error('Проценты не могут быть отрицательными');
    }
    const sum = Math.round((pR + pS + pP + pO) * 100) / 100;
    if (sum !== 100) throw new Error(`Сумма процентов должна быть 100% (сейчас ${sum}%)`);

    const summary = getFinanceSummary();
    if (summary.unfixedProfit <= 0) throw new Error('Нет доступной чистой прибыли для фиксации');
    if (amount > summary.unfixedProfit) {
      throw new Error(`Нельзя зафиксировать больше чистой прибыли (доступно: ${summary.unfixedProfit} ₽)`);
    }

    const reinvestRub = Math.round(amount * pR / 100);
    const selfRub = Math.round(amount * pS / 100);
    const reserveRub = Math.round(amount * pP / 100);
    const otherRub = amount - reinvestRub - selfRub - reserveRub;

    const id = nextDemoId(state.financeSplits, 'split_id', 'SPL-', 4);
    const dateStr = String(p.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const comment = String(p.comment || '').trim();
    const ts = new Date().toISOString().slice(0, 16).replace('T', ' ');

    state.financeSplits.unshift({
      split_id: id,
      date: dateStr,
      record_type: 'Фиксация',
      amount,
      pct_reinvest: pR,
      pct_self: pS,
      pct_reserve: pP,
      pct_other: pO,
      reinvest_rub: reinvestRub,
      self_rub: selfRub,
      reserve_rub: reserveRub,
      other_rub: otherRub,
      comment,
      created_at: ts,
      _pending: Boolean(window._isOptimisticPass)
    });

    if (reinvestRub > 0) {
      state.finance.unshift({
        entry_id: nextDemoId(state.finance, 'entry_id', 'FIN-', 4),
        date: dateStr,
        type: 'Перевод',
        category: 'Реинвест',
        ref_id: id,
        amount: reinvestRub,
        comment: `Внутренний перевод → в оборот из ${id}${comment ? ' · ' + comment : ''}`,
        created_at: ts,
        source: '',
        _pending: Boolean(window._isOptimisticPass)
      });
    }

    metaOut.splitId = id;
    return reinvestRub > 0
      ? `Прибыль ${amount} ₽ зафиксирована (${id}), реинвест ${reinvestRub} ₽ переведён в оборот`
      : `Прибыль ${amount} ₽ зафиксирована (${id})`;
  }

  if (action === 'addSelfPayout') {
    const amount = Math.round(Number(p.amount) || 0);
    if (amount <= 0) throw new Error('Сумма выплаты должна быть больше 0');

    const summary = getFinanceSummary();
    if (summary.unpaidSelf <= 0) throw new Error('Нет невыплаченного остатка в фонде «Себе»');
    if (amount > summary.unpaidSelf) {
      throw new Error(`Нельзя выплатить больше доступного остатка (к выплате: ${summary.unpaidSelf} ₽)`);
    }

    const id = nextDemoId(state.financeSplits, 'split_id', 'PAY-', 4);
    state.financeSplits.unshift({
      split_id: id,
      date: String(p.date || new Date().toISOString().slice(0, 10)).slice(0, 10),
      record_type: 'Выплата себе',
      amount,
      pct_reinvest: 0,
      pct_self: 0,
      pct_reserve: 0,
      pct_other: 0,
      reinvest_rub: 0,
      self_rub: 0,
      reserve_rub: 0,
      other_rub: 0,
      comment: String(p.comment || '').trim(),
      created_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
      _pending: Boolean(window._isOptimisticPass)
    });
    metaOut.splitId = id;
    return `Выплата себе ${amount} ₽ отмечена (${id})`;
  }

  if (action === 'deleteFinanceSplit') {
    const idx = state.financeSplits.findIndex(x => normFinRef(x.split_id) === normFinRef(p.split_id));
    if (idx === -1) throw new Error('Запись не найдена');
    const removed = state.financeSplits[idx];
    if (removed.record_type !== 'Выплата себе') {
      demoRemoveAutoFinance(removed.split_id, 'Реинвест');
    }
    state.financeSplits.splice(idx, 1);
    return `Запись ${removed.split_id} удалена`;
  }
}

function populateEntryCategories(skipHint = false) {
  const type = $('fin-type').value;
  const sel = $('fin-category');
  const prev = sel.value;
  const cats = FIN_CATEGORIES[type] || FIN_CATEGORIES['Расход'];

  sel.innerHTML = cats.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  if (cats.includes(prev)) sel.value = prev;

  toggleSourceVisibility(true);
  autoSuggestSourceByCategory(skipHint);
}

function autoSuggestSourceByCategory(skipHint = false) {
  if ($('fin-type').value !== 'Расход') return;
  const cat = $('fin-category').value;
  const srcSel = $('fin-source');
  if (!srcSel) return;
  const suggested = FIN_WORKING_DEFAULT_CATS.includes(cat) ? 'Оборот' : 'Прибыль';
  if (Array.from(srcSel.options).some(o => o.value === suggested)) {
    srcSel.value = suggested;
  }
  if (!skipHint) updateSourceHint();
}

function toggleSourceVisibility(skipHint = false) {
  const isExpense = $('fin-type').value === 'Расход';
  $('fin-source-wrap').classList.toggle('hidden', !isExpense);
  $('fin-comment-wrap').classList.toggle('span-2', !isExpense);
  if (!skipHint) updateSourceHint();
}

function populateSourceSelect(summary, force = false) {
  const sel = $('fin-source');
  if (!sel) return false;
  if (document.activeElement === sel) return false;

  const sig = `${summary.workingCapital}|${summary.balReserve}|${summary.balOther}|${Math.max(0, summary.unfixedProfit)}`;
  if (!force && sig === lastSourceSelectSig && sel.options.length === FIN_SOURCES.length) {
    return false;
  }
  lastSourceSelectSig = sig;

  const prev = sel.value;
  sel.innerHTML = `
    <option value="Оборот">Оборот / Реинвест (${fmtRub(summary.workingCapital)})</option>
    <option value="Подушка">Подушка (${fmtRub(summary.balReserve)})</option>
    <option value="Прочее">Прочее (${fmtRub(summary.balOther)})</option>
    <option value="Прибыль">Из прибыли (операционные · к сплиту: ${fmtRub(Math.max(0, summary.unfixedProfit))})</option>
  `;
  if (FIN_SOURCES.includes(prev)) sel.value = prev;
  else {
    const cat = $('fin-category') ? $('fin-category').value : '';
    sel.value = FIN_WORKING_DEFAULT_CATS.includes(cat) ? 'Оборот' : 'Прибыль';
  }
  updateSourceHint(summary);
  return true;
}

function updateSourceHint(precomputedSummary) {
  const hint = $('fin-source-hint');
  if (!hint) return;
  const isExpense = $('fin-type').value === 'Расход';
  const src = $('fin-source').value;
  const amt = Math.round(Number($('fin-amount').value) || 0);

  if (!isExpense) {
    hint.classList.add('hidden');
    hint.textContent = '';
    return;
  }

  const s = isSummaryObj(precomputedSummary) ? precomputedSummary : getFinanceSummary();
  hint.classList.remove('hidden');

  if (src === 'Прибыль') {
    const afterProfit = s.unfixedProfit - amt;
    hint.style.color = afterProfit < 0 ? 'var(--red)' : 'var(--muted)';
    hint.textContent = amt > 0
      ? `Операционный расход: уменьшит чистую прибыль к сплиту (${fmtRub(s.unfixedProfit)} → ${fmtRub(afterProfit)}).`
      : `Операционный расход: уменьшит чистую прибыль (сейчас к сплиту: ${fmtRub(s.unfixedProfit)}).`;
    return;
  }

  const balMap = { 'Оборот': s.workingCapital, 'Подушка': s.balReserve, 'Прочее': s.balOther };
  const labelMap = { 'Оборот': 'Баланс оборотки', 'Подушка': 'Подушка', 'Прочее': 'Прочее' };
  const currentBal = balMap[src] ?? 0;
  const after = currentBal - amt;

  hint.style.color = (amt > 0 ? after < 0 : currentBal < 0) ? 'var(--red)' : 'var(--muted)';
  hint.textContent = amt > 0
    ? `«${labelMap[src]}»: сейчас ${fmtRub(currentBal)} → после списания останется ${fmtRub(after)} (на сплит прибыли не влияет).`
    : `«${labelMap[src]}»: сейчас ${fmtRub(currentBal)} (списание из фонда, не уменьшает чистую прибыль).`;
}

function populateFilterCategories(force = false) {
  const fType = $('fin-filter-type').value;
  const sel = $('fin-filter-cat');
  if (document.activeElement === sel) return;
  const prev = sel.value;

  const extraCats = [];
  const known = [...FIN_CATEGORIES['Доход'], ...FIN_CATEGORIES['Расход']];
  ensureFinanceState();
  state.finance.forEach(item => {
    const c = String(item.category || '').trim();
    if (!c || c === 'Реинвест' || fType === 'Перевод') return;
    if (fType && item.type !== fType) return;
    if (!known.includes(c) && !extraCats.includes(c)) extraCats.push(c);
  });

  const sig = `${fType}||${extraCats.join('\u0001')}`;
  if (!force && sig === lastFilterCatSig && sel.options.length > 1) {
    return;
  }
  lastFilterCatSig = sig;

  let html = '<option value="">Все категории</option>';
  if (fType === 'Перевод') {
    html += '<option value="Реинвест">Реинвест (в оборот)</option>';
  } else if (fType === 'Доход' || fType === 'Расход') {
    html += [...FIN_CATEGORIES[fType], ...extraCats].map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  } else {
    html += `<optgroup label="Доходы">${FIN_CATEGORIES['Доход'].map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</optgroup>`;
    html += `<optgroup label="Расходы">${FIN_CATEGORIES['Расход'].map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</optgroup>`;
    html += '<optgroup label="Внутренние переводы"><option value="Реинвест">Реинвест (в оборот)</option></optgroup>';
    if (extraCats.length) {
      html += `<optgroup label="Другое">${extraCats.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</optgroup>`;
    }
  }

  sel.innerHTML = html;
  const options = Array.from(sel.options).map(o => o.value);
  sel.value = options.includes(prev) ? prev : '';
}

function readSplitPercents() {
  return {
    reinvest: Math.max(0, Number($('fin-pct-reinvest').value) || 0),
    self: Math.max(0, Number($('fin-pct-self').value) || 0),
    reserve: Math.max(0, Number($('fin-pct-reserve').value) || 0),
    other: Math.max(0, Number($('fin-pct-other').value) || 0)
  };
}

function updateSplitPreview(precomputedSummary) {
  const pct = readSplitPercents();
  const sum = Math.round((pct.reinvest + pct.self + pct.reserve + pct.other) * 100) / 100;
  const isValidSum = sum === 100;

  const badge = $('fin-pct-sum-badge');
  badge.textContent = `Сумма: ${sum}%`;
  badge.className = `badge ${isValidSum ? 'st-ok' : 'st-out'}`;

  const summary = isSummaryObj(precomputedSummary) ? precomputedSummary : getFinanceSummary();
  const maxAvail = Math.max(0, summary.unfixedProfit);
  const amount = Math.round(Number($('fin-fix-amount').value) || 0);
  const fixBtn = $('btn-fin-fix');

  if (fixBtn) fixBtn.disabled = !isValidSum || maxAvail <= 0 || amount <= 0 || amount > maxAvail;

  if (!isValidSum) {
    $('fin-split-preview').textContent = `Сумма процентов должна быть 100% (сейчас ${sum}%)`;
    return;
  }
  if (maxAvail <= 0) {
    $('fin-split-preview').textContent = 'Нет новой чистой прибыли к фиксации';
    return;
  }
  if (amount <= 0) {
    $('fin-split-preview').textContent = `Доступно чистой прибыли к фиксации: ${fmtRub(maxAvail)}`;
    return;
  }
  if (amount > maxAvail) {
    $('fin-split-preview').textContent = `Превышает доступную чистую прибыль (макс. ${fmtRub(maxAvail)})`;
    return;
  }

  const rRub = Math.round(amount * pct.reinvest / 100);
  const sRub = Math.round(amount * pct.self / 100);
  const pRub = Math.round(amount * pct.reserve / 100);
  const oRub = amount - rRub - sRub - pRub;

  $('fin-split-preview').textContent =
    `Реинвест (→ оборот): ${fmtRub(rRub)} · Себе: ${fmtRub(sRub)} · Подушка: ${fmtRub(pRub)} · Прочее: ${fmtRub(oRub)}`;
}

function updatePayoutButtonState(precomputedSummary) {
  const payBtn = $('btn-fin-payout');
  const payInp = $('fin-payout-amount');
  const hint = $('fin-payout-hint');
  if (!payBtn || !payInp) return;

  const s = isSummaryObj(precomputedSummary) ? precomputedSummary : getFinanceSummary();
  const maxUnpaid = Math.max(0, s.unpaidSelf);
  const amount = Math.round(Number(payInp.value) || 0);

  if (maxUnpaid > 0) payInp.max = maxUnpaid;
  else payInp.removeAttribute('max');

  payBtn.disabled = maxUnpaid <= 0 || amount <= 0 || amount > maxUnpaid;

  if (hint) {
    if (maxUnpaid <= 0) {
      hint.classList.remove('hidden');
      hint.style.color = 'var(--muted)';
      hint.textContent = 'Невыплаченного остатка нет — сначала зафиксируйте сплит прибыли.';
    } else if (amount > maxUnpaid) {
      hint.classList.remove('hidden');
      hint.style.color = 'var(--red)';
      hint.textContent = `Сумма превышает доступный остаток к выплате (${fmtRub(maxUnpaid)}).`;
    } else {
      hint.classList.add('hidden');
      hint.textContent = '';
    }
  }
}

function setSignedValue(elId, val) {
  const el = $(elId);
  if (!el) return;
  el.textContent = fmtRub(val);
  el.classList.toggle('fin-neg', val < 0);
}

function renderFinance(opts = {}) {
  const s = getFinanceSummary();

  // Синхронизируем KPI оборотки и чистой прибыли на Дашборде с единым расчётом финансов
  if ($('kpi-working-capital')) {
    setSignedValue('kpi-working-capital', s.workingCapital);
    $('kpi-working-sub').textContent = `Реинвест: ${fmtRub(s.accruedReinvest)} · Продано: ${s.soldQty} шт (${fmtRub(s.ordersRevenue)})`;
  }
  if ($('kpi-profit')) {
    setSignedValue('kpi-profit', s.netProfit);
    if ($('kpi-profit-sub')) {
      if (s.opExpenses > 0 || s.extraProfitIncome > 0) {
        const parts = [`С продаж: ${fmtRub(s.ordersNetProfit)}`];
        if (s.extraProfitIncome > 0) parts.push(`+ Проч.: ${fmtRub(s.extraProfitIncome)}`);
        if (s.opExpenses > 0) parts.push(`− Опер.: ${fmtRub(s.opExpenses)}`);
        $('kpi-profit-sub').textContent = parts.join(' ');
      } else {
        $('kpi-profit-sub').textContent = `Продано: ${s.soldQty} шт · Выручка: ${fmtRub(s.ordersRevenue)}`;
      }
    }
  }

  if (!$('tab-finance')) return;

  // Если вкладка «Финансы» сейчас скрыта — не пересобираем DOM и селекты впустую, отложим до её открытия
  if (!isFinanceTabActive() && !opts.forceFinanceRender) {
    finTabNeedsRender = true;
    return;
  }
  finTabNeedsRender = false;

  setSignedValue('fin-kpi-working', s.workingCapital);
  $('fin-kpi-working-sub').textContent =
    `Влож./возвр.: ${fmtRub(s.capitalTopups + s.supplierRefunds)} · Себ.: ${fmtRub(s.soldCogsReturn)} · Реинв.: ${fmtRub(s.accruedReinvest)} − ${fmtRub(s.spentWorking)}`;

  $('fin-kpi-income').textContent = fmtRub(s.income);
  $('fin-kpi-income-sub').textContent =
    `Продажи: ${fmtRub(s.incomeSales)} · Вложения: ${fmtRub(s.capitalTopups)}${s.supplierRefunds + s.extraProfitIncome > 0 ? ' · Проч.: ' + fmtRub(s.supplierRefunds + s.extraProfitIncome) : ''}`;

  $('fin-kpi-expense').textContent = fmtRub(s.expense);
  $('fin-kpi-expense-sub').textContent =
    `Оборот: ${fmtRub(s.spentWorking)} · Фонды: ${fmtRub(s.spentFunds)} · Опер.: ${fmtRub(s.opExpenses)}`;

  setSignedValue('fin-kpi-profit', s.netProfit);
  $('fin-kpi-unfixed').textContent =
    `С продаж: ${fmtRub(s.ordersNetProfit)} − Опер.: ${fmtRub(s.opExpenses)} · К сплиту: ${fmtRub(Math.max(0, s.unfixedProfit))}`;

  $('fin-bal-reinvest').textContent = fmtRub(s.accruedReinvest);
  $('fin-bal-reinvest-sub').textContent = 'Переведено в баланс оборотки';

  setSignedValue('fin-bal-reserve', s.balReserve);
  $('fin-bal-reserve-sub').textContent = `Начислено: ${fmtRub(s.accruedReserve)} · Потрачено: ${fmtRub(s.spentReserve)}`;

  setSignedValue('fin-bal-other', s.balOther);
  $('fin-bal-other-sub').textContent = `Начислено: ${fmtRub(s.accruedOther)} · Потрачено: ${fmtRub(s.spentOther)}`;

  $('fin-self-accrued').textContent = fmtRub(s.accruedSelf);
  $('fin-self-paid').textContent = fmtRub(s.selfPaid);
  setSignedValue('fin-self-unpaid', s.unpaidSelf);

  const selfBadge = $('fin-self-badge');
  selfBadge.textContent = `К выплате: ${fmtRub(s.unpaidSelf)}`;
  selfBadge.className = `badge ${s.unpaidSelf > 0 ? 'st-ok' : (s.unpaidSelf < 0 ? 'st-out' : 'st-gray')}`;

  const fillBtn = $('btn-fin-fill-unpaid');
  if (fillBtn) fillBtn.disabled = s.unpaidSelf <= 0;

  populateSourceSelect(s, Boolean(opts.forceSelectRefresh));

  const syncBatchesBtn = $('btn-fin-sync-batches');
  if (syncBatchesBtn) {
    syncBatchesBtn.classList.toggle('hidden', s.unsyncedBatchesCount === 0);
    syncBatchesBtn.textContent = `↻ Подтянуть партии (${s.unsyncedBatchesCount})`;
  }
  const syncSalesBtn = $('btn-fin-sync-sales');
  if (syncSalesBtn) {
    syncSalesBtn.classList.toggle('hidden', s.unsyncedSoldCount === 0);
    syncSalesBtn.textContent = `↻ Подтянуть продажи (${s.unsyncedSoldCount})`;
  }

  const fixInp = $('fin-fix-amount');
  if (s.unfixedProfit > 0) fixInp.max = s.unfixedProfit;
  else fixInp.removeAttribute('max');
  if (document.activeElement !== fixInp) {
    fixInp.value = s.unfixedProfit > 0 ? s.unfixedProfit : '';
  }

  const payInp = $('fin-payout-amount');
  if (document.activeElement !== payInp) {
    payInp.placeholder = s.unpaidSelf > 0 ? `Доступно: ${s.unpaidSelf} ₽` : 'Нет остатка';
  }

  populateFilterCategories(Boolean(opts.forceSelectRefresh));
  updateSplitPreview(s);
  updatePayoutButtonState(s);
  renderFinanceSplitsAndPayoutsHistory();
  renderFinanceTable();
}

function renderFinanceSplitsAndPayoutsHistory() {
  ensureFinanceState();
  const splits = state.financeSplits.filter(sp => sp.record_type !== 'Выплата себе').slice(0, 6);
  const payouts = state.financeSplits.filter(sp => sp.record_type === 'Выплата себе').slice(0, 6);

  $('fin-splits-history').innerHTML = splits.length
    ? splits.map(sp => {
      const dateTxt = String(sp.date || '').slice(0, 10);
      return `
        <div class="fin-split-item${sp._pending ? ' pending-card' : ''}">
          <span>
            <span class="muted">${esc(dateTxt)}</span> · <b>${fmtRub(sp.amount)}</b> ${sp._pending ? '<span class="pending-badge">⏳</span>' : ''}
            <span class="muted">→ Оборот ${fmtRub(sp.reinvest_rub)} / Себе ${fmtRub(sp.self_rub)} / Подушка ${fmtRub(sp.reserve_rub)} / Прочее ${fmtRub(sp.other_rub)}${sp.comment ? ' · ' + esc(sp.comment) : ''}</span>
          </span>
          <button type="button" class="btn-icon-del" title="Удалить фиксацию" ${sp._pending ? 'disabled' : ''} onclick="deleteFinanceSplit('${esc(sp.split_id)}')">🗑️</button>
        </div>
      `;
    }).join('')
    : '<p class="muted" style="margin:4px 0 0;">Фиксаций прибыли пока не было.</p>';

  $('fin-payouts-history').innerHTML = payouts.length
    ? payouts.map(sp => {
      const dateTxt = String(sp.date || '').slice(0, 10);
      return `
        <div class="fin-split-item${sp._pending ? ' pending-card' : ''}">
          <span>
            <span class="muted">${esc(dateTxt)}</span> · <b>${fmtRub(sp.amount)}</b> ${sp._pending ? '<span class="pending-badge">⏳</span>' : ''}${sp.comment ? ' · <span class="muted">' + esc(sp.comment) + '</span>' : ''}
          </span>
          <button type="button" class="btn-icon-del" title="Удалить выплату" ${sp._pending ? 'disabled' : ''} onclick="deleteFinanceSplit('${esc(sp.split_id)}')">🗑️</button>
        </div>
      `;
    }).join('')
    : '<p class="muted" style="margin:4px 0 0;">Выплат себе пока не было.</p>';
}

function sourceBadgeHtml(item) {
  if (isInternalReinvestEntry(item)) {
    return '<span class="badge st-blue">→ В оборот</span>';
  }
  if (item.type !== 'Расход') return '<span class="muted">—</span>';

  const src = normalizeFinSource(item.type, item.source, item.category);
  const clsMap = {
    'Оборот': 'st-blue',
    'Подушка': 'st-pack',
    'Прочее': 'st-low',
    'Прибыль': 'st-gray'
  };
  const label = src === 'Прибыль' ? 'Из прибыли' : src;
  return `<span class="badge ${clsMap[src] || 'st-gray'}">${esc(label)}</span>`;
}

function renderFinanceTable() {
  ensureFinanceState();
  const fType = $('fin-filter-type').value;
  const fCat = $('fin-filter-cat').value;
  const fSrc = $('fin-filter-source') ? $('fin-filter-source').value : '';

  const list = state.finance.filter(item => {
    const isTransfer = isInternalReinvestEntry(item);
    const visualType = isTransfer ? 'Перевод' : item.type;

    if (fType && visualType !== fType) return false;
    if (fCat && item.category !== fCat) return false;
    if (fSrc) {
      if (isTransfer || item.type !== 'Расход') return false;
      const src = normalizeFinSource(item.type, item.source, item.category);
      if (src !== fSrc) return false;
    }
    return true;
  });

  $('fin-table-body').innerHTML = list.length
    ? list.map(item => {
      const isTransfer = isInternalReinvestEntry(item);
      const isInc = !isTransfer && item.type === 'Доход';
      const dateTxt = String(item.date || '').slice(0, 10);

      const typeBadge = isTransfer
        ? '<span class="badge st-blue">⇄ Перевод</span>'
        : `<span class="badge ${isInc ? 'st-ok' : 'st-out'}">${esc(item.type)}</span>`;

      const amountHtml = isTransfer
        ? `<b class="fin-transfer">⇄ ${fmtRub(item.amount)}</b>`
        : `<b class="${isInc ? 'fin-pos' : 'fin-neg'}">${isInc ? '+' : '−'}${fmtRub(item.amount)}</b>`;

      const isLinkedSplitTransfer = isTransfer && normFinRef(item.ref_id).startsWith('SPL-');
      const actionCell = isLinkedSplitTransfer
        ? `<span class="muted" title="Удаляется вместе со сплитом ${esc(item.ref_id)}" style="font-size:12px;">🔒</span>`
        : `<button type="button" class="btn-icon-del" title="Удалить запись" ${item._pending ? 'disabled' : ''} onclick="deleteFinanceEntry('${esc(item.entry_id)}')">🗑️</button>`;

      const rowCls = item._pending ? 'pending-row' : (isTransfer ? 'fin-row-transfer' : '');

      return `
        <tr class="${rowCls}">
          <td>${esc(dateTxt)} ${item._pending ? '<span class="pending-badge">⏳</span>' : ''}</td>
          <td>${typeBadge}</td>
          <td>${esc(item.category)}</td>
          <td>${sourceBadgeHtml(item)}</td>
          <td>${item.ref_id ? `<span class="unit-tag">${esc(item.ref_id)}</span>` : '<span class="muted">—</span>'}</td>
          <td>${amountHtml}</td>
          <td class="muted">${esc(item.comment || '—')}</td>
          <td>${actionCell}</td>
        </tr>
      `;
    }).join('')
    : '<tr><td colspan="8" class="muted">Записей пока нет</td></tr>';
}

function deleteFinanceEntry(entryId) {
  const row = state.finance.find(x => normFinRef(x.entry_id) === normFinRef(entryId));
  if (row && row._pending) {
    toast('Дождитесь сохранения записи в таблице');
    return;
  }
  const actualId = row ? row.entry_id : entryId;
  openConfirmModal({
    title: `Удалить запись ${actualId}?`,
    message: row
      ? `${row.type} · ${row.category} · ${fmtRub(row.amount)}. Балансы пересчитаются автоматически.`
      : 'Финансовая запись будет удалена, балансы пересчитаются автоматически.',
    confirmText: 'Удалить',
    danger: true,
    onConfirm: () => sendAction('deleteFinanceEntry', { entry_id: actualId })
  });
}

function deleteFinanceSplit(splitId) {
  const row = state.financeSplits.find(x => normFinRef(x.split_id) === normFinRef(splitId));
  if (row && row._pending) {
    toast('Дождитесь сохранения записи в таблице');
    return;
  }
  const actualId = row ? row.split_id : splitId;
  const isPayout = row && row.record_type === 'Выплата себе';
  openConfirmModal({
    title: `Удалить ${isPayout ? 'выплату' : 'фиксацию'} ${actualId}?`,
    message: isPayout
      ? `Выплата себе на сумму ${fmtRub(row.amount)} будет удалена и вернётся в остаток «К выплате».`
      : 'Если это фиксация сплита, связанный перевод реинвеста в оборот тоже откатится.',
    confirmText: 'Удалить',
    danger: true,
    onConfirm: () => sendAction('deleteFinanceSplit', { split_id: actualId })
  });
}

// ================= БЕЗОПАСНАЯ РЕГИСТРАЦИЯ В ZALTHOOKS (БЕЗ ПРИВЯЗКИ К ИНДЕКСУ [0]) =================
function onBeforeCoreAction(action, p) {
  if (action === 'changeOrderStatus' || action === 'deleteOrder') {
    const found = (state.orders || []).find(o => normFinRef(o.order_id) === normFinRef(p.order_id));
    return found ? { ...found } : null;
  }
  return null;
}

function onAfterCoreAction(action, p, prevOrd, actionMeta = {}) {
  if (action === 'addBatch' || action === 'editBatch') {
    const targetId = actionMeta.batchId || (p && p.batch_id) || '';
    const b = targetId
      ? (state.batches || []).find(x => normFinRef(x.batch_id) === normFinRef(targetId))
      : null;
    if (b) demoUpsertAutoBatchExpense(b, 'Китай');

    const updatedIds = Array.isArray(actionMeta.updatedSoldOrderIds) ? actionMeta.updatedSoldOrderIds : [];
    if (updatedIds.length > 0) {
      demoRefreshSoldFinanceComments(updatedIds);
    } else if (action === 'editBatch' && p && p.update_orders) {
      demoRefreshSoldFinanceComments();
    }
  } else if (action === 'addRfBatch' || action === 'editRfBatch') {
    const targetId = actionMeta.batchId || (p && p.batch_id) || '';
    const b = targetId
      ? (state.rfBatches || []).find(x => normFinRef(x.batch_id) === normFinRef(targetId))
      : null;
    if (b) demoUpsertAutoBatchExpense(b, 'РФ');

    const updatedIds = Array.isArray(actionMeta.updatedSoldOrderIds) ? actionMeta.updatedSoldOrderIds : [];
    if (updatedIds.length > 0) {
      demoRefreshSoldFinanceComments(updatedIds);
    } else if (action === 'editRfBatch' && p && p.update_orders) {
      demoRefreshSoldFinanceComments();
    }
  } else if (action === 'createOrder') {
    const targetOrderId = actionMeta.orderId || '';
    const created = targetOrderId
      ? (state.orders || []).find(o => normFinRef(o.order_id) === normFinRef(targetOrderId))
      : null;
    if (created && isSoldStatus(created.status)) {
      demoUpsertAutoSale(created);
    }
  } else if (action === 'changeOrderStatus') {
    const targetOrderId = actionMeta.orderId || (p && p.order_id) || '';
    const updated = (state.orders || []).find(o => normFinRef(o.order_id) === normFinRef(targetOrderId));
    if (updated && isSoldStatus(updated.status)) {
      demoUpsertAutoSale(updated);
    } else if (prevOrd && isSoldStatus(prevOrd.status)) {
      demoRemoveAutoFinance(prevOrd.order_id, 'Продажа');
    }
  } else if (action === 'deleteOrder') {
    if (prevOrd && isSoldStatus(prevOrd.status)) {
      demoRemoveAutoFinance(prevOrd.order_id, 'Продажа');
    }
  }
}

function onFinanceTabChange(tabName) {
  if (tabName === 'finance' && (finTabNeedsRender || !lastSourceSelectSig)) {
    renderFinance({ forceFinanceRender: true, forceSelectRefresh: !lastSourceSelectSig });
  }
}

function onFinanceServerPatch(_targetState, patch) {
  if (patch && patch.type && patch.type !== 'updateOrderCode') {
    finTabNeedsRender = true;
    lastSourceSelectSig = '';
    lastFilterCatSig = '';
  }
}

ZaltHooks.registerModule('finance', {
  actions: FIN_ACTIONS,
  handleAction: runFinanceDemoAction,
  onRender: renderFinance,
  onTabChange: onFinanceTabChange,
  onServerPatch: onFinanceServerPatch,
  onBusy: () => {
    if (!isFinanceTabActive()) return;
    const s = getFinanceSummary();
    updateSplitPreview(s);
    updatePayoutButtonState(s);
  },
  beforeAction: onBeforeCoreAction,
  afterAction: onAfterCoreAction
});

function initFinanceModule() {
  if (window._financeModuleInited) return;
  window._financeModuleInited = true;

  $('fin-date').value = new Date().toISOString().slice(0, 10);

  $('fin-pct-reinvest').value = finPct.reinvest ?? 50;
  $('fin-pct-self').value = finPct.self ?? 30;
  $('fin-pct-reserve').value = finPct.reserve ?? 15;
  $('fin-pct-other').value = finPct.other ?? 5;

  populateEntryCategories(true);
  $('fin-type').addEventListener('change', () => populateEntryCategories(false));
  $('fin-category').addEventListener('change', () => autoSuggestSourceByCategory(false));
  $('fin-source').addEventListener('change', () => updateSourceHint());
  $('fin-amount').addEventListener('input', () => updateSourceHint());

  ['fin-pct-reinvest', 'fin-pct-self', 'fin-pct-reserve', 'fin-pct-other'].forEach(id => {
    $(id).addEventListener('input', () => {
      finPct = readSplitPercents();
      safeStorageSet(FIN_PCT_KEY, finPct);
      updateSplitPreview();
    });
  });

  $('fin-fix-amount').addEventListener('input', () => updateSplitPreview());
  $('fin-payout-amount').addEventListener('input', () => updatePayoutButtonState());

  $('fin-filter-type').addEventListener('change', () => {
    populateFilterCategories(true);
    renderFinanceTable();
  });
  $('fin-filter-cat').addEventListener('change', renderFinanceTable);
  $('fin-filter-source').addEventListener('change', renderFinanceTable);

  $('btn-fin-sync-sales').addEventListener('click', () => sendAction('syncSoldOrdersToFinance', {}));
  $('btn-fin-sync-batches').addEventListener('click', () => sendAction('syncBatchesToFinance', {}));

  $('btn-fin-fill-unpaid').addEventListener('click', () => {
    const s = getFinanceSummary();
    if (s.unpaidSelf > 0) {
      $('fin-payout-amount').value = s.unpaidSelf;
      updatePayoutButtonState(s);
      $('fin-payout-amount').focus();
    }
  });

  $('fin-entry-form').addEventListener('submit', e => {
    e.preventDefault();
    const type = $('fin-type').value;
    const amount = Math.round(Number($('fin-amount').value) || 0);
    if (amount <= 0) {
      toast('Введите сумму больше 0');
      return;
    }
    const ok = sendAction('addFinanceEntry', {
      date: $('fin-date').value,
      type,
      category: $('fin-category').value,
      source: type === 'Расход' ? $('fin-source').value : '',
      ref_id: $('fin-ref').value.trim(),
      amount,
      comment: $('fin-comment').value.trim()
    });
    if (ok) {
      $('fin-amount').value = '';
      $('fin-ref').value = '';
      $('fin-comment').value = '';
      updateSourceHint();
    }
  });

  $('fin-split-form').addEventListener('submit', e => {
    e.preventDefault();
    const pct = readSplitPercents();
    const sum = Math.round((pct.reinvest + pct.self + pct.reserve + pct.other) * 100) / 100;
    if (sum !== 100) {
      toast(`Сумма процентов должна быть 100% (сейчас ${sum}%)`);
      return;
    }
    const summary = getFinanceSummary();
    const amount = Math.round(Number($('fin-fix-amount').value) || 0);
    if (amount <= 0) {
      toast('Укажите сумму чистой прибыли больше 0 ₽');
      return;
    }
    if (amount > summary.unfixedProfit) {
      toast(`Доступно к фиксации только ${fmtRub(Math.max(0, summary.unfixedProfit))} чистой прибыли`);
      return;
    }
    const ok = sendAction('fixProfitSplit', {
      date: new Date().toISOString().slice(0, 10),
      amount,
      pct_reinvest: pct.reinvest,
      pct_self: pct.self,
      pct_reserve: pct.reserve,
      pct_other: pct.other,
      comment: $('fin-fix-comment').value.trim()
    });
    if (ok) $('fin-fix-comment').value = '';
  });

  $('fin-payout-form').addEventListener('submit', e => {
    e.preventDefault();
    const summary = getFinanceSummary();
    const amount = Math.round(Number($('fin-payout-amount').value) || 0);
    if (amount <= 0) {
      toast('Укажите сумму выплаты больше 0 ₽');
      return;
    }
    if (summary.unpaidSelf <= 0 || amount > summary.unpaidSelf) {
      toast(`Доступно к выплате: ${fmtRub(Math.max(0, summary.unpaidSelf))}`);
      return;
    }
    const ok = sendAction('addSelfPayout', {
      date: new Date().toISOString().slice(0, 10),
      amount,
      comment: $('fin-payout-comment').value.trim()
    });
    if (ok) {
      $('fin-payout-amount').value = '';
      $('fin-payout-comment').value = '';
      updatePayoutButtonState();
    }
  });

  // Не дублируем рендер до первичной загрузки loadData()
  if (window._zaltInitialLoadDone) {
    renderFinance({ forceSelectRefresh: true });
  }
}

initFinanceModule();