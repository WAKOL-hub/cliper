/* Зонд pick-режима: считает 1×1 readPixels (это probe() движка) и показывает, кто получил pickHit.
   Движок и редактор вкалываются напрямую, как в test-extension.mjs, — так быстрее, чем через расширение. */
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.WR_CHROME || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-pick-'));
const PORT = 9770 + Math.floor(Math.random() * 60);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const engine = fs.readFileSync(path.join(root, 'recorder.js'), 'utf8');
const overlay = fs.readFileSync(path.join(root, 'overlay.js'), 'utf8');
const settingsSrc = fs.readFileSync(path.join(root, 'settings.js'), 'utf8');
const i18nSrc = fs.readFileSync(path.join(root, 'i18n.js'), 'utf8');

const server = http.createServer((req, res) => {
  const f = path.join(root, 'test', decodeURIComponent(req.url.split('?')[0]));
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(PORT + 1, '127.0.0.1', r));

const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=1180,760', 'about:blank'], { stdio: 'ignore' });

let ws;
try {
  let ver = null;
  for (let i = 0; i < 60 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch (e) { await sleep(400); } }
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pend = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.method) return;
    const p = pend.get(d.id); pend.delete(d.id);
    d.error ? p.rej(new Error(JSON.stringify(d.error))) : p.res(d.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const evaluate = async (s, expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };

  const tid = await send('Target.createTarget', { url: 'about:blank' });
  const s = (await send('Target.attachToTarget', { targetId: tid.targetId, flatten: true })).sessionId;
  await send('Runtime.enable', {}, s);
  await send('Page.enable', {}, s);
  const errors = [];
  ws.addEventListener('message', (raw) => {
    const d = JSON.parse(raw.data);
    if (d.method === 'Runtime.exceptionThrown') errors.push(String(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text).slice(0, 300));
  });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__spy = { reads: [], clears: 0, draws: 0 };
    (function () {
      for (const Ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
        const proto = Ctor && Ctor.prototype;
        if (!proto || proto.__spied) continue;
        proto.__spied = true;
        const rp = proto.readPixels, cl = proto.clear, de = proto.drawElements, da = proto.drawArrays, cs = proto.checkFramebufferStatus;
        proto.readPixels = function (x, y, w, h, fmt, type, dst) {
          const r = rp.apply(this, arguments);
          if (w === 1 && h === 1) window.__spy.reads.push({ x, y, type, v: Array.prototype.join.call(dst, ','), err: this.getError() });
          return r;
        };
        proto.clear = function () { window.__spy.clears++; return cl.apply(this, arguments); };
        proto.drawElements = function () { window.__spy.draws++; return de.apply(this, arguments); };
        proto.drawArrays = function (m, f, c) { window.__spy.draws++; return da.call(this, m, f, c); };
      }
    })();
  ` }, s);
  const inject = process.env.WR_NOINJECT !== '1';
  if (inject) {
    await send('Page.addScriptToEvaluateOnNewDocument', { source: engine }, s);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: overlay }, s);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: settingsSrc + '\n' + i18nSrc }, s);
  }
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT + 1}/${process.env.WR_PAGE || 'raw-webgl.html'}` }, s);
  await sleep(2500);
  await send('Page.bringToFront', {}, s);
  await sleep(400);

  if (!inject) {
    const img = await send('Page.captureScreenshot', { format: 'png' }, s);
    fs.writeFileSync(path.join(root, 'tools', 'shots', 'pick-probe-clean.png'), Buffer.from(img.data, 'base64'));
    console.log('скрин без вкалки: ' + img.data.length);
    ws.close();
    try { execSync(`taskkill /PID ${chrome.pid} /T /F`, { stdio: 'ignore' }); } catch (e) { /* gone */ }
    server.close();
    process.exit(0);
  }
  const early = await send('Page.captureScreenshot', { format: 'png' }, s);
  fs.writeFileSync(path.join(root, 'tools', 'shots', 'pick-probe-injected.png'), Buffer.from(early.data, 'base64'));
  console.log('подсказка движка: ' + JSON.stringify(await evaluate(s, `({ wr: !!window.__wr, seam: typeof startPickMode, reads: window.__spy.reads.length, clears: window.__spy.clears, draws: window.__spy.draws })`)));

  const out = await evaluate(s, `(async () => {
    const canvas = document.querySelector('canvas');
    const before = { reads: window.__spy.reads.length, draws: window.__spy.draws, clears: window.__spy.clears };
    document.dispatchEvent(new CustomEvent('cliper:page', { detail: JSON.stringify({ type: 'pick', settings: { show_preview: true }, locale: 'ru' }) }));
    await new Promise((r) => setTimeout(r, 500));
    const c = canvas.getBoundingClientRect();
    const armed = getComputedStyle(canvas).cursor;
    const statuses = [];
    const onMessage = (e) => { try { const d = JSON.parse(e.detail); statuses.push((d.state || d.type || '?') + ': ' + (d.text || '')); } catch (err) { statuses.push('raw:' + String(e.detail).slice(0, 60)); } };
    document.addEventListener('cliper:ext', onMessage);
    for (const [fx, fy] of [[0.15, 0.25], [0.2, 0.3], [0.1, 0.2], [0.25, 0.4]]) {
      const x = c.left + c.width * fx, y = c.top + c.height * fy;
      canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, clientY: y, bubbles: true }));
      let waited = 0;
      while (waited < 8000) { await new Promise((r) => setTimeout(r, 250)); waited += 250; if (document.getElementById('wr-overlay')) break; }
      if (document.getElementById('wr-overlay')) { statuses.push('overlay at ' + fx + ',' + fy); break; }
      document.dispatchEvent(new CustomEvent('cliper:page', { detail: JSON.stringify({ type: 'pick', settings: { show_preview: true }, locale: 'ru' }) }));
      await new Promise((r) => setTimeout(r, 400));
    }
    document.removeEventListener('cliper:ext', onMessage);
    const meshes = await window.__wr.getMeshes(canvas).catch(() => []);
    return {
      armed, before, after: { reads: window.__spy.reads.length, draws: window.__spy.draws, clears: window.__spy.clears },
      newReads: window.__spy.reads.slice(before.reads).slice(0, 12),
      statuses: statuses.slice(0, 10),
      names: meshes.map((m) => m.name + (m.picked ? ' [picked]' : '')),
      overlay: !!document.getElementById('wr-overlay')
    };
  })()`);
  console.log(JSON.stringify(out, null, 1));
  const img = await send('Page.captureScreenshot', { format: 'png' }, s);
  fs.writeFileSync(path.join(root, 'tools', 'shots', 'pick-probe.png'), Buffer.from(img.data, 'base64'));
  console.log('пиксель страницы под курсором: ' + JSON.stringify(await evaluate(s, `(() => {
    const c = document.querySelector('canvas'), g = c.getContext('webgl2');
    return { size: [c.width, c.height], buf: [g.drawingBufferWidth, g.drawingBufferHeight], dpr: devicePixelRatio };
  })()`)));
  console.log('исключения страницы: ' + JSON.stringify(errors.slice(0, 4)));
  ws.close();
} finally {
  try { execSync(`taskkill /PID ${chrome.pid} /T /F`, { stdio: 'ignore' }); } catch (e) { /* already gone */ }
  server.close();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* Windows lock */ }
}
