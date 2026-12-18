// ================= ХРАНИЛИЩЕ НАСТРОЕК =================
const CFG_KEY = 'resell_cfg_v1';
const DEMO_KEY = 'resell_demo_data_v1';

let config = JSON.parse(localStorage.getItem(CFG_KEY) || '{"url":"","key":""}');
let state = { batches: [], rfBatches: [], inventory: [], orders: [], logs: [] };
let isBusy = false;

const ARCHIVE_STATUSES = ['Отменён', 'Возвращён', 'Отмена / Возврат'];

const DEMO_INITIAL = {
  batches: [
    {
      batch_id: 'B-001', date: '2026-12-15', name: 'Тестовая партия #1',
      model: 'Zip-худи Adidas Vintage', color: 'Чёрный', size_breakdown: 'M:2, L:3',
      qty: 5, price_cny: 120, cny_rate: 13.5, cargo_cost: 25, cargo_currency: 'USD',
      usd_rate: 95, rf_delivery: 625, total_cost_rub: 11100, unit_cost_rub: 2220, note: '1688 тест'
    }
  ],
  rfBatches: [],
  inventory: [
    { sku: 'SKU-001', model: 'Zip-худи Adidas Vintage', color: 'Чёрный', size: 'M', received_total: 2, in_delivery: 0, available: 2, sold: 0, unit_cost: 2220, last_batch_id: 'B-001' },
    { sku: 'SKU-002', model: 'Zip-худи Adidas Vintage', color: 'Чёрный', size: 'L', received_total: 3, in_delivery: 1, available: 2, sold: 0, unit_cost: 2220, last_batch_id: 'B-001' }
  ],
  orders: [
    {
      order_id: 'ORD-0001', date: '2026-12-16 14:20', sku: 'SKU-002',
      model: 'Zip-худи Adidas Vintage', color: 'Чёрный', size: 'L', qty: 1,
      sale_price: 4200, unit_cost: 2220, profit: 0, status: 'В доставке',
      avito_url: 'https://www.avito.ru/', note: 'Авито Доставка (Яндекс)', updated_at: '2026-12-16 14:25'
    }
  ],
  logs: []
};

// ================= ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ =================
const $ = id => document.getElementById(id);
const fmtRub = n => Math.round(Number(n) || 0).toLocaleString('ru-RU') + ' ₽';

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, m => ({
    '&': '&' + 'amp;',
    '<': '&' + 'lt;',
    '>': '&' + 'gt;',
    '"': '&' + 'quot;',
    "'": '&' + '#39;'
  }[m]));
}

function normalizeAvitoUrl(val) {
  const raw = String(val || '').trim();
  if (!raw) return '';
  // Если уже полная ссылка — оставляем как есть
  if (/^https?:\/\//i.test(raw)) return raw;
  // Если ссылка без https:// (например, avito.ru/orders/...)
  if (/^(www\.)?avito\.ru\//i.test(raw)) return 'https://' + raw;
  // Если просто номер заказа (включая №, #, пробелы или дефисы)
  const cleaned = raw.replace(/[№#\s\-]/g, '');
  if (/^\d{5,}$/.test(cleaned)) {
    return `https://www.avito.ru/orders/${cleaned}?source=orders_list`;
  }
  // Если скопировали фразу с телефона вроде "Заказ № 70000000575621035"
  const matchOrder = raw.match(/\b(\d{9,})\b/);
  if (matchOrder) {
    return `https://www.avito.ru/orders/${matchOrder[1]}?source=orders_list`;
  }
  return raw;
}

function safeUrl(url) {
  const normalized = normalizeAvitoUrl(url);
  if (!normalized) return '';
  return /^https?:\/\//i.test(normalized) ? normalized : '';
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 3400);
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tabName));
}

function skuKey(model, color, size) {
  return [
    String(model || '').trim().toLowerCase(),
    String(color || '').trim().toLowerCase(),
    String(size || '').trim().toUpperCase()
  ].join('||');
}

function parseChinaSizes(str) {
  const res = [];
  String(str || '').split(',').forEach(part => {
    const m = part.trim().match(/^([^:]+):\s*(\d+)$/);
    if (m) {
      const qty = parseInt(m[2], 10) || 0;
      if (qty > 0) res.push({ size: m[1].trim().toUpperCase(), qty });
    }
  });
  return res;
}

function parseRfItems(str) {
  const res = [];
  String(str || '').split(',').forEach(part => {
    const m = part.trim().match(/^([^:]+):\s*(\d+)\s*[×xX*]\s*([\d.]+)/);
    if (m) {
      const qty = parseInt(m[2], 10) || 0;
      const price = parseFloat(m[3]) || 0;
      if (qty > 0) res.push({ size: m[1].trim().toUpperCase(), qty, price });
    }
  });
  return res;
}

function nextDemoId(list, field, prefix, padLen) {
  let maxNum = 0;
  (list || []).forEach(item => {
    const s = String(item[field] || '');
    if (s.startsWith(prefix)) {
      const n = parseInt(s.slice(prefix.length), 10);
      if (!isNaN(n) && n > maxNum) maxNum = n;
    }
  });
  return prefix + String(maxNum + 1).padStart(padLen, '0');
}

// ================= API СЛОЙ (GOOGLE SHEETS ИЛИ ДЕМО) =================
function isLiveMode() {
  return Boolean(config.url && config.url.trim());
}

function updateBadge() {
  const b = $('connection-badge');
  if (isLiveMode()) {
    b.textContent = 'Google Таблица';
    b.className = 'badge badge-live';
  } else {
    b.textContent = 'Демо-режим';
    b.className = 'badge badge-demo';
  }
}

async function loadData() {
  updateBadge();
  if (!isLiveMode()) {
    const saved = localStorage.getItem(DEMO_KEY);
    state = saved ? JSON.parse(saved) : structuredClone(DEMO_INITIAL);
    if (!state.rfBatches) state.rfBatches = [];
    localStorage.setItem(DEMO_KEY, JSON.stringify(state));
    renderAll();
    return;
  }

  try {
    setBusy(true);
    const url = `${config.url}?key=${encodeURIComponent(config.key)}`;
    const res = await fetch(url);
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Ошибка загрузки');
    state = json.data;
    if (!state.rfBatches) state.rfBatches = [];
    renderAll();
  } catch (err) {
    toast('Ошибка связи с таблицей: ' + err.message);
  } finally {
    setBusy(false);
  }
}

async function sendAction(action, payload) {
  if (isBusy) return false;
  if (!isLiveMode()) {
    try {
      const msg = runDemoAction(action, payload);
      localStorage.setItem(DEMO_KEY, JSON.stringify(state));
      renderAll();
      toast(msg);
      return true;
    } catch (err) {
      toast('Ошибка: ' + err.message);
      return false;
    }
  }

  try {
    setBusy(true);
    const res = await fetch(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ key: config.key, action, payload })
    });
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Ошибка операции');
    state = json.data;
    if (!state.rfBatches) state.rfBatches = [];
    renderAll();
    toast(json.message || 'Сохранено в Google Таблицу');
    return true;
  } catch (err) {
    toast('Ошибка: ' + err.message);
    return false;
  } finally {
    setBusy(false);
  }
}

function setBusy(flag) {
  isBusy = flag;
  $('btn-refresh').disabled = flag;
  document.querySelectorAll('button[type="submit"]').forEach(b => b.disabled = flag);
}

// ================= ЛОКАЛЬНАЯ КОПИЯ ЛОГИКИ ДЛЯ ДЕМО-РЕЖИМА =================
function getStockState(st) {
  if (st === 'В доставке' || st === 'Возврат в пути') return 'RESERVED';
  if (st === 'Выкуплен') return 'SOLD';
  return 'NONE';
}

function demoTransition(skuCode, qty, oldStatus, newStatus) {
  const o = getStockState(oldStatus), n = getStockState(newStatus);
  if (o === n) return;
  const item = state.inventory.find(x => x.sku === skuCode);
  if (!item) throw new Error('Товар не найден');

  if (o === 'NONE' && n === 'RESERVED') {
    if (item.available < qty) throw new Error(`Доступно только ${item.available} шт.`);
    item.available -= qty; item.in_delivery += qty;
  } else if (o === 'RESERVED' && n === 'SOLD') {
    item.in_delivery -= qty; item.sold += qty;
  } else if (o === 'NONE' && n === 'SOLD') {
    if (item.available < qty) throw new Error(`Доступно только ${item.available} шт.`);
    item.available -= qty; item.sold += qty;
  } else if (o === 'RESERVED' && n === 'NONE') {
    item.in_delivery = Math.max(0, item.in_delivery - qty); item.available += qty;
  } else if (o === 'SOLD' && n === 'NONE') {
    item.sold = Math.max(0, item.sold - qty); item.available += qty;
  } else if (o === 'SOLD' && n === 'RESERVED') {
    item.sold = Math.max(0, item.sold - qty); item.in_delivery += qty;
  }
}

function demoComputeSkuUnitCost(model, color, size, fallback) {
  const target = skuKey(model, color, size);
  let wSum = 0, tQty = 0;

  (state.batches || []).forEach(b => {
    const u = Number(b.unit_cost_rub) || 0;
    parseChinaSizes(b.size_breakdown).forEach(it => {
      if (skuKey(b.model, b.color, it.size) === target) {
        wSum += it.qty * u;
        tQty += it.qty;
      }
    });
  });

  (state.rfBatches || []).forEach(b => {
    const items = parseRfItems(b.items_breakdown);
    const bQty = items.reduce((s, it) => s + it.qty, 0);
    const spread = (b.spread_delivery === 'Да' || b.spread_delivery === true);
    const perUnit = (spread && bQty > 0) ? ((Number(b.rf_delivery) || 0) / bQty) : 0;
    items.forEach(it => {
      if (skuKey(b.model, b.color, it.size) === target) {
        wSum += it.qty * Math.round(it.price + perUnit);
        tQty += it.qty;
      }
    });
  });

  return tQty > 0 ? Math.round(wSum / tQty) : Math.round(Number(fallback) || 0);
}

function demoApplyBatchDiff(batchId, oldEntries, newEntries, updateOrders) {
  const map = {};
  oldEntries.forEach(e => {
    const k = skuKey(e.model, e.color, e.size);
    if (!map[k]) map[k] = { model: e.model, color: e.color, size: e.size, oldQty: 0, newQty: 0, fallbackCost: 0 };
    map[k].oldQty += e.qty;
  });
  newEntries.forEach(e => {
    const k = skuKey(e.model, e.color, e.size);
    if (!map[k]) map[k] = { model: e.model, color: e.color, size: e.size, oldQty: 0, newQty: 0, fallbackCost: e.unitCost || 0 };
    map[k].newQty += e.qty;
    map[k].model = e.model;
    map[k].color = e.color;
    map[k].size = e.size;
    map[k].fallbackCost = e.unitCost || 0;
  });

  Object.keys(map).forEach(k => {
    const delta = map[k].newQty - map[k].oldQty;
    if (delta < 0) {
      const found = state.inventory.find(x => skuKey(x.model, x.color, x.size) === k);
      if (found && found.available + delta < 0) {
        throw new Error(`Нельзя уменьшить ${found.model} (${found.color}, ${found.size}): свободно только ${found.available} шт`);
      }
    }
  });

  const updatedCosts = {};
  Object.keys(map).forEach(k => {
    const e = map[k];
    const delta = e.newQty - e.oldQty;
    const found = state.inventory.find(x => skuKey(x.model, x.color, x.size) === k);
    const newCost = demoComputeSkuUnitCost(e.model, e.color, e.size, e.fallbackCost);

    if (found) {
      found.received_total = Math.max(0, (Number(found.received_total) || 0) + delta);
      found.available = Math.max(0, (Number(found.available) || 0) + delta);
      found.unit_cost = e.newQty > 0 ? newCost : (newCost || found.unit_cost);
      if (e.newQty > 0) found.last_batch_id = batchId;
      updatedCosts[found.sku] = found.unit_cost;
    } else if (delta > 0) {
      const sku = nextDemoId(state.inventory, 'sku', 'SKU-', 3);
      state.inventory.push({
        sku, model: e.model, color: e.color, size: e.size,
        received_total: delta, in_delivery: 0, available: delta, sold: 0,
        unit_cost: newCost, last_batch_id: batchId
      });
      updatedCosts[sku] = newCost;
    }
  });

  if (updateOrders) {
    state.orders.forEach(o => {
      if (updatedCosts[o.sku] !== undefined) {
        o.unit_cost = updatedCosts[o.sku];
        o.profit = o.status === 'Выкуплен'
          ? Math.round((Number(o.sale_price) - o.unit_cost) * (Number(o.qty) || 1))
          : 0;
      }
    });
  }
}

function runDemoAction(action, p) {
  if (action === 'addBatch' || action === 'editBatch') {
    const entries = Object.entries(p.sizes || {}).filter(([, c]) => Number(c) > 0);
    const totalQty = entries.reduce((s, [, c]) => s + Number(c), 0);
    if (totalQty <= 0) throw new Error('Укажите количество хотя бы по одному размеру');

    const cargoRub = Number(p.cargo_cost) * (p.cargo_currency === 'USD' ? Number(p.usd_rate) : 1);
    const totalCost = Math.round(totalQty * Number(p.price_cny) * Number(p.cny_rate) + cargoRub + Number(p.rf_delivery));
    const unitCost = Math.round(totalCost / totalQty);
    const sizeBreakdown = entries.map(([s, c]) => `${s.toUpperCase()}:${Number(c)}`).join(', ');
    const newEntries = entries.map(([s, c]) => ({
      model: p.model, color: p.color, size: s.toUpperCase(), qty: Number(c), unitCost
    }));

    if (action === 'addBatch') {
      const batchId = nextDemoId(state.batches, 'batch_id', 'B-', 3);
      state.batches.unshift({
        batch_id: batchId, date: p.date, name: p.name, model: p.model, color: p.color,
        size_breakdown: sizeBreakdown, qty: totalQty, price_cny: p.price_cny, cny_rate: p.cny_rate,
        cargo_cost: p.cargo_cost, cargo_currency: p.cargo_currency, usd_rate: p.usd_rate,
        rf_delivery: p.rf_delivery, total_cost_rub: totalCost, unit_cost_rub: unitCost, note: p.note
      });
      demoApplyBatchDiff(batchId, [], newEntries, false);
      return `Партия ${batchId} добавлена (${unitCost} ₽/шт)`;
    } else {
      const idx = state.batches.findIndex(b => b.batch_id === p.batch_id);
      if (idx === -1) throw new Error('Партия не найдена');
      const oldB = state.batches[idx];
      const oldEntries = parseChinaSizes(oldB.size_breakdown).map(it => ({
        model: oldB.model, color: oldB.color, size: it.size, qty: it.qty
      }));
      const backup = { ...oldB };
      state.batches[idx] = {
        batch_id: p.batch_id, date: p.date, name: p.name, model: p.model, color: p.color,
        size_breakdown: sizeBreakdown, qty: totalQty, price_cny: p.price_cny, cny_rate: p.cny_rate,
        cargo_cost: p.cargo_cost, cargo_currency: p.cargo_currency, usd_rate: p.usd_rate,
        rf_delivery: p.rf_delivery, total_cost_rub: totalCost, unit_cost_rub: unitCost, note: p.note
      };
      try {
        demoApplyBatchDiff(p.batch_id, oldEntries, newEntries, Boolean(p.update_orders));
      } catch (err) {
        state.batches[idx] = backup;
        throw err;
      }
      return `Партия ${p.batch_id} обновлена (${unitCost} ₽/шт)`;
    }
  }

  if (action === 'addRfBatch' || action === 'editRfBatch') {
    const valid = (p.items || [])
      .map(it => ({
        size: String(it.size || '').trim().toUpperCase(),
        qty: Math.max(0, Math.round(Number(it.qty) || 0)),
        price: Math.max(0, Number(it.price) || 0)
      }))
      .filter(it => it.size && it.qty > 0);

    const totalQty = valid.reduce((s, it) => s + it.qty, 0);
    if (totalQty <= 0) throw new Error('Укажите количество хотя бы для одного размера');

    const goodsSum = Math.round(valid.reduce((s, it) => s + it.qty * it.price, 0));
    const rfDelivery = Math.max(0, Math.round(Number(p.rf_delivery) || 0));
    const spread = Boolean(p.spread_delivery);
    const delivPerUnit = spread ? (rfDelivery / totalQty) : 0;
    const totalCost = Math.round(goodsSum + rfDelivery);
    const enriched = valid.map(it => ({ ...it, unitCostRub: Math.round(it.price + delivPerUnit) }));
    const breakdown = enriched
      .map(it => spread && rfDelivery > 0
        ? `${it.size}: ${it.qty}×${it.price}₽ (себ. ${it.unitCostRub}₽)`
        : `${it.size}: ${it.qty}×${it.price}₽`)
      .join(', ');
    const newEntries = enriched.map(it => ({
      model: p.model, color: p.color, size: it.size, qty: it.qty, unitCost: it.unitCostRub
    }));

    if (!state.rfBatches) state.rfBatches = [];

    if (action === 'addRfBatch') {
      const batchId = nextDemoId(state.rfBatches, 'batch_id', 'RF-', 3);
      state.rfBatches.unshift({
        batch_id: batchId, date: p.date, name: p.name, model: p.model, color: p.color,
        items_breakdown: breakdown, qty: totalQty, goods_sum_rub: goodsSum,
        rf_delivery: rfDelivery, spread_delivery: spread ? 'Да' : 'Нет',
        total_cost_rub: totalCost, note: p.note
      });
      demoApplyBatchDiff(batchId, [], newEntries, false);
      return `Партия РФ ${batchId} принята (${totalQty} шт., ${totalCost} ₽)`;
    } else {
      const idx = state.rfBatches.findIndex(b => b.batch_id === p.batch_id);
      if (idx === -1) throw new Error('Партия РФ не найдена');
      const oldB = state.rfBatches[idx];
      const oldEntries = parseRfItems(oldB.items_breakdown).map(it => ({
        model: oldB.model, color: oldB.color, size: it.size, qty: it.qty
      }));
      const backup = { ...oldB };
      state.rfBatches[idx] = {
        batch_id: p.batch_id, date: p.date, name: p.name, model: p.model, color: p.color,
        items_breakdown: breakdown, qty: totalQty, goods_sum_rub: goodsSum,
        rf_delivery: rfDelivery, spread_delivery: spread ? 'Да' : 'Нет',
        total_cost_rub: totalCost, note: p.note
      };
      try {
        demoApplyBatchDiff(p.batch_id, oldEntries, newEntries, Boolean(p.update_orders));
      } catch (err) {
        state.rfBatches[idx] = backup;
        throw err;
      }
      return `Партия РФ ${p.batch_id} обновлена (${totalCost} ₽)`;
    }
  }

  if (action === 'adjustStock') {
    const item = state.inventory.find(x => x.sku === p.sku);
    if (!item) throw new Error('SKU не найден');
    if (item.available + p.delta < 0) throw new Error('Остаток не может быть меньше 0');
    item.available += p.delta;
    item.received_total += p.delta;
    return `Остаток ${p.sku} изменён (${p.delta > 0 ? '+' : ''}${p.delta})`;
  }

  if (action === 'createOrder') {
    const item = state.inventory.find(x => x.sku === p.sku);
    if (!item) throw new Error('Выберите товар');
    const qty = Number(p.qty) || 1;
    demoTransition(p.sku, qty, 'Новый', p.status);
    const id = nextDemoId(state.orders, 'order_id', 'ORD-', 4);
    const profit = p.status === 'Выкуплен' ? Math.round((p.sale_price - item.unit_cost) * qty) : 0;
    state.orders.unshift({
      order_id: id, date: new Date().toISOString().slice(0, 16).replace('T', ' '),
      sku: item.sku, model: item.model, color: item.color, size: item.size,
      qty, sale_price: Number(p.sale_price), unit_cost: item.unit_cost, profit,
      status: p.status, avito_url: p.avito_url, note: p.note, updated_at: ''
    });
    return `Заказ ${id} создан`;
  }

  if (action === 'changeOrderStatus') {
    const ord = state.orders.find(x => x.order_id === p.order_id);
    if (!ord) throw new Error('Заказ не найден');
    if (ord.status === p.new_status) return `Статус уже «${p.new_status}»`;
    demoTransition(ord.sku, Number(ord.qty) || 1, ord.status, p.new_status);
    const old = ord.status;
    ord.status = p.new_status;
    ord.profit = p.new_status === 'Выкуплен' ? Math.round((ord.sale_price - ord.unit_cost) * (Number(ord.qty) || 1)) : 0;
    if (p.new_status === 'Возвращён') return `${ord.order_id}: товар возвращён в наличие, заказ в архиве`;
    return `${ord.order_id}: ${old} → ${p.new_status}`;
  }

  if (action === 'deleteOrder') {
    const idx = state.orders.findIndex(x => x.order_id === p.order_id);
    if (idx === -1) throw new Error('Заказ не найден');
    const ord = state.orders[idx];
    if (getStockState(ord.status) !== 'NONE') {
      try { demoTransition(ord.sku, Number(ord.qty) || 1, ord.status, 'Новый'); } catch (e) {}
    }
    state.orders.splice(idx, 1);
    return `Заказ ${p.order_id} удалён`;
  }
}

// ================= ОТРИСОВКА ИНТЕРФЕЙСА =================
function renderAll() {
  renderDashboard();
  renderInventory();
  renderOrderSelect();
  renderOrders();
  renderBatches();
  renderRfBatches();
}

function statusBadgeClass(s) {
  return {
    'Новый': 'st-low',
    'В доставке': 'st-blue',
    'Возврат в пути': 'st-return',
    'Выкуплен': 'st-ok',
    'Отменён': 'st-gray',
    'Возвращён': 'st-gray',
    'Отмена / Возврат': 'st-gray'
  }[s] || 'st-gray';
}

function renderDashboard() {
  let avail = 0, deliv = 0, stockVal = 0, soldQty = 0;
  state.inventory.forEach(i => {
    const a = Number(i.available) || 0;
    const d = Number(i.in_delivery) || 0;
    avail += a;
    deliv += d;
    soldQty += Number(i.sold) || 0;
    stockVal += (a + d) * (Number(i.unit_cost) || 0);
  });

  let revenue = 0, profit = 0;
  state.orders.forEach(o => {
    if (o.status === 'Выкуплен') {
      revenue += (Number(o.sale_price) || 0) * (Number(o.qty) || 1);
      profit += Number(o.profit) || 0;
    }
  });

  $('kpi-onhand').textContent = `${avail + deliv} шт`;
  $('kpi-split').textContent = `Свободно: ${avail} · В пути: ${deliv}`;
  $('kpi-stock-value').textContent = fmtRub(stockVal);
  $('kpi-revenue').textContent = fmtRub(revenue);
  $('kpi-sold-count').textContent = `Продано: ${soldQty} шт`;
  $('kpi-profit').textContent = fmtRub(profit);

  const activeOrders = state.orders.filter(o =>
    o.status === 'Новый' || o.status === 'В доставке' || o.status === 'Возврат в пути'
  );
  $('dashboard-active-orders').innerHTML = activeOrders.length
    ? activeOrders.slice(0, 8).map(o => `
      <div class="item-card ${o.status === 'Возврат в пути' ? 'card-return' : ''}">
        <div class="row-between">
          <strong>${esc(o.model)} · ${esc(o.color)} (${esc(o.size)})</strong>
          <span class="badge ${statusBadgeClass(o.status)}">${esc(o.status)}</span>
        </div>
        <div class="row-between muted">
          <span>${esc(o.order_id)} · ${fmtRub(o.sale_price)}</span>
          ${safeUrl(o.avito_url) ? `<a class="avito-link" href="${esc(safeUrl(o.avito_url))}" target="_blank" rel="noopener">Открыть Авито ↗</a>` : ''}
        </div>
        ${o.status === 'Возврат в пути' ? `
          <button class="btn-return-arrived" onclick="changeStatus('${esc(o.order_id)}', 'Возвращён')">
            📦 Пришло на склад → вернуть в наличие
          </button>
        ` : ''}
      </div>
    `).join('')
    : '<p class="muted">Активных заказов и возвратов пока нет.</p>';

  const sortedInv = [...state.inventory].sort((a, b) => (Number(b.sold) || 0) - (Number(a.sold) || 0)).slice(0, 6);
  $('dashboard-top-items').innerHTML = sortedInv.length
    ? sortedInv.map(i => `
      <div class="row-between" style="padding:6px 0; border-bottom:1px solid var(--border);">
        <span><strong>${esc(i.model)}</strong> · ${esc(i.color)} (${esc(i.size)})</span>
        <span class="muted">Продано: <b>${i.sold}</b> · Свободно: <b>${i.available}</b></span>
      </div>
    `).join('')
    : '<p class="muted">Добавьте первую партию, чтобы увидеть статистику.</p>';
}

function renderInventory() {
  const q = $('inv-search').value.trim().toLowerCase();
  const fSize = $('inv-filter-size').value;
  const fStock = $('inv-filter-stock').value;

  const list = state.inventory.filter(i => {
    const text = `${i.sku} ${i.model} ${i.color} ${i.size}`.toLowerCase();
    if (q && !text.includes(q)) return false;
    if (fSize && String(i.size).toUpperCase() !== fSize) return false;
    const av = Number(i.available) || 0;
    if (fStock === 'in' && av <= 1) return false;
    if (fStock === 'low' && av !== 1) return false;
    if (fStock === 'out' && av !== 0) return false;
    return true;
  });

  $('inv-table-body').innerHTML = list.length
    ? list.map(i => {
      const av = Number(i.available) || 0;
      const stClass = av === 0 ? 'st-out' : av === 1 ? 'st-low' : 'st-ok';
      return `
        <tr>
          <td><strong>${esc(i.model)}</strong><br><span class="muted">${esc(i.color)} · ${esc(i.sku)}</span></td>
          <td><b>${esc(i.size)}</b></td>
          <td><span class="badge ${stClass}">${av} шт</span></td>
          <td>${i.in_delivery}</td>
          <td>${i.sold}</td>
          <td>${fmtRub(i.unit_cost)}</td>
          <td>
            <button class="btn btn-sm btn-outline" onclick="adjustStock('${esc(i.sku)}', -1)">−1</button>
            <button class="btn btn-sm btn-outline" onclick="adjustStock('${esc(i.sku)}', 1)">+1</button>
          </td>
        </tr>
      `;
    }).join('')
    : '<tr><td colspan="7" class="muted">Ничего не найдено</td></tr>';
}

function adjustStock(sku, delta) {
  sendAction('adjustStock', { sku, delta, reason: 'Быстрая кнопка' });
}

function renderOrderSelect() {
  const sel = $('ord-sku');
  const prev = sel.value;
  sel.innerHTML = state.inventory.length
    ? state.inventory.map(i =>
        `<option value="${esc(i.sku)}">${esc(i.model)} · ${esc(i.color)} · ${esc(i.size)} (свободно: ${i.available} | себест: ${i.unit_cost} ₽)</option>`
      ).join('')
    : '<option value="">Сначала добавьте партию</option>';
  if (prev) sel.value = prev;
  updateOrderMarginPreview();
}

function updateOrderMarginPreview() {
  const item = state.inventory.find(x => x.sku === $('ord-sku').value);
  const price = Number($('ord-price').value) || 0;
  const qty = Number($('ord-qty').value) || 1;
  if (!item || !price) {
    $('ord-margin-preview').textContent = 'Прибыль: —';
    return;
  }
  const margin = Math.round((price - item.unit_cost) * qty);
  $('ord-margin-preview').textContent = `Ожидаемая чистая прибыль: ${margin >= 0 ? '+' : ''}${fmtRub(margin)}`;
}

function renderOrders() {
  const filter = $('ord-filter-status').value;
  const list = state.orders.filter(o => {
    const isArch = ARCHIVE_STATUSES.includes(o.status);
    if (filter === 'active_all') return !isArch;
    if (filter === 'in_progress') return o.status === 'Новый' || o.status === 'В доставке' || o.status === 'Возврат в пути';
    if (filter === 'archive') return isArch;
    if (filter === 'all') return true;
    return o.status === filter;
  });

  $('orders-list').innerHTML = list.length
    ? list.map(o => {
      const link = safeUrl(o.avito_url);
      const isReturn = o.status === 'Возврат в пути';
      const isArch = ARCHIVE_STATUSES.includes(o.status);
      const cardExtra = isReturn ? 'card-return' : (isArch ? 'card-archive' : '');

      return `
        <div class="item-card ${cardExtra}">
          <div class="row-between">
            <strong>${esc(o.order_id)}</strong>
            <div style="display:flex; align-items:center; gap:6px;">
              <span class="badge ${statusBadgeClass(o.status)}">${esc(o.status)}</span>
              <button class="btn-icon-del" title="Удалить заказ полностью" onclick="deleteOrder('${esc(o.order_id)}')">🗑️</button>
            </div>
          </div>
          <div><b>${esc(o.model)}</b> · ${esc(o.color)} · Размер <b>${esc(o.size)}</b> (${o.qty} шт)</div>
          <div class="row-between muted">
            <span>Продажа: <b>${fmtRub(o.sale_price)}</b> (себ. ${fmtRub(o.unit_cost)})</span>
            <span>Прибыль: <b style="color:${Number(o.profit) > 0 ? 'var(--green)' : 'inherit'}">${fmtRub(o.profit)}</b></span>
          </div>
          ${o.note ? `<div class="muted">📝 ${esc(o.note)}</div>` : ''}
          ${link ? `<a class="avito-link" href="${esc(link)}" target="_blank" rel="noopener">🔗 Открыть заказ в Авито ↗</a>` : ''}

          ${isReturn ? `
            <button class="btn-return-arrived" onclick="changeStatus('${esc(o.order_id)}', 'Возвращён')">
              📦 Пришло на склад → вернуть в наличие (в архив)
            </button>
          ` : ''}

          <div class="status-btns">
            <button class="${o.status === 'Новый' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'Новый')">Новый</button>
            <button class="${o.status === 'В доставке' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'В доставке')">В доставке</button>
            <button class="${o.status === 'Выкуплен' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'Выкуплен')">Выкуплен</button>
            <button class="btn-st-return ${o.status === 'Возврат в пути' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'Возврат в пути')">↩️ Возврат</button>
            <button class="btn-st-cancel ${o.status === 'Отменён' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'Отменён')">✕ Отмена</button>
          </div>
        </div>
      `;
    }).join('')
    : '<p class="muted">В этом разделе заказов пока нет.</p>';
}

function changeStatus(orderId, newStatus) {
  sendAction('changeOrderStatus', { order_id: orderId, new_status: newStatus });
}

function deleteOrder(orderId) {
  if (!confirm(`Удалить заказ ${orderId} полностью?\nЕсли товар был в доставке или продан, он вернётся в свободный остаток.`)) {
    return;
  }
  sendAction('deleteOrder', { order_id: orderId });
}

// ================= ПАРТИИ КИТАЙ (СОЗДАНИЕ + РЕДАКТИРОВАНИЕ) =================
function updateBatchPreview() {
  let qty = 0;
  document.querySelectorAll('.size-input').forEach(inp => qty += Math.max(0, Number(inp.value) || 0));
  const priceCny = Number($('b-price-cny').value) || 0;
  const cnyRate = Number($('b-cny-rate').value) || 0;
  const cargo = Number($('b-cargo-cost').value) || 0;
  const cur = $('b-cargo-cur').value;
  const usdRate = cur === 'USD' ? (Number($('b-usd-rate').value) || 1) : 1;
  const rf = Number($('b-rf-delivery').value) || 0;

  $('b-usd-wrap').classList.toggle('hidden', cur !== 'USD');

  const total = Math.round(qty * priceCny * cnyRate + cargo * usdRate + rf);
  const unit = qty > 0 ? Math.round(total / qty) : 0;
  $('b-calc-preview').textContent = `Итого: ${qty} шт · Партия: ${fmtRub(total)} · Себест: ${fmtRub(unit)}/шт`;
}

function updateEditChinaPreview() {
  let qty = 0;
  document.querySelectorAll('.ec-size-input').forEach(inp => qty += Math.max(0, Number(inp.value) || 0));
  const priceCny = Number($('ec-price-cny').value) || 0;
  const cnyRate = Number($('ec-cny-rate').value) || 0;
  const cargo = Number($('ec-cargo-cost').value) || 0;
  const cur = $('ec-cargo-cur').value;
  const usdRate = cur === 'USD' ? (Number($('ec-usd-rate').value) || 1) : 1;
  const rf = Number($('ec-rf-delivery').value) || 0;

  $('ec-usd-wrap').classList.toggle('hidden', cur !== 'USD');

  const total = Math.round(qty * priceCny * cnyRate + cargo * usdRate + rf);
  const unit = qty > 0 ? Math.round(total / qty) : 0;
  $('ec-calc-preview').textContent = `Итого: ${qty} шт · Партия: ${fmtRub(total)} · Себест: ${fmtRub(unit)}/шт`;
}

function openEditChinaModal(batchId) {
  const b = state.batches.find(x => x.batch_id === batchId);
  if (!b) return;
  $('edit-china-title').textContent = `Редактирование партии Китай (${b.batch_id})`;
  $('ec-id').value = b.batch_id;
  $('ec-date').value = String(b.date || '').slice(0, 10);
  $('ec-name').value = b.name || '';
  $('ec-model').value = b.model || '';
  $('ec-color').value = b.color || '';
  $('ec-price-cny').value = Number(b.price_cny) || 0;
  $('ec-cny-rate').value = Number(b.cny_rate) || 0;
  $('ec-cargo-cost').value = Number(b.cargo_cost) || 0;
  $('ec-cargo-cur').value = b.cargo_currency === 'USD' ? 'USD' : 'RUB';
  $('ec-usd-rate').value = Number(b.usd_rate) || 95;
  $('ec-rf-delivery').value = Number(b.rf_delivery) || 0;
  $('ec-note').value = b.note || '';
  $('ec-update-orders').checked = false;

  const sizeMap = {};
  parseChinaSizes(b.size_breakdown).forEach(it => sizeMap[it.size] = it.qty);
  document.querySelectorAll('.ec-size-input').forEach(inp => {
    inp.value = sizeMap[inp.dataset.size] || 0;
  });

  updateEditChinaPreview();
  $('edit-china-modal').classList.remove('hidden');
}

function renderBatches() {
  $('batches-list').innerHTML = state.batches.length
    ? state.batches.map(b => `
      <div class="item-card">
        <div class="row-between">
          <strong>${esc(b.batch_id)} · ${esc(b.name)}</strong>
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="badge st-ok">${fmtRub(b.unit_cost_rub)} / шт</span>
            <button class="btn btn-sm btn-outline" onclick="openEditChinaModal('${esc(b.batch_id)}')">✏️ Редактировать</button>
          </div>
        </div>
        <div><b>${esc(b.model)}</b> (${esc(b.color)}) — <b>${b.qty} шт</b> [${esc(b.size_breakdown)}]</div>
        <div class="muted">
          Дата: ${esc(String(b.date || '').slice(0, 10))} · Закуп: ${b.price_cny}¥ × ${b.cny_rate}₽ · Карго: ${b.cargo_cost} ${esc(b.cargo_currency)} · РФ: ${fmtRub(b.rf_delivery)} · Всего: <b>${fmtRub(b.total_cost_rub)}</b>
          ${b.note ? ' · 📝 ' + esc(b.note) : ''}
        </div>
      </div>
    `).join('')
    : '<p class="muted">Партий пока нет.</p>';
}

// ================= ПАРТИИ РФ (СОЗДАНИЕ + РЕДАКТИРОВАНИЕ) =================
const DEFAULT_RF_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];

function addRfRowTo(containerId, onChangeFn, sizeValue = '', qtyValue = 0, priceValue = '') {
  const row = document.createElement('div');
  row.className = 'rf-size-row';
  row.innerHTML = `
    <input type="text" class="rf-sz-name" placeholder="Размер" value="${esc(sizeValue)}">
    <input type="number" class="rf-sz-qty" min="0" value="${Number(qtyValue) || 0}" placeholder="0">
    <input type="number" class="rf-sz-price" min="0" step="1" value="${priceValue !== '' ? Number(priceValue) : ''}" placeholder="Цена ₽">
    <span class="rf-row-sum">0 ₽</span>
    <button type="button" class="btn-del-row" title="Удалить строку">×</button>
  `;
  row.querySelector('.btn-del-row').addEventListener('click', () => {
    row.remove();
    onChangeFn();
  });
  row.querySelectorAll('input').forEach(inp => inp.addEventListener('input', onChangeFn));
  $(containerId).appendChild(row);
}

function initRfSizeRows() {
  $('rf-sizes-list').innerHTML = '';
  DEFAULT_RF_SIZES.forEach(sz => addRfRowTo('rf-sizes-list', updateRfBatchPreview, sz, 0, ''));
  updateRfBatchPreview();
}

function collectRfRows(containerId) {
  const items = [];
  document.querySelectorAll(`#${containerId} .rf-size-row`).forEach(row => {
    const size = row.querySelector('.rf-sz-name').value.trim().toUpperCase();
    const qty = Math.max(0, Math.round(Number(row.querySelector('.rf-sz-qty').value) || 0));
    const price = Math.max(0, Number(row.querySelector('.rf-sz-price').value) || 0);
    row.querySelector('.rf-row-sum').textContent = fmtRub(qty * price);
    if (size && qty > 0) items.push({ size, qty, price });
  });
  return items;
}

function calcRfPreviewText(containerId, deliveryId, spreadId, outId) {
  const items = collectRfRows(containerId);
  const totalQty = items.reduce((s, it) => s + it.qty, 0);
  const goodsSum = items.reduce((s, it) => s + it.qty * it.price, 0);
  const delivery = Math.max(0, Number($(deliveryId).value) || 0);
  const spread = $(spreadId).checked;
  const total = Math.round(goodsSum + delivery);

  if (totalQty === 0) {
    $(outId).textContent = 'Итого: 0 шт · Сумма: 0 ₽';
    return;
  }

  const perUnitAdd = spread ? (delivery / totalQty) : 0;
  const details = items.map(it => `${it.size}: ${Math.round(it.price + perUnitAdd)} ₽/шт`).join(' · ');
  $(outId).textContent = `Итого: ${totalQty} шт · Всего: ${fmtRub(total)} (${details})`;
}

function updateRfBatchPreview() {
  calcRfPreviewText('rf-sizes-list', 'rf-delivery', 'rf-spread-delivery', 'rf-calc-preview');
}

function updateEditRfPreview() {
  calcRfPreviewText('erf-sizes-list', 'erf-delivery', 'erf-spread-delivery', 'erf-calc-preview');
}

function openEditRfModal(batchId) {
  const b = (state.rfBatches || []).find(x => x.batch_id === batchId);
  if (!b) return;
  $('edit-rf-title').textContent = `Редактирование партии РФ (${b.batch_id})`;
  $('erf-id').value = b.batch_id;
  $('erf-date').value = String(b.date || '').slice(0, 10);
  $('erf-name').value = b.name || '';
  $('erf-model').value = b.model || '';
  $('erf-color').value = b.color || '';
  $('erf-delivery').value = Number(b.rf_delivery) || 0;
  $('erf-spread-delivery').checked = (b.spread_delivery === 'Да' || b.spread_delivery === true);
  $('erf-note').value = b.note || '';
  $('erf-update-orders').checked = false;

  const parsed = parseRfItems(b.items_breakdown);
  const bySize = {};
  parsed.forEach(it => bySize[it.size] = it);

  $('erf-sizes-list').innerHTML = '';
  const allSizes = [...DEFAULT_RF_SIZES];
  parsed.forEach(it => { if (!allSizes.includes(it.size)) allSizes.push(it.size); });
  allSizes.forEach(sz => {
    const found = bySize[sz];
    addRfRowTo('erf-sizes-list', updateEditRfPreview, sz, found ? found.qty : 0, found ? found.price : '');
  });

  updateEditRfPreview();
  $('edit-rf-modal').classList.remove('hidden');
}

function renderRfBatches() {
  const list = state.rfBatches || [];
  $('rf-batches-list').innerHTML = list.length
    ? list.map(b => `
      <div class="item-card">
        <div class="row-between">
          <strong>${esc(b.batch_id)} · ${esc(b.name)}</strong>
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="badge st-ok">${fmtRub(b.total_cost_rub)}</span>
            <button class="btn btn-sm btn-outline" onclick="openEditRfModal('${esc(b.batch_id)}')">✏️ Редактировать</button>
          </div>
        </div>
        <div><b>${esc(b.model)}</b> (${esc(b.color)}) — <b>${b.qty} шт</b></div>
        <div class="muted">${esc(b.items_breakdown)}</div>
        <div class="muted">
          Дата: ${esc(String(b.date || '').slice(0, 10))} · Товар: ${fmtRub(b.goods_sum_rub)} · Доставка РФ: ${fmtRub(b.rf_delivery)} (в себест.: ${esc(b.spread_delivery)})
          ${b.note ? ' · 📝 ' + esc(b.note) : ''}
        </div>
      </div>
    `).join('')
    : '<p class="muted">Партий из РФ пока нет.</p>';
}

// ================= СОБЫТИЯ =================
document.querySelectorAll('.nav-btn').forEach(btn =>
  btn.addEventListener('click', () => switchTab(btn.dataset.tab))
);

['inv-search', 'inv-filter-size', 'inv-filter-stock'].forEach(id =>
  $(id).addEventListener('input', renderInventory)
);
['ord-sku', 'ord-price', 'ord-qty'].forEach(id =>
  $(id).addEventListener('input', updateOrderMarginPreview)
);
$('ord-filter-status').addEventListener('change', renderOrders);

document.querySelectorAll('#batch-form input, #batch-form select').forEach(el =>
  el.addEventListener('input', updateBatchPreview)
);
document.querySelectorAll('#edit-china-form input, #edit-china-form select').forEach(el =>
  el.addEventListener('input', updateEditChinaPreview)
);

$('btn-rf-add-size').addEventListener('click', () => addRfRowTo('rf-sizes-list', updateRfBatchPreview));
$('rf-delivery').addEventListener('input', updateRfBatchPreview);
$('rf-spread-delivery').addEventListener('change', updateRfBatchPreview);

$('btn-erf-add-size').addEventListener('click', () => addRfRowTo('erf-sizes-list', updateEditRfPreview));
$('erf-delivery').addEventListener('input', updateEditRfPreview);
$('erf-spread-delivery').addEventListener('change', updateEditRfPreview);

$('btn-close-ec').addEventListener('click', () => $('edit-china-modal').classList.add('hidden'));
$('btn-close-erf').addEventListener('click', () => $('edit-rf-modal').classList.add('hidden'));

$('order-form').addEventListener('submit', e => {
  e.preventDefault();
  sendAction('createOrder', {
    sku: $('ord-sku').value,
    qty: Number($('ord-qty').value) || 1,
    sale_price: Number($('ord-price').value) || 0,
    status: $('ord-status').value,
    avito_url: normalizeAvitoUrl($('ord-url').value),
    note: $('ord-note').value.trim()
  });
  $('ord-url').value = '';
  $('ord-note').value = '';
});

$('batch-form').addEventListener('submit', async e => {
  e.preventDefault();
  const sizes = {};
  document.querySelectorAll('.size-input').forEach(inp => {
    sizes[inp.dataset.size] = Number(inp.value) || 0;
  });
  const ok = await sendAction('addBatch', {
    date: $('b-date').value,
    name: $('b-name').value.trim(),
    model: $('b-model').value.trim(),
    color: $('b-color').value.trim(),
    sizes,
    price_cny: Number($('b-price-cny').value) || 0,
    cny_rate: Number($('b-cny-rate').value) || 0,
    cargo_cost: Number($('b-cargo-cost').value) || 0,
    cargo_currency: $('b-cargo-cur').value,
    usd_rate: Number($('b-usd-rate').value) || 1,
    rf_delivery: Number($('b-rf-delivery').value) || 0,
    note: $('b-note').value.trim()
  });
  if (ok) {
    document.querySelectorAll('.size-input').forEach(inp => inp.value = 0);
    updateBatchPreview();
  }
});

$('edit-china-form').addEventListener('submit', async e => {
  e.preventDefault();
  const sizes = {};
  document.querySelectorAll('.ec-size-input').forEach(inp => {
    sizes[inp.dataset.size] = Number(inp.value) || 0;
  });
  const ok = await sendAction('editBatch', {
    batch_id: $('ec-id').value,
    date: $('ec-date').value,
    name: $('ec-name').value.trim(),
    model: $('ec-model').value.trim(),
    color: $('ec-color').value.trim(),
    sizes,
    price_cny: Number($('ec-price-cny').value) || 0,
    cny_rate: Number($('ec-cny-rate').value) || 0,
    cargo_cost: Number($('ec-cargo-cost').value) || 0,
    cargo_currency: $('ec-cargo-cur').value,
    usd_rate: Number($('ec-usd-rate').value) || 1,
    rf_delivery: Number($('ec-rf-delivery').value) || 0,
    note: $('ec-note').value.trim(),
    update_orders: $('ec-update-orders').checked
  });
  if (ok) $('edit-china-modal').classList.add('hidden');
});

$('rf-batch-form').addEventListener('submit', async e => {
  e.preventDefault();
  const items = collectRfRows('rf-sizes-list');
  if (!items.length) {
    toast('Укажите количество и цену хотя бы для одного размера');
    return;
  }
  const ok = await sendAction('addRfBatch', {
    date: $('rf-date').value,
    name: $('rf-name').value.trim(),
    model: $('rf-model').value.trim(),
    color: $('rf-color').value.trim(),
    items,
    rf_delivery: Number($('rf-delivery').value) || 0,
    spread_delivery: $('rf-spread-delivery').checked,
    note: $('rf-note').value.trim()
  });
  if (ok) {
    initRfSizeRows();
    $('rf-delivery').value = 0;
    $('rf-note').value = '';
  }
});

$('edit-rf-form').addEventListener('submit', async e => {
  e.preventDefault();
  const items = collectRfRows('erf-sizes-list');
  if (!items.length) {
    toast('Укажите количество хотя бы для одного размера');
    return;
  }
  const ok = await sendAction('editRfBatch', {
    batch_id: $('erf-id').value,
    date: $('erf-date').value,
    name: $('erf-name').value.trim(),
    model: $('erf-model').value.trim(),
    color: $('erf-color').value.trim(),
    items,
    rf_delivery: Number($('erf-delivery').value) || 0,
    spread_delivery: $('erf-spread-delivery').checked,
    note: $('erf-note').value.trim(),
    update_orders: $('erf-update-orders').checked
  });
  if (ok) $('edit-rf-modal').classList.add('hidden');
});

// Модалка настроек
$('btn-settings').addEventListener('click', () => {
  $('set-api-url').value = config.url || '';
  $('set-api-key').value = config.key || '';
  $('settings-modal').classList.remove('hidden');
});
$('btn-close-settings').addEventListener('click', () => $('settings-modal').classList.add('hidden'));
$('btn-save-settings').addEventListener('click', () => {
  config = { url: $('set-api-url').value.trim(), key: $('set-api-key').value.trim() };
  localStorage.setItem(CFG_KEY, JSON.stringify(config));
  $('settings-modal').classList.add('hidden');
  loadData();
});
$('btn-reset-demo').addEventListener('click', () => {
  localStorage.removeItem(DEMO_KEY);
  loadData();
  toast('Демо-данные сброшены');
});
$('btn-refresh').addEventListener('click', loadData);

// Старт
const todayStr = new Date().toISOString().slice(0, 10);
$('b-date').value = todayStr;
$('rf-date').value = todayStr;
updateBatchPreview();
initRfSizeRows();
loadData();