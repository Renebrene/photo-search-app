/**
 * Photo Search App — Backend Server
 *
 * Client-server application with admin/albion authentication.
 * Proxies requests to Google Apps Script web app (doGet/doPost).
 *
 * IMPORTANT: Google Apps Script web apps return ContentService JSON responses
 * via HTTP 302 redirect to script.googleusercontent.com/macros/echo. This server
 * follows those redirects and also unwraps double-encoded JSON strings.
 *
 * Usage:
 *   1. npm install
 *   2. npm start
 *   3. Open http://localhost:8443
 */

const express = require('express');
const session = require('express-session');
const bodyParser = require('body-parser');
const XLSX = require('xlsx');
const path = require('path');
const https = require('https');
const http = require('http');
const dns = require('dns');
const { URL } = require('url');
const db = require('./db');
const store = require('./store');

// В этой сети IPv6 не работает, а Node по умолчанию предпочитает его —
// из-за этого запросы к script.googleusercontent.com висели до таймаута.
// Принудительно используем IPv4.
try { dns.setDefaultResultOrder('ipv4first'); } catch (e) {}

const app = express();
const PORT = process.env.PORT || 8443;

/* ================= НАСТРОЙКИ ================= */
// URL вашего развёрнутого Google Apps Script веб-приложения
const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycby7xy2g0D1UJLw_UCdEo9QAgqZh5TSkJ21NgMJBng54q5SQ148pdMvrN7cVSQDiMT8HWg/exec';

const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT = 90000; // 90 сек на попытку

// Локальная база: все месяцы хранятся в JSON на сервере и читаются из памяти.
db.load();
store.load();
const CURRENT_REFRESH_MS = 10 * 60 * 1000; // текущий месяц обновляем раз в 10 минут
const FULL_SYNC_MS = 24 * 60 * 60 * 1000;   // полная перевыгрузка раз в сутки
const LIST_CACHE_MS = 60 * 1000;            // список месяцев держим в памяти не дольше минуты
let listCache = null;
let listCacheAt = 0;

/* ================= СЕССИИ ================= */
app.use(session({
  secret: 'photo-search-secret-key-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 86400000 } // 24 часа
}));

app.use(bodyParser.json({ limit: '10mb' }));
app.use(bodyParser.urlencoded({ extended: true }));

/* ================= СТАТИЧЕСКИЕ ФАЙЛЫ ================= */
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
}));

/* ================= АВТОРИЗАЦИЯ ================= */
function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  res.status(401).json({ error: 'Не авторизован. Войдите в систему.' });
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.user && req.session.user.role === 'admin') return next();
  res.status(403).json({ error: 'Доступно только администратору.' });
}

/* ================= ЛОГИН ================= */
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Укажите логин и пароль.' });
  }
  const user = store.getUser(username);
  if (!user || user.password !== String(password)) {
    return res.status(401).json({ error: 'Неверный логин или пароль.' });
  }
  const canonicalName = user.username || String(username).trim();
  req.session.user = {
    username: canonicalName,
    role: user.role || 'user',
    collectionMode: user.collectionMode || 'global'
  };
  store.logActivity(canonicalName, 'login', 'Вход в систему');
  res.json({ success: true, user: req.session.user });
});

app.post('/api/logout', (req, res) => {
  if (req.session && req.session.user) {
    store.logActivity(req.session.user.username, 'logout', 'Выход из системы');
  }
  req.session.destroy();
  res.json({ success: true });
});

app.get('/api/me', (req, res) => {
  if (req.session && req.session.user) {
    res.json({ user: req.session.user });
  } else {
    res.status(401).json({ error: 'Не авторизован' });
  }
});

/* ================= ПОЛЬЗОВАТЕЛИ (только админ) ================= */
app.get('/api/users', requireAuth, requireAdmin, (req, res) => {
  res.json(store.getUsers());
});

app.post('/api/users', requireAuth, requireAdmin, (req, res) => {
  const { username, password, role } = req.body || {};
  const r = store.addUser(username, password, role);
  if (!r.ok) return res.status(400).json({ error: r.error });
  store.logActivity(req.session.user.username, 'user_create', 'Создан: ' + username + ' (' + r.user.role + ')');
  res.json(r);
});

// POST вместо DELETE: логины могут быть кириллицей, URL-кодирование не нужно
app.post('/api/users/delete', requireAuth, requireAdmin, (req, res) => {
  const { username } = req.body || {};
  if (username === req.session.user.username) {
    return res.status(400).json({ error: 'Нельзя удалить самого себя' });
  }
  const r = store.deleteUser(username);
  if (!r.ok) return res.status(400).json({ error: r.error });
  store.logActivity(req.session.user.username, 'user_delete', 'Удалён: ' + username);
  res.json(r);
});

/* ================= ЖУРНАЛ ДЕЙСТВИЙ ================= */
app.post('/api/activity', requireAuth, (req, res) => {
  const { action, detail } = req.body || {};
  // Разрешаем только поиск/открытие вкладок/обновление списка — остальное пишется на сервере
  const allowed = ['search', 'tab', 'refreshMonths'];
  if (allowed.indexOf(action) === -1) return res.status(400).json({ error: 'Неизвестное действие' });
  store.logActivity(req.session.user.username, action, detail);
  res.json({ ok: true });
});

app.get('/api/stats', requireAuth, requireAdmin, (req, res) => {
  res.json(store.getActivityStats(req.query.limit));
});

/* ================= НАСТРОЙКИ ПОЛЬЗОВАТЕЛЯ ================= */
app.get('/api/preferences', requireAuth, (req, res) => {
  const user = store.getUser(req.session.user.username) || {};
  res.json({
    collectionMode: user.collectionMode || 'global',
    showAllCollections: user.showAllCollections === true
  });
});

app.post('/api/preferences', requireAuth, (req, res) => {
  const body = req.body || {};
  const out = {};
  if (body.collectionMode !== undefined) {
    const r = store.setCollectionMode(req.session.user.username, body.collectionMode);
    if (!r.ok) return res.status(400).json({ error: r.error });
    out.collectionMode = r.collectionMode;
    req.session.user.collectionMode = r.collectionMode;
  }
  if (body.showAllCollections !== undefined) {
    const r = store.setShowAllCollections(req.session.user.username, body.showAllCollections);
    if (!r.ok) return res.status(400).json({ error: r.error });
    out.showAllCollections = r.showAllCollections;
    req.session.user.showAllCollections = r.showAllCollections;
  }
  if (Object.keys(out).length) {
    store.logActivity(req.session.user.username, 'preferences', JSON.stringify(out));
  }
  res.json(out);
});

/* ================= ИМЕНОВАННЫЕ ПОДБОРКИ ================= */
app.get('/api/collections', requireAuth, (req, res) => {
  const monthId = req.query.monthId || '';
  res.json(store.listCollections(req.session.user.username, monthId));
});

app.post('/api/collections', requireAuth, (req, res) => {
  const { kind, name, values, monthId, monthName } = req.body || {};
  const r = store.addCollection(req.session.user.username, kind, name, values, monthId, monthName);
  if (!r.ok) return res.status(400).json({ error: r.error });
  store.logActivity(req.session.user.username, 'collection_create', name + ' [' + kind + '] ' + (monthName || ''));
  res.json(r);
});

app.post('/api/collections/delete', requireAuth, (req, res) => {
  const { id } = req.body || {};
  const r = store.deleteCollection(req.session.user.username, id);
  if (!r.ok) return res.status(404).json({ error: r.error || 'Подборка не найдена' });
  store.logActivity(req.session.user.username, 'collection_delete', id);
  res.json(r);
});

/* ================= СОХРАНЕНИЕ СОСТОЯНИЯ UI ================= */
app.get('/api/state', requireAuth, (req, res) => {
  res.json(store.loadState(req.session.user.username) || {});
});

app.post('/api/state', requireAuth, (req, res) => {
  res.json(store.saveState(req.session.user.username, req.body || {}));
});

/* ================= ПРОКСИ К GOOGLE APPS SCRIPT ================= */

/**
 * Выполняет HTTP-запрос к Google Apps Script web app.
 * - Следует за редиректами (301/302/303/307/308) — Apps Script отдаёт
 *   JSON через 302 на script.googleusercontent.com/macros/echo.
 * - Раскрывает двойное JSON-кодирование (Apps Script оборачивает
 *   строку JSON в ещё один JSON).
 */
function callAppsScript(action, params, method, attempt) {
  method = method || 'GET';
  attempt = attempt || 1;
  const MAX_ATTEMPTS = 2;

  return callAppsScriptOnce(action, params, method, MAX_REDIRECTS)
    .catch((err) => {
      // Одна повторная попытка при сетевом сбое/таймауте (не при ошибке Apps Script)
      const retriable = /Таймаут|Сетевая ошибка|Пустой ответ/.test(err.message || '');
      if (retriable && attempt < MAX_ATTEMPTS) {
        console.log('[retry] ' + action + ': ' + err.message);
        return new Promise(r => setTimeout(r, 700))
          .then(() => callAppsScript(action, params, method, attempt + 1));
      }
      throw err;
    });
}

/**
 * Одна HTTP-попытка к Apps Script:
 *  - идёт по редиректам (Apps Script отдаёт JSON через 302),
 *  - только IPv4,
 *  - раскрывает двойное JSON-кодирование.
 */
function callAppsScriptOnce(action, params, method, redirectsLeft) {
  method = method || 'GET';
  if (redirectsLeft === undefined) redirectsLeft = MAX_REDIRECTS;

  return new Promise((resolve, reject) => {
    const url = new URL(APPS_SCRIPT_URL);
    url.searchParams.set('action', action);
    if (method === 'GET' && params) {
      Object.keys(params).forEach(key => url.searchParams.set(key, params[key]));
    }

    function doRequest(targetUrl, reqMethod, body) {
      const protocol = targetUrl.protocol === 'https:' ? https : http;
      const req = protocol.request({
        hostname: targetUrl.hostname,
        path: targetUrl.pathname + targetUrl.search,
        method: reqMethod,
        family: 4,
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }
      }, (resp) => {
        const status = resp.statusCode;
        const location = resp.headers.location;

        if ([301, 302, 303, 307, 308].includes(status) && location) {
          if (redirectsLeft <= 0) return reject(new Error('Слишком много редиректов от Apps Script'));
          const nextUrl = new URL(location, targetUrl);
          const nextMethod = (status === 307 || status === 308) ? reqMethod : 'GET';
          return doRequest(nextUrl, nextMethod, null);
        }

        let data = '';
        resp.on('data', chunk => data += chunk);
        resp.on('end', () => {
          if (!data) return reject(new Error('Пустой ответ от Apps Script (HTTP ' + status + ')'));
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch (e) {
            if (data.trim().startsWith('<!DOCTYPE') || data.trim().startsWith('<html')) {
              return reject(new Error('Apps Script вернул HTML вместо JSON (страница входа или старый деплой).'));
            }
            return reject(new Error('Невалидный ответ от Apps Script: ' + data.substring(0, 200)));
          }
          if (typeof parsed === 'string') {
            try { parsed = JSON.parse(parsed); } catch (e2) { /* обычная строка, напр. "OK" */ }
          }
          resolve(parsed);
        });
      });

      req.on('error', (err) => reject(new Error('Сетевая ошибка при запросе к Apps Script: ' + (err.message || err.code || 'неизвестно'))));
      req.setTimeout(REQUEST_TIMEOUT, () => {
        req.destroy();
        reject(new Error('Таймаут запроса к Apps Script (' + REQUEST_TIMEOUT / 1000 + ' сек)'));
      });

      if (body) req.write(body);
      req.end();
    }

    const body = (method === 'POST' && params) ? JSON.stringify(params) : null;
    doRequest(url, method, body);
  });
}

/* ================= КЭШ В ПАМЯТИ ================= */
// Список месяцев меняется редко: держим 5 минут и отдаём мгновенно.
const memCache = new Map();
function cacheGet(key) {
  const e = memCache.get(key);
  if (!e) return null;
  if (Date.now() > e.exp) { memCache.delete(key); return null; }
  return e.value;
}
function cacheSet(key, value, ttlMs) {
  memCache.set(key, { value, exp: Date.now() + ttlMs });
}

/* ================= API ENDPOINTS ================= */

/**
 * Получить список месяцев.
 * Раз в минуту (или по кнопке «Обновить») сверяемся с Apps Script,
 * чтобы только что созданный месяц появлялся без ожидания суток.
 * При ошибке сети отдаём локальный индекс.
 */
app.get('/api/listMonths', requireAuth, async (req, res) => {
  const force = req.query.refresh === '1';
  if (!force && listCache && Date.now() - listCacheAt < LIST_CACHE_MS) {
    return res.json(listCache);
  }
  try {
    const r = await db.refreshIndex(callAppsScript);
    if (r.added && r.added.length) {
      console.log('[listMonths] новые месяцы: ' + r.added.join(', '));
    }
    listCache = db.getIndex();
    listCacheAt = Date.now();
    return res.json(listCache);
  } catch (e) {
    const local = db.getIndex();
    if (local) {
      listCache = local;
      listCacheAt = Date.now();
      return res.json(local);
    }
    res.status(500).json({ error: 'Ошибка при получении списка месяцев: ' + e.message });
  }
});

/** Получить данные для конкретного месяца или ALL — из локальной базы */
app.get('/api/getData', requireAuth, async (req, res) => {
  const { scope } = req.query;
  if (!scope) return res.status(400).json({ error: 'Не указан параметр scope' });
  const fresh = req.query.fresh === '1'; // принудительная перевыгрузка из Google

  if (!fresh) {
    if (scope === 'ALL') {
      const all = db.getAll();
      if (all.months.length && all.months.some(m => m.data && m.data.sheets && m.data.sheets.length)) {
        return res.json(all);
      }
    } else {
      const local = db.getMonth(scope);
      if (local) return res.json(local);
    }
  }

  // В базе нет (или запрошен fresh=1) — подтягиваем из Apps Script и сохраняем
  const t0 = Date.now();
  try {
    const params = { scope };
    if (fresh) params.fresh = '1';   // GAS сбросит свой 6-часовой кэш перед чтением
    const result = await callAppsScript('getData', params);
    if (result && result.error && !result.months) {
      const msg = String(result.error);
      const status = /не найден|not found/i.test(msg) ? 404 : 400;
      return res.status(status).json({ error: msg });
    }
    if (result && result.months) db.saveMonth(scope, result);
    console.log('[getData ' + String(scope).slice(0, 8) + '] (из Apps Script) ' + ((Date.now() - t0) / 1000).toFixed(2) + 's');
    res.json(result);
  } catch (e) {
    console.log('[getData] FAIL ' + ((Date.now() - t0) / 1000).toFixed(2) + 's: ' + e.message);
    const msg = String(e.message || '');
    const status = /не найден|not found/i.test(msg) ? 404 : (/invalid|неверн|некоррект/i.test(msg) ? 400 : 500);
    res.status(status).json({ error: 'Ошибка при получении данных: ' + msg });
  }
});

/** Полная перевыгрузка всех месяцев в локальную базу */
app.post('/api/sync', requireAuth, async (req, res) => {
  const result = await db.syncAll(callAppsScript, (done, total, name) => {
    console.log('[sync] ' + done + '/' + total + ' ' + name);
  });
  listCache = db.getIndex();
  listCacheAt = Date.now();
  store.logActivity(req.session.user.username, 'sync', 'Полная синхронизация месяцев');
  res.json(result);
});

/** Статус локальной базы */
app.get('/api/dbStatus', requireAuth, (req, res) => {
  res.json({
    months: db.getIndex() ? db.getIndex().length : 0,
    loaded: db.getLoadedCount(),
    lastSync: db.getMeta().lastSync || null,
    lastIndexSync: db.getMeta().lastIndexSync || null,
    lastCurrentSync: db.getMeta().lastCurrentSync || null,
    syncing: db.isSyncing(),
    current: db.getCurrent() && db.getCurrent().months && db.getCurrent().months[0]
      ? db.getCurrent().months[0].name : null
  });
});

/** Текущий месяц из отдельной базы */
app.get('/api/current', requireAuth, (req, res) => {
  const cur = db.getCurrent();
  if (cur) return res.json(cur);
  res.status(404).json({ error: 'База текущего месяца ещё не заполнена' });
});

/** Экспорт результатов на лист */
app.post('/api/exportResults', requireAuth, async (req, res) => {
  const { jsonStr } = req.body || {};
  if (!jsonStr) return res.status(400).json({ error: 'Не указаны данные для экспорта' });
  try {
    const result = await callAppsScript('exportResults', { jsonStr }, 'POST');
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: 'Ошибка при экспорте: ' + e.message });
  }
});

/** Экспорт результата в настоящий XLSX-файл (с месяцем и годом) */
app.post('/api/exportXlsx', requireAuth, async (req, res) => {
  const { title, headers, rows, monthLabel } = req.body || {};
  if (!Array.isArray(headers) || !headers.length || !Array.isArray(rows)) {
    return res.status(400).json({ error: 'Нет данных для экспорта' });
  }
  const month = String(monthLabel || '').trim();
  const mainTitle = 'Поиск по фотоотчётам' + (month ? ' — ' + month : '');
  const subtitle = String(title || '');
  const width = headers.length;

  const aoa = [[mainTitle], [subtitle], [], headers];
  rows.forEach((row) => aoa.push(Array.isArray(row) ? row : []));

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: width - 1 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: width - 1 } }
  ];
  ws['!cols'] = headers.map((h, i) => {
    let max = String(h || '').length;
    rows.forEach((r) => {
      const v = Array.isArray(r) ? r[i] : null;
      if (v != null) max = Math.max(max, String(v).length);
    });
    return { wch: Math.min(Math.max(max + 2, 12), 60) };
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Результаты');
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const safe = (s) => String(s).replace(/[\\/:*?"<>|]/g, '_').slice(0, 160);
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = p2(now.getDate()) + '.' + p2(now.getMonth() + 1) + '.' + now.getFullYear() +
                ' ' + p2(now.getHours()) + '-' + p2(now.getMinutes());
  const label = month || ('все_месяцы_' + now.getFullYear());
  const fileName = safe('Информация по фотоотчетам за ' + label + ' от ' + stamp) + '.xlsx';
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fileName));
  store.logActivity(req.session.user.username, 'export', fileName);
  res.send(buffer);
});

/** Обновить кэш */
app.post('/api/refreshCache', requireAuth, async (req, res) => {
  try {
    const result = await callAppsScript('refreshCache');
    const indexResult = await db.refreshIndex(callAppsScript);
    const currentResult = await db.syncCurrent(callAppsScript);
    listCache = db.getIndex();
    listCacheAt = Date.now();
    store.logActivity(req.session.user.username, 'refreshCache', 'Кэш обновлён вручную');
    res.json({ result, index: indexResult, current: currentResult });
  } catch (e) {
    res.status(500).json({ error: 'Ошибка при обновлении кэша: ' + e.message });
  }
});

/** Диагностика — проверка доступа к Диску и поиск файлов */
app.get('/api/diagnose', requireAuth, async (req, res) => {
  if (req.session.user.role !== 'admin') {
    return res.status(403).json({ error: 'Диагностика доступна только администратору.' });
  }
  try {
    const result = await callAppsScript('diagnose');
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: 'Ошибка диагностики: ' + e.message });
  }
});

/* ================= ОБРАБОТКА ОШИБОК ================= */
app.use((err, req, res, next) => {
  console.error('Error:', err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

/* ================= ЗАПУСК ================= */
app.listen(PORT, () => {
  // При старте сразу проверяем, не появились ли новые месяцы на Диске.
  db.refreshIndex(callAppsScript)
    .then(r => {
      listCache = db.getIndex();
      listCacheAt = Date.now();
      console.log('[startup-index] ' + JSON.stringify(r));
    })
    .catch(e => console.log('[startup-index] FAIL ' + e.message));

  // Каждые 10 минут: список месяцев + текущий месяц.
  setInterval(async () => {
    if (db.isSyncing()) return;
    try {
      const idx = await db.refreshIndex(callAppsScript);
      if (idx.added && idx.added.length) {
        listCache = db.getIndex();
        listCacheAt = Date.now();
        console.log('[auto-index] новые месяцы: ' + idx.added.join(', '));
      }
    } catch (e) {
      console.log('[auto-index] ' + e.message);
    }
    const r = await db.syncCurrent(callAppsScript);
    console.log('[auto-refresh] ' + JSON.stringify(r));
  }, CURRENT_REFRESH_MS).unref();

  setInterval(async () => {
    if (db.isSyncing()) return;
    const r = await db.syncAll(callAppsScript);
    listCache = db.getIndex();
    listCacheAt = Date.now();
    console.log('[auto-sync] ' + JSON.stringify(r));
  }, FULL_SYNC_MS).unref();

  console.log(`
  ╔══════════════════════════════════════════╗
  ║  🔍 Photo Search App                       ║
  ║  Сервер запущен на http://localhost:${PORT}   ║
  ║                                            ║
  ║  Логин: admin / admin                      ║
  ║  Логин: альбион / альбион                  ║
  ╚══════════════════════════════════════════╝
  `);
});
