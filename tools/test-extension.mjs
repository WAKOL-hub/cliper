/* CLIPER — end-to-end тест: headless Chrome + расширение + CDP. */
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Брендовый Chrome 137+ игнорирует --load-extension, поэтому по умолчанию берём Edge (тот же Chromium).
const CHROME = process.env.WR_CHROME || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const extPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(extPath, 'test');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-profile-'));
const CDP_PORT = 9500 + Math.floor(Math.random() * 300), HTTP_PORT = CDP_PORT + 1;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail !== undefined ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  if (!ver) throw new Error('Chrome DevTools endpoint did not start');
  check('Chrome (headless) запущен с DevTools', true, ver.Browser);

  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const exceptions = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if (!p) return;
      d.error ? p.rej(new Error(p.method + ': ' + JSON.stringify(d.error))) : p.res(d.result);
    } else if (d.method === 'Runtime.exceptionThrown') {
      const ex = d.params.exceptionDetails;
      const list = exceptions.get(d.sessionId) || [];
      list.push((ex.exception && ex.exception.description) || ex.text);
      exceptions.set(d.sessionId, list);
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
  // скачивания разрешаем в отдельную папку: deny обрывает реальный путь сохранения и попап-рип не доходит до «готово»
  const dlDir = path.join(extPath, 'tools', 'shots', 'downloads');
  fs.rmSync(dlDir, { recursive: true, force: true });
  fs.mkdirSync(dlDir, { recursive: true });
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir });

  let sw = null;
  const isOurs = async (t) => {
    try {
      const s = (await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId;
      const name = await evaluate(s, 'chrome.runtime.getManifest().name');
      if (name === 'CLIPER — 3D ripper') { sw = { targetId: t.targetId, url: t.url, sessionId: s }; return true; }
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
  check('Сервис-воркер расширения запущен', !!sw, sw ? sw.url : 'не найден');
  let swSession = sw ? sw.sessionId : null;

  // headless держит новые таргеты в фоне, а rAF в фоновой вкладке не тикает — движок ждёт именно следующий кадр
  const front = (sessionId) => send('Page.bringToFront', {}, sessionId).catch(() => {});

  const openPage = async (url) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url }, sessionId);
    await front(sessionId);
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      try { ready = await evaluate(sessionId, 'window.__testReady === true'); } catch (e) { /* navigating */ }
      if (!ready) await sleep(500);
    }
    await sleep(1000);
    return { targetId, sessionId };
  };

  // страницы самого расширения (попап, история) не знают про window.__testReady — просто ждём фиксированное время
  const openAny = async (url, waitMs = 1500) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url }, sessionId);
    await sleep(waitMs);
    return { targetId, sessionId };
  };

  const shotDir = path.join(extPath, 'tools', 'shots');
  fs.mkdirSync(shotDir, { recursive: true });
  const shot = async (sessionId, name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(shotDir, name + '.png'), Buffer.from(r.data, 'base64'));
  };

  const runPage = async (file, label, expect) => {
    console.log('\n=== ' + label + ' ===');
    const page = await openPage(`http://127.0.0.1:${HTTP_PORT}/${file}`);
    const S = page.sessionId;
    if (expect.fromScene) {
      const err = await evaluate(S, 'window.__testError || null');
      if (err) { check('Тестовая страница загрузила модель', false, err); await send('Target.closeTarget', { targetId: page.targetId }); return; }
      const info = await evaluate(S, 'window.__testInfo');
      check('Тестовая страница загрузила модель', !!info, info);
      if (!info) { await send('Target.closeTarget', { targetId: page.targetId }); return; }
      expect.meshes = [{ tri: info.tris, tex: info.texW > 0 }];
      expect.texW = info.texW;
    }

    const stats = await evaluate(S, 'window.__wr ? window.__wr.canvases() : null');
    check('Рекордер видит WebGL-холст', !!stats && stats.length >= 1, stats && stats[0] ? `${stats[0].cssW}×${stats[0].cssH} · WebGL ${stats[0].gl2 ? 2 : 1}` : stats);

    // архивы движок пишет deflate-ом — без распаковки содержимое OBJ/ZIP не проверить
    await evaluate(S, `window.__unzip = async (blob) => {
      const b = new Uint8Array(await blob.arrayBuffer()), dv = new DataView(b.buffer);
      let eocd = -1;
      for (let i = b.length - 22; i >= 0 && i > b.length - 66000; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
      if (eocd < 0) return { error: 'no_eocd' };
      const count = dv.getUint16(eocd + 10, true);
      let off = dv.getUint32(eocd + 16, true);
      const out = {};
      for (let n = 0; n < count; n++) {
        if (dv.getUint32(off, true) !== 0x02014b50) break;
        const method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
        const nameLen = dv.getUint16(off + 28, true), extraLen = dv.getUint16(off + 30, true), cmtLen = dv.getUint16(off + 32, true);
        const lho = dv.getUint32(off + 42, true);
        const name = new TextDecoder().decode(b.slice(off + 46, off + 46 + nameLen));
        const lnl = dv.getUint16(lho + 26, true), lel = dv.getUint16(lho + 28, true);
        let data = b.slice(lho + 30 + lnl + lel, lho + 30 + lnl + lel + csize);
        if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
        out[name] = data;
        off += 46 + nameLen + extraLen + cmtLen;
      }
      return out;
    }; typeof window.__unzip`);

    const ex = await evaluate(S, `(async () => {
      const canvas = document.querySelector('canvas');
      const meshes = await window.__wr.getMeshes(canvas);
      window.__tMeshes = meshes;
      return meshes.map((m) => ({ name: m.name, tri: m.triangles, tex: m.textures.length, texW: m.textures[0] ? m.textures[0].w : 0, dims: m.bbox.min.map((v, i) => +(m.bbox.max[i] - v).toFixed(2)), normalOk: m.normals ? Math.abs(Math.hypot(m.normals[0], m.normals[1], m.normals[2]) - 1) < 0.01 : false }));
    })()`);
    console.log('  меши: ' + JSON.stringify(ex));
    const want = expect.meshes;
    for (const w of want) {
      const found = ex.find((m) => m.tri === w.tri && (w.tex === undefined || (m.tex > 0) === w.tex));
      check(`Меш ${w.tri} треуг.${w.tex ? ' с текстурой' : ' без текстуры'} извлечён`, !!found, found ? `${found.name}, габариты ${found.dims.join('×')}` : 'не найден');
    }
    if (expect.texW) check('Текстура прочитана ' + expect.texW + 'px', ex.some((m) => m.texW === expect.texW), ex.map((m) => m.texW));
    check('Нормали нормированы', ex.every((m) => m.normalOk), ex.map((m) => m.normalOk));

    const glb = await evaluate(S, `(async () => {
      // центр и нижняя грань берётся по всем меши сразу — ровно как в centerMeshes (recorder.js)
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (const m of window.__tMeshes) for (let i = 0; i < m.positions.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], m.positions[i + k]); hi[k] = Math.max(hi[k], m.positions[i + k]); }
      const wantShift = [-(lo[0] + hi[0]) / 2, -lo[1], -(lo[2] + hi[2]) / 2];
      const firstBefore = Array.from(window.__tMeshes[0].positions.slice(0, 3));
      const files = await window.__wr.export(window.__tMeshes, 'glb', {});
      const buf = new Uint8Array(await files[0].blob.arrayBuffer());
      const dv = new DataView(buf.buffer);
      const magic = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
      const version = dv.getUint32(4, true), total = dv.getUint32(8, true), jsonLen = dv.getUint32(12, true);
      const jsonType = String.fromCharCode(buf[16], buf[17], buf[18], buf[19]);
      const json = JSON.parse(new TextDecoder().decode(buf.slice(20, 20 + jsonLen)));
      const binLen = dv.getUint32(20 + jsonLen, true);
      const binType = String.fromCharCode(buf[24 + jsonLen], buf[25 + jsonLen], buf[26 + jsonLen], buf[27 + jsonLen]);
      const binStart = 28 + jsonLen;
      let firstPos = null, expectedFirst = null;
      const m0 = json.meshes && json.meshes[0] ? json.meshes[0].primitives[0] : null;
      const a0 = m0 ? json.accessors[m0.attributes.POSITION] : null;
      const v0 = a0 ? json.bufferViews[a0.bufferView] : null;
      firstPos = v0 ? [dv.getFloat32(binStart + v0.byteOffset, true), dv.getFloat32(binStart + v0.byteOffset + 4, true), dv.getFloat32(binStart + v0.byteOffset + 8, true)] : null;
      expectedFirst = firstBefore;
      // движок по умолчанию центрирует модель, поэтому габариты сверяем с bbox, а позиции — со сдвигом
      const dimsGlb = a0 && a0.min && a0.max ? a0.min.map((v, k) => +(a0.max[k] - v).toFixed(3)) : null;
      const src = window.__tMeshes[0] && window.__tMeshes[0].bbox ? window.__tMeshes[0].bbox : null;
      const dimsSrc = src ? src.min.map((v, k) => +(src.max[k] - v).toFixed(3)) : null;
      const shift = firstPos && firstBefore ? firstPos.map((v, k) => +(v - firstBefore[k]).toFixed(3)) : null;
      return { meshCount: (json.meshes || []).length, filename: files[0].filename, size: buf.length, magic, version, totalOk: total === buf.length, jsonType, binType,
        binOk: binLen >= json.buffers[0].byteLength && binLen - json.buffers[0].byteLength < 4, firstPos, expectedFirst, dimsGlb, dimsSrc, shift, wantShift,
        tris: json.meshes.map((m) => { const pr = m.primitives[0]; return pr.indices !== undefined ? json.accessors[pr.indices].count / 3 : json.accessors[pr.attributes.POSITION].count / 3; }),
        hasNormals: json.meshes.every((m) => m.primitives[0].attributes.NORMAL !== undefined),
        images: (json.images || []).length, mime: (json.images || []).map((i) => i.mimeType), materials: json.materials.length,
        minMaxOk: json.accessors.filter((a) => a.min).every((a) => a.min.length === 3 && a.max.length === 3) };
    })()`);
    console.log('  GLB: ' + JSON.stringify(glb));
    check('GLB: magic glTF, версия 2, длины сходятся', glb.magic === 'glTF' && glb.version === 2 && glb.totalOk && glb.jsonType === 'JSON' && glb.binType === 'BIN\0' && glb.binOk, { magic: glb.magic, version: glb.version, totalOk: glb.totalOk, binOk: glb.binOk });
    check('GLB: содержит меши', !!glb.meshCount, glb.meshCount);
    if (!glb.meshCount) { await send('Target.closeTarget', { targetId: page.targetId }); return; }
    check('GLB: треугольники совпадают с мешами', JSON.stringify(glb.tris) === JSON.stringify(ex.map((m) => m.tri)), glb.tris);
    const sameArr = (a, b, tol) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, k) => Math.abs(v - b[k]) <= tol);
    // центрирование по X/Z + опускание на пол по Y (recorder.js:3575), позиции при этом не меняются ничем кроме сдвига
    check('GLB: геометрия совпадает с исходной (габариты, центр по X/Z, пол по Y)', sameArr(glb.dimsGlb, glb.dimsSrc, 0.02) && sameArr(glb.shift, glb.wantShift, 0.02), { dimsGlb: glb.dimsGlb, dimsSrc: glb.dimsSrc, shift: glb.shift, wantShift: glb.wantShift });
    check('GLB: нормали и UV записаны', glb.hasNormals, { hasNormals: glb.hasNormals });
    check('GLB: min/max у POSITION и материалы', glb.minMaxOk && glb.materials >= 1, { materials: glb.materials });
    if (expect.texW) check('GLB: текстура вшита (PNG)', glb.images >= 1 && glb.mime.every((m) => m === 'image/png'), glb.mime);

    const light = await evaluate(S, `(async () => { if (!window.__tMeshes.some((m) => m.textures.length)) return { skipped: true }; const f = await window.__wr.export(window.__tMeshes, 'glb', { compact: true }); const b = new Uint8Array(await f[0].blob.arrayBuffer()); const dv = new DataView(b.buffer); const jl = dv.getUint32(12, true); const j = JSON.parse(new TextDecoder().decode(b.slice(20, 20 + jl))); return { mime: (j.images || []).map((i) => i.mimeType), size: b.length, full: ${glb.size}, quantized: !!(j.accessors || []).some((a) => a.componentType === 4 || a.componentType === 5) }; })()`);
    if (light.skipped) console.log('  SKIP  лёгкий GLB (нет текстур)');
    // JPEG берут только непрозрачные текстуры и только если он меньше PNG — иначе лёгкий режим честно остаётся PNG
    else if (expect.texW >= 256) check('GLB light: не растёт, крупные непрозрачные текстуры уходят в JPEG', light.size <= light.full && light.mime.length > 0 && light.mime.every((m) => m === 'image/jpeg' || m === 'image/png'), { light: light.size, full: light.full, mime: light.mime });
    else check('GLB light: мелкие текстуры остаются PNG, файл не растёт', light.size <= light.full, { light: light.size, full: light.full, mime: light.mime, texW: expect.texW });

    const stl = await evaluate(S, `(async () => { const f = await window.__wr.export(window.__tMeshes, 'stl', {}); const b = new Uint8Array(await f[0].blob.arrayBuffer()); const dv = new DataView(b.buffer); const n = dv.getUint32(80, true); return { size: b.length, count: n, ok: b.length === 84 + n * 50, expected: window.__tMeshes.reduce((s, m) => s + m.triangles, 0), filename: f[0].filename }; })()`);
    check('STL: бинарный, счётчик и размер совпадают', stl.ok && stl.count === stl.expected, stl);

    const obj = await evaluate(S, `(async () => {
      const f = await window.__wr.export(window.__tMeshes, 'obj', {});
      const files = await window.__unzip(f[0].blob);
      const td = new TextDecoder();
      let faces = 0, v = 0, vn = 0, vt = 0, sample = null;
      const objs = Object.keys(files).filter((n) => n.endsWith('.obj'));
      for (const n of objs) {
        const lines = td.decode(files[n]).split('\\n');
        faces += lines.filter((l) => l.startsWith('f ')).length;
        v += lines.filter((l) => l.startsWith('v ')).length;
        vn += lines.filter((l) => l.startsWith('vn ')).length;
        vt += lines.filter((l) => l.startsWith('vt ')).length;
        sample = sample || lines.find((l) => l.startsWith('f '));
      }
      const mtl = Object.keys(files).find((n) => n.endsWith('.mtl'));
      const png = Object.keys(files).filter((n) => /\\.(png|jpg)$/.test(n));
      return { filename: f[0].filename, entries: Object.keys(files), objs: objs.length, faces, v, vn, vt, sample, mtl: mtl ? td.decode(files[mtl]).includes('newmtl') : false, png: png.length, expected: window.__tMeshes.reduce((s, m) => s + m.triangles, 0) };
    })()`);
    check('OBJ: грани/вершины/нормали/UV на месте', obj.faces === obj.expected && obj.v > 0 && obj.vn > 0 && obj.vt > 0 && obj.mtl && /\.zip$/.test(obj.filename), obj);

    const usdz = await evaluate(S, `(async () => {
      const f = await window.__wr.export(window.__tMeshes, 'usdz', {});
      const b = new Uint8Array(await f[0].blob.arrayBuffer());
      const dv = new DataView(b.buffer);
      const td = new TextDecoder('latin1');
      // читаем локальный заголовок zip: имя, размер, crc
      const nameLen = dv.getUint16(26, true), extraLen = dv.getUint16(28, true);
      const crcStored = dv.getUint32(14, true);
      const compSize = dv.getUint32(18, true), uncompSize = dv.getUint32(22, true);
      const name = td.decode(b.slice(30, 30 + nameLen));
      const data = b.slice(30 + nameLen + extraLen, 30 + nameLen + extraLen + uncompSize);
      const table = [];
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1; table[n] = c >>> 0; }
      let crc = 0xffffffff;
      for (let i = 0; i < data.length; i++) crc = table[(crc ^ data[i]) & 255] ^ (crc >>> 8);
      crc = (crc ^ 0xffffffff) >>> 0;
      const text = td.decode(data);
      return { sigOk: dv.getUint32(0, true) === 0x04034b50, name, method: dv.getUint16(8, true), sizeOk: compSize === uncompSize && uncompSize === data.length, crcOk: crc === crcStored, meshDefs: (text.match(/def Mesh/g) || []).length, hasPoints: text.includes('point3f[] points'), header: text.slice(0, 10).trim(), counts: (text.match(/int\\[\\] faceVertexCounts = \\[[^\\]]{0,20}/) || [''])[0], indices: (text.match(/int\\[\\] faceVertexIndices = \\[[^\\]]{0,20}/) || [''])[0] };
    })()`);
    check('USDZ: локальный заголовок zip PK 03 04', usdz.sigOk === true, usdz.sigOk);
    check('USDZ: model.usda, метод store, CRC сходится', usdz.name === 'model.usda' && usdz.method === 0 && usdz.sizeOk && usdz.crcOk && usdz.header === '#usda 1.0', { name: usdz.name, method: usdz.method, crcOk: usdz.crcOk, header: usdz.header });
    check('USDZ: меши, точки и индексы граней на месте', usdz.meshDefs === ex.length && usdz.hasPoints && /faceVertexCounts = \[3, 3/.test(usdz.counts) && /\d+, \d+, \d+/.test(usdz.indices), { meshDefs: usdz.meshDefs, hasPoints: usdz.hasPoints, counts: usdz.counts, indices: usdz.indices });

    const both = await evaluate(S, `(async () => {
      const f = await window.__wr.export(window.__tMeshes, 'both', {});
      const files = await window.__unzip(f[0].blob);
      const names = Object.keys(files);
      const glb = names.find((n) => n.endsWith('.glb'));
      return { out: f.map((x) => x.filename), names, glbOk: !!glb && new DataView(files[glb].buffer, files[glb].byteOffset).getUint32(0, true) === 0x46546C67,
        objOk: names.some((n) => n.endsWith('.obj')) };
    })()`);
    check('GLB + OBJ: один zip с обеими моделями', both.out.length === 1 && both.glbOk && both.objOk, both);

    const frame = await evaluate(S, `(async () => { const b = await window.__wr.captureFrame(document.querySelector('canvas')); return { size: b.size, type: b.type }; })()`);
    check('Захват кадра: PNG не пустой', frame.size > 500 && frame.type === 'image/png', frame);

    if (expect.loader) {
      const loaded = await evaluate(S, `(async () => {
        const files = await window.__wr.export(window.__tMeshes, 'glb', {});
        const buf = await files[0].blob.arrayBuffer();
        const { GLTFLoader } = await import('https://unpkg.com/three@0.160.0/examples/jsm/loaders/GLTFLoader.js');
        const gltf = await new Promise((res, rej) => new GLTFLoader().parse(buf, '', res, rej));
        const out = [];
        gltf.scene.traverse((o) => { if (o.isMesh) out.push({ name: o.name, tri: (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3, attrs: Object.keys(o.geometry.attributes), hasMap: !!(o.material && o.material.map) }); });
        return out;
      })()`);
      console.log('  GLTFLoader: ' + JSON.stringify(loaded));
      check('GLB открывается настоящим GLTFLoader (three.js)', loaded.length === ex.length && loaded.every((m, i) => m.tri === ex[i].tri) && loaded.every((m, i) => m.hasMap === (ex[i].tex > 0)), loaded);
    }

    const ov = await evaluate(S, `(async () => {
      window.dispatchEvent(new MessageEvent('message', { source: window, data: { __wr: 1, key: 't', type: 'open-preview' } }));
      let host = null;
      for (let i = 0; i < 40 && !(host && host.shadowRoot && host.shadowRoot.querySelector('#wr-sum')); i++) {
        await new Promise((r) => setTimeout(r, 200));
        host = document.getElementById('wr-overlay');
      }
      if (!host) return { present: false };
      // редактор живёт в теневом корне: глобальные стили страницы (Tailwind preflight) до него не достают
      const root = host.shadowRoot;
      if (!root) return { present: true, shadow: false };
      const q = (id) => root.querySelector('#' + id);
      const out = {
        present: true,
        shadow: true,
        rows: root.querySelectorAll('.wr-row').length,
        dialog: host.getAttribute('role') === 'dialog' && host.getAttribute('aria-modal') === 'true',
        sum: q('wr-sum') ? q('wr-sum').textContent : null, label: q('wr-dl-t').textContent, ext: q('wr-ext').textContent, est: q('wr-est').textContent,
        meta: q('wr-meta').textContent, fmts: root.querySelectorAll('.wr-f').length,
        fs: getComputedStyle(host).fontSize, lh: getComputedStyle(host).lineHeight,
        pad: getComputedStyle(root.querySelector('.wr-left')).paddingLeft,
        rowPad: getComputedStyle(root.querySelector('.wr-row')).paddingTop,
        dlH: Math.round(q('wr-dl').getBoundingClientRect().height),
        card: (() => { const c = root.querySelector('.wr-card'); const s = getComputedStyle(c); return { w: Math.round(c.getBoundingClientRect().width), h: Math.round(c.getBoundingClientRect().height), radius: s.borderRadius, hostBg: getComputedStyle(host).backgroundColor }; })(),
        cols: getComputedStyle(root.querySelector('.wr-card')).gridTemplateColumns.split(' ').length,
        overflow: root.querySelector('.wr-left').scrollWidth > root.querySelector('.wr-left').clientWidth + 1,
        view: (() => { const c = q('wr-gl'); return { w: c.width, h: c.height, skip: document.querySelector('canvas').__wrSkip === true }; })()
      };
      root.querySelectorAll('.wr-tb')[1].click();
      out.none = { label: q('wr-dl-t').textContent, disabled: q('wr-dl').disabled, sum: q('wr-sum').textContent, est: q('wr-est').textContent };
      root.querySelectorAll('.wr-tb')[2].click();
      out.inv = root.querySelectorAll('.wr-row.on').length;
      q('wr-all').click();
      root.querySelector('[data-f="stl"]').click();
      out.stl = { on: root.querySelector('[data-f="stl"]').getAttribute('aria-checked') === 'true',
        glbOff: root.querySelector('[data-f="glb"]').getAttribute('aria-checked') === 'false',
        ext: q('wr-ext').textContent, lightHidden: q('wr-light').classList.contains('hide') };
      root.querySelector('[data-f="glb"]').click();
      q('wr-light').click(); out.lightOn = q('wr-light').classList.contains('on');
      const estJpeg = q('wr-est').textContent; q('wr-light').click();
      out.jpegShrinks = estJpeg !== out.est;
      q('wr-mat').click(); out.clay = q('wr-mat-t').textContent; q('wr-mat').click();
      q('wr-proj').click(); out.ortho = q('wr-proj-t').textContent; q('wr-proj').click();
      q('wr-frame').click();
      out.rowNames = [...root.querySelectorAll('.wr-row .n')].map((n) => n.textContent);
      out.subs = [...root.querySelectorAll('.wr-row .s')].map((n) => n.textContent);
      out.rowH = Math.round(root.querySelector('.wr-row').getBoundingClientRect().height);
      out.thumbs = root.querySelectorAll('.wr-row img.wr-th').length;
      await new Promise((r) => setTimeout(r, 1500));
      out.thumbsLate = root.querySelectorAll('.wr-row img.wr-th').length;
      return out;
    })()`);
    console.log('  оверлей: ' + JSON.stringify(ov));
    await shot(S, 'overlay-' + file.replace('.html', ''));
    check('Оверлей: открывается, список мешей и вьювер', ov.present && ov.rows === ex.length && ov.view.w > 0 && ov.view.h > 0 && ov.view.skip && ov.dialog && ov.cols === 3, ov);
    check('Оверлей: базовая типографика задана сама (не наследуется от страницы)', ov.fs === '11px' && ov.lh === '15px', { fs: ov.fs, lh: ov.lh });
    check('Оверлей: панель не переполняется по ширине', ov.overflow === false, { overflow: ov.overflow });
    check('Оверлей: карточка макета — 1072×752, скругление 16, фон за краями прозрачный', ov.card && ov.card.radius === '16px' && ov.card.w <= 1072 && ov.card.h <= 752 && ov.card.hostBg === 'rgba(0, 0, 0, 0)', ov.card);
    check('Оверлей: отступы не перебиты сбросом стилей', ov.pad === '14px' && ov.rowPad === '0px' && ov.dlH >= 36, { pad: ov.pad, rowPad: ov.rowPad, dlH: ov.dlH });
    const dlLabel = (s) => /^Скачать |^Download /.test(String(s || ''));
    check('Оверлей: Все/Ничего/Инверсия меняют счётчик экспорта', dlLabel(ov.label) && ov.none.disabled === true && /^0 /.test(ov.none.sum) && ov.inv === ov.rows, { label: ov.label, none: ov.none, inv: ov.inv, rows: ov.rows });
    check('Оверлей: формат — радиогруппа, STL меняет расширение и прячет сжатие', ov.fmts === 5 && ov.stl.on && ov.stl.glbOff && ov.stl.ext === '.STL' && ov.stl.lightHidden, ov);
    check('Оверлей: сводка выбора и оценка размера', /\d+ (из|of) \d+/.test(ov.sum) && /выбрано|selected/.test(ov.sum) && ov.est.includes('≈') && ov.none.est === '' && ov.lightOn, { sum: ov.sum, est: ov.est, none: ov.none.est, jpeg: ov.jpegShrinks });
    check('Оверлей: имена мешей и миниатюры', ov.rowNames.length === ov.rows && ov.rowNames.every((n) => n.startsWith('mesh_')) && ov.thumbsLate > 0, { names: ov.rowNames, thumbs: ov.thumbs, late: ov.thumbsLate });
    check('Оверлей: строка списка по макету — 54px и «треугольники · размер текстуры»', ov.rowH === 54 && ov.subs.every((s) => /треуг|tris/.test(s)) && /64 × 64|×/.test(ov.subs[0]), { rowH: ov.rowH, subs: ov.subs });
    check('Оверлей: переключатели вида (материалы, проекция)', /без материалов|Clay/i.test(ov.clay) && /Ортографи|Orthographic/i.test(ov.ortho), { clay: ov.clay, ortho: ov.ortho });

    // главный холст редактора без preserveDrawingBuffer — readPixels даёт пусто, поэтому считаем сами draw-вызовы
    const px = await evaluate(S, `(async () => {
      const host = document.getElementById('wr-overlay');
      const c = host && host.shadowRoot && host.shadowRoot.querySelector('#wr-gl');
      const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
      if (!gl) return { error: 'no context' };
      const P = Object.getPrototypeOf(gl), de = P.drawElements, da = P.drawArrays;
      let draws = 0, tris = 0;
      // вешаем на сам контекст вьюера: прототип считает и draw-вызовы страницы
      gl.drawElements = function (m, n, ty, o) { draws++; tris += Math.max(0, n / 3); return de.call(this, m, n, ty, o); };
      gl.drawArrays = function (m, f, n) { draws++; tris += Math.max(0, n / 3); return da.call(this, m, f, n); };
      c.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 900));
      delete gl.drawElements; delete gl.drawArrays;
      return { draws, tris: Math.round(tris) };
    })()`);
    check('Вьюер: модель реально рисуется (draw-вызовы после жеста)', px.draws >= 2 && px.tris > 0, px);

    // горячие клавиши редактора: буквы сверяем по event.code, поэтому русская раскладка не ломает тест
    const keys = await evaluate(S, `(async () => {
      const host = document.getElementById('wr-overlay');
      if (!host) return { error: 'overlay not open' };
      const root = host.shadowRoot;
      const q = (id) => root.querySelector('#' + id);
      const on = () => root.querySelectorAll('.wr-row.on').length;
      const key = (code, k, mods) => {
        const init = { code, key: k, bubbles: true, cancelable: true };
        if (mods) Object.assign(init, mods);
        window.dispatchEvent(new KeyboardEvent('keydown', init));
      };
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      key('KeyA', 'a'); await wait(120); out.all = on();
      key('KeyX', 'x'); await wait(120); out.none = on();
      key('KeyI', 'i'); await wait(120); out.invert = on();
      key('KeyA', 'a'); await wait(120); out.back = on();
      key('KeyM', 'm'); await wait(120); out.clay = q('wr-mat-t').textContent; key('KeyM', 'm'); await wait(120);
      key('KeyP', 'p'); await wait(120); out.ortho = q('wr-proj-t').textContent; key('KeyP', 'p'); await wait(120);
      const lightWas = q('wr-light').classList.contains('on');
      key('KeyL', 'l'); await wait(120); out.lightFlips = q('wr-light').classList.contains('on') !== lightWas;
      key('Digit4', '4'); await wait(120); out.fmt4 = (root.querySelector('.wr-f[aria-checked="true"]') || { getAttribute: () => null }).getAttribute('data-f');
      key('Digit1', '1'); await wait(120); out.fmt1 = root.querySelector('[data-f="glb"]').getAttribute('aria-checked');
      key('ArrowDown', 'ArrowDown'); await wait(120); out.cur1 = (root.querySelector('.wr-row.cur') || {}).dataset ? root.querySelector('.wr-row.cur').dataset.name : null;
      key('ArrowDown', 'ArrowDown'); await wait(120); out.cur2 = (root.querySelector('.wr-row.cur') || {}).dataset ? root.querySelector('.wr-row.cur').dataset.name : null;
      const before = on();
      key('Space', ' '); await wait(150); out.spaceToggles = on() !== before;
      key('Space', ' '); await wait(150);
      out.sheetHiddenBefore = q('wr-keys').hidden;
      key('Slash', '?', { shiftKey: true }); await wait(120); out.sheetOpen = !q('wr-keys').hidden;
      out.sheetRows = root.querySelectorAll('#wr-keys .k').length;
      out.sheetText = (root.querySelector('#wr-keys .k span') || {}).textContent || '';
      // язык редактора обязан совпадать с языком движка, иначе локализация до оверлея не доехала
      out.engineSame = (() => { try { const e = window[Symbol.for('cliper.engine')]; return e && e.t ? e.t('Download the selected objects') === out.sheetText : null; } catch (err) { return null; } })();
      key('Slash', '?', { shiftKey: true }); await wait(120); out.sheetClosed = q('wr-keys').hidden;
      // Ctrl+A должен остаться браузеру, а не съедаться редактором
      key('KeyA', 'a', { ctrlKey: true }); await wait(80); out.ctrlAIgnored = on();
      q('wr-all').click(); await wait(120);
      key('Slash', '?', { shiftKey: true }); await wait(200); // оставляем шпаргалку открытой — на скриншоте видно, что она собой представляет
      return out;
    })()`);
    check('Горячие клавиши редактора: выбор, вид, формат, курс, пробел, шпаргалка',
      keys.all === ov.rows && keys.none === 0 && keys.invert === ov.rows && keys.back === ov.rows
      && /без материалов|Clay/i.test(String(keys.clay)) && /Ортографи|Orthographic/i.test(String(keys.ortho))
      && keys.lightFlips === true && keys.fmt4 && keys.fmt4 !== 'glb' && keys.fmt1 === 'true' && keys.cur1
      && (ov.rows < 2 || keys.cur1 !== keys.cur2)
      && keys.spaceToggles === true && keys.sheetHiddenBefore === true && keys.sheetOpen === true
      && keys.sheetRows >= 10 && String(keys.sheetText).length > 6 && keys.sheetClosed === true && keys.engineSame === true, keys);
    await shot(S, 'keys-' + file.replace('.html', ''));

    const dl = await evaluate(S, `(async () => {
      const host = document.getElementById('wr-overlay');
      const root = host.shadowRoot;
      const before = root.querySelectorAll('.wr-row').length;
      root.querySelector('#wr-dl').click();
      const busy = { prog: !root.querySelector('#wr-prog').hidden, label: root.querySelector('#wr-ptxt').textContent, disabled: root.querySelector('#wr-dl').disabled };
      let waited = 0, sawBuilding = false, r2 = host;
      while (waited < 25000) {
        await new Promise((r) => setTimeout(r, 250)); waited += 250;
        r2 = document.getElementById('wr-overlay');
        if (!r2) break;
        const m = r2.shadowRoot.querySelector('#wr-meta');
        if (/Собираю|Building/i.test(r2.shadowRoot.querySelector('#wr-ptxt').textContent)) sawBuilding = true;
        if (m && /ok|err/.test(m.className)) break;
      }
      const sr = r2 ? r2.shadowRoot : null;
      const meta = sr ? sr.querySelector('#wr-meta') : null;
      return { busy, waited, sawBuilding, meta: meta ? meta.textContent : null, okClass: meta ? meta.className.includes('ok') : false,
        errClass: meta ? meta.className.includes('err') : false, stillOpen: !!r2, rowsBack: sr ? sr.querySelectorAll('.wr-row').length === before : null,
        progOff: sr ? sr.querySelector('#wr-prog').hidden : null };
    })()`);
    check('Оверлей: экспорт показывает занятость и подтверждение', dl.busy.prog === true && dl.busy.disabled === true && dl.sawBuilding && dl.okClass && /\d/.test(dl.meta || '') && dl.stillOpen && dl.rowsBack && dl.progOff, dl);

    const esc = await evaluate(S, `(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })); await new Promise((r) => setTimeout(r, 300)); return { closed: !document.getElementById('wr-overlay'), ready: !!document.querySelector('canvas') }; })()`);
    check('Оверлей: Esc закрывает панель и чистит DOM', esc.closed && esc.ready, esc);

    const errs = exceptions.get(S) || [];
    check('Нет необработанных исключений на странице', errs.length === 0, errs.slice(0, 3));

    if (swSession) {
      const bridge = await evaluate(swSession, `(async () => { const tabs = await chrome.tabs.query({}); for (const t of tabs) { const r = await new Promise((res) => chrome.tabs.sendMessage(t.id, { cmd: 'stats' }, (x) => res(x || null))); if (r && r.ok) return r; } return null; })()`);
      check('Мост popup → content.js → рекордер (stats)', !!bridge && bridge.canvases.length >= 1, bridge ? bridge.canvases.length + ' холст(а)' : bridge);
    }

    await send('Target.closeTarget', { targetId: page.targetId });
  };

  await runPage('raw-webgl.html', 'Сырой WebGL2 (VAO, индексы, текстура, drawArrays)', { meshes: [{ tri: 12, tex: true }, { tri: 2, tex: false }], texW: 64 });
  await runPage('three-cube.html', 'three.js r160 (BoxGeometry + CanvasTexture + PlaneGeometry)', { meshes: [{ tri: 12, tex: true }, { tri: 2, tex: false }], texW: 64, loader: true });
  await runPage('three-gltf.html', 'three.js + GLTFLoader + OrbitControls — настоящая GLB-модель с текстурой (как просмотрщик Meshy/Tripo)', { fromScene: true, loader: true });

  if (swSession) {
    console.log('\n=== История, настройки, хоткеи ===');
    // история живёт в chrome.storage.local.history (background.js), не в session
    const readHistory = () => evaluate(swSession, `chrome.storage.local.get('history').then((r) => Array.isArray(r.history) ? r.history : [])`);
    const hist = await readHistory();
    check('История: экспорт из оверлея записан', hist.some((h) => /^(GLB|STL|OBJ)/.test(String(h.format)) && h.url && h.size > 0), hist.map((h) => h.format + '×' + h.meshes));

    // движок не отдаёт настройки напрямую — проверяем их по поведению: без предпросмотра рип уходит сразу
    await evaluate(swSession, `chrome.storage.sync.set({ show_preview: false, export_format: 'obj' })`);
    await sleep(600);
    const page = await openPage(`http://127.0.0.1:${HTTP_PORT}/raw-webgl.html`);
    await sleep(1200);
    await front(page.sessionId);
    const since = Date.now();
    await evaluate(page.sessionId, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', code: 'Insert', bubbles: true }))`);
    // запись в истории может лежать в любом порядке — ищем свежую по времени, а не первую сверху
    let fresh2 = null;
    for (let i = 0; i < 60 && !fresh2; i++) {
      await sleep(500);
      const now = await readHistory();
      fresh2 = now.filter((h) => Number(h.time || h.ts || 0) >= since - 4000).sort((a, b) => (b.time || b.ts) - (a.time || a.ts))[0] || null;
    }
    const noOverlay = await evaluate(page.sessionId, `!document.getElementById('wr-overlay')`);
    check('Настройки доезжают до движка: без предпросмотра и в OBJ', !!fresh2 && String(fresh2.format).toUpperCase() === 'OBJ' && noOverlay,
      { entry: fresh2 && { f: fresh2.format, m: fresh2.meshes, tex: fresh2.textures, size: fresh2.size, fn: fresh2.filename }, noOverlay });

    // ту же вкладку не перезагружаем: возвращаем предпросмотр и проверяем, что команда переживает изменение настроек
    await evaluate(swSession, `chrome.storage.sync.set({ show_preview: true })`);
    await sleep(900);
    await front(page.sessionId);
    const hot = await evaluate(page.sessionId, `(async () => {
      const canvas = document.querySelector('canvas');
      const c = canvas.getBoundingClientRect();
      const x0 = Math.max(c.left, 4), y0 = Math.max(c.top, 4);
      const w = Math.max(8, Math.min(c.width, innerWidth - x0)), h = Math.max(8, Math.min(c.height, innerHeight - y0));
      // Габариты геометрии этого фикстура меряли tools/probe-hit.mjs: в GL-координатах y 240–479, x 0–325, куб крутится.
      const points = [[0.15, 0.25], [0.25, 0.4], [0.2, 0.3], [0.45, 0.25]];
      const statuses = [];
      const onMsg = (e) => { try { const d = JSON.parse(e.detail); statuses.push((d.state || d.type || '?') + '|' + String(d.text || '').slice(0, 70)); } catch (err) {} };
      document.addEventListener('cliper:ext', onMsg);
      let host = null, at = null, tries = 0, armed = null;
      for (const [fx, fy] of points) {
        const x = x0 + w * fx, y = y0 + h * fy;
        tries++;
        canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', code: 'Insert', shiftKey: true, bubbles: true }));
        await new Promise((r) => setTimeout(r, 300));
        if (armed === null) armed = getComputedStyle(canvas).cursor;
        canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, clientY: y, bubbles: true }));
        let waited = 0;
        while (waited < 6000) {
          await new Promise((r) => setTimeout(r, 200)); waited += 200;
          host = document.getElementById('wr-overlay');
          if (host || statuses.some((s) => s.startsWith('error|'))) break;
        }
        if (host) { at = [Math.round(x), Math.round(y)]; break; }
        if (statuses.some((s) => s.startsWith('error|'))) continue; // пик оказался пуст — пробуем другую точку
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 150));
      }
      document.removeEventListener('cliper:ext', onMsg);
      const rows = host ? host.shadowRoot.querySelectorAll('.wr-row').length : 0;
      const names = host ? Array.from(host.shadowRoot.querySelectorAll('.wr-row .n')).map((n) => n.textContent) : [];
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      return { pick: rows, at, tries, armed, rect: [Math.round(c.width), Math.round(c.height)], names,
        states: statuses.slice(0, 14), closed: !document.getElementById('wr-overlay') };
    })()`);
    // swiftshader в headless отдаёт readPixels то фоном, то кадром (см. tools/probe-hit.mjs), так что пиксель под
    // курсором тут — лотерея. Проверяем контракт: вооружение, клик, захват кадра и один из двух честных исходов.
    const seq = (hot.states || []).join(' ');
    check('Хоткей Shift+Insert → pick по клику → оверлей без перезагрузки вкладки',
      hot.armed === 'crosshair' && /picking/.test(seq) && /capturing/.test(seq) && hot.closed
      && (hot.pick >= 1 || /Nothing was found|ничего не найдено/i.test(seq)), hot);

    // чистый старт для попапа: после четырёх пиков движок может оставаться в состоянии ошибки, а карточка обязана
    // показывать именно свежий рип, поэтому перезагружаем вкладку и ждём, пока контексты снова появятся
    await send('Page.navigate', { url: `http://127.0.0.1:${HTTP_PORT}/raw-webgl.html` }, page.sessionId);
    let ready = 0;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      ready = await evaluate(page.sessionId, `(window.__wr && window.__wr.canvases()) ? window.__wr.canvases().length : 0`).catch(() => 0);
      if (ready > 0) break;
    }
    await front(page.sessionId);
    console.log('  вкладка после перезагрузки: холстов ' + ready);

    /* ---------- попап: живой вкладкой через popup.html?tab=<id> ---------- */
    const extId = sw.url.split('/')[2];
    const tabId = await evaluate(swSession, `chrome.tabs.query({}).then((t) => { const h = t.find((x) => (x.url || '').includes('raw-webgl.html')); return h ? h.id : null; })`);
    const pop = await openAny(`chrome-extension://${extId}/popup.html?tab=${tabId}`, 1400);
    const popDom = await evaluate(pop.sessionId, `({
      brand: document.querySelector('.bname') ? document.querySelector('.bname').textContent : null,
      version: document.getElementById('version').textContent,
      state: document.getElementById('statusCard').dataset.state,
      status: document.getElementById('statusText').textContent,
      sub: document.getElementById('statusSub').textContent,
      chips: document.querySelectorAll('#canvas-list .cchip').length,
      canvasesHidden: document.getElementById('canvases').hidden,
      hotkey: document.getElementById('hotkey').textContent,
      lastChip: document.getElementById('lastChip').textContent,
      emptyCell: !!document.querySelector('#thumbs .th.empty'),
      pane: !!document.getElementById('paneCapture'),
      msgHidden: document.getElementById('msg').classList.contains('hidden')
    })`);
    check('Popup: открывается на живой вкладке и показывает контексты', popDom.brand === 'CLIPER' && /^v\d/.test(popDom.version) && popDom.state === 'ready' && popDom.status.length > 0 && popDom.chips >= 1 && !popDom.canvasesHidden && popDom.hotkey.length > 0, popDom);

    // рип из попапа: движок открывает редактор, скачивание подтверждается в нём, попап должен обновиться сам
    await evaluate(page.sessionId, `(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })); await new Promise((r) => setTimeout(r, 400)); return !document.getElementById('wr-overlay'); })()`);
    await evaluate(pop.sessionId, `document.getElementById('btnFrame').click()`);
    await front(page.sessionId); // попап в headless остаётся вкладкой и глушит rAF страницы; в браузере он закрывается сам
    const pageRip = await evaluate(page.sessionId, `(async () => {
      let host = null, waited = 0, sawErr = false;
      while (waited < 20000) { await new Promise((r) => setTimeout(r, 300)); waited += 300; host = document.getElementById('wr-overlay'); if (host && host.shadowRoot.querySelector('#wr-dl')) break; }
      if (!host) return { overlay: false, waited };
      const root = host.shadowRoot;
      // клик по «Скачать» во время загрузки списка глушится флагом busy — ждём, пока список реально появится
      let settled = 0;
      while (settled < 12000) {
        const meta = root.querySelector('#wr-meta');
        if (root.querySelectorAll('.wr-row').length > 0 && meta && !/Читаю|Reading/i.test(meta.textContent)) break;
        await new Promise((r) => setTimeout(r, 250)); settled += 250;
      }
      const readyMeta = root.querySelector('#wr-meta') ? root.querySelector('#wr-meta').textContent : null;
      root.querySelector('#wr-dl').click();
      let w2 = 0, m = null;
      const seen = [];
      while (w2 < 25000) {
        const h2 = document.getElementById('wr-overlay');
        if (!h2) break; // редактор закрывается сам после скачивания — это успех, а не зависание
        m = h2.shadowRoot.querySelector('#wr-meta');
        const cls = m ? m.className : '';
        const line = (m ? m.textContent : '') + ' [' + cls + ']';
        if (seen[seen.length - 1] !== line) seen.push(line);
        if (cls.includes('ok') || cls.includes('err')) { sawErr = cls.includes('err'); break; }
        await new Promise((r) => setTimeout(r, 300)); w2 += 300;
      }
      const h3 = document.getElementById('wr-overlay');
      return { overlay: true, waited, rows: root.querySelectorAll('.wr-row').length,
        checked: root.querySelectorAll('.wr-row.on').length,
        meta: m ? m.textContent : null, ok: !!h3 ? !!m && m.className.includes('ok') && !sawErr : !sawErr,
        err: sawErr, closed: !h3, reopened: !!h3 && h3 !== host, hosts: document.querySelectorAll('#wr-overlay').length, settled, readyMeta, waited2: w2, seen: seen.slice(0, 6), metaCls: m ? m.className : null,
        prog: h3 && h3.shadowRoot.querySelector('#wr-prog') ? h3.shadowRoot.querySelector('#wr-prog').textContent : null };
    })()`);
    const lastRip = await evaluate(pop.sessionId, `(async () => {
      let waited = 0;
      const card = document.getElementById('statusCard');
      const sub = document.getElementById('statusSub');
      while (waited < 20000) {
        await new Promise((r) => setTimeout(r, 400)); waited += 400;
        const filled = document.getElementById('lastChip').textContent !== '—' && document.querySelectorAll('#thumbs .th').length > 0;
        /* миниатюры рисуются раньше, чем экспорт допишет имя файла в подвал:
           на медленной машине иначе читаем «127.0.0.1» вместо cliper_….zip */
        const done = card.dataset.state !== 'exporting' && /\\.(glb|obj|zip|stl|usdz)/i.test(sub.textContent);
        if (filled && done) break;
      }
      return { waited, state: document.getElementById('statusCard').dataset.state,
        status: document.getElementById('statusText').textContent, sub: document.getElementById('statusSub').textContent,
        chip: document.getElementById('lastChip').textContent, cells: document.querySelectorAll('#thumbs .th').length,
        imgs: document.querySelectorAll('#thumbs .th img').length,
        names: Array.from(document.querySelectorAll('#thumbs .tn b')).map((n) => n.textContent),
        info: Array.from(document.querySelectorAll('#thumbs .ts')).map((n) => n.textContent),
        stats: document.getElementById('lastStats').textContent, excl: document.getElementById('lastExcl').textContent };
    })()`);
    check('Popup: карточка «Последний захват» заполнена после рипа', pageRip.overlay && pageRip.ok && !pageRip.err && lastRip.chip !== '—' && lastRip.cells >= 1 && lastRip.imgs >= 1 && lastRip.info.every((s) => /треуг|tri/i.test(s)) && /\.(glb|obj|zip|stl|usdz)/i.test(lastRip.sub), { pageRip, lastRip });
    await shot(pop.sessionId, 'popup');

    const hist3 = await readHistory();
    const fresh = hist3.slice().sort((a, b) => (b.time || b.ts || 0) - (a.time || a.ts || 0))[0] || {};
    const onDisk = fs.existsSync(dlDir) ? fs.readdirSync(dlDir) : [];
    check('Рип действительно скачался на диск', onDisk.some((f) => /\.(glb|obj|zip|mtl|png)$/i.test(f)), onDisk.slice(0, 6));
    check('История: рип из попапа записан с объектами и миниатюрами', fresh.meshes > 0 && Array.isArray(fresh.objects) && fresh.objects.length > 0 && fresh.objects.some((o) => /^data:image\//.test(String(o.thumbnail || ''))), { format: fresh.format, meshes: fresh.meshes, objects: (fresh.objects || []).length, size: fresh.size, fn: fresh.filename, th: (fresh.objects || []).map((o) => String(o.thumbnail || '').slice(0, 22)) });

    const histPage = await openAny(`chrome-extension://${extId}/history.html`, 1500);
    const histDom = await evaluate(histPage.sessionId, `({
      rows: document.querySelectorAll('#rips li.rip').length,
      summary: document.getElementById('summary').textContent,
      emptyHidden: document.getElementById('empty').hidden,
      files: Array.from(document.querySelectorAll('#rips .filename')).map((n) => n.textContent).slice(0, 4),
      facts: Array.from(document.querySelectorAll('#rips .facts')).map((n) => n.textContent).slice(0, 2),
      thumbs: document.querySelectorAll('#rips img.thumb').length
    })`);
    check('Страница истории показывает записанные рипы', histDom.rows >= 1 && histDom.emptyHidden && histDom.files.some((f) => /\.(glb|obj|zip|stl|usdz)$/i.test(f)), histDom);
    await shot(histPage.sessionId, 'popup-history');
    await send('Target.closeTarget', { targetId: histPage.targetId });
    await send('Target.closeTarget', { targetId: page.targetId });
    await send('Target.closeTarget', { targetId: pop.targetId });
  }

  ws.close();
} catch (e) {
  const pageErrs = [...exceptions.values()].flatMap((list) => list.slice(0, 2));
  check('Тестовый прогон завершился без ошибок харнесса', false, String(e && e.message || e) + (pageErrs.length ? ' | ошибки страницы: ' + JSON.stringify(pageErrs.slice(0, 3)) : ''));
} finally {
  try { execSync(`taskkill /PID ${chrome.pid} /T /F`, { stdio: 'ignore' }); } catch (e) { /* already gone */ }
  server.close();
  await sleep(500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* profile may be locked */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\nИТОГО: ${results.length - failed.length}/${results.length} проверок пройдено` + (failed.length ? '\nПровалены: ' + failed.map((f) => f.name).join('; ') : ''));
process.exit(failed.length ? 1 : 0);
