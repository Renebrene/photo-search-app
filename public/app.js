/**
 * Photo Search App — Frontend Client
 *
 * Авторизация admin/альбион.
 * Все запросы идут через бэкенд (/api/*).
 *
 * Режимы поиска:
 *  - по названию (колонка A): свободный текст (вхождение) или выбранные названия
 *  - по адресу (лист): свободный текст или выбранные адреса
 * Списки прокручиваемые, с фильтром; поддерживают мультивыбор (клик = переключить).
 */

/* ================= СОСТОЯНИЕ ================= */
var CUR = null;
var LAST_EXPORT = null;
var LAST_SCOPE = null;
var nameTimer = null;
var sheetTimer = null;
var deferredPrompt = null;
var authToken = null;

var NAME_ITEMS = [];      // все названия
var SHEET_ITEMS = [];     // все адреса
var selNames = new Set(); // выбранные названия
var selSheets = new Set();// выбранные адреса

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
}

function showMainApp() {
  document.getElementById('authScreen').classList.remove('active');
  document.getElementById('loadingScreen').classList.remove('active');
  document.getElementById('mainApp').classList.add('active');
  document.getElementById('userGreeting').textContent = '👤 ' + authToken;
  // Диагностика доступна только администратору (admin/admin)
  const diagnoseBtn = document.getElementById('diagnoseBtn');
  if (diagnoseBtn) diagnoseBtn.style.display = (authToken === 'admin') ? '' : 'none';
  loadMonths();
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

/* ================= ЗАГРУЗКА МЕСЯЦЕВ ================= */

async function loadMonths() {
  const statusEl = document.getElementById('monthStatus');
  const stop = startTicker(statusEl, 'Загружаю список месяцев');

  try {
    const months = await fetchJSON('/api/listMonths', null, 120000);
    stop();

    const sel = document.getElementById('monthSelect');
    sel.innerHTML = '';

    if (!Array.isArray(months) || !months.length) {
      statusEl.innerText = 'Не найдены Google Таблицы с названиями месяцев.';
      return;
    }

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

    loadScope(months[0].id);
  } catch (err) {
    stop();
    showError(statusEl, 'Ошибка загрузки месяцев', err.message, loadMonths);
  }
}

/* ================= ЗАГРУЗКА ДАННЫХ ================= */

async function loadScope(scope) {
  CUR = null;
  const statusEl = document.getElementById('monthStatus');
  const stop = startTicker(statusEl, 'Загружаю данные месяца');

  try {
    const data = await fetchJSON('/api/getData?scope=' + encodeURIComponent(scope), null, 180000);
    stop();
    CUR = data;
    LAST_SCOPE = CUR.scope || '';
    if (!Array.isArray(CUR.months)) {
      console.error('[loadScope] CUR.months is not an array:', CUR);
    } else {
      fillLists();
      statusEl.innerText = 'Файлов в выборке: ' + CUR.months.length;
    }
    clearName();
    clearSheet();
  } catch (e) {
    stop();
    showError(statusEl, 'Ошибка загрузки данных', e.message, function () { loadScope(scope); });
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
  loadScope(v);
}

/* ================= СПИСКИ С МУЛЬТИВЫБОРОМ ================= */

function fillLists() {
  if (!CUR || !Array.isArray(CUR.months)) return; // защита от null/undefined
  var names = {}, sheets = {};
  CUR.months.forEach(function (m) {
    m.data.names.forEach(function (n) { names[n] = 1; });
    m.data.sheets.forEach(function (s) { sheets[s.display] = 1; });
  });
  NAME_ITEMS = Object.keys(names).sort(function (a, b) { return a.localeCompare(b, 'ru'); });
  SHEET_ITEMS = Object.keys(sheets).sort(function (a, b) { return a.localeCompare(b, 'ru'); });
  selNames = new Set();
  selSheets = new Set();
  console.log('[fillLists] nameItems:', NAME_ITEMS.length, ' sheetItems:', SHEET_ITEMS.length);
  renderList('nameListBox', NAME_ITEMS, '', selNames, 'name');
  renderList('sheetListBox', SHEET_ITEMS, '', selSheets, 'sheet');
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

  var countEl = document.getElementById(kind === 'name' ? 'nameCount' : 'sheetCount');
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
  var set = kind === 'name' ? selNames : selSheets;
  if (set.has(value)) set.delete(value); else set.add(value);

  var items = kind === 'name' ? NAME_ITEMS : SHEET_ITEMS;
  var input = document.getElementById(kind === 'name' ? 'nameInput' : 'sheetInput');
  renderList(kind === 'name' ? 'nameListBox' : 'sheetListBox', items, input.value, set, kind);

  if (kind === 'name') searchByName(); else searchBySheet(false);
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
}

function clearName() {
  document.getElementById('nameInput').value = '';
  document.getElementById('result1').innerHTML = '';
  document.getElementById('status1').innerText = '';
  selNames = new Set();
  renderList('nameListBox', NAME_ITEMS, '', selNames, 'name');
  LAST_EXPORT = null;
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
}

function clearSheet() {
  document.getElementById('sheetInput').value = '';
  document.getElementById('result2').innerHTML = '';
  document.getElementById('status2').innerText = '';
  selSheets = new Set();
  renderList('sheetListBox', SHEET_ITEMS, '', selSheets, 'sheet');
  LAST_EXPORT = null;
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
  } else {
    renderList('sheetListBox', SHEET_ITEMS, document.getElementById('sheetInput').value, selSheets, 'sheet');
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
