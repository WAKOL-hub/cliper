/* CLIPER — попап: живой статус вкладки через порт, последний рип, запуск захвата и выбора объекта. */
(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const $ = (id) => document.getElementById(id);
  const i18n = window.CliperI18n;
  const t = (text, values) => i18n.t(text, values);
  const plural = (n, forms) => i18n.plural(n, forms);
  const BUSY = ['waiting', 'capturing', 'exporting', 'picking', 'preview'];
  const FORMATS = { glb: 'GLB', obj: 'OBJ', both: 'GLB + OBJ', stl: 'STL', usdz: 'USDZ' };
  const THUMBNAIL = /^data:image\/(webp|png);base64,[A-Za-z0-9+/=]+$/;

  const frames = new Map(); // метка фрейма -> последний присланный статус
  let port = null;
  let tab = null;
  let connected = false; // мост cliper-popup отвечает
  let legacy = false;    // старый content.js: sendMessage({cmd:...})
  let action = 'capture';
  let msgTimer = 0;
  let historyEntry = null; // последний рип из истории: пока движок молчит, карточка не пустая

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function showMsg(text, err) {
    const m = $('msg');
    m.textContent = text;
    m.classList.toggle('err', !!err);
    m.classList.remove('hidden');
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => m.classList.add('hidden'), 4200);
  }

  function show(state, text, detail) {
    $('statusCard').dataset.state = state;
    $('statusDot').classList.toggle('bad', state === 'error' || state === 'unavailable' || BUSY.includes(state));
    $('statusDot').classList.toggle('off', state === 'idle' || state === 'loading');
    $('statusText').textContent = text;
    $('statusSub').textContent = detail || tabHost() || '—';
  }

  function tabHost() {
    try {
      return tab && tab.url ? new URL(tab.url).hostname : '';
    } catch (err) {
      return '';
    }
  }

  /* WebGL-холсты всех фреймов вкладки. */
  function renderCanvases(list) {
    const canvases = list.flatMap((frame) => (Array.isArray(frame.canvases) ? frame.canvases : [])
      .map((canvas) => ({
        width: canvas.width | 0,
        height: canvas.height | 0,
        api: canvas.api || (canvas.gl2 ? 'WebGL 2' : 'WebGL 1'),
        host: frame.top ? '' : String(frame.host || '')
      })));
    $('canvases').hidden = canvases.length === 0;
    const chips = $('canvas-list');
    chips.replaceChildren();
    for (const canvas of canvases.slice(0, 4)) {
      const chip = element('span', 'cchip', `${canvas.width}×${canvas.height} · ${canvas.api === 'WebGL 2' ? 'WebGL 2' : 'WebGL 1'}`);
      if (canvas.host) chip.title = t('In a frame from {host}', { host: canvas.host });
      chips.append(chip);
    }
    if (canvases.length > 4) chips.append(element('span', 'cchip', `+${canvases.length - 4}`));
    return canvases.length;
  }

  function objectCell(object, thumbs) {
    const cell = element('div', 'th');
    const preview = typeof object.thumbnail === 'string' && THUMBNAIL.test(object.thumbnail)
      ? object.thumbnail
      : thumbs && typeof thumbs[String(object.name || '')] === 'string' && THUMBNAIL.test(thumbs[String(object.name)]) ? thumbs[String(object.name)] : '';
    if (preview) {
      const image = element('img', '');
      image.alt = '';
      image.src = preview;
      cell.append(image);
    } else {
      const ph = element('span', 'ph swatch');
      if (/^#[0-9a-f]{6}$/i.test(object.color || '')) ph.style.background = object.color;
      ph.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M12 3.2 20 7.6v8.8L12 20.8 4 16.4V7.6L12 3.2Z"/><path d="M4 7.6 12 12l8-4.4M12 12v8.8" opacity=".6"/></svg>';
      cell.append(ph);
    }
    const name = element('div', 'tn');
    name.append(element('b', '', String(object.name || 'mesh')));
    if (object.picked) name.append(element('span', 'badge', t('picked')));
    const info = [plural(object.triangles, 'triangle|triangles')];
    if (object.texture) info.push(t('{size} texture', { size: object.texture }));
    else if (object.textures) info.push(plural(object.textures, 'texture|textures'));
    if (Array.isArray(object.size)) info.push(object.size.map((n) => Number(n)).join(' × '));
    cell.append(name, element('div', 'ts', info.join(' · ')));
    return cell;
  }

  /* Что сохранил последний рип: миниатюры, треугольники, текстуры, размеры и отброшенное. */
  function renderLast(frame) {
    const result = frame && frame.result;
    const objects = result && Array.isArray(result.objects) ? result.objects : [];
    $('lastChip').textContent = objects.length
      ? [FORMATS[String(result.format || '').toLowerCase()] || '', plural(result.meshes, 'object|objects')].filter(Boolean).join(' · ')
      : '—';
    const grid = $('thumbs');
    grid.replaceChildren();
    if (!objects.length) {
      grid.append(element('div', 'th empty', t('Nothing ripped yet.')));
      $('lastStats').textContent = '—';
      $('lastExcl').textContent = '';
      return;
    }
    for (const object of objects.slice(0, 4)) grid.append(objectCell(object));
    const more = (result.meshes | 0) - objects.length;
    $('lastStats').textContent = [
      more > 0 ? `+ ${plural(more, 'smaller object|smaller objects')}` : '',
      result.textures ? plural(result.textures, 'texture|textures') : ''
    ].filter(Boolean).join(' · ') || '—';
    $('lastExcl').textContent = i18n.leftOut(result.leftOut);
  }

  /* Старый content.js отдаёт отчёт по сцене в {cmd:'report'} — тем же сеткой ячеек. */
  function renderLegacyReport(rep, thumbs) {
    const meshes = rep && Array.isArray(rep.meshes) ? rep.meshes : (rep && rep.scene && rep.scene.meshes) || [];
    $('thumbs').replaceChildren();
    if (!meshes.length) {
      $('thumbs').append(element('div', 'th empty', t('Nothing ripped yet.')));
      $('lastChip').textContent = '—';
      $('lastStats').textContent = '—';
      $('lastExcl').textContent = '';
      return;
    }
    for (const mesh of meshes.slice(0, 4)) {
      $('thumbs').append(objectCell({
        name: mesh.name, triangles: mesh.triangles, texture: mesh.texW ? `${mesh.texW}×${mesh.texH}` : '',
        textures: mesh.textures, size: mesh.size
      }, thumbs));
    }
    const scene = rep.scene || {};
    $('lastChip').textContent = plural(meshes.length, 'mesh|meshes');
    $('lastStats').textContent = [
      scene.textures ? plural(scene.textures, 'texture|textures') : '',
      scene.draws ? plural(scene.draws, 'draw call|draw calls') : ''
    ].filter(Boolean).join(' · ') || '—';
    const excluded = scene.excluded || {};
    const parts = [];
    if (excluded.axes) parts.push(plural(excluded.axes, 'corner helper|corner helpers'));
    if (excluded.screen) parts.push(plural(excluded.screen, 'full-screen pass|full-screen passes'));
    if (excluded.copies) parts.push(plural(excluded.copies, 'shadow/depth copy|shadow/depth copies'));
    $('lastExcl').textContent = parts.length ? t('Left out: {list}', { list: parts.join(' · ') }) : '';
  }

  function unavailable() {
    if (connected || legacy) return;
    action = null;
    $('btnPick').disabled = true;
    const button = $('btnFrame');
    const url = tab && tab.url ? tab.url : '';
    if (/^file:/.test(url)) {
      show('unavailable', t('To rip local files, enable "Allow access to file URLs" in the extension details, then reload this tab.'));
      button.disabled = true;
    } else if (/^https?:/.test(url)) {
      show('unavailable', t('This tab was opened before CLIPER was installed or updated. Reload it to start ripping.'));
      button.disabled = false;
      button.querySelector('span').textContent = t('Reload tab');
      action = 'reload';
    } else {
      show('unavailable', t('CLIPER can\'t run on this page.'));
      button.disabled = true;
    }
    renderCanvases([]);
    renderLast(null);
  }

  function render() {
    const list = Array.from(frames.values());
    const contexts = list.reduce((sum, frame) => sum + (frame.contexts | 0), 0);
    const canvasCount = renderCanvases(list);
    renderLast(list.find((frame) => frame.state === 'done' && frame.result) || (historyEntry ? { result: historyEntry } : null));

    const button = $('btnFrame');
    button.querySelector('span').textContent = t('Rip next frame');
    const busy = list.find((frame) => BUSY.includes(frame.state));
    if (busy) {
      action = null;
      show(busy.state, busy.text || t('Working…'));
      button.disabled = true;
      $('btnPick').disabled = true;
      return;
    }
    action = 'capture';
    button.disabled = false;
    $('btnPick').disabled = contexts === 0;

    const done = list.find((frame) => frame.state === 'done');
    const failed = list.find((frame) => frame.state === 'error');
    if (done) {
      const result = done.result || {};
      show('done', done.text, result.filename ? `${result.filename} · ${plural(result.drawCalls, 'draw call|draw calls')}` : '');
    } else if (failed) {
      show('error', failed.text);
    } else if (contexts > 0) {
      show('ready', t('{canvases} found. Ready to rip.', { canvases: plural(contexts, 'WebGL canvas|WebGL canvases') }));
    } else {
      show(canvasCount ? 'ready' : 'idle', t('No WebGL content detected on this page yet.'));
    }
  }

  /* Карточка «Последний захват» переживает перезагрузку страницы: движок помнит рип только пока
     вкладка жива, поэтому спрашиваем воркер о последней записи для этого адреса. */
  function askHistory() {
    if (!tab || !tab.url) return;
    const message = { type: 'cliper:last', url: tab.url };
    const apply = (entry) => {
      if (!entry || !entry.filename) return;
      historyEntry = entry;
      render();
    };
    try {
      const sent = api.runtime.sendMessage(message);
      if (sent && typeof sent.then === 'function') { sent.then(apply, () => {}); return; }
      api.runtime.sendMessage(message, (entry) => { void api.runtime.lastError; apply(entry || null); });
    } catch (err) { /* воркер спит — карточка заполнится, когда придёт статус */ }
  }

  /* ---------- совместимость: content.js до портов отвечает на sendMessage({cmd}) ---------- */
  function sendToTab(cmd) {
    return new Promise((resolve) => {
      if (!tab || tab.id === undefined || (tab.url && /^chrome(-extension)?:|^about:/.test(tab.url))) return resolve(null);
      let settled = false;
      const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
      const timer = setTimeout(() => finish(null), 4000);
      try {
        const result = api.tabs.sendMessage(tab.id, { cmd });
        if (result && typeof result.then === 'function') {
          result.then((resp) => { clearTimeout(timer); finish(resp || null); }, () => { clearTimeout(timer); finish(null); });
        } else {
          api.tabs.sendMessage(tab.id, { cmd }, (resp) => {
            void api.runtime.lastError;
            clearTimeout(timer);
            finish(resp || null);
          });
        }
      } catch (err) {
        clearTimeout(timer);
        finish(null);
      }
    });
  }

  async function legacyRefresh() {
    const stats = await sendToTab('stats');
    if (!stats || !stats.ok) return false;
    legacy = true;
    const canvases = stats.canvases || [];
    renderCanvases([{ top: true, host: tabHost(), canvases }]);
    if (!canvases.length) {
      show('idle', t('No WebGL content detected on this page yet.'));
    } else {
      show('ready', t('{canvases} found. Ready to rip.', { canvases: plural(canvases.length, 'WebGL canvas|WebGL canvases') }));
    }
    $('btnPick').disabled = canvases.length === 0;
    $('btnFrame').disabled = canvases.length === 0;
    action = 'capture';
    const rep = await sendToTab('report');
    renderLegacyReport(rep && rep.ok ? rep : null, (rep && rep.thumbs) || {});
    return true;
  }

  /* ---------- запуск ---------- */
  (async () => {
    await i18n.load();
    $('version').textContent = 'v' + api.runtime.getManifest().version;
    $('canvasesLabel').textContent = t('On this page');

    api.storage.sync.get(CLIPER_DEFAULTS).then((items) => {
      $('hotkey').textContent = t(CliperHotkey.label(items.capture_hotkey));
      $('pick-hotkey').textContent = t(CliperHotkey.label(items.pick_hotkey));
    }, () => {});

    api.storage.onChanged.addListener(async (changes, area) => {
      if (area !== 'sync') return;
      if (changes.language) {
        const items = await api.storage.sync.get(CLIPER_DEFAULTS).catch(() => CLIPER_DEFAULTS);
        i18n.use(items.language);
        i18n.translate(document);
        $('hotkey').textContent = t(CliperHotkey.label(items.capture_hotkey));
        $('pick-hotkey').textContent = t(CliperHotkey.label(items.pick_hotkey));
        render();
      }
    });

    $('openHistory').addEventListener('click', () => {
      api.tabs.create({ url: api.runtime.getURL('history.html') }).catch(() => {});
      window.close();
    });
    $('openOptions').addEventListener('click', () => {
      try {
        const result = api.runtime.openOptionsPage();
        if (result && typeof result.catch === 'function') {
          result.catch(() => api.tabs.create({ url: api.runtime.getURL('options.html') }).catch(() => {}));
        }
      } catch (err) {
        api.tabs.create({ url: api.runtime.getURL('options.html') }).catch(() => {});
      }
      window.close();
    });

    $('btnFrame').addEventListener('click', () => {
      if (action === 'reload') {
        api.tabs.reload(tab.id).catch(() => {});
        window.close();
        return;
      }
      if (!action) return;
      if (legacy) {
        action = null;
        show('waiting', t('Starting capture…'));
        sendToTab('capture-frame').then((r) => {
          if (r && r.ok) showMsg(t('Saved {meshes} and {textures}.', { meshes: r.meshes, textures: r.textures }));
          else showMsg(r && r.error === 'no_canvas' ? t('No WebGL content in this frame.') : t('Export failed: {error}', { error: (r && r.error) || '' }), true);
          legacyRefresh();
        });
        return;
      }
      if (!connected) return;
      port.postMessage({ type: 'capture' });
      show('waiting', t('Starting capture…'));
      $('btnFrame').disabled = true;
      setTimeout(render, 3000); // на случай, если ни один фрейм не ответит
    });

    $('btnPick').addEventListener('click', () => {
      if (legacy) {
        sendToTab('open-preview').then((r) => {
          if (r && r.ok) window.close();
          else showMsg(r && r.error === 'no_canvas' ? t('No WebGL content in this frame.') : t('No WebGL content detected on this page yet.'), true);
        });
        return;
      }
      if (!connected) return;
      port.postMessage({ type: 'pick' });
      window.close(); // следующий клик уходит на страницу
    });

    show('loading', t('Looking for WebGL content…'));

    // popup.html?tab=<id> открывает конкретную вкладку: тесты запускают попап отдельной страницей
    const forcedTab = Number(new URLSearchParams(location.search).get('tab'));
    tab = forcedTab ? await api.tabs.get(forcedTab).catch(() => null)
      : (await api.tabs.query({ active: true, currentWindow: true }).catch(() => []))[0];
    if (!tab || tab.id === undefined) {
      unavailable();
      return;
    }
    askHistory();

    try {
      port = api.tabs.connect(tab.id, { name: 'cliper-popup' });
    } catch (err) {
      port = null;
    }
    if (!port) {
      if (!await legacyRefresh()) unavailable();
      return;
    }
    port.onMessage.addListener((message) => {
      if (!message || message.type !== 'status') return;
      connected = true;
      frames.set(message.frame, message);
      render();
    });
    port.onDisconnect.addListener(() => {
      void api.runtime.lastError; // «Receiving end does not exist» — норма для страниц без наших скриптов
      port = null;
      if (!connected) legacyRefresh().then((ok) => { if (!ok) unavailable(); });
    });
    // каждый фрейм отвечает сразу при подключении; молчание — наших скриптов в вкладке нет
    setTimeout(() => {
      if (connected) return;
      legacyRefresh().then((ok) => { if (!ok && !connected) unavailable(); });
    }, 800);
  })();
})();
