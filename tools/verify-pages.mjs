/* Проверка страниц расширения (options/history/popup) в реальном headless Edge через CDP. */
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.WR_CHROME || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cliper-pages-'));
const out = path.join(root, 'tools', 'shots');
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, extra) => {
  results.push({ name, ok: !!ok, extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra !== undefined ? '  -> ' + JSON.stringify(extra) : ''}`);
};

const freePort = () => new Promise((res) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port;
    srv.close(() => res(p));
  });
});

const PORT = await freePort();
const HTTP = await freePort();

const server = http.createServer((req, res) => {
  const f = path.join(root, 'test', decodeURIComponent(req.url.split('?')[0]));
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(HTTP, '127.0.0.1', r));

const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
  '--lang=en-US', '--no-first-run', '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=900,1000', '--load-extension=' + root, '--disable-extensions-except=' + root, 'about:blank'], { stdio: 'ignore' });

let ws;
try {
  let ver = null;
  for (let i = 0; i < 80 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch (e) { await sleep(400); } }
  if (!ver) throw new Error('CDP не поднялся');
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pend = new Map();
  const errs = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(JSON.stringify(d.error))) : p.res(d.result); }
    else if (d.method === 'Runtime.exceptionThrown') {
      const ex = d.params.exceptionDetails;
      errs.push(((ex.exception && ex.exception.description) || ex.text).split('\n')[0]);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const evaluate = async (s, expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };
  const open = async (url, w, h) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId);
    await send('Page.navigate', { url }, sessionId);
    await sleep(1700);
    return { targetId, sessionId };
  };
  const shot = async (s, name, full) => {
    const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!full }, s);
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(r.data, 'base64'));
    console.log('-> tools/shots/' + name + '.png');
  };

  /* id расширения: перебираем сервис-воркеры и сверяем имя манифеста */
  let ext = null;
  for (let i = 0; i < 40 && !ext; i++) {
    const { targetInfos } = await send('Target.getTargets');
    for (const t of targetInfos) {
      if (t.type !== 'service_worker' || !t.url.startsWith('chrome-extension://')) continue;
      try {
        const s = (await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId;
        const name = await evaluate(s, 'chrome.runtime.getManifest().name');
        if (String(name).includes('CLIPER')) { ext = new URL(t.url).host; break; }
        await send('Target.detachFromTarget', { sessionId: s });
      } catch (e) { /* не наше */ }
    }
    if (!ext) await sleep(500);
  }
  if (!ext) throw new Error('расширение не поднялось');
  console.log('extension id:', ext);
  const page = (f) => `chrome-extension://${ext}/${f}`;

  const untranslated = `(Array.from((() => {
    const miss = []; const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!n.parentElement || /^(SCRIPT|STYLE|CODE|KBD)$/.test(n.parentElement.tagName)) continue;
      const key = n.nodeValue.replace(/\\s+/g, ' ').trim();
      if (!key) continue;
      const tr = window.CliperI18n.t(key);
      if (tr !== key && n.nodeValue === key) miss.push(key);
    }
    return miss;
  })()))`;

  /* ---------- options.html ---------- */
  const o = await open(page('options.html'), 900, 1100);
  const opt = await evaluate(o.sessionId, `(() => {
    const $ = (id) => document.getElementById(id);
    const keys = Object.keys(CLIPER_DEFAULTS);
    const missing = keys.filter((k) => !$(k));
    const checks = ['keep_history','show_preview','skip_duplicates','skip_overlays','bake_poses','glb_compact','export_camera',
      'should_download_zip','do_model_view_matrix','center_model','compute_normals','unflip_textures','weld_vertices',
      'export_vertex_colors','is_debug_mode'];
    const selects = ['language','export_format','export_layout','default_texture_res'];
    const texts = ['extra_position_names','extra_normal_names','extra_uv_names','extra_texture_names','extra_matrix_names'];
    const wrong = [];
    checks.forEach((k) => { if ($(k).checked !== CLIPER_DEFAULTS[k]) wrong.push(k); });
    selects.forEach((k) => { if ($(k).value !== CLIPER_DEFAULTS[k]) wrong.push(k); });
    texts.forEach((k) => { if ($(k).value !== CLIPER_DEFAULTS[k]) wrong.push(k); });
    if ($('capture_hotkey') === null) {}
    return {
      count: keys.length, missing, wrong,
      pending: document.documentElement.classList.contains('i18n-pending'),
      lang: document.documentElement.lang,
      title: document.title,
      version: $('version').textContent,
      hotkey: $('hotkey-record').textContent,
      pick: $('pick-hotkey-record').textContent,
      groups: Array.from(document.querySelectorAll('.group h2')).map((h) => h.textContent),
      hints: document.querySelectorAll('.row .hint').length,
      historyLink: $('open-history') && $('open-history').getAttribute('href'),
      rows: document.querySelectorAll('.row').length,
      fonts: { inter: document.fonts.check('700 15px Inter'), mono: document.fonts.check('500 10px "IBM Plex Mono"') }
    };
  })()`);
  check('options: 26 ключей в CLIPER_DEFAULTS', opt.count === 26, opt.count);
  check('options: id == имя настройки (все 26)', opt.missing.length === 0, opt.missing);
  check('options: значения = дефолты из storage.sync', opt.wrong.length === 0, opt.wrong);
  check('options: i18n-pending снят, lang=en', opt.pending === false && opt.lang === 'en', [opt.pending, opt.lang]);
  check('options: группы Interface/Capture/Output/Textures/Advanced',
    JSON.stringify(opt.groups) === JSON.stringify(['Interface', 'Capture', 'Output', 'Textures', 'Advanced']), opt.groups);
  check('options: у каждого контрола есть подсказка', opt.hints >= 26, opt.hints);
  check('options: версия v1.3.2', opt.version === 'v1.3.2', opt.version);
  check('options: хоткеи подписаны', opt.hotkey === 'Insert' && opt.pick === 'Shift + Insert', [opt.hotkey, opt.pick]);
  check('options: ссылка на history.html', opt.historyLink === 'history.html', opt.historyLink);
  check('options: строки не переведены (en)', (await evaluate(o.sessionId, untranslated)).length === 0);
  check('options: шрифты Inter + IBM Plex Mono', opt.fonts.inter && opt.fonts.mono, opt.fonts);
  const stored = await evaluate(o.sessionId, `(async () => JSON.stringify(await chrome.storage.sync.get(null)))()`).then(JSON.parse);
  check('options: storage.sync пуст до первой записи (дефолты из get(defaults))', Object.keys(stored).length === 0, stored);
  const cmds = await evaluate(o.sessionId, `(async () => {
    const list = await chrome.commands.getAll();
    return { names: list.map((c) => c.name + '=' + (c.shortcut || 'unbound')), manifest: chrome.runtime.getManifest().commands };
  })()`);
  check('manifest: команды объявлены и зарегистрированы (без suggested_key — Chrome требует Ctrl/Alt)',
    cmds.names.includes('capture-frame=unbound') && cmds.names.includes('pick-object=unbound')
    && !cmds.manifest['capture-frame'].suggested_key, cmds.names);
  await shot(o.sessionId, 'options');

  /* переключение на русский живьём + persist */
  await evaluate(o.sessionId, `(() => { const s = document.getElementById('language'); s.value = 'ru'; s.dispatchEvent(new Event('change')); return 1; })()`);
  await sleep(700);
  const live = await evaluate(o.sessionId, `({ lang: document.documentElement.lang, title: document.title, hotkey: document.getElementById('hotkey-record').textContent,
    head: document.querySelector('.group h2').textContent, saved: document.getElementById('saved').classList.contains('visible') })`);
  check('options: смена языка живьём (lang=ru)', live.lang === 'ru' && live.head === 'Интерфейс', live);
  check('options: тост "Сохранено" показан', live.saved === true, live.saved);
  const stored2 = await evaluate(o.sessionId, `(async () => JSON.stringify(await chrome.storage.sync.get(null)))()`).then(JSON.parse);
  check('options: language=ru записан в storage.sync', stored2.language === 'ru', stored2);
  await evaluate(o.sessionId, `(() => { location.reload(); return 1; })()`);
  await sleep(1900);
  const ru = await evaluate(o.sessionId, `({
    lang: document.documentElement.lang, title: document.title,
    untranslated: ${untranslated},
    attrs: Array.from(document.querySelectorAll('[title]')).map((e) => e.title),
    version: document.getElementById('version').textContent,
    hint: document.querySelector('.row .hint').textContent
  })`);
  check('options-ru: страница целиком на русском', ru.untranslated.length === 0 && ru.title === 'Настройки CLIPER', ru.untranslated.slice(0, 4));
  check('options-ru: title контролов переведён', ru.attrs.includes('Отключить клавишу'), ru.attrs);
  check('options-ru: подсказка переведена', /настройки|язык/i.test(ru.hint), ru.hint);
  check('options-ru: версия не переводится', ru.version === 'v1.3.2', ru.version);
  await shot(o.sessionId, 'options-ru');

  /* сброс настроек */
  await evaluate(o.sessionId, `(() => { document.getElementById('reset').click(); return 1; })()`);
  await sleep(900);
  const afterReset = await evaluate(o.sessionId, `(async () => ({
    stored: await chrome.storage.sync.get(null),
    lang: document.documentElement.lang,
    debug: document.getElementById('is_debug_mode').checked,
    res: document.getElementById('default_texture_res').value
  }))()`);
  check('options: #reset вернул дефолты', afterReset.stored.language === 'auto' && afterReset.debug === false && afterReset.res === '4096x4096'
    && Object.keys(afterReset.stored).length === 26, { keys: Object.keys(afterReset.stored).length, lang: afterReset.lang });

  /* запись хоткея: capture-phase keydown, Escape отменяет */
  await evaluate(o.sessionId, `(() => { document.getElementById('hotkey-record').click(); return 1; })()`);
  await sleep(250);
  const pressed = await evaluate(o.sessionId, `(async () => {
    const during = document.getElementById('hotkey-record').textContent;
    document.getElementById('hotkey-record').dispatchEvent(new KeyboardEvent('keydown', { code: 'F8', ctrlKey: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    const s = await chrome.storage.sync.get(null);
    return { during, label: document.getElementById('hotkey-record').textContent, hidden: document.getElementById('capture_hotkey').value,
      stored: s.capture_hotkey, pickHidden: document.getElementById('pick_hotkey').value, language: s.language };
  })()`);
  check('options: клавиша пишется в sync, подпись и id совпадают',
    /Press a key/.test(pressed.during) && pressed.stored === 'Ctrl+F8' && pressed.hidden === 'Ctrl+F8'
    && pressed.label === 'Ctrl + F8' && pressed.pickHidden === 'Shift+Insert', pressed);
  await evaluate(o.sessionId, `(() => { document.getElementById('hotkey-record').click(); return 1; })()`);
  await sleep(200);
  const cancelled = await evaluate(o.sessionId, `(async () => {
    document.getElementById('hotkey-record').dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));
    return { label: document.getElementById('hotkey-record').textContent, stored: (await chrome.storage.sync.get(null)).capture_hotkey };
  })()`);
  check('options: Escape отменяет запись без записи в sync', cancelled.stored === 'Ctrl+F8' && cancelled.label === 'Ctrl + F8', cancelled);
  await evaluate(o.sessionId, `(() => { document.getElementById('reset').click(); return 1; })()`);
  await sleep(700);

  /* ---------- history.html ---------- */
  const duck = 'data:image/webp;base64,UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=';
  const inject = [
    { id: 'rip-1', time: Date.now(), url: 'https://meshy.ai/viewer/abc', host: 'meshy.ai',
      title: 'Meshy <img src=x onerror=alert(1)> viewer', format: 'glb', filename: 'meshy-duck.glb', files: 1,
      meshes: 5, textures: 2, leftOut: { gizmos: 2, passes: 1, duplicates: 3 },
      objects: [
        { name: 'Body', triangles: 12345, texture: '2048x2048', thumbnail: duck, picked: true, size: [1.2, 3.4, 5.6] },
        { name: 'Bad thumb', triangles: 10, thumbnail: 'javascript:alert(1)', color: '#ff8800' },
        { name: 'Garbage', triangles: 7, thumbnail: 'data:text/html;base64,AAA=', color: 'red;background:url(x)' }
      ] },
    { id: 'rip-2', time: Date.now() - 400 * 86400000, url: '', host: '', format: 'obj',
      filename: 'scene-2026*', files: 7, meshes: 2, textures: 0, leftOut: {}, objects: [{ name: 'Mesh_0', triangles: 3 }] }
  ];
  const h = await open(page('history.html'), 900, 1000);
  await evaluate(h.sessionId, `(async () => { await chrome.storage.local.set({ history: ${JSON.stringify(inject)} }); return 1; })()`);
  await sleep(1200);
  const hist = await evaluate(h.sessionId, `(() => {
    const q = (s) => document.querySelector(s);
    const cards = Array.from(document.querySelectorAll('#rips .rip'));
    const card = cards[0];
    const texts = (sel) => Array.from(card.querySelectorAll(sel)).map((e) => e.textContent);
    return {
      cards: cards.length,
      summary: q('#summary').textContent,
      clearHidden: q('#clear').hidden,
      emptyHidden: q('#empty').hidden,
      disabledHidden: q('#disabled').hidden,
      hostHTML: card.querySelector('.site').innerHTML,
      hostTag: card.querySelector('.host').tagName,
      hostHref: card.querySelector('.host').getAttribute('href'),
      hostRel: card.querySelector('.host').getAttribute('rel'),
      injected: card.querySelectorAll('img[src="x"], [onerror]').length,
      titleText: card.querySelector('.page-title').textContent,
      when: card.querySelector('.when').textContent,
      whenTitle: card.querySelector('.when').getAttribute('title'),
      facts: card.querySelector('.facts').textContent,
      leftOut: card.querySelector('.left-out').textContent,
      thumbs: card.querySelectorAll('.strip .thumb').length,
      picked: card.querySelectorAll('.thumb.picked').length,
      swatches: Array.from(card.querySelectorAll('.thumb.swatch')).map((e) => e.getAttribute('style')),
      images: Array.from(card.querySelectorAll('img.thumb')).map((e) => e.getAttribute('src').slice(0, 24)),
      more: card.querySelector('.thumb.more') && card.querySelector('.thumb.more').textContent,
      filename: card.querySelector('.filename').textContent,
      buttons: Array.from(card.querySelectorAll('.file button')).map((b) => ({ text: b.textContent, hidden: b.hidden, disabled: b.disabled })),
      card2: (() => {
        const c = cards[1];
        return { hostTag: c.querySelector('.host').tagName, host: c.querySelector('.host').textContent,
          filename: c.querySelector('.filename').textContent, filesTitle: c.querySelector('.filename').title,
          openHidden: c.querySelectorAll('.file button')[1].hidden, leftOut: !!c.querySelector('.left-out'),
          when: c.querySelector('.when').textContent };
      })()
    };
  })()`);
  check('history: две карточки из storage.local', hist.cards === 2, hist.cards);
  check('history: заголовок plural(n, rip|rips)', hist.summary === '2 rips', hist.summary);
  check('history: empty/disabled скрыты, clear виден', hist.clearHidden === false && hist.emptyHidden === true && hist.disabledHidden === true);
  check('history: host ссылкой для https + rel=noopener', hist.hostTag === 'A' && hist.hostRel === 'noopener noreferrer', hist.hostTag);
  check('history: XSS в заголовке страницы не исполняется', hist.injected === 0 && hist.titleText === 'Meshy <img src=x onerror=alert(1)> viewer',
    { injected: hist.injected, title: hist.titleText });
  check('history: миниатюры только валидные data:image', hist.images.length === 1 && hist.images[0].startsWith('data:image/webp'), hist.images);
  check('history: запасной цвет — только #rrggbb', hist.swatches[0] === 'background: rgb(255, 136, 0);' && hist.swatches[1] === null, hist.swatches);
  check('history: выбран+скрытые меши дают +N', hist.picked === 1 && hist.more === '+2', { picked: hist.picked, more: hist.more });
  check('history: facts plural + формат', hist.facts === '5 objects · 2 textures · GLB', hist.facts);
  check('history: строка Left out', hist.leftOut === 'Left out: 2 gizmo parts · 1 full-screen pass · 3 shadow/depth copies', hist.leftOut);
  check('history: время "Today, HH:MM"', /^Today, \d{2}:\d{2}/.test(hist.when), hist.when);
  check('history: одиночный файл — имя целиком', hist.filename === 'meshy-duck.glb', hist.filename);
  check('history: Show in folder + Open + ×', hist.buttons.length === 3 && hist.buttons[0].text === 'Show in folder' && hist.buttons[2].text === '×', hist.buttons);
  check('history: host без ссылки, когда url не http/https/file', hist.card2.hostTag === 'SPAN' && hist.card2.host === 'Local page', hist.card2);
  check('history: мультфайл name* -> name… с подсказкой', hist.card2.filename === 'scene-2026…' && hist.card2.filesTitle === '7 files', [hist.card2.filename, hist.card2.filesTitle]);
  check('history: Open скрыт для нескольких файлов', hist.card2.openHidden === true);
  check('history: год в дате старой записи', /20\d\d/.test(hist.card2.when), hist.card2.when);
  await shot(h.sessionId, 'history');

  /* двухшаговая очистка */
  await evaluate(h.sessionId, `(() => { document.getElementById('clear').click(); return 1; })()`);
  await sleep(300);
  const armed = await evaluate(h.sessionId, `({ text: document.getElementById('clear').textContent, danger: document.getElementById('clear').classList.contains('danger') })`);
  check('history: кнопка Clear взводится (danger)', armed.text === 'Click again to clear' && armed.danger === true, armed);
  await sleep(4200);
  const reverted = await evaluate(h.sessionId, `({ text: document.getElementById('clear').textContent, danger: document.getElementById('clear').classList.contains('danger'),
    cards: document.querySelectorAll('#rips .rip').length })`);
  check('history: через 4 с кнопка отведена, история цела', reverted.text === 'Clear history' && reverted.danger === false && reverted.cards === 2, reverted);

  /* удаление записи -> storage + перерисовка по onChanged */
  await evaluate(h.sessionId, `(() => { document.querySelector('#rips .rip .file button.remove').click(); return 1; })()`);
  await sleep(900);
  const removed = await evaluate(h.sessionId, `(async () => ({ cards: document.querySelectorAll('#rips .rip').length,
    stored: (await chrome.storage.local.get('history')).history.map((e) => e.id), summary: document.getElementById('summary').textContent }))()`);
  check('history: удаление записи пишет storage.local и перерисовывает', removed.cards === 1 && JSON.stringify(removed.stored) === '["rip-2"]', removed);

  /* состояние "история выключена" */
  await evaluate(h.sessionId, `(async () => { await chrome.storage.sync.set({ keep_history: false }); return 1; })()`);
  await sleep(900);
  const off = await evaluate(h.sessionId, `({ disabled: !document.getElementById('disabled').hidden, empty: !document.getElementById('empty').hidden,
    text: document.getElementById('disabled').textContent.trim() })`);
  check('history: keep_history=false -> блок "выключена" с ссылкой Options', off.disabled && !off.empty && /Options/i.test(off.text), off);
  await evaluate(h.sessionId, `(async () => { await chrome.storage.sync.set({ keep_history: true }); await chrome.storage.local.set({ history: [] }); return 1; })()`);
  await sleep(900);
  const empty = await evaluate(h.sessionId, `({ empty: !document.getElementById('empty').hidden, hint: document.getElementById('empty-hint').textContent,
    summary: document.getElementById('summary').textContent, clearHidden: document.getElementById('clear').hidden })`);
  check('history: пустое состояние с подсказкой про хоткей', empty.empty && /Insert/.test(empty.hint) && empty.summary === '' && empty.clearHidden, empty);

  /* ---------- popup.html как страница с ?tab= ---------- */
  const site = await open(`http://127.0.0.1:${HTTP}/three-cube.html`, 900, 700);
  await evaluate(site.sessionId, `new Promise(r=>{const t=setInterval(()=>{if(window.__wr&&__wr.canvases&&__wr.canvases().length){clearInterval(t);r(1)}},200);setTimeout(()=>{clearInterval(t);r(0)},8000)})`);
  const tabs = await evaluate(o.sessionId, `(async () => {
    const list = await chrome.tabs.query({});
    return list.filter((x) => x.url && x.url.startsWith('http://127.0.0.1')).map((x) => x.id);
  })()`).catch(() => null);
  const tabId = tabs && tabs[0];
  check('popup: вкладка с тестовой страницей найдена', typeof tabId === 'number', tabId);
  if (typeof tabId === 'number') {
    const p = await open(page('popup.html?tab=' + tabId), 652, 335);
    await sleep(2500);
    const pop = await evaluate(p.sessionId, `(() => {
      const $ = (id) => document.getElementById(id);
      return {
        version: $('version').textContent,
        hotkey: $('hotkey').textContent,
        pick: $('pick-hotkey').textContent,
        status: $('statusText').textContent,
        sub: $('statusSub').textContent,
        state: $('statusCard').dataset.state,
        chips: Array.from(document.querySelectorAll('#canvas-list .cchip')).map((c) => c.textContent),
        canvasesHidden: $('canvases').hidden,
        frame: $('btnFrame').textContent.trim(),
        pickBtn: $('btnPick').textContent.trim(),
        disabled: [$('btnFrame').disabled, $('btnPick').disabled],
        lastChip: $('lastChip').textContent,
        stats: $('lastStats').textContent,
        excl: $('lastExcl').textContent,
        empty: $('thumbs').textContent.trim().slice(0, 40),
        openHistory: !!$('openHistory') && !!$('openOptions'),
        pending: document.documentElement.classList.contains('i18n-pending'),
        lang: document.documentElement.lang
      };
    })()`);
    check('popup: версия и подписи хоткеев из настроек', pop.version === 'v1.3.2' && pop.hotkey === 'Insert' && pop.pick === 'Shift + Insert', [pop.version, pop.hotkey, pop.pick]);
    check('popup: перевод применён, i18n-pending снят', pop.pending === false && pop.lang === 'en' && pop.frame === 'Rip next frame', [pop.pending, pop.lang, pop.frame]);
    check('popup: статус живой (порт или откат на cmd:stats)', ['ready', 'done', 'idle', 'unavailable'].includes(pop.state) && pop.status.length > 0,
      { state: pop.state, status: pop.status, chips: pop.chips });
    check('popup: есть ссылки History/Options', pop.openHistory === true);
    await shot(p.sessionId, 'popup-live');
    console.log('popup dump:', JSON.stringify(pop));
  }

  check('нет исключений времени исполнения', errs.length === 0, errs.slice(0, 5));
  console.log('\nexceptions:', errs.length ? errs.slice(0, 8) : 'нет');
} finally {
  if (ws) ws.close();
  server.close();
  try { execSync('taskkill /T /F /PID ' + chrome.pid, { stdio: 'ignore' }); } catch (e) { /* уже мёртв */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /*temp*/ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== ${results.length - failed.length}/${results.length} проверок пройдено ===`);
if (failed.length) console.log('FAILED: ' + failed.map((f) => f.name).join(' | '));
process.exit(failed.length ? 1 : 0);
