/* Где на холсте реально лежит геометрия: readPixels всего фрейма + габариты «не фона».
   Запускается для чистой страницы и с инжектом recorder.js — если боксы расходятся, инжект ломает рендер.
   usage: node tools/probe-hit.mjs [raw-webgl.html]   (WR_INJECT=0 — без recorder.js) */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.WR_CHROME || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.dirname(here);
const testDir = path.join(extPath, 'test');
const page = process.argv[2] || 'raw-webgl.html';
const WITH_RECORDER = process.env.WR_INJECT !== '0';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-hit-'));
const CDP_PORT = 9700 + Math.floor(Math.random() * 200), HTTP_PORT = CDP_PORT + 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const f = path.join(testDir, decodeURIComponent(req.url.split('?')[0]));
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript' });
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(HTTP_PORT, '127.0.0.1', r));

const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=1440,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
chrome.stderr.on('data', (d) => { if (process.env.WR_VERBOSE) process.stderr.write(d); });
chrome.on('exit', (code) => { if (process.env.WR_VERBOSE) console.log('edge exit', code); });

/* Хук цепляется к getContext: после первого полного кадра читаем пиксели и считаем бокс не-фона. */
const HOOK = `(() => {
  const scan = (gl, canvas, tag, frame) => {
    window.__hit = window.__hit || {};
    const key = tag + ':' + frame;
    if (window.__hit[key]) return;
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    if (!w || !h) return;
    const px = new Uint8Array(w * h * 4);
    let bound = null, err = null;
    try { const b = gl.getParameter(gl.FRAMEBUFFER_BINDING); bound = b === null ? 'default' : 'FBO'; } catch (e) { err = 'param:' + e.message; }
    try { gl.bindFramebuffer(gl.FRAMEBUFFER, null); } catch (e) { err = 'bind:' + e.message; }
    try { gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); } catch (e) { window.__hit[key] = { error: String(e) }; return; }
    const hist = new Map();
    for (let i = 0; i < px.length; i += 4) {
      const k = px[i] + ',' + px[i + 1] + ',' + px[i + 2];
      hist.set(k, (hist.get(k) || 0) + 1);
    }
    let bg = null, bgN = -1;
    for (const [k, n] of hist) if (n > bgN) { bg = k; bgN = n; }
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, n = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (px[i] + ',' + px[i + 1] + ',' + px[i + 2] === bg) continue;
      n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const out = { size: [w, h], binding: bound, err, bg, t: Math.round(performance.now()), lost: gl.isContextLost(), glErr: gl.getError(), draws: frames, colors: hist.size, bgShare: +(bgN / (w * h)).toFixed(3), nonBg: n, glBox: n ? [x0, y0, x1, y1] : null };
    if (n) {
      out.cssBox = { x0: +(x0 / w).toFixed(3), x1: +(x1 / w).toFixed(3), y0: +((h - 1 - y1) / h).toFixed(3), y1: +((h - 1 - y0) / h).toFixed(3) };
      const samples = {};
      for (const [sx, sy] of [[0.145, 0.25], [0.145, 0.75], [0.25, 0.2], [0.1, 0.4]]) {
        const cx = Math.round(sx * w), cy = Math.round(sy * h);
        const i = (cy * w + cx) * 4;
        samples['gl' + sx + '/' + sy] = px[i] + ',' + px[i + 1] + ',' + px[i + 2] + (px[i] + ',' + px[i + 1] + ',' + px[i + 2] === bg ? ' (bg)' : ' (OBJ)');
      }
      out.samples = samples;
    }
    window.__hit[key] = out;
  };
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (...a) {
    const gl = orig.apply(this, a);
    if (gl && typeof gl.drawArrays === 'function' && !gl.__hitHooked) {
      gl.__hitHooked = true;
      const canvas = this;
      let frames = 0;
      const da = gl.drawArrays.bind(gl);
      gl.drawArrays = function (...b) {
        da(...b);
        frames++;
        if (frames % 40 === 0 && frames <= 400) scan(gl, canvas, canvas.id || 'canvas', frames);
      };
    }
    return gl;
  };
})();`;

let ws;
try {
  let ver = null;
  console.log("ports cdp", CDP_PORT, "http", HTTP_PORT);
  for (let i = 0; i < 40 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); } catch (e) { await sleep(400); } }
  if (!ver) throw new Error('DevTools endpoint on ' + CDP_PORT + ' never came up');
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (!d.id) return;
    const p = pending.get(d.id);
    pending.delete(d.id);
    if (!p) return;
    d.error ? p.rej(new Error(d.error.message)) : p.res(d.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  const evaluate = async (sessionId, expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };

  const { targetInfos } = await send('Target.getTargets');
  const t = targetInfos.find((x) => x.type === 'page');
  const { sessionId } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Page.bringToFront', {}, sessionId);
  for (const f of WITH_RECORDER ? ['settings.js', 'i18n.js', 'recorder.js'] : ['settings.js', 'i18n.js']) {
    await send('Page.addScriptToEvaluateOnNewDocument', { source: fs.readFileSync(path.join(extPath, f), 'utf8') }, sessionId);
  }
  await send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK }, sessionId);
  await send('Page.navigate', { url: `http://127.0.0.1:${HTTP_PORT}/${page}` }, sessionId);
  await sleep(7000);
  const info = await evaluate(sessionId, `JSON.stringify((function () {
    const h = window.__hit || {};
    const brief = {};
    for (const k of Object.keys(h)) brief[k] = { n: h[k].nonBg, bind: h[k].binding, box: h[k].glBox, err: h[k].err, colors: h[k].colors, s: h[k].samples };
    return { hit: brief, wr: !!window.__wr };
  })())`);
  console.log((WITH_RECORDER ? '[recorder] ' : '[clean] ') + info);
  const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  fs.writeFileSync(path.join(here, 'shots', `hit-${WITH_RECORDER ? 'inj' : 'clean'}-${page.replace(/[^a-z0-9.]/gi, '-')}.png`), Buffer.from(shot.data, 'base64'));
} catch (e) {
  console.error('probe failed:', e.message);
} finally {
  chrome.kill();
  server.close();
}
process.exit(0);
