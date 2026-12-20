# Store listing / листинг магазина

Тексты и обоснования для публикации. Готовые блоки — копировать как есть.

## Basic info

| Поле | Значение |
|---|---|
| Name | CLIPER — 3D model ripper |
| Short description (≤132 симв.) | EN: Rips 3D models out of any WebGL page — GLB, OBJ, STL, USDZ. Local only, nothing uploaded. |
| | RU: Достаёт 3D-модели с WebGL-страниц: GLB, OBJ, STL, USDZ. Всё локально, ничего не загружается. |
| Category | Developer Tools (альтернатива: Design & Theme / Productivity) |
| Languages | English, Русский |
| Website / Issue tracker | ссылка на репозиторий |

## Full description (EN)

```
CLIPER saves the 3D you are looking at. Most 3D on the web is not a file: it is a live
scene drawn with WebGL, with no download button and no model to grab. CLIPER hooks the
WebGL context, records what the page actually submitted, and rebuilds the meshes on your
machine.

One press of Insert opens an editor over the page: every object found, with a thumbnail,
triangle count and size. Rotate the model, deselect the junk, pick a format, download.
Shift+Insert instead rips only the object you click.

WHAT YOU GET
- Geometry: real vertex positions, normals, UVs, vertex colors
- Materials: PBR metallic-roughness, base/normal/emissive/occlusion textures
- Textures read back from the GPU at their real resolution
- Characters saved in the pose you see, not in a T-pose
- The page camera written into the file, so Blender opens on the same view
- Formats: GLB, OBJ + MTL + PNG, GLB + OBJ, STL for printing, USDZ for AR
- Rip history with thumbnails and a breakdown of what was left out

PRIVATE BY DESIGN
No account, no server, no analytics, no update pings. The extension makes no network
requests at all: everything happens inside the page you are on. Rips and history stay in
your browser storage and your downloads folder.

Editor hotkeys: A X I select, arrows move, Space toggles, F frame, M clay, P ortho,
L light, 1-5 format, V turntable, Enter download, Esc close, ? for the full sheet.
```

## Полное описание (RU)

```
CLIPER сохраняет то 3D, которое вы видите. Большая часть 3D в вебе — не файл, а живая
WebGL-сцена без кнопки скачивания. Расширение подвешивается к WebGL-контексту, записывает
то, что страница действительно отправила, и пересобирает меши на вашей машине.

Одно нажатие Insert открывает редактор над страницей: все найденные объекты с миниатюрой,
числом треугольников и размерами. Покрутите, снимите выбор с мусора, выберите формат,
скачайте. Shift+Insert сохраняет только тот объект, по которому вы кликнули.

ЧТО НА ВЫХОДЕ
- Геометрия: настоящие позиции вершин, нормали, UV, цвета вершин
- Материалы: PBR metallic-roughness, текстуры base/normal/emissive/occlusion
- Текстуры считываются с GPU в их реальном разрешении
- Персонажи сохраняются в позе с экрана, а не в T-pose
- Камера страницы записывается в файл: Blender открывается на том же ракурсе
- Форматы: GLB, OBJ + MTL + PNG, GLB + OBJ, STL для печати, USDZ для AR
- История рипов с миниатюрами и разбором того, что не вошло

ПРИВАТНОСТЬ
Никаких аккаунтов, серверов, аналитики и пингов обновлений. Расширение вообще не делает
сетевых запросов: всё происходит внутри страницы, на которой вы находитесь. Рипы и история
живут в хранилище браузера и в папке загрузок.

Клавиши редактора: A X I выбор, стрелки — список, Space — отметить, F — в кадр, M — без
материалов, P — ортография, L — свет, 1-5 — формат, V — облёт, Enter — скачать, Esc — закрыть,
? — полный список.
```

## Permission justification (спрашивает Chrome Web Store)

**Host permissions `<all_urls>`**
The extension must run inside the page to wrap `HTMLCanvasElement.prototype.getContext`
before the page creates its WebGL context. Without injection at `document_start` on every
origin there is nothing to record, and the product does not exist. The permission is used
only for in-page instrumentation: the code contains no `fetch`, `XMLHttpRequest`,
`WebSocket`, `EventSource` or `sendBeacon` call, and the extension declares no
`tabs`/`history`/`cookies` permissions. Data never leaves the browser.

**`storage`** — user settings and the local rip history.

**`downloads` / `downloads.open` (optional)** — requested at first download only, to save the
exported file and to offer "show in folder" / "open" from the history page.

**`commands`** — the two hotkeys. They are re-mappable on the options page.

## Single purpose

Save 3D models that a WebGL page renders, in standard interchange formats, entirely on the
user's machine.

## Privacy practices (форма магазина)

| Вопрос | Ответ |
|---|---|
| Authentication | Not used or transferred |
| Payment card / financial info | Not collected |
| Location | Not collected |
| Personal info / contacts | Not collected |
| Browser activity | Processed locally, never transferred |
| Website content | Processed locally, never transferred |
| User-generated content | Saved to the user's own downloads folder only |
| Active device / identifiers | Not collected |
| Privacy policy | Link to the repository README (Privacy section) |

## Screenshots для листинга

1600×1000 (или 1280×800), минимум 1, максимум 10. Подходят готовые:

| Файл | Что показывает |
|---|---|
| `docs/images/editor.png` | редактор: список объектов, вьюпорт, экспорт, шпаргалка |
| `docs/images/viewer-glb.png` | реальный GLB в редакторе |
| `docs/images/settings.png` | страница настроек |
| `docs/banner.svg` | шапка страницы расширения (экспортируйте в PNG 1280×800) |

## Release checklist

- [ ] `manifest.json` и `package.json` — одна версия
- [ ] `CHANGELOG.md` содержит эту версию
- [ ] `npm run check` зелёный
- [ ] `npm test` и `npm run test:pages` зелёные локально
- [ ] `npm run build` → `dist/cliper-vX.Y.Z.zip`
- [ ] ZIP распаковывается и загружается как unpacked extension
- [ ] Рип `three-gltf.html` открывается в Blender и в Quick Look
- [ ] GitHub Release: тег `vX.Y.Z`, ZIP + changelog
- [ ] Chrome Web Store: новый пакет + обоснования правок, если права менялись
