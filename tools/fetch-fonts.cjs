/* Качает Inter + IBM Plex Mono (woff2) и пишет fonts/fonts.css с локальными путями. */
const https = require('https');
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const OUT = path.join(__dirname, '..', 'fonts');
fs.mkdirSync(OUT, { recursive: true });

const get = (url, bin) => new Promise((res, rej) => {
  https.get(url, { headers: { 'User-Agent': UA } }, (r) => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) return res(get(r.headers.location, bin));
    const c = [];
    r.on('data', (x) => c.push(x));
    r.on('end', () => res(bin ? Buffer.concat(c) : Buffer.concat(c).toString('utf8')));
    r.on('error', rej);
  }).on('error', rej);
});

const SPECS = [
  { fam: 'Inter', q: 'family=Inter:wght@400;500;600;700', slug: 'Inter', keep: ['400', '500', '600', '700'] },
  { fam: 'IBM+Plex+Mono', q: 'family=IBM+Plex+Mono:wght@400;500', slug: 'IBMPlexMono', keep: ['400', '500'] }
];

(async () => {
  let css = '';
  let total = 0;
  for (const s of SPECS) {
    const text = await get('https://fonts.googleapis.com/css2?' + s.q + '&display=block', false);
    const blocks = text.split('@font-face').slice(1);
    for (const b of blocks) {
      const w = (b.match(/font-weight:\s*(\d+)/) || [])[1];
      const url = (b.match(/url\((https:[^)]+\.woff2)\)/) || [])[1];
      const range = (b.match(/unicode-range:\s*([^;]+);/) || [])[1];
      if (!w || !url || !s.keep.includes(w)) continue;
      if (!range) continue;
      const isLatin = /U\+0000-00FF/.test(range);
      const isCyr = /U\+0400-045F/.test(range);
      if (!isLatin && !isCyr) continue;
      const buf = await get(url, true);
      if (!buf || buf.length < 500) continue;
      const file = `${s.slug}-${w}-${isCyr ? 'cyrillic' : 'latin'}.woff2`;
      fs.writeFileSync(path.join(OUT, file), buf);
      css += `@font-face{font-family:'${s.fam.replace(/\+/g, ' ')}';font-style:normal;font-weight:${w};font-display:block;src:url('${file}') format('woff2');unicode-range:${range.trim()}}\n`;
      console.log(file, buf.length);
      total++;
    }
  }
  fs.writeFileSync(path.join(OUT, 'fonts.css'), css);
  console.log('Итого файлов:', total);
})();
