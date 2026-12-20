/* CLIPER — service worker: раздаёт захват всем фреймам вкладки, держит бейдж и пишет историю рипов. */
'use strict';

const api = globalThis.browser || globalThis.chrome;

const BADGES = {
  ready: { text: 'CL', color: '#2e7d32' },
  waiting: { text: '…', color: '#f9a825' },
  capturing: { text: 'REC', color: '#c62828' },
  picking: { text: 'PICK', color: '#6a1b9a' },
  preview: { text: 'SEL', color: '#1565c0' },
  exporting: { text: '…', color: '#1565c0' },
  error: { text: '!', color: '#ef6c00' }
};

const resetTimers = new Map();
const HISTORY_SIZE = 50;
let historyQueue = Promise.resolve();

/* Последние рипы: что сохранили, миниатюры и откуда — для страницы истории. */
function rememberRip(result, sender) {
  if (!result || !result.filename || (sender.tab && sender.tab.incognito)) return;
  const page = result.page && typeof result.page === 'object' ? result.page : {};
  const entry = {
    id: String(result.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    time: Date.now(),
    url: String(page.url || sender.url || ''),
    host: String(page.host || ''),
    title: String(page.title || (sender.tab && sender.tab.title) || ''),
    format: String(result.format || ''),
    filename: String(result.filename),
    files: result.files | 0,
    meshes: result.meshes | 0,
    textures: result.textures | 0,
    objects: (Array.isArray(result.objects) ? result.objects : []).slice(0, 12),
    leftOut: result.leftOut || {}
  };
  pushHistory(entry);
}

/* Одна запись за раз: два фрейма могут закончить одновременно. */
function pushHistory(entry) {
  historyQueue = historyQueue.then(async () => {
    const { keep_history: keep } = await api.storage.sync.get({ keep_history: true }).catch(() => ({ keep_history: true }));
    if (!keep) return;
    const { history = [] } = await api.storage.local.get('history').catch(() => ({}));
    const items = Array.isArray(history) ? history : [];
    if (items.some((other) => other.id === entry.id)) return; // тот же рип пришёл повторно
    items.unshift(entry);
    await api.storage.local.set({ history: items.slice(0, HISTORY_SIZE) }).catch(() => {});
  }).catch(() => {});
}

function setBadge(tabId, badge) {
  clearTimeout(resetTimers.get(tabId));
  resetTimers.delete(tabId);
  api.action.setBadgeBackgroundColor({ tabId, color: badge.color }).catch(() => {});
  api.action.setBadgeText({ tabId, text: badge.text }).catch(() => {});
}

function flashBadge(tabId, badge) {
  setBadge(tabId, badge);
  resetTimers.set(tabId, setTimeout(() => {
    resetTimers.delete(tabId);
    setBadge(tabId, BADGES.ready);
  }, 6000));
}

/* Без frameId: сообщение доходит до каждого фрейма, включая холсты внутри iframe. */
function captureTab(tabId, kind = 'capture') {
  return api.tabs.sendMessage(tabId, { type: 'cliper:capture', kind }).catch(() => {});
}

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // попап спрашивает без sender.tab: карточка «Последний захват» для адреса вкладки
  if (message && message.type === 'cliper:last') {
    const wanted = String(message.url || '');
    const host = (() => { try { return new URL(wanted).hostname; } catch (err) { return ''; } })();
    api.storage.local.get('history').then((stored) => {
      const items = Array.isArray(stored.history) ? stored.history : [];
      const hit = items.find((other) => other.url === wanted) || items.find((other) => host && other.host === host);
      sendResponse(hit || null);
    }, () => sendResponse(null));
    return true;
  }
  const tabId = sender.tab && sender.tab.id;
  if (tabId === undefined || tabId < 0 || !message) return;
  switch (message.type) {
    case 'cliper:hotkey':
      captureTab(tabId, message.kind === 'pick' ? 'pick' : 'capture');
      break;
    /* записи самого редактора: PNG-кадр, облёт, экспорт без движка */
    case 'history': {
      const e = message.entry || {};
      if (sender.tab && sender.tab.incognito) break;
      pushHistory({
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        time: Number(e.ts) || Date.now(),
        url: sender.url || '',
        host: String(e.page || (sender.url || '').split('/')[2] || ''),
        title: '',
        format: String(e.format || 'RIP').toUpperCase(),
        filename: String(e.filename || ''),
        files: e.files | 0 || 1,
        meshes: e.count | 0,
        textures: e.textures | 0,
        size: e.size | 0,
        objects: (Array.isArray(e.objects) ? e.objects : []).slice(0, 12),
        leftOut: e.leftOut || {}
      });
      break;
    }
    case 'cliper:contexts':
      if (!resetTimers.has(tabId)) setBadge(tabId, BADGES.ready);
      break;
    case 'cliper:state':
      if (message.state === 'done') {
        const meshes = message.result ? message.result.meshes : 0;
        flashBadge(tabId, { text: String(Math.min(meshes, 999)), color: '#2e7d32' });
        rememberRip(message.result, sender);
      } else if (message.state === 'error') {
        flashBadge(tabId, BADGES.error);
      } else if (message.state === 'idle') {
        setBadge(tabId, BADGES.ready); // отменили выбор объекта или предпросмотр
      } else if (BADGES[message.state]) {
        setBadge(tabId, BADGES[message.state]);
      }
      break;
    default:
      break;
  }
});

if (api.commands) {
  api.commands.onCommand.addListener(async (command, tab) => {
    if (command !== 'capture-frame' && command !== 'pick-object') return;
    if (!tab || tab.id === undefined) {
      tab = (await api.tabs.query({ active: true, currentWindow: true }).catch(() => []))[0];
    }
    if (tab && tab.id !== undefined) captureTab(tab.id, command === 'pick-object' ? 'pick' : 'capture');
  });
}

api.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'update') return;
  // настройки релизов до 1.0, которых больше нет
  try {
    await api.storage.sync.remove(['do_shader_calc', 'minimum_clears']);
  } catch (err) {
    // хранилище недоступно — чистить нечего
  }
});
