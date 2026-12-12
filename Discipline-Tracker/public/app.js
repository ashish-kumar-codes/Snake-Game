'use strict';

(() => {
  const AUTH_KEY = 'discipline.auth.token';
  const STATE_KEY = 'fitmate_v1';
  const DIRTY_KEY = 'discipline.dirty'; // holds the email whose latest data is not yet on the server
  const originalSetItem = Storage.prototype.setItem;
  let token = localStorage.getItem(AUTH_KEY);
  let email = '';
  let applyingRemoteState = false;
  let pendingState = null;
  let syncTimer = null;
  let syncInFlight = false;
  let syncPromise = null;
  let authMode = 'login';

  const style = document.createElement('style');
  style.textContent = `
    body:not(.app-ready) #nav, body:not(.app-ready) #main, body:not(.app-ready) .fab {
      visibility: hidden;
    }
    #account-gate {
      position: fixed; inset: 0; z-index: 10000; display: grid; place-items: center;
      padding: 20px; overflow: auto; background: #0d0d12;
      font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff;
    }
    #account-gate[hidden], #sync-notice[hidden] { display: none; }
    .gate-card { width: min(100%, 430px); padding: 24px; border: 1px solid #2a2a3a;
      border-radius: 22px; background: linear-gradient(160deg, #1c1b2a, #15151d); }
    .gate-card h1 { margin: 0 0 4px; font-size: 24px; letter-spacing: 1px; }
    .gate-card p { color: #aaaabc; margin: 0 0 18px; }
    .gate-card label { display: block; margin-top: 12px; color: #aaaabc; font-size: 13px; }
    .gate-card input { width: 100%; }
    .gate-card button { width: 100%; margin-top: 10px; }
    .gate-card .gate-toggle { background: transparent; color: #c8b3ff; }
    #gate-error { min-height: 22px; color: #ff9aab; margin-top: 8px; }
    #sync-notice { display: none !important; }
    #sync-notice button { padding: 6px 9px; font-size: 12px; }
    #sync-message[data-kind="error"] { color: #ff9aab; }
    #sync-message[data-kind="ok"] { color: #36c98b; }
    #discipline-splash {
      position: fixed; inset: 0; z-index: 11000; display: grid; place-items: center;
      padding: 20px; background: #000; opacity: 0; visibility: hidden;
      pointer-events: none; transition: opacity .45s ease, visibility 0s linear .45s;
    }
    #discipline-splash.is-visible {
      opacity: 1; visibility: visible; pointer-events: auto; transition: opacity .45s ease;
    }
    #discipline-splash img { max-width: min(100%, 470px); max-height: 92vh; object-fit: contain; }
    @media (prefers-reduced-motion: reduce) {
      #discipline-splash { transition: none; }
    }
    @media (min-width: 820px) { #sync-notice { right: 26px; bottom: 26px; } }
  `;
  document.head.append(style);

  const splash = document.createElement('div');
  splash.id = 'discipline-splash';
  splash.setAttribute('aria-hidden', 'true');
  splash.innerHTML = '<img src="/assets/discipline-limits.png" alt="Surpass your limits, right here, right now">';
  document.body.append(splash);
  let splashTimer = null;

  const playDisciplineSplash = (afterSplash) => {
    // The page can provide its own branded splash screen (the tracker HTML does).
    if (typeof window.showSplash === 'function') {
      window.showSplash(2600);
      setTimeout(() => {
        if (typeof afterSplash === 'function') afterSplash();
      }, 2600);
      return;
    }
    clearTimeout(splashTimer);
    splash.classList.add('is-visible');
    splash.setAttribute('aria-hidden', 'false');
    splashTimer = setTimeout(() => {
      splash.classList.remove('is-visible');
      splash.setAttribute('aria-hidden', 'true');
      if (typeof afterSplash === 'function') afterSplash();
    }, 2600);
  };

  const gate = document.createElement('section');
  gate.id = 'account-gate';
  gate.hidden = true;
  gate.setAttribute('aria-live', 'polite');
  gate.innerHTML = `
    <div class="gate-card">
      <h1>DISCIPLINE</h1>
      <p id="gate-subtitle">Sign in to sync your tracker securely across your devices.</p>
      <form id="account-form">
        <label for="account-email">Email</label>
        <input id="account-email" name="email" type="email" autocomplete="email" required maxlength="254">
        <label for="account-password">Password</label>
        <input id="account-password" name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="256">
        <div id="gate-error" role="alert"></div>
        <button class="p" id="account-submit" type="submit">Sign in</button>
      </form>
      <button class="gate-toggle" id="account-toggle" type="button">Create a new account</button>
    </div>`;
  document.body.append(gate);

  const notice = document.createElement('aside');
  notice.id = 'sync-notice';
  notice.hidden = true;
  notice.innerHTML = '';
  document.body.append(notice);

  const $ = (selector) => document.querySelector(selector);
  const setStatus = (message, kind = '') => {
    // Sync status is intentionally hidden to keep the tracker interface clean.
  };
  const request = async (url, options = {}) => {
    const response = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options.headers
      }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error || 'The server could not complete this request.');
      error.status = response.status;
      throw error;
    }
    return body;
  };
  let stateKey = STATE_KEY;

  const applyState = (remoteState) => {
    if (!remoteState || typeof remoteState !== 'object' || Array.isArray(remoteState)) {
      throw new Error('The saved tracker data could not be read. Contact support before changing data.');
    }
    applyingRemoteState = true;
    try {
      S = Object.assign(DEF(), remoteState);
      S.p = Object.assign(DEF().p, S.p || {});
      S.ws = S.ws || {};
      originalSetItem.call(localStorage, stateKey, JSON.stringify(S));
    } finally {
      applyingRemoteState = false;
    }
    render();
    try { if (window.pushSync) window.pushSync(); } catch {}
  };

  const showApp = (userEmail) => {
    email = userEmail || email;
    gate.hidden = true;
    document.body.classList.add('app-ready');
    setStatus(`Synced to ${email}`, 'ok');
  };

  const showGateError = (message) => {
    gate.hidden = false;
    document.body.classList.remove('app-ready');
    $('#gate-error').textContent = message;
  };

  const updateFormMode = () => {
    const registering = authMode === 'register';
    $('#gate-subtitle').textContent = registering
      ? 'Create an account. Existing data on this device will be copied to it.'
      : 'Sign in to sync your tracker securely across your devices.';
    $('#account-password').autocomplete = registering ? 'new-password' : 'current-password';
    $('#account-password').minLength = registering ? 10 : 1;
    $('#account-submit').textContent = registering ? 'Create account' : 'Sign in';
    $('#account-toggle').textContent = registering ? 'Already have an account? Sign in' : 'Create a new account';
  };

  const showLogin = (message = '') => {
    authMode = 'login';
    updateFormMode();
    notice.hidden = true;
    $('#gate-error').textContent = message;
    gate.hidden = false;
    document.body.classList.remove('app-ready');
    $('#account-email').focus();
  };

  const scheduleSync = (serializedState) => {
    pendingState = serializedState;
    if (email) originalSetItem.call(localStorage, DIRTY_KEY, email);
    setStatus(`Saving to ${email}...`);
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, 500);
  };

  async function syncNow() {
    if (syncInFlight) return syncPromise;
    if (!token || !pendingState) return !pendingState;
    const state = pendingState;
    pendingState = null;
    syncInFlight = true;
    syncPromise = (async () => {
      setStatus(`Saving to ${email}...`);
      try {
        await request('/api/state', {
          method: 'PUT',
          body: JSON.stringify({ state: JSON.parse(state) })
        });
        setStatus(`Synced to ${email}`, 'ok');
      } catch (error) {
        pendingState = pendingState || state;
        setStatus(`${error.message} Your latest data is still on this device.`, 'error');
        if (error.status === 401) {
          token = '';
          localStorage.removeItem(AUTH_KEY);
          showLogin('Your session expired. Sign in again to sync.');
          return false;
        }
        clearTimeout(syncTimer);
        syncTimer = setTimeout(syncNow, 5000);
        return false;
      } finally {
        syncInFlight = false;
      }
      if (pendingState) {
        syncTimer = setTimeout(syncNow, 0);
        return false;
      }
      localStorage.removeItem(DIRTY_KEY);
      return true;
    })();
    return syncPromise;
  }

  Storage.prototype.setItem = function setItem(key, value) {
    originalSetItem.call(this, key, value);
    if (this !== localStorage || applyingRemoteState || !token) return;
    let data;
    try {
      data = JSON.parse(value);
    } catch {
      return;
    }
    if (!data || !data.p || !Array.isArray(data.meals) || !Array.isArray(data.acts)) return;
    stateKey = key;
    scheduleSync(value);
  };

  const completeSignIn = (result) => {
    token = result.token;
    email = result.user.email;
    localStorage.setItem(AUTH_KEY, token);
    pendingState = null;
    if (localStorage.getItem(DIRTY_KEY) === email && localStorage.getItem(stateKey)) {
      showApp(email);
      scheduleSync(localStorage.getItem(stateKey));
    } else {
      applyState(result.state);
      showApp(email);
    }
    initPush();
  };

  $('#account-toggle').addEventListener('click', () => {
    authMode = authMode === 'login' ? 'register' : 'login';
    $('#gate-error').textContent = '';
    updateFormMode();
    $('#account-password').focus();
  });

  $('#account-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = $('#account-submit');
    const form = new FormData(event.currentTarget);
    const registering = authMode === 'register';
    submit.disabled = true;
    $('#gate-error').textContent = registering ? 'Creating your account...' : 'Signing in...';
    try {
      const result = await request(registering ? '/api/auth/register' : '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: form.get('email'),
          password: form.get('password'),
          ...(registering ? { initialState: S } : {})
        })
      });
      completeSignIn(result);
    } catch (error) {
      $('#gate-error').textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });


  window.disciplineSignOut = async () => {
    if ((pendingState || syncInFlight) && !(await syncNow())) {
      md(`<h2>Could not sync</h2><p class="mu">Please retry before logging out so your latest data is not left unsent.</p>`);
      return;
    }
    token = '';
    email = '';
    localStorage.removeItem(AUTH_KEY);
    cm();
    notice.hidden = true;
    showLogin('You have been signed out.');
  };

  window.restart = () => {
    if (typeof window.showSplash === 'function') {
      window.showSplash(2400);
      tab = 'home';
      selD = null;
      cm();
      render();
      window.scrollTo(0, 0);
      return;
    }
    playDisciplineSplash(() => {
      tab = 'home';
      selD = null;
      cm();
      render();
      window.scrollTo(0, 0);
    });
  };

  // Pull the server copy in the background. The app itself is already on screen,
  // so a slow server, cold start or bad connection never shows the login page.
  let syncRetry = null;
  const syncFromServer = async () => {
    clearTimeout(syncRetry);
    try {
      const result = await request('/api/state');
      email = result.user.email;
      if (result.token) {
        token = result.token; // sliding session: every open renews it
        localStorage.setItem(AUTH_KEY, token);
      }
      const remoteEmpty = !result.state || !Object.keys(result.state).length;
      const local = localStorage.getItem(stateKey);
      if ((localStorage.getItem(DIRTY_KEY) === email || remoteEmpty) && local) {
        scheduleSync(local); // this device has newer data: push it instead of overwriting
      } else {
        applyState(result.state);
      }
      showApp(email);
      initPush();
    } catch (error) {
      if (error.status === 401) {
        token = '';
        localStorage.removeItem(AUTH_KEY);
        showLogin('Your session expired. Sign in again.');
        return;
      }
      syncRetry = setTimeout(syncFromServer, 8000);
    }
  };

  const boot = async () => {
    const splashDone = new Promise(resolve => playDisciplineSplash(resolve));
    if (!token) {
      await splashDone;
      showLogin();
      return;
    }
    // Signed in: show the app straight away (behind the splash) - no login flash.
    document.body.classList.add('app-ready');
    syncFromServer();
    await splashDone;
    if (new URLSearchParams(location.search).get('drank')) {
      history.replaceState(null, '', location.pathname);
      window.dispatchEvent(new CustomEvent('discipline:drank'));
    }
  };

  // ------------------------------------------------------------ Web Push
  const urlB64ToBytes = (b64) => {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, c => c.charCodeAt(0));
  };
  const bytesToB64Url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  let scheduleTimer = null;
  let queued = {};

  async function subscribePush() {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await request('/api/push/key');
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options && sub.options.applicationServerKey &&
        bytesToB64Url(sub.options.applicationServerKey) !== publicKey) {
      await sub.unsubscribe(); // server keys changed: old subscription can never work
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToBytes(publicKey) });
    }
    await request('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription: sub.toJSON(), tz: tz() })
    });
    window.disciplinePush.active = true;
    return sub;
  }

  function initPush() {
    if (!pushSupported || !token || Notification.permission !== 'granted') return;
    subscribePush().then(flushSchedule).catch(() => {});
  }

  function flushSchedule() {
    if (!token || !pushSupported || Notification.permission !== 'granted' || !Object.keys(queued).length) return;
    const payload = { tz: tz(), ...queued };
    queued = {};
    request('/api/push/schedule', { method: 'PUT', body: JSON.stringify(payload) })
      .catch(() => { queued = { ...payload, ...queued }; });
  }

  const queueSchedule = (part) => {
    queued = { ...queued, ...part };
    clearTimeout(scheduleTimer);
    scheduleTimer = setTimeout(flushSchedule, 1500);
  };

  const localDate = (d = new Date()) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  window.disciplinePush = {
    supported: pushSupported,
    active: false,
    permission: () => (pushSupported ? Notification.permission : 'unsupported'),
    today: localDate,
    // Must be called from a tap (browser rule).
    async enable() {
      if (!pushSupported) throw new Error('Notifications are not supported in this browser.');
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Notification permission was not granted.');
      await subscribePush();
      flushSchedule();
      return true;
    },
    async disable() {
      if (!pushSupported) return;
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await request('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
        await sub.unsubscribe();
      }
      this.active = false;
    },
    async test(delay = 0) { return request('/api/push/test', { method: 'POST', body: JSON.stringify({ delay }) }); },
    // items: [{ id, type:'water'|'gym', time:'HH:MM', days:[0-6]?, title, body, needMl? }]
    setSchedule: (items) => queueSchedule({ items }),
    // status: { date:'YYYY-MM-DD', waterMl:number, workoutDone:boolean }
    setStatus: (status) => queueSchedule({ status })
  };

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const type = event.data && event.data.type;
      if (type === 'drank') window.dispatchEvent(new CustomEvent('discipline:drank'));
      if (type === 'resubscribe') initPush();
    });
  }

  updateFormMode();
  boot();
})();
