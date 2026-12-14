'use strict';

/*
 * Дневник EDURB — сохранить сессию.
 *
 * Как это работает:
 *  - Сайт dnevnik.edurb.ru хранит access-токен в cookie `aupd_token` (JWT)
 *    и продлевает его запросом POST /v3/token/refresh, но делает это только
 *    пока открыта видимая вкладка дневника.
 *  - Расширение раз в минуту проверяет срок действия JWT и заранее продлевает
 *    сессию: в уже открытой вкладке дневника или в короткоживущей служебной
 *    вкладке того же сайта (чтобы запрос был строго same-origin, как у сайта).
 *  - Снимок auth-cookie хранится локально в chrome.storage.local. Он нужен,
 *    если Chrome закрыли/перезапустили, а cookie были сессионными, или если
 *    сайт успел очистить cookie после редиректа на страницу входа.
 *  - Пароль и коды Госуслуг расширение не видит и не хранит.
 */

const ORIGIN = 'https://dnevnik.edurb.ru';
const HOST = 'dnevnik.edurb.ru';
const HELPER_PATH = '/__edurb_session_refresh__';
const DEFAULT_DIARY_URL = ORIGIN + '/diary/schedules/day/';
const TOKEN_COOKIE = 'aupd_token';

const REFRESH_MARGIN_MS = 3 * 60 * 1000;       // продлеваем за 3 минуты до истечения JWT
const PERIODIC_ALARM = 'edurb-periodic';
const REFRESH_ALARM = 'edurb-refresh-at';
const AUTH_PAUSE_MS = 60 * 60 * 1000;          // после 401 не долбим сервер час
const NETWORK_RETRY_MS = 2 * 60 * 1000;        // после сетевой ошибки пробуем через 2 минуты
const SNAPSHOT_DEBOUNCE_MS = 700;
const HELPER_TIMEOUT_MS = 15000;
const TAB_REFRESH_TIMEOUT_MS = 5000;
const RECOVERY_WINDOW_MS = 2 * 60 * 1000;
const HELPER_URL = ORIGIN + HELPER_PATH;

const DEFAULT_SETTINGS = {
  enabled: true,
  diaryUrl: DEFAULT_DIARY_URL
};

let refreshInFlight = null;
let snapshotTimer = null;
let pendingHelper = null;
const recoveringTabs = new Set();

/* ----------------------------- утилиты ----------------------------- */

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isEdurbDomain(domain) {
  return typeof domain === 'string' && (domain === 'edurb.ru' || domain.endsWith('.edurb.ru'));
}

function parseUrl(value) {
  try {
    return new URL(value);
  } catch (e) {
    return null;
  }
}

function isLogoutPath(pathname) {
  return pathname.startsWith('/v3/auth/logout') || pathname.startsWith('/auth/logout');
}

function decodeValue(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return value;
  }
}

function decodeJwtExp(token) {
  try {
    const raw = decodeValue(String(token || ''));
    const part = raw.split('.')[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch (e) {
    return null;
  }
}

function fingerprint(value) {
  const str = String(value || '');
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function withTimeout(promise, ms, fallbackValue) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallbackValue);
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function parseResultBody(result) {
  if (!result) return result;
  if (typeof result.body === 'string' && result.bodyJson === undefined) {
    try {
      result.bodyJson = result.body ? JSON.parse(result.body) : null;
    } catch (e) {
      result.bodyJson = null;
    }
  }
  return result;
}

/* ----------------------------- storage ----------------------------- */

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return Object.assign({}, DEFAULT_SETTINGS, stored.settings || {});
}

async function ensureDefaults() {
  const stored = await chrome.storage.local.get('settings');
  if (!stored.settings) {
    await chrome.storage.local.set({ settings: Object.assign({}, DEFAULT_SETTINGS) });
    return;
  }
  const merged = Object.assign({}, DEFAULT_SETTINGS, stored.settings);
  if (merged.enabled !== stored.settings.enabled || merged.diaryUrl !== stored.settings.diaryUrl) {
    await chrome.storage.local.set({ settings: merged });
  }
}

async function getStatus() {
  const stored = await chrome.storage.local.get('status');
  return Object.assign({ state: 'idle', tokenExp: null, lastError: null, lastRefreshAt: null, pauseUntil: null }, stored.status || {});
}

async function setStatus(patch) {
  const current = await getStatus();
  const next = Object.assign({}, current, patch, { updatedAt: Date.now() });
  await chrome.storage.local.set({ status: next });
  await updateBadge(next);
  return next;
}

async function getMeta() {
  const stored = await chrome.storage.local.get('meta');
  return Object.assign({ pauseUntil: 0, retryNotBefore: 0, tokenHash: '' }, stored.meta || {});
}

async function setMeta(meta) {
  await chrome.storage.local.set({ meta });
}

async function updateBadge(status) {
  try {
    if (status.state === 'needs_login' && status.lastError) {
      await chrome.action.setBadgeBackgroundColor({ color: '#DC2626' });
      await chrome.action.setBadgeText({ text: '!' });
    } else if (status.state === 'error') {
      await chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
      await chrome.action.setBadgeText({ text: '!' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (e) {
    // ignore badge errors
  }
}

function cookieKey(cookie) {
  const partition = cookie.partitionKey && cookie.partitionKey.topLevelSite ? cookie.partitionKey.topLevelSite : '';
  return [cookie.name, cookie.domain, cookie.path, partition].join('|');
}

function serializeCookie(cookie) {
  const out = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: !!cookie.hostOnly,
    path: cookie.path,
    secure: !!cookie.secure,
    httpOnly: !!cookie.httpOnly,
    sameSite: cookie.sameSite,
    session: !!cookie.session,
    storeId: cookie.storeId
  };
  if (!cookie.session && typeof cookie.expirationDate === 'number') {
    out.expirationDate = cookie.expirationDate;
  }
  if (cookie.partitionKey && cookie.partitionKey.topLevelSite) {
    out.partitionKey = { topLevelSite: cookie.partitionKey.topLevelSite };
  }
  return out;
}

function cookieUrl(cookie) {
  const host = String(cookie.domain || HOST).replace(/^\./, '') || HOST;
  const scheme = cookie.secure === false ? 'http' : 'https';
  const path = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  return scheme + '://' + host + path;
}

/* ----------------------------- cookies ----------------------------- */

async function getAllEdurbCookies() {
  const lists = await Promise.all([
    chrome.cookies.getAll({ domain: 'edurb.ru' }).catch(() => []),
    chrome.cookies.getAll({ url: ORIGIN + '/' }).catch(() => [])
  ]);
  const map = new Map();
  for (const list of lists) {
    for (const cookie of list) {
      if (!cookie || !isEdurbDomain(cookie.domain)) continue;
      map.set(cookieKey(cookie), cookie);
    }
  }
  return Array.from(map.values());
}

async function getTokenCookie() {
  const list = await chrome.cookies.getAll({ domain: 'edurb.ru', name: TOKEN_COOKIE }).catch(() => []);
  return list.find((cookie) => isEdurbDomain(cookie.domain)) || null;
}

async function saveSnapshot() {
  const cookies = await getAllEdurbCookies();
  if (!cookies.some((cookie) => cookie.name === TOKEN_COOKIE)) return false;
  const snapshot = {
    cookies: cookies.map(serializeCookie),
    savedAt: Date.now()
  };
  await chrome.storage.local.set({ snapshot });
  return true;
}

function scheduleSnapshot() {
  if (snapshotTimer) clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(async () => {
    snapshotTimer = null;
    try {
      const settings = await getSettings();
      if (settings.enabled) await saveSnapshot();
    } catch (e) {
      // ignore
    }
  }, SNAPSHOT_DEBOUNCE_MS);
}

async function restoreSnapshot() {
  const stored = await chrome.storage.local.get('snapshot');
  const snapshot = stored.snapshot;
  if (!snapshot || !Array.isArray(snapshot.cookies) || !snapshot.cookies.length) return 0;

  const existing = await getAllEdurbCookies();
  const existingKeys = new Set(existing.map(cookieKey));
  const nowSec = Date.now() / 1000;
  let restored = 0;

  for (const cookie of snapshot.cookies) {
    if (!cookie || !cookie.name || !isEdurbDomain(cookie.domain)) continue;
    if (!cookie.session && typeof cookie.expirationDate === 'number' && cookie.expirationDate <= nowSec) continue;
    if (existingKeys.has(cookieKey(cookie))) continue;

    try {
      const details = {
        url: cookieUrl(cookie),
        name: cookie.name,
        value: cookie.value,
        path: cookie.path || '/',
        secure: !!cookie.secure,
        httpOnly: !!cookie.httpOnly
      };
      if (!cookie.hostOnly) details.domain = cookie.domain;
      if (!cookie.session && typeof cookie.expirationDate === 'number') details.expirationDate = cookie.expirationDate;
      if (cookie.sameSite && cookie.sameSite !== 'unspecified') details.sameSite = cookie.sameSite;
      if (cookie.storeId) details.storeId = cookie.storeId;
      if (cookie.partitionKey && cookie.partitionKey.topLevelSite) {
        details.partitionKey = { topLevelSite: cookie.partitionKey.topLevelSite };
      }
      const result = await chrome.cookies.set(details);
      if (result) restored++;
    } catch (e) {
      console.warn('[EDURB] cannot restore cookie', cookie.name, e);
    }
  }
  return restored;
}

async function clearEdurbCookies() {
  const cookies = await getAllEdurbCookies();
  for (const cookie of cookies) {
    try {
      const details = {
        url: cookieUrl(cookie),
        name: cookie.name
      };
      if (cookie.storeId) details.storeId = cookie.storeId;
      if (cookie.partitionKey && cookie.partitionKey.topLevelSite) {
        details.partitionKey = { topLevelSite: cookie.partitionKey.topLevelSite };
      }
      await chrome.cookies.remove(details);
    } catch (e) {
      // ignore
    }
  }
}

/* ----------------------------- alarms ----------------------------- */

async function setupAlarms() {
  try {
    await chrome.alarms.create(PERIODIC_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
  } catch (e) {
    console.warn('[EDURB] cannot create periodic alarm', e);
  }
}

async function scheduleNextRefresh(expSeconds) {
  try {
    await chrome.alarms.clear(REFRESH_ALARM);
  } catch (e) {
    // ignore
  }
  if (!expSeconds) return;
  let when = expSeconds * 1000 - REFRESH_MARGIN_MS;
  const minWhen = Date.now() + 30 * 1000;
  if (when < minWhen) when = minWhen;
  try {
    await chrome.alarms.create(REFRESH_ALARM, { when });
  } catch (e) {
    // ignore
  }
}

/* ----------------------------- refresh ----------------------------- */

async function refreshInExistingTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ORIGIN + '/diary/*' });
  } catch (e) {
    return null;
  }

  for (const tab of tabs) {
    if (!tab || tab.id == null || tab.discarded) continue;
    try {
      const result = await withTimeout(
        chrome.tabs.sendMessage(tab.id, { type: 'REFRESH_HERE' }),
        TAB_REFRESH_TIMEOUT_MS,
        null
      );
      if (result && typeof result.status === 'number') {
        return parseResultBody(result);
      }
    } catch (e) {
      // content script is not ready in this tab — try next or helper tab
    }
  }
  return null;
}

function refreshViaHelperTab() {
  return new Promise(async (resolve) => {
    let tab;
    try {
      tab = await chrome.tabs.create({ url: HELPER_URL + '?ts=' + Date.now(), active: false });
    } catch (e) {
      resolve({
        ok: false,
        status: 0,
        networkError: true,
        error: 'Не удалось открыть служебную вкладку: ' + (e && e.message ? e.message : String(e))
      });
      return;
    }

    const finish = (result) => {
      if (!pendingHelper || pendingHelper.tabId !== tab.id) return;
      clearTimeout(pendingHelper.timer);
      pendingHelper = null;
      chrome.tabs.remove(tab.id).catch(() => {});
      resolve(parseResultBody(result || { ok: false, status: 0, error: 'Пустой ответ служебной вкладки' }));
    };

    pendingHelper = {
      tabId: tab.id,
      finish,
      timer: setTimeout(() => {
        finish({
          ok: false,
          status: 0,
          networkError: true,
          error: 'Сервер дневника не ответил за 15 секунд'
        });
      }, HELPER_TIMEOUT_MS)
    };
  });
}

async function performRefresh() {
  // 1. Если дневник уже открыт — продлеваем прямо в его вкладке (same-origin).
  const viaTab = await refreshInExistingTab();
  if (viaTab) return viaTab;
  // 2. Если вкладки нет — открываем короткоживущую служебную вкладку того же сайта.
  const viaHelper = await refreshViaHelperTab();
  return parseResultBody(viaHelper);
}

function refreshNow(options) {
  const opts = Object.assign({ manual: false, reason: 'auto' }, options || {});

  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    const now = Date.now();

    if (!opts.manual) {
      const settings = await getSettings();
      if (!settings.enabled) return { ok: false, skipped: true, disabled: true };
      const meta = await getMeta();
      if (meta.pauseUntil && now < meta.pauseUntil) {
        return { ok: false, skipped: true, paused: true, needsLogin: true };
      }
      if (meta.retryNotBefore && now < meta.retryNotBefore) {
        return { ok: false, skipped: true, retryLater: true };
      }
    }

    await setStatus({ state: 'refreshing', action: opts.reason });

    let result;
    try {
      result = await performRefresh();
    } catch (e) {
      result = { ok: false, status: 0, networkError: true, error: e && e.message ? e.message : String(e) };
    }

    if (result && result.ok) {
      // Cookie должен был выставить сам сервер. На всякий случай проверяем и
      // умеем восстановить его из access_token в теле ответа.
      let token = await getTokenCookie();
      const bodyToken = result.bodyJson && typeof result.bodyJson.access_token === 'string'
        ? result.bodyJson.access_token
        : null;

      if (!token && bodyToken) {
        try {
          await chrome.cookies.set({
            url: ORIGIN + '/',
            name: TOKEN_COOKIE,
            value: bodyToken,
            path: '/',
            secure: true,
            sameSite: 'lax'
          });
        } catch (e) {
          // ignore
        }
        await delay(100);
        token = await getTokenCookie();
      }

      if (!token) {
        await setStatus({
          state: 'error',
          lastError: 'Сервер продлил сессию, но браузер не сохранил cookie. Откройте дневник вручную.',
          tokenExp: null,
          pauseUntil: null,
          action: null
        });
        return { ok: false, error: 'no_token_cookie' };
      }

      let exp = decodeJwtExp(token.value);
      if (!exp && bodyToken) exp = decodeJwtExp(bodyToken);

      await saveSnapshot();
      const meta = await getMeta();
      await setMeta(Object.assign({}, meta, {
        pauseUntil: 0,
        retryNotBefore: 0,
        tokenHash: fingerprint(token.value)
      }));
      await setStatus({
        state: 'active',
        lastRefreshAt: Date.now(),
        lastError: null,
        tokenExp: exp || null,
        pauseUntil: null,
        action: null
      });
      await scheduleNextRefresh(exp);
      return { ok: true, refreshed: true, tokenExp: exp || null };
    }

    const httpStatus = result && typeof result.status === 'number' ? result.status : 0;
    const authError = httpStatus === 401 || httpStatus === 403;
    const meta = await getMeta();

    if (authError) {
      const pauseUntil = Date.now() + AUTH_PAUSE_MS;
      await setMeta(Object.assign({}, meta, { pauseUntil, retryNotBefore: 0 }));
      await setStatus({
        state: 'needs_login',
        lastError: 'Сессия истекла. Войдите через Госуслуги ещё раз.',
        tokenExp: null,
        pauseUntil,
        action: null
      });
      return { ok: false, needsLogin: true, status: httpStatus };
    }

    const bodyMessage = result && result.bodyJson && (result.bodyJson.msg || result.bodyJson.message || result.bodyJson.error);
    const errorText = (result && result.error) ||
      (typeof bodyMessage === 'string' && bodyMessage) ||
      (httpStatus ? 'Ошибка сервера (' + httpStatus + ')' : 'Нет связи с дневником');

    await setMeta(Object.assign({}, meta, { retryNotBefore: Date.now() + NETWORK_RETRY_MS }));
    await setStatus({
      state: 'error',
      lastError: errorText,
      action: null
    });
    return { ok: false, error: errorText, status: httpStatus };
  })().finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

/* ----------------------------- основной цикл ----------------------------- */

async function tick(force, source) {
  const settings = await getSettings();
  if (!settings.enabled && !force) return { ok: false, skipped: true, disabled: true };

  const now = Date.now();
  const status = await getStatus();

  let token = await getTokenCookie();
  let exp = token ? decodeJwtExp(token.value) : null;

  const storedSnap = await chrome.storage.local.get('snapshot');
  const hadSnapshot = !!(storedSnap.snapshot &&
    Array.isArray(storedSnap.snapshot.cookies) &&
    storedSnap.snapshot.cookies.length);

  if (!token) {
    const restored = await restoreSnapshot();
    if (restored > 0) {
      await delay(50);
      token = await getTokenCookie();
      exp = token ? decodeJwtExp(token.value) : null;
    }
  }

  const tokenFresh = !!(token && exp && exp * 1000 - now > REFRESH_MARGIN_MS);
  const tokenAssumedFresh = !!(token && !exp && status.lastRefreshAt && now - status.lastRefreshAt < 5 * 60 * 1000);

  if (!force && token && (tokenFresh || tokenAssumedFresh)) {
    const meta = await getMeta();
    if (meta.pauseUntil || meta.retryNotBefore) {
      await setMeta(Object.assign({}, meta, { pauseUntil: 0, retryNotBefore: 0 }));
    }
    if (status.state !== 'active' || status.tokenExp !== (exp || status.tokenExp || null) || status.lastError || status.pauseUntil) {
      await setStatus({
        state: 'active',
        tokenExp: exp || status.tokenExp || null,
        lastError: null,
        pauseUntil: null,
        action: null
      });
    }
    // Если расширение только что установили, а пользователь уже был в дневнике —
    // сохраняем снимок cookie, чтобы он пережил перезапуск браузера.
    if (!hadSnapshot) await saveSnapshot();
    await scheduleNextRefresh(exp);
    return { ok: true, fresh: true, skipped: true };
  }

  if (!force) {
    const meta = await getMeta();
    if (meta.pauseUntil && now < meta.pauseUntil) {
      return { ok: false, skipped: true, paused: true, needsLogin: true };
    }
    if (meta.retryNotBefore && now < meta.retryNotBefore) {
      return { ok: false, skipped: true, retryLater: true };
    }
  }

  // Нет ни токена, ни снимка — сессии нет. Не дёргаем сервер продления из-за
  // случайных cookie домена (например, служебных или аналитических).
  const cookies = await getAllEdurbCookies();
  if (!token && !hadSnapshot) {
    try {
      await chrome.alarms.clear(REFRESH_ALARM);
    } catch (e) {
      // ignore
    }
    if (status.state !== 'needs_login' || status.lastError || status.tokenExp) {
      await setStatus({
        state: 'needs_login',
        tokenExp: null,
        lastError: null,
        pauseUntil: null,
        action: null
      });
    }
    return { ok: false, needsLogin: true, noSession: true };
  }

  if (!cookies.length) {
    try {
      await chrome.alarms.clear(REFRESH_ALARM);
    } catch (e) {
      // ignore
    }
    if (status.state !== 'needs_login' || status.lastError || status.tokenExp) {
      await setStatus({
        state: 'needs_login',
        tokenExp: null,
        lastError: null,
        pauseUntil: null,
        action: null
      });
    }
    return { ok: false, needsLogin: true, noCookies: true };
  }

  return refreshNow({ manual: !!force, reason: source || 'auto' });
}

/* ----------------------------- вкладки и навигация ----------------------------- */

const TAB_DIARY_KEY = 'tabDiary';

async function getTabDiaryMap() {
  try {
    const stored = await chrome.storage.session.get(TAB_DIARY_KEY);
    return Object.assign({}, stored[TAB_DIARY_KEY] || {});
  } catch (e) {
    return {};
  }
}

async function setTabDiary(tabId, value) {
  try {
    const map = await getTabDiaryMap();
    if (value) map[String(tabId)] = value;
    else delete map[String(tabId)];
    await chrome.storage.session.set({ [TAB_DIARY_KEY]: map });
  } catch (e) {
    // ignore
  }
}

async function getTabDiary(tabId) {
  const map = await getTabDiaryMap();
  return map[String(tabId)] || null;
}

async function clearSavedSession(reason, options) {
  const opts = Object.assign({ clearCookies: false }, options || {});
  if (snapshotTimer) {
    clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }
  await chrome.storage.local.remove(['snapshot', 'meta']);
  try {
    await chrome.alarms.clear(REFRESH_ALARM);
  } catch (e) {
    // ignore
  }
  if (opts.clearCookies) await clearEdurbCookies();
  await setStatus({
    state: 'logged_out',
    tokenExp: null,
    lastRefreshAt: null,
    lastError: null,
    pauseUntil: null,
    action: null
  });
}

async function handleBeforeNavigate(details) {
  if (details.frameId !== 0 || details.tabId < 0) return;
  const url = parseUrl(details.url);
  if (!url || !isEdurbDomain(url.hostname)) return;

  if (isLogoutPath(url.pathname)) {
    await setTabDiary(details.tabId, null);
    await clearSavedSession('logout');
    return;
  }

  if (url.hostname === HOST && url.pathname.startsWith('/diary/')) {
    await setTabDiary(details.tabId, { url: details.url, ts: Date.now() });
    const settings = await getSettings();
    if (settings.enabled) {
      tick(false, 'navigation').catch(() => {});
    }
  }
}

async function handleCommitted(details) {
  if (details.frameId !== 0 || details.tabId < 0) return;
  const url = parseUrl(details.url);
  if (!url || !isEdurbDomain(url.hostname)) return;

  if (isLogoutPath(url.pathname)) {
    await setTabDiary(details.tabId, null);
    await clearSavedSession('logout');
    return;
  }

  // Запоминаем страницу дневника и при обычной загрузке (в том числе после
  // серверного редиректа, когда onBeforeNavigate не сработал на конечный URL).
  if (url.hostname === HOST && url.pathname.startsWith('/diary/')) {
    await setTabDiary(details.tabId, { url: details.url, ts: Date.now() });
    const settings = await getSettings();
    if (settings.enabled) tick(false, 'committed').catch(() => {});
    return;
  }

  // Если дневник только что отправил вкладку на страницу входа /esia/,
  // пробуем восстановить снимок cookie и продлить сессию, а затем вернуть
  // пользователя на ту же страницу дневника.
  const isLoginPage = url.hostname === HOST && (url.pathname === '/esia' || url.pathname.startsWith('/esia/'));
  if (!isLoginPage) return;
  if (recoveringTabs.has(details.tabId)) return;

  const recent = await getTabDiary(details.tabId);
  if (!recent || !recent.url || Date.now() - recent.ts > RECOVERY_WINDOW_MS) return;

  const settings = await getSettings();
  if (!settings.enabled) return;

  const stored = await chrome.storage.local.get('snapshot');
  if (!stored.snapshot) return;

  recoveringTabs.add(details.tabId);
  try {
    await restoreSnapshot();
    const result = await refreshNow({ manual: false, reason: 'recovery' });
    if (result && result.ok) {
      const tab = await chrome.tabs.get(details.tabId).catch(() => null);
      if (tab) {
        await chrome.tabs.update(details.tabId, { url: recent.url });
      }
    }
  } catch (e) {
    // ignore and let the login page stay
  } finally {
    setTimeout(() => recoveringTabs.delete(details.tabId), 5000);
  }
}

/* ----------------------------- операции popup ----------------------------- */

async function getPopupState() {
  const [settings, status, stored] = await Promise.all([
    getSettings(),
    getStatus(),
    chrome.storage.local.get(['snapshot', 'settings'])
  ]);
  return {
    settings,
    status,
    hasSnapshot: !!(stored.snapshot && Array.isArray(stored.snapshot.cookies) && stored.snapshot.cookies.length)
  };
}

async function setEnabled(enabled) {
  const settings = await getSettings();
  settings.enabled = !!enabled;
  await chrome.storage.local.set({ settings });

  if (!settings.enabled) {
    await chrome.alarms.clear(PERIODIC_ALARM).catch(() => {});
    await chrome.alarms.clear(REFRESH_ALARM).catch(() => {});
    await setStatus({ state: 'disabled', action: null });
  } else {
    await setupAlarms();
    await tick(false, 'enabled').catch(() => {});
  }
  return getPopupState();
}

async function openDiary(nextUrl) {
  const settings = await getSettings();
  let target = nextUrl || settings.diaryUrl || DEFAULT_DIARY_URL;
  const parsed = parseUrl(target);
  if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== HOST || !parsed.pathname.startsWith('/diary/')) {
    target = DEFAULT_DIARY_URL;
  }

  if (settings.enabled) {
    try {
      const cookies = await getAllEdurbCookies();
      if (cookies.length) await tick(false, 'open');
    } catch (e) {
      // всё равно открываем дневник
    }
  }

  // Если открыта страница входа и сессия уже активна — открываем сразу дневник.
  try {
    await chrome.tabs.create({ url: target, active: true });
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
  return { ok: true };
}

/* ----------------------------- события ----------------------------- */

chrome.runtime.onInstalled.addListener(() => {
  (async () => {
    await ensureDefaults();
    const settings = await getSettings();
    if (settings.enabled) {
      await setupAlarms();
      await tick(false, 'installed');
    } else {
      await setStatus({ state: 'disabled' });
    }
  })().catch((e) => console.warn('[EDURB] onInstalled', e));
});

chrome.runtime.onStartup.addListener(() => {
  (async () => {
    await ensureDefaults();
    const settings = await getSettings();
    if (settings.enabled) {
      await setupAlarms();
      await tick(false, 'startup');
    } else {
      await setStatus({ state: 'disabled' });
    }
  })().catch((e) => console.warn('[EDURB] onStartup', e));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== PERIODIC_ALARM && alarm.name !== REFRESH_ALARM) return;
  tick(false, 'alarm').catch(() => {});
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  const cookie = changeInfo.cookie;
  if (!cookie || !isEdurbDomain(cookie.domain)) return;

  if (cookie.name === TOKEN_COOKIE && !changeInfo.removed) {
    handleTokenCookie(cookie).catch(() => {});
    return;
  }

  if (changeInfo.removed) {
    // Снимок не удаляем: сайт может очистить cookie при 401 и редиректе на
    // /esia/, а расширение должно успеть восстановить сессию. Явный выход
    // определяется по переходу на /v3/auth/logout или кнопкой «Забыть».
    return;
  }

  scheduleSnapshot();
});

async function handleTokenCookie(cookie) {
  const settings = await getSettings();
  if (!settings.enabled) return;

  if (snapshotTimer) {
    clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }
  await saveSnapshot();

  const exp = decodeJwtExp(cookie.value);
  const hash = fingerprint(cookie.value);
  const meta = await getMeta();
  const status = await getStatus();

  if (meta.tokenHash !== hash) {
    await setMeta(Object.assign({}, meta, { tokenHash: hash, pauseUntil: 0, retryNotBefore: 0 }));
    await setStatus({
      state: 'active',
      tokenExp: exp || null,
      lastError: null,
      pauseUntil: null,
      action: null
    });
    await scheduleNextRefresh(exp);
  } else if (exp && (status.state !== 'active' || status.tokenExp !== exp)) {
    await setStatus({
      state: 'active',
      tokenExp: exp,
      lastError: null,
      pauseUntil: null,
      action: null
    });
    await scheduleNextRefresh(exp);
  } else if (!status.lastRefreshAt) {
    await setStatus({ lastRefreshAt: Date.now() });
  }
}

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  handleBeforeNavigate(details).catch(() => {});
});

chrome.webNavigation.onCommitted.addListener((details) => {
  handleCommitted(details).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (pendingHelper && pendingHelper.tabId === tabId) {
    pendingHelper.finish({
      ok: false,
      status: 0,
      networkError: true,
      error: 'Служебная вкладка была закрыта'
    });
  }
  setTabDiary(tabId, null).catch(() => {});
  recoveringTabs.delete(tabId);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return undefined;

  if (message.type === 'HELPER_REFRESH_RESULT') {
    if (sender.tab && pendingHelper && sender.tab.id === pendingHelper.tabId) {
      pendingHelper.finish(message.result);
    }
    sendResponse({ ok: true });
    return undefined;
  }

  if (message.type === 'POPUP_OPENED') {
    (async () => {
      const settings = await getSettings();
      if (settings.enabled) await tick(false, 'popup').catch(() => {});
      sendResponse(await getPopupState());
    })();
    return true;
  }

  if (message.type === 'REFRESH_NOW') {
    (async () => {
      const result = await refreshNow({ manual: true, reason: 'manual' });
      sendResponse({ result, state: await getPopupState() });
    })();
    return true;
  }

  if (message.type === 'OPEN_DIARY') {
    openDiary(message.url)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'SET_ENABLED') {
    setEnabled(!!message.enabled)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'FORGET_SESSION') {
    (async () => {
      await clearSavedSession('user', { clearCookies: true });
      sendResponse(await getPopupState());
    })();
    return true;
  }

  return undefined;
});
