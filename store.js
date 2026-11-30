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

let users = {};
let collections = {}; // username -> [{id, kind, name, values, createdAt}]
let states = {};      // username -> state object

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
  console.log('[store] пользователей: ' + Object.keys(users).length);
}

function getUsers() {
  return Object.keys(users).map(function (u) {
    return { username: u, role: users[u].role || 'user' };
  });
}

function getUser(username) {
  return users[String(username || '')] || null;
}

function addUser(username, password, role) {
  const name = String(username || '').trim();
  if (!name) return { ok: false, error: 'Укажите логин' };
  if (!password) return { ok: false, error: 'Укажите пароль' };
  if (users[name]) return { ok: false, error: 'Такой пользователь уже существует' };
  users[name] = { password: String(password), role: role === 'admin' ? 'admin' : 'user' };
  writeJSON(USERS_FILE, users);
  return { ok: true, user: { username: name, role: users[name].role } };
}

function deleteUser(username) {
  const name = String(username || '').trim();
  if (!users[name]) return { ok: false, error: 'Пользователь не найден' };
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

function listCollections(username) {
  const arr = collections[String(username)] || [];
  return Array.isArray(arr) ? arr : [];
}

function addCollection(username, kind, name, values) {
  const arr = listCollections(username);
  const item = {
    id: 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
    kind: kind === 'sheet' ? 'sheet' : 'name',
    name: String(name || '').trim().slice(0, 80),
    values: Array.isArray(values) ? values.slice(0, 500) : [],
    createdAt: new Date().toISOString()
  };
  if (!item.name) return { ok: false, error: 'Укажите название подборки' };
  if (!item.values.length) return { ok: false, error: 'Выберите хотя бы один элемент в фильтре' };
  arr.unshift(item);
  collections[String(username)] = arr;
  writeJSON(COLLECTIONS_FILE, collections);
  return { ok: true, collection: item };
}

function deleteCollection(username, id) {
  const arr = listCollections(username).filter(function (c) { return c.id !== id; });
  collections[String(username)] = arr;
  writeJSON(COLLECTIONS_FILE, collections);
  return { ok: true };
}

function saveState(username, state) {
  states[String(username)] = state || {};
  writeJSON(STATE_FILE, states);
  return { ok: true };
}

function loadState(username) {
  return states[String(username)] || null;
}

module.exports = {
  load, getUsers, getUser, addUser, deleteUser,
  listCollections, addCollection, deleteCollection,
  saveState, loadState
};
