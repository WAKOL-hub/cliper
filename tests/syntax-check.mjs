/* Синтаксис всех исходников, валидность JSON и целостность манифеста.
   Работает без браузера — этот же файл гоняет CI. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', '.git', 'dist', 'shots', 'refs', 'backup', 'WebGLRipper']);

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() ? SKIP.has(entry.name) : entry.name.endsWith('.bak')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
};

let failed = 0;
const fail = (file, why) => { failed++; console.log(`FAIL  ${path.relative(root, file)} — ${why}`); };

const files = walk(root);
const js = files.filter((f) => /\.(js|mjs|cjs)$/.test(f));
for (const file of js) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    fail(file, String(err.stderr || err.message).split('\n').slice(0, 3).join(' '));
  }
}

const json = files.filter((f) => f.endsWith('.json'));
for (const file of json) {
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    fail(file, err.message);
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const listed = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  manifest.options_page,
  ...(manifest.content_scripts || []).flatMap((cs) => cs.js || []),
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {})
].filter(Boolean);
for (const rel of listed) {
  if (!fs.existsSync(path.join(root, rel))) fail(path.join(root, rel), 'referenced by manifest.json but missing');
}

for (const locale of manifest.default_locale ? [manifest.default_locale, 'ru'] : []) {
  const messages = path.join(root, '_locales', locale, 'messages.json');
  if (!fs.existsSync(messages)) { fail(messages, `default_locale "${locale}" has no catalog`); continue; }
  const keys = Object.keys(JSON.parse(fs.readFileSync(messages, 'utf8')));
  const used = new Set(JSON.stringify(manifest).match(/__MSG_(\w+)__/g)?.map((m) => m.slice(6, -2)) || []);
  for (const key of used) if (!keys.includes(key)) fail(messages, `manifest uses __MSG_${key}__ but it is not defined`);
}

console.log(`\n${js.length} скриптов, ${json.length} JSON, ${listed.length} ссылок манифеста — ${failed ? `${failed} ошибок` : 'ок'}`);
process.exit(failed ? 1 : 0);
