/**
 * Photo Search App — Frontend Client
 *
 * Авторизация admin/альбион.
 * Все запросы идут через бэкенд (/api/*).
 *
 * Режимы поиска:
 *  - по названию (колонка A): свободный текст (вхождение) или выбранные названия
 *  - по адресу (лист): свободный текст или выбранные адреса
 *  - по датам: только даты, за которые есть отметки
 * Списки прокручиваемые, с фильтром; поддерживают мультивыбор (клик = переключить).
 */

/* ================= СОСТОЯНИЕ ================= */
var CUR = null;
var LAST_EXPORT = null;
var LAST_SCOPE = null;
var nameTimer = null;
var sheetTimer = null;
var dateTimer = null;
var deferredPrompt = null;
var authToken = null;
var authRole = null;
var showAllCollections = false;
var activeCollections = { name: '', sheet: '' };
var stateSaveTimer = null;

var NAME_ITEMS = [];      // все названия
var SHEET_ITEMS = [];     // все адреса
var DATE_ITEMS = [];      // даты с отметками (по убыванию)
var selNames = new Set(); // выбранные названия
var selSheets = new Set();// выбранные адреса
var selDates = new Set(); // выбранные даты

// Русские названия месяцев в родительном падеже
var MONTH_GEN = ['января','февраля','марта','апреля','мая','июня',
                 'июля','августа','сентября','октября','ноября','декабря'];
var MONTH_RX = [
  ['январ', 1], ['феврал', 2], ['март', 3], ['апрел', 4], ['ма[йя]', 5], ['июн', 6],
  ['июл', 7], ['август', 8], ['сентябр', 9], ['октябр', 10], ['ноябр', 11], ['декабр', 12]
];

/** Разобрать название месяца: вернуть {m, y} или null */
function parseMonth(name) {
  if (!name) return null;
  var low = String(name).toLowerCase();
  for (var i = 0; i < MONTH_RX.length; i++) {
    if (new RegExp(MONTH_RX[i][0]).test(low)) {
      var y = low.match(/(19|20)\d{2}/);
      return { m: MONTH_RX[i][1], y: y ? parseInt(y[0], 10) : new Date().getFullYear() };
    }
  }
  return null;
}

/** Достать день 1–31 из строки отметки */
function parseDay(value) {
  var m = String(value == null ? '' : value).match(/\b(\d{1,2})\b/);
  if (!m) return null;
  var d = parseInt(m[1], 10);
  return d >= 1 && d <= 31 ? d : null;
}

/** Подпись даты вида «27 ноября 2026» */
function dateLabel(day, month, year) {
  return day + ' ' + MONTH_GEN[month - 1] + ' ' + year;
}

/* ================= АВТОРИЗАЦИЯ ================= */

async function handleLogin(e) {
  e.preventDefault();
  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value.trim();
  const errorEl = document.getElementById('authError');
  errorEl.style.display = 'none';

  try {
    const resp = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await resp.json();
    if (!resp.ok) {
      errorEl.textContent = data.error || 'Ошибка входа';
      errorEl.style.display = 'block';
      return false;
    }
    authToken = data.user.username;
    authRole = data.user.role || 'user';
    showMainApp();
    return false;
  } catch (err) {
    errorEl.textContent = 'Ошибка соединения с сервером';
    errorEl.style.display = 'block';
    return false;
  }
}

async function handleLogout() {
  try { await fetch('/api/logout', { method: 'POST' }); } catch (e) {}
  authToken = null;
  authRole = null;
  CUR = null;
  LAST_EXPORT = null;
  LAST_SCOPE = null;
  showAuthScreen();
}

async function checkAuth() {
  try {
    const resp = await fetch('/api/me');
    if (resp.ok) {
      const data = await resp.json();
      authToken = data.user.username;
      authRole = data.user.role || 'user';
      showMainApp();
      return true;
    }
  } catch (e) {}
  return false;
}

function showAuthScreen() {
  document.getElementById('authScreen').classList.add('active');
  document.getElementById('loadingScreen').classList.remove('active');
  document.getElementById('mainApp').classList.remove('active');
  document.getElementById('loginForm').reset();
  ['usersBtn', 'statsBtn'].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) b.classList.remove('active');
  });
  ['usersPanel', 'statsPanel'].forEach(function (id) {
    var p = document.getElementById(id);
    if (p) p.style.display = 'none';
  });
}

function showMainApp() {
  document.getElementById('authScreen').classList.remove('active');
  document.getElementById('loadingScreen').classList.remove('active');
  document.getElementById('mainApp').classList.add('active');
  document.getElementById('userGreeting').textContent = '👤 ' + authToken;
  const isAdmin = authRole === 'admin';
  const diagnoseBtn = document.getElementById('diagnoseBtn');
  if (diagnoseBtn) diagnoseBtn.style.display = isAdmin ? '' : 'none';
  const usersBtn = document.getElementById('usersBtn');
  if (usersBtn) usersBtn.style.display = isAdmin ? '' : 'none';
  const statsBtn = document.getElementById('statsBtn');
  if (statsBtn) statsBtn.style.display = isAdmin ? '' : 'none';

  loadPreferences().then(function () {
    loadCollections('name');
    loadCollections('sheet');
  });

  // После загрузки месяцев восстанавливаем сохранённое состояние пользователя
  loadMonths().then(function () { return restoreState(); }).catch(function () {});
}

/* ================= УТИЛИТЫ ================= */

/** fetch с таймаутом и понятной ошибкой */
async function fetchJSON(url, options, timeoutMs) {
  timeoutMs = timeoutMs || 180000;
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
  try {
    const resp = await fetch(url, Object.assign({ signal: ctrl.signal }, options || {}));
    const data = await resp.json().catch(function () { return {}; });
    if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('превышено время ожидания (' + Math.round(timeoutMs / 1000) + ' сек)');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Живой счётчик в статусе, пока идёт запрос. Возвращает stop(). */
function startTicker(el, label) {
  const t0 = Date.now();
  function tick() {
    const s = Math.round((Date.now() - t0) / 1000);
    el.innerHTML = '<span class="loading-dot"></span> ' + label + ' (' + s + ' сек)';
  }
  tick();
  const id = setInterval(tick, 1000);
  return function () { clearInterval(id); };
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Показать ошибку в статусе с кнопкой «Повторить» */
function showError(el, prefix, msg, retryFn) {
  window.__lastRetry = retryFn || null;
  el.innerHTML = esc(prefix + ': ' + msg) +
    (retryFn ? ' <button class="btn-sm" onclick="retryLast()">↻ Повторить</button>' : '');
}
function retryLast() {
  if (typeof window.__lastRetry === 'function') window.__lastRetry();
}

/** Сообщение в подвале */
function setFooter(text, isError) {
  var el = document.getElementById('footerStatus');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isError ? '#c5221f' : '#2e7d32';
  if (text) {
    clearTimeout(window.__footerTimer);
    window.__footerTimer = setTimeout(function () { el.textContent = ''; }, 15000);
  }
}

/** Записать действие в серверный журнал (не блокирует UI) */
async function logClientAction(action, detail) {
  try {
    await fetch('/api/activity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: action, detail: detail || '' })
    });
  } catch (e) {}
}

/* ================= ЗАГРУЗКА МЕСЯЦЕВ ================= */

function fillMonthSelect(months) {
  const sel = document.getElementById('monthSelect');
  sel.innerHTML = '';
  months.forEach(function (m) {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.name;
    sel.appendChild(o);
  });
  const all = document.createElement('option');
  all.value = 'ALL';
  all.textContent = '— ВСЕ МЕСЯЦЫ (загрузка по запросу) —';
  sel.appendChild(all);
}

async function loadMonths() {
  const statusEl = document.getElementById('monthStatus');
  const stop = startTicker(statusEl, 'Загружаю список месяцев');

  try {
    const months = await fetchJSON('/api/listMonths', null, 120000);
    stop();

    if (!Array.isArray(months) || !months.length) {
      statusEl.innerText = 'Не найдены Google Таблицы с названиями месяцев.';
      return;
    }

    fillMonthSelect(months);
    return loadScope(months[0].id);
  } catch (err) {
    stop();
    showError(statusEl, 'Ошибка загрузки месяцев', err.message, loadMonths);
  }
}

/** Принудительно проверить Диск на новые месяцы, не трогая текущий выбор. */
async function refreshMonths() {
  const statusEl = document.getElementById('monthStatus');
  const sel = document.getElementById('monthSelect');
  const prev = sel.value;
  const before = {};
  Array.from(sel.options).forEach(function (o) { if (o.value) before[o.value] = o.textContent; });

  const stop = startTicker(statusEl, 'Проверяю новые месяцы');
  logClientAction('refreshMonths', 'Проверка Диска');
  try {
    const months = await fetchJSON('/api/listMonths?refresh=1', null, 180000);
    stop();

    if (!Array.isArray(months) || !months.length) {
      statusEl.innerText = 'Не найдены Google Таблицы с названиями месяцев.';
      return;
    }

    const added = months.filter(function (m) { return !before[m.id]; }).map(function (m) { return m.name; });
    fillMonthSelect(months);

    if (prev === 'ALL') sel.value = 'ALL';
    else if (prev && months.some(function (m) { return m.id === prev; })) sel.value = prev;

    statusEl.innerText = added.length
      ? 'Новые месяцы: ' + added.join(', ')
      : 'Месяцев: ' + months.length + ' — новых нет';

    // После обновления списка месяцев перезагружаем данные выбранного месяца.
    // loadScope() пересчитает все фильтры (name/sheet/dates) из свежего CUR,
    // затем повторно выполним поиск на активной вкладке — результаты тоже станут свежими.
    const hadSearch = !!LAST_EXPORT;
    const activeTab = (document.querySelector('.tab.active') || {}).getAttribute
      ? document.querySelector('.tab.active').getAttribute('data-tab') : 'names';
    // loadScope() очищает поля и выбранные элементы — сохраняем их, чтобы повторить поиск
    const snap = {
      nameQ: document.getElementById('nameInput').value,
      sheetQ: document.getElementById('sheetInput').value,
      dateQ: document.getElementById('dateInput').value,
      names: Array.from(selNames),
      sheets: Array.from(selSheets),
      dates: Array.from(selDates),
      exact: document.getElementById('exactChk').checked
    };
    const freshId = sel.value;
    const targetId = freshId && months.some(function (m) { return m.id === freshId; }) ? freshId : months[0].id;
    await loadScope(targetId, true);

    // Восстанавливаем запрос/выбор и перерисовываем списки с актуальными данными
    document.getElementById('nameInput').value = snap.nameQ;
    document.getElementById('sheetInput').value = snap.sheetQ;
    document.getElementById('dateInput').value = snap.dateQ;
    document.getElementById('exactChk').checked = snap.exact;
    selNames = new Set(snap.names);
    selSheets = new Set(snap.sheets);
    selDates = new Set(snap.dates);
    renderList('nameListBox', NAME_ITEMS, snap.nameQ, selNames, 'name');
    renderList('sheetListBox', SHEET_ITEMS, snap.sheetQ, selSheets, 'sheet');
    renderList('dateListBox', DATE_ITEMS, snap.dateQ, selDates, 'date');

    if (hadSearch) {
      if (activeTab === 'dates') searchByDates();
      else if (activeTab === 'sheets') searchBySheet(false);
      else searchByName();
    }
  } catch (err) {
    stop();
    showError(statusEl, 'Ошибка обновления списка месяцев', err.message, refreshMonths);
  }
}

/* ================= ЗАГРУЗКА ДАННЫХ ================= */

async function loadScope(scope, fresh) {
  CUR = null;
  const statusEl = document.getElementById('monthStatus');
  const stop = startTicker(statusEl, 'Загружаю данные месяца');

  try {
    const url = '/api/getData?scope=' + encodeURIComponent(scope) + (fresh ? '&fresh=1' : '');
    const data = await fetchJSON(url, null, 180000);
    stop();
    CUR = data;
    LAST_SCOPE = CUR.scope || '';
    if (!Array.isArray(CUR.months)) {
      console.error('[loadScope] CUR.months is not an array:', CUR);
    } else {
      fillLists();
      statusEl.innerText = 'Файлов в выборке: ' + CUR.months.length;
    }
    // Очищаем результаты всех трёх вкладок: они должны строиться из свежего CUR
    clearName();
    clearSheet();
    clearDates();
  } catch (e) {
    stop();
    showError(statusEl, 'Ошибка загрузки данных', e.message, function () { loadScope(scope, fresh); });
  }
}

function onMonthChange() {
  var sel = document.getElementById('monthSelect');
  var v = sel.value;
  console.log('[onMonthChange] selected month:', v);
  if (v === 'ALL' && !confirm('Загрузить ВСЕ месяцы сразу? Первая загрузка может занять минуту.')) {
    sel.value = LAST_SCOPE || (sel.options.length ? sel.options[0].value : v);
    // For browser service worker cache refresh — this won't affect server-side memory cache
    // The server's 10-minute cache is independent of this
    console.log('[onMonthChange] loading scope:', v, 'from', typeof navigator === 'undefined' ? 'server' : 'client'); 
    return;
  }
  return loadScope(v).then(function () {
    return Promise.all([loadCollections('name'), loadCollections('sheet')]);
  }).then(function () {
    return applyMonthCollections();
  });
}

/* ================= СПИСКИ С МУЛЬТИВЫБОРОМ ================= */

function fillLists() {
  if (!CUR || !Array.isArray(CUR.months)) return; // защита от null/undefined
  var names = {}, sheets = {}, dates = {};
  CUR.months.forEach(function (m) {
    m.data.names.forEach(function (n) { names[n] = 1; });
    m.data.sheets.forEach(function (s) { sheets[s.display] = 1; });
    var pm = parseMonth(m.name);
    if (!pm) return;
    m.data.sheets.forEach(function (s) {
      s.rows.forEach(function (r) {
        (r.dates || []).forEach(function (v) {
          var d = parseDay(v);
          if (d == null) return;
          dates[dateLabel(d, pm.m, pm.y)] = pm.y * 10000 + pm.m * 100 + d;
        });
      });
    });
  });
  NAME_ITEMS = Object.keys(names).sort(function (a, b) { return a.localeCompare(b, 'ru'); });
  SHEET_ITEMS = Object.keys(sheets).sort(function (a, b) { return a.localeCompare(b, 'ru'); });
  var dateKeys = Object.keys(dates);
  dateKeys.sort(function (a, b) { return dates[b] - dates[a]; }); // сначала новые
  DATE_ITEMS = dateKeys.map(function (k) { return k; });
  selNames = new Set();
  selSheets = new Set();
  selDates = new Set();
  console.log('[fillLists] nameItems:', NAME_ITEMS.length, ' sheetItems:', SHEET_ITEMS.length, ' dateItems:', DATE_ITEMS.length);
  renderList('nameListBox', NAME_ITEMS, '', selNames, 'name');
  renderList('sheetListBox', SHEET_ITEMS, '', selSheets, 'sheet');
  renderList('dateListBox', DATE_ITEMS, '', selDates, 'date');
}

/** Отрисовка списка: фильтр по вводу, подсветка выбранных, без схлопывания */
function renderList(boxId, items, query, selectedSet, kind) {
  var box = document.getElementById(boxId);
  if (!box) return;
  var q = (query || '').trim().toLowerCase();
  var filtered = q ? items.filter(function (x) { return x.toLowerCase().indexOf(q) !== -1; }) : items.slice();

  // Выбранные поднимаем наверх (в порядке выбора), остальные — по алфавиту
  var shown = [];
  selectedSet.forEach(function (v) {
    if (filtered.indexOf(v) !== -1) shown.push(v);
  });
  filtered.forEach(function (v) {
    if (!selectedSet.has(v)) shown.push(v);
  });

  var countEl = document.getElementById(kind === 'name' ? 'nameCount' : (kind === 'sheet' ? 'sheetCount' : 'dateCount'));
  if (countEl) {
    countEl.textContent = shown.length + ' из ' + items.length +
      (selectedSet.size ? ' · выбрано ' + selectedSet.size : '');
  }

  if (!shown.length) {
    box.innerHTML = '<div class="listbox-empty">Ничего не найдено</div>';
    return;
  }

  var html = '';
  var limit = 400;
  for (var i = 0; i < shown.length && i < limit; i++) {
    var v = shown[i];
    var on = selectedSet.has(v);
    html += '<div class="listbox-item' + (on ? ' active' : '') + '" data-kind="' + kind +
            '" data-value="' + esc(v) + '">' + (on ? '✓ ' : '') + esc(v) + '</div>';
  }
  if (shown.length > limit) {
    html += '<div class="listbox-empty">… ещё ' + (shown.length - limit) + ' (уточните фильтр)</div>';
  }
  box.innerHTML = html;
}

/** Переключить выбор элемента */
function toggleSelect(kind, value) {
  var set = kind === 'name' ? selNames : (kind === 'sheet' ? selSheets : selDates);
  if (set.has(value)) set.delete(value); else set.add(value);

  var items = kind === 'name' ? NAME_ITEMS : (kind === 'sheet' ? SHEET_ITEMS : DATE_ITEMS);
  var input = document.getElementById(kind === 'name' ? 'nameInput' : (kind === 'sheet' ? 'sheetInput' : 'dateInput'));
  renderList(kind === 'name' ? 'nameListBox' : (kind === 'sheet' ? 'sheetListBox' : 'dateListBox'), items, input ? input.value : '', set, kind);

  if (kind === 'name') searchByName();
  else if (kind === 'sheet') searchBySheet(false);
  else searchByDates();
}

/** Обработчик клика по списку и чипам (делегирование) */
document.addEventListener('click', function (e) {
  var item = e.target.closest ? e.target.closest('.listbox-item') : null;
  if (item && item.getAttribute('data-value') !== null) {
    toggleSelect(item.getAttribute('data-kind'), item.getAttribute('data-value'));
  }
});

/** Ввод в поле названия: только фильтрует список, выбор не сбрасывает */
function onNameType() {
  renderList('nameListBox', NAME_ITEMS, document.getElementById('nameInput').value, selNames, 'name');
  clearTimeout(nameTimer);
  nameTimer = setTimeout(searchByName, 300);
}

function onSheetType() {
  renderList('sheetListBox', SHEET_ITEMS, document.getElementById('sheetInput').value, selSheets, 'sheet');
  clearTimeout(sheetTimer);
  sheetTimer = setTimeout(function () { searchBySheet(false); }, 300);
}

function onDateType() {
  renderList('dateListBox', DATE_ITEMS, document.getElementById('dateInput').value, selDates, 'date');
  clearTimeout(dateTimer);
  dateTimer = setTimeout(searchByDates, 300);
}

/* ================= ПОИСК ПО НАЗВАНИЮ ================= */

function searchByName() {
  if (!CUR) return;
  var q = document.getElementById('nameInput').value.trim();
  var ql = q.toLowerCase();
  var exact = document.getElementById('exactChk').checked;
  var useSelection = selNames.size > 0;

  // Набор для точного сопоставления по выбранным
  var pick = {};
  selNames.forEach(function (n) { pick[n.toLowerCase()] = 1; });

  if (!useSelection && !q) {
    document.getElementById('result1').innerHTML = '';
    document.getElementById('status1').innerText = 'Выберите названия из списка (можно несколько) или введите текст';
    LAST_EXPORT = null;
    scheduleSaveState();
    return;
  }

  var out = [];
  CUR.months.forEach(function (m) {
    m.data.sheets.forEach(function (s) {
      var matched = s.rows.filter(function (r) {
        var n = r.name.toLowerCase();
        if (useSelection) return pick[n] === 1;      // выбрано несколько — точное совпадение
        return exact ? n === ql : n.indexOf(ql) !== -1;
      });
      if (matched.length) {
        var per = {};
        matched.forEach(function (r) { per[r.name] = (per[r.name] || 0) + 1; });
        var namesStr = Object.keys(per).map(function (n) {
          return per[n] > 1 ? n + ' ×' + per[n] : n;
        }).join(', ');
        var dates = [];
        matched.forEach(function (r) { dates.push.apply(dates, r.dates); });
        out.push({ month: m.name, sheet: s.display, names: namesStr, count: matched.length, dates: dates });
      }
    });
  });

  var html = '<table><tr><th>Месяц</th><th>Даты</th><th>Лист</th><th>Найденные названия (связанные)</th></tr>';
  var total = 0;
  out.forEach(function (r) {
    total += r.count;
    html += '<tr><td>' + esc(r.month) + '</td><td>' + esc(r.dates.length ? r.dates.join(', ') : '—') +
            '</td><td>' + esc(r.sheet) + '</td><td>' + esc(r.names) + '</td></tr>';
  });
  html += '</table>';

  document.getElementById('result1').innerHTML = out.length ? html : '';

  var what = useSelection
    ? 'выбранным (' + selNames.size + '): ' + Array.from(selNames).join(', ')
    : '«' + q + '»';
  document.getElementById('status1').innerText = out.length
    ? 'Найдено строк по ' + what + ' — всего: ' + total
    : 'По ' + what + ' ничего не найдено';

  LAST_EXPORT = {
    title: useSelection ? ('Выбранные названия (' + selNames.size + ')') : ('Поиск названия: «' + q + '»'),
    headers: ['Месяц', 'Даты', 'Лист', 'Найденные названия (связанные)'],
    rows: out.map(function (r) { return [r.month, r.dates.join(', '), r.sheet, r.names]; })
  };
  scheduleSaveState();
  logClientAction('search', 'названия: ' + (useSelection ? 'выбрано ' + selNames.size : q));
}

function clearName() {
  document.getElementById('nameInput').value = '';
  document.getElementById('result1').innerHTML = '';
  document.getElementById('status1').innerText = '';
  selNames = new Set();
  renderList('nameListBox', NAME_ITEMS, '', selNames, 'name');
  LAST_EXPORT = null;
  scheduleSaveState();
}

/* ================= ПОИСК ПО АДРЕСУ ================= */

function searchBySheet(showAll) {
  if (!CUR) return;
  var q = document.getElementById('sheetInput').value.trim();
  var ql = q.toLowerCase();
  var useSelection = selSheets.size > 0 && !showAll;

  if (!useSelection && !q && !showAll) {
    document.getElementById('result2').innerHTML = '';
    document.getElementById('status2').innerText = 'Выберите адреса из списка (можно несколько), введите текст или нажмите «Все адреса»';
    LAST_EXPORT = null;
    return;
  }

  var pick = {};
  selSheets.forEach(function (s) { pick[s.toLowerCase()] = 1; });

  var out = [];
  CUR.months.forEach(function (m) {
    m.data.sheets.forEach(function (s) {
      var hay = (s.name + ' ' + s.display).toLowerCase();
      if (useSelection) {
        if (!pick[hay] && !pick[s.display.toLowerCase()] && !pick[s.name.toLowerCase()]) return;
      } else if (!showAll) {
        if (hay.indexOf(ql) === -1 && ql.indexOf(hay) === -1) return;
      }
      s.rows.forEach(function (r) {
        out.push({ month: m.name, sheet: s.display, name: r.name, dates: r.dates });
      });
    });
  });

  var html = '<table><tr><th>Месяц</th><th>Даты</th><th>Лист</th><th>Название (колонка A)</th></tr>';
  out.forEach(function (r) {
    html += '<tr><td>' + esc(r.month) + '</td><td>' + esc(r.dates.length ? r.dates.join(', ') : '—') +
            '</td><td>' + esc(r.sheet) + '</td><td>' + esc(r.name) + '</td></tr>';
  });
  html += '</table>';

  document.getElementById('result2').innerHTML = out.length ? html : '';
  var what = useSelection
    ? ('выбранным адресам (' + selSheets.size + ')')
    : (showAll ? 'всем адресам' : ('«' + q + '»'));
  document.getElementById('status2').innerText = out.length
    ? 'Строк по ' + what + ': ' + out.length
    : 'По ' + what + ' ничего не найдено';

  LAST_EXPORT = {
    title: useSelection ? ('Выбранные адреса (' + selSheets.size + ')') : (showAll ? 'Все адреса' : ('Поиск адреса: «' + q + '»')),
    headers: ['Месяц', 'Даты', 'Лист', 'Название (колонка A)'],
    rows: out.map(function (r) { return [r.month, r.dates.join(', '), r.sheet, r.name]; })
  };
  scheduleSaveState();
  logClientAction('search', 'адреса: ' + (useSelection ? 'выбрано ' + selSheets.size : q));
}

function clearSheet() {
  document.getElementById('sheetInput').value = '';
  document.getElementById('result2').innerHTML = '';
  document.getElementById('status2').innerText = '';
  selSheets = new Set();
  renderList('sheetListBox', SHEET_ITEMS, '', selSheets, 'sheet');
  LAST_EXPORT = null;
  scheduleSaveState();
}

/* ================= ПОИСК ПО ДАТАМ ================= */
function searchByDates() {
  if (!CUR) return;
  var q = document.getElementById('dateInput').value.trim().toLowerCase();
  var useSelection = selDates.size > 0;

  if (!useSelection && !q) {
    document.getElementById('result3').innerHTML = '';
    document.getElementById('status3').innerText = 'Выберите даты из списка (можно несколько) или введите текст';
    LAST_EXPORT = null;
    scheduleSaveState();
    return;
  }

  var out = [];
  CUR.months.forEach(function (m) {
    var pm = parseMonth(m.name);
    if (!pm) return;
    m.data.sheets.forEach(function (s) {
      s.rows.forEach(function (r) {
        var matched = (r.dates || []).filter(function (v) {
          var d = parseDay(v);
          if (d == null) return false;
          var label = dateLabel(d, pm.m, pm.y);
          return useSelection ? selDates.has(label) : label.toLowerCase().indexOf(q) !== -1;
        });
        if (matched.length) {
          out.push({ month: m.name, sheet: s.display, name: r.name, dates: matched });
        }
      });
    });
  });

  var html = '<table><tr><th>Месяц</th><th>Дата</th><th>Лист</th><th>Название (колонка A)</th></tr>';
  out.forEach(function (r) {
    html += '<tr><td>' + esc(r.month) + '</td><td>' + esc(r.dates.join(', ')) +
            '</td><td>' + esc(r.sheet) + '</td><td>' + esc(r.name) + '</td></tr>';
  });
  html += '</table>';

  document.getElementById('result3').innerHTML = out.length ? html : '';
  var what = useSelection
    ? ('выбранным датам (' + selDates.size + ')')
    : ('«' + q + '»');
  document.getElementById('status3').innerText = out.length
    ? 'Строк по ' + what + ': ' + out.length
    : 'По ' + what + ' ничего не найдено';

  LAST_EXPORT = {
    title: useSelection ? ('Выбранные даты (' + selDates.size + ')') : ('Поиск по дате: «' + q + '»'),
    headers: ['Месяц', 'Дата', 'Лист', 'Название (колонка A)'],
    rows: out.map(function (r) { return [r.month, r.dates.join(', '), r.sheet, r.name]; })
  };
  scheduleSaveState();
  logClientAction('search', 'даты: ' + (useSelection ? 'выбрано ' + selDates.size : q));
}

function clearDates() {
  document.getElementById('dateInput').value = '';
  document.getElementById('result3').innerHTML = '';
  document.getElementById('status3').innerText = '';
  selDates = new Set();
  renderList('dateListBox', DATE_ITEMS, '', selDates, 'date');
  LAST_EXPORT = null;
  scheduleSaveState();
}

/* ================= ВКЛАДКИ ================= */
function switchTab(tab) {
  document.querySelectorAll('.tab').forEach(function(t) {
    t.classList.toggle('active', t.getAttribute('data-tab') === tab);
  });
  document.querySelectorAll('.tab-panel').forEach(function(p) {
    p.classList.toggle('active', p.id === 'panel-' + tab);
  });
  if (tab === 'names') {
    renderList('nameListBox', NAME_ITEMS, document.getElementById('nameInput').value, selNames, 'name');
  } else if (tab === 'dates') {
    renderList('dateListBox', DATE_ITEMS, document.getElementById('dateInput').value, selDates, 'date');
  } else {
    renderList('sheetListBox', SHEET_ITEMS, document.getElementById('sheetInput').value, selSheets, 'sheet');
  }
  scheduleSaveState();
  logClientAction('tab', tab);
}

/* ================= АВТОСОХРАНЕНИЕ СОСТОЯНИЯ ================= */

function scheduleSaveState() {
  clearTimeout(stateSaveTimer);
  stateSaveTimer = setTimeout(saveStateNow, 400);
}

async function saveStateNow() {
  if (!authToken) return;
  try {
    var sel = document.getElementById('monthSelect');
    var active = document.querySelector('.tab.active');
    var state = {
      selectedMonth: sel ? sel.value : '',
      activeTab: active ? active.getAttribute('data-tab') : 'names',
      nameQuery: document.getElementById('nameInput').value,
      sheetQuery: document.getElementById('sheetInput').value,
      dateQuery: document.getElementById('dateInput').value,
      exact: document.getElementById('exactChk').checked,
      selectedNames: Array.from(selNames),
      selectedSheets: Array.from(selSheets),
      selectedDates: Array.from(selDates),
      showAllCollections: showAllCollections,
      activeCollections: activeCollections,
      results: {
        names: { html: document.getElementById('result1').innerHTML, status: document.getElementById('status1').textContent },
        sheets: { html: document.getElementById('result2').innerHTML, status: document.getElementById('status2').textContent },
        dates: { html: document.getElementById('result3').innerHTML, status: document.getElementById('status3').textContent }
      },
      lastExport: LAST_EXPORT,
      savedAt: new Date().toISOString()
    };
    await fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state)
    });
  } catch (e) {
    console.warn('[saveState]', e.message);
  }
}

async function restoreState() {
  if (!authToken) return;
  try {
    var st = await fetchJSON('/api/state');
    if (!st || !st.savedAt) return;
    var sel = document.getElementById('monthSelect');
    if (st.selectedMonth && Array.from(sel.options).some(function (o) { return o.value === st.selectedMonth; })) {
      if (st.selectedMonth !== LAST_SCOPE) {
        await loadScope(st.selectedMonth);
      }
      sel.value = st.selectedMonth;
    }
    document.getElementById('nameInput').value = st.nameQuery || '';
    document.getElementById('sheetInput').value = st.sheetQuery || '';
    document.getElementById('dateInput').value = st.dateQuery || '';
    document.getElementById('exactChk').checked = !!st.exact;
    selNames = new Set(st.selectedNames || []);
    selSheets = new Set(st.selectedSheets || []);
    selDates = new Set(st.selectedDates || []);
    renderList('nameListBox', NAME_ITEMS, document.getElementById('nameInput').value, selNames, 'name');
    renderList('sheetListBox', SHEET_ITEMS, document.getElementById('sheetInput').value, selSheets, 'sheet');
    renderList('dateListBox', DATE_ITEMS, document.getElementById('dateInput').value, selDates, 'date');

    if (st.results) {
      if (st.results.names) {
        document.getElementById('result1').innerHTML = st.results.names.html || '';
        document.getElementById('status1').textContent = st.results.names.status || '';
      }
      if (st.results.sheets) {
        document.getElementById('result2').innerHTML = st.results.sheets.html || '';
        document.getElementById('status2').textContent = st.results.sheets.status || '';
      }
      if (st.results.dates) {
        document.getElementById('result3').innerHTML = st.results.dates.html || '';
        document.getElementById('status3').textContent = st.results.dates.status || '';
      }
    }
    LAST_EXPORT = st.lastExport || null;
    if (st.showAllCollections !== undefined) {
      showAllCollections = !!st.showAllCollections;
      var allChk = document.getElementById('showAllCollChk');
      if (allChk) allChk.checked = showAllCollections;
    }
    if (st.activeCollections) activeCollections = st.activeCollections;
    switchTab(st.activeTab || 'names');

    await Promise.all([loadCollections('name'), loadCollections('sheet')]);
    await applyMonthCollections();
  } catch (e) {
    console.warn('[restoreState]', e.message);
  }
}

/* ================= ИМЕНОВАННЫЕ ПОДБОРКИ ================= */

async function loadPreferences() {
  try {
    var prefs = await fetchJSON('/api/preferences');
    showAllCollections = prefs.showAllCollections === true;
    var chk = document.getElementById('showAllCollChk');
    if (chk) chk.checked = showAllCollections;
  } catch (e) {
    console.warn('[loadPreferences]', e.message);
  }
}

async function changeShowAllCollections() {
  var chk = document.getElementById('showAllCollChk');
  showAllCollections = chk ? chk.checked : false;
  try {
    await fetch('/api/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ showAllCollections: showAllCollections })
    });
    await Promise.all([loadCollections('name'), loadCollections('sheet')]);
    setFooter(showAllCollections ? 'Показаны все подборки' : 'Показаны подборки текущего месяца', false);
    scheduleSaveState();
  } catch (e) {
    setFooter('❌ Ошибка сохранения настроек подборок: ' + e.message, true);
  }
}

async function loadCollections(kind) {
  try {
    var url = '/api/collections';
    if (!showAllCollections) {
      var monthSel = document.getElementById('monthSelect');
      if (monthSel && monthSel.value) url += '?monthId=' + encodeURIComponent(monthSel.value);
    }
    var all = await fetchJSON(url);
    var sel = document.getElementById(kind === 'name' ? 'nameCollSelect' : 'sheetCollSelect');
    if (!sel) return;
    var prev = sel.value;
    sel.innerHTML = '<option value="">— загрузить подборку —</option>';
    all.filter(function (c) { return c.kind === kind; }).forEach(function (c) {
      var o = document.createElement('option');
      o.value = c.id;
      o.textContent = c.name + ' (' + c.values.length + ')' +
        (showAllCollections && c.monthName ? ' [' + c.monthName + ']' : '');
      sel.appendChild(o);
    });
    if (prev && Array.from(sel.options).some(function (o) { return o.value === prev; })) sel.value = prev;
  } catch (e) {
    console.warn('[loadCollections]', e.message);
  }
}

async function saveCollection(kind) {
  var input = document.getElementById(kind === 'name' ? 'nameCollName' : 'sheetCollName');
  var name = input ? input.value.trim() : '';
  var values = Array.from(kind === 'name' ? selNames : selSheets);
  if (!values.length) {
    setFooter('Сначала выберите элементы в фильтре', true);
    return;
  }
  var monthSel = document.getElementById('monthSelect');
  var monthId = monthSel ? monthSel.value : '';
  var monthName = monthSel && monthSel.selectedIndex >= 0 ? monthSel.options[monthSel.selectedIndex].text : '';
  try {
    var resp = await fetch('/api/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: kind, name: name, values: values,
        monthId: monthId, monthName: monthName
      })
    });
    var data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'HTTP ' + resp.status);
    input.value = '';
    await loadCollections(kind);
    setFooter('✅ Подборка «' + name + '» сохранена', false);
  } catch (e) {
    setFooter('❌ Ошибка сохранения подборки: ' + e.message, true);
  }
}

async function applyCollection(kind, id) {
  if (!id) return;
  try {
    var all = await fetchJSON('/api/collections');
    var c = all.filter(function (x) { return x.id === id; })[0];
    if (!c) return;

    // Выбор подборки всегда загружает месяц, к которому она создана
    var monthSel = document.getElementById('monthSelect');
    if (c.monthId && monthSel && c.monthId !== monthSel.value) {
      await loadScope(c.monthId);
      monthSel.value = c.monthId;
    }

    if (kind === 'name') {
      selNames = new Set(c.values);
      renderList('nameListBox', NAME_ITEMS, document.getElementById('nameInput').value, selNames, 'name');
      searchByName();
    } else {
      selSheets = new Set(c.values);
      renderList('sheetListBox', SHEET_ITEMS, document.getElementById('sheetInput').value, selSheets, 'sheet');
      searchBySheet(false);
    }
    activeCollections[kind] = c.id;
    scheduleSaveState();
    setFooter('✅ Подборка «' + c.name + '» загружена', false);
  } catch (e) {
    setFooter('❌ Ошибка загрузки подборки: ' + e.message, true);
  }
}

/** Подборки текущего месяца загружаются вместе с ним (только когда показан список месяца) */
async function applyMonthCollections() {
  if (showAllCollections) return;
  var kinds = ['name', 'sheet'];
  for (var i = 0; i < kinds.length; i++) {
    var kind = kinds[i];
    var id = activeCollections[kind];
    if (!id) continue;
    var sel = document.getElementById(kind === 'name' ? 'nameCollSelect' : 'sheetCollSelect');
    if (sel && Array.from(sel.options).some(function (o) { return o.value === id; })) {
      await applyCollection(kind, id);
    }
  }
}

async function deleteCollection(kind) {
  var sel = document.getElementById(kind === 'name' ? 'nameCollSelect' : 'sheetCollSelect');
  var id = sel ? sel.value : '';
  if (!id) {
    setFooter('Выберите подборку для удаления', true);
    return;
  }
  try {
    await fetch('/api/collections/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id })
    });
    await loadCollections(kind);
    setFooter('Подборка удалена', false);
  } catch (e) {
    setFooter('❌ Ошибка удаления подборки: ' + e.message, true);
  }
}

/* ================= СТАТИСТИКА ДЕЙСТВИЙ (АДМИН) ================= */

const ACTION_LABELS = {
  login: 'Логины', logout: 'Выходы', search: 'Поиски', tab: 'Смена вкладок',
  refreshMonths: 'Обновление списка', refreshCache: 'Обновление кэша', sync: 'Синхронизации',
  collection_create: 'Создание подборок', collection_delete: 'Удаление подборок',
  user_create: 'Создание пользователей', user_delete: 'Удаление пользователей',
  export: 'Экспорты', preferences: 'Настройки'
};

function toggleStatsPanel() {
  var panel = document.getElementById('statsPanel');
  if (!panel) return;
  var show = panel.style.display === 'none';
  panel.style.display = show ? '' : 'none';
  if (show) {
    // Закрываем панель пользователей, если она была открыта
    var usersPanel = document.getElementById('usersPanel');
    if (usersPanel) usersPanel.style.display = 'none';
    var usersBtn = document.getElementById('usersBtn');
    if (usersBtn) usersBtn.classList.remove('active');
    loadStats();
  }
  var btn = document.getElementById('statsBtn');
  if (btn) btn.classList.toggle('active', show);
}

/** Старые записи были в UTC-ISO — приводим их к МСК */
function formatMskTime(ts) {
  if (!ts) return '';
  if (ts.indexOf('T') === -1) return ts;
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(new Date(ts));
  } catch (e) {
    return ts;
  }
}

async function loadStats() {
  try {
    var s = await fetchJSON('/api/stats?limit=50');
    var sum = document.getElementById('statsSummary');
    sum.innerHTML = '';
    var totalBox = document.createElement('div');
    totalBox.className = 'stat-box';
    totalBox.innerHTML = '<b>' + (s.total || 0) + '</b><span>всего событий</span>';
    sum.appendChild(totalBox);
    Object.keys(s.summary || {}).sort(function (a, b) { return s.summary[b] - s.summary[a]; }).forEach(function (key) {
      var box = document.createElement('div');
      box.className = 'stat-box';
      box.innerHTML = '<b>' + s.summary[key] + '</b><span>' + esc(ACTION_LABELS[key] || key) + '</span>';
      sum.appendChild(box);
    });

    var recent = document.getElementById('statsRecent');
    var html = '<table><tr><th>Время (МСК)</th><th>Пользователь</th><th>Действие</th><th>Детали</th></tr>';
    (s.recent || []).forEach(function (e) {
      var ts = formatMskTime(e.ts);
      html += '<tr><td>' + esc(ts) + '</td><td>' + esc(e.user) + '</td><td>' +
              esc(ACTION_LABELS[e.action] || e.action) + '</td><td>' + esc(e.detail || '') + '</td></tr>';
    });
    html += '</table>';
    recent.innerHTML = html;
  } catch (e) {
    setFooter('❌ Ошибка загрузки статистики: ' + e.message, true);
  }
}

/* ================= УПРАВЛЕНИЕ ПОЛЬЗОВАТЕЛЯМИ ================= */

function toggleUsersPanel() {
  var panel = document.getElementById('usersPanel');
  if (!panel) return;
  var show = panel.style.display === 'none';
  panel.style.display = show ? '' : 'none';
  if (show) {
    // Закрываем панель статистики, если она была открыта
    var statsPanel = document.getElementById('statsPanel');
    if (statsPanel) statsPanel.style.display = 'none';
    var statsBtn = document.getElementById('statsBtn');
    if (statsBtn) statsBtn.classList.remove('active');
    loadUsers();
  }
  var btn = document.getElementById('usersBtn');
  if (btn) btn.classList.toggle('active', show);
}

async function loadUsers() {
  try {
    var users = await fetchJSON('/api/users');
    var box = document.getElementById('usersList');
    box.innerHTML = '';
    users.forEach(function (u) {
      var chip = document.createElement('span');
      chip.className = 'user-chip';
      var t = document.createElement('span');
      t.textContent = '👤 ' + u.username;
      chip.appendChild(t);
      var role = document.createElement('span');
      role.className = 'role';
      role.textContent = u.role === 'admin' ? 'админ' : 'пользователь';
      chip.appendChild(role);
      var del = document.createElement('button');
      del.className = 'gray btn-sm';
      del.textContent = '✕';
      del.title = 'Удалить пользователя';
      del.onclick = function () { deleteUser(u.username); };
      chip.appendChild(del);
      box.appendChild(chip);
    });
  } catch (e) {
    document.getElementById('usersStatus').textContent = e.message;
  }
}

async function createUser() {
  var u = document.getElementById('newUsername').value.trim();
  var p = document.getElementById('newPassword').value;
  var role = document.getElementById('newRole').value;
  var status = document.getElementById('usersStatus');
  try {
    var resp = await fetch('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p, role: role })
    });
    var data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'HTTP ' + resp.status);
    document.getElementById('newUsername').value = '';
    document.getElementById('newPassword').value = '';
    status.textContent = 'Пользователь «' + u + '» добавлен';
    status.style.color = '#2e7d32';
    loadUsers();
  } catch (e) {
    status.textContent = e.message;
    status.style.color = '#c5221f';
  }
}

async function deleteUser(username) {
  if (!confirm('Удалить пользователя «' + username + '»?')) return;
  var status = document.getElementById('usersStatus');
  try {
    var resp = await fetch('/api/users/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username })
    });
    var data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'HTTP ' + resp.status);
    status.textContent = 'Пользователь «' + username + '» удалён';
    status.style.color = '#2e7d32';
    loadUsers();
  } catch (e) {
    status.textContent = e.message;
    status.style.color = '#c5221f';
  }
}

/* ================= ЭКСПОРТ ================= */

async function exportToSheet() {
  if (!LAST_EXPORT) {
    setFooter('Сначала выполните поиск', true);
    return;
  }
  try {
    // Месяц и год для заголовка и имени файла
    var sel = document.getElementById('monthSelect');
    var monthLabel = sel && sel.value ? sel.options[sel.selectedIndex].text : '';
    if (!monthLabel || monthLabel.indexOf('ВСЕ МЕСЯЦЫ') !== -1) {
      monthLabel = 'все_месяцы_' + new Date().getFullYear();
    } else if (!/\d{4}/.test(monthLabel)) {
      monthLabel = monthLabel.replace(/\s+/g, '_') + '_' + new Date().getFullYear();
    }

    var resp = await fetch('/api/exportXlsx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: LAST_EXPORT.title,
        headers: LAST_EXPORT.headers,
        rows: LAST_EXPORT.rows,
        monthLabel: monthLabel
      })
    });
    if (!resp.ok) {
      var err = await resp.json().catch(function () { return {}; });
      throw new Error(err.error || ('HTTP ' + resp.status));
    }
    var blob = await resp.blob();
    var cd = resp.headers.get('Content-Disposition') || '';
    var m = cd.match(/filename\*=UTF-8''([^;]+)/);
    var fileName = m ? decodeURIComponent(m[1]) : ('Фотоотчёты_' + monthLabel + '.xlsx');
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    setFooter('✅ XLSX файл сохранён: ' + fileName, false);
  } catch (e) {
    setFooter('❌ Ошибка экспорта: ' + e.message, true);
  }
}

/* ================= ДИАГНОСТИКА ================= */

async function runDiagnose() {
  setFooter('🔧 Идёт диагностика…', false);
  try {
    var resp = await fetch('/api/diagnose');
    var data = await resp.json();
    var msg = 'Папка: ' + (data.folderId || '(не указана)') +
      ' · Диск: ' + (data.driveAccessible ? 'доступен' : 'НЕТ') +
      ' · Google-таблиц: ' + (data.googleSheetsFound || 0) +
      ' · Файлов-месяцев: ' + (data.monthSheetsFound || 0);
    if (data.nonSheetMonthFiles && data.nonSheetMonthFiles.length) {
      msg += ' · Не-Google с месяцами: ' + data.nonSheetMonthFiles.length;
    }
    if (data.errors && data.errors.length) msg += ' · Ошибки: ' + data.errors.join('; ');
    setFooter(msg, !data.driveAccessible || (data.monthSheetsFound || 0) === 0);
  } catch (e) {
    setFooter('❌ Ошибка диагностики: ' + e.message, true);
  }
}

/* ================= PWA ================= */

window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  deferredPrompt = e;
});

function installPWA() {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  deferredPrompt.userChoice.then(function (ch) { console.log('Install:', ch.outcome); });
  deferredPrompt = null;
}

/* ================= ИНИЦИАЛИЗАЦИЯ ================= */
/* ================= АВТООБНОВЛЕНИЕ SW ================= */
function registerSWUpdates() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready.then(function(reg) {
    reg.addEventListener('updatefound', function() {
      var newWorker = reg.installing;
      newWorker.addEventListener('statechange', function() {
        if (newWorker.state === 'installed') {
          if (navigator.serviceWorker.controller) {
            if (confirm('Доступна новая версия приложения. Обновить?')) {
              newWorker.postMessage('skipWaiting');
              window.location.reload();
            }
          }
        }
      });
    });
  });
  setInterval(function() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then(function(reg) { reg.update(); });
    }
  }, 86400000);
}

document.addEventListener('DOMContentLoaded', function () {
  checkAuth().then(function (authenticated) {
    if (!authenticated) {
      showAuthScreen();
      document.getElementById('loadingScreen').classList.remove('active');
    }
  });
  registerSWUpdates();
});
