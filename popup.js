'use strict';

const $ = (id) => document.getElementById(id);

let state = null;
let busy = false;
let toastTimer = null;

const els = {
  statusCard: $('statusCard'),
  dot: $('dot'),
  statusTitle: $('statusTitle'),
  statusDesc: $('statusDesc'),
  tokenInfo: $('tokenInfo'),
  lastRefresh: $('lastRefresh'),
  openBtn: $('openBtn'),
  refreshBtn: $('refreshBtn'),
  forgetBtn: $('forgetBtn'),
  enabledToggle: $('enabledToggle'),
  toast: $('toast')
};

function send(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message || String(error)));
        else resolve(response);
      });
    } catch (error) {
      reject(error);
    }
  });
}

function formatRemaining(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
}

function formatTime(timestamp) {
  try {
    return new Date(timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return '';
  }
}

function describeStatus(status) {
  switch (status.state) {
    case 'active':
      return {
        dot: 'ok',
        title: 'Сессия активна',
        desc: 'Дневник откроется сразу, без Госуслуг.'
      };
    case 'refreshing':
      return {
        dot: 'busy',
        title: 'Продлеваю сессию…',
        desc: 'Это займёт пару секунд.'
      };
    case 'needs_login':
      if (status.lastError) {
        return {
          dot: 'bad',
          title: 'Нужно войти заново',
          desc: status.lastError
        };
      }
      return {
        dot: 'off',
        title: 'Вход ещё не выполнен',
        desc: 'Откройте дневник и войдите через Госуслуги один раз — дальше расширение сохранит сессию.'
      };
    case 'error':
      return {
        dot: 'warn',
        title: 'Не удалось продлить сессию',
        desc: status.lastError || 'Проверьте интернет — попробую ещё раз автоматически.'
      };
    case 'logged_out':
      return {
        dot: 'off',
        title: 'Вы вышли из дневника',
        desc: 'При следующем входе через Госуслуги сессия снова сохранится.'
      };
    case 'disabled':
      return {
        dot: 'off',
        title: 'Автопродление выключено',
        desc: 'Включите переключатель, чтобы сессия сохранялась.'
      };
    default:
      return {
        dot: 'busy',
        title: 'Проверяю сессию…',
        desc: 'Подождите пару секунд.'
      };
  }
}

function renderToken() {
  if (!state) return;
  const status = state.status || {};
  const tokenInfo = els.tokenInfo;
  tokenInfo.classList.remove('expired', 'bad');

  if (!state.settings || !state.settings.enabled) {
    tokenInfo.textContent = 'автопродление выключено';
    return;
  }

  if (status.state === 'needs_login' || status.state === 'logged_out') {
    tokenInfo.textContent = 'нужен вход';
    tokenInfo.classList.add(status.state === 'needs_login' && status.lastError ? 'bad' : 'expired');
    return;
  }

  if (status.state === 'error') {
    tokenInfo.textContent = 'нет связи';
    tokenInfo.classList.add('bad');
    return;
  }

  if (typeof status.tokenExp === 'number' && status.tokenExp > 0) {
    const remaining = status.tokenExp * 1000 - Date.now();
    if (remaining > 0) {
      tokenInfo.textContent = 'ещё ' + formatRemaining(remaining);
    } else {
      tokenInfo.textContent = 'истёк — продлеваю…';
      tokenInfo.classList.add('expired');
    }
    return;
  }

  if (status.state === 'active') tokenInfo.textContent = 'активна';
  else if (status.state === 'refreshing') tokenInfo.textContent = 'продлеваю…';
  else tokenInfo.textContent = '—';
}

function render() {
  if (!state) return;
  const status = state.status || { state: 'idle' };
  const view = describeStatus(status);

  els.statusCard.dataset.state = status.state || 'idle';
  els.dot.className = 'dot ' + view.dot;
  els.statusTitle.textContent = view.title;
  els.statusDesc.textContent = view.desc;

  if (state.settings) {
    els.enabledToggle.checked = !!state.settings.enabled;
  }

  if (typeof status.lastRefreshAt === 'number' && status.lastRefreshAt > 0) {
    els.lastRefresh.textContent = 'Последнее продление: ' + formatTime(status.lastRefreshAt);
  } else {
    els.lastRefresh.textContent = '';
  }

  renderToken();

  els.openBtn.disabled = busy;
  els.refreshBtn.disabled = busy;
  els.forgetBtn.disabled = busy;
  els.enabledToggle.disabled = busy;
  els.refreshBtn.textContent = status.state === 'refreshing' ? 'Продлеваю…' : 'Продлить сессию';
}

function toast(message, isError) {
  if (toastTimer) clearTimeout(toastTimer);
  els.toast.textContent = message;
  els.toast.className = 'toast show' + (isError ? ' error' : '');
  toastTimer = setTimeout(() => {
    els.toast.className = 'toast' + (isError ? ' error' : '');
  }, 2800);
}

async function load() {
  busy = true;
  render();
  try {
    const loaded = await send({ type: 'POPUP_OPENED' });
    if (loaded) state = loaded;
  } catch (error) {
    toast('Не удалось связаться с расширением', true);
  } finally {
    busy = false;
    render();
  }
}

els.openBtn.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  render();
  try {
    const result = await send({ type: 'OPEN_DIARY' });
    if (result && result.ok) {
      window.close();
      return;
    }
    toast((result && result.error) || 'Не удалось открыть дневник', true);
  } catch (error) {
    toast('Не удалось открыть дневник', true);
  } finally {
    busy = false;
    render();
  }
});

els.refreshBtn.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  render();
  try {
    const response = await send({ type: 'REFRESH_NOW' });
    if (response && response.state) state = response.state;
    const result = response && response.result;
    if (result && result.ok) {
      toast('Сессия продлена');
    } else if (result && result.needsLogin) {
      toast('Нужно войти через Госуслуги', true);
    } else {
      toast((result && result.error) || 'Не удалось продлить сессию', true);
    }
  } catch (error) {
    toast('Не удалось продлить сессию', true);
  } finally {
    busy = false;
    render();
  }
});

els.forgetBtn.addEventListener('click', async () => {
  if (busy) return;
  const ok = window.confirm('Забыть сохранённую сессию и выйти из дневника в этом браузере?');
  if (!ok) return;

  busy = true;
  render();
  try {
    const updated = await send({ type: 'FORGET_SESSION' });
    if (updated) state = updated;
    toast('Сохранённая сессия удалена');
  } catch (error) {
    toast('Не удалось удалить сессию', true);
  } finally {
    busy = false;
    render();
  }
});

els.enabledToggle.addEventListener('change', async () => {
  if (busy) return;
  const enabled = els.enabledToggle.checked;
  busy = true;
  render();
  try {
    const updated = await send({ type: 'SET_ENABLED', enabled });
    if (updated) state = updated;
    toast(enabled ? 'Автопродление включено' : 'Автопродление выключено');
  } catch (error) {
    toast('Не удалось изменить настройку', true);
  } finally {
    busy = false;
    render();
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !state) return;

  let changed = false;
  if (changes.status && changes.status.newValue) {
    state.status = changes.status.newValue;
    changed = true;
  }
  if (changes.settings && changes.settings.newValue) {
    state.settings = changes.settings.newValue;
    changed = true;
  }
  if (changes.snapshot) {
    state.hasSnapshot = !!(changes.snapshot.newValue && changes.snapshot.newValue.cookies && changes.snapshot.newValue.cookies.length);
    changed = true;
  }
  if (changed) render();
});

setInterval(() => {
  if (state) renderToken();
}, 1000);

load();
