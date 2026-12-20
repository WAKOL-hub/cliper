/* Живой скриншот редактора: расширение + страница, хоткей Insert, клавиша «?» — всё как у пользователя.
   usage: node tools/shot-editor.mjs [scene4.html]  → tools/shots/live-editor.png */
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.WR_CHROME || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const page = process.argv[2] || 'scene4.html';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-live-'));
const CDP = 9600 + Math.floor(Math.random() * 150), HTTP = CDP + 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const f = path.join(root, 'test', decodeURIComponent(req.url.split('?')[0]));
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript' });
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(HTTP, '127.0.0.1', r));

const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + CDP, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=1280,800', '--load-extension=' + root, '--disable-extensions-except=' + root, 'about:blank'], { stdio: 'ignore' });

let ws;
try {
  let ver = null;
  for (let i = 0; i < 60 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json(); } catch (e) { await sleep(400); } }
  if (!ver) throw new Error('DevTools не поднялся');
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pend = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (!d.id) return;
    const p = pend.get(d.id); pend.delete(d.id);
    d.error ? p.rej(new Error(JSON.stringify(d.error))) : p.res(d.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const evaluate = async (s, expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Page.navigate', { url: `http://127.0.0.1:${HTTP}/${page}` }, sessionId);
  await sleep(6000);
  await send('Page.bringToFront', {}, sessionId);
  await sleep(600);

  const ready = await evaluate(sessionId, `(() => { const c = document.querySelector('canvas'); return { canvas: !!c, wr: !!window.__wr,
    contexts: window.__wr ? (window.__wr.canvases() || []).length : 0 }; })()`);
  console.log('page:', JSON.stringify(ready));

  // тот же путь, что у пользователя: Insert → движок вырывает кадр → редактор сам
  await evaluate(sessionId, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', code: 'Insert', bubbles: true }))`);
  let opened = false;
  for (let i = 0; i < 90 && !opened; i++) { await sleep(300); opened = await evaluate(sessionId, `!!document.getElementById('wr-overlay')`); }
  console.log('overlay:', opened);
  await sleep(4500); // меши и миниатюры доезжают асинхронно
  const keys = process.env.WR_KEYS === '0' ? false : true;
  if (keys) await evaluate(sessionId, `window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', code: 'Slash', shiftKey: true, bubbles: true }))`);
  await sleep(600);
  const state = await evaluate(sessionId, `(() => {
    const o = document.getElementById('wr-overlay');
    if (!o) return { present: false };
    const r = o.shadowRoot, q = (s) => { const e = r.querySelector(s); return e ? e.textContent.trim() : null; };
    return { present: true, rows: r.querySelectorAll('.wr-row').length, sum: q('#wr-sum'), names: [...r.querySelectorAll('.wr-row .n')].map((n) => n.textContent),
      thumbs: r.querySelectorAll('.wr-row img').length, sheet: r.querySelector('#wr-keys') ? !r.querySelector('#wr-keys').hidden : null,
      lang: document.documentElement.lang || null };
  })()`);
  console.log('state:', JSON.stringify(state));
  const img = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const out = path.join(here, 'shots', 'live-editor.png');
  fs.writeFileSync(out, Buffer.from(img.data, 'base64'));
  console.log('-> ' + out);
} catch (e) {
  console.error('failed:', e.message);
} finally {
  if (ws) ws.close();
  server.close();
  chrome.kill('SIGKILL');
  try { execSync('taskkill /T /F /PID ' + chrome.pid, { stdio: 'ignore' }); } catch (e) { /* уже мёртв */ }
}
process.exit(0);
