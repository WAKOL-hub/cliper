/* Открывает сохранённые рипы настоящим загрузчиком (three.js GLTFLoader) и говорит, живые они или нет. */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.WR_CHROME || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = process.env.WR_DIR || path.join(root, 'tools', 'shots', 'out');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-glb-'));
const PORT = 9880 + Math.floor(Math.random() * 90);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.(glb|gltf|obj|usdz|zip|stl)$/i.test(f)) : [];
if (!files.length) { console.log('no rip files in', dir); process.exit(0); }

const VIEWER = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#1b1c20}canvas{display:block}</style>
<script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.160.0/build/three.module.js","three/addons/":"https://unpkg.com/three@0.160.0/examples/jsm/"}}</script>
<script type="module">
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
window.__load = async (name) => {
  const url = '/' + encodeURIComponent(name);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(640, 480);
  document.body.innerHTML = '';
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 1.4));
  const cam = new THREE.PerspectiveCamera(45, 4 / 3, 0.01, 5000);
  const out = { name };
  try {
    if (name.endsWith('.obj')) {
      // OBJLoader сам не подхватывает mtllib — тащем три.js требует загрузить его отдельно
      const loader = new OBJLoader();
      const text = await (await fetch(url)).text();
      const mtl = (text.match(/^mtllib[ \\t]+([^\\r\\n]+)/m) || [])[1];
      if (mtl) {
        const base = url.slice(0, url.lastIndexOf('/') + 1);
        const materials = await new MTLLoader().loadAsync(base + mtl.trim());
        loader.setMaterials(materials);
      }
      scene.add(loader.parse(text));
      out.kind = 'obj';
      out.mtl = mtl ? mtl.trim() : null;
    } else {
      const gltf = await new GLTFLoader().loadAsync(url);
      scene.add(gltf.scene);
      out.kind = 'glb';
      out.animations = (gltf.animations || []).length;
      out.extras = !!gltf.userData;
    }
    const box = new THREE.Box3().setFromObject(scene);
    const size = box.getSize(new THREE.Vector3());
    let meshes = 0, verts = 0, tris = 0, mats = new Set(), texes = 0;
    scene.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      meshes++;
      const g = o.geometry;
      verts += g.attributes.position ? g.attributes.position.count : 0;
      tris += g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0);
      if (o.material) { mats.add(o.material.uuid); if (o.material.map) texes++; }
    });
    Object.assign(out, { meshes, verts, tris, materials: mats.size, textured: texes,
      bbox: [size.x, size.y, size.z].map((n) => +n.toFixed(3)), finite: Number.isFinite(size.x + size.y + size.z) });
    const c = box.getCenter(new THREE.Vector3());
    const d = Math.max(size.length(), 0.001);
    cam.position.set(c.x + d, c.y + d * 0.6, c.z + d);
    cam.lookAt(c);
    const litPixels = () => {
      const gl = renderer.getContext();
      const px = new Uint8Array(640 * 480 * 4);
      gl.readPixels(0, 0, 640, 480, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let lit = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] > 40) lit++;
      return lit;
    };
    renderer.render(scene, cam);
    out.pixels = litPixels();
    const dump = [];
    scene.traverse((o) => {
      if (!o.isMesh) return;
      const m = o.material || {};
      dump.push({ n: o.name, t: m.type, vis: m.visible, op: m.opacity, tr: m.transparent, side: m.side,
        kd: m.color && m.color.toArray().map((x) => +x.toFixed(2)), rough: m.roughness, metal: m.metalness,
        map: m.map ? (m.map.image ? 'img' : 'pending') : null });
    });
    out.mats = dump;
    // по одному объекту: «пустой» кадр означает, что меш не виден ни в одном просмотрщике (срезан или схлопнут)
    const parts = [];
    const list = [];
    scene.traverse((o) => { if (o.isMesh) list.push(o); });
    if (list.length > 1 && list.length <= 12) {
      for (const o of list) {
        list.forEach((x) => { x.visible = x === o; });
        renderer.render(scene, cam);
        parts.push({ name: o.name, px: litPixels(), side: o.material && o.material.side });
      }
      list.forEach((x) => { x.visible = true; });
      out.parts = parts;
      out.empty = parts.filter((p) => !p.px).map((p) => p.name);
    }
  } catch (e) {
    out.error = String(e && e.message || e).slice(0, 200);
  }
  return out;
};
window.__ready = true;
</script>`;

const server = http.createServer((req, res) => {
  const p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/' || p === '/viewer.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(VIEWER); return; }
  const f = path.join(dir, p.replace(/^\/+/, ''));
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Access-Control-Allow-Origin': '*' });
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(PORT + 1, '127.0.0.1', r));

const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=700,540', 'about:blank'], { stdio: 'ignore' });

let code = 0;
try {
  let ver = null;
  for (let i = 0; i < 60 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch (e) { await sleep(400); } }
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pend = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method) return; const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(JSON.stringify(d.error))) : p.res(d.result); };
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
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT + 1}/viewer.html` }, s);
  for (let i = 0; i < 60; i++) { if (await evaluate(s, '!!window.__ready').catch(() => false)) break; await sleep(500); }
  for (const f of files) {
    const r = await evaluate(s, `window.__load(${JSON.stringify(f)})`);
    console.log('rip:', JSON.stringify(r));
    if (r.error || !r.meshes || !r.finite || !r.pixels || (r.empty || []).length) code = 1;
  }
} catch (e) {
  console.log('verify failed:', String(e.message).slice(0, 300));
  code = 1;
} finally {
  chrome.kill();
  server.close();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4 }); } catch (e) { /* профиль ещё держат процессы браузера */ }
}
process.exit(code);
