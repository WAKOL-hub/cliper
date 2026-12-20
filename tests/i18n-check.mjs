/* Полнота словаря: у каждой английской строки интерфейса обязан быть перевод.
   Строки берутся из вызовов tt()/t()/plural() в скриптах, из таблицы клавиш и из
   текстовых узлов страниц расширения. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

(0, eval)(read('i18n.js'));
const i18n = globalThis.CliperI18n;
if (!i18n) {
  console.log('FAIL  i18n.js не отдаёт CliperI18n — проверка не может ничего прочитать');
  process.exit(1);
}
i18n.use('ru');
const ru = i18n.strings;
if (!ru) {
  console.log('FAIL  словарь ru пуст');
  process.exit(1);
}

const SCRIPTS = ['recorder.js', 'overlay.js', 'content.js', 'popup.js', 'options.js', 'history.js', 'background.js', 'settings.js'];
const PAGES = ['popup.html', 'options.html', 'history.html'];

/* Ключ не обязан переводиться, если это не текст для человека. */
const SKIP_LITERALS = new Set(['English', 'Русский']);   // названия языков всегда на своём языке
const KEY_NAMES = new Set(['Insert', 'Delete', 'Backspace', 'Enter', 'Esc', 'Escape', 'Space', 'Tab',
  'Home', 'End', 'Page Up', 'Page Down', 'Ctrl', 'Alt', 'Shift', 'Meta', 'Win', 'Cmd', 'F1', 'F2', 'F3',
  'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12']);
/* Имена клавиш — это данные, а не проза: их подписывает CliperHotkey.label(). */
const isKeyName = (s) => s.split(/\s*\+\s*/).every((part) => KEY_NAMES.has(part.trim()));
const needsTranslation = (key) => {
  const s = key.trim();
  if (s.length < 2) return false;
  if (SKIP_LITERALS.has(s) || isKeyName(s)) return false;
  if (/[<>`{}$\\]|\%\d\$|https?:|\.js|\.css|\.png|\.glb|\.obj/.test(s)) return false;
  if (/^[a-z][a-zA-Z0-9_.\-]*$/.test(s)) return false;   // идентификатор: glb, crosshair, downloads.open
  if (/^v?\d[\d.]*$/.test(s)) return false;              // версия
  if (/^[\d.,\s%:+×-]+$/u.test(s)) return false;         // цифры и размеры
  if (/^(rgba?|#[0-9a-f]{3,8}|var\(|calc\(|px|em|ms)\b/i.test(s)) return false;
  if (/^[A-Z0-9_ +/↑↓…-]+$/.test(s)) return false;       // GLB, STL, Ctrl + Shift, ↑ ↓
  if (/^(wr-|set-|cliper-|__)/.test(s)) return false;    // имена классов и ключей
  return true;
};

const used = new Map();
const note = (key, where) => {
  const flat = key.replace(/\s+/g, ' ').trim();
  if (!needsTranslation(flat)) return;
  if (!used.has(flat)) used.set(flat, new Set());
  used.get(flat).add(where);
};

for (const file of SCRIPTS) {
  const src = read(file);
  /* tt('X'), t('X'), engine.t('X'), plural(n, 'X|Y') */
  for (const m of src.matchAll(/(?:\btt|\bt|\bplural)\(\s*(?:[A-Za-z0-9_$.]+\s*,\s*)?'((?:[^'\\]|\\.)*)'/g)) note(m[1], file);
  for (const m of src.matchAll(/(?:\btt|\bt|\bplural)\(\s*(?:[A-Za-z0-9_$.]+\s*,\s*)?"((?:[^"\\]|\\.)*)"/g)) note(m[1], file);
  /* таблицы вида [клавиша, описание] и { label: 'X', hint: 'Y' } */
  for (const m of src.matchAll(/\[\s*'(?:[^']*)'\s*,\s*'((?:[^'\\]|\\.)*)'\s*\]/g)) note(m[1], file + ' (таблица)');
  for (const m of src.matchAll(/\b(?:label|hint|title|desc|text):\s*'((?:[^'\\]|\\.)*)'/g)) if (/[a-z] [a-z]/i.test(m[1])) note(m[1], file + ' (описание)');
}

for (const file of PAGES) {
  /* Переводчик работает по текстовым узлам и пропускает KBD/CODE/SCRIPT/STYLE, поэтому
     инлайн-разметку сворачиваем в разделитель: фраза вокруг <code> — это два ключа, а не один. */
  const html = read(file)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(kbd|code)\b[\s\S]*?<\/\1>/gi, '<x></x>')
    .replace(/<\/?(b|i|em|strong|span|a|small)\b[^>]*>/gi, '<x>');
  for (const m of html.matchAll(/>([^<>]+)</g)) note(m[1], file);
  for (const m of html.matchAll(/\b(?:title|placeholder|aria-label)="([^"]+)"/g)) note(m[1], file + ' (атрибут)');
}

const missing = [...used].filter(([key]) => !(key in ru));
/* «мёртвые» ключи считаем только по явно статичным строкам: динамические ключи
   вида "Left out: {list}" подставляются в рантайме и из исходников не видны. */
const dead = Object.keys(ru).filter((key) => !used.has(key) && !key.includes('|') && !/[{}%]/.test(key) && /\s/.test(key));

for (const [key, where] of missing) {
  console.log(`FAIL  без перевода: ${JSON.stringify(key)}  ← ${[...where].join(', ')}`);
}

console.log(`\nключей в словаре ru: ${Object.keys(ru).length}, проверено строк: ${used.size}, без перевода: ${missing.length}`);
if (dead.length) console.log(`подсказка (не ошибка): ${dead.length} фраз словаря не найдены в статичных местах — ${dead.slice(0, 6).map((k) => JSON.stringify(k)).join(', ')}${dead.length > 6 ? ', …' : ''}`);
process.exit(missing.length ? 1 : 0);
