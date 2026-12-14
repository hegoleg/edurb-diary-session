'use strict';

/*
 * Content script runs at document_start on every page of dnevnik.edurb.ru.
 *
 * 1. On the special helper URL /__edurb_session_refresh__ it immediately stops
 *    the page from loading, calls the same-origin token refresh endpoint and
 *    sends the result back to the service worker. The helper tab is then closed
 *    by the service worker.
 * 2. On a real diary tab it listens for REFRESH_HERE messages, so the service
 *    worker can refresh the token inside an already open diary tab without
 *    opening a helper tab.
 */

const HELPER_PATH = '/__edurb_session_refresh__';
const REFRESH_URL = '/v3/token/refresh';

async function refreshToken() {
  try {
    const response = await fetch(REFRESH_URL, {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    });

    let body = '';
    try {
      body = await response.text();
    } catch (e) {
      body = '';
    }

    return {
      ok: response.ok,
      status: response.status,
      body
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      networkError: true,
      error: error && error.message ? error.message : String(error)
    };
  }
}

if (location.pathname === HELPER_PATH) {
  // Do not let the login SPA load: we only need a same-origin document.
  try {
    window.stop();
  } catch (e) {
    // ignore
  }

  refreshToken().then((result) => {
    try {
      chrome.runtime.sendMessage({ type: 'HELPER_REFRESH_RESULT', result }, () => {
        // Reading lastError prevents "Unchecked runtime.lastError" noise if
        // the service worker went away.
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // Extension context may be invalidated; nothing to do here.
    }
  });
} else {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== 'REFRESH_HERE') {
      return undefined;
    }

    refreshToken().then((result) => {
      try {
        sendResponse(result);
      } catch (e) {
        // port closed
      }
    });

    return true; // keep the message channel open for the async response
  });
}
