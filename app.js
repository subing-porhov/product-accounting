// ================= ХРАНИЛИЩЕ НАСТРОЕК (БЕЗОПАСНОЕ ЧТЕНИЕ/ЗАПИСЬ) =================
const CFG_KEY = 'resell_cfg_v1';
const DEMO_KEY = 'resell_demo_data_v2';

function safeStorageGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (err) {
    console.warn(`Ошибка чтения ${key} из localStorage, используется откат:`, err);
    return fallback;
  }
}

function safeStorageSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn(`Ошибка записи ${key} в localStorage:`, err);
  }
}

function safeStorageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch (err) {
    console.warn(`Ошибка удаления ${key} из localStorage:`, err);
  }
}

let config = safeStorageGet(CFG_KEY, { url: '', key: '' });
let state = { batches: [], rfBatches: [], inventory: [], orders: [], finance: [], financeSplits: [], logs: [], unitSeq: 0 };
let isBusy = false;
let currentOrderFilter = 'active_all';
let currentBarcodeOrderId = '';
let pendingArchiveSku = '';

const ARCHIVE_STATUSES = ['Отменён', 'Возвращён', 'Отмена / Возврат'];
const DEFAULT_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];

const DEMO_INITIAL = {
  unitSeq: 5,
  batches: [
    {
      batch_id: 'B-001', date: '2026-12-15', name: 'Тестовая партия #1',
      model: 'Zip-худи Adidas Vintage', color: 'Чёрный', size_breakdown: 'M:2, L:3',
      qty: 5, price_cny: 120, cny_rate: 13.5, cargo_cost: 25, cargo_currency: 'USD',
      usd_rate: 95, rf_delivery: 625, total_cost_rub: 11100, unit_cost_rub: 2220, note: '1688 тест',
      items_json: JSON.stringify([{
        model: 'Zip-худи Adidas Vintage', color: 'Чёрный', price_cny: 120,
        sizes: [{ size: 'M', qty: 2 }, { size: 'L', qty: 3 }], unit_cost_rub: 2220
      }])
    }
  ],
  rfBatches: [],
  inventory: [
    { sku: 'SKU-001', model: 'Zip-худи Adidas Vintage', color: 'Чёрный', size: 'M', received_total: 2, in_delivery: 0, available: 2, sold: 0, unit_cost: 2220, last_batch_id: 'B-001', archived: false, available_unit_ids: ['001', '002'] },
    { sku: 'SKU-002', model: 'Zip-худи Adidas Vintage', color: 'Чёрный', size: 'L', received_total: 3, in_delivery: 1, available: 2, sold: 0, unit_cost: 2220, last_batch_id: 'B-001', archived: false, available_unit_ids: ['004', '005'] }
  ],
  orders: [
    {
      order_id: '003', date: '2026-12-16 14:20', sku: 'SKU-002',
      model: 'Zip-худи Adidas Vintage', color: 'Чёрный', size: 'L', qty: 1,
      sale_price: 3900, unit_cost: 2220, profit: 0, status: 'В сборке',
      avito_url: 'https://www.avito.ru/orders/70000000575621035?source=orders_list',
      note: 'Авито Доставка (Яндекс)', updated_at: '2026-12-16 14:25',
      unit_id: '003', avito_code: '7000575621035'
    }
  ],
  finance: [
    {
      entry_id: 'FIN-0001', date: '2026-12-14', type: 'Доход', category: 'Пополнение / Вложение',
      ref_id: '', amount: 25000, comment: 'Стартовый капитал в оборот', created_at: '2026-12-14 10:00', source: ''
    },
    {
      entry_id: 'FIN-0002', date: '2026-12-15', type: 'Расход', category: 'Закуп',
      ref_id: 'B-001', amount: 11100, comment: 'Авто (Китай): Тестовая партия #1 · Zip-худи Adidas Vintage (5 шт)',
      created_at: '2026-12-15 12:00', source: 'Оборот'
    }
  ],
  financeSplits: [],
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

function isFlagTrue(v) {
  return v === true || String(v || '').trim().toUpperCase() === 'TRUE' || String(v || '').trim() === 'Да';
}

function isSoldStatus(s) {
  return s === 'Продано' || s === 'Выкуплен';
}

function normIdFront(v) {
  return String(v || '').trim().toUpperCase();
}

function normalizeAvitoUrl(val) {
  const raw = String(val || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^(www\.)?avito\.ru\//i.test(raw)) return 'https://' + raw;
  const cleaned = raw.replace(/[№#\s\-]/g, '');
  if (/^\d{5,}$/.test(cleaned)) {
    return `https://www.avito.ru/orders/${cleaned}?source=orders_list`;
  }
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

// ================= АНТИДУБЛЬ НОМЕРА И КОДА ЗАКАЗА АВИТО =================
function extractAvitoOrderKey(rawVal) {
  const s = String(rawVal || '').trim();
  if (!s) return '';
  const mOrder = s.match(/\/orders\/(\d{5,})/i);
  if (mOrder) return 'NUM:' + mOrder[1];
  const digits = s.replace(/[№#\s\-]/g, '');
  if (/^\d{5,}$/.test(digits)) return 'NUM:' + digits;
  const cleanUrl = s.toLowerCase().replace(/\/+$/, '');
  if (cleanUrl === 'https://www.avito.ru' || cleanUrl === 'http://www.avito.ru' || cleanUrl === 'https://avito.ru') {
    return '';
  }
  return 'URL:' + cleanUrl;
}

function getDuplicateAvitoOrderError(avitoUrl, avitoCode, ignoreOrderId = '') {
  const targetNumKey = extractAvitoOrderKey(avitoUrl);
  const targetCode = normIdFront(avitoCode);
  const ignoreNorm = normIdFront(ignoreOrderId);
  if (!targetNumKey && !targetCode) return '';

  let dupNumOrder = '';
  let dupCodeOrder = '';

  (state.orders || []).forEach(o => {
    const existingId = String(o.order_id || '').trim();
    if (ignoreNorm && normIdFront(existingId) === ignoreNorm) return;

    if (targetNumKey && !dupNumOrder) {
      const existingNumKey = extractAvitoOrderKey(o.avito_url);
      if (existingNumKey && existingNumKey === targetNumKey) {
        dupNumOrder = existingId;
      }
    }

    if (targetCode && !dupCodeOrder) {
      const existingCode = normIdFront(o.avito_code);
      if (existingCode && existingCode === targetCode) {
        dupCodeOrder = existingId;
      }
    }
  });

  if (dupNumOrder && dupCodeOrder) {
    return `Такой номер заказа и код заказа Авито уже существуют (заказ #${dupNumOrder})`;
  }
  if (dupNumOrder) {
    return `Такой номер заказа Авито уже существует (заказ #${dupNumOrder})`;
  }
  if (dupCodeOrder) {
    return `Такой код заказа Авито уже существует (заказ #${dupCodeOrder})`;
  }
  return '';
}

// ================= АВТООЧИСТКА НУЛЯ ПРИ ВВОДЕ В ПОЛЯ ПАРТИЙ =================
function bindZeroClear(inp) {
  if (!inp || inp.dataset.zeroClearBound === '1') return;
  inp.dataset.zeroClearBound = '1';

  inp.addEventListener('focus', () => {
    if (inp.value === '0') {
      inp.value = '';
    } else if (inp.value) {
      try { inp.select(); } catch (e) {}
    }
  });

  inp.addEventListener('input', () => {
    // Если браузер всё же вставил цифру рядом с нулём (например "03") — убираем ведущий ноль
    if (/^0\d+/.test(inp.value)) {
      inp.value = inp.value.replace(/^0+/, '') || '0';
    }
  });

  inp.addEventListener('blur', () => {
    if (inp.value === '') {
      inp.value = '0';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tabName));
}

function openOrdersWithFilter(filterKey) {
  currentOrderFilter = filterKey;
  switchTab('orders');
  renderOrders();
}

function skuKey(model, color, size) {
  return [
    String(model || '').trim().toLowerCase(),
    String(color || '').trim().toLowerCase(),
    String(size || '').trim().toUpperCase()
  ].join('||');
}

function uniqueStrings(arr) {
  const seen = {};
  const out = [];
  arr.forEach(v => {
    const s = String(v || '').trim();
    const k = s.toLowerCase();
    if (s && !seen[k]) {
      seen[k] = true;
      out.push(s);
    }
  });
  return out;
}

function safeParseJsonArray(str) {
  if (!str) return null;
  try {
    const parsed = JSON.parse(String(str));
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch (e) {
    return null;
  }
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

function getChinaBatchModels(b) {
  const parsed = safeParseJsonArray(b.items_json);
  if (parsed) return parsed;
  return [{
    model: b.model || '',
    color: b.color || '',
    price_cny: Number(b.price_cny) || 0,
    sizes: parseChinaSizes(b.size_breakdown),
    unit_cost_rub: Number(b.unit_cost_rub) || 0
  }];
}

function getRfBatchModels(b) {
  const parsed = safeParseJsonArray(b.items_json);
  if (parsed) return parsed;
  const items = parseRfItems(b.items_breakdown);
  const bQty = items.reduce((s, it) => s + it.qty, 0);
  const spread = (b.spread_delivery === 'Да' || b.spread_delivery === true);
  const perUnit = (spread && bQty > 0) ? ((Number(b.rf_delivery) || 0) / bQty) : 0;
  return [{
    model: b.model || '',
    color: b.color || '',
    items: items.map(it => ({ ...it, unit_cost_rub: Math.round(it.price + perUnit) }))
  }];
}

function toBase36Id(num) {
  return Number(num).toString(36).toUpperCase().padStart(3, '0');
}

function allocateDemoUnitIds(count) {
  let seq = Number(state.unitSeq) || 0;
  const scan = raw => {
    String(raw || '').split(/[,+\s]+/).forEach(t => {
      const s = t.trim().toUpperCase();
      if (/^[0-9A-Z]{3,4}$/.test(s)) {
        const n = parseInt(s, 36);
        if (!isNaN(n) && n > seq) seq = n;
      }
    });
  };
  (state.orders || []).forEach(o => { scan(o.order_id); scan(o.unit_id); });
  (state.inventory || []).forEach(i => (i.available_unit_ids || []).forEach(scan));

  const out = [];
  for (let i = 0; i < count; i++) {
    seq += 1;
    out.push(toBase36Id(seq));
  }
  state.unitSeq = seq;
  return out;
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

// ================= ПОИСК ПРОШЛЫХ ЦЕН И БЫСТРЫЙ ВЫБОР ПО SKU =================
function findLastChinaPriceCny(model, color) {
  const mLow = String(model || '').trim().toLowerCase();
  const cLow = String(color || '').trim().toLowerCase();
  let fallbackPrice = null;

  for (const b of (state.batches || [])) {
    for (const m of getChinaBatchModels(b)) {
      const p = Number(m.price_cny) || 0;
      if (p <= 0) continue;
      if (String(m.model || '').trim().toLowerCase() === mLow) {
        if (String(m.color || '').trim().toLowerCase() === cLow) return p;
        if (fallbackPrice === null) fallbackPrice = p;
      }
    }
  }
  return fallbackPrice;
}

function findLastRfPriceRub(model, color, size) {
  const mLow = String(model || '').trim().toLowerCase();
  const cLow = String(color || '').trim().toLowerCase();
  const sUp = String(size || '').trim().toUpperCase();
  let fallbackPrice = null;

  for (const b of (state.rfBatches || [])) {
    for (const m of getRfBatchModels(b)) {
      if (String(m.model || '').trim().toLowerCase() !== mLow) continue;
      if (String(m.color || '').trim().toLowerCase() !== cLow) continue;
      for (const it of (m.items || [])) {
        const pr = Number(it.price) || 0;
        if (pr <= 0) continue;
        if (String(it.size || '').trim().toUpperCase() === sUp) return pr;
        if (fallbackPrice === null) fallbackPrice = pr;
      }
    }
  }

  const inv = (state.inventory || []).find(
    i => String(i.model || '').trim().toLowerCase() === mLow &&
      String(i.color || '').trim().toLowerCase() === cLow &&
      String(i.size || '').trim().toUpperCase() === sUp
  );
  if (inv && Number(inv.unit_cost) > 0) return Number(inv.unit_cost);
  return fallbackPrice;
}

function buildSkuQuickPickerOptionsHtml() {
  const activeInv = (state.inventory || []).filter(i => !isFlagTrue(i.archived));
  if (!activeInv.length) {
    return '<option value="">— Нет сохранённых SKU (заполните вручную) —</option>';
  }

  const modelGroupsMap = {};
  activeInv.forEach(i => {
    const key = `${String(i.model || '').trim().toLowerCase()}||${String(i.color || '').trim().toLowerCase()}`;
    if (!modelGroupsMap[key]) {
      modelGroupsMap[key] = {
        model: String(i.model || '').trim(),
        color: String(i.color || '').trim(),
        skus: []
      };
    }
    modelGroupsMap[key].skus.push(i);
  });

  const groups = Object.values(modelGroupsMap);
  let html = '<option value="">— Выбрать существующую модель / SKU —</option>';

  html += '<optgroup label="Модель + цвет (все размеры)">';
  groups.forEach(g => {
    const val = `MC::${g.model}||${g.color}`;
    const szList = g.skus.map(s => s.size).join(', ');
    html += `<option value="${esc(val)}">${esc(g.model)}${g.color ? ' · ' + esc(g.color) : ''} (${esc(szList)})</option>`;
  });
  html += '</optgroup>';

  html += '<optgroup label="Конкретный SKU (модель · цвет · размер)">';
  activeInv.forEach(i => {
    html += `<option value="SKU::${esc(i.sku)}">${esc(i.sku)} · ${esc(i.model)}${i.color ? ' · ' + esc(i.color) : ''} · ${esc(i.size)} (ост: ${i.available})</option>`;
  });
  html += '</optgroup>';

  return html;
}

function refreshAllSkuPickers() {
  const html = buildSkuQuickPickerOptionsHtml();
  document.querySelectorAll('.sku-quick-select').forEach(sel => {
    const prev = sel.value;
    sel.innerHTML = html;
    if (prev && Array.from(sel.options).some(o => o.value === prev)) {
      sel.value = prev;
    }
  });
}

// ================= API СЛОЙ (GOOGLE SHEETS ИЛИ ДЕМО) =================
function isLiveMode() {
  return Boolean(config && config.url && String(config.url).trim());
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
    const saved = safeStorageGet(DEMO_KEY, null);
    state = (saved && Array.isArray(saved.inventory) && Array.isArray(saved.orders))
      ? saved
      : structuredClone(DEMO_INITIAL);
    if (!Array.isArray(state.batches)) state.batches = [];
    if (!Array.isArray(state.rfBatches)) state.rfBatches = [];
    if (!Array.isArray(state.finance)) state.finance = [];
    if (!Array.isArray(state.financeSplits)) state.financeSplits = [];
    if (!Array.isArray(state.logs)) state.logs = [];
    safeStorageSet(DEMO_KEY, state);
    renderAll();
    return;
  }

  try {
    setBusy(true);
    const url = `${config.url}?key=${encodeURIComponent(config.key || '')}`;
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
      safeStorageSet(DEMO_KEY, state);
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
      body: JSON.stringify({ key: config.key || '', action, payload })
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
  document.querySelectorAll('button[type="submit"]').forEach(b => {
    if (b.id === 'ord-submit-btn' && !flag) return;
    b.disabled = flag;
  });
  if (!flag) renderOrderSelect();
}

// ================= ЛОКАЛЬНАЯ КОПИЯ ЛОГИКИ ДЛЯ ДЕМО-РЕЖИМА =================
function getStockState(st, isLegacyUnreservedNew) {
  if (isSoldStatus(st)) return 'SOLD';
  if (st === 'В сборке' || st === 'В доставке' || st === 'Возврат в пути') return 'RESERVED';
  if (st === 'Новый') return isLegacyUnreservedNew ? 'NONE' : 'RESERVED';
  return 'NONE';
}

function demoTransition(skuCode, qty, oldState, newState) {
  if (oldState === newState) return;
  const item = state.inventory.find(x => x.sku === skuCode);
  if (!item) throw new Error('Товар не найден в Остатках: ' + skuCode);

  if (oldState === 'NONE' && newState === 'RESERVED') {
    if (item.available < qty) throw new Error(`Доступно только ${item.available} шт.`);
    item.available -= qty; item.in_delivery += qty;
  } else if (oldState === 'RESERVED' && newState === 'SOLD') {
    if (item.in_delivery < qty) throw new Error('Ошибка резерва: недостаточно товара в резерве/пути');
    item.in_delivery -= qty; item.sold += qty;
  } else if (oldState === 'NONE' && newState === 'SOLD') {
    if (item.available < qty) throw new Error(`Доступно только ${item.available} шт.`);
    item.available -= qty; item.sold += qty;
  } else if (oldState === 'RESERVED' && newState === 'NONE') {
    item.in_delivery = Math.max(0, item.in_delivery - qty); item.available += qty;
  } else if (oldState === 'SOLD' && newState === 'NONE') {
    item.sold = Math.max(0, item.sold - qty); item.available += qty;
  } else if (oldState === 'SOLD' && newState === 'RESERVED') {
    item.sold = Math.max(0, item.sold - qty); item.in_delivery += qty;
  }
}

function demoComputeSkuUnitCost(model, color, size, fallback) {
  const target = skuKey(model, color, size);
  let wSum = 0, tQty = 0;

  (state.batches || []).forEach(b => {
    getChinaBatchModels(b).forEach(m => {
      const u = Number(m.unit_cost_rub) || 0;
      (m.sizes || []).forEach(sz => {
        if (skuKey(m.model, m.color, sz.size) === target) {
          wSum += (Number(sz.qty) || 0) * u;
          tQty += (Number(sz.qty) || 0);
        }
      });
    });
  });

  (state.rfBatches || []).forEach(b => {
    getRfBatchModels(b).forEach(m => {
      (m.items || []).forEach(it => {
        if (skuKey(m.model, m.color, it.size) === target) {
          const u = Number(it.unit_cost_rub) || Number(it.price) || 0;
          wSum += (Number(it.qty) || 0) * u;
          tQty += (Number(it.qty) || 0);
        }
      });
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
      const wasArchived = isFlagTrue(found.archived);
      found.received_total = Math.max(0, (Number(found.received_total) || 0) + delta);
      found.available = wasArchived && delta > 0 ? delta : Math.max(0, (Number(found.available) || 0) + delta);
      found.unit_cost = e.newQty > 0 ? newCost : (newCost || found.unit_cost);
      if (e.newQty > 0) found.last_batch_id = batchId;
      if (wasArchived && delta > 0) found.archived = false;
      if (!found.available_unit_ids) found.available_unit_ids = [];
      if (delta > 0) {
        found.available_unit_ids.push(...allocateDemoUnitIds(delta));
      } else if (delta < 0) {
        found.available_unit_ids.splice(Math.max(0, found.available_unit_ids.length + delta), Math.abs(delta));
      }
      updatedCosts[found.sku] = found.unit_cost;
    } else if (delta > 0) {
      const sku = nextDemoId(state.inventory, 'sku', 'SKU-', 3);
      state.inventory.push({
        sku, model: e.model, color: e.color, size: e.size,
        received_total: delta, in_delivery: 0, available: delta, sold: 0,
        unit_cost: newCost, last_batch_id: batchId, archived: false,
        available_unit_ids: allocateDemoUnitIds(delta)
      });
      updatedCosts[sku] = newCost;
    }
  });

  if (updateOrders) {
    state.orders.forEach(o => {
      if (updatedCosts[o.sku] !== undefined) {
        o.unit_cost = updatedCosts[o.sku];
        o.profit = isSoldStatus(o.status)
          ? Math.round((Number(o.sale_price) - o.unit_cost) * (Number(o.qty) || 1))
          : 0;
      }
    });
  }
}

function demoBuildChinaBatch(p) {
  const cleanModels = (p.models || []).map(m => {
    const sizes = (m.sizes || []).filter(s => s.size && Number(s.qty) > 0);
    const qty = sizes.reduce((acc, s) => acc + Number(s.qty), 0);
    return { model: m.model.trim(), color: m.color.trim(), price_cny: Number(m.price_cny) || 0, sizes, qty };
  }).filter(m => m.qty > 0);

  const totalQty = cleanModels.reduce((s, m) => s + m.qty, 0);
  if (totalQty <= 0) throw new Error('Укажите количество хотя бы для одного размера');

  const cnyRate = Number(p.cny_rate) || 0;
  const cargoRub = (Number(p.cargo_cost) || 0) * (p.cargo_currency === 'USD' ? (Number(p.usd_rate) || 1) : 1);
  const rf = Number(p.rf_delivery) || 0;
  const goodsCny = cleanModels.reduce((s, m) => s + m.qty * m.price_cny, 0);
  const totalCost = Math.round(goodsCny * cnyRate + cargoRub + rf);
  const avgUnit = Math.round(totalCost / totalQty);
  const delivPerUnit = (cargoRub + rf) / totalQty;

  const enrichedModels = cleanModels.map(m => ({
    model: m.model, color: m.color, price_cny: m.price_cny, sizes: m.sizes,
    unit_cost_rub: Math.round(m.price_cny * cnyRate + delivPerUnit)
  }));

  const modelCol = uniqueStrings(enrichedModels.map(m => m.model)).join(', ');
  const colorCol = uniqueStrings(enrichedModels.map(m => m.color)).join(', ');
  const sizeBreakdown = enrichedModels.length === 1
    ? enrichedModels[0].sizes.map(s => `${s.size}:${s.qty}`).join(', ')
    : enrichedModels.map(m => `${m.model}${m.color ? ' (' + m.color + ')' : ''} [${m.sizes.map(s => `${s.size}:${s.qty}`).join(', ')} · ${m.price_cny}¥]`).join('; ');

  const entries = [];
  enrichedModels.forEach(m => m.sizes.forEach(s => {
    entries.push({ model: m.model, color: m.color, size: s.size, qty: s.qty, unitCost: m.unit_cost_rub });
  }));

  return {
    record: {
      date: p.date, name: p.name, model: modelCol, color: colorCol,
      size_breakdown: sizeBreakdown, qty: totalQty,
      price_cny: Math.round((goodsCny / totalQty) * 10) / 10,
      cny_rate: cnyRate, cargo_cost: p.cargo_cost, cargo_currency: p.cargo_currency,
      usd_rate: p.usd_rate, rf_delivery: rf, total_cost_rub: totalCost,
      unit_cost_rub: avgUnit, note: p.note, items_json: JSON.stringify(enrichedModels)
    },
    entries, totalQty, totalCost
  };
}

function demoBuildRfBatch(p) {
  const cleanModels = (p.models || []).map(m => {
    const items = (m.items || []).filter(it => it.size && Number(it.qty) > 0);
    const qty = items.reduce((s, it) => s + Number(it.qty), 0);
    return { model: m.model.trim(), color: m.color.trim(), items, qty };
  }).filter(m => m.qty > 0);

  const totalQty = cleanModels.reduce((s, m) => s + m.qty, 0);
  if (totalQty <= 0) throw new Error('Укажите количество хотя бы для одного размера');

  const goodsSum = Math.round(cleanModels.reduce((s, m) => s + m.items.reduce((s2, it) => s2 + it.qty * it.price, 0), 0));
  const rfDelivery = Math.max(0, Math.round(Number(p.rf_delivery) || 0));
  const spread = Boolean(p.spread_delivery);
  const delivPerUnit = spread ? (rfDelivery / totalQty) : 0;
  const totalCost = Math.round(goodsSum + rfDelivery);

  const enrichedModels = cleanModels.map(m => ({
    model: m.model, color: m.color,
    items: m.items.map(it => ({
      size: it.size, qty: it.qty, price: it.price,
      unit_cost_rub: Math.round(it.price + delivPerUnit)
    }))
  }));

  const fmtItems = items => items.map(it =>
    spread && rfDelivery > 0
      ? `${it.size}: ${it.qty}×${it.price}₽ (себ. ${it.unit_cost_rub}₽)`
      : `${it.size}: ${it.qty}×${it.price}₽`
  ).join(', ');

  const modelCol = uniqueStrings(enrichedModels.map(m => m.model)).join(', ');
  const colorCol = uniqueStrings(enrichedModels.map(m => m.color)).join(', ');
  const breakdown = enrichedModels.length === 1
    ? fmtItems(enrichedModels[0].items)
    : enrichedModels.map(m => `${m.model}${m.color ? ' (' + m.color + ')' : ''} [${fmtItems(m.items)}]`).join('; ');

  const entries = [];
  enrichedModels.forEach(m => m.items.forEach(it => {
    entries.push({ model: m.model, color: m.color, size: it.size, qty: it.qty, unitCost: it.unit_cost_rub });
  }));

  return {
    record: {
      date: p.date, name: p.name, model: modelCol, color: colorCol,
      items_breakdown: breakdown, qty: totalQty, goods_sum_rub: goodsSum,
      rf_delivery: rfDelivery, spread_delivery: spread ? 'Да' : 'Нет',
      total_cost_rub: totalCost, note: p.note, items_json: JSON.stringify(enrichedModels)
    },
    entries, totalQty, totalCost
  };
}

function runDemoAction(action, p) {
  if (action === 'addBatch' || action === 'editBatch') {
    const built = demoBuildChinaBatch(p);
    if (action === 'addBatch') {
      const batchId = nextDemoId(state.batches, 'batch_id', 'B-', 3);
      state.batches.unshift({ batch_id: batchId, ...built.record });
      demoApplyBatchDiff(batchId, [], built.entries, false);
      return `Партия ${batchId} принята (${built.totalQty} шт., −${built.totalCost} ₽ с оборотки)`;
    } else {
      const idx = state.batches.findIndex(b => b.batch_id === p.batch_id);
      if (idx === -1) throw new Error('Партия не найдена');
      const backup = { ...state.batches[idx] };
      const oldEntries = [];
      getChinaBatchModels(backup).forEach(m => (m.sizes || []).forEach(s => {
        oldEntries.push({ model: m.model, color: m.color, size: s.size, qty: s.qty });
      }));
      state.batches[idx] = { batch_id: p.batch_id, ...built.record };
      try {
        demoApplyBatchDiff(p.batch_id, oldEntries, built.entries, Boolean(p.update_orders));
      } catch (err) {
        state.batches[idx] = backup;
        throw err;
      }
      return `Партия ${p.batch_id} обновлена (${built.totalCost} ₽)`;
    }
  }

  if (action === 'addRfBatch' || action === 'editRfBatch') {
    const built = demoBuildRfBatch(p);
    if (!state.rfBatches) state.rfBatches = [];
    if (action === 'addRfBatch') {
      const batchId = nextDemoId(state.rfBatches, 'batch_id', 'RF-', 3);
      state.rfBatches.unshift({ batch_id: batchId, ...built.record });
      demoApplyBatchDiff(batchId, [], built.entries, false);
      return `Партия РФ ${batchId} принята (${built.totalQty} шт., −${built.totalCost} ₽ с оборотки)`;
    } else {
      const idx = state.rfBatches.findIndex(b => b.batch_id === p.batch_id);
      if (idx === -1) throw new Error('Партия РФ не найдена');
      const backup = { ...state.rfBatches[idx] };
      const oldEntries = [];
      getRfBatchModels(backup).forEach(m => (m.items || []).forEach(it => {
        oldEntries.push({ model: m.model, color: m.color, size: it.size, qty: it.qty });
      }));
      state.rfBatches[idx] = { batch_id: p.batch_id, ...built.record };
      try {
        demoApplyBatchDiff(p.batch_id, oldEntries, built.entries, Boolean(p.update_orders));
      } catch (err) {
        state.rfBatches[idx] = backup;
        throw err;
      }
      return `Партия РФ ${p.batch_id} обновлена (${built.totalCost} ₽)`;
    }
  }

  if (action === 'archiveSku') {
    const item = state.inventory.find(x => x.sku === p.sku);
    if (!item) throw new Error('Позиция не найдена');
    if ((Number(item.in_delivery) || 0) > 0) {
      throw new Error(`Нельзя удалить модель: в работе/доставке сейчас ${item.in_delivery} шт.`);
    }
    item.available = 0;
    item.available_unit_ids = [];
    item.archived = true;
    return `Модель ${item.model} (${item.size}) перенесена в архив`;
  }

  if (action === 'createOrder') {
    const dupErr = getDuplicateAvitoOrderError(p.avito_url, p.avito_code, '');
    if (dupErr) throw new Error(dupErr);

    const item = state.inventory.find(x => x.sku === p.sku);
    if (!item || isFlagTrue(item.archived)) throw new Error('Выберите доступный товар из остатков');
    const qty = Math.max(1, Math.round(Number(p.qty) || 1));
    const status = p.status || 'Новый';
    const targetState = getStockState(status, false);

    if (!Array.isArray(item.available_unit_ids) || item.available_unit_ids.length < qty) {
      throw new Error(`Рассинхрон единиц по ${item.sku}: требуется ${qty}, доступно ID: ${(item.available_unit_ids || []).length}`);
    }

    demoTransition(p.sku, qty, 'NONE', targetState);
    const claimed = item.available_unit_ids.splice(0, qty);
    const id = claimed.length === 1 ? claimed[0] : claimed.join('+');
    const profit = isSoldStatus(status) ? Math.round((p.sale_price - item.unit_cost) * qty) : 0;

    state.orders.unshift({
      order_id: id, date: new Date().toISOString().slice(0, 16).replace('T', ' '),
      sku: item.sku, model: item.model, color: item.color, size: item.size,
      qty, sale_price: Number(p.sale_price), unit_cost: item.unit_cost, profit,
      status, avito_url: p.avito_url, note: p.note, updated_at: '',
      unit_id: claimed.join(', '), avito_code: (p.avito_code || '').trim()
    });
    return `Заказ #${id} создан (${status})`;
  }

  if (action === 'changeOrderStatus') {
    const ord = state.orders.find(x => String(x.order_id) === String(p.order_id));
    if (!ord) throw new Error('Заказ не найден');
    if (ord.status === p.new_status) return `Статус уже «${p.new_status}»`;
    const qty = Number(ord.qty) || 1;
    const isLegacy = (ord.status === 'Новый' && !ord.unit_id && String(ord.order_id).startsWith('ORD-'));
    const oldState = getStockState(ord.status, isLegacy);
    const newState = getStockState(p.new_status, false);

    const inv = state.inventory.find(x => x.sku === ord.sku);
    if (oldState === 'NONE' && newState !== 'NONE') {
      if (!inv || !Array.isArray(inv.available_unit_ids) || inv.available_unit_ids.length < qty) {
        throw new Error(`Рассинхрон единиц по ${ord.sku}: недостаточно свободных Unit ID`);
      }
    }

    demoTransition(ord.sku, qty, oldState, newState);

    if (inv) {
      if (!inv.available_unit_ids) inv.available_unit_ids = [];
      if (newState === 'NONE' && oldState !== 'NONE') {
        inv.available_unit_ids.push(...allocateDemoUnitIds(qty));
      } else if (oldState === 'NONE' && newState !== 'NONE') {
        const bound = inv.available_unit_ids.splice(0, qty);
        ord.unit_id = bound.join(', ');
      }
    }

    const old = ord.status;
    ord.status = p.new_status;
    ord.profit = isSoldStatus(p.new_status) ? Math.round((ord.sale_price - ord.unit_cost) * qty) : 0;
    if (p.new_status === 'Возвращён') return `#${ord.order_id}: товар возвращён в наличие с новым ID, заказ в архиве`;
    return `#${ord.order_id}: ${old} → ${p.new_status}`;
  }

  if (action === 'updateOrderCode') {
    const ord = state.orders.find(x => String(x.order_id) === String(p.order_id));
    if (!ord) throw new Error('Заказ не найден');
    const trimmed = String(p.avito_code || '').trim();
    if (trimmed) {
      const dupErr = getDuplicateAvitoOrderError('', trimmed, ord.order_id);
      if (dupErr) throw new Error(dupErr);
    }
    ord.avito_code = trimmed;
    return ord.avito_code ? `Код Авито для #${ord.order_id} сохранён` : `Код Авито очищен`;
  }

  if (action === 'deleteOrder') {
    const idx = state.orders.findIndex(x => String(x.order_id) === String(p.order_id));
    if (idx === -1) throw new Error('Заказ не найден');
    const ord = state.orders[idx];
    const qty = Math.max(1, Math.round(Number(ord.qty) || 1));
    const isLegacy = (ord.status === 'Новый' && !ord.unit_id && String(ord.order_id).startsWith('ORD-'));
    const curState = getStockState(ord.status, isLegacy);

    if (curState !== 'NONE') {
      demoTransition(ord.sku, qty, curState, 'NONE');
      const inv = state.inventory.find(x => x.sku === ord.sku);
      if (inv) {
        if (!inv.available_unit_ids) inv.available_unit_ids = [];
        inv.available_unit_ids.push(...allocateDemoUnitIds(qty));
      }
    }

    state.orders.splice(idx, 1);
    return `Заказ #${p.order_id} удалён`;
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
  refreshAllSkuPickers();
}

function statusBadgeClass(s) {
  return {
    'Новый': 'st-low',
    'В сборке': 'st-pack',
    'В доставке': 'st-blue',
    'Возврат в пути': 'st-return',
    'Продано': 'st-ok',
    'Выкуплен': 'st-ok',
    'Отменён': 'st-gray',
    'Возвращён': 'st-gray',
    'Отмена / Возврат': 'st-gray'
  }[s] || 'st-gray';
}

function displayStatusLabel(s) {
  return s === 'Выкуплен' ? 'Продано' : s;
}

function renderDashboard() {
  let avail = 0, deliv = 0, stockVal = 0, soldQty = 0;
  state.inventory.forEach(i => {
    soldQty += Number(i.sold) || 0;
    if (isFlagTrue(i.archived)) return;
    const a = Number(i.available) || 0;
    const d = Number(i.in_delivery) || 0;
    avail += a;
    deliv += d;
    stockVal += (a + d) * (Number(i.unit_cost) || 0);
  });

  let revenue = 0, profit = 0, packCount = 0;
  state.orders.forEach(o => {
    if (o.status === 'В сборке') packCount += 1;
    if (isSoldStatus(o.status)) {
      revenue += (Number(o.sale_price) || 0) * (Number(o.qty) || 1);
      profit += Number(o.profit) || 0;
    }
  });

  $('kpi-onhand').textContent = `${avail + deliv} шт`;
  $('kpi-split').textContent = `Свободно: ${avail} · В резерве/пути: ${deliv}`;
  $('kpi-stock-value').textContent = fmtRub(stockVal);
  $('kpi-profit').textContent = fmtRub(profit);
  if ($('kpi-profit-sub')) {
    $('kpi-profit-sub').textContent = `Продано: ${soldQty} шт · Выручка: ${fmtRub(revenue)}`;
  }

  const tabBadge = $('tab-pack-badge');
  tabBadge.textContent = packCount;
  tabBadge.classList.toggle('hidden', packCount === 0);

  const dashPackBtn = $('btn-dash-pack-filter');
  dashPackBtn.textContent = `В сборке: ${packCount}`;
  dashPackBtn.classList.toggle('hidden', packCount === 0);

  const activeOrders = state.orders.filter(o =>
    o.status === 'Новый' || o.status === 'В сборке' || o.status === 'В доставке' || o.status === 'Возврат в пути'
  );
  $('dashboard-active-orders').innerHTML = activeOrders.length
    ? activeOrders.slice(0, 8).map(o => {
      const cardExtra = o.status === 'Возврат в пути' ? 'card-return' : (o.status === 'В сборке' ? 'card-pack' : '');
      const hasCode = Boolean(String(o.avito_code || '').trim());
      return `
        <div class="item-card ${cardExtra}">
          <div class="row-between">
            <span><span class="order-id-pill">#${esc(o.order_id)}</span> <strong>${esc(o.model)}</strong> · ${esc(o.color)} (${esc(o.size)})</span>
            <span class="badge ${statusBadgeClass(o.status)}">${esc(displayStatusLabel(o.status))}</span>
          </div>
          <div class="row-between muted">
            <span>На руки: <b>${fmtRub(o.sale_price)}</b></span>
            <div style="display:flex; align-items:center; gap:8px;">
              ${hasCode ? `<button class="btn-barcode" onclick="openBarcodeModal('${esc(o.order_id)}')">║█║ Показать код</button>` : ''}
              ${safeUrl(o.avito_url) ? `<a class="avito-link" href="${esc(safeUrl(o.avito_url))}" target="_blank" rel="noopener">Авито ↗</a>` : ''}
            </div>
          </div>
          ${o.status === 'Возврат в пути' ? `
            <button class="btn-return-arrived" onclick="changeStatus('${esc(o.order_id)}', 'Возвращён')">
              📦 Пришло на склад → вернуть в наличие
            </button>
          ` : ''}
        </div>
      `;
    }).join('')
    : '<p class="muted">Активных заказов и возвратов пока нет.</p>';

  const activeInv = state.inventory.filter(i => !isFlagTrue(i.archived));
  const sortedInv = [...activeInv].sort((a, b) => (Number(b.sold) || 0) - (Number(a.sold) || 0)).slice(0, 6);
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
    if (isFlagTrue(i.archived)) return false;
    const unitIdsText = (i.available_unit_ids || []).join(' ');
    const text = `${i.sku} ${i.model} ${i.color} ${i.size} ${unitIdsText}`.toLowerCase();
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
      const uIds = Array.isArray(i.available_unit_ids) ? i.available_unit_ids : [];
      const shownIds = uIds.slice(0, 8);
      const restIds = uIds.length - shownIds.length;
      return `
        <tr>
          <td><strong>${esc(i.model)}</strong><br><span class="muted">${esc(i.color)} · ${esc(i.sku)}</span></td>
          <td><b>${esc(i.size)}</b></td>
          <td>
            <span class="badge ${stClass}">${av} шт</span>
            ${shownIds.length ? `
              <div class="unit-tags">
                ${shownIds.map(id => `<span class="unit-tag">${esc(id)}</span>`).join('')}
                ${restIds > 0 ? `<span class="unit-tag">+${restIds}</span>` : ''}
              </div>
            ` : ''}
          </td>
          <td>${i.in_delivery}</td>
          <td>${i.sold}</td>
          <td>${fmtRub(i.unit_cost)}</td>
          <td>
            <button class="btn-icon-del" title="Удалить (архивировать) модель" onclick="openArchiveSkuModal('${esc(i.sku)}')">🗑️</button>
          </td>
        </tr>
      `;
    }).join('')
    : '<tr><td colspan="7" class="muted">Ничего не найдено</td></tr>';
}

// ================= МОДАЛКА АРХИВАЦИИ МОДЕЛИ =================
function openArchiveSkuModal(sku) {
  const item = state.inventory.find(x => x.sku === sku);
  if (!item) return;
  pendingArchiveSku = sku;

  const inDeliv = Number(item.in_delivery) || 0;
  const avail = Number(item.available) || 0;

  $('archive-sku-info').innerHTML = `
    <strong>${esc(item.model)}</strong> · ${esc(item.color || 'Без цвета')} · Размер <b>${esc(item.size)}</b><br>
    <span class="muted">${esc(item.sku)} · Продано ранее: ${item.sold} шт · Свободно: ${avail} шт · В резерве/пути: ${inDeliv} шт</span>
  `;

  const confirmBtn = $('btn-confirm-archive');
  if (inDeliv > 0) {
    $('archive-sku-warn').innerHTML = `<span style="color:var(--red); font-weight:600;">Нельзя удалить: сейчас в заказах/доставке ${inDeliv} шт. Сначала завершите или удалите активные заказы по этой позиции.</span>`;
    confirmBtn.disabled = true;
  } else {
    $('archive-sku-warn').textContent = avail > 0
      ? `Модель и оставшиеся ${avail} шт скроются из «Остатков» и списка выбора в заказах. Вся история прошлых продаж и прибыль сохранятся.`
      : 'Модель скроется из «Остатков» и списка выбора в заказах. Вся история продаж и финансовая статистика сохранятся.';
    confirmBtn.disabled = false;
  }

  $('archive-sku-modal').classList.remove('hidden');
}

// ================= УМНЫЙ ВЫБОР МОДЕЛИ В БЫСТРОМ ЗАКАЗЕ =================
function syncOrderQtyWithStock(resetToOne = false) {
  const item = state.inventory.find(x => x.sku === $('ord-sku').value);
  const qtyInput = $('ord-qty');

  if (!item) {
    qtyInput.value = 1;
    qtyInput.removeAttribute('max');
    return;
  }

  const maxAvail = Math.max(1, Number(item.available) || 1);
  qtyInput.max = maxAvail;

  let cur = Math.round(Number(qtyInput.value) || 1);
  if (resetToOne) {
    cur = Math.min(1, maxAvail);
  } else {
    if (cur < 1) cur = 1;
    if (cur > maxAvail) cur = maxAvail;
  }
  qtyInput.value = cur;
}

function renderOrderSelect() {
  const sel = $('ord-sku');
  const prev = sel.value;
  const searchEl = $('ord-sku-search');
  const q = (searchEl ? searchEl.value : '').trim().toLowerCase();

  const inStockAll = state.inventory.filter(i => !isFlagTrue(i.archived) && (Number(i.available) || 0) > 0);
  const filtered = q
    ? inStockAll.filter(i => `${i.model} ${i.color} ${i.size} ${i.sku}`.toLowerCase().includes(q))
    : inStockAll;

  const emptyHint = $('ord-empty-hint');
  const submitBtn = $('ord-submit-btn');

  if (inStockAll.length === 0) {
    sel.innerHTML = '<option value="">Нет товаров в наличии</option>';
    sel.disabled = true;
    emptyHint.classList.remove('hidden');
    if (submitBtn) submitBtn.disabled = true;
  } else if (filtered.length === 0) {
    sel.innerHTML = '<option value="">По поиску ничего не найдено</option>';
    sel.disabled = false;
    emptyHint.classList.add('hidden');
    if (submitBtn) submitBtn.disabled = true;
  } else {
    sel.disabled = false;
    emptyHint.classList.add('hidden');
    sel.innerHTML = filtered.map(i => {
      const nextUid = (i.available_unit_ids && i.available_unit_ids[0]) ? ` · ID: ${i.available_unit_ids[0]}` : '';
      return `<option value="${esc(i.sku)}">${esc(i.model)} · ${esc(i.color)} · ${esc(i.size)} (свободно: ${i.available} | себ: ${i.unit_cost} ₽${esc(nextUid)})</option>`;
    }).join('');
    if (prev && filtered.some(i => i.sku === prev)) sel.value = prev;
    if (submitBtn && !isBusy) submitBtn.disabled = false;
  }

  syncOrderQtyWithStock(sel.value !== prev);
  updateOrderMarginPreview();
}

function updateOrderMarginPreview() {
  const item = state.inventory.find(x => x.sku === $('ord-sku').value);
  const qtyInput = $('ord-qty');
  const price = Number($('ord-price').value) || 0;
  const qty = Number(qtyInput.value) || 1;
  if (!item || !price) {
    $('ord-margin-preview').textContent = 'Прибыль: —';
    return;
  }
  const margin = Math.round((price - item.unit_cost) * qty);
  $('ord-margin-preview').textContent = `Чистая прибыль: ${margin >= 0 ? '+' : ''}${fmtRub(margin)}`;
}

// ================= ЗАКАЗЫ + ФИЛЬТРЫ СО СЧЁТЧИКАМИ =================
function renderOrderFilterChips() {
  const counts = {
    active_all: 0,
    'Новый': 0,
    'В сборке': 0,
    'В доставке': 0,
    'Возврат в пути': 0,
    'Продано': 0,
    archive: 0
  };

  state.orders.forEach(o => {
    const isArch = ARCHIVE_STATUSES.includes(o.status);
    if (!isArch) counts.active_all += 1;
    if (isArch) counts.archive += 1;
    else if (isSoldStatus(o.status)) counts['Продано'] += 1;
    else if (counts[o.status] !== undefined) counts[o.status] += 1;
  });

  const defs = [
    { key: 'active_all', label: 'Актуальные' },
    { key: 'Новый', label: 'Новый' },
    { key: 'В сборке', label: '📦 В сборке', extraClass: 'chip-pack' },
    { key: 'В доставке', label: 'В доставке' },
    { key: 'Возврат в пути', label: '↩️ Возврат' },
    { key: 'Продано', label: 'Продано' },
    { key: 'archive', label: 'Архив' }
  ];

  $('orders-filter-chips').innerHTML = defs.map(d => `
    <button type="button"
      class="chip ${d.extraClass || ''} ${currentOrderFilter === d.key ? 'active' : ''}"
      onclick="setOrderFilter('${d.key}')">
      <span>${d.label}</span>
      <span class="chip-count">${counts[d.key] || 0}</span>
    </button>
  `).join('');
}

function setOrderFilter(filterKey) {
  currentOrderFilter = filterKey;
  renderOrders();
}

function renderOrders() {
  renderOrderFilterChips();

  const filter = currentOrderFilter;
  const list = state.orders.filter(o => {
    const isArch = ARCHIVE_STATUSES.includes(o.status);
    if (filter === 'active_all') return !isArch;
    if (filter === 'archive') return isArch;
    if (filter === 'Продано') return isSoldStatus(o.status);
    return o.status === filter;
  });

  $('orders-list').innerHTML = list.length
    ? list.map(o => {
      const link = safeUrl(o.avito_url);
      const isReturn = o.status === 'Возврат в пути';
      const isPack = o.status === 'В сборке';
      const isArch = ARCHIVE_STATUSES.includes(o.status);
      const cardExtra = isReturn ? 'card-return' : (isPack ? 'card-pack' : (isArch ? 'card-archive' : ''));
      const code = String(o.avito_code || '').trim();
      const soldCurrent = isSoldStatus(o.status);

      return `
        <div class="item-card ${cardExtra}">
          <div class="row-between">
            <span class="order-id-pill">#${esc(o.order_id)}</span>
            <div style="display:flex; align-items:center; gap:6px;">
              <span class="badge ${statusBadgeClass(o.status)}">${esc(displayStatusLabel(o.status))}</span>
              <button class="btn-icon-del" title="Удалить заказ полностью" onclick="deleteOrder('${esc(o.order_id)}')">🗑️</button>
            </div>
          </div>
          <div><b>${esc(o.model)}</b> · ${esc(o.color)} · Размер <b>${esc(o.size)}</b> (${o.qty} шт)</div>
          <div class="row-between muted">
            <span>На руки: <b>${fmtRub(o.sale_price)}</b> (себ. ${fmtRub(o.unit_cost)})</span>
            <span>Прибыль: <b style="color:${Number(o.profit) > 0 ? 'var(--green)' : 'inherit'}">${fmtRub(o.profit)}</b></span>
          </div>
          ${o.note ? `<div class="muted">📝 ${esc(o.note)}</div>` : ''}

          <div class="row-between">
            ${code
              ? `<button type="button" class="btn-barcode" onclick="openBarcodeModal('${esc(o.order_id)}')">║█║ Показать код</button>`
              : `<button type="button" class="btn btn-sm btn-outline" onclick="promptEditAvitoCode('${esc(o.order_id)}')">+ Код Авито</button>`
            }
            ${link ? `<a class="avito-link" href="${esc(link)}" target="_blank" rel="noopener">🔗 Открыть Авито ↗</a>` : ''}
          </div>

          ${isReturn ? `
            <button class="btn-return-arrived" onclick="changeStatus('${esc(o.order_id)}', 'Возвращён')">
              📦 Пришло на склад → вернуть в наличие (в архив)
            </button>
          ` : ''}

          <div class="status-btns">
            <button class="${o.status === 'Новый' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'Новый')">Новый</button>
            <button class="btn-st-pack ${o.status === 'В сборке' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'В сборке')">В сборке</button>
            <button class="${o.status === 'В доставке' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'В доставке')">В доставке</button>
            <button class="${soldCurrent ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'Продано')">Продано</button>
            <button class="btn-st-return ${o.status === 'Возврат в пути' ? 'current' : ''}" onclick="changeStatus('${esc(o.order_id)}', 'Возврат в пути')">↩️ Возврат</button>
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
  if (!confirm(`Удалить заказ #${orderId} полностью?\nЕсли товар был в резерве, доставке или продан, он вернётся на склад с новым Unit ID.`)) {
    return;
  }
  sendAction('deleteOrder', { order_id: orderId });
}

// ================= ОКНО ШТРИХ-КОДА ПВЗ (JSBARCODE CODE128) =================
function openBarcodeModal(orderId) {
  const ord = state.orders.find(x => String(x.order_id) === String(orderId));
  if (!ord) return;
  const code = String(ord.avito_code || '').trim();
  if (!code) {
    promptEditAvitoCode(orderId);
    return;
  }
  if (!/^[\x20-\x7E]+$/.test(code)) {
    toast('Код содержит недопустимые для штрих-кода символы (используйте цифры и латиницу)');
    return;
  }
  if (typeof JsBarcode === 'undefined') {
    toast('Библиотека штрих-кодов не загрузилась — проверьте интернет');
    return;
  }

  currentBarcodeOrderId = String(ord.order_id);
  $('barcode-order-meta').textContent = `#${ord.order_id} · ${ord.model} (${ord.size})`;
  $('barcode-text').textContent = code;
  $('barcode-svg').innerHTML = '';

  try {
    JsBarcode('#barcode-svg', code, {
      format: 'CODE128',
      lineColor: '#000000',
      background: '#ffffff',
      width: 2.6,
      height: 115,
      margin: 24,
      displayValue: false
    });
  } catch (err) {
    toast('Не удалось построить штрих-код: ' + err.message);
    return;
  }

  $('barcode-modal').classList.remove('hidden');
}

async function promptEditAvitoCode(orderId) {
  const ord = state.orders.find(x => String(x.order_id) === String(orderId));
  const current = ord ? String(ord.avito_code || '') : '';
  const next = prompt(`Введите код заказа Авито для #${orderId} (цифры/латиница):`, current);
  if (next === null) return;
  const trimmed = next.trim();
  if (trimmed && !/^[\x20-\x7E]+$/.test(trimmed)) {
    toast('Для штрих-кода CODE128 используйте только цифры и латинские символы');
    return;
  }
  if (trimmed) {
    const dupErr = getDuplicateAvitoOrderError('', trimmed, orderId);
    if (dupErr) {
      toast(dupErr);
      return;
    }
  }
  const ok = await sendAction('updateOrderCode', { order_id: orderId, avito_code: trimmed });
  if (ok && !$('barcode-modal').classList.contains('hidden')) {
    if (trimmed) openBarcodeModal(orderId);
    else $('barcode-modal').classList.add('hidden');
  }
}

// ================= ПАРТИИ КИТАЙ (МУЛЬТИ-МОДЕЛЬНЫЕ ФОРМЫ + ВЫБОР ПО SKU) =================
function refreshModelBlockTitles(containerId) {
  const blocks = $(containerId).querySelectorAll('.model-block');
  blocks.forEach((blk, idx) => {
    blk.querySelector('.model-block-title').textContent = `Модель #${idx + 1}`;
    const delBtn = blk.querySelector('.btn-del-model');
    if (delBtn) delBtn.classList.toggle('hidden', blocks.length <= 1);
  });
}

function appendChinaCustomSizeRow(wrapEl, onChangeFn, sizeName = '', qtyVal = 0) {
  const chip = document.createElement('div');
  chip.className = 'custom-size-row';
  chip.innerHTML = `
    <input type="text" class="cm-csz-name" placeholder="Разм." value="${esc(sizeName)}">
    <input type="number" class="cm-csz-qty" min="0" value="${Number(qtyVal) || 0}" placeholder="шт">
    <button type="button" title="Удалить размер">×</button>
  `;
  chip.querySelector('button').addEventListener('click', () => {
    chip.remove();
    onChangeFn();
  });
  const qtyInp = chip.querySelector('.cm-csz-qty');
  bindZeroClear(qtyInp);
  chip.querySelectorAll('input').forEach(inp => inp.addEventListener('input', onChangeFn));
  wrapEl.appendChild(chip);
  return chip;
}

function applySkuPickToChinaBlock(blk, pickVal, onChangeFn) {
  if (!pickVal) return;
  let model = '', color = '', targetSize = '';

  if (pickVal.startsWith('SKU::')) {
    const skuCode = pickVal.slice(5);
    const inv = (state.inventory || []).find(i => i.sku === skuCode);
    if (!inv) return;
    model = inv.model || '';
    color = inv.color || '';
    targetSize = String(inv.size || '').trim().toUpperCase();
  } else if (pickVal.startsWith('MC::')) {
    const parts = pickVal.slice(4).split('||');
    model = parts[0] || '';
    color = parts[1] || '';
  }

  blk.querySelector('.cm-model').value = model;
  blk.querySelector('.cm-color').value = color;

  const lastCny = findLastChinaPriceCny(model, color);
  const priceInp = blk.querySelector('.cm-price-cny');
  if (lastCny && (!priceInp.value || Number(priceInp.value) === 0)) {
    priceInp.value = lastCny;
  }

  if (targetSize) {
    let targetQtyInp = blk.querySelector(`.cm-size-input[data-size="${targetSize}"]`);
    if (!targetQtyInp) {
      const customWrap = blk.querySelector('.custom-sizes-wrap');
      const existingCustom = Array.from(customWrap.querySelectorAll('.custom-size-row'))
        .find(r => r.querySelector('.cm-csz-name').value.trim().toUpperCase() === targetSize);
      const chip = existingCustom || appendChinaCustomSizeRow(customWrap, onChangeFn, targetSize, 0);
      targetQtyInp = chip.querySelector('.cm-csz-qty');
    }
    if (targetQtyInp) targetQtyInp.focus();
  }

  onChangeFn();
}

function addChinaModelBlock(containerId, onChangeFn, data = null) {
  const blk = document.createElement('div');
  blk.className = 'model-block';

  const sizeMap = {};
  const customSizes = [];
  if (data && Array.isArray(data.sizes)) {
    data.sizes.forEach(s => {
      const sz = String(s.size || '').trim().toUpperCase();
      if (DEFAULT_SIZES.includes(sz)) {
        sizeMap[sz] = (sizeMap[sz] || 0) + (Number(s.qty) || 0);
      } else if (sz && Number(s.qty) > 0) {
        customSizes.push({ size: sz, qty: Number(s.qty) || 0 });
      }
    });
  }

  blk.innerHTML = `
    <div class="model-block-head">
      <span class="model-block-title">Модель #1</span>
      <button type="button" class="btn btn-sm btn-outline btn-del-model">✕ Удалить модель</button>
    </div>
    <div class="sku-quick-pick">
      <span class="sku-quick-pick-label">⚡ По SKU:</span>
      <select class="sku-quick-select">${buildSkuQuickPickerOptionsHtml()}</select>
    </div>
    <div class="model-fields-3">
      <label>
        Модель товара
        <input type="text" class="cm-model" placeholder="Zip-худи Adidas" value="${esc(data ? data.model : '')}" required>
      </label>
      <label>
        Цвет
        <input type="text" class="cm-color" placeholder="Чёрный" value="${esc(data ? data.color : '')}">
      </label>
      <label>
        Цена 1 шт (¥)
        <input type="number" class="cm-price-cny" step="0.1" min="0" placeholder="120" value="${data && data.price_cny !== undefined ? Number(data.price_cny) : ''}" required>
      </label>
    </div>
    <div>
      <div class="row-between" style="margin-bottom:6px;">
        <span class="field-title" style="margin:0;">Количество по размерам (шт)</span>
        <button type="button" class="btn btn-sm btn-outline btn-cm-add-sz">+ Свой размер</button>
      </div>
      <div class="sizes-row">
        ${DEFAULT_SIZES.map(sz => `
          <label>${sz} <input class="cm-size-input" data-size="${sz}" type="number" min="0" value="${sizeMap[sz] || 0}"></label>
        `).join('')}
      </div>
      <div class="custom-sizes-wrap"></div>
    </div>
  `;

  blk.querySelector('.sku-quick-select').addEventListener('change', e => {
    applySkuPickToChinaBlock(blk, e.target.value, onChangeFn);
  });

  const customWrap = blk.querySelector('.custom-sizes-wrap');
  customSizes.forEach(cs => appendChinaCustomSizeRow(customWrap, onChangeFn, cs.size, cs.qty));

  blk.querySelector('.btn-cm-add-sz').addEventListener('click', () => {
    const chip = appendChinaCustomSizeRow(customWrap, onChangeFn, '', 0);
    chip.querySelector('.cm-csz-name').focus();
    onChangeFn();
  });

  blk.querySelector('.btn-del-model').addEventListener('click', () => {
    blk.remove();
    refreshModelBlockTitles(containerId);
    onChangeFn();
  });

  blk.querySelectorAll('.cm-size-input').forEach(bindZeroClear);
  blk.querySelectorAll('input').forEach(inp => inp.addEventListener('input', onChangeFn));
  $(containerId).appendChild(blk);
  refreshModelBlockTitles(containerId);
}

function collectChinaModels(containerId) {
  const models = [];
  $(containerId).querySelectorAll('.model-block').forEach(blk => {
    const model = blk.querySelector('.cm-model').value.trim();
    const color = blk.querySelector('.cm-color').value.trim();
    const price_cny = Math.max(0, Number(blk.querySelector('.cm-price-cny').value) || 0);
    const merged = {};

    blk.querySelectorAll('.cm-size-input').forEach(inp => {
      const q = Math.max(0, Math.round(Number(inp.value) || 0));
      if (q > 0) merged[inp.dataset.size] = (merged[inp.dataset.size] || 0) + q;
    });
    blk.querySelectorAll('.custom-size-row').forEach(row => {
      const sz = row.querySelector('.cm-csz-name').value.trim().toUpperCase();
      const q = Math.max(0, Math.round(Number(row.querySelector('.cm-csz-qty').value) || 0));
      if (sz && q > 0) merged[sz] = (merged[sz] || 0) + q;
    });

    const sizes = Object.keys(merged).map(size => ({ size, qty: merged[size] }));
    const qty = sizes.reduce((s, x) => s + x.qty, 0);
    if (qty > 0) models.push({ model, color, price_cny, sizes, qty });
  });
  return models;
}

function calcChinaPreview(containerId, prefix) {
  const models = collectChinaModels(containerId);
  const totalQty = models.reduce((s, m) => s + m.qty, 0);
  const cnyRate = Number($(prefix + '-cny-rate').value) || 0;
  const cargo = Number($(prefix + '-cargo-cost').value) || 0;
  const cur = $(prefix + '-cargo-cur').value;
  const usdRate = cur === 'USD' ? (Number($(prefix + '-usd-rate').value) || 1) : 1;
  const rf = Number($(prefix + '-rf-delivery').value) || 0;

  $(prefix + '-usd-wrap').classList.toggle('hidden', cur !== 'USD');

  if (totalQty === 0) {
    $(prefix + '-calc-preview').textContent = 'Итого: 0 шт · Партия: 0 ₽';
    return;
  }

  const goodsRub = models.reduce((s, m) => s + m.qty * m.price_cny * cnyRate, 0);
  const delivRub = cargo * usdRate + rf;
  const total = Math.round(goodsRub + delivRub);
  const delivPerUnit = delivRub / totalQty;

  if (models.length === 1) {
    const unit = Math.round(total / totalQty);
    $(prefix + '-calc-preview').textContent = `Итого: ${totalQty} шт · Партия: ${fmtRub(total)} · Себест: ${fmtRub(unit)}/шт`;
  } else {
    const parts = models.map(m => `${m.model || 'Модель'}: ${fmtRub(m.price_cny * cnyRate + delivPerUnit)}/шт`).join(' · ');
    $(prefix + '-calc-preview').textContent = `Итого: ${totalQty} шт · Партия: ${fmtRub(total)} (${parts})`;
  }
}

function updateBatchPreview() { calcChinaPreview('china-models-list', 'b'); }
function updateEditChinaPreview() { calcChinaPreview('ec-models-list', 'ec'); }

function initChinaCreateForm() {
  $('china-models-list').innerHTML = '';
  addChinaModelBlock('china-models-list', updateBatchPreview);
  updateBatchPreview();
}

function openEditChinaModal(batchId) {
  const b = state.batches.find(x => x.batch_id === batchId);
  if (!b) return;
  $('edit-china-title').textContent = `Редактирование партии Китай (${b.batch_id})`;
  $('ec-id').value = b.batch_id;
  $('ec-date').value = String(b.date || '').slice(0, 10);
  $('ec-name').value = b.name || '';
  $('ec-cny-rate').value = Number(b.cny_rate) || 0;
  $('ec-cargo-cost').value = Number(b.cargo_cost) || 0;
  $('ec-cargo-cur').value = b.cargo_currency === 'USD' ? 'USD' : 'RUB';
  $('ec-usd-rate').value = Number(b.usd_rate) || 95;
  $('ec-rf-delivery').value = Number(b.rf_delivery) || 0;
  $('ec-note').value = b.note || '';
  $('ec-update-orders').checked = false;

  $('ec-models-list').innerHTML = '';
  const models = getChinaBatchModels(b);
  models.forEach(m => addChinaModelBlock('ec-models-list', updateEditChinaPreview, m));

  updateEditChinaPreview();
  $('edit-china-modal').classList.remove('hidden');
}

function renderBatches() {
  $('batches-list').innerHTML = state.batches.length
    ? state.batches.map(b => {
      const models = getChinaBatchModels(b);
      return `
        <div class="item-card">
          <div class="row-between">
            <strong>${esc(b.batch_id)} · ${esc(b.name)}</strong>
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="badge st-ok">${fmtRub(b.total_cost_rub)} (${b.qty} шт)</span>
              <button class="btn btn-sm btn-outline" onclick="openEditChinaModal('${esc(b.batch_id)}')">✏️ Редактировать</button>
            </div>
          </div>
          ${models.map(m => `
            <div class="batch-model-line">
              <b>${esc(m.model)}</b>${m.color ? ' (' + esc(m.color) + ')' : ''} —
              [${(m.sizes || []).map(s => `${esc(s.size)}:${s.qty}`).join(', ')}] ·
              ${m.price_cny}¥ · себест. <b>${fmtRub(m.unit_cost_rub)}/шт</b>
            </div>
          `).join('')}
          <div class="muted">
            Дата: ${esc(String(b.date || '').slice(0, 10))} · Курс: ${b.cny_rate}₽ · Карго: ${b.cargo_cost} ${esc(b.cargo_currency)} · РФ: ${fmtRub(b.rf_delivery)}
            ${b.note ? ' · 📝 ' + esc(b.note) : ''}
          </div>
        </div>
      `;
    }).join('')
    : '<p class="muted">Партий пока нет.</p>';
}

// ================= ПАРТИИ РФ (МУЛЬТИ-МОДЕЛЬНЫЕ ФОРМЫ + ВЫБОР ПО SKU) =================
function appendRfSizeRow(listEl, onChangeFn, sizeValue = '', qtyValue = 0, priceValue = '') {
  const row = document.createElement('div');
  row.className = 'rf-size-row';
  row.innerHTML = `
    <input type="text" class="rf-sz-name" placeholder="Размер" value="${esc(sizeValue)}">
    <input type="number" class="rf-sz-qty" min="0" value="${Number(qtyValue) || 0}" placeholder="0">
    <input type="number" class="rf-sz-price" min="0" step="1" value="${priceValue !== '' && priceValue !== undefined ? Number(priceValue) : ''}" placeholder="Цена ₽">
    <span class="rf-row-sum">0 ₽</span>
    <button type="button" class="btn-del-row" title="Удалить строку">×</button>
  `;
  row.querySelector('.btn-del-row').addEventListener('click', () => {
    row.remove();
    onChangeFn();
  });
  bindZeroClear(row.querySelector('.rf-sz-qty'));
  row.querySelectorAll('input').forEach(inp => inp.addEventListener('input', onChangeFn));
  listEl.appendChild(row);
  return row;
}

function applySkuPickToRfBlock(blk, pickVal, onChangeFn) {
  if (!pickVal) return;
  let model = '', color = '', targetSize = '';

  if (pickVal.startsWith('SKU::')) {
    const skuCode = pickVal.slice(5);
    const inv = (state.inventory || []).find(i => i.sku === skuCode);
    if (!inv) return;
    model = inv.model || '';
    color = inv.color || '';
    targetSize = String(inv.size || '').trim().toUpperCase();
  } else if (pickVal.startsWith('MC::')) {
    const parts = pickVal.slice(4).split('||');
    model = parts[0] || '';
    color = parts[1] || '';
  }

  blk.querySelector('.rm-model').value = model;
  blk.querySelector('.rm-color').value = color;

  const listEl = blk.querySelector('.rf-sizes-list');

  // Проставляем последние известные закупочные цены по размерам, если поля цен пустые
  listEl.querySelectorAll('.rf-size-row').forEach(row => {
    const sz = row.querySelector('.rf-sz-name').value.trim().toUpperCase();
    const priceInp = row.querySelector('.rf-sz-price');
    if (sz && !priceInp.value) {
      const lastPrice = findLastRfPriceRub(model, color, sz);
      if (lastPrice) priceInp.value = Math.round(lastPrice);
    }
  });

  if (targetSize) {
    let targetRow = Array.from(listEl.querySelectorAll('.rf-size-row'))
      .find(r => r.querySelector('.rf-sz-name').value.trim().toUpperCase() === targetSize);

    if (!targetRow) {
      const lastPrice = findLastRfPriceRub(model, color, targetSize);
      targetRow = appendRfSizeRow(listEl, onChangeFn, targetSize, 0, lastPrice ? Math.round(lastPrice) : '');
    } else {
      const priceInp = targetRow.querySelector('.rf-sz-price');
      if (!priceInp.value) {
        const lastPrice = findLastRfPriceRub(model, color, targetSize);
        if (lastPrice) priceInp.value = Math.round(lastPrice);
      }
    }

    targetRow.querySelector('.rf-sz-qty').focus();
  }

  onChangeFn();
}

function addRfModelBlock(containerId, onChangeFn, data = null) {
  const blk = document.createElement('div');
  blk.className = 'model-block';
  blk.innerHTML = `
    <div class="model-block-head">
      <span class="model-block-title">Модель #1</span>
      <button type="button" class="btn btn-sm btn-outline btn-del-model">✕ Удалить модель</button>
    </div>
    <div class="sku-quick-pick">
      <span class="sku-quick-pick-label">⚡ По SKU:</span>
      <select class="sku-quick-select">${buildSkuQuickPickerOptionsHtml()}</select>
    </div>
    <div class="model-fields-2">
      <label>
        Модель товара
        <input type="text" class="rm-model" placeholder="Джинсы Baggy" value="${esc(data ? data.model : '')}" required>
      </label>
      <label>
        Цвет
        <input type="text" class="rm-color" placeholder="Синий" value="${esc(data ? data.color : '')}">
      </label>
    </div>
    <div>
      <div class="row-between" style="margin-bottom:6px;">
        <span class="field-title" style="margin:0;">Размеры, количество и цена за 1 шт (₽)</span>
        <button type="button" class="btn btn-sm btn-outline btn-rm-add-sz">+ Свой размер</button>
      </div>
      <div class="rf-size-head">
        <span>Размер</span>
        <span>Кол-во (шт)</span>
        <span>Цена 1 шт (₽)</span>
        <span class="rf-sum-col">Сумма</span>
        <span></span>
      </div>
      <div class="rf-sizes-list"></div>
    </div>
  `;

  blk.querySelector('.sku-quick-select').addEventListener('change', e => {
    applySkuPickToRfBlock(blk, e.target.value, onChangeFn);
  });

  const listEl = blk.querySelector('.rf-sizes-list');
  if (data && Array.isArray(data.items) && data.items.length) {
    const bySize = {};
    data.items.forEach(it => bySize[String(it.size).toUpperCase()] = it);
    const allSizes = [...DEFAULT_SIZES];
    data.items.forEach(it => {
      const s = String(it.size).toUpperCase();
      if (!allSizes.includes(s)) allSizes.push(s);
    });
    allSizes.forEach(sz => {
      const f = bySize[sz];
      appendRfSizeRow(listEl, onChangeFn, sz, f ? f.qty : 0, f ? f.price : '');
    });
  } else {
    DEFAULT_SIZES.forEach(sz => appendRfSizeRow(listEl, onChangeFn, sz, 0, ''));
  }

  blk.querySelector('.btn-rm-add-sz').addEventListener('click', () => {
    const row = appendRfSizeRow(listEl, onChangeFn, '', 0, '');
    row.querySelector('.rf-sz-name').focus();
  });

  blk.querySelector('.btn-del-model').addEventListener('click', () => {
    blk.remove();
    refreshModelBlockTitles(containerId);
    onChangeFn();
  });

  blk.querySelectorAll('.rm-model, .rm-color').forEach(inp => inp.addEventListener('input', onChangeFn));
  $(containerId).appendChild(blk);
  refreshModelBlockTitles(containerId);
}

function collectRfModels(containerId) {
  const models = [];
  $(containerId).querySelectorAll('.model-block').forEach(blk => {
    const model = blk.querySelector('.rm-model').value.trim();
    const color = blk.querySelector('.rm-color').value.trim();
    const items = [];
    blk.querySelectorAll('.rf-size-row').forEach(row => {
      const size = row.querySelector('.rf-sz-name').value.trim().toUpperCase();
      const qty = Math.max(0, Math.round(Number(row.querySelector('.rf-sz-qty').value) || 0));
      const price = Math.max(0, Number(row.querySelector('.rf-sz-price').value) || 0);
      row.querySelector('.rf-row-sum').textContent = fmtRub(qty * price);
      if (size && qty > 0) items.push({ size, qty, price });
    });
    const qty = items.reduce((s, it) => s + it.qty, 0);
    if (qty > 0) models.push({ model, color, items, qty });
  });
  return models;
}

function calcRfPreview(containerId, deliveryId, spreadId, outId) {
  const models = collectRfModels(containerId);
  const totalQty = models.reduce((s, m) => s + m.qty, 0);
  const goodsSum = models.reduce((s, m) => s + m.items.reduce((s2, it) => s2 + it.qty * it.price, 0), 0);
  const delivery = Math.max(0, Number($(deliveryId).value) || 0);
  const spread = $(spreadId).checked;
  const total = Math.round(goodsSum + delivery);

  if (totalQty === 0) {
    $(outId).textContent = 'Итого: 0 шт · Сумма: 0 ₽';
    return;
  }

  const perUnitAdd = spread ? (delivery / totalQty) : 0;
  if (models.length === 1) {
    const details = models[0].items.map(it => `${it.size}: ${Math.round(it.price + perUnitAdd)} ₽/шт`).join(' · ');
    $(outId).textContent = `Итого: ${totalQty} шт · Всего: ${fmtRub(total)} (${details})`;
  } else {
    const addTxt = spread && delivery > 0 ? ` (+${Math.round(perUnitAdd)} ₽/шт доставка)` : '';
    $(outId).textContent = `Моделей: ${models.length} · Итого: ${totalQty} шт · Всего: ${fmtRub(total)}${addTxt}`;
  }
}

function updateRfBatchPreview() {
  calcRfPreview('rf-models-list', 'rf-delivery', 'rf-spread-delivery', 'rf-calc-preview');
}

function updateEditRfPreview() {
  calcRfPreview('erf-models-list', 'erf-delivery', 'erf-spread-delivery', 'erf-calc-preview');
}

function initRfCreateForm() {
  $('rf-models-list').innerHTML = '';
  addRfModelBlock('rf-models-list', updateRfBatchPreview);
  updateRfBatchPreview();
}

function openEditRfModal(batchId) {
  const b = (state.rfBatches || []).find(x => x.batch_id === batchId);
  if (!b) return;
  $('edit-rf-title').textContent = `Редактирование партии РФ (${b.batch_id})`;
  $('erf-id').value = b.batch_id;
  $('erf-date').value = String(b.date || '').slice(0, 10);
  $('erf-name').value = b.name || '';
  $('erf-delivery').value = Number(b.rf_delivery) || 0;
  $('erf-spread-delivery').checked = (b.spread_delivery === 'Да' || b.spread_delivery === true);
  $('erf-note').value = b.note || '';
  $('erf-update-orders').checked = false;

  $('erf-models-list').innerHTML = '';
  const models = getRfBatchModels(b);
  models.forEach(m => addRfModelBlock('erf-models-list', updateEditRfPreview, m));

  updateEditRfPreview();
  $('edit-rf-modal').classList.remove('hidden');
}

function renderRfBatches() {
  const list = state.rfBatches || [];
  $('rf-batches-list').innerHTML = list.length
    ? list.map(b => {
      const models = getRfBatchModels(b);
      return `
        <div class="item-card">
          <div class="row-between">
            <strong>${esc(b.batch_id)} · ${esc(b.name)}</strong>
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="badge st-ok">${fmtRub(b.total_cost_rub)} (${b.qty} шт)</span>
              <button class="btn btn-sm btn-outline" onclick="openEditRfModal('${esc(b.batch_id)}')">✏️ Редактировать</button>
            </div>
          </div>
          ${models.map(m => `
            <div class="batch-model-line">
              <b>${esc(m.model)}</b>${m.color ? ' (' + esc(m.color) + ')' : ''} —
              ${(m.items || []).map(it => `${esc(it.size)}: ${it.qty}×${it.price}₽ (себ. ${it.unit_cost_rub || it.price}₽)`).join(', ')}
            </div>
          `).join('')}
          <div class="muted">
            Дата: ${esc(String(b.date || '').slice(0, 10))} · Товар: ${fmtRub(b.goods_sum_rub)} · Доставка РФ: ${fmtRub(b.rf_delivery)} (в себест.: ${esc(b.spread_delivery)})
            ${b.note ? ' · 📝 ' + esc(b.note) : ''}
          </div>
        </div>
      `;
    }).join('')
    : '<p class="muted">Партий из РФ пока нет.</p>';
}

// ================= СОБЫТИЯ =================
document.querySelectorAll('.nav-btn').forEach(btn =>
  btn.addEventListener('click', () => switchTab(btn.dataset.tab))
);

document.querySelectorAll('.zero-clear').forEach(bindZeroClear);

['inv-search', 'inv-filter-size', 'inv-filter-stock'].forEach(id =>
  $(id).addEventListener('input', renderInventory)
);
$('ord-sku-search').addEventListener('input', renderOrderSelect);
$('ord-sku').addEventListener('change', () => {
  syncOrderQtyWithStock(true);
  updateOrderMarginPreview();
});
$('ord-qty').addEventListener('input', () => {
  syncOrderQtyWithStock(false);
  updateOrderMarginPreview();
});
$('ord-price').addEventListener('input', updateOrderMarginPreview);

['b-cny-rate', 'b-cargo-cost', 'b-cargo-cur', 'b-usd-rate', 'b-rf-delivery'].forEach(id =>
  $(id).addEventListener('input', updateBatchPreview)
);
['ec-cny-rate', 'ec-cargo-cost', 'ec-cargo-cur', 'ec-usd-rate', 'ec-rf-delivery'].forEach(id =>
  $(id).addEventListener('input', updateEditChinaPreview)
);

$('btn-china-add-model').addEventListener('click', () => {
  addChinaModelBlock('china-models-list', updateBatchPreview);
  updateBatchPreview();
});
$('btn-ec-add-model').addEventListener('click', () => {
  addChinaModelBlock('ec-models-list', updateEditChinaPreview);
  updateEditChinaPreview();
});

$('btn-rf-add-model').addEventListener('click', () => {
  addRfModelBlock('rf-models-list', updateRfBatchPreview);
  updateRfBatchPreview();
});
$('btn-erf-add-model').addEventListener('click', () => {
  addRfModelBlock('erf-models-list', updateEditRfPreview);
  updateEditRfPreview();
});

$('rf-delivery').addEventListener('input', updateRfBatchPreview);
$('rf-spread-delivery').addEventListener('change', updateRfBatchPreview);
$('erf-delivery').addEventListener('input', updateEditRfPreview);
$('erf-spread-delivery').addEventListener('change', updateEditRfPreview);

$('btn-close-ec').addEventListener('click', () => $('edit-china-modal').classList.add('hidden'));
$('btn-close-erf').addEventListener('click', () => $('edit-rf-modal').classList.add('hidden'));

// Модалка штрих-кода
$('btn-close-barcode').addEventListener('click', () => $('barcode-modal').classList.add('hidden'));
$('btn-close-barcode-bottom').addEventListener('click', () => $('barcode-modal').classList.add('hidden'));
$('btn-edit-barcode-code').addEventListener('click', () => {
  if (currentBarcodeOrderId) promptEditAvitoCode(currentBarcodeOrderId);
});

// Модалка архивации модели
const closeArchiveModal = () => {
  $('archive-sku-modal').classList.add('hidden');
  pendingArchiveSku = '';
};
$('btn-close-archive').addEventListener('click', closeArchiveModal);
$('btn-cancel-archive').addEventListener('click', closeArchiveModal);
$('btn-confirm-archive').addEventListener('click', async () => {
  if (!pendingArchiveSku) return;
  const sku = pendingArchiveSku;
  const ok = await sendAction('archiveSku', { sku });
  if (ok) closeArchiveModal();
});

$('order-form').addEventListener('submit', async e => {
  e.preventDefault();
  const sku = $('ord-sku').value;
  if (!sku) {
    toast('Нет товаров в наличии');
    return;
  }
  syncOrderQtyWithStock(false);

  const avitoCode = $('ord-avito-code').value.trim();
  const avitoUrl = normalizeAvitoUrl($('ord-url').value);

  if (avitoCode && !/^[\x20-\x7E]+$/.test(avitoCode)) {
    toast('Код для штрих-кода должен содержать только цифры и латиницу');
    return;
  }

  // Проверка антидубля по номеру и коду Авито до отправки
  const dupErr = getDuplicateAvitoOrderError(avitoUrl, avitoCode, '');
  if (dupErr) {
    toast(dupErr);
    return;
  }

  const ok = await sendAction('createOrder', {
    sku,
    qty: Number($('ord-qty').value) || 1,
    sale_price: Number($('ord-price').value) || 0,
    status: $('ord-status').value,
    avito_code: avitoCode,
    avito_url: avitoUrl,
    note: $('ord-note').value.trim()
  });
  if (ok) {
    $('ord-avito-code').value = '';
    $('ord-url').value = '';
    $('ord-note').value = '';
    $('ord-qty').value = 1;
  }
});

$('batch-form').addEventListener('submit', async e => {
  e.preventDefault();
  const models = collectChinaModels('china-models-list');
  if (!models.length) {
    toast('Укажите количество хотя бы для одного размера');
    return;
  }
  if (models.some(m => !m.model)) {
    toast('Заполните название модели');
    return;
  }
  const ok = await sendAction('addBatch', {
    date: $('b-date').value,
    name: $('b-name').value.trim(),
    models,
    cny_rate: Number($('b-cny-rate').value) || 0,
    cargo_cost: Number($('b-cargo-cost').value) || 0,
    cargo_currency: $('b-cargo-cur').value,
    usd_rate: Number($('b-usd-rate').value) || 1,
    rf_delivery: Number($('b-rf-delivery').value) || 0,
    note: $('b-note').value.trim()
  });
  if (ok) {
    initChinaCreateForm();
    $('b-cargo-cost').value = 0;
    $('b-rf-delivery').value = 0;
    $('b-note').value = '';
    updateBatchPreview();
  }
});

$('edit-china-form').addEventListener('submit', async e => {
  e.preventDefault();
  const models = collectChinaModels('ec-models-list');
  if (!models.length) {
    toast('Укажите количество хотя бы для одного размера');
    return;
  }
  if (models.some(m => !m.model)) {
    toast('Заполните название модели');
    return;
  }
  const ok = await sendAction('editBatch', {
    batch_id: $('ec-id').value,
    date: $('ec-date').value,
    name: $('ec-name').value.trim(),
    models,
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
  const models = collectRfModels('rf-models-list');
  if (!models.length) {
    toast('Укажите количество и цену хотя бы для одного размера');
    return;
  }
  if (models.some(m => !m.model)) {
    toast('Заполните название модели');
    return;
  }
  const ok = await sendAction('addRfBatch', {
    date: $('rf-date').value,
    name: $('rf-name').value.trim(),
    models,
    rf_delivery: Number($('rf-delivery').value) || 0,
    spread_delivery: $('rf-spread-delivery').checked,
    note: $('rf-note').value.trim()
  });
  if (ok) {
    initRfCreateForm();
    $('rf-delivery').value = 0;
    $('rf-note').value = '';
    updateRfBatchPreview();
  }
});

$('edit-rf-form').addEventListener('submit', async e => {
  e.preventDefault();
  const models = collectRfModels('erf-models-list');
  if (!models.length) {
    toast('Укажите количество хотя бы для одного размера');
    return;
  }
  if (models.some(m => !m.model)) {
    toast('Заполните название модели');
    return;
  }
  const ok = await sendAction('editRfBatch', {
    batch_id: $('erf-id').value,
    date: $('erf-date').value,
    name: $('erf-name').value.trim(),
    models,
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
  safeStorageSet(CFG_KEY, config);
  $('settings-modal').classList.add('hidden');
  loadData();
});
$('btn-reset-demo').addEventListener('click', () => {
  safeStorageRemove(DEMO_KEY);
  loadData();
  toast('Демо-данные сброшены');
});
$('btn-refresh').addEventListener('click', loadData);

// Старт
const todayStr = new Date().toISOString().slice(0, 10);
$('b-date').value = todayStr;
$('rf-date').value = todayStr;
initChinaCreateForm();
initRfCreateForm();
loadData();