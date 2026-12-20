/* CLIPER — мост между страничкой (MAIN world) и расширением.
   Настройки и команды уходят движку DOM-событиями, прогресс возвращается так же; хоткеи слушаются здесь,
   потому что из MAIN world до chrome.* доступа нет. */
(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const TO_PAGE = 'cliper:page';
  const TO_EXTENSION = 'cliper:ext';
  const frameToken = Math.random().toString(36).slice(2);

  const defaults = () => globalThis.CLIPER_DEFAULTS || globalThis.WEBGLRIPPER_DEFAULTS || null;
  const i18n = () => globalThis.CliperI18n || globalThis.WebGLRipperI18n || null;
  const hotkeys = () => globalThis.CliperHotkey || globalThis.WebGLRipperHotkey || null;

  let settings = null;
  let pendingCommand = null;
  let engine = { contexts: 0, canvases: [], state: 'idle', text: '', result: null };
  const ports = new Set();

  function toPage(message) {
    document.dispatchEvent(new CustomEvent(TO_PAGE, { detail: JSON.stringify(message) }));
  }

  function toBackground(message) {
    try {
      const sent = api.runtime.sendMessage(message);
      if (sent && typeof sent.catch === 'function') sent.catch(() => {});
      return true;
    } catch (err) {
      return false; // расширение перезагрузили — этот скрипт уже сирота
    }
  }

  const snapshot = () => ({ type: 'status', frame: frameToken, top: window === window.top, host: location.host, ...engine });

  function toPorts(message) {
    for (const port of ports) {
      try {
        port.postMessage(message);
      } catch (err) {
        ports.delete(port);
      }
    }
  }

  /* движок ждёт { language, strings }: словарь приходит из изолированного мира, в MAIN до i18n не достать */
  function localeOf() {
    const raw = i18n() ? i18n().locale()
      : (api.i18n && api.i18n.getUILanguage ? api.i18n.getUILanguage() : navigator.language);
    return raw && typeof raw === 'object' ? raw : { language: String(raw || 'en') };
  }

  /* kind — 'capture' (вырвать следующий кадр) или 'pick' (вырвать то, по чему кликнут) */
  function startCapture(kind) {
    if (!settings) {
      pendingCommand = kind; // настройки ещё едут, захват стартует, как только они придут
      return;
    }
    toPage({ type: kind, settings, locale: localeOf() });
  }

  function applySettings(items) {
    settings = { ...items, __version: api.runtime.getManifest().version };
    if (i18n()) i18n().use(settings.language);
    toPage({ type: 'settings', settings, locale: localeOf() });
    if (pendingCommand) {
      const kind = pendingCommand;
      pendingCommand = null;
      startCapture(kind);
    }
  }

  function loadSettings() {
    const base = defaults();
    const read = base ? api.storage.sync.get(base) : api.storage.sync.get(null);
    read.then(applySettings, () => applySettings({ ...(base || {}) }));
  }

  /* ---------- движок → расширение ---------- */

  document.addEventListener(TO_EXTENSION, (event) => {
    let message;
    try {
      message = typeof event.detail === 'string' ? JSON.parse(event.detail) : null;
    } catch (err) {
      return;
    }
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'ready':
        engine = { ...engine, contexts: message.contexts | 0,
          canvases: Array.isArray(message.canvases) ? message.canvases : engine.canvases,
          state: message.state || 'idle', text: message.text || '', result: message.result || null };
        if (settings) toPage({ type: 'settings', settings, locale: localeOf() });
        break;
      case 'contexts':
        engine.contexts = message.count | 0;
        if (Array.isArray(message.canvases)) engine.canvases = message.canvases;
        if (engine.contexts > 0) toBackground({ type: 'cliper:contexts', count: engine.contexts });
        break;
      case 'state': {
        const previous = engine.state;
        engine.state = message.state;
        engine.text = message.text || '';
        engine.result = message.result || null;
        // кадры без WebGL отвечают 'idle' на каждую команду — бейджу и истории это не интересно
        const result = message.result && message.state !== 'done' ? { ...message.result, objects: undefined } : message.result || null;
        if (message.state !== 'idle' || (previous && previous !== 'idle'))
          toBackground({ type: 'cliper:state', state: message.state, result });
        break;
      }
      default:
        return;
    }
    toPorts(snapshot());
  });

  /* ---------- хоткеи: capture-фаза window, чтобы страница не перехватила их раньше ---------- */

  window.addEventListener('keydown', (event) => {
    if (event.repeat || !settings) return;
    const keys = hotkeys();
    const matches = keys ? (stored) => keys.matches(stored, event)
      : (stored) => event.key === 'Insert' && (stored || 'Insert') === (event.shiftKey ? 'Shift+Insert' : 'Insert');
    const kind = matches(settings.pick_hotkey) ? 'pick' : matches(settings.capture_hotkey) ? 'capture' : null;
    if (!kind) return;
    const hotkey = kind === 'pick' ? settings.pick_hotkey : settings.capture_hotkey;
    const target = event.target;
    const typing = target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    if (typing && !(keys && keys.hasModifier(hotkey)) && /^(Key|Digit)/.test(event.code)) return;
    // воркер рассылает команду во все фреймы вкладки — игра в iframe тоже схватится
    if (!toBackground({ type: 'cliper:hotkey', kind })) startCapture(kind);
  }, true);

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message && message.type === 'cliper:capture') {
      startCapture(message.kind === 'pick' ? 'pick' : 'capture');
      sendResponse({ ok: true });
      return true;
    }
    return legacy(message, sendResponse);
  });

  /* ---------- старый канал overlay.js: запросы к окну и ответ по key ---------- */

  const pending = new Map();

  function request(name) {
    return new Promise((resolve) => {
      const key = Math.random().toString(36).slice(2);
      pending.set(key, resolve);
      window.postMessage({ __wr: 1, key, type: name }, '*');
      setTimeout(() => {
        if (pending.delete(key)) resolve(null);
      }, 30000);
    });
  }

  function legacy(message, sendResponse) {
    const name = message && message.cmd;
    if (!name || !/^(stats|report|capture-frame|open-preview)$/.test(name)) return false;
    request(name).then((value) => sendResponse(
      value || (name === 'stats' ? { ok: true, canvases: engine.canvases } : { ok: false, error: 'no_answer' })),
    () => sendResponse({ ok: false, error: 'page' }));
    return true;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__wr !== 1) return;
    if (data.type === 'resp' && pending.has(data.key)) {
      pending.get(data.key)(data.value);
      pending.delete(data.key);
    } else if (data.type === 'history') {
      toBackground({ type: 'history', entry: data.entry });
    }
  });

  function pushEditorSettings() {
    api.storage.local.get(['wrSettings'], (result) => {
      if (api.runtime.lastError) return;
      window.postMessage({ __wr: 1, type: 'settings', value: { ...(result.wrSettings || {}), base: api.runtime.getURL('') } }, '*');
    });
  }

  /* ---------- попап ---------- */

  api.runtime.onConnect.addListener((port) => {
    if (port.name !== 'cliper-popup') return;
    ports.add(port);
    port.onDisconnect.addListener(() => ports.delete(port));
    if (port.onMessage) {
      port.onMessage.addListener((message) => {
        if (message && (message.type === 'capture' || message.type === 'pick')) startCapture(message.type);
      });
    }
    port.postMessage(snapshot());
    toPage({ type: 'hello' }); // холсты могли сменить размер с прошлой сводки
  });

  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') loadSettings();
    if (area === 'local' && changes.wrSettings) pushEditorSettings();
  });

  loadSettings();
  pushEditorSettings();
  toPage({ type: 'hello' });
})();
