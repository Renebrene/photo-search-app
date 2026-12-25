/**
 * Локальное хранилище пользователей, именованных подборок и состояния UI.
 * Всё в JSON-файлах рядом с базой месяцев.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const COLLECTIONS_FILE = path.join(DATA_DIR, 'collections.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ACTIVITY_FILE = path.join(DATA_DIR, 'activity.json');
const ACTIVITY_LIMIT = 5000;

let users = {};
let collections = {}; // username -> [{id, kind, name, values, createdAt}]
let states = {};      // username -> state object
let activity = [];    // [{ts, user, action, detail}]

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return fallback; }
}

function writeJSON(file, value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function load() {
  users = readJSON(USERS_FILE, null);
  if (!users || typeof users !== 'object') {
    users = {
      admin: { password: 'admin', role: 'admin' },
      'альбион': { password: 'альбион', role: 'admin' }
    };
    writeJSON(USERS_FILE, users);
  }
  collections = readJSON(COLLECTIONS_FILE, {});
  states = readJSON(STATE_FILE, {});
  activity = readJSON(ACTIVITY_FILE, []);
  if (!Array.isArray(activity)) activity = [];
  console.log('[store] пользователей: ' + Object.keys(users).length + ', событий: ' + activity.length);
}

function normalizeUsername(username) {
  return String(username || '').trim();
}

function findUserKey(username) {
  const name = normalizeUsername(username);
  if (!name) return null;
  if (Object.prototype.hasOwnProperty.call(users, name)) return name;
  const lower = name.toLowerCase();
  const keys = Object.keys(users);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === lower) return keys[i];
  }
  return null;
}

function getUsers() {
  return Object.keys(users).map(function (u) {
    return { username: u, role: users[u].role || 'user' };
  });
}

function getUser(username) {
  const key = findUserKey(username);
  const u = key ? users[key] : null;
  if (!u) return null;
  return Object.assign({}, u, {
    username: key,
    collectionMode: u.collectionMode === 'month' ? 'month' : 'global',
    showAllCollections: u.showAllCollections === true
  });
}

function setShowAllCollections(username, value) {
  const key = findUserKey(username);
  const u = key ? users[key] : null;
  if (!u) return { ok: false, error: 'Пользователь не найден' };
  u.showAllCollections = value === true || value === '1' || value === 'true';
  writeJSON(USERS_FILE, users);
  return { ok: true, showAllCollections: u.showAllCollections };
}

function setCollectionMode(username, mode) {
  const key = findUserKey(username);
  const u = key ? users[key] : null;
  if (!u) return { ok: false, error: 'Пользователь не найден' };
  u.collectionMode = mode === 'month' ? 'month' : 'global';
  writeJSON(USERS_FILE, users);
  return { ok: true, collectionMode: u.collectionMode };
}

function addUser(username, password, role) {
  const name = normalizeUsername(username);
  if (!name) return { ok: false, error: 'Укажите логин' };
  if (name.length > 64) return { ok: false, error: 'Логин слишком длинный (макс. 64 символа)' };
  if (!password) return { ok: false, error: 'Укажите пароль' };
  if (String(password).length > 128) return { ok: false, error: 'Пароль слишком длинный (макс. 128 символов)' };
  if (findUserKey(name)) return { ok: false, error: 'Такой пользователь уже существует' };
  users[name] = {
    password: String(password),
    role: role === 'admin' ? 'admin' : 'user',
    collectionMode: 'global'
  };
  writeJSON(USERS_FILE, users);
  return { ok: true, user: { username: name, role: users[name].role } };
}

function deleteUser(username) {
  const name = findUserKey(username);
  if (!name || !users[name]) return { ok: false, error: 'Пользователь не найден' };
  // Нельзя удалить последнего администратора
  const admins = Object.keys(users).filter(function (u) { return users[u].role === 'admin'; });
  if (users[name].role === 'admin' && admins.length <= 1) {
    return { ok: false, error: 'Нельзя удалить последнего администратора' };
  }
  delete users[name];
  writeJSON(USERS_FILE, users);
  delete collections[name];
  writeJSON(COLLECTIONS_FILE, collections);
  delete states[name];
  writeJSON(STATE_FILE, states);
  return { ok: true };
}

function canonicalUsername(username) {
  return findUserKey(username) || normalizeUsername(username);
}

function listCollections(username, monthId) {
  const key = canonicalUsername(username);
  const arr = collections[key] || [];
  const all = Array.isArray(arr) ? arr : [];
  if (monthId) {
    return all.filter(function (c) { return !c.monthId || c.monthId === monthId; });
  }
  return all;
}

function addCollection(username, kind, name, values, monthId, monthName) {
  const key = canonicalUsername(username);
  const arr = listCollections(key);
  const cleanName = String(name || '').trim().slice(0, 80);
  if (!cleanName) return { ok: false, error: 'Укажите название подборки' };
  // Имя подборки уникально в пределах пользователя (без учёта регистра)
  const duplicate = arr.some(function (c) {
    return String(c.name).toLowerCase() === cleanName.toLowerCase();
  });
  if (duplicate) return { ok: false, error: 'Подборка с таким именем уже существует' };
  if (!Array.isArray(values) || !values.length) {
    return { ok: false, error: 'Выберите хотя бы один элемент в фильтре' };
  }
  const item = {
    id: 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
    kind: kind === 'sheet' ? 'sheet' : 'name',
    name: cleanName,
    values: values.slice(0, 500),
    monthId: monthId || '',
    monthName: monthName || '',
    createdAt: new Date().toISOString()
  };
  arr.unshift(item);
  collections[key] = arr;
  writeJSON(COLLECTIONS_FILE, collections);
  return { ok: true, collection: item };
}

function deleteCollection(username, id) {
  const key = canonicalUsername(username);
  const arr = listCollections(key);
  const exists = arr.some(function (c) { return c.id === id; });
  if (!exists) return { ok: false, error: 'Подборка не найдена' };
  collections[key] = arr.filter(function (c) { return c.id !== id; });
  writeJSON(COLLECTIONS_FILE, collections);
  return { ok: true };
}

function saveState(username, state) {
  const key = canonicalUsername(username);
  states[key] = state || {};
  writeJSON(STATE_FILE, states);
  return { ok: true };
}

function loadState(username) {
  const key = canonicalUsername(username);
  return states[key] || null;
}

/** Текущее время по Москве в формате ДД.ММ.ГГГГ ЧЧ:ММ:СС */
function moscowStamp() {
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(new Date());
  const p = {};
  parts.forEach(function (x) { p[x.type] = x.value; });
  return p.day + '.' + p.month + '.' + p.year + ' ' + p.hour + ':' + p.minute + ':' + p.second;
}

/** Записать событие действия пользователя */
function logActivity(username, action, detail) {
  activity.push({
    ts: moscowStamp(),
    user: String(username || ''),
    action: String(action || '').slice(0, 60),
    detail: String(detail || '').slice(0, 200)
  });
  if (activity.length > ACTIVITY_LIMIT) activity = activity.slice(-ACTIVITY_LIMIT);
  writeJSON(ACTIVITY_FILE, activity);
}

/** Сводка и последние события (для админки) */
function getActivityStats(limit) {
  const summary = {};
  const perUser = {};
  activity.forEach(function (e) {
    summary[e.action] = (summary[e.action] || 0) + 1;
    if (!perUser[e.user]) perUser[e.user] = {};
    perUser[e.user][e.action] = (perUser[e.user][e.action] || 0) + 1;
  });
  const n = Math.max(1, Math.min(200, parseInt(limit, 10) || 30));
  return {
    total: activity.length,
    summary: summary,
    perUser: perUser,
    recent: activity.slice(-n).reverse()
  };
}

module.exports = {
  load, getUsers, getUser, setCollectionMode, setShowAllCollections, addUser, deleteUser,
  listCollections, addCollection, deleteCollection,
  saveState, loadState, logActivity, getActivityStats
};
