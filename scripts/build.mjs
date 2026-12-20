/* Сборка релиза: dist/unpacked/ для «загрузить распакованным» и dist/cliper-vX.Y.Z.zip для магазина.
   В архив попадают только файлы рантайма. ZIP пишется на node:zlib, без внешних зависимостей. */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const out = path.join(dist, 'unpacked');
const verbose = process.argv.includes('--store') || process.argv.includes('--list');

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const version = manifest.version;

/* Явный список: молча упаковать тест или скриншот в релиз хуже, чем упасть. */
const FILES = [
  'manifest.json', 'recorder.js', 'overlay.js', 'content.js', 'background.js', 'settings.js', 'i18n.js',
  'popup.html', 'popup.css', 'popup.js',
  'options.html', 'options.css', 'options.js',
  'history.html', 'history.css', 'history.js',
  'logo.svg', 'LICENSE', 'CLIPER_ENGINE_LICENSE.txt'
];
const DIRS = ['_locales', 'icons', 'fonts'];

const walkFiles = (dir, base = dir, acc = []) => {
  for (const entry of fs.readdirSync(path.join(root, base), { withFileTypes: true })) {
    const rel = path.posix.join(base, entry.name);
    if (entry.isDirectory()) walkFiles(dir, rel, acc);
    else acc.push(rel);
  }
  return acc;
};

const wanted = [
  ...FILES.filter((f) => fs.existsSync(path.join(root, f))),
  ...DIRS.flatMap((d) => fs.existsSync(path.join(root, d)) ? walkFiles(d) : [])
];

const missing = FILES.filter((f) => !fs.existsSync(path.join(root, f)));
if (missing.length) {
  console.log('FAIL  нет файлов рантайма: ' + missing.join(', '));
  process.exit(1);
}

/* всё, на что ссылается манифест, обязано быть в подборке */
const referenced = [
  manifest.background?.service_worker, manifest.action?.default_popup, manifest.options_page,
  ...(manifest.content_scripts || []).flatMap((cs) => cs.js || []),
  ...Object.values(manifest.icons || {}), ...Object.values(manifest.action?.default_icon || {})
].filter(Boolean);
for (const rel of referenced) {
  if (!wanted.includes(rel.split(path.sep).join('/'))) {
    console.log(`FAIL  манифест ссылается на ${rel}, но он не входит в сборку`);
    process.exit(1);
  }
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const rel of wanted) {
  const to = path.join(out, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(root, rel), to);
}

/* ---------- zip (deflate, без зависимостей) ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const dosTime = (d) => ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
const dosDate = (d) => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;

const buildZip = (entries) => {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data, mtime } of entries) {
    const raw = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);
    const time = dosTime(mtime);
    const date = dosDate(mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);                 // имена в UTF-8
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(raw.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, raw, body);

    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(useDeflate ? 8 : 0, 10);
    head.writeUInt16LE(time, 12);
    head.writeUInt16LE(date, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(body.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(raw.length, 28);
    head.writeUInt32LE(0, 38);                      // внешние атрибуты: обычный файл
    head.writeUInt32LE(offset, 42);
    central.push(head, raw);

    offset += local.length + raw.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
};

const entries = wanted.map((rel) => ({
  name: rel,
  data: fs.readFileSync(path.join(out, rel)),
  mtime: fs.statSync(path.join(out, rel)).mtime
})).sort((a, b) => a.name.localeCompare(b.name));

const zipPath = path.join(dist, `cliper-v${version}.zip`);
fs.writeFileSync(zipPath, buildZip(entries));

const bytes = (n) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} МБ` : `${Math.round(n / 1024)} КБ`);
if (verbose) {
  for (const e of entries) console.log(`  ${e.name.padEnd(34)} ${bytes(e.data.length).padStart(9)}`);
}
const raw = entries.reduce((s, e) => s + e.data.length, 0);
console.log(`\nCLIPER v${version}: ${entries.length} файлов, ${bytes(raw)} → ${path.relative(root, zipPath)} (${bytes(fs.statSync(zipPath).size)})`);
console.log(`распакованная копия: ${path.relative(root, out)}/`);
