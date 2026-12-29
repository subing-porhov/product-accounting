// ================= КОНФИГ, РЕЕСТР ХУКОВ, ИЗОЛИРОВАННЫЙ SWR-КЭШ И ОЧЕРЕДЬ =================
const CFG_KEY = 'resell_cfg_v1';
const DEMO_KEY = 'resell_demo_data_v2';
const DEMO_UNIT_SEQ_KEY = 'resell_demo_unit_seq_v2';
const CLIENT_SCHEMA_VERSION = '2026-12-v4';
const SWR_PREFIX = 'zalt_swr_v2_';
const FETCH_TIMEOUT_MS = 22000;
const NETWORK_RETRY_DELAY_MS = 900;
const ROLLBACK_HISTORY_MAX = 30;

const ZaltHooks = {
  _modules: {},
  _renderHandlers: [],
  _busyHandlers: [],
  _tabChangeHandlers: [],
  _serverPatchHandlers: [],
  _actionHandlers: {},
  _beforeActionHandlers: [],
  _afterActionHandlers: [],
  registerModule(name, hooks) {
    if (!name || !hooks || this._modules[name]) return;
    this._modules[name] = hooks;
    if (typeof hooks.onRender === 'function') this._renderHandlers.push(hooks.onRender);
    if (typeof hooks.onBusy === 'function') this._busyHandlers.push(hooks.onBusy);
    if (typeof hooks.onTabChange === 'function') this._tabChangeHandlers.push(hooks.onTabChange);
    if (typeof hooks.onServerPatch === 'function') this._serverPatchHandlers.push(hooks.onServerPatch);
    if (typeof hooks.beforeAction === 'function') this._beforeActionHandlers.push(hooks.beforeAction);
    if (typeof hooks.afterAction === 'function') this._afterActionHandlers.push(hooks.afterAction);
    if (Array.isArray(hooks.actions) && typeof hooks.handleAction === 'function') {
      hooks.actions.forEach(act => { this._actionHandlers[act] = hooks.handleAction; });
    }
  }
};
window.ZaltHooks = ZaltHooks;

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
    return true;
  } catch (err) {
    console.warn(`Ошибка записи ${key} в localStorage:`, err);
    return false;
  }
}

function safeStorageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch (err) {
    console.warn(`Ошибка удаления ${key} из localStorage:`, err);
  }
}

function getStoredDemoUnitSeq() {
  try {
    const n = parseInt(localStorage.getItem(DEMO_UNIT_SEQ_KEY) || '0', 10);
    return !isNaN(n) && n > 0 ? n : 0;
  } catch (err) {
    return 0;
  }
}

function saveStoredDemoUnitSeq(seq) {
  const num = Math.max(0, Math.round(Number(seq) || 0));
  if (num <= 0) return;
  try {
    const prev = getStoredDemoUnitSeq();
    if (num > prev) {
      localStorage.setItem(DEMO_UNIT_SEQ_KEY, String(num));
    }
  } catch (err) {}
}

function hashString(str) {
  const s = String(str || '').trim();
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function getEnvFingerprint() {
  const url = config && config.url ? String(config.url).trim() : '';
  const key = config && config.key ? String(config.key).trim() : '';
  const origin = (typeof location !== 'undefined' && location.origin && location.origin !== 'null')
    ? location.origin
    : 'local';
  return {
    url,
    keyHash: hashString(key),
    urlHash: hashString(url),
    envHash: hashString(`${CLIENT_SCHEMA_VERSION}||${origin}||${url}||${key}`)
  };
}

function getSwrCacheKey() {
  const fp = getEnvFingerprint();
  if (!fp.url) return '';
  return `${SWR_PREFIX}${CLIENT_SCHEMA_VERSION}_${fp.urlHash}_${fp.envHash}`;
}

function cloneState(obj) {
  try {
    return structuredClone(obj);
  } catch (e) {
    return JSON.parse(JSON.stringify(obj));
  }
}

function stripPendingFlags(s) {
  if (!s || typeof s !== 'object') return s;
  ['batches', 'rfBatches', 'inventory', 'orders', 'finance', 'financeSplits'].forEach(key => {
    if (Array.isArray(s[key])) {
      s[key].forEach(item => {
        if (item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, '_pending')) {
          delete item._pending;
        }
      });
    }
  });
  return s;
}

function hasAnyPendingFlags(s) {
  if (!s || typeof s !== 'object') return false;
  const keys = ['batches', 'rfBatches', 'inventory', 'orders', 'finance', 'financeSplits'];
  for (let k = 0; k < keys.length; k++) {
    const arr = s[keys[k]];
    if (Array.isArray(arr) && arr.some(item => item && item._pending)) return true;
  }
  return false;
}

function normalizeStateArrays(s) {
  const out = s && typeof s === 'object' ? s : {};
  if (!Array.isArray(out.batches)) out.batches = [];
  if (!Array.isArray(out.rfBatches)) out.rfBatches = [];
  if (!Array.isArray(out.inventory)) out.inventory = [];
  if (!Array.isArray(out.orders)) out.orders = [];
  if (!Array.isArray(out.finance)) out.finance = [];
  if (!Array.isArray(out.financeSplits)) out.financeSplits = [];
  if (!Array.isArray(out.logs)) out.logs = [];
  out.unitSeq = Math.max(0, Number(out.unitSeq) || 0);
  out.dataVersion = Math.max(0, Number(out.dataVersion) || 0);
  out.schemaVersion = String(out.schemaVersion || '');
  return out;
}

function getSafeConfirmedSnapshot() {
  if (confirmedState && typeof confirmedState === 'object') {
    return stripPendingFlags(normalizeStateArrays(cloneState(confirmedState)));
  }
  if (state && typeof state === 'object') {
    return stripPendingFlags(normalizeStateArrays(cloneState(state)));
  }
  return normalizeStateArrays({});
}

function loadSwrCache() {
  const key = getSwrCacheKey();
  if (!key) return null;
  const fp = getEnvFingerprint();
  const entry = safeStorageGet(key, null);
  if (!entry || !entry.data || !Array.isArray(entry.data.inventory)) return null;
  if (entry.schemaVersion !== CLIENT_SCHEMA_VERSION || entry.envHash !== fp.envHash) return null;
  return { ts: Number(entry.ts) || 0, data: stripPendingFlags(normalizeStateArrays(entry.data)) };
}

function saveSwrCache(data) {
  const key = getSwrCacheKey();
  if (!key || !data) return;
  const fp = getEnvFingerprint();
  const cleanData = stripPendingFlags(normalizeStateArrays(cloneState(data)));
  const payload = {
    ts: Date.now(),
    schemaVersion: CLIENT_SCHEMA_VERSION,
    envHash: fp.envHash,
    data: cleanData
  };
  if (!safeStorageSet(key, payload)) {
    const slim = { ...cleanData, logs: [] };
    safeStorageSet(key, {
      ts: Date.now(),
      schemaVersion: CLIENT_SCHEMA_VERSION,
      envHash: fp.envHash,
      data: slim
    });
  }
}

function makeRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

let config = safeStorageGet(CFG_KEY, { url: '', key: '' });
let state = normalizeStateArrays({});
let confirmedState = null;
let mutationQueue = [];
let rollbackHistory = [];
let isQueueProcessing = false;
let isRevalidating = false;
let pendingRefreshAfterQueue = false;
let fetchEpoch = 0;
let isBusy = false;
let lastConflictBanner = '';
let currentActiveTab = 'dashboard';
let initialLoadStarted = false;
window._isOptimisticPass = false;
window._zaltInitialLoadDone = false;

const ALL_TABS = ['dashboard', 'inventory', 'orders', 'batches', 'rf-batches', 'finance'];
const dirtyTabs = new Set(ALL_TABS);
let lastOrderSelectSig = '';
let lastSkuPickersSig = '';

let currentOrderFilter = 'active_all';
let currentBarcodeOrderId = '';
let pendingArchiveSku = '';
let pendingConfirmAction = null;

const ARCHIVE_STATUSES = ['Отменён', 'Возвращён', 'Отмена / Возврат'];
const DEFAULT_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const STOCK_MUTATING_ACTIONS = new Set([
  'addBatch',
  'editBatch',
  'addRfBatch',
  'editRfBatch',
  'createOrder',
  'changeOrderStatus',
  'deleteOrder',
  'archiveSku'
]);

const ACTION_LABELS = {
  addBatch: 'Приёмка партии Китай',
  editBatch: 'Редактирование партии Китай',
  addRfBatch: 'Приёмка партии РФ',
  editRfBatch: 'Редактирование партии РФ',
  archiveSku: 'Архивация модели',
  createOrder: 'Создание заказа',
  changeOrderStatus: 'Смена статуса заказа',
  updateOrderCode: 'Обновление кода Авито',
  deleteOrder: 'Удаление заказа',
  addFinanceEntry: 'Финансовая операция',
  deleteFinanceEntry: 'Удаление фин. записи',
  fixProfitSplit: 'Фиксация сплита',
  addSelfPayout: 'Выплата себе',
  deleteFinanceSplit: 'Удаление сплита/выплаты',
  syncSoldOrdersToFinance: 'Синхронизация продаж',
  syncBatchesToFinance: 'Синхронизация партий',
  verifySchema: 'Проверка схемы'
};

function recordRollbackEvent(entry) {
  rollbackHistory.unshift({
    ts: new Date().toISOString(),
    request_id: entry.request_id || '',
    action: entry.action || '',
    label: ACTION_LABELS[entry.action] || entry.action || '',
    reason: entry.reason || '',
    parent_request_id: entry.parent_request_id || '',
    kind: entry.kind || 'server_error'
  });
  if (rollbackHistory.length > ROLLBACK_HISTORY_MAX) {
    rollbackHistory.length = ROLLBACK_HISTORY_MAX;
  }
}

window.ZaltQueueDiagnostics = {
  getQueue: () => cloneState(mutationQueue),
  getRollbackHistory: () => cloneState(rollbackHistory),
  clearRollbackHistory: () => { rollbackHistory = []; }
};

const DEMO_INITIAL = {
  unitSeq: 5,
  dataVersion: 1,
  schemaVersion: CLIENT_SCHEMA_VERSION,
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
  const str = String(s || '').trim();
  return str === 'Продано' || str === 'Выкуплен';
}

function normIdFront(v) {
  return String(v || '').trim().toUpperCase();
}

function getActiveTab() {
  return currentActiveTab;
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

function bindZeroClear(inp) {
  if (!inp || inp.dataset.zeroClearBound === '1') return;
  inp.dataset.zeroClearBound = '1';

  inp.addEventListener('focus', () => {
    if (inp.value === '0') inp.value = '';
    else if (inp.value) {
      try { inp.select(); } catch (e) {}
    }
  });
  inp.addEventListener('input', () => {
    if (/^0\d+/.test(inp.value)) inp.value = inp.value.replace(/^0+/, '') || '0';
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
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 4200);
}

// ================= НЕБЛОКИРУЮЩИЕ МОДАЛКИ (ПОДТВЕРЖДЕНИЕ И КОД АВИТО) =================
function closeConfirmModal() {
  const modal = $('confirm-modal');
  if (modal) modal.classList.add('hidden');
  pendingConfirmAction = null;
}

function openConfirmModal(opts = {}) {
  const modal = $('confirm-modal');
  if (!modal) {
    if (typeof opts.onConfirm === 'function') opts.onConfirm();
    return;
  }
  const titleEl = $('confirm-modal-title');
  const msgEl = $('confirm-modal-msg');
  const okBtn = $('btn-ok-confirm');

  if (titleEl) titleEl.textContent = opts.title || 'Подтвердите действие';
  if (msgEl) msgEl.textContent = opts.message || '';
  if (okBtn) {
    okBtn.textContent = opts.confirmText || 'Удалить';
    okBtn.className = opts.danger === false ? 'btn btn-primary' : 'btn btn-danger';
  }
  pendingConfirmAction = typeof opts.onConfirm === 'function' ? opts.onConfirm : null;
  modal.classList.remove('hidden');
  if (okBtn) {
    setTimeout(() => { try { okBtn.focus(); } catch (e) {} }, 20);
  }
}

function closeAvitoCodeModal() {
  const modal = $('avito-code-modal');
  if (modal) modal.classList.add('hidden');
  if ($('avito-code-error')) {
    $('avito-code-error').textContent = '';
    $('avito-code-error').classList.add('hidden');
  }
}

function validateAvitoCodeInput() {
  const inp = $('avito-code-input');
  const errEl = $('avito-code-error');
  const saveBtn = $('btn-save-avito-code');
  const orderId = $('avito-code-order-id') ? $('avito-code-order-id').value : '';
  if (!inp || !errEl || !saveBtn) return { ok: true, value: '' };

  const trimmed = inp.value.trim();
  let errMsg = '';
  if (trimmed && !/^[\x20-\x7E]+$/.test(trimmed)) {
    errMsg = 'Для штрих-кода CODE128 допустимы только цифры и латинские символы (ASCII).';
  } else if (trimmed) {
    errMsg = getDuplicateAvitoOrderError('', trimmed, orderId);
  }

  errEl.textContent = errMsg;
  errEl.classList.toggle('hidden', !errMsg);
  saveBtn.disabled = Boolean(errMsg);
  return { ok: !errMsg, value: trimmed, error: errMsg };
}

function updateSyncPill(text, tone = '', title = '') {
  const el = $('sync-status');
  if (!el) return;
  if (!text) {
    el.classList.add('hidden');
    el.textContent = '';
    el.title = '';
    el.className = 'sync-pill hidden';
    return;
  }
  el.textContent = text;
  el.title = title || '';
  el.className = `sync-pill${tone ? ' ' + tone : ''}`;
}

function renderTabByName(tabName, opts = {}) {
  dirtyTabs.delete(tabName);
  if (tabName === 'dashboard') {
    renderDashboard();
    ZaltHooks._renderHandlers.forEach(fn => {
      try { fn({ ...opts, targetTab: 'dashboard' }); } catch (err) { console.error('onRender hook error:', err); }
    });
  } else if (tabName === 'inventory') {
    renderInventory();
  } else if (tabName === 'orders') {
    renderOrderSelect(opts);
    renderOrders();
  } else if (tabName === 'batches') {
    renderBatches();
    refreshAllSkuPickers('tab-batches');
  } else if (tabName === 'rf-batches') {
    renderRfBatches();
    refreshAllSkuPickers('tab-rf-batches');
  } else if (tabName === 'finance') {
    ZaltHooks._renderHandlers.forEach(fn => {
      try { fn({ ...opts, targetTab: 'finance' }); } catch (err) { console.error('onRender hook error:', err); }
    });
  }
}

function switchTab(tabName) {
  const prevTab = currentActiveTab;
  currentActiveTab = tabName;
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tabName));

  if (dirtyTabs.has(tabName)) {
    renderTabByName(tabName, { reason: 'tab_switch' });
  }
  if (prevTab !== tabName) {
    ZaltHooks._tabChangeHandlers.forEach(fn => {
      try { fn(tabName, prevTab); } catch (err) { console.error('onTabChange hook error:', err); }
    });
  }
}

function openOrdersWithFilter(filterKey) {
  currentOrderFilter = filterKey;
  const wasDirty = dirtyTabs.has('orders');
  switchTab('orders');
  if (!wasDirty) {
    renderOrders();
  }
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

function computeMaxUnitSeq(st, includeDemoHighWater = false) {
  let seq = Math.max(0, Number(st && st.unitSeq) || 0);
  const scan = raw => {
    String(raw || '').split(/[,+\s]+/).forEach(t => {
      const s = t.trim().toUpperCase().replace(/^~/, '');
      if (/^[0-9A-Z]{3,4}$/.test(s)) {
        const n = parseInt(s, 36);
        if (!isNaN(n) && n > seq) seq = n;
      }
    });
  };
  ((st && st.orders) || []).forEach(o => { scan(o.order_id); scan(o.unit_id); });
  ((st && st.inventory) || []).forEach(i => (i.available_unit_ids || []).forEach(scan));
  ((st && st.logs) || []).forEach(l => {
    const eid = String((l && l.entity_id) || '').trim();
    if (/^[0-9A-Z]{3,4}(\+[0-9A-Z]{3,4})*$/i.test(eid)) scan(eid);
  });

  if (includeDemoHighWater && !isLiveMode()) {
    seq = Math.max(seq, getStoredDemoUnitSeq());
  }
  return seq;
}

// В оптимистичном проходе выдаём временные ID с префиксом «~» (никогда не конфликтуют с серверными Base36)
function allocateDemoUnitIds(count) {
  const isOpt = Boolean(window._isOptimisticPass);
  let seq = computeMaxUnitSeq(state, !isOpt && !isLiveMode());
  const prefix = isOpt ? '~' : '';
  const out = [];
  for (let i = 0; i < count; i++) {
    seq += 1;
    out.push(prefix + toBase36Id(seq));
  }
  state.unitSeq = seq;
  if (!isOpt && !isLiveMode()) {
    saveStoredDemoUnitSeq(seq);
  }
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

function refreshAllSkuPickers(scopeElId = '') {
  const root = scopeElId ? $(scopeElId) : document;
  if (!root) return;
  const html = buildSkuQuickPickerOptionsHtml();
  const sig = hashString(html);
  lastSkuPickersSig = sig;

  root.querySelectorAll('.sku-quick-select').forEach(sel => {
    if (document.activeElement === sel) return;
    if (sel.dataset.pickerSig === sig) return;
    const prev = sel.value;
    sel.innerHTML = html;
    sel.dataset.pickerSig = sig;
    if (prev && Array.from(sel.options).some(o => o.value === prev)) {
      sel.value = prev;
    }
  });
}

// ================= API СЛОЙ: SWR-КЭШ + ОПТИМИСТИЧНЫЙ UI + ОЧЕРЕДЬ С КАСКАДНЫМ ОТКАТОМ =================
function isLiveMode() {
  return Boolean(config && config.url && String(config.url).trim());
}

function updateBadge() {
  const b = $('connection-badge');
  const verifyBtn = $('btn-verify-schema');
  if (isLiveMode()) {
    b.textContent = 'Google Таблица';
    b.className = 'badge badge-live';
    if (verifyBtn) verifyBtn.classList.remove('hidden');
  } else {
    b.textContent = 'Демо-режим';
    b.className = 'badge badge-demo';
    if (verifyBtn) verifyBtn.classList.add('hidden');
    updateSyncPill('');
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function applyServerPatch(targetState, patch, dataVer) {
  if (!targetState || !patch) return false;
  let patched = false;

  if (patch.type === 'updateOrderCode') {
    const found = (targetState.orders || []).find(o => normIdFront(o.order_id) === normIdFront(patch.order_id));
    if (found) {
      found.avito_code = patch.avito_code;
      found.updated_at = patch.updated_at;
      if (Object.prototype.hasOwnProperty.call(found, '_pending')) {
        delete found._pending;
      }
      patched = true;
    }
  }

  if (dataVer && Number(dataVer) > (Number(targetState.dataVersion) || 0)) {
    targetState.dataVersion = Number(dataVer);
  }

  ZaltHooks._serverPatchHandlers.forEach(fn => {
    try { fn(targetState, patch, dataVer); } catch (err) { console.error('onServerPatch hook error:', err); }
  });

  return patched;
}

// Возвращает копию payload с перепривязанным SKU без мутации исходного task.payload (для ретраев и диагностики)
function resolveTaskReferencesAgainstConfirmed(task, baseState) {
  const resolvedPayload = cloneState((task && task.payload) || {});
  if (!task || !baseState) return resolvedPayload;
  const invList = baseState.inventory || [];

  if ((task.action === 'createOrder' || task.action === 'archiveSku') && task.meta && task.meta.skuKey) {
    const origSku = resolvedPayload.sku;
    const byExact = invList.find(i => normIdFront(i.sku) === normIdFront(origSku));
    if (!byExact || skuKey(byExact.model, byExact.color, byExact.size) !== task.meta.skuKey) {
      const byKey = invList.find(i => !isFlagTrue(i.archived) && skuKey(i.model, i.color, i.size) === task.meta.skuKey);
      if (byKey) {
        if (!task.meta.originalSku && origSku) {
          task.meta.originalSku = origSku;
        }
        task.meta.resolvedSku = byKey.sku;
        resolvedPayload.sku = byKey.sku;
      }
    }
  }

  return resolvedPayload;
}

function getReplayInventoryConsistencyError(beforeState, afterState, action) {
  if (!STOCK_MUTATING_ACTIONS.has(action)) return '';
  const beforeBySku = new Map();
  ((beforeState && beforeState.inventory) || []).forEach(item => {
    beforeBySku.set(normIdFront(item.sku), item);
  });

  const afterInv = (afterState && afterState.inventory) || [];
  for (let i = 0; i < afterInv.length; i++) {
    const item = afterInv[i];
    const avail = Number(item.available) || 0;
    const inDeliv = Number(item.in_delivery) || 0;
    const sold = Number(item.sold) || 0;
    const unitIds = Array.isArray(item.available_unit_ids) ? item.available_unit_ids : [];
    const beforeItem = beforeBySku.get(normIdFront(item.sku));

    if (avail < 0 || inDeliv < 0 || sold < 0) {
      return `Некорректный отрицательный остаток по ${item.sku} при реплее ${action} (avail=${avail}, in_delivery=${inDeliv}, sold=${sold})`;
    }

    if (isFlagTrue(item.archived)) {
      const wasCleanOrUnarchived = !beforeItem || !isFlagTrue(beforeItem.archived) ||
        ((Number(beforeItem.available) || 0) === 0 && ((beforeItem.available_unit_ids || []).length === 0));
      if ((wasCleanOrUnarchived || action === 'archiveSku') && (avail !== 0 || unitIds.length !== 0)) {
        return `Рассинхрон архивной позиции ${item.sku} при реплее ${action} (avail=${avail}, unit_ids=${unitIds.length})`;
      }
      continue;
    }

    const beforeConsistent = !beforeItem ||
      isFlagTrue(beforeItem.archived) ||
      ((Array.isArray(beforeItem.available_unit_ids) ? beforeItem.available_unit_ids.length : 0) === (Number(beforeItem.available) || 0));

    if (beforeConsistent && unitIds.length !== avail) {
      return `Рассинхрон available_unit_ids по ${item.sku} при реплее ${action} (свободно=${avail}, ID=${unitIds.length})`;
    }
  }

  return '';
}

function hasQueuedOrderForSku(skuCode, targetSkuKey) {
  const skuNorm = normIdFront(skuCode);
  return mutationQueue.some(q => {
    if (!q || q.action !== 'createOrder') return false;
    const qSku = normIdFront(q.payload && q.payload.sku);
    const qResolved = normIdFront(q.meta && q.meta.resolvedSku);
    const qKey = (q.meta && q.meta.skuKey) || '';
    return (skuNorm && (qSku === skuNorm || qResolved === skuNorm)) || (targetSkuKey && qKey === targetSkuKey);
  });
}

function findPendingParentRequestId(action, payload) {
  if (!mutationQueue.length) return '';

  if ((action === 'createOrder' || action === 'archiveSku') && payload && payload.sku) {
    const inv = (state.inventory || []).find(i => normIdFront(i.sku) === normIdFront(payload.sku));
    if (inv && inv._pending) {
      const targetKey = skuKey(inv.model, inv.color, inv.size);
      for (let i = mutationQueue.length - 1; i >= 0; i--) {
        const m = mutationQueue[i].meta || {};
        if (Array.isArray(m.createdSkuKeys) && m.createdSkuKeys.includes(targetKey)) {
          return mutationQueue[i].requestId;
        }
      }
    }
  }

  if ((action === 'editBatch' || action === 'editRfBatch') && payload && payload.batch_id) {
    const targetBatchId = normIdFront(payload.batch_id);
    for (let i = mutationQueue.length - 1; i >= 0; i--) {
      const m = mutationQueue[i].meta || {};
      if (m.createdBatchId && normIdFront(m.createdBatchId) === targetBatchId) {
        return mutationQueue[i].requestId;
      }
    }
  }

  if ((action === 'changeOrderStatus' || action === 'updateOrderCode' || action === 'deleteOrder') && payload && payload.order_id) {
    const targetOrderId = normIdFront(payload.order_id);
    for (let i = mutationQueue.length - 1; i >= 0; i--) {
      const m = mutationQueue[i].meta || {};
      if (m.createdOrderId && normIdFront(m.createdOrderId) === targetOrderId) {
        return mutationQueue[i].requestId;
      }
    }
  }

  if (action === 'deleteFinanceEntry' && payload && payload.entry_id) {
    const targetEntryId = normIdFront(payload.entry_id);
    for (let i = mutationQueue.length - 1; i >= 0; i--) {
      const m = mutationQueue[i].meta || {};
      if (m.createdEntryId && normIdFront(m.createdEntryId) === targetEntryId) {
        return mutationQueue[i].requestId;
      }
    }
  }

  if (action === 'deleteFinanceSplit' && payload && payload.split_id) {
    const targetSplitId = normIdFront(payload.split_id);
    for (let i = mutationQueue.length - 1; i >= 0; i--) {
      const m = mutationQueue[i].meta || {};
      if (m.createdSplitId && normIdFront(m.createdSplitId) === targetSplitId) {
        return mutationQueue[i].requestId;
      }
    }
  }

  return '';
}

// Безопасный реплей очереди поверх confirmedState: очищает зависшие _pending, проверяет целостность единиц и отсекает конфликтующие зависимости
function replayPendingOptimistic(baseState, queueItems, failedRequestId = '') {
  const prevState = state;
  const prevFlag = window._isOptimisticPass;
  const safeBase = (baseState && typeof baseState === 'object') ? baseState : getSafeConfirmedSnapshot();
  let draft = stripPendingFlags(normalizeStateArrays(cloneState(safeBase)));
  const validQueue = [];
  const dropped = [];
  const droppedRequestIds = new Set();
  if (failedRequestId) droppedRequestIds.add(failedRequestId);

  window._isOptimisticPass = true;
  try {
    for (let i = 0; i < queueItems.length; i++) {
      const qItem = queueItems[i];
      const parentId = qItem.meta && qItem.meta.parentRequestId;

      if (parentId && droppedRequestIds.has(parentId)) {
        droppedRequestIds.add(qItem.requestId);
        const reason = `Отменено из-за ошибки связанной операции (${parentId.slice(0, 8)})`;
        console.warn(`[ZALT replay] Каскадный откат ${qItem.action} [${qItem.requestId}]: ${reason}`);
        dropped.push({
          task: qItem,
          parentRequestId: parentId,
          reason
        });
        continue;
      }

      const beforeTask = cloneState(draft);
      const resolvedPayload = resolveTaskReferencesAgainstConfirmed(qItem, beforeTask);
      state = draft;
      try {
        const res = executeLocalActionDetailed(qItem.action, resolvedPayload);
        const consistencyErr = getReplayInventoryConsistencyError(beforeTask, draft, qItem.action);
        if (consistencyErr) {
          throw new Error(consistencyErr);
        }
        if (res.meta) {
          if (res.meta.orderId && qItem.action === 'createOrder') qItem.meta.createdOrderId = res.meta.orderId;
          if (res.meta.batchId && (qItem.action === 'addBatch' || qItem.action === 'addRfBatch')) {
            qItem.meta.createdBatchId = res.meta.batchId;
          }
          if (res.meta.createdSkuKeys) qItem.meta.createdSkuKeys = res.meta.createdSkuKeys;
          if (res.meta.archivedSkuKey) qItem.meta.archivedSkuKey = res.meta.archivedSkuKey;
          if (res.meta.entryId && qItem.action === 'addFinanceEntry') qItem.meta.createdEntryId = res.meta.entryId;
          if (res.meta.splitId && (qItem.action === 'fixProfitSplit' || qItem.action === 'addSelfPayout')) {
            qItem.meta.createdSplitId = res.meta.splitId;
          }
        }
        validQueue.push(qItem);
      } catch (err) {
        draft = beforeTask;
        droppedRequestIds.add(qItem.requestId);
        const reason = err.message || 'Зависимость нарушена';
        console.warn(`[ZALT replay] Откат операции ${qItem.action} [${qItem.requestId}]: ${reason}`);
        dropped.push({
          task: qItem,
          parentRequestId: parentId || failedRequestId || '',
          reason
        });
      }
    }
  } finally {
    window._isOptimisticPass = prevFlag;
    state = prevState;
  }

  // Если валидных задач в очереди не осталось, гарантируем отсутствие любых _pending флагов
  if (validQueue.length === 0) {
    stripPendingFlags(draft);
  }

  return { state: draft, validQueue, dropped };
}

function refreshSyncIndicator() {
  if (!isLiveMode()) {
    updateSyncPill('');
    return;
  }
  if (mutationQueue.length > 0) {
    updateSyncPill(`⏳ Сохранение (${mutationQueue.length})…`, 'warn');
  } else if (isRevalidating) {
    updateSyncPill('🔄 Обновление…', '');
  } else if (lastConflictBanner) {
    updateSyncPill(`⚠ ${lastConflictBanner}`, 'err', 'Нажмите, чтобы обновить данные с сервера');
  } else if (confirmedState) {
    updateSyncPill('✓ Синхронизировано', 'ok');
  } else {
    updateSyncPill('');
  }
}

async function loadData(opts = {}) {
  const force = Boolean(opts && opts.force);
  updateBadge();

  if (!isLiveMode()) {
    const saved = safeStorageGet(DEMO_KEY, null);
    state = (saved && Array.isArray(saved.inventory) && Array.isArray(saved.orders))
      ? stripPendingFlags(normalizeStateArrays(saved))
      : stripPendingFlags(normalizeStateArrays(structuredClone(DEMO_INITIAL)));
    state.unitSeq = computeMaxUnitSeq(state, true);
    saveStoredDemoUnitSeq(state.unitSeq);
    confirmedState = null;
    mutationQueue = [];
    lastConflictBanner = '';
    safeStorageSet(DEMO_KEY, state);
    window._zaltInitialLoadDone = true;
    renderAll({ reason: 'load' });
    syncOpenBarcodeModal();
    return;
  }

  if (mutationQueue.length > 0) {
    pendingRefreshAfterQueue = true;
    refreshSyncIndicator();
    if (force) toast(`Идёт сохранение (${mutationQueue.length}) — обновим сразу после`);
    return;
  }

  const cached = !force ? loadSwrCache() : null;
  if (cached && !confirmedState) {
    confirmedState = cloneState(cached.data);
    state = cloneState(cached.data);
    window._zaltInitialLoadDone = true;
    renderAll({ reason: 'cache' });
    syncOpenBarcodeModal();
  }

  const myEpoch = ++fetchEpoch;
  const startEnvHash = getEnvFingerprint().envHash;
  isRevalidating = true;
  if (force) lastConflictBanner = '';
  refreshSyncIndicator();
  setBusy(true);

  try {
    const url = `${config.url}?key=${encodeURIComponent(config.key || '')}${force ? '&nocache=1' : ''}`;
    const res = await fetchWithTimeout(url);
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Ошибка загрузки');

    if (myEpoch !== fetchEpoch || startEnvHash !== getEnvFingerprint().envHash || mutationQueue.length > 0) {
      return;
    }

    const fresh = stripPendingFlags(normalizeStateArrays(json.data));
    // В Live-режиме unitSeq полностью изолирован от демо-режима и синхронизирован с серверным UNIT_SEQ
    fresh.unitSeq = computeMaxUnitSeq(fresh, false);
    if (json.data_ver) fresh.dataVersion = Math.max(fresh.dataVersion, Number(json.data_ver) || 0);

    if (confirmedState && confirmedState.dataVersion > 0 && fresh.dataVersion > 0 && fresh.dataVersion < confirmedState.dataVersion && !force) {
      return;
    }

    confirmedState = cloneState(fresh);
    state = cloneState(fresh);
    lastConflictBanner = '';
    if (json.consistent !== false) {
      saveSwrCache(fresh);
    }
    window._zaltInitialLoadDone = true;
    renderAll({ reason: 'load' });
    syncOpenBarcodeModal();
    if (force) toast('Данные обновлены');
  } catch (err) {
    const hasData = Boolean(confirmedState);
    if (!window._zaltInitialLoadDone) {
      window._zaltInitialLoadDone = true;
      renderAll({ reason: 'error' });
    }
    if (hasData) {
      lastConflictBanner = 'Офлайн / кэш';
      toast('Показаны кэшированные данные: ' + (err.name === 'AbortError' ? 'таймаут ответа' : err.message));
    } else {
      lastConflictBanner = 'Ошибка связи';
      toast('Ошибка связи с таблицей: ' + (err.name === 'AbortError' ? 'таймаут ответа' : err.message));
    }
  } finally {
    isRevalidating = false;
    setBusy(false);
    refreshSyncIndicator();
  }
}

function sendAction(action, payload) {
  if (!isLiveMode()) {
    const prevState = state;
    const draft = stripPendingFlags(normalizeStateArrays(cloneState(state)));
    state = draft;
    try {
      const res = executeLocalActionDetailed(action, payload);
      const consistencyErr = getReplayInventoryConsistencyError(prevState, draft, action);
      if (consistencyErr) throw new Error(consistencyErr);
      stripPendingFlags(draft);
      draft.unitSeq = computeMaxUnitSeq(draft, true);
      saveStoredDemoUnitSeq(draft.unitSeq);
      state = draft;
      safeStorageSet(DEMO_KEY, state);
      renderAll({ reason: 'demo', action });
      syncOpenBarcodeModal();
      toast(res.message);
      return true;
    } catch (err) {
      state = prevState;
      toast('Ошибка: ' + err.message);
      return false;
    }
  }

  if (!confirmedState) {
    confirmedState = getSafeConfirmedSnapshot();
  }

  const meta = {};
  if ((action === 'createOrder' || action === 'archiveSku') && payload && payload.sku) {
    const inv = (state.inventory || []).find(i => normIdFront(i.sku) === normIdFront(payload.sku));
    if (inv) meta.skuKey = skuKey(inv.model, inv.color, inv.size);
  }
  const parentReqId = findPendingParentRequestId(action, payload);
  if (parentReqId) meta.parentRequestId = parentReqId;

  const prevState = state;
  const draft = normalizeStateArrays(cloneState(state));
  let optimisticRes = { message: 'Сохраняем…', meta: {} };
  state = draft;
  window._isOptimisticPass = true;
  try {
    optimisticRes = executeLocalActionDetailed(action, payload);
    const consistencyErr = getReplayInventoryConsistencyError(prevState, draft, action);
    if (consistencyErr) throw new Error(consistencyErr);
  } catch (err) {
    state = prevState;
    window._isOptimisticPass = false;
    toast('Ошибка: ' + err.message);
    return false;
  } finally {
    window._isOptimisticPass = false;
  }

  if (optimisticRes.meta) {
    if (action === 'createOrder' && optimisticRes.meta.orderId) {
      meta.createdOrderId = optimisticRes.meta.orderId;
    }
    if ((action === 'addBatch' || action === 'addRfBatch') && optimisticRes.meta.batchId) {
      meta.createdBatchId = optimisticRes.meta.batchId;
    }
    if (Array.isArray(optimisticRes.meta.createdSkuKeys) && optimisticRes.meta.createdSkuKeys.length) {
      meta.createdSkuKeys = optimisticRes.meta.createdSkuKeys;
    }
    if (optimisticRes.meta.archivedSkuKey) {
      meta.archivedSkuKey = optimisticRes.meta.archivedSkuKey;
    }
    if (action === 'addFinanceEntry' && optimisticRes.meta.entryId) {
      meta.createdEntryId = optimisticRes.meta.entryId;
    }
    if ((action === 'fixProfitSplit' || action === 'addSelfPayout') && optimisticRes.meta.splitId) {
      meta.createdSplitId = optimisticRes.meta.splitId;
    }
  }

  state = draft;
  fetchEpoch += 1;
  lastConflictBanner = '';

  const task = {
    requestId: makeRequestId(),
    action,
    payload: cloneState(payload || {}),
    meta,
    createdAt: Date.now()
  };
  mutationQueue.push(task);

  if (action === 'updateOrderCode') {
    dirtyTabs.add('dashboard');
    dirtyTabs.add('orders');
    if (currentActiveTab === 'dashboard') {
      dirtyTabs.delete('dashboard');
      renderDashboard();
    } else if (currentActiveTab === 'orders') {
      dirtyTabs.delete('orders');
      renderOrders();
    }
    syncOpenBarcodeModal();
  } else {
    renderAll({ reason: 'optimistic', action });
  }
  refreshSyncIndicator();
  if (action !== 'updateOrderCode') {
    toast((optimisticRes.message || 'Сохраняем…') + ' (сохранение…)');
  }

  processMutationQueue();
  return true;
}

async function postTaskWithRetry(task, resolvedPayload) {
  const payloadToSend = resolvedPayload !== undefined ? resolvedPayload : task.payload;
  const bodyStr = JSON.stringify({
    key: config.key || '',
    action: task.action,
    payload: payloadToSend,
    request_id: task.requestId
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchWithTimeout(config.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: bodyStr
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = await res.json();
      return { ok: true, json };
    } catch (err) {
      if (attempt === 0) {
        await new Promise(r => setTimeout(r, NETWORK_RETRY_DELAY_MS));
        continue;
      }
      return {
        ok: false,
        kind: err.name === 'AbortError' ? 'timeout' : 'network_error',
        error: err.name === 'AbortError' ? 'Сервер не ответил вовремя (таймаут)' : (err.message || 'Сетевая ошибка')
      };
    }
  }
}

async function processMutationQueue() {
  if (isQueueProcessing) return;
  isQueueProcessing = true;
  const startEnvHash = getEnvFingerprint().envHash;

  try {
    while (mutationQueue.length > 0) {
      if (startEnvHash !== getEnvFingerprint().envHash) {
        mutationQueue = [];
        break;
      }

      const task = mutationQueue[0];
      const baseSnapForResolve = getSafeConfirmedSnapshot();
      const resolvedPayload = resolveTaskReferencesAgainstConfirmed(task, baseSnapForResolve);
      refreshSyncIndicator();

      const resp = await postTaskWithRetry(task, resolvedPayload);
      if (startEnvHash !== getEnvFingerprint().envHash) {
        mutationQueue = [];
        break;
      }

      mutationQueue.shift();

      if (!resp.ok || !resp.json || !resp.json.ok) {
        const errCode = resp.ok && resp.json ? String(resp.json.code || '') : '';
        const errText = !resp.ok ? resp.error : ((resp.json && resp.json.error) || 'Ошибка операции');

        // При неверном ключе сразу откатываем всю очередь к безопасному снимку (с гвардом на null/undefined confirmedState)
        if (errCode === 'UNAUTHORIZED') {
          recordRollbackEvent({
            request_id: task.requestId,
            action: task.action,
            reason: errText,
            kind: 'auth_error'
          });

          const restCount = mutationQueue.length;
          mutationQueue.forEach(q => {
            recordRollbackEvent({
              request_id: q.requestId,
              action: q.action,
              reason: 'Отменено из-за ошибки авторизации (неверный ключ)',
              parent_request_id: task.requestId,
              kind: 'auth_rollback'
            });
          });
          mutationQueue = [];

          const safeRollbackSnap = getSafeConfirmedSnapshot();
          if (confirmedState && typeof confirmedState === 'object') {
            confirmedState = cloneState(safeRollbackSnap);
          }
          state = safeRollbackSnap;
          lastConflictBanner = 'Неверный ключ';
          renderAll({ reason: 'rollback' });
          syncOpenBarcodeModal();
          refreshSyncIndicator();
          toast(
            restCount > 0
              ? `Отменено [${task.requestId.slice(0, 8)}]: ${errText}. Откачены все операции в очереди (${1 + restCount}).`
              : `Отменено [${task.requestId.slice(0, 8)}]: ${errText}`
          );
          break;
        }

        recordRollbackEvent({
          request_id: task.requestId,
          action: task.action,
          reason: errText,
          kind: !resp.ok ? (resp.kind || 'network_error') : 'server_error'
        });

        const safeBase = getSafeConfirmedSnapshot();
        const replayed = replayPendingOptimistic(safeBase, mutationQueue, task.requestId);
        mutationQueue = replayed.validQueue;
        state = replayed.state;

        replayed.dropped.forEach(d => {
          recordRollbackEvent({
            request_id: d.task.requestId,
            action: d.task.action,
            reason: d.reason,
            parent_request_id: d.parentRequestId || task.requestId,
            kind: 'dependency_rollback'
          });
        });

        if (replayed.dropped.length > 0) {
          const droppedNames = replayed.dropped
            .map(d => `${ACTION_LABELS[d.task.action] || d.task.action} [${d.task.requestId.slice(0, 8)}]`)
            .join(', ');
          lastConflictBanner = `Откат (${1 + replayed.dropped.length})`;
          renderAll({ reason: 'rollback' });
          syncOpenBarcodeModal();
          refreshSyncIndicator();
          toast(`Отменено [${task.requestId.slice(0, 8)}]: ${errText}. Откатились зависимые: ${droppedNames}`);
        } else {
          lastConflictBanner = !resp.ok ? 'Ошибка связи / таймаут' : 'Ошибка сохранения';
          renderAll({ reason: 'rollback' });
          syncOpenBarcodeModal();
          refreshSyncIndicator();
          toast(`Отменено [${task.requestId.slice(0, 8)}]: ${errText}`);
        }
        continue;
      }

      const json = resp.json;
      const isPartialPatch = Boolean(json.partial && json.patch);
      let patchMatchedOptimistic = false;

      if (isPartialPatch) {
        if (!confirmedState || typeof confirmedState !== 'object') {
          confirmedState = getSafeConfirmedSnapshot();
        }
        if (json.patch.type === 'updateOrderCode' && mutationQueue.length === 0) {
          const curOrd = (state.orders || []).find(o => normIdFront(o.order_id) === normIdFront(json.patch.order_id));
          if (curOrd && String(curOrd.avito_code || '') === String(json.patch.avito_code || '') && !hasAnyPendingFlags(state)) {
            patchMatchedOptimistic = true;
          }
        }
        applyServerPatch(confirmedState, json.patch, json.data_ver);
      } else if (json.data) {
        confirmedState = stripPendingFlags(normalizeStateArrays(cloneState(json.data)));
        confirmedState.unitSeq = computeMaxUnitSeq(confirmedState, false);
        if (json.data_ver) {
          confirmedState.dataVersion = Math.max(confirmedState.dataVersion, Number(json.data_ver) || 0);
        }
      }
      if (confirmedState) {
        saveSwrCache(confirmedState);
      }

      const safeConfirmed = getSafeConfirmedSnapshot();

      if (isPartialPatch && mutationQueue.length === 0) {
        state = safeConfirmed;
        if (!patchMatchedOptimistic) {
          dirtyTabs.add('dashboard');
          dirtyTabs.add('orders');
          if (currentActiveTab === 'dashboard') {
            dirtyTabs.delete('dashboard');
            renderDashboard();
          } else if (currentActiveTab === 'orders') {
            dirtyTabs.delete('orders');
            renderOrders();
          }
        }
        syncOpenBarcodeModal();
        refreshSyncIndicator();
        toast(json.message || 'Сохранено в Google Таблицу');
        continue;
      }

      const replayed = replayPendingOptimistic(safeConfirmed, mutationQueue);
      mutationQueue = replayed.validQueue;
      state = replayed.state;

      if (replayed.dropped.length > 0) {
        replayed.dropped.forEach(d => {
          recordRollbackEvent({
            request_id: d.task.requestId,
            action: d.task.action,
            reason: d.reason,
            parent_request_id: d.parentRequestId || task.requestId,
            kind: 'dependency_rollback'
          });
        });
        const droppedNames = replayed.dropped
          .map(d => `${ACTION_LABELS[d.task.action] || d.task.action} [${d.task.requestId.slice(0, 8)}] (${d.reason})`)
          .join('; ');
        lastConflictBanner = `Конфликт очереди (${replayed.dropped.length})`;
        renderAll({ reason: 'replay' });
        syncOpenBarcodeModal();
        refreshSyncIndicator();
        toast(`Сохранено, но отменены конфликтующие операции: ${droppedNames}`);
      } else {
        renderAll({ reason: 'sync', action: task.action });
        syncOpenBarcodeModal();
        toast(json.message || 'Сохранено в Google Таблицу');
      }
    }
  } finally {
    isQueueProcessing = false;
    refreshSyncIndicator();
    if (pendingRefreshAfterQueue && mutationQueue.length === 0) {
      pendingRefreshAfterQueue = false;
      loadData({ force: true });
    }
  }
}

function setBusy(flag) {
  isBusy = flag;
  if ($('btn-refresh')) $('btn-refresh').disabled = flag;
  ZaltHooks._busyHandlers.forEach(fn => {
    try { fn(flag); } catch (err) { console.error('onBusy hook error:', err); }
  });
}

// ================= ЛОКАЛЬНАЯ ЛОГИКА ДЛЯ ДЕМО И ОПТИМИСТИЧНОГО UI =================
function getStockState(st, isLegacyUnreservedNew) {
  const s = String(st || '').trim();
  if (isSoldStatus(s)) return 'SOLD';
  if (s === 'В сборке' || s === 'В доставке' || s === 'Возврат в пути') return 'RESERVED';
  if (s === 'Новый') return isLegacyUnreservedNew ? 'NONE' : 'RESERVED';
  return 'NONE';
}

function demoTransition(skuCode, qty, oldState, newState) {
  if (oldState === newState) return;
  const item = state.inventory.find(x => normIdFront(x.sku) === normIdFront(skuCode));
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

  if (isFlagTrue(item.archived) && (item.available > 0 || item.in_delivery > 0)) {
    item.archived = false;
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

  // Предварительная валидация всех уменьшений (включая архивные позиции, available_unit_ids и заказы в очереди) до мутаций
  Object.keys(map).forEach(k => {
    const delta = map[k].newQty - map[k].oldQty;
    if (delta < 0) {
      const found = state.inventory.find(x => skuKey(x.model, x.color, x.size) === k);
      if (found) {
        const queuedOrderHint = hasQueuedOrderForSku(found.sku, k)
          ? ' (часть остатка зарезервирована заказами в очереди)'
          : '';
        const effAvail = isFlagTrue(found.archived) ? 0 : (Number(found.available) || 0);
        if (effAvail + delta < 0) {
          throw new Error(`Нельзя уменьшить ${found.model} (${found.color}, ${found.size}): свободно только ${effAvail} шт${queuedOrderHint}`);
        }
        const availIds = Array.isArray(found.available_unit_ids) ? found.available_unit_ids : [];
        if (availIds.length < Math.abs(delta)) {
          throw new Error(`Рассинхрон единиц по ${found.sku}: требуется списать ${Math.abs(delta)} шт, но свободно ID только ${availIds.length} шт${queuedOrderHint}`);
        }
      }
    }
  });

  const updatedCosts = {};
  const createdSkuKeys = [];

  Object.keys(map).forEach(k => {
    const e = map[k];
    const delta = e.newQty - e.oldQty;
    const found = state.inventory.find(x => skuKey(x.model, x.color, x.size) === k);
    const newCost = demoComputeSkuUnitCost(e.model, e.color, e.size, e.fallbackCost);

    if (found) {
      const wasArchived = isFlagTrue(found.archived);
      found.received_total = Math.max(0, (Number(found.received_total) || 0) + delta);
      found.unit_cost = e.newQty > 0 ? newCost : (newCost || found.unit_cost);
      if (e.newQty > 0) found.last_batch_id = batchId;

      if (wasArchived) {
        if (delta > 0) {
          // Совпадает с сервером: архивная позиция разархивируется с чистым пулом новых Unit ID ровно на delta шт
          found.archived = false;
          found.available = delta;
          found.available_unit_ids = allocateDemoUnitIds(delta);
        } else {
          found.available = 0;
          found.available_unit_ids = [];
        }
      } else {
        found.available = Math.max(0, (Number(found.available) || 0) + delta);
        if (!Array.isArray(found.available_unit_ids)) found.available_unit_ids = [];
        if (delta > 0) {
          found.available_unit_ids.push(...allocateDemoUnitIds(delta));
        } else if (delta < 0) {
          found.available_unit_ids.splice(found.available_unit_ids.length + delta, Math.abs(delta));
        }
      }

      updatedCosts[normIdFront(found.sku)] = found.unit_cost;
    } else if (delta > 0) {
      const sku = nextDemoId(state.inventory, 'sku', 'SKU-', 3);
      state.inventory.push({
        sku, model: e.model, color: e.color, size: e.size,
        received_total: delta, in_delivery: 0, available: delta, sold: 0,
        unit_cost: newCost, last_batch_id: batchId, archived: false,
        available_unit_ids: allocateDemoUnitIds(delta),
        _pending: Boolean(window._isOptimisticPass)
      });
      updatedCosts[normIdFront(sku)] = newCost;
      createdSkuKeys.push(k);
    }
  });

  const updatedSoldOrderIds = [];
  if (updateOrders) {
    state.orders.forEach(o => {
      const skuNorm = normIdFront(o.sku);
      if (updatedCosts[skuNorm] !== undefined) {
        o.unit_cost = updatedCosts[skuNorm];
        o.profit = isSoldStatus(o.status)
          ? Math.round((Number(o.sale_price) - o.unit_cost) * (Number(o.qty) || 1))
          : 0;
        if (isSoldStatus(o.status)) {
          updatedSoldOrderIds.push(String(o.order_id));
        }
      }
    });
  }

  return { createdSkuKeys, updatedSoldOrderIds };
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
      unit_cost_rub: avgUnit, note: p.note, items_json: JSON.stringify(enrichedModels),
      _pending: Boolean(window._isOptimisticPass)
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
      total_cost_rub: totalCost, note: p.note, items_json: JSON.stringify(enrichedModels),
      _pending: Boolean(window._isOptimisticPass)
    },
    entries, totalQty, totalCost
  };
}

function runCoreDemoAction(action, p, metaOut = {}) {
  if (action === 'addBatch' || action === 'editBatch') {
    const built = demoBuildChinaBatch(p);
    if (action === 'addBatch') {
      const batchId = nextDemoId(state.batches, 'batch_id', 'B-', 3);
      state.batches.unshift({ batch_id: batchId, ...built.record });
      const diffRes = demoApplyBatchDiff(batchId, [], built.entries, false);
      metaOut.batchId = batchId;
      metaOut.origin = 'Китай';
      metaOut.createdSkuKeys = diffRes.createdSkuKeys;
      metaOut.updatedSoldOrderIds = diffRes.updatedSoldOrderIds;
      return `Партия ${batchId} принята (${built.totalQty} шт., −${built.totalCost} ₽ с оборотки)`;
    }
    const idx = state.batches.findIndex(b => normIdFront(b.batch_id) === normIdFront(p.batch_id));
    if (idx === -1) throw new Error('Партия не найдена');
    const backup = { ...state.batches[idx] };
    const oldEntries = [];
    getChinaBatchModels(backup).forEach(m => (m.sizes || []).forEach(s => {
      oldEntries.push({ model: m.model, color: m.color, size: s.size, qty: s.qty });
    }));
    state.batches[idx] = { batch_id: backup.batch_id, ...built.record };
    try {
      const diffRes = demoApplyBatchDiff(backup.batch_id, oldEntries, built.entries, Boolean(p.update_orders));
      metaOut.batchId = backup.batch_id;
      metaOut.origin = 'Китай';
      metaOut.createdSkuKeys = diffRes.createdSkuKeys;
      metaOut.updatedSoldOrderIds = diffRes.updatedSoldOrderIds;
    } catch (err) {
      state.batches[idx] = backup;
      throw err;
    }
    return `Партия ${backup.batch_id} обновлена (${built.totalCost} ₽)`;
  }

  if (action === 'addRfBatch' || action === 'editRfBatch') {
    const built = demoBuildRfBatch(p);
    if (!state.rfBatches) state.rfBatches = [];
    if (action === 'addRfBatch') {
      const batchId = nextDemoId(state.rfBatches, 'batch_id', 'RF-', 3);
      state.rfBatches.unshift({ batch_id: batchId, ...built.record });
      const diffRes = demoApplyBatchDiff(batchId, [], built.entries, false);
      metaOut.batchId = batchId;
      metaOut.origin = 'РФ';
      metaOut.createdSkuKeys = diffRes.createdSkuKeys;
      metaOut.updatedSoldOrderIds = diffRes.updatedSoldOrderIds;
      return `Партия РФ ${batchId} принята (${built.totalQty} шт., −${built.totalCost} ₽ с оборотки)`;
    }
    const idx = state.rfBatches.findIndex(b => normIdFront(b.batch_id) === normIdFront(p.batch_id));
    if (idx === -1) throw new Error('Партия РФ не найдена');
    const backup = { ...state.rfBatches[idx] };
    const oldEntries = [];
    getRfBatchModels(backup).forEach(m => (m.items || []).forEach(it => {
      oldEntries.push({ model: m.model, color: m.color, size: it.size, qty: it.qty });
    }));
    state.rfBatches[idx] = { batch_id: backup.batch_id, ...built.record };
    try {
      const diffRes = demoApplyBatchDiff(backup.batch_id, oldEntries, built.entries, Boolean(p.update_orders));
      metaOut.batchId = backup.batch_id;
      metaOut.origin = 'РФ';
      metaOut.createdSkuKeys = diffRes.createdSkuKeys;
      metaOut.updatedSoldOrderIds = diffRes.updatedSoldOrderIds;
    } catch (err) {
      state.rfBatches[idx] = backup;
      throw err;
    }
    return `Партия РФ ${backup.batch_id} обновлена (${built.totalCost} ₽)`;
  }

  if (action === 'archiveSku') {
    const item = state.inventory.find(x => normIdFront(x.sku) === normIdFront(p.sku));
    if (!item) throw new Error('Позиция не найдена');
    const confirmedOnServer = Boolean(
      confirmedState &&
      (confirmedState.inventory || []).some(x => normIdFront(x.sku) === normIdFront(item.sku))
    );
    if (item._pending && !confirmedOnServer) {
      throw new Error('Дождитесь сохранения позиции в таблице');
    }
    if ((Number(item.in_delivery) || 0) > 0) {
      throw new Error(`Нельзя удалить модель: в работе/доставке сейчас ${item.in_delivery} шт.`);
    }
    metaOut.archivedSku = item.sku;
    metaOut.archivedSkuKey = skuKey(item.model, item.color, item.size);
    if (isFlagTrue(item.archived)) {
      item.available = 0;
      item.available_unit_ids = [];
      return `Модель ${item.model} (${item.size}) уже в архиве`;
    }
    item.available = 0;
    item.available_unit_ids = [];
    item.archived = true;
    if (window._isOptimisticPass) item._pending = true;
    return `Модель ${item.model} (${item.size}) перенесена в архив`;
  }

  if (action === 'createOrder') {
    const status = String(p.status || 'Новый').trim();
    const targetState = getStockState(status, false);
    if (targetState === 'NONE') {
      throw new Error('Нельзя создать заказ сразу в архивном статусе: ' + status);
    }

    const dupErr = getDuplicateAvitoOrderError(p.avito_url, p.avito_code, '');
    if (dupErr) throw new Error(dupErr);

    const item = state.inventory.find(x => normIdFront(x.sku) === normIdFront(p.sku));
    if (!item || isFlagTrue(item.archived)) throw new Error('Выберите доступный товар из остатков');
    const qty = Math.max(1, Math.round(Number(p.qty) || 1));

    if (!Array.isArray(item.available_unit_ids) || item.available_unit_ids.length < qty) {
      throw new Error(`Рассинхрон единиц по ${item.sku}: требуется ${qty}, доступно ID: ${(item.available_unit_ids || []).length}`);
    }

    demoTransition(item.sku, qty, 'NONE', targetState);
    const claimed = item.available_unit_ids.splice(0, qty);
    const id = claimed.length === 1 ? claimed[0] : claimed.join('+');
    const profit = isSoldStatus(status) ? Math.round((p.sale_price - item.unit_cost) * qty) : 0;

    state.orders.unshift({
      order_id: id, date: new Date().toISOString().slice(0, 16).replace('T', ' '),
      sku: item.sku, model: item.model, color: item.color, size: item.size,
      qty, sale_price: Number(p.sale_price), unit_cost: item.unit_cost, profit,
      status, avito_url: p.avito_url, note: p.note, updated_at: '',
      unit_id: claimed.join(', '), avito_code: (p.avito_code || '').trim(),
      _pending: Boolean(window._isOptimisticPass)
    });
    metaOut.orderId = id;
    metaOut.sku = item.sku;
    return `Заказ #${id} создан (${status})`;
  }

  if (action === 'changeOrderStatus') {
    const ord = state.orders.find(x => normIdFront(x.order_id) === normIdFront(p.order_id));
    if (!ord) throw new Error('Заказ не найден');
    if (ord.status === p.new_status) return `Статус уже «${p.new_status}»`;
    const qty = Math.max(1, Number(ord.qty) || 1);
    const isLegacy = (ord.status === 'Новый' && !ord.unit_id && normIdFront(ord.order_id).startsWith('ORD-'));
    const oldState = getStockState(ord.status, isLegacy);
    const newState = getStockState(p.new_status, false);

    const inv = state.inventory.find(x => normIdFront(x.sku) === normIdFront(ord.sku));
    const wasArchived = inv ? isFlagTrue(inv.archived) : false;

    if (oldState === 'NONE' && newState !== 'NONE') {
      if (!inv || !Array.isArray(inv.available_unit_ids) || inv.available_unit_ids.length < qty) {
        throw new Error(`Рассинхрон единиц по ${ord.sku}: недостаточно свободных Unit ID`);
      }
    }

    demoTransition(ord.sku, qty, oldState, newState);

    if (inv) {
      if (!Array.isArray(inv.available_unit_ids)) inv.available_unit_ids = [];
      if (newState === 'NONE' && oldState !== 'NONE') {
        const minted = allocateDemoUnitIds(qty);
        if (wasArchived) inv.available_unit_ids = minted;
        else inv.available_unit_ids.push(...minted);
      } else if (oldState === 'NONE' && newState !== 'NONE') {
        const bound = inv.available_unit_ids.splice(0, qty);
        ord.unit_id = bound.join(', ');
      }
    }

    const old = ord.status;
    ord.status = p.new_status;
    ord.profit = isSoldStatus(p.new_status) ? Math.round((ord.sale_price - ord.unit_cost) * qty) : 0;
    if (window._isOptimisticPass) ord._pending = true;
    metaOut.orderId = ord.order_id;
    if (p.new_status === 'Возвращён') return `#${ord.order_id}: товар возвращён в наличие с новым ID, заказ в архиве`;
    return `#${ord.order_id}: ${old} → ${p.new_status}`;
  }

  if (action === 'updateOrderCode') {
    const ord = state.orders.find(x => normIdFront(x.order_id) === normIdFront(p.order_id));
    if (!ord) throw new Error('Заказ не найден');
    const trimmed = String(p.avito_code || '').trim();
    if (trimmed) {
      const dupErr = getDuplicateAvitoOrderError('', trimmed, ord.order_id);
      if (dupErr) throw new Error(dupErr);
    }
    ord.avito_code = trimmed;
    ord.updated_at = new Date().toISOString().slice(0, 16).replace('T', ' ');
    metaOut.orderId = ord.order_id;
    return ord.avito_code ? `Код Авито для #${ord.order_id} сохранён` : `Код Авито очищен`;
  }

  if (action === 'deleteOrder') {
    const idx = state.orders.findIndex(x => normIdFront(x.order_id) === normIdFront(p.order_id));
    if (idx === -1) throw new Error('Заказ не найден');
    const ord = state.orders[idx];
    const qty = Math.max(1, Math.round(Number(ord.qty) || 1));
    const isLegacy = (ord.status === 'Новый' && !ord.unit_id && normIdFront(ord.order_id).startsWith('ORD-'));
    const curState = getStockState(ord.status, isLegacy);

    if (curState !== 'NONE') {
      const inv = state.inventory.find(x => normIdFront(x.sku) === normIdFront(ord.sku));
      const wasArchived = inv ? isFlagTrue(inv.archived) : false;
      demoTransition(ord.sku, qty, curState, 'NONE');
      if (inv) {
        const minted = allocateDemoUnitIds(qty);
        if (wasArchived || !Array.isArray(inv.available_unit_ids)) {
          inv.available_unit_ids = minted;
        } else {
          inv.available_unit_ids.push(...minted);
        }
      }
    }

    state.orders.splice(idx, 1);
    metaOut.orderId = ord.order_id;
    return `Заказ #${p.order_id} удалён`;
  }

  if (action === 'verifySchema') {
    return isLiveMode() ? 'Проверка схемы…' : 'Проверка схемы доступна только в режиме Google Таблицы';
  }

  throw new Error('Неизвестное действие: ' + action);
}

function executeLocalActionDetailed(action, payload) {
  const metaOut = {};
  if (ZaltHooks._actionHandlers[action]) {
    const message = ZaltHooks._actionHandlers[action](action, payload, metaOut);
    return { message, meta: metaOut };
  }
  const hookContexts = ZaltHooks._beforeActionHandlers.map(fn => fn(action, payload));
  const message = runCoreDemoAction(action, payload, metaOut);
  ZaltHooks._afterActionHandlers.forEach((fn, idx) => fn(action, payload, hookContexts[idx], metaOut));
  return { message, meta: metaOut };
}

function executeLocalAction(action, payload) {
  return executeLocalActionDetailed(action, payload).message;
}

function runDemoAction(action, payload) {
  return executeLocalAction(action, payload);
}

// ================= ОТРИСОВКА ИНТЕРФЕЙСА (ЛЕНИВЫЙ РЕНДЕР НЕАКТИВНЫХ ВКЛАДОК) =================
function updateGlobalNavBadges() {
  let packCount = 0;
  (state.orders || []).forEach(o => {
    if (o.status === 'В сборке') packCount += 1;
  });
  const tabBadge = $('tab-pack-badge');
  if (tabBadge) {
    tabBadge.textContent = packCount;
    tabBadge.classList.toggle('hidden', packCount === 0);
  }
  return packCount;
}

function renderAll(opts = {}) {
  updateGlobalNavBadges();
  ALL_TABS.forEach(t => dirtyTabs.add(t));

  const active = currentActiveTab || 'dashboard';
  renderTabByName(active, opts);

  if ($('edit-china-modal') && !$('edit-china-modal').classList.contains('hidden')) {
    refreshAllSkuPickers('edit-china-modal');
  }
  if ($('edit-rf-modal') && !$('edit-rf-modal').classList.contains('hidden')) {
    refreshAllSkuPickers('edit-rf-modal');
  }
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

  let revenue = 0, ordersProfit = 0, packCount = 0;
  state.orders.forEach(o => {
    if (o.status === 'В сборке') packCount += 1;
    if (isSoldStatus(o.status)) {
      revenue += (Number(o.sale_price) || 0) * (Number(o.qty) || 1);
      ordersProfit += Number(o.profit) || 0;
    }
  });

  // Единый источник чистой прибыли с вкладкой «Финансы» (с учётом операционных расходов и прочих доходов)
  const finSummary = typeof getFinanceSummary === 'function' ? getFinanceSummary() : null;
  const netProfit = finSummary ? finSummary.netProfit : Math.round(ordersProfit);

  $('kpi-onhand').textContent = `${avail + deliv} шт`;
  $('kpi-split').textContent = `Свободно: ${avail} · В резерве/пути: ${deliv}`;
  $('kpi-stock-value').textContent = fmtRub(stockVal);

  const profitEl = $('kpi-profit');
  profitEl.textContent = fmtRub(netProfit);
  profitEl.classList.toggle('fin-neg', netProfit < 0);

  if ($('kpi-profit-sub')) {
    if (finSummary && (finSummary.opExpenses > 0 || finSummary.extraProfitIncome > 0)) {
      const parts = [`С продаж: ${fmtRub(finSummary.ordersNetProfit)}`];
      if (finSummary.extraProfitIncome > 0) parts.push(`+ Проч.: ${fmtRub(finSummary.extraProfitIncome)}`);
      if (finSummary.opExpenses > 0) parts.push(`− Опер.: ${fmtRub(finSummary.opExpenses)}`);
      $('kpi-profit-sub').textContent = parts.join(' ');
    } else {
      $('kpi-profit-sub').textContent = `Продано: ${soldQty} шт · Выручка: ${fmtRub(revenue)}`;
    }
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
      const pendCls = o._pending ? ' pending-card' : '';
      const hasCode = Boolean(String(o.avito_code || '').trim());
      return `
        <div class="item-card ${cardExtra}${pendCls}">
          <div class="row-between">
            <span><span class="order-id-pill">#${esc(o.order_id)}</span> ${o._pending ? '<span class="pending-badge">⏳</span>' : ''} <strong>${esc(o.model)}</strong> · ${esc(o.color)} (${esc(o.size)})</span>
            <span class="badge ${statusBadgeClass(o.status)}">${esc(displayStatusLabel(o.status))}</span>
          </div>
          <div class="row-between muted">
            <span>На руки: <b>${fmtRub(o.sale_price)}</b></span>
            <div style="display:flex; align-items:center; gap:8px;">
              ${hasCode ? `<button class="btn-barcode" onclick="openBarcodeModal('${esc(o.order_id)}')">║█║ Показать код</button>` : ''}
              ${safeUrl(o.avito_url) ? `<a class="avito-link" href="${esc(safeUrl(o.avito_url))}" target="_blank" rel="noopener">Авито ↗</a>` : ''}
            </div>
          </div>
          ${o.status === 'Возврат в пути' && !o._pending ? `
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
        <tr class="${i._pending ? 'pending-row' : ''}">
          <td><strong>${esc(i.model)}</strong> ${i._pending ? '<span class="pending-badge">⏳</span>' : ''}<br><span class="muted">${esc(i.color)} · ${esc(i.sku)}</span></td>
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
            <button class="btn-icon-del" title="Удалить (архивировать) модель" ${i._pending ? 'disabled' : ''} onclick="openArchiveSkuModal('${esc(i.sku)}')">🗑️</button>
          </td>
        </tr>
      `;
    }).join('')
    : '<tr><td colspan="7" class="muted">Ничего не найдено</td></tr>';
}

function openArchiveSkuModal(sku) {
  const item = state.inventory.find(x => normIdFront(x.sku) === normIdFront(sku));
  if (!item) return;
  const confirmedOnServer = Boolean(
    confirmedState &&
    (confirmedState.inventory || []).some(x => normIdFront(x.sku) === normIdFront(item.sku))
  );
  if (item._pending && !confirmedOnServer) {
    toast('Дождитесь сохранения партии перед удалением позиции');
    return;
  }
  pendingArchiveSku = item.sku;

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

function syncOrderQtyWithStock(resetToOne = false) {
  const selectedSku = $('ord-sku').value;
  const item = state.inventory.find(x => normIdFront(x.sku) === normIdFront(selectedSku));
  const qtyInput = $('ord-qty');

  if (!item) {
    if (document.activeElement !== qtyInput) qtyInput.value = 1;
    qtyInput.removeAttribute('max');
    return;
  }

  const maxAvail = Math.max(1, Number(item.available) || 1);
  qtyInput.max = maxAvail;

  const isTyping = document.activeElement === qtyInput;
  if (isTyping && !resetToOne && qtyInput.value === '') return;

  let cur = Math.round(Number(qtyInput.value) || 1);
  if (resetToOne) cur = Math.min(1, maxAvail);
  else {
    if (cur < 1) cur = 1;
    if (cur > maxAvail) cur = maxAvail;
  }
  if (!isTyping || cur !== Number(qtyInput.value)) {
    qtyInput.value = cur;
  }
}

function renderOrderSelect(opts = {}) {
  const sel = $('ord-sku');
  const prevNorm = normIdFront(sel.value);
  const searchEl = $('ord-sku-search');
  const q = (searchEl ? searchEl.value : '').trim().toLowerCase();

  const inStockAll = state.inventory.filter(i => !isFlagTrue(i.archived) && (Number(i.available) || 0) > 0);
  const filtered = q
    ? inStockAll.filter(i => `${i.model} ${i.color} ${i.size} ${i.sku}`.toLowerCase().includes(q))
    : inStockAll;

  const emptyHint = $('ord-empty-hint');
  const submitBtn = $('ord-submit-btn');

  let nextHtml = '';
  let nextDisabled = false;
  let nextEmptyHidden = true;
  let nextSubmitDisabled = false;

  if (inStockAll.length === 0) {
    nextHtml = '<option value="">Нет товаров в наличии</option>';
    nextDisabled = true;
    nextEmptyHidden = false;
    nextSubmitDisabled = true;
  } else if (filtered.length === 0) {
    nextHtml = '<option value="">По поиску ничего не найдено</option>';
    nextDisabled = false;
    nextEmptyHidden = true;
    nextSubmitDisabled = true;
  } else {
    nextDisabled = false;
    nextEmptyHidden = true;
    nextSubmitDisabled = false;
    nextHtml = filtered.map(i => {
      const nextUid = (i.available_unit_ids && i.available_unit_ids[0]) ? ` · ID: ${i.available_unit_ids[0]}` : '';
      return `<option value="${esc(i.sku)}">${esc(i.model)} · ${esc(i.color)} · ${esc(i.size)} (свободно: ${i.available} | себ: ${i.unit_cost} ₽${esc(nextUid)})</option>`;
    }).join('');
  }

  const sig = `${nextDisabled}|${nextEmptyHidden}|${hashString(nextHtml)}`;
  const shouldRebuild = Boolean(opts && opts.force) || sig !== lastOrderSelectSig;

  if (shouldRebuild && document.activeElement !== sel) {
    sel.disabled = nextDisabled;
    emptyHint.classList.toggle('hidden', nextEmptyHidden);
    sel.innerHTML = nextHtml;
    const matchedPrev = prevNorm ? filtered.find(i => normIdFront(i.sku) === prevNorm) : null;
    if (matchedPrev) sel.value = matchedPrev.sku;
    lastOrderSelectSig = sig;
  } else if (shouldRebuild) {
    emptyHint.classList.toggle('hidden', nextEmptyHidden);
  }

  if (submitBtn) submitBtn.disabled = nextSubmitDisabled;

  syncOrderQtyWithStock(normIdFront(sel.value) !== prevNorm);
  updateOrderMarginPreview();
}

function updateOrderMarginPreview() {
  const item = state.inventory.find(x => normIdFront(x.sku) === normIdFront($('ord-sku').value));
  const price = Number($('ord-price').value) || 0;
  const qty = Number($('ord-qty').value) || 1;
  if (!item || !price) {
    $('ord-margin-preview').textContent = 'Прибыль: —';
    return;
  }
  const margin = Math.round((price - item.unit_cost) * qty);
  $('ord-margin-preview').textContent = `Чистая прибыль: ${margin >= 0 ? '+' : ''}${fmtRub(margin)}`;
}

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
      const pendCls = o._pending ? ' pending-card' : '';
      const code = String(o.avito_code || '').trim();
      const soldCurrent = isSoldStatus(o.status);
      const dis = o._pending ? 'disabled' : '';

      return `
        <div class="item-card ${cardExtra}${pendCls}">
          <div class="row-between">
            <span><span class="order-id-pill">#${esc(o.order_id)}</span> ${o._pending ? '<span class="pending-badge">⏳</span>' : ''}</span>
            <div style="display:flex; align-items:center; gap:6px;">
              <span class="badge ${statusBadgeClass(o.status)}">${esc(displayStatusLabel(o.status))}</span>
              <button class="btn-icon-del" title="Удалить заказ полностью" ${dis} onclick="deleteOrder('${esc(o.order_id)}')">🗑️</button>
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
              : `<button type="button" class="btn btn-sm btn-outline" ${dis} onclick="promptEditAvitoCode('${esc(o.order_id)}')">+ Код Авито</button>`
            }
            ${link ? `<a class="avito-link" href="${esc(link)}" target="_blank" rel="noopener">🔗 Открыть Авито ↗</a>` : ''}
          </div>

          ${isReturn ? `
            <button class="btn-return-arrived" ${dis} onclick="changeStatus('${esc(o.order_id)}', 'Возвращён')">
              📦 Пришло на склад → вернуть в наличие (в архив)
            </button>
          ` : ''}

          <div class="status-btns">
            <button class="${o.status === 'Новый' ? 'current' : ''}" ${dis} onclick="changeStatus('${esc(o.order_id)}', 'Новый')">Новый</button>
            <button class="btn-st-pack ${o.status === 'В сборке' ? 'current' : ''}" ${dis} onclick="changeStatus('${esc(o.order_id)}', 'В сборке')">В сборке</button>
            <button class="${o.status === 'В доставке' ? 'current' : ''}" ${dis} onclick="changeStatus('${esc(o.order_id)}', 'В доставке')">В доставке</button>
            <button class="${soldCurrent ? 'current' : ''}" ${dis} onclick="changeStatus('${esc(o.order_id)}', 'Продано')">Продано</button>
            <button class="btn-st-return ${o.status === 'Возврат в пути' ? 'current' : ''}" ${dis} onclick="changeStatus('${esc(o.order_id)}', 'Возврат в пути')">↩️ Возврат</button>
          </div>
        </div>
      `;
    }).join('')
    : '<p class="muted">В этом разделе заказов пока нет.</p>';
}

function changeStatus(orderId, newStatus) {
  const ord = state.orders.find(x => normIdFront(x.order_id) === normIdFront(orderId));
  if (ord && ord._pending) {
    toast('Дождитесь сохранения заказа в таблице');
    return;
  }
  sendAction('changeOrderStatus', { order_id: ord ? ord.order_id : orderId, new_status: newStatus });
}

function deleteOrder(orderId) {
  const ord = state.orders.find(x => normIdFront(x.order_id) === normIdFront(orderId));
  if (ord && ord._pending) {
    toast('Дождитесь сохранения заказа в таблице');
    return;
  }
  const actualId = ord ? ord.order_id : orderId;
  openConfirmModal({
    title: `Удалить заказ #${actualId}?`,
    message: 'Если товар был в резерве, доставке или продан, он вернётся на склад с новым Unit ID, а автозапись продажи откатится.',
    confirmText: 'Удалить заказ',
    danger: true,
    onConfirm: () => sendAction('deleteOrder', { order_id: actualId })
  });
}

function closeBarcodeModal() {
  const modal = $('barcode-modal');
  if (modal) modal.classList.add('hidden');
  currentBarcodeOrderId = '';
}

function renderBarcodeSheet(ord, code) {
  $('barcode-order-meta').textContent = `#${ord.order_id} · ${ord.model} (${ord.size})`;
  $('barcode-text').textContent = code;
  $('barcode-svg').innerHTML = '';

  JsBarcode('#barcode-svg', code, {
    format: 'CODE128',
    lineColor: '#000000',
    background: '#ffffff',
    width: 2.6,
    height: 115,
    margin: 24,
    displayValue: false
  });
}

function syncOpenBarcodeModal() {
  const modal = $('barcode-modal');
  if (!modal || modal.classList.contains('hidden') || !currentBarcodeOrderId) return;

  const ord = (state.orders || []).find(x => normIdFront(x.order_id) === normIdFront(currentBarcodeOrderId));
  const code = ord ? String(ord.avito_code || '').trim() : '';

  if (!ord || !code || !/^[\x20-\x7E]+$/.test(code) || typeof JsBarcode === 'undefined') {
    closeBarcodeModal();
    return;
  }

  const displayedCode = $('barcode-text') ? $('barcode-text').textContent : '';
  const expectedMeta = `#${ord.order_id} · ${ord.model} (${ord.size})`;
  if (displayedCode !== code) {
    try {
      renderBarcodeSheet(ord, code);
    } catch (err) {
      closeBarcodeModal();
    }
  } else if ($('barcode-order-meta') && $('barcode-order-meta').textContent !== expectedMeta) {
    $('barcode-order-meta').textContent = expectedMeta;
  }
}

function openBarcodeModal(orderId) {
  const ord = state.orders.find(x => normIdFront(x.order_id) === normIdFront(orderId));
  if (!ord) return;
  const code = String(ord.avito_code || '').trim();
  if (!code) {
    promptEditAvitoCode(ord.order_id);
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
  try {
    renderBarcodeSheet(ord, code);
  } catch (err) {
    currentBarcodeOrderId = '';
    toast('Не удалось построить штрих-код: ' + err.message);
    return;
  }

  $('barcode-modal').classList.remove('hidden');
}

function promptEditAvitoCode(orderId) {
  const ord = state.orders.find(x => normIdFront(x.order_id) === normIdFront(orderId));
  if (ord && ord._pending) {
    toast('Дождитесь сохранения заказа в таблице');
    return;
  }
  const actualId = ord ? String(ord.order_id) : String(orderId);
  const current = ord ? String(ord.avito_code || '') : '';
  const modal = $('avito-code-modal');
  if (!modal) return;

  $('avito-code-order-id').value = actualId;
  $('avito-code-title').textContent = ord
    ? `Код заказа Авито · #${actualId} (${ord.model}, ${ord.size})`
    : `Код заказа Авито · #${actualId}`;

  const inp = $('avito-code-input');
  inp.value = current;
  validateAvitoCodeInput();
  modal.classList.remove('hidden');
  setTimeout(() => {
    try { inp.focus(); inp.select(); } catch (e) {}
  }, 20);
}

// ================= ПАРТИИ КИТАЙ =================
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
  bindZeroClear(chip.querySelector('.cm-csz-qty'));
  chip.querySelectorAll('input').forEach(inp => inp.addEventListener('input', onChangeFn));
  wrapEl.appendChild(chip);
  return chip;
}

function applySkuPickToChinaBlock(blk, pickVal, onChangeFn) {
  if (!pickVal) return;
  let model = '', color = '', targetSize = '';

  if (pickVal.startsWith('SKU::')) {
    const skuCode = pickVal.slice(5);
    const inv = (state.inventory || []).find(i => normIdFront(i.sku) === normIdFront(skuCode));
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

  const pickerHtml = buildSkuQuickPickerOptionsHtml();
  const pickerSig = hashString(pickerHtml);

  blk.innerHTML = `
    <div class="model-block-head">
      <span class="model-block-title">Модель #1</span>
      <button type="button" class="btn btn-sm btn-outline btn-del-model">✕ Удалить модель</button>
    </div>
    <div class="sku-quick-pick">
      <span class="sku-quick-pick-label">⚡ По SKU:</span>
      <select class="sku-quick-select" data-picker-sig="${pickerSig}">${pickerHtml}</select>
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
  const b = state.batches.find(x => normIdFront(x.batch_id) === normIdFront(batchId));
  if (!b) return;
  if (b._pending) {
    toast('Дождитесь сохранения партии в таблице');
    return;
  }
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
  getChinaBatchModels(b).forEach(m => addChinaModelBlock('ec-models-list', updateEditChinaPreview, m));

  updateEditChinaPreview();
  $('edit-china-modal').classList.remove('hidden');
}

function renderBatches() {
  $('batches-list').innerHTML = state.batches.length
    ? state.batches.map(b => {
      const models = getChinaBatchModels(b);
      return `
        <div class="item-card${b._pending ? ' pending-card' : ''}">
          <div class="row-between">
            <strong>${esc(b.batch_id)} · ${esc(b.name)} ${b._pending ? '<span class="pending-badge">⏳</span>' : ''}</strong>
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="badge st-ok">${fmtRub(b.total_cost_rub)} (${b.qty} шт)</span>
              <button class="btn btn-sm btn-outline" ${b._pending ? 'disabled' : ''} onclick="openEditChinaModal('${esc(b.batch_id)}')">✏️ Редактировать</button>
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

// ================= ПАРТИИ РФ =================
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
    const inv = (state.inventory || []).find(i => normIdFront(i.sku) === normIdFront(skuCode));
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
  const pickerHtml = buildSkuQuickPickerOptionsHtml();
  const pickerSig = hashString(pickerHtml);

  blk.innerHTML = `
    <div class="model-block-head">
      <span class="model-block-title">Модель #1</span>
      <button type="button" class="btn btn-sm btn-outline btn-del-model">✕ Удалить модель</button>
    </div>
    <div class="sku-quick-pick">
      <span class="sku-quick-pick-label">⚡ По SKU:</span>
      <select class="sku-quick-select" data-picker-sig="${pickerSig}">${pickerHtml}</select>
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
  const b = (state.rfBatches || []).find(x => normIdFront(x.batch_id) === normIdFront(batchId));
  if (!b) return;
  if (b._pending) {
    toast('Дождитесь сохранения партии в таблице');
    return;
  }
  $('edit-rf-title').textContent = `Редактирование партии РФ (${b.batch_id})`;
  $('erf-id').value = b.batch_id;
  $('erf-date').value = String(b.date || '').slice(0, 10);
  $('erf-name').value = b.name || '';
  $('erf-delivery').value = Number(b.rf_delivery) || 0;
  $('erf-spread-delivery').checked = (b.spread_delivery === 'Да' || b.spread_delivery === true);
  $('erf-note').value = b.note || '';
  $('erf-update-orders').checked = false;

  $('erf-models-list').innerHTML = '';
  getRfBatchModels(b).forEach(m => addRfModelBlock('erf-models-list', updateEditRfPreview, m));

  updateEditRfPreview();
  $('edit-rf-modal').classList.remove('hidden');
}

function renderRfBatches() {
  const list = state.rfBatches || [];
  $('rf-batches-list').innerHTML = list.length
    ? list.map(b => {
      const models = getRfBatchModels(b);
      return `
        <div class="item-card${b._pending ? ' pending-card' : ''}">
          <div class="row-between">
            <strong>${esc(b.batch_id)} · ${esc(b.name)} ${b._pending ? '<span class="pending-badge">⏳</span>' : ''}</strong>
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="badge st-ok">${fmtRub(b.total_cost_rub)} (${b.qty} шт)</span>
              <button class="btn btn-sm btn-outline" ${b._pending ? 'disabled' : ''} onclick="openEditRfModal('${esc(b.batch_id)}')">✏️ Редактировать</button>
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

if ($('sync-status')) {
  $('sync-status').addEventListener('click', () => {
    if (lastConflictBanner && isLiveMode()) {
      loadData({ force: true });
    }
  });
}

['inv-search', 'inv-filter-size', 'inv-filter-stock'].forEach(id =>
  $(id).addEventListener('input', renderInventory)
);
$('ord-sku-search').addEventListener('input', () => renderOrderSelect({ force: true }));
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

$('btn-close-barcode').addEventListener('click', closeBarcodeModal);
$('btn-close-barcode-bottom').addEventListener('click', closeBarcodeModal);
$('btn-edit-barcode-code').addEventListener('click', () => {
  if (currentBarcodeOrderId) promptEditAvitoCode(currentBarcodeOrderId);
});

// События модалки подтверждения
if ($('btn-close-confirm')) $('btn-close-confirm').addEventListener('click', closeConfirmModal);
if ($('btn-cancel-confirm')) $('btn-cancel-confirm').addEventListener('click', closeConfirmModal);
if ($('btn-ok-confirm')) {
  $('btn-ok-confirm').addEventListener('click', () => {
    const fn = pendingConfirmAction;
    closeConfirmModal();
    if (typeof fn === 'function') fn();
  });
}

// События модалки кода Авито
if ($('btn-close-avito-code')) $('btn-close-avito-code').addEventListener('click', closeAvitoCodeModal);
if ($('btn-cancel-avito-code')) $('btn-cancel-avito-code').addEventListener('click', closeAvitoCodeModal);
if ($('avito-code-input')) $('avito-code-input').addEventListener('input', validateAvitoCodeInput);
if ($('avito-code-form')) {
  $('avito-code-form').addEventListener('submit', e => {
    e.preventDefault();
    const check = validateAvitoCodeInput();
    if (!check.ok) return;

    const orderId = $('avito-code-order-id').value;
    const ord = state.orders.find(x => normIdFront(x.order_id) === normIdFront(orderId));
    const actualId = ord ? String(ord.order_id) : String(orderId);
    const current = ord ? String(ord.avito_code || '').trim() : '';

    closeAvitoCodeModal();
    if (check.value === current) return;

    const ok = sendAction('updateOrderCode', { order_id: actualId, avito_code: check.value });
    if (ok && !$('barcode-modal').classList.contains('hidden')) {
      if (check.value) openBarcodeModal(actualId);
      else closeBarcodeModal();
    }
  });
}

const closeArchiveModal = () => {
  $('archive-sku-modal').classList.add('hidden');
  pendingArchiveSku = '';
};
$('btn-close-archive').addEventListener('click', closeArchiveModal);
$('btn-cancel-archive').addEventListener('click', closeArchiveModal);
$('btn-confirm-archive').addEventListener('click', () => {
  if (!pendingArchiveSku) return;
  const ok = sendAction('archiveSku', { sku: pendingArchiveSku });
  if (ok) closeArchiveModal();
});

$('order-form').addEventListener('submit', e => {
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

  const dupErr = getDuplicateAvitoOrderError(avitoUrl, avitoCode, '');
  if (dupErr) {
    toast(dupErr);
    return;
  }

  const ok = sendAction('createOrder', {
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

$('batch-form').addEventListener('submit', e => {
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
  const ok = sendAction('addBatch', {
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

$('edit-china-form').addEventListener('submit', e => {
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
  const ok = sendAction('editBatch', {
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

$('rf-batch-form').addEventListener('submit', e => {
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
  const ok = sendAction('addRfBatch', {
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

$('edit-rf-form').addEventListener('submit', e => {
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
  const ok = sendAction('editRfBatch', {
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

// Модалка настроек (с полной изоляцией при смене URL / API_SECRET и демо/Live unitSeq)
$('btn-settings').addEventListener('click', () => {
  $('set-api-url').value = config.url || '';
  $('set-api-key').value = config.key || '';
  $('settings-modal').classList.remove('hidden');
});
$('btn-close-settings').addEventListener('click', () => $('settings-modal').classList.add('hidden'));
$('btn-save-settings').addEventListener('click', () => {
  config = { url: $('set-api-url').value.trim(), key: $('set-api-key').value.trim() };
  safeStorageSet(CFG_KEY, config);
  confirmedState = null;
  mutationQueue = [];
  lastConflictBanner = '';
  lastOrderSelectSig = '';
  lastSkuPickersSig = '';
  fetchEpoch += 1;
  state = normalizeStateArrays({});
  closeBarcodeModal();
  closeAvitoCodeModal();
  closeConfirmModal();
  renderAll({ reason: 'settings' });
  $('settings-modal').classList.add('hidden');
  loadData({ force: false });
});
if ($('btn-verify-schema')) {
  $('btn-verify-schema').addEventListener('click', () => {
    if (!isLiveMode()) return;
    sendAction('verifySchema', {});
    $('settings-modal').classList.add('hidden');
  });
}
$('btn-reset-demo').addEventListener('click', () => {
  safeStorageRemove(DEMO_KEY);
  safeStorageRemove(DEMO_UNIT_SEQ_KEY);
  loadData();
  toast('Демо-данные сброшены');
});
$('btn-refresh').addEventListener('click', () => loadData({ force: true }));

const todayStr = new Date().toISOString().slice(0, 10);
$('b-date').value = todayStr;
$('rf-date').value = todayStr;
initChinaCreateForm();
initRfCreateForm();

function bootstrapApp() {
  if (initialLoadStarted) return;
  initialLoadStarted = true;
  loadData({ force: false });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrapApp, { once: true });
} else {
  bootstrapApp();
}