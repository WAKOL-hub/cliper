/* Иконки CLIPER: синяя скруглённая плитка + знак «выщипнутого» куба (та же геометрия, что в logo.svg). */
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (~c) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

function png(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const inPoly = (x, y, pts) => {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/* координаты знака из logo.svg (система 24×24) */
const RAW = {
  top: [[10.6, 5.2], [16.49, 8.6], [10.6, 12], [4.71, 8.6]],
  left: [[4.71, 8.6], [10.6, 12], [10.6, 18.8], [4.71, 15.4]],
  cut: [[12.77, 13.25], [18.66, 9.85], [18.66, 16.65], [12.77, 20.05]]
};
const CX = 11.685, CY = 12.625, HALF = 7.425;
const A1 = [148, 178, 255];
const A2 = [80, 129, 255];

/* раздувание полигона со скруглением углов: сдвиг граней наружу + срез острых вершин */
function inflate(pts, r) {
  const n = pts.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i], prev = pts[(i - 1 + n) % n], next = pts[(i + 1) % n];
    const d1 = norm(sub(p, prev)), d2 = norm(sub(next, p));
    const m = norm(add(d1, d2));
    const dot = d1[0] * d2[0] + d1[1] * d2[1];
    const scale = 1 / Math.max(0.35, Math.cos(Math.acos(Math.max(-1, Math.min(1, dot))) / 2));
    out.push([p[0] + m[0] * r * scale, p[1] + m[1] * r * scale]);
  }
  return out;
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const norm = (v) => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };

function render(size) {
  const ss = size <= 32 ? 6 : 4;
  const scale = size <= 16 ? 0.70 : 0.62;
  const k = scale / (HALF * 2);
  const pad = 0.5 - scale / 2;
  const map = (p) => [pad + (p[0] - (CX - HALF)) * k, pad + (p[1] - (CY - HALF)) * k];
  const rad = size <= 16 ? 0.26 : 0.225;
  const faces = [
    { pts: inflate(RAW.left.map(map), size <= 16 ? 0.006 : 0.010), col: [255, 255, 255], a: size <= 16 ? 0.72 : 0.55 },
    { pts: inflate(RAW.top.map(map), size <= 16 ? 0.006 : 0.010), col: [255, 255, 255], a: 1 },
    { pts: inflate(RAW.cut.map(map), size <= 16 ? 0.006 : 0.010), col: [255, 255, 255], a: 1 }
  ];
  const inRound = (x, y) => {
    const cx = Math.max(rad, Math.min(1 - rad, x));
    const cy = Math.max(rad, Math.min(1 - rad, y));
    return (x - cx) * (x - cx) + (y - cy) * (y - cy) <= rad * rad || (x > rad && x < 1 - rad) || (y > rad && y < 1 - rad);
  };
  const buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / size;
          const y = (py + (sy + 0.5) / ss) / size;
          if (!inRound(x, y)) continue;
          // плитка: вертикальный градиент фирменного синего
          let cr = A1[0] + (A2[0] - A1[0]) * y;
          let cg = A1[1] + (A2[1] - A1[1]) * y;
          let cb = A1[2] + (A2[2] - A1[2]) * y;
          for (const f of faces) {
            if (!inPoly(x, y, f.pts)) continue;
            cr = cr + (f.col[0] - cr) * f.a;
            cg = cg + (f.col[1] - cg) * f.a;
            cb = cb + (f.col[2] - cb) * f.a;
          }
          r += cr; g += cg; b += cb; a += 1;
        }
      }
      const n = ss * ss;
      const o = (py * size + px) * 4;
      buf[o] = Math.round(r / Math.max(1, a));
      buf[o + 1] = Math.round(g / Math.max(1, a));
      buf[o + 2] = Math.round(b / Math.max(1, a));
      buf[o + 3] = Math.round((a / n) * 255);
    }
  }
  return buf;
}

const outDir = path.join(__dirname, '..', 'icons');
fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(outDir, 'icon' + size + '.png'), png(size, size, render(size)));
  console.log('icon' + size + '.png written');
}
