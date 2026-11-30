/**
 * Локальное хранилище данных фотоотчётов.
 *
 * Данные месяцев один раз выгружаются из Google Apps Script и сохраняются
 * в JSON-файлы на сервере. При старте всё читается в память, поэтому
 * /api/listMonths и /api/getData отвечают мгновенно, без обращения к Диску.
 *
 * Структура:
 *   data/index.json            — список месяцев {id, name}
 *   data/months/<id>.json      — данные одного месяца (результат getData)
 *   data/current.json          — отдельная база текущего месяца
 *   data/meta.json             — служебная информация (время обновлений)
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const MONTHS_DIR = path.join(DATA_DIR, 'months');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
const CURRENT_FILE = path.join(DATA_DIR, 'current.json');
const META_FILE = path.join(DATA_DIR, 'meta.json');

const MONTHS_RX = [
  ['январ', 1], ['феврал', 2], ['март', 3], ['апрел', 4], ['ма[йя]', 5], ['июн', 6],
  ['июл', 7], ['август', 8], ['сентябр', 9], ['октябр', 10], ['ноябр', 11], ['декабр', 12]
];

let index = null;                 // [{id, name}, ...]
const monthData = new Map();      // id -> результат getData для одного месяца
let current = null;               // результат getData для текущего месяца
let meta = {};                    // { lastSync, lastCurrentSync, ... }
let syncing = false;
let indexRefreshing = null;       // защита от параллельных обновлений списка
let loadingMissing = false;       // идёт догрузка отсутствующих месяцев

function ensureDirs() {
  fs.mkdirSync(MONTHS_DIR, { recursive: true });
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return fallback; }
}

function writeJSON(file, value) {
  ensureDirs();
  // Уникальный временный файл: запись одного и того же месяца может идти
  // параллельно (фоновая догрузка + обновление текущего месяца).
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

/** Загрузить всё из файлов в память. Вызывается при старте сервера. */
function load() {
  ensureDirs();
  index = readJSON(INDEX_FILE, null);
  meta = readJSON(META_FILE, {});
  monthData.clear();
  if (index && Array.isArray(index.months)) {
    for (const m of index.months) {
      const d = readJSON(path.join(MONTHS_DIR, safeName(m.id) + '.json'), null);
      if (d) monthData.set(m.id, d);
    }
  }
  current = readJSON(CURRENT_FILE, null);
  console.log('[db] загружено месяцев: ' + monthData.size +
    (current ? ', текущий месяц: ' + (current.months && current.months[0] ? current.months[0].name : '?') : ''));
}

function safeName(id) { return String(id).replace(/[^A-Za-z0-9_-]/g, '_'); }

function getIndex() { return index && index.months ? index.months : null; }
function getLoadedCount() { return monthData.size; }
function getMonth(id) { return monthData.get(id) || null; }
function getCurrent() { return current; }
function getMeta() { return meta; }
function isSyncing() { return syncing; }

/** Собрать результат для ALL из локальных данных. */
function getAll() {
  const months = [];
  for (const m of (getIndex() || [])) {
    const d = monthData.get(m.id);
    const entry = d && d.months && d.months[0];
    months.push({ name: m.name, data: entry ? entry.data : { sheets: [], names: [] } });
  }
  return { scope: 'ALL', months };
}

/**
 * Сохранить список месяцев.
 * Новые месяцы идут первыми; старые, которых нет в ответе GAS (например,
 * файлы из другого аккаунта), сохраняются — их локальные данные остаются
 * доступными и не удаляются.
 */
function saveIndex(months) {
  const seen = new Set();
  const merged = [];
  (months || []).forEach(function (m) {
    if (!m || !m.id || seen.has(m.id)) return;
    seen.add(m.id);
    merged.push({ id: m.id, name: m.name });
  });
  (getIndex() || []).forEach(function (m) {
    if (!m || !m.id || seen.has(m.id)) return;
    seen.add(m.id);
    merged.push({ id: m.id, name: m.name });
  });
  index = { months: merged, updatedAt: new Date().toISOString() };
  writeJSON(INDEX_FILE, index);
  // Удаляем файлы только для месяцев, которых нет ни в новом, ни в старом списке
  if (fs.existsSync(MONTHS_DIR)) {
    const valid = new Set(merged.map(m => safeName(m.id) + '.json'));
    for (const f of fs.readdirSync(MONTHS_DIR)) {
      if (f.endsWith('.json') && !valid.has(f)) fs.unlinkSync(path.join(MONTHS_DIR, f));
    }
  }
}

/** Сохранить данные одного месяца и, если это текущий, обновить отдельную базу. */
function saveMonth(scope, result) {
  if (!result || !Array.isArray(result.months)) return;
  monthData.set(scope, result);
  writeJSON(path.join(MONTHS_DIR, safeName(scope) + '.json'), result);
  if (isCurrentMonthName(result.months[0] && result.months[0].name)) {
    current = result;
    writeJSON(CURRENT_FILE, current);
    meta.lastCurrentSync = new Date().toISOString();
    writeJSON(META_FILE, meta);
  }
}

function isCurrentMonthName(name) {
  if (!name) return false;
  const low = String(name).toLowerCase();
  const now = new Date();
  for (const [rx, m] of MONTHS_RX) {
    if (new RegExp(rx).test(low)) {
      const y = low.match(/(19|20)\d{2}/);
      return m === now.getMonth() + 1 && (!y || parseInt(y[0], 10) === now.getFullYear());
    }
  }
  return false;
}

/** Полная синхронизация: список месяцев + все данные. */
async function syncAll(callAppsScript, onProgress) {
  if (syncing) return { ok: false, error: 'Синхронизация уже идёт' };
  syncing = true;
  const t0 = Date.now();
  try {
    const months = await callAppsScript('listMonths');
    if (!Array.isArray(months) || !months.length) throw new Error('Пустой список месяцев от Apps Script');
    saveIndex(months);
    let done = 0;
    const CONCURRENCY = 4;
    let cursor = 0;
    async function worker() {
      while (cursor < months.length) {
        const m = months[cursor++];
        try {
          const result = await callAppsScript('getData', { scope: m.id });
          saveMonth(m.id, result);
        } catch (e) {
          console.log('[db] не удалось загрузить ' + m.name + ': ' + e.message);
        }
        done++;
        if (onProgress) onProgress(done, months.length, m.name);
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, months.length) }, worker));
    meta.lastSync = new Date().toISOString();
    meta.months = months.length;
    writeJSON(META_FILE, meta);
    return { ok: true, months: months.length, seconds: (Date.now() - t0) / 1000 };
  } finally {
    syncing = false;
  }
}

/**
 * Обновить только список месяцев (без полной перевыгрузки).
 * Нужен, чтобы новый месяц появлялся в приложении сразу после создания
 * Google-таблицы, а не ждал суточной синхронизации.
 */
async function refreshIndex(callAppsScript) {
  if (indexRefreshing) return indexRefreshing;
  indexRefreshing = (async () => {
    const t0 = Date.now();
    const months = await callAppsScript('listMonths');
    if (!Array.isArray(months) || !months.length) {
      throw new Error('Пустой список месяцев от Apps Script');
    }
    const oldIds = new Set((getIndex() || []).map(m => m.id));
    const added = months.filter(m => !oldIds.has(m.id));
    saveIndex(months);
    meta.lastIndexSync = new Date().toISOString();
    meta.months = months.length;
    writeJSON(META_FILE, meta);

    // Новые месяцы догружаем в фоне, чтобы не задерживать ответ клиенту.
    if (added.length && !syncing) {
      fillMissingMonths(callAppsScript).catch(e => {
        console.log('[db] догрузка новых месяцев не удалась: ' + e.message);
      });
    }
    return {
      ok: true,
      months: months.length,
      added: added.map(m => m.name),
      seconds: (Date.now() - t0) / 1000
    };
  })();
  try {
    return await indexRefreshing;
  } finally {
    indexRefreshing = null;
  }
}

/** Догрузить данные месяцев, которых ещё нет в памяти (например, только что созданных). */
async function fillMissingMonths(callAppsScript) {
  if (loadingMissing) return;
  loadingMissing = true;
  try {
    for (const m of (getIndex() || [])) {
      if (monthData.has(m.id)) continue;
      try {
        const result = await callAppsScript('getData', { scope: m.id });
        saveMonth(m.id, result);
        console.log('[db] догружен новый месяц: ' + m.name);
      } catch (e) {
        console.log('[db] не удалось догрузить ' + m.name + ': ' + e.message);
      }
    }
  } finally {
    loadingMissing = false;
  }
}

/** Обновить только текущий месяц (быстро). */
async function syncCurrent(callAppsScript) {
  const months = getIndex() || [];
  let target = months.find(m => isCurrentMonthName(m.name));
  if (!target && months.length) target = months[0];
  if (!target) return { ok: false, error: 'Нет месяцев в базе' };
  try {
    const result = await callAppsScript('getData', { scope: target.id });
    saveMonth(target.id, result);
    return { ok: true, name: target.name };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = {
  load, getIndex, getLoadedCount, getMonth, getCurrent, getMeta, isSyncing,
  getAll, saveIndex, saveMonth, syncAll, syncCurrent, isCurrentMonthName,
  refreshIndex, fillMissingMonths
};
