# 🔍 Поиск по фотоотчётам — Клиент-серверное PWA приложение

Клиент-серверное веб-приложение для поиска по фотоотчётам, хранящимся в Google Таблицах на Диске.

## Архитектура

```
┌─────────────────────┐     ┌──────────────────────────┐     ┌─────────────────┐
│   Браузер (клиент)   │────▶│  Node.js / Express       │────▶│  Google Apps    │
│  HTML + CSS + JS     │◀────│  Локальная БД + auth     │◀────│  Script (API)   │
│  PWA (устанавливается)│     │  localhost:8443          │     │  (только синхр.)│
└─────────────────────┘     └──────────────────────────┘     └─────────────────┘
```

Все месяцы один раз выгружаются из Apps Script в `data/*.json` и читаются
в память при старте сервера. Запросы `listMonths` / `getData` отвечают
мгновенно, без обращения к Диску. Текущий месяц лежит отдельно в
`data/current.json` и обновляется автоматически раз в 10 минут.

## Структура проекта

```
photo-search-app/
├── server.js              # Express бэкенд (auth + API proxy)
├── package.json           # Зависимости
├── appsscript.json        # Манифест Google Apps Script
├── manifest.json          # PWA манифест
├── sw.js                  # Service worker (офлайн-кэш)
├── photo-search-pwa.gs    # Google Apps Script (бэкенд API)
└── public/
    ├── index.html         # HTML-страница с авторизацией
    ├── app.js             # Клиентская логика
    └── style.css          # Стили
```

## Быстрый старт

### 1. Подготовка Google Apps Script

1. Откройте [script.google.com](https://script.google.com)
2. Создайте **новый не привязанный проект** (не макрос таблицы!)
3. Вставьте содержимое `photo-search-pwa.gs`
4. Создайте `appsscript.json` с содержимым из корня проекта
5. **Развёртывание** → **Новое развёртывание** → **Веб-приложение**
   - Выполнение от имени: **Я (владелец)**
   - Кто имеет доступ: **Все**
6. Скопируйте URL развёртывания (вида `https://script.google.com/macros/s/AKfycb.../exec`)

### 2. Настройка бэкенда

```bash
cd photo-search-app

# Укажите URL вашего развёртывания в server.js:
# const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycb.../exec';

# Установите зависимости
npm install

# Запустите сервер
npm start
```

Сервер запустится на `http://localhost:8443`.

### 3. Авторизация

При открытии `http://localhost:8443` появится экран входа:

| Логин | Пароль |
|-------|--------|
| `admin` | `admin` |
| `альбион` | `альбион` |

### 4. Использование

1. Войдите с логином/паролем
2. Список месяцев загрузится автоматически (первый — новейший)
3. Выберите месяц или «ВСЕ МЕСЯЦЫ»
4. Ищите по названию (колонка A) или по листу
5. Экспортируйте результаты на лист Google Таблицы

## PWA-функциональность

- **Установка**: при первом открытии браузер предложит «Установить приложение»
- **Офлайн**: service worker кэширует HTML-страницу
- **Автономность**: после установки работает как нативное приложение
- **Иконки**: встроенные SVG-иконки (192×192 и 512×512)

## API-эндпоинты бэкенда

| Метод | Путь | Описание |
|-------|------|----------|
| GET | `/` | Главная страница |
| POST | `/api/login` | Авторизация |
| POST | `/api/logout` | Выход |
| GET | `/api/me` | Текущий пользователь |
| GET | `/api/listMonths` | Список месяцев |
| GET | `/api/getData?scope=ID` | Данные месяца |
| POST | `/api/exportResults` | Экспорт результатов в Google-таблицу (старый способ) |
| POST | `/api/exportXlsx` | Экспорт результатов в XLSX-файл (месяц и год в заголовке и имени файла) |
| GET | `/api/diagnose` | Диагностика доступа к Диску |
| POST | `/api/refreshCache` | Обновить кэш Apps Script + текущий месяц в БД |
| POST | `/api/sync` | Полная перевыгрузка всех месяцев в локальную БД |
| GET | `/api/dbStatus` | Статус локальной БД (количество месяцев, время обновлений) |
| GET | `/api/current` | Данные текущего месяца из отдельной базы |

## Настройка

### Учётные данные

В `server.js`:
```javascript
const USERS = {
  admin: { password: 'admin', role: 'admin' },
  альбион: { password: 'альбион', role: 'admin' },
};
```

### Google Apps Script URL

В `server.js`:
```javascript
const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec';
```

### Папка на Диске

В `photo-search-pwa.gs`:
```javascript
const FOLDER_ID = ''; // пусто — искать по всему Диску
```

## Развёртывание на продакшен

Для доступа извне (не только localhost):

1. **PM2** (процесс-менеджер):
   ```bash
   npm install -g pm2
   pm2 start server.js --name photo-search
   ```

2. **Nginx** как reverse proxy:
   ```nginx
   server {
       listen 80;
       server_name your-domain.com;
       location / {
           proxy_pass http://127.0.0.1:3000;
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
       }
   }
   ```

3. **HTTPS**: используйте Let's Encrypt для SSL-сертификата.

## Отличия от макросной версии

| Макрос (старый) | Клиент-сервер PWA (новый) |
|---|---|
| Привязан к Google Таблице | Самостоятельное веб-приложение |
| Работает только из меню таблицы | Работает по URL, без привязки к документу |
| Нет авторизации | Логин/пароль (admin/альбион) |
| Нет офлайн-поддержки | Service worker + PWA manifest |
| Нет установки на домашний экран | PWA install prompt |
| Требует открытия таблицы | Открывается по ссылке |
| Бэкенд в Apps Script | Node.js бэкенд + Apps Script API |
