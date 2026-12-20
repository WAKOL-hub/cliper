/* Иконки расширения: растеризация знака из logo.svg через headless Chromium.
   Для мелких размеров глиф крупнее, а штрих толще — иначе «C» и ромб сливаются в 16px. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.WR_CHROME || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-ico-'));
const PORT = 9750 + Math.floor(Math.random() * 150);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TUNE = {
  16: { scale: 0.88, stroke: 4.0, hw: 3.6, hh: 2.3, rx: 5.0 },
  32: { scale: 0.80, stroke: 3.7, hw: 3.4, hh: 2.1, rx: 5.4 },
  48: { scale: 0.75, stroke: 3.5, hw: 3.2, hh: 2.0, rx: 5.6 },
  128: { scale: 0.72, stroke: 3.3, hw: 3.2, hh: 2.0, rx: 5.6 }
};

function mark({ scale, stroke, hw, hh, rx }) {
  const cx = (3.6 - stroke / 2 + 18.6 + hw) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
    <defs><linearGradient id="t" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#94B2FF"/><stop offset="1" stop-color="#5081FF"/></linearGradient></defs>
    <rect width="24" height="24" rx="${rx}" fill="url(#t)"/>
    <g transform="translate(12 12) scale(${scale}) translate(${-cx} -12)">
      <path d="M17.6 7.4 10.6 3.4 3.6 7.4 3.6 16.6 10.6 20.6 17.6 16.6" fill="none" stroke="#fff"
            stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M18.6 ${12 - hh} ${18.6 + hw} 12 18.6 ${12 + hh} ${18.6 - hw} 12Z" fill="#fff"/>
    </g></svg>`;
}

const SIZES = [16, 32, 48, 128];
const outDir = path.join(root, 'icons');
fs.mkdirSync(outDir, { recursive: true });
const html = `<!DOCTYPE html><meta charset="utf-8"><style>
  html,body{margin:0;background:transparent}
  .box{display:inline-block;line-height:0}
  .box svg{display:block;width:100%;height:100%}
  ${SIZES.map((s) => `.s${s}{width:${s}px;height:${s}px}`).join('')}
</style>${SIZES.map((s) => `<div class="box s${s}" data-s="${s}">${mark(TUNE[s])}</div>`).join('')}`;
const file = path.join(profile, 'icon.html');
fs.writeFileSync(file, html);

const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--window-size=400,300', 'about:blank'], { stdio: 'ignore' });

let ws;
try {
  let ver = null;
  for (let i = 0; i < 60 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch (e) { await sleep(400); } }
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pend = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(JSON.stringify(d.error))) : p.res(d.result); } };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const evaluate = async (sessionId, expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };
  const { targetId } = await send('Target.createTarget', { url: 'file:///' + file.replace(/\\/g, '/') });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: 400, height: 300, deviceScaleFactor: 1, mobile: false }, sessionId);
  await sleep(900);
  const boxes = await evaluate(sessionId, `[...document.querySelectorAll('.box')].map(b=>{const r=b.getBoundingClientRect();return {s:+b.dataset.s,x:r.x,y:r.y,w:r.width,h:r.height}})`);
  for (const b of boxes) {
    const r = await send('Page.captureScreenshot', {
      format: 'png', omitBackground: true, captureBeyondViewport: true,
      clip: { x: b.x, y: b.y, width: b.w, height: b.h, scale: 1 }
    }, sessionId);
    fs.writeFileSync(path.join(outDir, 'icon' + b.s + '.png'), Buffer.from(r.data, 'base64'));
    console.log('icon' + b.s + '.png written');
  }
  await send('Target.closeTarget', { targetId });

  const url = (s) => 'file:///' + path.join(outDir, 'icon' + s + '.png').replace(/\\/g, '/');
  const zoom = `<!DOCTYPE html><meta charset="utf-8"><style>
    body{margin:0;padding:16px;background:#2b2d33;font:11px system-ui;color:#cfd3dc}
    .r{display:flex;align-items:flex-end;gap:18px;margin-bottom:16px}
    .c{display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px;border-radius:10px}
    .d{background:#23252b}.l{background:#eef0f5}
    img{image-rendering:pixelated}
  </style>${['d', 'l'].map((k) => `<div class="r">${SIZES.map((s) =>
    `<div class="c ${k}"><img width="${s * 6}" height="${s * 6}" src="${url(s)}"><span>${s}px ×6</span></div>`).join('')}</div>`).join('')}</body>`;
  const zfile = path.join(profile, 'zoom.html');
  fs.writeFileSync(zfile, zoom);
  const t2 = await send('Target.createTarget', { url: 'file:///' + zfile.replace(/\\/g, '/') });
  const s2 = (await send('Target.attachToTarget', { targetId: t2.targetId, flatten: true })).sessionId;
  await send('Page.enable', {}, s2);
  await send('Emulation.setDeviceMetricsOverride', { width: 1240, height: 900, deviceScaleFactor: 1, mobile: false }, s2);
  await sleep(900);
  const zr = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, s2);
  fs.writeFileSync(path.join(root, 'tools', 'shots', 'icons-zoom.png'), Buffer.from(zr.data, 'base64'));
  console.log('tools/shots/icons-zoom.png written');
  await send('Target.closeTarget', { targetId: t2.targetId });
} finally {
  if (ws) ws.close();
  chrome.kill('SIGKILL');
}
