/* Репро CESIUM-артефакта: модель (1.6M тр.) + фоновая плоскость «фон» с нормаллями,
 * как в просмотрщике Meshy (raw-webgl.html), но с реальной текстурой с подписанными квадрантами. */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.WR_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const extPath = process.env.WR_EXT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const testDir = path.join(extPath, 'test');
const outDir = process.env.WR_OUT || path.join(extPath, 'tools', 'shots', 'uvcheck');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-uv-'));
const CDP_PORT = 9900 + Math.floor(Math.random() * 90), HTTP_PORT = CDP_PORT + 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(outDir, { recursive: true });

const server = http.createServer((req, res) => {
  const f = path.join(testDir, decodeURIComponent(req.url.split('?')[0]));
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript' });
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(HTTP_PORT, '127.0.0.1', r));

const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=1440,900',
  '--load-extension=' + extPath, '--disable-extensions-except=' + extPath, 'about:blank'
], { stdio: 'ignore' });

let ws;
try {
  let ver = null;
  for (let i = 0; i < 60 && !ver; i++) {
    try { ver = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); } catch (e) { await sleep(500); }
  }
  if (!ver) throw new Error('no DevTools endpoint');

  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if (p) d.error ? p.rej(new Error(p.method + ': ' + JSON.stringify(d.error))) : p.res(d.result);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, { res, rej, method });
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  const evaluate = async (sessionId, expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };

  let sw = null;
  const isOurs = async (t) => {
    try {
      const s = (await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId;
      const name = await evaluate(s, 'chrome.runtime.getManifest().name');
      if (name === 'CLIPER — 3D ripper') { sw = { sessionId: s }; return true; }
      await send('Target.detachFromTarget', { sessionId: s });
    } catch (e) { /* not ours */ }
    return false;
  };
  for (let i = 0; i < 30 && !sw; i++) {
    const { targetInfos } = await send('Target.getTargets');
    for (const t of targetInfos) {
      if (t.type === 'service_worker' && t.url.startsWith('chrome-extension://') && await isOurs(t)) break;
    }
    if (!sw) await sleep(500);
  }
  if (!sw) throw new Error('service worker not found — extension blocked?');

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const s = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await send('Runtime.enable', {}, s);
  await send('Page.enable', {}, s);
  await send('Page.navigate', { url: `http://127.0.0.1:${HTTP_PORT}/atlas-uv.html` }, s);
  await send('Page.bringToFront', {}, s).catch(() => {});
  for (let i = 0; i < 80; i++) {
    try { if (await evaluate(s, 'window.__testReady === true')) break; } catch (e) { /* nav */ }
    await sleep(500);
  }
  await sleep(1500);

  const result = await evaluate(s, `(async () => {
    const canvas = document.querySelector('canvas');
    const meshes = await window.__wr.getMeshes(canvas);
    const files = await window.__wr.export(meshes, 'glb', {});
    const buf = new Uint8Array(await files[0].blob.arrayBuffer());
    const dv = new DataView(buf.buffer);
    const jl = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(buf.slice(20, 20 + jl)));
    const bin = 28 + jl;
    const summary = json.meshes.map((m, i) => {
      const pr = m.primitives[0];
      const acc = (idx) => {
        const a = json.accessors[idx], bv = json.bufferViews[a.bufferView];
        const base = bin + bv.byteOffset;
        const c = a.type === 'VEC2' ? 2 : 3;
        const stride = bv.byteStride || c * 4;
        const uniq = new Set();
        let lo = [1e9, 1e9], hi = [-1e9, -1e9];
        for (let k = 0; k < a.count; k++) {
          const u = dv.getFloat32(base + k * stride, true), v = dv.getFloat32(base + k * stride + 4, true);
          uniq.add(u.toFixed(4) + ',' + v.toFixed(4));
          lo[0] = Math.min(lo[0], u); lo[1] = Math.min(lo[1], v);
          hi[0] = Math.max(hi[0], u); hi[1] = Math.max(hi[1], v);
        }
        return { uniq: uniq.size, lo, hi };
      };
      return {
        mesh: m.name, tris: (json.accessors[pr.indices || pr.attributes.POSITION].count) / 3,
        attrs: Object.keys(pr.attributes).join('/'), mat: pr.material,
        map: json.materials[pr.material] && json.materials[pr.material].pbrMetallicRoughness.baseColorTexture ? 'yes' : 'no',
        uv: pr.attributes.TEXCOORD_0 !== undefined ? acc(pr.attributes.TEXCOORD_0) : null
      };
    });
    return { count: meshes.length, summary };
  })()`);

  console.log(JSON.stringify(result, null, 1));
  fs.writeFileSync(path.join(outDir, 'uvcheck-result.json'), JSON.stringify(result, null, 1));
  const png = await send('Page.captureScreenshot', { format: 'png' }, s);
  fs.writeFileSync(path.join(outDir, 'uvcheck-scene.png'), Buffer.from(png.data, 'base64'));
} catch (e) {
  console.error('FAIL:', String(e.message).slice(0, 300));
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch (e) { /* ignore */ }
  chrome.kill();
  server.close();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4 }); } catch (e) { /* ignore */ }
}