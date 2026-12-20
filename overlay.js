/* CLIPER — оверлей-редактор: снимок сцены, свой вьювер, экспорт. Дизайн 1:1 по референсу. */
(() => {
  'use strict';
  const WR = window.__wr;
  if (!WR) return;

  let settings = { history: true, lightGlB: false, textures: true, auto: false, base: '' };
  let overlayEl = null;
  let keyOwner = null;
  const thumbs = new Map();

  // движок не должен принять наши холсты за содержимое страницы
  const engine = window[Symbol.for('cliper.engine')];
  const ownCanvas = (canvas) => { try { engine && engine.ownCanvas(canvas); } catch (e) { /* старый движок */ } };

  /* Язык интерфейса знает движок: переводы приходят из изолированного мира вместе с настройками.
     Ключ — английская строка, поэтому в русском режиме движок вернёт перевод, а в английском — как есть. */
  const tt = (text, values) => {
    try { return engine && engine.t ? engine.t(text, values) : text; } catch (e) { return text; }
  };
  const pl = (n, forms) => {
    if (engine && engine.plural) { try { return engine.plural(n, forms); } catch (e) { /* fallback ниже */ } }
    const list = String(forms).split('|');
    return Number(n).toLocaleString('en-US').replace(/,/g, ' ') + ' ' + (list.length > 2 ? list[1] : list[n === 1 ? 0 : 1]);
  };

  /* ---------- меши в формате движка → форма, с которой работает редактор ---------- */

  /* PNG декодируется сразу в размер превью: самая длинная сторона не больше limit.
     Для 4K-атласов это и память, и скорость загрузки текстуры в GL. */
  async function decodeBlob(blob, limit) {
    if (!(blob instanceof Blob) || !blob.size) return null;
    const cap = Math.max(64, (limit | 0) || 2048);
    let bmp = null;
    let url = '';
    try {
      if (typeof createImageBitmap === 'function') {
        bmp = await createImageBitmap(blob);
        const longest = Math.max(bmp.width | 0, bmp.height | 0);
        if (longest > cap) {
          const k = cap / longest;
          // resizeWidth без resizeHeight сохраняет пропорции, но апскейлит маленькие картинки — поэтому считаем сами
          const small = await createImageBitmap(blob, {
            resizeWidth: Math.max(1, Math.round(bmp.width * k)),
            resizeHeight: Math.max(1, Math.round(bmp.height * k)),
            resizeQuality: 'medium'
          }).catch(() => null);
          if (small) { if (bmp.close) bmp.close(); bmp = small; }
        }
      } else {
        url = URL.createObjectURL(blob);
        bmp = await new Promise((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = () => rej(new Error('decode'));
          img.src = url;
        });
      }
      const w = bmp.width | 0, h = bmp.height | 0;
      if (!w || !h) return null;
      const c = document.createElement('canvas');
      c.width = w; c.height = h; c.__wrSkip = true;
      ownCanvas(c);
      const g2 = c.getContext('2d', { willReadFrequently: true });
      if (!g2) return null;
      g2.drawImage(bmp, 0, 0);
      const px = g2.getImageData(0, 0, w, h).data;
      // строки — в порядке файла; переворачивать ли их при загрузке в GL, решает caller по ориентации PNG движка
      return { w, h, data: new Uint8Array(px), bytes: blob.size };
    } catch (e) {
      return null;
    } finally {
      if (url) URL.revokeObjectURL(url);
      if (bmp && bmp.close) bmp.close();
    }
  }

  async function adaptMeshes(list, limit) {
    const out = [];
    for (let i = 0; i < (list || []).length; i++) {
      const m = list[i];
      if (!m) continue;
      const positions = m.positions instanceof Float32Array ? m.positions : Float32Array.from(m.positions || []);
      if (positions.length < 9) continue;
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let v = 0; v + 2 < positions.length; v += 3) {
        for (let k = 0; k < 3; k++) {
          const x = positions[v + k];
          if (x !== x) continue; // NaN не должен ломать рамку и камеру
          if (x < lo[k]) lo[k] = x;
          if (x > hi[k]) hi[k] = x;
        }
      }
      const indices = m.triangles && m.triangles.length ? m.triangles : null;
      const texture = await decodeBlob(m.texture, limit);
      // движок хранит PNG строками сверху вниз (unflip) — GL ждёт первой строку v = 0, т.е. низ изображения
      if (texture) texture.topDown = !!m.flipV;
      const color = Array.isArray(m.color) ? m.color.slice(0, 3) : null;
      out.push({
        name: m.name || 'mesh_' + i,
        sourceIndex: i,
        positions,
        normals: m.normals && m.normals.length ? m.normals : null,
        uvs: m.uvs && m.uvs.length ? m.uvs : null,
        colors: m.colors || null,
        indices,
        vertices: m.vertexCount || positions.length / 3,
        triangles: m.triangleCount || Math.floor((indices ? indices.length : positions.length / 3) / 3),
        bbox: { min: lo.map((l) => (l === Infinity ? 0 : l)), max: hi.map((h) => (h === -Infinity ? 0 : h)) },
        textures: texture ? [{ slot: 'map_Kd', w: texture.w, h: texture.h, data: texture.data, topDown: texture.topDown, bytes: texture.bytes }] : [],
        flipV: !!m.flipV,
        material: { baseColor: color, roughness: typeof m.roughness === 'number' ? m.roughness : null, metalness: typeof m.metalness === 'number' ? m.metalness : null },
        background: !!m.background,
        picked: !!m.picked,
        checked: !!m.selected
      });
    }
    return out;
  }

  /* ---------- подсказка режима «взять по клику» ---------- */

  let hintEl = null;
  function showHint(text) {
    if (hintEl && hintEl.parentNode) hintEl.parentNode.removeChild(hintEl);
    hintEl = null;
    if (!text) return;
    hintEl = document.createElement('div');
    hintEl.id = 'wr-hint';
    hintEl.textContent = text;
    hintEl.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);z-index:2147483647;' +
      'pointer-events:none;padding:9px 16px;border-radius:999px;font:600 13px/1.2 system-ui,sans-serif;' +
      'color:#f2f3f5;background:rgba(20,20,24,.92);border:1px solid rgba(255,255,255,.14);' +
      'box-shadow:0 10px 30px rgba(0,0,0,.45);backdrop-filter:blur(10px)';
    (document.body || document.documentElement).appendChild(hintEl);
  }

  /* ---------- миниатюры для попапа и истории (отдельный холст, оверлей не нужен) ---------- */

  async function makeThumbnails(list, size) {
    const side = Math.max(32, Math.min(160, (size | 0) || 64));
    const meshes = await adaptMeshes(list, 256);
    const out = new Array((list || []).length).fill(null);
    if (!meshes.length) return out;
    const cv = document.createElement('canvas');
    cv.width = side; cv.height = side; cv.__wrSkip = true;
    ownCanvas(cv);
    let gl = null;
    try {
      gl = cv.getContext('webgl2', { antialias: true, alpha: true, preserveDrawingBuffer: true }) ||
        cv.getContext('webgl', { antialias: true, alpha: true, preserveDrawingBuffer: true });
    } catch (e) { return out; }
    if (!gl) return out;
    gl.getExtension('OES_element_index_uint');
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.bindAttribLocation(prog, 0, 'aPos');
    gl.bindAttribLocation(prog, 1, 'aNor');
    gl.bindAttribLocation(prog, 2, 'aUV');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.getExtension('WEBGL_lose_context');
      return out;
    }
    const L = {
      proj: gl.getUniformLocation(prog, 'uProj'), view: gl.getUniformLocation(prog, 'uView'),
      tex: gl.getUniformLocation(prog, 'uTex'),
      normal: gl.getUniformLocation(prog, 'uNormal'), color: gl.getUniformLocation(prog, 'uColor'),
      useTex: gl.getUniformLocation(prog, 'uUseTex'), clay: gl.getUniformLocation(prog, 'uClay'),
      rough: gl.getUniformLocation(prog, 'uRough'), metal: gl.getUniformLocation(prog, 'uMetal'),
      alpha: gl.getUniformLocation(prog, 'uAlpha')
    };
    gl.useProgram(prog);
    gl.enable(gl.DEPTH_TEST);
    gl.viewport(0, 0, side, side);
    for (let i = 0; i < meshes.length; i++) {
      const m = meshes[i];
      if (!m.vertices || m.vertices > 500000) continue;
      let g = null;
      try { g = makeGpuMesh(gl, m); } catch (e) { continue; }
      const span = Math.max(...m.bbox.max.map((v, k) => v - m.bbox.min[k])) || 1;
      const c = [(m.bbox.min[0] + m.bbox.max[0]) / 2, (m.bbox.min[1] + m.bbox.max[1]) / 2, (m.bbox.min[2] + m.bbox.max[2]) / 2];
      const d = span * 2.1;
      const view = lookAt([c[0] + d * 0.62, c[1] + d * 0.42, c[2] + d * 0.62], c, [0, 1, 0]);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix4fv(L.proj, false, persp(0.86, 1, Math.max(0.01, d * 0.02), d * 12));
      gl.uniformMatrix4fv(L.view, false, view);
      gl.uniformMatrix3fv(L.normal, false, new Float32Array([view[0], view[1], view[2], view[4], view[5], view[6], view[8], view[9], view[10]]));
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, g.tex);
      gl.uniform1i(L.tex, 0);
      const hasTex = !!(m.textures && m.textures[0]);
      gl.uniform1f(L.useTex, hasTex ? 1 : 0);
      gl.uniform1f(L.clay, hasTex ? 0 : 1);
      const col = (m.material && m.material.baseColor) || [1, 1, 1];
      gl.uniform3f(L.color, Math.min(1, col[0] + 0.15), Math.min(1, col[1] + 0.15), Math.min(1, col[2] + 0.15));
      gl.uniform1f(L.rough, typeof m.material.roughness === 'number' ? m.material.roughness : 0.55);
      gl.uniform1f(L.metal, typeof m.material.metalness === 'number' ? m.material.metalness : 0);
      gl.uniform1f(L.alpha, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.posBuf); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.norBuf); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.uvBuf); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
      gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(1); gl.enableVertexAttribArray(2);
      if (g.solid) { gl.enable(gl.CULL_FACE); gl.frontFace(g.cw ? gl.CW : gl.CCW); } else gl.disable(gl.CULL_FACE);
      if (g.ibo) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.ibo); gl.drawElements(gl.TRIANGLES, g.count, g.indexType, 0); }
      else gl.drawArrays(gl.TRIANGLES, 0, g.count);
      try { out[i] = cv.toDataURL('image/png'); } catch (e) { /* холст под замком из-за чужой текстуры */ }
      gl.deleteBuffer(g.posBuf); gl.deleteBuffer(g.norBuf); gl.deleteBuffer(g.uvBuf);
      if (g.ibo) gl.deleteBuffer(g.ibo);
      gl.deleteTexture(g.tex);
    }
    gl.getExtension('WEBGL_lose_context');
    return out;
  }

  /* ---------- регистрируемся как вьювер движка ----------
     «Захватить кадр» на любой странице открывает редактор CLIPER, а не скачивает молча.
     update отдаёт карты материалов порциями: движок читает normal/roughness/metalness уже после открытия. */
  let pendingChoice = null;
  let activeUpdate = null;
  function registerViewer() {
    if (!engine || typeof engine.registerViewer !== 'function') return;
    engine.registerViewer({
      open(data) {
        if (pendingChoice) {
          const stale = pendingChoice;
          pendingChoice = null;
          stale(null); // прошлый оверлей висит — освобождаем движок, иначе экспорт навсегда останется «running»
        }
        return new Promise((resolve) => {
          let settled = false;
          pendingChoice = (choice) => {
            if (settled) return;
            settled = true;
            pendingChoice = null;
            resolve(choice);
          };
          openOverlay({ fromEngine: true, data, resolve: pendingChoice });
        });
      },
      hint(text) { showHint(text); },
      update(index, mesh) {
        if (!activeUpdate) return;
        try { activeUpdate(index, mesh); } catch (e) { /* редактор уже закрыт */ }
      },
      thumbnails(list, unflip, size) { return makeThumbnails(list, size); }
    });
  }

  const respond = (key, value) => window.postMessage({ __wr: 1, type: 'resp', key, value }, '*');

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.__wr !== 1) return;
    // попап ждёт { ok, canvases } — голый массив он читает как «старого content.js нет» и теряет вкладку
    if (d.type === 'stats') respond(d.key, { ok: true, canvases: WR.canvases() });
    else if (d.type === 'report') respond(d.key, reportPayload());
    else if (d.type === 'capture-frame')
      doCaptureFrame().then((r) => respond(d.key, r)).catch((err) => respond(d.key, { ok: false, error: String(err && err.message || err) }));
    else if (d.type === 'open-preview')
      doOpenPreview().then((r) => respond(d.key, r)).catch((err) => respond(d.key, { ok: false, error: String(err && err.message || err) }));
    else if (d.type === 'settings') settings = Object.assign(settings, d.value || {});
  });

  function reportPayload() {
    const canvas = WR.largestCanvas();
    const rep = canvas && WR.report ? WR.report(canvas) : null;
    if (!rep) return { ok: false, error: 'no_canvas' };
    const map = {};
    for (const m of rep.meshes) if (thumbs.has(m.name)) map[m.name] = thumbs.get(m.name);
    return Object.assign({ ok: true }, rep, { thumbs: map });
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function logHistory(entry) {
    if (!settings.history) return;
    window.postMessage({ __wr: 1, type: 'history', entry }, '*');
  }

  /* Подписи скачанных объектов для истории: без них страница истории показывает пустую строку
     вместо рипа, а «Открыть» и «Показать в папке» не находят файл. */
  function historyObjects(list) {
    return list.slice(0, 12).map((m) => {
      const base = m.textures && m.textures[0];
      const size = m.bbox ? [0, 1, 2].map((k) => Number((m.bbox.max[k] - m.bbox.min[k]).toPrecision(3))) : null;
      return {
        name: m.name, triangles: m.triangles, vertices: m.vertices | 0,
        textures: (m.textures || []).length, texture: base ? base.w + '×' + base.h : null,
        size, picked: !!m.picked, thumbnail: thumbs.get(m.name) || null
      };
    });
  }

  function historyName(files) {
    const names = files.map((f) => String(f.filename || '')).filter(Boolean);
    if (names.length < 2) return names[0] || '';
    const stem = names[0].replace(/\.[^.]+$/, '');
    // один префикс и разные расширения — та же договорённость, что у движка: «cliper_host_stamp*»
    return names.every((n) => n.replace(/\.[^.]+$/, '') === stem) ? stem + '*' : names[0];
  }


  const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' ' + tt('MB') : Math.max(1, Math.round(b / 1024)) + ' ' + tt('KB'));
  const num = (n) => Number(n).toLocaleString('en-US').replace(/,/g, ' ');
  const triLabel = (n) => pl(n, 'triangle|triangles');

  async function doCaptureFrame() {
    const canvas = WR.largestCanvas();
    if (!canvas) return { ok: false, error: 'no_canvas' };
    const blob = await WR.captureFrame(canvas);
    const filename = 'cliper-frame-' + Date.now() + '.png';
    triggerDownload(blob, filename);
    logHistory({ format: 'PNG', filename, files: 1, size: blob.size, count: 1, textures: 0, objects: [], page: location.host, ts: Date.now() });
    return { ok: true, filename };
  }

  async function doOpenPreview() {
    const canvas = WR.largestCanvas();
    if (!canvas) return { ok: false, error: 'no_canvas' };
    openOverlay(canvas);
    return { ok: true };
  }

  /* ---------- иконки ---------- */
  const SVG = (p, w) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (w || 1.8) +
    '" stroke-linecap="round" stroke-linejoin="round">' + p + '</svg>';
  const ICON = {
    mark: '<svg viewBox="0 0 24 24"><path d="M17.6 7.4 10.6 3.4 3.6 7.4 3.6 16.6 10.6 20.6 17.6 16.6" fill="none" stroke="#fff" stroke-width="3.3" stroke-linecap="round" stroke-linejoin="round"/><path d="M18.6 10 21.8 12 18.6 14 15.4 12Z" fill="#fff"/></svg>',
    close: SVG('<path d="M6.4 6.4l11.2 11.2m0-11.2L6.4 17.6"/>', 1.9),
    video: SVG('<rect x="2.6" y="6.2" width="12.6" height="11.6" rx="2.4"/><path d="M15.2 12l6.4-3.8v7.6L15.2 12Z"/>', 1.7),
    layers: SVG('<path d="M12 3.2 21 8l-9 4.8L3 8l9-4.8Z"/><path d="M3.6 12.4 12 17l8.4-4.6"/>', 1.8),
    grid: SVG('<rect x="3.4" y="3.4" width="17.2" height="17.2" rx="2"/><path d="M3.4 9.2h17.2M3.4 14.8h17.2M9.2 3.4v17.2M14.8 3.4v17.2"/>', 1.5),
    cube: SVG('<path d="M12 2.9 20.5 7.6v8.8L12 21.1 3.5 16.4V7.6L12 2.9Z"/><path d="M3.5 7.6 12 12.3l8.5-4.7M12 12.3v8.8" opacity=".6"/>', 1.6),
    frame: SVG('<path d="M4 9V5.6A1.6 1.6 0 0 1 5.6 4H9M15 4h3.4A1.6 1.6 0 0 1 20 5.6V9M20 15v3.4a1.6 1.6 0 0 1-1.6 1.6H15M9 20H5.6A1.6 1.6 0 0 1 4 18.4V15"/>', 1.8),
    down: SVG('<path d="M12 3.9v10.6m0 0 4.1-4.1M12 14.5 7.9 10.4M4.6 19.4h14.8"/>', 1.9),
    sun: SVG('<circle cx="12" cy="12" r="3.6"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/>', 1.6),
    undo: SVG('<path d="M4.6 11.4h9.8a4.6 4.6 0 0 1 0 9.2H8.4"/><path d="M8.2 7.2 4.4 11.4l3.8 4.2"/>', 1.8),
    chart: SVG('<path d="M4 19.4V9.6M10.7 19.4V4.6M17.3 19.4v-7M21.5 19.4h-19"/>', 1.9),
    check: SVG('<path d="M5 12.4l4.6 4.6L19 7.4"/>', 2.1)
  };

  /* ---------- стили (токены сняты с референса попиксельно) ---------- */
  const CSS = `
  @font-face{font-family:'Inter';font-style:normal;font-weight:400 700;font-display:block;src:url('__BASE__fonts/Inter-var-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+2000-206F,U+2122,U+2212,U+FEFF,U+FFFD}
  @font-face{font-family:'Inter';font-style:normal;font-weight:400 700;font-display:block;src:url('__BASE__fonts/Inter-var-cyrillic.woff2') format('woff2');unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}
  @font-face{font-family:'IBM Plex Mono';font-style:normal;font-weight:500;font-display:block;src:url('__BASE__fonts/IBMPlexMono-latin.woff2') format('woff2')}
  @font-face{font-family:'IBM Plex Mono';font-style:normal;font-weight:500;font-display:block;src:url('__BASE__fonts/IBMPlexMono-cyrillic.woff2') format('woff2');unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}
  :host{
    --bg:#222222; --shell:#323337; --card:#232323;
    --line:#323232; --line2:#2c323d; --line3:#373e4c; --line4:#454545; --line5:#383e4b;
    --fg:#f2f5fc; --fg2:#b4c0d4; --fg3:#898989; --fg4:#676767;
    --a1:#94b2ff; --a2:#5081ff; --a-edge:#a6bcff; --a-text:#b9cdff;
    --chip-on:#202f52; --chip-on-line:#5a83df; --sel-line:#415e9a;
    --box:#1b1e25; --box-line:#5a6477; --box-ink:#0b1730;
    --ui:'Inter',system-ui,-apple-system,'Segoe UI',sans-serif;
    --mono:'IBM Plex Mono',ui-monospace,'Cascadia Mono',monospace;
    position:fixed; inset:0; z-index:2147483647; display:flex; align-items:center; justify-content:center; padding:12px;
    background:transparent; color:var(--fg); color-scheme:dark;
    font-family:var(--ui); font-size:11px; line-height:15px; font-variant-numeric:tabular-nums;
    animation:wr-in .18s ease-out}
  .wr-card{--col-l:253px;position:relative;width:min(1072px,100%);height:min(752px,100%);display:grid;
    grid-template-columns:var(--col-l) 1fr 253px; grid-template-rows:56px 1fr 38px; padding:1px;
    background:var(--shell); border-radius:16px; overflow:hidden;
    box-shadow:inset 0 0 0 1px #353535, 0 26px 80px rgba(0,0,0,.55)}
  :host,:host *{box-sizing:border-box}
  :where(:host) *{margin:0;padding:0;font:inherit;color:inherit;letter-spacing:inherit;background:none;border:0}
  :where(:host) button{cursor:pointer;-webkit-appearance:none;appearance:none}
  :where(:host) svg{width:15px;height:15px;display:block;flex:none}
  @keyframes wr-in{from{opacity:0;transform:translateY(8px) scale(.994)}to{opacity:1;transform:none}}

  /* шапка */
  .wr-top{grid-column:1/-1;display:flex;align-items:center;gap:12px;padding:0 15px;background:var(--bg);border-bottom:1px solid var(--line)}
  .wr-mark{width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;
    background:linear-gradient(180deg,var(--a1),var(--a2));box-shadow:inset 0 0 0 1px var(--a-edge)}
  .wr-mark svg{width:26px;height:26px}
  .wr-brand{font-size:15px;font-weight:700;line-height:21px}
  .wr-top .sp{flex:1}
  .wr-rec{display:inline-flex;align-items:center;gap:7px;height:34px;padding:0 9px;border-radius:7px;
    color:var(--fg);font-size:11px;font-weight:500;line-height:15px;transition:var(--t,.14s)}
  .wr-rec:hover{background:#282828;box-shadow:inset 0 0 0 1px var(--line)}
  .wr-rec svg{color:var(--fg2)}
  .wr-rec.on{color:var(--a-text);background:var(--chip-on);box-shadow:inset 0 0 0 1px var(--chip-on-line)}
  .wr-rec.on svg{color:var(--a1)}
  .wr-x{width:29px;height:34px;border-radius:7px;display:flex;align-items:center;justify-content:center;color:var(--fg2)}
  .wr-x:hover{background:#282828;color:var(--fg)}

  /* левая колонка */
  .wr-left{border-right:1px solid var(--line2);background:var(--bg);display:flex;flex-direction:column;min-height:0;padding:20px 10px 0 14px}
  .wr-scene{display:flex;align-items:center;gap:7px;height:18px;color:var(--a1);font-family:var(--mono);
    font-size:10px;font-weight:500;line-height:14px;text-transform:uppercase}
  .wr-scene svg{width:15px;height:15px}
  .wr-scene .host{margin-left:auto;color:var(--fg4);font-family:var(--mono);font-size:10px;font-weight:500;line-height:14px;
    text-transform:none;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .wr-h2{margin-top:18px;font-family:var(--ui);font-size:16px;font-weight:700;line-height:33px;text-transform:uppercase}
  .wr-sum{font-family:var(--ui);font-size:10px;font-weight:500;line-height:15px;color:var(--fg4);
    padding-bottom:9px;border-bottom:1px solid var(--line)}
  .wr-tools{display:flex;gap:5px;padding-top:15px;flex:none}
  .wr-tb{height:31px;padding:0 10px;border-radius:6px;background:var(--card);box-shadow:inset 0 0 0 1px var(--line);
    color:var(--fg);font-size:10px;font-weight:500;line-height:14px;white-space:nowrap;transition:.14s}
  .wr-tb:hover{background:#2a2a2a;box-shadow:inset 0 0 0 1px var(--line4)}
  .wr-rows{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:6px;margin:15px -4px 0;padding:0 0 14px}
  .wr-rows::-webkit-scrollbar{width:8px}
  .wr-rows::-webkit-scrollbar-thumb{background:#3a3a3c;border-radius:9999px;border:2px solid transparent;background-clip:content-box}
  .wr-rows::-webkit-scrollbar-thumb:hover{background:#4d4d50;background-clip:content-box}
  .wr-rows::-webkit-scrollbar-track{background:transparent}
  .wr-row{position:relative;display:flex;align-items:center;height:54px;flex:none;padding-left:9px;border-radius:8px;
    background:transparent;box-shadow:inset 0 0 0 1px transparent;transition:.12s}
  .wr-row:hover{background:#191c22;box-shadow:inset 0 0 0 1px #272b34}
  .wr-row.on{background:rgba(32,44,71,.5);box-shadow:inset 0 0 0 1px var(--sel-line)}
  .wr-row.off{opacity:.45}
  .wr-row.hov{opacity:1;box-shadow:inset 0 0 0 1px #46536e}
  .wr-row.off.hov{background:#191c22}
  .wr-row.cur::after{content:'';position:absolute;right:19px;top:21px;width:3px;height:12px;border-radius:1px;background:var(--a1)}
  .wr-ck{width:15px;height:15px;flex:none;border-radius:4px;background:var(--box);box-shadow:inset 0 0 0 1px var(--box-line);
    display:flex;align-items:center;justify-content:center;color:var(--box-ink)}
  .wr-ck svg{width:12px;height:12px;opacity:0;stroke-width:2.8}
  .wr-row.on .wr-ck{background:var(--a1);box-shadow:none}
  .wr-row.on .wr-ck svg{opacity:1}
  .wr-th{width:34px;height:34px;flex:none;margin-left:7px;border-radius:6px;border:1px solid var(--line4);background:#1b1b1c;object-fit:cover;display:block}
  .wr-th.ph{display:flex;align-items:center;justify-content:center;color:#4a4a4c}
  .wr-th.ph svg{width:18px;height:18px}
  .wr-nm{min-width:0;flex:1;margin-left:8px;display:flex;flex-direction:column;gap:2px;overflow:hidden}
  .wr-nm .n{display:block;min-width:0;color:var(--fg);font-family:var(--mono);font-size:14px;font-weight:500;line-height:17px;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .wr-nm .s{display:block;min-width:0;color:var(--fg4);font-family:var(--ui);font-size:10px;font-weight:500;line-height:14px;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .wr-nm .s i{font-style:normal;color:#8a7550}
  .wr-nm .bg{flex:none;margin-left:5px;padding:0 4px;border-radius:4px;background:#2a2f3a;color:#898989;
    font-family:var(--ui);font-size:9px;font-weight:600;line-height:14px}

  /* вьюпорт */
  .wr-view{position:relative;min-width:0;min-height:0;overflow:hidden;
    background:linear-gradient(180deg,#26262b 0%,#26262b 18%,#3d3d46 82%,#3a3f49 100%)}
  #wr-gl{position:absolute;inset:0;display:block;width:100%;height:100%;touch-action:none;cursor:grab}
  #wr-gl:active{cursor:grabbing}
  .wr-fallback{position:absolute;inset:0;display:grid;place-items:center;padding:0 44px;text-align:center;
    color:#9aa0a6;font-size:13px;line-height:1.5;pointer-events:none}
  .wr-vp{position:absolute;top:15px;left:14px;right:14px;z-index:2;display:flex;align-items:flex-start;gap:10px;pointer-events:none}
  .wr-pill{pointer-events:auto;display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 10px;border-radius:7px;
    background:var(--card);box-shadow:inset 0 0 0 1px var(--line3);color:var(--fg);font-size:11px;font-weight:500;line-height:15px;transition:.14s}
  .wr-pill:hover{box-shadow:inset 0 0 0 1px #4c5566}
  .wr-pill .d{width:6px;height:6px;border-radius:9999px;background:var(--a1);flex:none}
  .wr-pill svg{width:13px;height:13px;color:var(--fg2)}
  .wr-vp .sp{flex:1}
  .wr-giz{position:absolute;top:63px;right:16px;z-index:2;width:70px;height:70px;border-radius:35px;
    background:var(--card);box-shadow:inset 0 0 0 1px var(--line5);pointer-events:auto;cursor:pointer}
  .wr-giz canvas{width:70px;height:70px;display:block}
  .wr-vp-b{position:absolute;left:14px;right:14px;bottom:16px;z-index:2;display:flex;align-items:flex-end;gap:10px;pointer-events:none}
  .wr-note{pointer-events:auto;max-width:52%;color:var(--fg4);font-size:11px;font-weight:500;line-height:15px}
  .wr-vp-b .sp{flex:1}
  .wr-lights{position:absolute;top:56px;right:14px;z-index:3;width:252px;max-height:calc(100% - 132px);overflow:auto;
    background:rgba(22,22,26,.95);border:1px solid var(--line3);border-radius:12px;padding:12px 14px 14px;
    box-shadow:0 18px 44px rgba(0,0,0,.5);display:grid;gap:7px}
  .wr-lights[hidden]{display:none}
  .wr-lights .wr-lg{font-size:10px;font-weight:700;color:var(--fg2);margin-top:5px}
  .wr-lights .wr-lg:first-child{margin-top:0}
  .wr-lr{display:grid;grid-template-columns:70px 1fr 42px;align-items:center;gap:8px;font-size:10px;color:var(--fg2)}
  .wr-lr output{font-family:var(--mono);font-size:10px;color:var(--fg);text-align:right}
  .wr-lr input{width:100%;accent-color:var(--a1);height:14px;margin:0}
  .wr-lf{display:flex;gap:8px;margin-top:6px}
  .wr-lf button{flex:1;height:28px;border-radius:7px;background:var(--card);box-shadow:inset 0 0 0 1px var(--line3);
    color:var(--fg);font-size:10px;font-weight:600;cursor:pointer}
  .wr-lf button:hover{background:#2a2a2a}
  .wr-frame{pointer-events:auto;display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 9px;border-radius:7px;
    background:var(--card);box-shadow:inset 0 0 0 1px var(--line3);color:var(--fg);font-size:11px;font-weight:500;line-height:15px;transition:.14s}
  .wr-frame:hover{box-shadow:inset 0 0 0 1px #4c5566}
  .wr-frame svg{width:15px;height:15px;color:var(--fg2)}

  /* правая колонка */
  .wr-right{border-left:1px solid var(--line2);background:var(--bg);display:flex;flex-direction:column;padding:20px 14px 0 14px;overflow:auto}
  .wr-eh{display:flex;align-items:flex-start;height:32px;gap:10px;flex:none}
  .wr-eh svg{width:20px;height:20px;margin-top:4px;color:var(--a1)}
  .wr-eh .t{font-size:18px;font-weight:600;line-height:22px;margin-top:2px}
  .wr-eh .ext{margin-left:auto;margin-top:7px;color:var(--a1);font-family:var(--mono);font-size:10px;font-weight:500;line-height:14px}
  .wr-hr{height:1px;background:var(--line);margin-top:14px;flex:none}
  .wr-dl{margin-top:15px;flex:none;display:flex;align-items:center;justify-content:center;gap:8px;height:38px;border-radius:8px;
    background:linear-gradient(180deg,var(--a1),var(--a2));box-shadow:inset 0 0 0 1px #a2bbff;
    color:#fff;font-size:12px;font-weight:700;line-height:17px;transition:.14s}
  .wr-dl svg{width:15px;height:15px}
  .wr-dl:hover{filter:brightness(1.06)}
  .wr-dl:active{filter:brightness(.94)}
  .wr-dl[disabled]{opacity:.42;cursor:default;filter:none}
  .wr-fmts{display:flex;flex-wrap:wrap;gap:5px;margin-top:13px;flex:none}
  .wr-f{height:32px;padding:0 8px;border-radius:6px;background:var(--card);box-shadow:inset 0 0 0 1px var(--line);
    color:var(--fg);font-family:var(--ui);font-size:10px;font-weight:500;line-height:14px;transition:.12s}
  .wr-f:hover{box-shadow:inset 0 0 0 1px var(--line4)}
  .wr-f[aria-checked="true"]{background:var(--chip-on);box-shadow:inset 0 0 0 1px var(--chip-on-line);color:var(--a-text);font-weight:700}
  .wr-opt{display:flex;align-items:center;gap:7px;height:20px;margin-top:16px;flex:none;color:var(--fg);font-size:11px;font-weight:500;line-height:15px;cursor:pointer}
  .wr-opt .bx{width:14px;height:14px;flex:none;border-radius:4px;background:var(--box);box-shadow:inset 0 0 0 1px var(--box-line);
    display:flex;align-items:center;justify-content:center;color:var(--box-ink)}
  .wr-opt .bx svg{width:11px;height:11px;opacity:0;stroke-width:2.8}
  .wr-opt.on .bx{background:var(--a1);box-shadow:none}
  .wr-opt.on .bx svg{opacity:1}
  .wr-opt.hide{opacity:.4;pointer-events:none}
  .wr-est{margin-top:10px;flex:none;color:var(--fg4);font-family:var(--mono);font-size:10px;font-weight:500;line-height:14px}
  .wr-cancel{margin-top:20px;flex:none;height:34px;border-radius:7px;background:var(--card);box-shadow:inset 0 0 0 1px var(--line);
    display:flex;align-items:center;justify-content:center;gap:7px;color:var(--fg);font-size:11px;font-weight:500;line-height:15px;transition:.14s}
  .wr-cancel:hover{background:#2a2a2a}
  .wr-cancel svg{width:14px;height:14px;color:var(--fg4)}
  .wr-prog{margin-top:14px;display:flex;flex-direction:column;gap:7px;flex:none}
  .wr-prog[hidden]{display:none}
  .wr-bar{height:4px;border-radius:9999px;background:#2e2e30;overflow:hidden}
  .wr-bar i{display:block;height:100%;width:0;border-radius:9999px;background:linear-gradient(90deg,var(--a1),var(--a2));transition:width .18s}
  .wr-ptxt{color:var(--fg3);font-size:11px;font-weight:500;line-height:15px}
  .wr-meta{margin-top:auto;padding:14px 0 16px;color:var(--fg4);font-size:10px;font-weight:500;line-height:14px}
  .wr-meta.ok{color:var(--a-text)}
  .wr-meta.err{color:#ffb4b4}

  /* нижняя строка */
  .wr-foot{grid-column:1/-1;border-top:1px solid var(--line);background:var(--bg);display:flex;align-items:center;gap:10px;
    padding:0 15px;color:var(--fg4);font-size:11px;font-weight:500;line-height:15px}
  .wr-foot svg{width:15px;height:15px;color:var(--fg2)}
  .wr-foot .sp{flex:1}
  .wr-foot kbd{font-family:var(--mono);color:var(--fg4);font-size:10px;font-weight:500}
  .wr-foot .g{display:inline-flex;align-items:center;gap:6px;margin-left:14px;font-family:var(--mono);font-size:10px}
  .wr-foot .g.q{cursor:pointer;color:var(--fg2)}
  .wr-foot .g.q:hover{color:var(--fg)}
  /* шпаргалка по клавишам: та же типографика и токены, что у панели, — страница под ней не «прыгает» */
  .wr-keys{position:absolute;left:calc(var(--col-l) + 16px);bottom:52px;z-index:5;width:min(560px,calc(100% - var(--col-l) - 32px));
    background:var(--card);border:1px solid var(--line2);border-radius:12px;padding:12px 14px 13px;
    box-shadow:0 18px 44px rgba(0,0,0,.55);display:grid;grid-template-columns:1fr 1fr;gap:3px 20px}
  .wr-keys[hidden]{display:none}
  .wr-keys .kh{grid-column:1/-1;margin:0 0 5px;font-family:var(--ui);font-size:11px;font-weight:700;line-height:15px;color:var(--fg)}
  .wr-keys .k{display:flex;align-items:center;gap:9px;font-family:var(--ui);font-size:11px;font-weight:500;line-height:15px;color:var(--fg2)}
  .wr-keys .k kbd{min-width:44px;flex:none;font-family:var(--mono);font-size:10px;font-weight:500;color:var(--fg4)}
  @media (max-height:792px){.wr-card{height:100%}}
  @media (max-width:1080px){.wr-card{--col-l:224px;grid-template-columns:var(--col-l) 1fr 224px;width:100%}}
  @media (max-width:860px){.wr-card{--col-l:0px;grid-template-columns:1fr;grid-template-rows:56px 1fr auto auto 38px;width:100%;height:100%}
    .wr-left,.wr-right{border-left:0;border-right:0;border-top:1px solid var(--line2);max-height:38vh}
    .wr-rows{max-height:22vh}}
  `;

  /* ---------- вьювер ---------- */
  const VS = 'attribute vec3 aPos;attribute vec3 aNor;attribute vec2 aUV;attribute vec3 aTan;attribute vec3 aCol;' +
    'uniform mat4 uProj;uniform mat4 uView;uniform mat3 uNormal;' +
    'varying vec3 vN;varying vec3 vP;varying vec2 vUV;varying vec3 vT;varying vec3 vC;' +
    'void main(){vN=uNormal*aNor;vP=(uView*vec4(aPos,1.0)).xyz;vUV=aUV;vC=aCol;' +
    'vT=length(aTan)>0.0001?normalize(uNormal*aTan):vec3(0.0);gl_Position=uProj*uView*vec4(aPos,1.0);}';
  const FS = 'precision mediump float;varying vec3 vN;varying vec3 vP;varying vec2 vUV;varying vec3 vT;varying vec3 vC;' +
    'uniform sampler2D uTex;uniform float uUseTex;uniform float uClay;' +
    'uniform sampler2D uNorTex;uniform sampler2D uRoughTex;uniform sampler2D uMetalTex;' +
    'uniform float uUseNor;uniform float uUseRough;uniform float uUseMetal;uniform float uUseColors;' +
    'uniform vec3 uColor;uniform float uRough;uniform float uMetal;uniform float uAlpha;uniform vec3 uTint;' +
    'uniform sampler2D uIrr;uniform sampler2D uSpecA;uniform sampler2D uSpecB;uniform float uIrrScale;uniform float uSpecScale;' +
    'uniform float uExposure;uniform float uSpecGain;' +
    'vec2 euv(vec3 d){return vec2(atan(d.z,d.x)*0.1591549+0.5,acos(clamp(d.y,-1.0,1.0))*0.3183099);}' +
    'void main(){' +
    'vec3 n=normalize(vN);if(length(vN)<0.001)n=vec3(0.0,0.0,1.0);if(dot(n,normalize(-vP))<0.0)n=-n;' +
    'if(uUseNor>0.5&&length(vT)>0.001){vec3 mn=texture2D(uNorTex,vUV).xyz*2.0-1.0;' +
    'vec3 bt=cross(n,vT);n=normalize(vT*mn.x+bt*mn.y+n*clamp(mn.z,0.2,1.0));}' +
    'vec3 base=uClay>0.5?vec3(0.70,0.72,0.76):texture2D(uTex,vUV).rgb*uColor;' +
    'base*=mix(vec3(1.0),vC,uUseColors);' +
    'vec3 v=normalize(-vP);' +
    'float rg=uRough;if(uUseRough>0.5)rg*=texture2D(uRoughTex,vUV).g;' +
    'float mt=uMetal;if(uUseMetal>0.5)mt*=texture2D(uMetalTex,vUV).b;' +
    'rg=clamp(rg,0.04,1.0);mt=clamp(mt,0.0,1.0);' +
    'vec3 irr=texture2D(uIrr,euv(n)).rgb*uIrrScale;' +
    'vec3 r=reflect(-v,n);' +
    'vec3 sp=mix(texture2D(uSpecA,euv(r)).rgb,texture2D(uSpecB,euv(r)).rgb,rg)*uSpecScale*uSpecGain;' +
    'vec3 f0=mix(vec3(0.045),base,mt);float fr=pow(1.0-max(dot(n,v),0.0),5.0);' +
    'vec3 col=base*irr*(1.0-0.85*mt)+sp*(f0+(1.0-f0)*fr);' +
    'col+=uTint;col*=uExposure;' +
    'col=col*1.18/(1.0+0.22*col);' +
    'gl_FragColor=vec4(col,uAlpha);}';

  function persp(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  }
  function ortho(l, r, b, t, n, f) {
    return new Float32Array([2 / (r - l), 0, 0, 0, 0, 2 / (t - b), 0, 0, 0, 0, -2 / (f - n), 0,
      -(r + l) / (r - l), -(t + b) / (t - b), -(f + n) / (f - n), 1]);
  }
  function lookAt(eye, center, up) {
    let z0 = eye[0] - center[0], z1 = eye[1] - center[1], z2 = eye[2] - center[2];
    let len = Math.hypot(z0, z1, z2) || 1; z0 /= len; z1 /= len; z2 /= len;
    let x0 = up[1] * z2 - up[2] * z1, x1 = up[2] * z0 - up[0] * z2, x2 = up[0] * z1 - up[1] * z0;
    len = Math.hypot(x0, x1, x2) || 1; x0 /= len; x1 /= len; x2 /= len;
    const y0 = z1 * x2 - z2 * x1, y1 = z2 * x0 - z0 * x2, y2 = z0 * x1 - z1 * x0;
    return new Float32Array([x0, y0, z0, 0, x1, y1, z1, 0, x2, y2, z2, 0,
      -(x0 * eye[0] + x1 * eye[1] + x2 * eye[2]),
      -(y0 * eye[0] + y1 * eye[1] + y2 * eye[2]),
      -(z0 * eye[0] + z1 * eye[1] + z2 * eye[2]), 1]);
  }
  /* столбцовая mat4 * mat4 — нужна, чтобы экранить точки для клика по модели */
  function mul4(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    return o;
  }
  const mul3 = (a, b) => {    const o = new Float32Array(9);
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++)
      o[c * 3 + r] = a[r] * b[c * 3] + a[3 + r] * b[c * 3 + 1] + a[6 + r] * b[c * 3 + 2];
    return o;
  };

  /* Обмотка по знаку объёма: у вырванных мешей она бывает и CW, и CCW.
     Без отсечения видно внутренние стенки, поэтому определяем фасад и включаем cull.
     Открытая/плоская геометрия (объём ~0) остаётся двусторонней. */
  function meshWinding(mesh) {
    const p = mesh.positions, idx = mesh.indices;
    const tri = idx ? Math.floor(idx.length / 3) : Math.floor(p.length / 9);
    if (!tri) return { ccw: true, solid: false };
    const step = tri > 20000 ? Math.floor(tri / 20000) : 1;
    let vol = 0, taken = 0;
    for (let i = 0; i < tri; i += step) {
      const a = idx ? idx[i * 3] : i * 3, b = idx ? idx[i * 3 + 1] : i * 3 + 1, c = idx ? idx[i * 3 + 2] : i * 3 + 2;
      const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
      const bx = p[b * 3], by = p[b * 3 + 1], bz = p[b * 3 + 2];
      const cx = p[c * 3], cy = p[c * 3 + 1], cz = p[c * 3 + 2];
      vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
      taken++;
    }
    const span = Math.max(...mesh.bbox.max.map((v, i) => v - mesh.bbox.min[i])) || 1;
    const signed = vol / 6 * (tri / Math.max(1, taken));
    return { cw: signed < 0, solid: Math.abs(signed) > span * span * span * 0.015 };
  }

  /* 1×1 подкладка: незавершённый сэмплер в WebGL1 даёт чёрный, а не нейтральный цвет */
  function smallTex(gl, rgba) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return t;
  }

  /* ---------- HDR-окружение студии: свет через IBL, фон сцены не рисуется ---------- */
  const n3 = (x, y, z) => { const l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; };
  const lightDir = (az, el) => {
    const a = az * Math.PI / 180, e = el * Math.PI / 180;
    return [Math.cos(e) * Math.sin(a), Math.sin(e), Math.cos(e) * Math.cos(a)];
  };
  /* настройки света: ползунки панели «Свет» правят их, конфиг выгружается в JSON */
  const LIGHT = {
    exposure: 1, spec: 1, sky: 0.42, ground: 0.06,
    keyAz: -33, keyEl: 34, keyInt: 4.5, sharp: 3.5,
    fillAz: 56, fillEl: 17, fillInt: 1.8,
    rimAz: -18, rimEl: 12, rimInt: 2.4
  };
  const LIGHT_DEFAULT = { ...LIGHT };
  const LIGHT_SPEC = [
    { head: true, key: 'General' },
    { key: 'exposure', label: 'Exposure', min: 0.2, max: 3, step: 0.01 },
    { key: 'spec', label: 'Specular', min: 0, max: 3, step: 0.01 },
    { key: 'sky', label: 'Sky', min: 0, max: 1.5, step: 0.01 },
    { key: 'ground', label: 'Ground', min: 0, max: 0.6, step: 0.01 },
    { head: true, key: 'Key light' },
    { key: 'keyAz', label: 'Azimuth', min: -180, max: 180, step: 1, deg: true },
    { key: 'keyEl', label: 'Elevation', min: -10, max: 90, step: 1, deg: true },
    { key: 'keyInt', label: 'Intensity', min: 0, max: 10, step: 0.1 },
    { key: 'sharp', label: 'Sharpness', min: 1, max: 12, step: 0.1 },
    { head: true, key: 'Fill light' },
    { key: 'fillAz', label: 'Azimuth', min: -180, max: 180, step: 1, deg: true },
    { key: 'fillEl', label: 'Elevation', min: -10, max: 90, step: 1, deg: true },
    { key: 'fillInt', label: 'Intensity', min: 0, max: 6, step: 0.1 },
    { head: true, key: 'Rim light' },
    { key: 'rimAz', label: 'Azimuth', min: -180, max: 180, step: 1, deg: true },
    { key: 'rimEl', label: 'Elevation', min: -10, max: 90, step: 1, deg: true },
    { key: 'rimInt', label: 'Intensity', min: 0, max: 6, step: 0.1 }
  ];
  let envCache = null;
  function buildEnv() {
    envCache = null;
    const W = 256, H = 128;
    const raw = new Float32Array(W * H * 3);
    const keys = [
      { d: lightDir(LIGHT.keyAz, LIGHT.keyEl), wide: LIGHT.keyInt, kw: LIGHT.sharp, core: LIGHT.keyInt * 0.35, kc: 24, tint: [1, 0.98, 0.94] },
      { d: lightDir(LIGHT.fillAz, LIGHT.fillEl), wide: LIGHT.fillInt, kw: 4, core: 0, kc: 1, tint: [0.82, 0.88, 1] },
      { d: lightDir(LIGHT.rimAz, LIGHT.rimEl), wide: LIGHT.rimInt, kw: 5, core: 0, kc: 1, tint: [0.9, 0.95, 1] }
    ];
    for (let y = 0; y < H; y++) {
      const phi = (y + 0.5) / H * Math.PI;
      const sy = Math.cos(phi), sr = Math.sin(phi);
      for (let x = 0; x < W; x++) {
        const th = (x + 0.5) / W * Math.PI * 2;
        const dx = sr * Math.sin(th), dy = sy, dz = sr * Math.cos(th);
        let r = 0.16 + LIGHT.sky * Math.max(dy, 0) + LIGHT.ground * Math.max(-dy, 0);
        let g = r, b = r * 1.06;
        for (const k of keys) {
          const c = Math.max(dx * k.d[0] + dy * k.d[1] + dz * k.d[2], 0);
          const l = Math.pow(c, k.kw) * k.wide + Math.pow(c, k.kc) * k.core;
          r += l * k.tint[0]; g += l * k.tint[1]; b += l * k.tint[2];
        }
        const i = (y * W + x) * 3;
        raw[i] = r; raw[i + 1] = g; raw[i + 2] = b;
      }
    }
    const sample = (x, y, z) => {
      const u = Math.atan2(z, x) / (Math.PI * 2) + 0.5;
      const v = Math.acos(Math.max(-1, Math.min(1, y))) / Math.PI;
      const fx = u * W, fy = Math.max(0, Math.min(H - 1, v * H - 0.5));
      const x0 = Math.floor(fx) % W, x1 = (x0 + 1) % W, y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1);
      const tx = fx - Math.floor(fx), ty = fy - y0;
      const a = (y0 * W + x0) * 3, b = (y0 * W + x1) * 3, c = (y1 * W + x0) * 3, d = (y1 * W + x1) * 3;
      const o = [0, 0, 0];
      for (let k = 0; k < 3; k++) o[k] = (raw[a + k] * (1 - tx) + raw[b + k] * tx) * (1 - ty) + (raw[c + k] * (1 - tx) + raw[d + k] * tx) * ty;
      return o;
    };
    // диффузное освещение: среднее по косинусно-взвешенной полусфере (фибоначчи-спираль)
    const iw = 64, ih = 32, T = 96, ga = Math.PI * (3 - Math.sqrt(5));
    const irr = new Float32Array(iw * ih * 3);
    for (let y = 0; y < ih; y++) {
      const phi = (y + 0.5) / ih * Math.PI;
      const sy = Math.cos(phi), sr = Math.sin(phi);
      for (let x = 0; x < iw; x++) {
        const th = (x + 0.5) / iw * Math.PI * 2;
        const nx = sr * Math.sin(th), ny = sy, nz = sr * Math.cos(th);
        let t1 = sr > 1e-4 ? [-nz / sr, 0, nx / sr] : [1, 0, 0];
        const t2 = [ny * t1[2] - nz * t1[1], nz * t1[0] - nx * t1[2], nx * t1[1] - ny * t1[0]];
        const acc = [0, 0, 0];
        let wsum = 0;
        for (let i = 0; i < T; i++) {
          const z = (i + 0.5) / T, r = Math.sqrt(Math.max(0, 1 - z * z)), a = i * ga;
          const s = sample(t1[0] * Math.cos(a) * r + t2[0] * Math.sin(a) * r + nx * z,
            t1[1] * Math.cos(a) * r + t2[1] * Math.sin(a) * r + ny * z,
            t1[2] * Math.cos(a) * r + t2[2] * Math.sin(a) * r + nz * z);
          acc[0] += s[0] * z; acc[1] += s[1] * z; acc[2] += s[2] * z;
          wsum += z;
        }
        const o = (y * iw + x) * 3;
        irr[o] = acc[0] / wsum; irr[o + 1] = acc[1] / wsum; irr[o + 2] = acc[2] / wsum;
      }
    }
    const blurMap = (map, sigma) => {
      const { data: a, w: aw, h: ah } = map;
      let src = a;
      const k = Math.max(1, Math.ceil(sigma * 2));
      for (let p = 0; p < 2; p++) {
        const out = new Float32Array(aw * ah * 3);
        for (let y = 0; y < ah; y++) for (let x = 0; x < aw; x++) {
          const acc = [0, 0, 0];
          let wsum = 0;
          for (let s = -k; s <= k; s++) {
            const i = (y * aw + ((x + s + aw) % aw)) * 3;
            const wt = Math.exp(-0.5 * (s / sigma) * (s / sigma));
            acc[0] += src[i] * wt; acc[1] += src[i + 1] * wt; acc[2] += src[i + 2] * wt;
            wsum += wt;
          }
          const o = (y * aw + x) * 3;
          out[o] = acc[0] / wsum; out[o + 1] = acc[1] / wsum; out[o + 2] = acc[2] / wsum;
        }
        src = out;
      }
      return { data: src, w: aw, h: ah };
    };
    const downMap = (src, w, h, f) => {
      const ow = w / f, oh = h / f, out = new Float32Array(ow * oh * 3);
      for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
        const acc = [0, 0, 0];
        for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
          const i = ((y * f + dy) * w + x * f + dx) * 3;
          acc[0] += src[i]; acc[1] += src[i + 1]; acc[2] += src[i + 2];
        }
        const o = (y * ow + x) * 3;
        out[o] = acc[0] / (f * f); out[o + 1] = acc[1] / (f * f); out[o + 2] = acc[2] / (f * f);
      }
      return { data: out, w: ow, h: oh };
    };
    const specA = blurMap(blurMap({ data: raw, w: W, h: H }, 6), 3);
    const specB = blurMap(downMap(raw, W, H, 8), 2);
    envCache = { irr, iw, ih, specA, specB };
    return envCache;
  }

  function halfOf(v) {
    const f = new Float32Array(1); f[0] = v;
    const b = new Uint32Array(f.buffer)[0];
    const sign = (b >>> 16) & 0x8000, exp = (b >>> 23) & 0xff, man = b & 0x7fffff;
    const e = exp - 112;
    if (exp === 0 || e >= 31) return sign | (exp ? 0x7c00 : 0);
    return sign | (e << 10) | (man >> 13);
  }

  /* карта окружения в GL: RGBA16F во WebGL2, в WebGL1 — RGBA8 с масштабом (линейная фильтрация гарантирована) */
  function envFill(gl, tex, data, w, h, scale) {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const n = w * h;
    if (gl.isWebGL2) {
      const buf = new Uint16Array(n * 4);
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        buf[p] = halfOf(data[i * 3]); buf[p + 1] = halfOf(data[i * 3 + 1]); buf[p + 2] = halfOf(data[i * 3 + 2]); buf[p + 3] = halfOf(1);
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, buf);
    } else {
      const buf = new Uint8Array(n * 4);
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        buf[p] = Math.max(0, Math.min(255, Math.round(data[i * 3] / scale * 255)));
        buf[p + 1] = Math.max(0, Math.min(255, Math.round(data[i * 3 + 1] / scale * 255)));
        buf[p + 2] = Math.max(0, Math.min(255, Math.round(data[i * 3 + 2] / scale * 255)));
        buf[p + 3] = 255;
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    }
  }

  function envTex(gl, data, w, h, scale) {
    const t = gl.createTexture();
    envFill(gl, t, data, w, h, scale);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return t;
  }

  const envHolders = [];
  function lightUniforms(h) {
    h.gl.uniform1f(h.loc.exposure, LIGHT.exposure);
    h.gl.uniform1f(h.loc.specGain, LIGHT.spec);
  }
  function envSet(gl, loc) {
    const e = buildEnv();
    const scale = gl.isWebGL2 ? 1 : 16;
    gl.activeTexture(gl.TEXTURE4);
    const ir = envTex(gl, e.irr, e.iw, e.ih, scale);
    gl.activeTexture(gl.TEXTURE5);
    const sa = envTex(gl, e.specA.data, e.specA.w, e.specA.h, scale);
    gl.activeTexture(gl.TEXTURE6);
    const sb = envTex(gl, e.specB.data, e.specB.w, e.specB.h, scale);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(loc.irr, 4); gl.uniform1i(loc.specA, 5); gl.uniform1i(loc.specB, 6);
    gl.uniform1f(loc.irrScale, scale); gl.uniform1f(loc.specScale, scale);
    const h = { gl, loc, ir, sa, sb, scale };
    envHolders.push(h);
    lightUniforms(h);
    return h;
  }
  function refreshEnv() {
    const e = buildEnv();
    for (const h of envHolders) {
      h.gl.activeTexture(h.gl.TEXTURE4);
      envFill(h.gl, h.ir, e.irr, e.iw, e.ih, h.scale);
      h.gl.activeTexture(h.gl.TEXTURE5);
      envFill(h.gl, h.sa, e.specA.data, e.specA.w, e.specA.h, h.scale);
      h.gl.activeTexture(h.gl.TEXTURE6);
      envFill(h.gl, h.sb, e.specB.data, e.specB.w, e.specB.h, h.scale);
      h.gl.activeTexture(h.gl.TEXTURE0);
      lightUniforms(h);
    }
  }

  function makeGpuMesh(gl, mesh) {
    const bind = (data) => {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      return b;
    };
    const zeros = (n) => new Float32Array(n);
    let normals = mesh.normals;
    if (!normals || !normals.length) normals = computeNormals(mesh);
    const posBuf = bind(mesh.positions);
    const norBuf = bind(normals);
    const uvBuf = bind(mesh.uvs || zeros(mesh.vertices * 2));
    let ibo = null, indexType = 0, idx = mesh.indices;
    if (idx && idx.length) {
      let mx = 0;
      for (let i = 0; i < idx.length; i++) if (idx[i] > mx) mx = idx[i];
      // Тип массива и тип drawElements обязаны совпадать: Uint32 + UNSIGNED_SHORT читает
      // половину буфера и сдвигает индексы — геометрия превращается в рваные веера.
      if (mx <= 65535 && !(idx instanceof Uint16Array)) idx = Uint16Array.from(idx);
      else if (mx > 65535 && !(idx instanceof Uint32Array)) idx = Uint32Array.from(idx);
      indexType = idx instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
      ibo = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    }
    const upload = (t, fill) => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (t) {
        const stride = t.w * 4;
        let pixels = t.data;
        if (t.topDown) {
          // PNG движка лежит строками сверху вниз, а GL сэмплит v = 0 из первой строки — это низ изображения
          const flipped = new Uint8Array(t.data.length);
          for (let y = 0; y < t.h; y++) flipped.set(t.data.subarray(y * stride, (y + 1) * stride), (t.h - 1 - y) * stride);
          pixels = flipped;
        }
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, t.w, t.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, fill);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return tex;
    };
    const tex = upload(mesh.textures && mesh.textures[0], new Uint8Array([255, 255, 255, 255]));
    // карты приходят позже (viewerApi.update): здесь только те, что уже расшифрованы
    const maps = {};
    const src = mesh.maps || {};
    if (src.normal) maps.normal = upload(src.normal, new Uint8Array([128, 128, 255, 255]));
    if (src.roughness) maps.roughness = upload(src.roughness, new Uint8Array([255, 255, 255, 255]));
    if (src.metalness) maps.metalness = upload(src.metalness, new Uint8Array([255, 255, 255, 255]));
    const tanBuf = maps.normal ? bind(computeTangents(mesh)) : null;
    const colBuf = mesh.colors && mesh.colors.length ? bind(mesh.colors) : null;
    const w = meshWinding(mesh);
    return {
      name: mesh.name, mesh, posBuf, norBuf, uvBuf, ibo, indexType, tex, maps, tanBuf, colBuf,
      cw: w.cw, solid: w.solid,
      count: mesh.indices ? mesh.indices.length : mesh.vertices,
      center: [(mesh.bbox.min[0] + mesh.bbox.max[0]) / 2, (mesh.bbox.min[1] + mesh.bbox.max[1]) / 2, (mesh.bbox.min[2] + mesh.bbox.max[2]) / 2],
      radius: Math.max(...mesh.bbox.max.map((v, i) => (v - mesh.bbox.min[i]) / 2)) || 1
    };
  }

  /* освободить всё, что makeGpuMesh наделал, — одним местом, чтобы ни одна карта не осталась висеть */
  function disposeGpuMesh(gl, g) {
    if (!g) return;
    for (const b of [g.posBuf, g.norBuf, g.uvBuf, g.ibo, g.tanBuf, g.colBuf]) if (b) gl.deleteBuffer(b);
    const maps = g.maps || {};
    for (const t of [g.tex, maps.normal, maps.roughness, maps.metalness]) if (t) gl.deleteTexture(t);
  }

  /* касательные для карты нормалей: по UV и треугольникам, как в glTF */
  function computeTangents(mesh) {
    const out = new Float32Array(mesh.vertices * 3);
    const p = mesh.positions, uv = mesh.uvs, idx = mesh.indices;
    if (!uv) return out;
    const tri = idx ? idx.length / 3 : p.length / 9;
    for (let i = 0; i < tri; i++) {
      const a = idx ? idx[i * 3] : i * 3, b = idx ? idx[i * 3 + 1] : i * 3 + 1, c = idx ? idx[i * 3 + 2] : i * 3 + 2;
      const d1x = uv[b * 2] - uv[a * 2], d1y = uv[b * 2 + 1] - uv[a * 2 + 1];
      const d2x = uv[c * 2] - uv[a * 2], d2y = uv[c * 2 + 1] - uv[a * 2 + 1];
      const det = d1x * d2y - d2x * d1y;
      if (!det || det !== det) continue;
      const r = 1 / det;
      const e1 = [p[b * 3] - p[a * 3], p[b * 3 + 1] - p[a * 3 + 1], p[b * 3 + 2] - p[a * 3 + 2]];
      const e2 = [p[c * 3] - p[a * 3], p[c * 3 + 1] - p[a * 3 + 1], p[c * 3 + 2] - p[a * 3 + 2]];
      const s = [(d2y * e1[0] - d1y * e2[0]) * r, (d2y * e1[1] - d1y * e2[1]) * r, (d2y * e1[2] - d1y * e2[2]) * r];
      for (const v of [a, b, c]) { out[v * 3] += s[0]; out[v * 3 + 1] += s[1]; out[v * 3 + 2] += s[2]; }
    }
    for (let i = 0; i < out.length; i += 3) {
      const l = Math.hypot(out[i], out[i + 1], out[i + 2]);
      if (l > 1e-8) { out[i] /= l; out[i + 1] /= l; out[i + 2] /= l; }
    }
    return out;
  }

  function computeNormals(mesh) {
    const n = new Float32Array(mesh.positions.length);
    const idx = mesh.indices;
    const p = mesh.positions;
    const tri = idx ? idx.length / 3 : p.length / 9;
    for (let i = 0; i < tri; i++) {
      const a = idx ? idx[i * 3] : i * 3, b = idx ? idx[i * 3 + 1] : i * 3 + 1, c = idx ? idx[i * 3 + 2] : i * 3 + 2;
      const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
      const e1x = p[b * 3] - ax, e1y = p[b * 3 + 1] - ay, e1z = p[b * 3 + 2] - az;
      const e2x = p[c * 3] - ax, e2y = p[c * 3 + 1] - ay, e2z = p[c * 3 + 2] - az;
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      for (const v of [a, b, c]) { n[v * 3] += nx; n[v * 3 + 1] += ny; n[v * 3 + 2] += nz; }
    }
    for (let i = 0; i < n.length; i += 3) {
      const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
      n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
    }
    return n;
  }

  const FORMATS = [
    { id: 'glb', label: 'GLB', ext: '.GLB', hint: 'One file with textures and materials' },
    { id: 'obj', label: 'OBJ', ext: '.ZIP', hint: 'OBJ, MTL and PNG files' },
    { id: 'glb+obj', label: 'GLB + OBJ', ext: '.ZIP', hint: 'Both' },
    { id: 'stl', label: 'STL', ext: '.STL', hint: 'For 3D printing: geometry only' },
    { id: 'usdz', label: 'USDZ', ext: '.USDZ', hint: 'For augmented reality on iPhone and iPad' }
  ];

  /* Шпаргалка: [клавиша, что делает]. Английская строка — ключ словаря, русское раскладка не важна,
     клавиши читаются по event.code. */
  const KEYS = [
    ['Enter', 'Download the selected objects'],
    ['Esc', 'Close the editor'],
    ['A', 'Select all'],
    ['X', 'Select none'],
    ['I', 'Invert the selection'],
    ['↑ ↓', 'Move through the list'],
    ['Space', 'Pick the object in focus'],
    ['F', 'Fit the model into the view'],
    ['M', 'Clay view (no materials)'],
    ['P', 'Orthographic / perspective'],
    ['L', 'Compress GLB'],
    ['1 … 5', 'Choose the format'],
    ['V', 'Record a turntable'],
    ['?', 'Show this list']
  ];

  function estimate(meshes, format, jpeg) {
    let bytes = 0;
    for (const m of meshes) {
      bytes += m.vertices * (format === 'stl' ? 0 : 32) + m.triangles * (format === 'stl' ? 50 : 12);
      const t = m.textures && m.textures[0];
      if (!t || format === 'stl' || format === 'usdz') continue;
      // у мешей из движка есть готовый PNG — его размер точнее, чем площадь в пикселях
      const raw = t.bytes || t.w * t.h * 1.1;
      bytes += jpeg ? Math.min(raw, t.w * t.h * 0.4) : raw;
    }
    if (format === 'glb+obj') bytes *= 1.6;
    return bytes;
  }

  function openOverlay(source) {
    if (overlayEl) overlayEl.remove();
    keyOwner = null;
    activeUpdate = null;
    // поверх фуллскрина оверлей не виден, а залоченный курсор до него не дотянется
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      if (document.pointerLockElement) document.exitPointerLock();
    } catch (e) { /* не в этом фрейме */ }
    const restoreFocus = document.activeElement && document.activeElement.focus ? document.activeElement : null;
    // движок зовёт нас со своими мешами (тогда скачивание решает он), кнопка «просмотр» — с холстом
    const engineChoice = source && source.fromEngine ? source : null;
    const canvas = engineChoice ? source.canvas : source;
    if (canvas) canvas.__wrSkip = true;

    const css = CSS.split('__BASE__').join(settings.base || '');
    const host = document.createElement('div');
    host.id = 'wr-overlay';
    const root = host.attachShadow({ mode: 'open' });
    // стили внутри теневого корня: префлайт Tailwind и прочие глобальные правила страницы до них не достают
    let styleEl = null;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      root.adoptedStyleSheets = [sheet];
    } catch (e) {
      styleEl = document.createElement('style');
      styleEl.textContent = css;
    }

    host.setAttribute('role', 'dialog');
    host.setAttribute('aria-modal', 'true');
    host.setAttribute('aria-label', tt('CLIPER — model export'));
    host.tabIndex = -1;
    document.documentElement.appendChild(host);
    overlayEl = host;

    let meshes = [];
    let gpu = [];
    let format = 'glb';
    let materials = true;
    let perspective = true;
    let busy = false;
    let cancelled = false;
    let current = null;
    let rec = null;
    let hover = null;
    let closed = false;
    let vpMat = null, vpW = 1, vpH = 1;

    const cam = { yaw: 0.72, pitch: 0.34, dist: 4, target: [0, 0, 0], size: 1 };
    const CAM_PRESET = { front: [0, 0], side: [Math.PI / 2, 0], top: [0, Math.PI / 2 - 0.001], iso: [0.72, 0.34] };

    root.innerHTML = `
      <div class="wr-card">
      <header class="wr-top">
        <span class="wr-mark">${ICON.mark}</span>
        <span class="wr-brand">CLIPER</span>
        <span class="sp"></span>
        <button class="wr-rec" id="wr-rec" title="${tt('Record a 6-second turntable (V)')}">${ICON.video}<span id="wr-rec-t">${tt('Record turntable')}</span></button>
        <button class="wr-x" id="wr-close" title="${tt('Close (Esc)')}" aria-label="${tt('Close')}">${ICON.close}</button>
      </header>

      <aside class="wr-left">
        <div class="wr-scene">${ICON.layers}<span>${tt('Scene')}</span><span class="host" id="wr-host"></span></div>
        <div class="wr-h2">${tt('Objects')}</div>
        <div class="wr-sum" id="wr-sum">${tt('Reading the scene…')}</div>
        <div class="wr-tools">
          <button class="wr-tb" id="wr-all">${tt('All')}</button>
          <button class="wr-tb" id="wr-none">${tt('None')}</button>
          <button class="wr-tb" id="wr-inv">${tt('Invert')}</button>
        </div>
        <div class="wr-rows" id="wr-rows"></div>
      </aside>

      <section class="wr-view">
        <canvas id="wr-gl"></canvas>
        <div class="wr-vp">
          <button class="wr-pill" id="wr-mat" aria-pressed="true"><span class="d"></span><span id="wr-mat-t">${tt('Textured view')}</span></button>
          <button class="wr-pill" id="wr-lit" aria-pressed="false">${ICON.sun}<span>${tt('Light')}</span></button>
          <span class="sp"></span>
          <button class="wr-pill" id="wr-proj" aria-pressed="true">${ICON.grid}<span id="wr-proj-t">${tt('Perspective')}</span></button>
        </div>
        <div class="wr-giz" id="wr-giz"><canvas width="152" height="152"></canvas></div>
        <div class="wr-lights" id="wr-lights" hidden></div>
        <div class="wr-vp-b">
          <span class="wr-note" id="wr-note"></span>
          <span class="sp"></span>
          <button class="wr-frame" id="wr-frame">${ICON.frame}<span>${tt('Frame selection')}</span></button>
        </div>
      </section>

      <aside class="wr-right">
        <div class="wr-eh">${ICON.down.replace('stroke-width="1.9"', 'stroke-width="1.8"')}<span class="t">${tt('Export')}</span><span class="ext" id="wr-ext">.GLB</span></div>
        <div class="wr-hr"></div>
        <button class="wr-dl" id="wr-dl">${ICON.down}<span id="wr-dl-t">${tt('Download')}</span></button>
        <div class="wr-fmts" id="wr-fmts" role="radiogroup" aria-label="${tt('Format')}">
          ${FORMATS.map((f) => `<button class="wr-f" role="radio" data-f="${f.id}" aria-checked="${f.id === 'glb'}" title="${tt(f.hint)}">${f.label}</button>`).join('')}
        </div>
        <label class="wr-opt" id="wr-light"><span class="bx">${ICON.check}</span><span>${tt('Compress GLB')}</span></label>
        <div class="wr-est" id="wr-est"></div>
        <button class="wr-cancel" id="wr-cancel">${ICON.undo}<span>${tt('Cancel')}</span></button>
        <div class="wr-prog" id="wr-prog" hidden>
          <div class="wr-ptxt" id="wr-ptxt">${tt('Preparing…')}</div>
          <div class="wr-bar"><i id="wr-bar"></i></div>
        </div>
        <div class="wr-meta" id="wr-meta"></div>
      </aside>

      <footer class="wr-foot">
        ${ICON.cube}
        <span>${tt('Drag: rotate')}</span><span>·</span><span>${tt('Shift + drag: pan')}</span><span>·</span><span>${tt('Wheel: zoom')}</span>
        <span class="sp"></span>
        <span class="g"><kbd>A</kbd> ${tt('all')}</span>
        <span class="g"><kbd>I</kbd> ${tt('invert')}</span>
        <span class="g"><kbd>M</kbd> ${tt('clay')}</span>
        <span class="g"><kbd>V</kbd> ${tt('turntable')}</span>
        <span class="g"><kbd>Enter</kbd> ${tt('Download')}</span>
        <span class="g"><kbd>Esc</kbd> ${tt('Close')}</span>
        <span class="g q" id="wr-keys-btn" tabindex="0" role="button" aria-expanded="false" aria-controls="wr-keys"><kbd>?</kbd> ${tt('shortcuts')}</span>
      </footer>

      <div class="wr-keys" id="wr-keys" hidden>
        <div class="kh">${tt('Keyboard')}</div>
        ${KEYS.map((k) => `<div class="k"><kbd>${k[0]}</kbd><span>${tt(k[1])}</span></div>`).join('')}
      </div>
      </div>`;
    if (styleEl) root.insertBefore(styleEl, root.firstChild);

    // страница не должна реагировать на то, что происходит внутри редактора
    for (const type of ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'mousemove', 'click', 'dblclick',
      'wheel', 'contextmenu', 'touchstart', 'touchmove', 'touchend', 'keydown', 'keyup', 'keypress'])
      host.addEventListener(type, (e) => e.stopPropagation());

    const $ = (id) => root.querySelector('#' + id);
    const glCanvas = $('wr-gl');
    ownCanvas(glCanvas);
    $('wr-host').textContent = location.host || tt('page');

    /* --- GL --- */
    let gl = null, prog = null, loc = {}, whiteTex = null, flatTex = null;
    let gridBuf = null, gridCount = 0;
    try {
      gl = glCanvas.getContext('webgl2', { antialias: true, alpha: true }) || glCanvas.getContext('webgl', { antialias: true, alpha: true });
    } catch (e) { gl = null; }
    // ядро отдаёт индексы Uint32Array: без расширения WebGL1 их не нарисовать
    if (gl) gl.getExtension('OES_element_index_uint');
    if (gl) {
      const sh = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader');
        return s;
      };
      try {
        prog = gl.createProgram();
        gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
        gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
        gl.bindAttribLocation(prog, 0, 'aPos');
        gl.bindAttribLocation(prog, 1, 'aNor');
        gl.bindAttribLocation(prog, 2, 'aUV');
        gl.bindAttribLocation(prog, 3, 'aTan');
        gl.bindAttribLocation(prog, 4, 'aCol');
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link');
        gl.useProgram(prog);
        loc = {
          proj: gl.getUniformLocation(prog, 'uProj'), view: gl.getUniformLocation(prog, 'uView'),
          normal: gl.getUniformLocation(prog, 'uNormal'), tex: gl.getUniformLocation(prog, 'uTex'),
          useTex: gl.getUniformLocation(prog, 'uUseTex'), clay: gl.getUniformLocation(prog, 'uClay'),
          color: gl.getUniformLocation(prog, 'uColor'), rough: gl.getUniformLocation(prog, 'uRough'), metal: gl.getUniformLocation(prog, 'uMetal'),
          alpha: gl.getUniformLocation(prog, 'uAlpha'),
          tint: gl.getUniformLocation(prog, 'uTint'),
          norTex: gl.getUniformLocation(prog, 'uNorTex'), roughTex: gl.getUniformLocation(prog, 'uRoughTex'),
          metalTex: gl.getUniformLocation(prog, 'uMetalTex'),
          useNor: gl.getUniformLocation(prog, 'uUseNor'), useRough: gl.getUniformLocation(prog, 'uUseRough'),
          useMetal: gl.getUniformLocation(prog, 'uUseMetal'), useColors: gl.getUniformLocation(prog, 'uUseColors'),
          irr: gl.getUniformLocation(prog, 'uIrr'), specA: gl.getUniformLocation(prog, 'uSpecA'),
          specB: gl.getUniformLocation(prog, 'uSpecB'), irrScale: gl.getUniformLocation(prog, 'uIrrScale'),
          specScale: gl.getUniformLocation(prog, 'uSpecScale'),
          exposure: gl.getUniformLocation(prog, 'uExposure'), specGain: gl.getUniformLocation(prog, 'uSpecGain')
        };
        gl.uniform1i(loc.norTex, 1);
        gl.uniform1i(loc.roughTex, 2);
        gl.uniform1i(loc.metalTex, 3);
        envSet(gl, loc);
        whiteTex = smallTex(gl, [255, 255, 255, 255]);
        flatTex = smallTex(gl, [128, 128, 255, 255]);
        gl.enable(gl.DEPTH_TEST);
        // Без отсечения: у вырванных мешей обход трианглов бывает в обе стороны.
        gl.disable(gl.CULL_FACE);
        gl.clearColor(0, 0, 0, 0);
      } catch (e) { prog = null; }
    }
    if (!gl || !prog) {
      const fb = document.createElement('div');
      fb.className = 'wr-fallback';
      fb.textContent = tt('3D preview is not available in this browser. The list still works.');
      glCanvas.parentElement.appendChild(fb);
    }

    function resize() {
      const r = glCanvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
      if (glCanvas.width !== w || glCanvas.height !== h) { glCanvas.width = w; glCanvas.height = h; }
      if (gl) gl.viewport(0, 0, w, h);
      return { w, h };
    }

    /* сетка пола под выделенным (или всей сценой): чуть ниже модели, чтобы собственный пол сцены её закрывал,
       а не спорил с ней по глубине; шаг подбирается так, чтобы линий было около десятка */
    function buildGrid() {
      gridBuf = null; gridCount = 0;
      if (!gl || !prog || !meshes.length) return;
      const sel = meshes.filter((m) => m.checked);
      const src = sel.length ? sel : meshes;
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (const m of src) for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], m.bbox.min[k]); hi[k] = Math.max(hi[k], m.bbox.max[k]);
      }
      const size = Math.max(hi[0] - lo[0], hi[2] - lo[2], 1e-3) * 1.6;
      const step = Math.pow(10, Math.floor(Math.log10(size / 4)));
      const cx = (lo[0] + hi[0]) / 2, cz = (lo[2] + hi[2]) / 2, y = lo[1] - size * 1e-3;
      const half = Math.ceil(size / 2 / step) * step;
      const lines = [];
      for (let t = -half; t <= half + 1e-9; t += step) {
        lines.push(cx + t, y, cz - half, cx + t, y, cz + half, cx - half, y, cz + t, cx + half, y, cz + t);
      }
      gridBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, gridBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(lines), gl.STATIC_DRAW);
      gridCount = lines.length / 3;
    }

    function render() {
      if (!gl || !prog) return;
      const { w, h } = resize();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      // при живом просмотре фон рисует CSS-градиент колонки, в запись облёта фон должен быть непрозрачным
      gl.clearColor(...(rec ? [0.133, 0.137, 0.149, 1] : [0, 0, 0, 0]));
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(prog);

      const aspect = w / h;
      const r = cam.size * 1.22;
      const near = Math.max(0.01, cam.dist * 0.01), far = cam.dist * 60 + r * 40;
      const proj = perspective ? persp(0.86, aspect, near, far)
        : ortho(-r * aspect, r * aspect, -r, r, near, far);
      const cd = perspective ? cam.dist : cam.dist * 2.4;
      const eye = [
        cam.target[0] + cd * Math.cos(cam.pitch) * Math.sin(cam.yaw),
        cam.target[1] + cd * Math.sin(cam.pitch),
        cam.target[2] + cd * Math.cos(cam.pitch) * Math.cos(cam.yaw)
      ];
      const view = lookAt(eye, cam.target, [0, 1, 0]);
      vpMat = mul4(proj, view); vpW = w; vpH = h;
      gl.uniformMatrix4fv(loc.proj, false, proj);
      gl.uniformMatrix4fv(loc.view, false, view);
      const n3 = new Float32Array([view[0], view[1], view[2], view[4], view[5], view[6], view[8], view[9], view[10]]);
      gl.uniformMatrix3fv(loc.normal, false, n3);
      gl.uniform1i(loc.tex, 0);

      const setAttr = (at, buf, size) => {
        if (buf) {
          gl.bindBuffer(gl.ARRAY_BUFFER, buf);
          gl.vertexAttribPointer(at, size, gl.FLOAT, false, 0, 0);
          gl.enableVertexAttribArray(at);
        } else gl.disableVertexAttribArray(at);
      };
      for (const g of gpu) {
        if (!g.mesh.checked) continue;
        const maps = g.maps || {};
        setAttr(0, g.posBuf, 3); setAttr(1, g.norBuf, 3); setAttr(2, g.uvBuf, 2);
        setAttr(3, maps.normal ? g.tanBuf : null, 3); setAttr(4, g.colBuf, 3);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, g.tex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, maps.normal || flatTex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, maps.roughness || whiteTex);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, maps.metalness || whiteTex);
        const hasTex = !!(g.mesh.textures && g.mesh.textures[0]);
        gl.uniform1f(loc.useTex, materials && hasTex ? 1 : 0);
        gl.uniform1f(loc.clay, materials && hasTex ? 0 : 1);
        gl.uniform1f(loc.useNor, materials && maps.normal ? 1 : 0);
        gl.uniform1f(loc.useRough, materials && maps.roughness ? 1 : 0);
        gl.uniform1f(loc.useMetal, materials && maps.metalness ? 1 : 0);
        gl.uniform1f(loc.useColors, materials && g.colBuf ? 1 : 0);
        const c = (g.mesh.material && g.mesh.material.baseColor) || [1, 1, 1];
        gl.uniform3f(loc.color, materials ? Math.min(1, c[0] + 0.15) : 1, materials ? Math.min(1, c[1] + 0.15) : 1, materials ? Math.min(1, c[2] + 0.15) : 1);
        const mat = g.mesh.material || {};
        gl.uniform1f(loc.rough, typeof mat.roughness === 'number' ? mat.roughness : (maps.roughness ? 1 : 0.55));
        gl.uniform1f(loc.metal, typeof mat.metalness === 'number' ? mat.metalness : (maps.metalness ? 1 : 0));
        gl.uniform1f(loc.alpha, 1);
        const hot = g.mesh === hover;
        gl.uniform3f(loc.tint, hot ? 0.14 : 0, hot ? 0.15 : 0, hot ? 0.19 : 0);
        if (g.solid) { gl.enable(gl.CULL_FACE); gl.frontFace(g.cw ? gl.CW : gl.CCW); } else gl.disable(gl.CULL_FACE);
        if (g.ibo) {
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.ibo);
          gl.drawElements(gl.TRIANGLES, g.count, g.indexType, 0);
        } else gl.drawArrays(gl.TRIANGLES, 0, g.count);
      }
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.disable(gl.CULL_FACE);
      gl.uniform1f(loc.useTex, 0);
      gl.uniform1f(loc.useNor, 0);
      gl.uniform1f(loc.useRough, 0);
      gl.uniform1f(loc.useMetal, 0);
      gl.uniform1f(loc.useColors, 0);
      gl.uniform1f(loc.clay, 1);
      gl.uniform3f(loc.color, 0.62, 0.66, 0.74);
      gl.uniform3f(loc.tint, 0, 0, 0);
      setAttr(3, null, 3); setAttr(4, null, 3);
      if (gridBuf && gridCount) {
        gl.uniform1f(loc.alpha, 0.22);
        setAttr(1, null, 3); setAttr(2, null, 2);
        gl.bindBuffer(gl.ARRAY_BUFFER, gridBuf);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(0);
        gl.drawArrays(gl.LINES, 0, gridCount);
      }
      // исключённые объекты видны полупрозрачным силуэтом: понятно, что именно сняли с экспорта
      if (!rec) {
        gl.uniform1f(loc.alpha, 0.13);
        gl.uniform3f(loc.color, 0.62, 0.66, 0.74);
        gl.uniform3f(loc.tint, 0, 0, 0);
        setAttr(3, null, 3); setAttr(4, null, 3);
        for (const g of gpu) {
          if (g.mesh.checked) continue;
          gl.uniform1f(loc.alpha, g.mesh === hover ? 0.3 : 0.13);
          gl.bindBuffer(gl.ARRAY_BUFFER, g.posBuf); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
          gl.bindBuffer(gl.ARRAY_BUFFER, g.norBuf); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
          gl.bindBuffer(gl.ARRAY_BUFFER, g.uvBuf); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
          if (g.ibo) {
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.ibo);
            gl.drawElements(gl.TRIANGLES, g.count, g.indexType, 0);
          } else gl.drawArrays(gl.TRIANGLES, 0, g.count);
        }
      }
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      drawGizmo();
    }

    /* --- гизмо осей --- */
    const gizCanvas = $('wr-giz').querySelector('canvas');
    const g2 = gizCanvas.getContext('2d');
    function drawGizmo() {
      const s = gizCanvas.width, c = s / 2, R = s * 0.33;
      g2.clearRect(0, 0, s, s);
      g2.save();
      g2.strokeStyle = 'rgba(255,255,255,.10)';
      g2.lineWidth = 2;
      g2.beginPath(); g2.arc(c, c, s * 0.42, 0, Math.PI * 2); g2.stroke();
      const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
      const axes = [
        { v: [1, 0, 0], col: '#ff6b6b', lab: 'X' },
        { v: [0, 1, 0], col: '#7ee08a', lab: 'Y' },
        { v: [0, 0, 1], col: '#7aa2ff', lab: 'Z' }
      ];
      const pr = (v) => {
        const x = v[0] * cy - v[2] * sy;
        const z = v[0] * sy + v[2] * cy;
        const y = v[1] * cp - z * sp;
        const dep = v[1] * sp + z * cp;
        return { x: c + x * R, y: c - y * R, d: dep };
      };
      axes.map((a) => ({ a, p: pr(a.v) })).sort((m, n) => m.p.d - n.p.d).forEach(({ a, p }) => {
        g2.strokeStyle = a.col; g2.lineWidth = 3.4; g2.globalAlpha = p.d < 0 ? 0.45 : 1;
        g2.beginPath(); g2.moveTo(c, c); g2.lineTo(p.x, p.y); g2.stroke();
        g2.fillStyle = a.col;
        g2.beginPath(); g2.arc(p.x, p.y, 5.2, 0, Math.PI * 2); g2.fill();
        g2.globalAlpha = 1;
        g2.fillStyle = '#101013';
        g2.font = '600 ' + Math.round(s * 0.085) + 'px Inter, sans-serif';
        g2.textAlign = 'center'; g2.textBaseline = 'middle';
        g2.fillText(a.lab, p.x, p.y + 0.5);
      });
      g2.restore();
    }
    $('wr-giz').addEventListener('click', (ev) => {
      const b = $('wr-giz').getBoundingClientRect();
      const x = (ev.clientX - b.left) / b.width - 0.5, y = 0.5 - (ev.clientY - b.top) / b.height;
      if (Math.hypot(x, y) > 0.46) return;
      if (Math.abs(x) > Math.abs(y) * 0.7) { setCam(x > 0 ? 'side' : 'side', x > 0 ? -Math.PI / 2 : Math.PI / 2); return; }
      setCam(y > 0 ? 'top' : 'front');
    });

    function setCam(preset, fixedYaw) {
      const p = CAM_PRESET[preset] || CAM_PRESET.iso;
      cam.yaw = fixedYaw !== undefined ? fixedYaw : p[0];
      cam.pitch = p[1];
      requestRender();
    }

    let raf = 0;
    function requestRender() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }

    /* --- орбита --- */
    let drag = null;
    glCanvas.addEventListener('pointerdown', (e) => {
      glCanvas.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 2, moved: 0 };
    });
    glCanvas.addEventListener('pointermove', (e) => {
      if (!drag) { hoverAt(e); return; }
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY;
      drag.moved += Math.abs(dx) + Math.abs(dy);
      if (drag.pan) {
        const k = cam.dist * 0.0016;
        const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
        cam.target[0] -= (dx * cy - dy * sy * 0.4) * k;
        cam.target[2] -= (dx * sy + dy * cy * 0.4) * k;
        cam.target[1] += dy * k;
      } else {
        cam.yaw -= dx * 0.008;
        cam.pitch = Math.max(-1.5, Math.min(1.5, cam.pitch + dy * 0.008));
      }
      requestRender();
    });
    const endDrag = (e) => {
      if (drag && drag.moved < 5) pickAt(e.clientX, e.clientY);
      drag = null;
    };
    glCanvas.addEventListener('pointerup', endDrag);
    glCanvas.addEventListener('pointercancel', () => { drag = null; });
    glCanvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      cam.dist = Math.max(0.05, Math.min(4000, cam.dist * (1 + Math.sign(e.deltaY) * 0.09)));
      requestRender();
    }, { passive: false });
    glCanvas.addEventListener('contextmenu', (e) => e.preventDefault());
    glCanvas.addEventListener('dblclick', () => frameAll());

    /* --- подсветка объекта под курсором: тот же отклик и у списка, и у вида --- */
    let hoverTimer = 0, hoverPt = null;
    function setHover(m) {
      if (hover === m) return;
      const prev = hover;
      hover = m || null;
      if (prev) { const r = findRow(prev.name); if (r) r.classList.remove('hov'); }
      if (hover) { const r = findRow(hover.name); if (r) r.classList.add('hov'); }
      requestRender();
    }
    function hoverAt(e) {
      hoverPt = { x: e.clientX, y: e.clientY };
      if (hoverTimer) return;
      hoverTimer = setTimeout(() => {
        hoverTimer = 0;
        const p = hoverPt;
        hoverPt = null;
        if (!p || !gl || !prog || rec) return;
        const b = glCanvas.getBoundingClientRect();
        let m = null;
        try { m = pickMeshAt(p.x - b.left, p.y - b.top, b.width, b.height); } catch (err) { m = null; }
        setHover(m);
      }, 60);
    }
    glCanvas.addEventListener('pointerleave', () => {
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = 0; }
      hoverPt = null;
      setHover(null);
    });

    /* --- клик по холсту: точечный пик, как в референсе --- */
    let pickProg = null, pickLoc = null, pickFbo = null, pickTex = null, pickDep = null, pickW = 0, pickH = 0;
    const PICK_VS = 'attribute vec3 aPos;uniform mat4 uVP;void main(){gl_Position=uVP*vec4(aPos,1.0);}';
    const PICK_FS = 'precision mediump float;uniform vec3 uId;void main(){gl_FragColor=vec4(uId,1.0);}';
    function ensurePick(w, h) {
      if (pickProg === false) return false;
      if (!pickProg) {
        const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
          if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) return null; return s; };
        const vs = sh(gl.VERTEX_SHADER, PICK_VS), fs = sh(gl.FRAGMENT_SHADER, PICK_FS);
        if (!vs || !fs) { gl.deleteProgram(pickProg); pickProg = false; return false; }
        const p = gl.createProgram();
        gl.attachShader(p, vs); gl.attachShader(p, fs); gl.bindAttribLocation(p, 0, 'aPos'); gl.linkProgram(p);
        gl.deleteShader(vs); gl.deleteShader(fs);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { gl.deleteProgram(p); pickProg = false; return false; }
        pickProg = p;
        pickLoc = { vp: gl.getUniformLocation(p, 'uVP'), id: gl.getUniformLocation(p, 'uId') };
      }
      if (pickProg === false || !pickProg) return false;
      if (pickFbo && pickW === w && pickH === h) return true;
      const prev = gl.getParameter(gl.FRAMEBUFFER);
      if (pickTex) gl.deleteTexture(pickTex);
      if (pickDep) gl.deleteRenderbuffer(pickDep);
      if (pickFbo) gl.deleteFramebuffer(pickFbo);
      pickTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, pickTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      pickDep = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, pickDep);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w, h);
      pickFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, pickFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pickTex, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, pickDep);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      if (!ok) { gl.deleteFramebuffer(pickFbo); pickFbo = null; }
      pickW = ok ? w : 0; pickH = ok ? h : 0;
      return ok;
    }
    function pickMeshAt(sx, sy, w, h) {
      const scale = Math.min(1, 1024 / Math.max(1, w, h));
      const pw = Math.max(1, Math.round(w * scale)), ph = Math.max(1, Math.round(h * scale));
      if (!ensurePick(pw, ph) || !vpMat) return null;
      const prevFbo = gl.getParameter(gl.FRAMEBUFFER);
      const prevProg = gl.getParameter(gl.CURRENT_PROGRAM);
      gl.bindFramebuffer(gl.FRAMEBUFFER, pickFbo);
      gl.viewport(0, 0, pw, ph);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.DEPTH_TEST); gl.depthMask(true);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(pickProg);
      gl.uniformMatrix4fv(pickLoc.vp, false, vpMat);
      gl.disableVertexAttribArray(1); gl.disableVertexAttribArray(2);
      gl.disableVertexAttribArray(3); gl.disableVertexAttribArray(4);
      gl.enableVertexAttribArray(0);
      let ids = null;
      for (let i = 0; i < gpu.length; i++) {
        const g = gpu[i];
        gl.bindBuffer(gl.ARRAY_BUFFER, g.posBuf);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
        const id = i + 1;
        gl.uniform3f(pickLoc.id, ((id >> 16) & 255) / 255, ((id >> 8) & 255) / 255, (id & 255) / 255);
        if (g.ibo) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.ibo); gl.drawElements(gl.TRIANGLES, g.count, g.indexType, 0); }
        else gl.drawArrays(gl.TRIANGLES, 0, g.count);
      }
      const buf = new Uint8Array(4);
      const px = Math.max(0, Math.min(pw - 1, Math.round(sx * scale)));
      const py = Math.max(0, Math.min(ph - 1, Math.round(ph - 1 - sy * scale)));
      gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const id = (buf[0] << 16) | (buf[1] << 8) | buf[2];
      if (id >= 1 && id <= gpu.length) ids = gpu[id - 1].mesh;
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      gl.useProgram(prevProg);
      gl.viewport(0, 0, vpW, vpH);
      return ids;
    }
    function pickAt(cx, cy) {
      const b = glCanvas.getBoundingClientRect();
      if (cx < b.left || cx > b.right || cy < b.top || cy > b.bottom) return;
      const x = cx - b.left, y = cy - b.top;
      let best = null;
      if (gl && prog) { try { best = pickMeshAt(x, y, b.width, b.height); } catch (e) { best = null; } }
      if (!best) best = boxPick(x, y, b.width, b.height);
      if (!best) return;
      best.checked = !best.checked;
      current = best.name;
      root.querySelectorAll('.wr-row.cur').forEach((r) => r.classList.remove('cur'));
      syncRow(best);
      updateSummary();
      requestRender();
    }
    /* запасной вариант, если ID-проход недоступен: рамка меша на экране + ближняя глубина */
    function boxPick(x, y, w, h) {
      let best = null, bd = Infinity;
      for (const g of gpu) {
        const box = screenBox(g.mesh, w, h);
        if (!box) continue;
        if (x < box.x0 - 4 || x > box.x1 + 4 || y < box.y0 - 4 || y > box.y1 + 4) continue;
        if (box.depth < bd) { bd = box.depth; best = g.mesh; }
      }
      return best;
    }
    /* экранная рамка меша: проецируем 8 углов его бокса и берём охват + ближнюю глубину */
    function screenBox(mesh, w, h) {
      if (!vpMat) return null;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, depth = Infinity, hit = false;
      for (let i = 0; i < 8; i++) {
        const p = ndc([
          i & 1 ? mesh.bbox.max[0] : mesh.bbox.min[0],
          i & 2 ? mesh.bbox.max[1] : mesh.bbox.min[1],
          i & 4 ? mesh.bbox.max[2] : mesh.bbox.min[2]
        ]);
        if (!p) continue;
        hit = true;
        const sx = (p.x * 0.5 + 0.5) * w, sy = (0.5 - p.y * 0.5) * h;
        if (sx < x0) x0 = sx;
        if (sx > x1) x1 = sx;
        if (sy < y0) y0 = sy;
        if (sy > y1) y1 = sy;
        if (p.z < depth) depth = p.z;
      }
      return hit ? { x0, y0, x1, y1, depth } : null;
    }
    function ndc(v) {
      const m = vpMat;
      if (!m) return null;
      const x = v[0], y = v[1], z = v[2];
      const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (Math.abs(cw) < 1e-6) return null;
      return {
        x: (m[0] * x + m[4] * y + m[8] * z + m[12]) / cw,
        y: (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw,
        z: (m[2] * x + m[6] * y + m[10] * z + m[14]) / cw
      };
    }

    /* --- рамка --- */
    function frameAll() {
      const sel = meshes.filter((m) => m.checked);
      const src = sel.length ? sel : meshes;
      if (!src.length) return;
      let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (const m of src) for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i], m.bbox.min[i]); max[i] = Math.max(max[i], m.bbox.max[i]);
      }
      cam.target = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
      const diag = Math.hypot(...max.map((v, i) => v - min[i])) || 1;
      cam.size = diag / 2;
      const rect = glCanvas.getBoundingClientRect();
      const aspect = Math.max(0.2, (rect.width || 1) / (rect.height || 1));
      let d = cam.size / Math.sin(0.43);
      if (aspect < 1) d /= aspect;
      cam.dist = perspective ? d * 1.12 : cam.size * 1.1;
      requestRender();
    }

    /* --- список объектов --- */
    const rowsEl = $('wr-rows');
    function renderList() {
      rowsEl.innerHTML = '';
      for (const m of meshes) {
        const row = document.createElement('div');
        row.className = 'wr-row' + (m.checked ? ' on' : ' off') + (current === m.name ? ' cur' : '');
        row.dataset.name = m.name;
        row.setAttribute('role', 'checkbox');
        row.setAttribute('aria-checked', String(m.checked));
        row.tabIndex = 0;
        const t = m.textures && m.textures[0];
        const th = thumbs.get(m.name);
        row.innerHTML =
          `<span class="wr-ck">${ICON.check}</span>` +
          (th ? `<img class="wr-th" alt="" src="${th}">` : `<span class="wr-th ph">${ICON.cube}</span>`) +
          `<span class="wr-nm"><span class="n"></span><span class="s"></span></span>`;
        const nameEl = row.querySelector('.n');
        nameEl.textContent = m.name;
        for (const [flag, label] of [[m.picked, tt('picked')], [m.background, tt('background')]]) {
          if (!flag) continue;
          const badge = document.createElement('span');
          badge.className = 'bg';
          badge.textContent = label;
          nameEl.appendChild(badge);
        }
        // вторая строка, как в макете: треугольники и либо размер базовой текстуры, либо габариты (плоскость даёт 0 по тонкой оси)
        const size = [0, 1, 2].map((k) => m.bbox.max[k] - m.bbox.min[k]);
        const big = Math.max(...size);
        const info = [pl(m.triangles, 'tri|tris')];
        if (t) info.push(t.w + ' × ' + t.h);
        else if (big > 0) info.push(size.map((n) => (n < big * 1e-4 ? 0 : n >= 100 ? String(Math.round(n)) : String(Number(n.toPrecision(3))))).join(' × '));
        row.querySelector('.s').textContent = info.join(' · ');
        row.addEventListener('click', () => {
          m.checked = !m.checked;
          current = m.name;
          root.querySelectorAll('.wr-row.cur').forEach((x) => x.classList.remove('cur'));
          syncRow(m); updateSummary(); requestRender();
        });
        row.addEventListener('mouseenter', () => setHover(m));
        row.addEventListener('mouseleave', () => setHover(null));
        rowsEl.appendChild(row);
      }
      watchThumbs();
    }
    /* CSS внутри модуля — наша строка стилей, поэтому ищем строку списка по dataset, а не через CSS.escape */
    function findRow(name) {
      for (const row of rowsEl.children) if (row.dataset && row.dataset.name === name) return row;
      return null;
    }
    function syncRow(m) {
      const row = findRow(m.name);
      if (!row) return;
      row.classList.toggle('on', m.checked);
      row.classList.toggle('off', !m.checked);
      row.classList.toggle('cur', current === m.name);
      row.setAttribute('aria-checked', String(m.checked));
    }
    function updateSummary() {
      const sel = meshes.filter((m) => m.checked);
      const tri = sel.reduce((a, m) => a + m.triangles, 0);
      $('wr-sum').textContent = tt('{selected} of {total} selected · {triangles}',
        { selected: sel.length, total: meshes.length, triangles: pl(tri, 'triangle|triangles') });
      const f = FORMATS.find((x) => x.id === format);
      $('wr-dl-t').textContent = sel.length ? tt('Download') + ' ' + pl(sel.length, 'object|objects') : tt('Download');
      $('wr-ext').textContent = f.ext;
      $('wr-dl').disabled = !sel.length || busy;
      $('wr-est').textContent = sel.length ? '≈ ' + fmtSize(estimate(sel, format, $('wr-light').classList.contains('on'))) : '';
    }

    $('wr-all').addEventListener('click', () => { meshes.forEach((m) => (m.checked = true)); renderList(); updateSummary(); requestRender(); });
    $('wr-none').addEventListener('click', () => { meshes.forEach((m) => (m.checked = false)); renderList(); updateSummary(); requestRender(); });
    $('wr-inv').addEventListener('click', () => { meshes.forEach((m) => (m.checked = !m.checked)); renderList(); updateSummary(); requestRender(); });

    $('wr-fmts').addEventListener('click', (e) => {
      const b = e.target.closest('.wr-f');
      if (!b) return;
      format = b.dataset.f;
      root.querySelectorAll('.wr-f').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      $('wr-light').classList.toggle('hide', format !== 'glb');

      updateSummary();
    });
    $('wr-light').addEventListener('click', () => { $('wr-light').classList.toggle('on'); updateSummary(); });
    $('wr-mat').addEventListener('click', () => {
      materials = !materials;
      $('wr-mat').setAttribute('aria-pressed', String(materials));
      $('wr-mat-t').textContent = materials ? tt('Textured view') : tt('Clay view');
      requestRender();
    });
    $('wr-proj').addEventListener('click', () => {
      perspective = !perspective;
      $('wr-proj').setAttribute('aria-pressed', String(perspective));
      $('wr-proj-t').textContent = perspective ? tt('Perspective') : tt('Orthographic');
      requestRender();
    });
    $('wr-frame').addEventListener('click', frameAll);
    $('wr-cancel').addEventListener('click', () => close());

    /* --- панель настройки света --- */
    let lightTimer = null;
    const lightRows = new Map();
    const lightFmt = (s, v) => (s.deg ? Math.round(v) + '°' : String(Math.round(v * 100) / 100));
    function buildLightPanel() {
      const box = $('wr-lights');
      box.textContent = '';
      lightRows.clear();
      for (const s of LIGHT_SPEC) {
        if (s.head) {
          const h = document.createElement('div');
          h.className = 'wr-lg';
          h.textContent = tt(s.key);
          box.appendChild(h);
          continue;
        }
        const row = document.createElement('label');
        row.className = 'wr-lr';
        const name = document.createElement('span');
        name.textContent = tt(s.label);
        const inp = document.createElement('input');
        inp.type = 'range'; inp.min = s.min; inp.max = s.max; inp.step = s.step; inp.value = LIGHT[s.key];
        const out = document.createElement('output');
        out.textContent = lightFmt(s, LIGHT[s.key]);
        inp.addEventListener('input', () => {
          LIGHT[s.key] = parseFloat(inp.value);
          out.textContent = lightFmt(s, LIGHT[s.key]);
          scheduleLightRefresh(s.key);
        });
        row.append(name, inp, out);
        box.appendChild(row);
        lightRows.set(s.key, { inp, out, s });
      }
      const foot = document.createElement('div');
      foot.className = 'wr-lf';
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.textContent = tt('Reset');
      reset.addEventListener('click', () => {
        Object.assign(LIGHT, LIGHT_DEFAULT);
        for (const [k, r] of lightRows) { r.inp.value = LIGHT[k]; r.out.textContent = lightFmt(r.s, LIGHT[k]); }
        scheduleLightRefresh('*');
      });
      const dl = document.createElement('button');
      dl.type = 'button';
      dl.textContent = tt('Download config');
      dl.addEventListener('click', () => {
        triggerDownload(new Blob([JSON.stringify({ app: 'CLIPER', type: 'light-config', version: 1, light: { ...LIGHT } }, null, 2)], { type: 'application/json' }), 'cliper-light.json');
      });
      foot.append(reset, dl);
      box.appendChild(foot);
    }
    function scheduleLightRefresh(key) {
      if (key === 'exposure' || key === 'spec') {
        for (const h of envHolders) lightUniforms(h);
        requestRender();
        return;
      }
      clearTimeout(lightTimer);
      lightTimer = setTimeout(() => { lightTimer = null; refreshEnv(); requestRender(); }, 90);
    }
    buildLightPanel();
    $('wr-lit').addEventListener('click', () => {
      const p = $('wr-lights');
      p.hidden = !p.hidden;
      $('wr-lit').setAttribute('aria-pressed', String(!p.hidden));
    });

    function setMeta(text, kind) {
      const el = $('wr-meta');
      el.textContent = text;
      el.className = 'wr-meta' + (kind ? ' ' + kind : '');
    }

    /* --- экспорт --- */
    async function doExport() {
      const sel = meshes.filter((m) => m.checked);
      if (!sel.length || busy) return;
      // захват шёл через движок: выбор уходит ему, а файлы пишет он же (камера, JPEG, zip, rip-info)
      if (engineChoice && engineChoice.resolve) {
        const decide = engineChoice.resolve;
        engineChoice.resolve = null;
        busy = true;
        $('wr-dl').disabled = true;
        $('wr-prog').hidden = false;
        $('wr-ptxt').textContent = tt('Building the file…');
        $('wr-bar').style.width = '60%';
        const choice = { selected: sel.map((m) => m.sourceIndex), format: format === 'glb+obj' ? 'both' : format,
          compact: $('wr-light').classList.contains('on') };
        close();
        decide(choice);
        return;
      }
      busy = true; cancelled = false;
      $('wr-dl').disabled = true;
      $('wr-prog').hidden = false;
      $('wr-ptxt').textContent = tt('Building the file…');
      $('wr-bar').style.width = '18%';
      try {
        const light = $('wr-light').classList.contains('on');
        const files = [];
        // формат и лёгкий GLB отдаёт движок: 'both' = OBJ + GLB, light = квантизация и JPEG
        const engineFormat = format === 'glb+obj' ? 'both' : format;
        $('wr-ptxt').textContent = tt('Building the file…');
        files.push(...await WR.export(sel, engineFormat, { compact: light, onProgress: (p, text) => {
          $('wr-bar').style.width = (20 + p * 60) + '%';
          if (text) $('wr-ptxt').textContent = text;
        } }));
        if (cancelled) { setMeta(tt('Cancelled, nothing was downloaded.'), 'err'); return; }
        $('wr-bar').style.width = '100%';
        const total = files.reduce((a, f) => a + f.blob.size, 0);
        for (const f of files) triggerDownload(f.blob, f.filename);
        const label = FORMATS.find((x) => x.id === format).label;
        logHistory({ format: label, filename: historyName(files), files: files.length, size: total, count: sel.length,
          textures: sel.reduce((a, m) => a + ((m.textures || []).length), 0), objects: historyObjects(sel),
          page: location.host, ts: Date.now() });
        setMeta(pl(files.length, 'file|files') + ' · ' + fmtSize(total), 'ok');
      } catch (err) {
        setMeta(tt('Failed: {error}', { error: String((err && err.message) || err) }), 'err');
      } finally {
        busy = false;
        $('wr-prog').hidden = true;
        $('wr-bar').style.width = '0';
        updateSummary();
      }
    }
    $('wr-dl').addEventListener('click', doExport);

    /* --- облёт (turntable) --- */
    const REC_LOCK = ['wr-all', 'wr-none', 'wr-inv', 'wr-frame', 'wr-rec', 'wr-dl'];
    function recordOrbit() {
      if (rec) return;
      if (!glCanvas.captureStream || typeof MediaRecorder === 'undefined') { setMeta(tt('This browser cannot record video.'), 'err'); return; }
      if (!meshes.some((m) => m.checked)) return;
      const stream = glCanvas.captureStream(30);
      const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
      let mr;
      try { mr = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 8000000 } : { videoBitsPerSecond: 8000000 }); }
      catch (e) { setMeta(tt('Failed: {error}', { error: String(e && e.message) }), 'err'); return; }
      const chunks = [];
      mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      mr.onerror = () => { /* записи здесь нет — просмотр продолжает работать */ };
      setHover(null);
      frameAll();
      const y0 = cam.yaw, t0 = performance.now();
      mr.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        cam.yaw = y0;
        rec = null;
        if (closed) return;
        if (chunks.length) {
          const blob = new Blob(chunks, { type: 'video/webm' });
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
          const name = 'cliper_' + (location.hostname || 'page') + '_' + stamp + '_turntable.webm';
          if (engine && engine.saveFile) engine.saveFile(name, blob);
          else triggerDownload(blob, name);
          logHistory({ format: 'WEBM', size: blob.size, count: meshes.filter((m) => m.checked).length, page: location.host, ts: Date.now() });
          setMeta(tt('Turntable saved') + ' · ' + fmtSize(blob.size), 'ok');
        }
        for (const id of REC_LOCK) $(id).disabled = false;
        $('wr-rec').classList.remove('on');
        $('wr-rec-t').textContent = tt('Record turntable');
        $('wr-prog').hidden = true;
        $('wr-bar').style.width = '0';
        updateSummary();
        requestRender();
      };
      mr.start(500);
      rec = mr;
      for (const id of REC_LOCK) $(id).disabled = true;
      $('wr-rec').classList.add('on');
      $('wr-prog').hidden = false;
      $('wr-ptxt').textContent = tt('Recording the turntable…');
      setMeta(tt('Recording a 6-second 360° turntable…'), 'ok');
      const step = () => {
        if (!rec) return;
        const p = Math.min(1, (performance.now() - t0) / 6000);
        cam.yaw = y0 + p * Math.PI * 2;
        render();
        $('wr-bar').style.width = Math.round(p * 100) + '%';
        $('wr-rec-t').textContent = tt('● {left} s', { left: Math.ceil(6 * (1 - p)) });
        if (p < 1) { requestAnimationFrame(step); return; }
        rec.stop();
      };
      requestAnimationFrame(step);
    }
    $('wr-rec').addEventListener('click', recordOrbit);

    /* --- карты материалов доходят от движка после открытия: пересобираем только этот меш --- */
    async function applyUpdate(index, mesh) {
      const m = meshes.find((x) => x.sourceIndex === index);
      if (!m || !gl || !prog || !mesh) return;
      m.maps = m.maps || {};
      let changed = false;
      for (const [key, field] of [['normal', 'normalTexture'], ['roughness', 'roughnessTexture'], ['metalness', 'metalnessTexture']]) {
        if (m.maps[key]) continue;
        const d = await decodeBlob(mesh[field]);
        if (d) { d.topDown = !!mesh.flipV; m.maps[key] = d; changed = true; }
      }
      if (typeof mesh.roughness === 'number') m.material.roughness = mesh.roughness;
      if (typeof mesh.metalness === 'number') m.material.metalness = mesh.metalness;
      if (mesh.colors && !m.colors) m.colors = mesh.colors;
      if (!changed) return;
      const at = gpu.findIndex((g) => g.mesh === m);
      if (at < 0) return;
      disposeGpuMesh(gl, gpu[at]);
      try { gpu[at] = makeGpuMesh(gl, m); } catch (e) { gpu.splice(at, 1); }
      requestRender();
    }

    /* --- закрытие --- */
    function close() {
      closed = true;
      if (engineChoice && engineChoice.resolve) {
        const giveUp = engineChoice.resolve;
        engineChoice.resolve = null;
        giveUp(null); // движок сообщит «отменено», ничего не скачается
      }
      if (rec) { try { rec.stop(); } catch (e) { /* ignore */ } rec = null; }
      freeThumbs();
      if (raf) cancelAnimationFrame(raf);
      if (gl) for (const g of gpu) disposeGpuMesh(gl, g);
      if (gl && gridBuf) gl.deleteBuffer(gridBuf);
      gridBuf = null; gridCount = 0;
      if (whiteTex) gl.deleteTexture(whiteTex);
      if (flatTex) gl.deleteTexture(flatTex);
      if (activeUpdate === applyUpdate) activeUpdate = null;
      host.remove();
      if (keyOwner === onKey) { keyOwner = null; window.removeEventListener('keydown', onKey, true); }
      overlayEl = null;
      if (restoreFocus && restoreFocus.focus) restoreFocus.focus();
    }
    $('wr-close').addEventListener('click', close);

    /* Клавиши ловим на window в capture: у страницы может свой Esc/Enter на document, и до редактора дело
       может не дойти. Пока редактор открыт — клавиатура наша. */
    /* Буквы берём из event.code: на русской раскладке «а» — это клавиша F, и сверять по event.key значит
       потерять половину сочетаний. Ctrl/Cmd/Meta/Alt оставляем браузеру и странице. */
    const letter = (e) => {
      const m = /^Key([A-Z])$/.exec(e.code || '');
      if (m) return m[1].toLowerCase();
      const k = String(e.key || '').toLowerCase();
      return k.length === 1 ? k : '';
    };
    const press = (id) => {
      const el = $(id);
      if (!el || el.classList.contains('hide') || el.disabled) return false;
      el.click();
      return true;
    };
    /* Курс по списку стрелками: тот же current, что кликает мышью, только без мыши. */
    const moveCurrent = (delta) => {
      if (!meshes.length) return;
      const at = meshes.findIndex((m) => m.name === current);
      const i = at < 0 ? (delta > 0 ? 0 : meshes.length - 1) : Math.min(Math.max(at + delta, 0), meshes.length - 1);
      current = meshes[i].name;
      root.querySelectorAll('.wr-row.cur').forEach((r) => r.classList.remove('cur'));
      syncRow(meshes[i]);
      const row = findRow(meshes[i].name);
      if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
      setHover(meshes[i]);
    };
    const toggleKeys = () => {
      const p = $('wr-keys');
      p.hidden = !p.hidden;
      $('wr-keys-btn').setAttribute('aria-expanded', String(!p.hidden));
    };
    const onKey = (e) => {
      if (keyOwner !== onKey) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        const lp = $('wr-lights');
        if (lp && !lp.hidden) { lp.hidden = true; $('wr-lit').setAttribute('aria-pressed', 'false'); return; }
        close(); return;
      }
      /* На кнопке или строке Enter/Space означают «нажать именно её» — не переспориваем браузер. */
      const ae = root.activeElement;
      if (ae && ae.id === 'wr-keys-btn' && (e.key === 'Enter' || e.code === 'Space')) { e.preventDefault(); toggleKeys(); e.stopImmediatePropagation(); return; }
      if ((e.key === 'Enter' || e.code === 'Space') && ae && (ae.tagName === 'BUTTON' || ae.classList.contains('wr-row'))) return;
      if (e.key === 'Enter') { e.preventDefault(); doExport(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveCurrent(e.key === 'ArrowDown' ? 1 : -1); e.stopImmediatePropagation(); return; }
      if (e.code === 'Space' || e.key === ' ') {
        const m = meshes.find((x) => x.name === current);
        if (!m) return;
        e.preventDefault();
        m.checked = !m.checked;
        syncRow(m); updateSummary(); requestRender();
        e.stopImmediatePropagation();
        return;
      }
      const num = /^Digit([1-5])$/.exec(e.code || '');
      if (num) {
        const f = root.querySelectorAll('.wr-f')[Number(num[1]) - 1];
        if (f) { e.preventDefault(); f.click(); e.stopImmediatePropagation(); }
        return;
      }
      const k = letter(e);
      if (k === '?' || k === 'h') { e.preventDefault(); toggleKeys(); e.stopImmediatePropagation(); return; }
      if (k === 'v') { e.preventDefault(); recordOrbit(); return; }
      if (k === 'f') { e.preventDefault(); frameAll(); return; }
      if (k === 'a' && press('wr-all')) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (k === 'x' && press('wr-none')) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (k === 'i' && press('wr-inv')) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (k === 'm' && press('wr-mat')) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (k === 'p' && press('wr-proj')) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (k === 'l' && press('wr-light')) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (e.key === 'Tab') {
        const f = [...root.querySelectorAll('button,[tabindex]')].filter((x) => x.offsetParent !== null);
        if (!f.length) return;
        const i = f.indexOf(root.activeElement);
        e.preventDefault();
        f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
      }
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    keyOwner = onKey;
    $('wr-keys-btn').addEventListener('click', toggleKeys);

    /* --- загрузка сцены --- */
    (async () => {
      setMeta(tt('Reading meshes…'));
      try {
        meshes = engineChoice ? await adaptMeshes(engineChoice.data.meshes) : await WR.getMeshes(canvas);
        // кнопка «просмотр» не несёт отметки о выборе — по умолчанию берём всё, кроме фонов
        if (!engineChoice) meshes.forEach((m) => { m.checked = !m.background; });
      } catch (e) { meshes = []; }
      if (!meshes.length) {
        rowsEl.innerHTML = '<div class="wr-note" style="max-width:100%">' + tt('No meshes here yet — move the model on the page and open the panel again.') + '</div>';
        $('wr-sum').textContent = tt('Nothing was captured yet.');
        setMeta(tt('Empty'), 'err');
        return;
      }
      const d = engineChoice && engineChoice.data ? engineChoice.data : {};
      if (d.format) format = d.format === 'both' ? 'glb+obj' : d.format;
      $('wr-light').classList.toggle('on', !!d.compact && format === 'glb');
      $('wr-light').classList.toggle('hide', format !== 'glb');

      root.querySelectorAll('.wr-f').forEach((x) => x.setAttribute('aria-checked', String(x.dataset.f === format)));
      updateSummary();
      gpu = [];
      if (gl && prog) for (const m of meshes) { try { gpu.push(makeGpuMesh(gl, m)); } catch (e) { /* skip */ } }
      buildGrid();
      renderList();
      updateSummary();
      frameAll();
      setMeta(triLabel(meshes.reduce((a, m) => a + m.triangles, 0)) + ' · ' + pl(meshes.length, 'object|objects'));
      watchThumbs();
    })();

    /* --- миниатюры ---
       рисуем только строки, которые видны или вот-вот появятся, и укладываемся в ~8 мс на кадр:
       на сцене с сотнями мешей полный перебор вешает вкладку */
    let tc = null, tgl = null, tp = null, TL = null, pumpOn = false;
    const todo = new Set();
    const thumbIO = gl && prog && typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          for (const en of entries) {
            if (!en.isIntersecting) continue;
            thumbIO.unobserve(en.target);
            wantThumb(en.target.dataset.name);
          }
        }, { root: rowsEl, rootMargin: '200px 0px' })
      : null;

    function setupThumbGL() {
      try {
        tc = document.createElement('canvas');
        tc.width = 96; tc.height = 96; tc.__wrSkip = true;
        ownCanvas(tc);
        tgl = tc.getContext('webgl2', { antialias: true, alpha: true, preserveDrawingBuffer: true }) ||
          tc.getContext('webgl', { antialias: true, alpha: true, preserveDrawingBuffer: true });
        if (!tgl) return false;
        tgl.getExtension('OES_element_index_uint');
        const sh = (type, src) => { const s = tgl.createShader(type); tgl.shaderSource(s, src); tgl.compileShader(s); return s; };
        tp = tgl.createProgram();
        tgl.attachShader(tp, sh(tgl.VERTEX_SHADER, VS));
        tgl.attachShader(tp, sh(tgl.FRAGMENT_SHADER, FS));
        tgl.bindAttribLocation(tp, 0, 'aPos'); tgl.bindAttribLocation(tp, 1, 'aNor'); tgl.bindAttribLocation(tp, 2, 'aUV');
        tgl.linkProgram(tp);
        if (!tgl.getProgramParameter(tp, tgl.LINK_STATUS)) return false;
        TL = {
          proj: tgl.getUniformLocation(tp, 'uProj'), view: tgl.getUniformLocation(tp, 'uView'),
          normal: tgl.getUniformLocation(tp, 'uNormal'), tex: tgl.getUniformLocation(tp, 'uTex'),
          useTex: tgl.getUniformLocation(tp, 'uUseTex'), clay: tgl.getUniformLocation(tp, 'uClay'),
          color: tgl.getUniformLocation(tp, 'uColor'), rough: tgl.getUniformLocation(tp, 'uRough'),
          metal: tgl.getUniformLocation(tp, 'uMetal'), alpha: tgl.getUniformLocation(tp, 'uAlpha'),
          irr: tgl.getUniformLocation(tp, 'uIrr'), specA: tgl.getUniformLocation(tp, 'uSpecA'),
          specB: tgl.getUniformLocation(tp, 'uSpecB'), irrScale: tgl.getUniformLocation(tp, 'uIrrScale'),
          specScale: tgl.getUniformLocation(tp, 'uSpecScale'),
          exposure: tgl.getUniformLocation(tp, 'uExposure'), specGain: tgl.getUniformLocation(tp, 'uSpecGain')
        };
        tgl.useProgram(tp);
        envSet(tgl, TL);
        tgl.enable(tgl.DEPTH_TEST);
        tgl.viewport(0, 0, 96, 96);
        return true;
      } catch (e) { tgl = null; return false; }
    }

    function drawThumb(m) {
      let g = null;
      try { g = makeGpuMesh(tgl, m); } catch (e) { return; }
      tgl.clearColor(0, 0, 0, 0);
      tgl.clear(tgl.COLOR_BUFFER_BIT | tgl.DEPTH_BUFFER_BIT);
      const span = Math.max(...m.bbox.max.map((v, k) => v - m.bbox.min[k])) || 1;
      const c = [(m.bbox.min[0] + m.bbox.max[0]) / 2, (m.bbox.min[1] + m.bbox.max[1]) / 2, (m.bbox.min[2] + m.bbox.max[2]) / 2];
      const d = span * 2.1;
      const view = lookAt([c[0] + d * 0.62, c[1] + d * 0.42, c[2] + d * 0.62], c, [0, 1, 0]);
      tgl.uniformMatrix4fv(TL.proj, false, persp(0.86, 1, Math.max(0.01, d * 0.02), d * 12));
      tgl.uniformMatrix4fv(TL.view, false, view);
      tgl.uniformMatrix3fv(TL.normal, false, new Float32Array([view[0], view[1], view[2], view[4], view[5], view[6], view[8], view[9], view[10]]));
      tgl.uniform1i(TL.tex, 0);
      const hasTex = !!(m.textures && m.textures[0]);
      tgl.uniform1f(TL.useTex, hasTex ? 1 : 0);
      tgl.uniform1f(TL.clay, hasTex ? 0 : 1);
      const col = (m.material && m.material.baseColor) || [1, 1, 1];
      tgl.uniform3f(TL.color, Math.min(1, col[0] + 0.15), Math.min(1, col[1] + 0.15), Math.min(1, col[2] + 0.15));
      tgl.uniform1f(TL.rough, typeof m.material.roughness === 'number' ? m.material.roughness : 0.55);
      tgl.uniform1f(TL.metal, typeof m.material.metalness === 'number' ? m.material.metalness : 0);
      tgl.uniform1f(TL.alpha, 1);
      tgl.bindBuffer(tgl.ARRAY_BUFFER, g.posBuf); tgl.vertexAttribPointer(0, 3, tgl.FLOAT, false, 0, 0);
      tgl.bindBuffer(tgl.ARRAY_BUFFER, g.norBuf); tgl.vertexAttribPointer(1, 3, tgl.FLOAT, false, 0, 0);
      tgl.bindBuffer(tgl.ARRAY_BUFFER, g.uvBuf); tgl.vertexAttribPointer(2, 2, tgl.FLOAT, false, 0, 0);
      tgl.enableVertexAttribArray(0); tgl.enableVertexAttribArray(1); tgl.enableVertexAttribArray(2);
      tgl.activeTexture(tgl.TEXTURE0); tgl.bindTexture(tgl.TEXTURE_2D, g.tex);
      if (g.solid) { tgl.enable(tgl.CULL_FACE); tgl.frontFace(g.cw ? tgl.CW : tgl.CCW); } else tgl.disable(tgl.CULL_FACE);
      if (g.ibo) { tgl.bindBuffer(tgl.ELEMENT_ARRAY_BUFFER, g.ibo); tgl.drawElements(tgl.TRIANGLES, g.count, g.indexType, 0); }
      else tgl.drawArrays(tgl.TRIANGLES, 0, g.count);
      let data = '';
      try { data = tc.toDataURL('image/png'); } catch (e) { data = ''; /* холст под замком из-за чужой текстуры */ }
      disposeGpuMesh(tgl, g);
      if (data) { thumbs.set(m.name, data); paintThumb(m.name); }
    }

    /* пересобирать весь список нельзя — теряется фокус и прокрутка, поэтому правим одну картинку */
    function paintThumb(name) {
      const row = findRow(name);
      const data = thumbs.get(name);
      if (!row || !data) return;
      let img = row.querySelector('img.wr-th');
      if (!img) {
        img = document.createElement('img');
        img.className = 'wr-th';
        img.alt = '';
        const ph = row.querySelector('.wr-th.ph');
        if (ph) ph.replaceWith(img);
        else row.insertBefore(img, row.querySelector('.wr-nm'));
      }
      if (img.getAttribute('src') !== data) img.src = data;
    }

    function pumpThumbs() {
      pumpOn = false;
      if (closed) { todo.clear(); return; }
      if (!tgl && !setupThumbGL()) { todo.clear(); return; }
      const start = performance.now();
      for (const name of todo) {
        todo.delete(name);
        const m = meshes.find((x) => x.name === name);
        if (m && m.vertices <= 400000) drawThumb(m);
        if (performance.now() - start > 8 && todo.size) break;
      }
      if (todo.size && !pumpOn) { pumpOn = true; requestAnimationFrame(pumpThumbs); }
    }

    function wantThumb(name) {
      if (!name) return;
      if (thumbs.get(name)) { paintThumb(name); return; }
      todo.add(name);
      if (!pumpOn) { pumpOn = true; requestAnimationFrame(pumpThumbs); }
    }

    function watchThumbs() {
      for (const row of rowsEl.children) {
        if (!row.dataset || !row.dataset.name) continue;
        if (thumbs.get(row.dataset.name)) { paintThumb(row.dataset.name); continue; }
        if (thumbIO) thumbIO.observe(row);
        else wantThumb(row.dataset.name);
      }
    }

    function freeThumbs() {
      if (thumbIO) thumbIO.disconnect();
      todo.clear();
      if (!tgl) return;
      const ext = tgl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
      tgl = null; tp = null; TL = null; tc = null;
    }

    const ro = new ResizeObserver(() => requestRender());
    ro.observe(glCanvas.parentElement);
    root.addEventListener('DOMNodeRemoved', () => ro.disconnect(), { once: true });
    setTimeout(() => ro.disconnect(), 600000);
    activeUpdate = applyUpdate;
    host.focus({ preventScroll: true });
  }

  registerViewer();
})();
