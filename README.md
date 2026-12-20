<div align="center">

<img src="docs/banner.svg" alt="CLIPER — rip 3D models out of any WebGL page" width="100%">

**Rips the 3D scene you can see on any WebGL page — geometry, materials, textures — and hands it to you as GLB, OBJ, STL or USDZ.**

Nothing is uploaded. No account. No server. The model is rebuilt from the draw calls your own GPU already made.

[![version](https://img.shields.io/badge/version-1.3.2-5081ff)](CHANGELOG.md)
[![license: MIT](https://img.shields.io/badge/license-MIT-2c323d)](LICENSE)
[![manifest v3](https://img.shields.io/badge/manifest-v3-2c323d)](manifest.json)
[![Chrome 121+](https://img.shields.io/badge/Chrome-121%2B-2c323d)](#install)
[![Firefox 128+](https://img.shields.io/badge/Firefox-128%2B-2c323d)](#install)
[![no network](https://img.shields.io/badge/network-never-2c323d)](#privacy)

[Install](#install) · [Quick start](#quick-start) · [Editor](#the-editor) · [Formats](#formats) · [Settings](#settings) · [How it works](#how-it-works) · [Development](#development)

**English** · [Русский](README.ru.md)

</div>

---

## Why

Most 3D on the web is not a file. It is a live scene: geometry streamed into buffers, materials assembled from shaders, textures bound at draw time. There is no download link to grab, and "save page" gives you an empty `<canvas>`.

CLIPER hooks the WebGL context, records what the page actually submitted, and reconstructs the meshes on your machine. You get the object you were looking at — in the pose you were looking at it — in a format Blender, Unity, three.js, Quick Look and Cura all read.

## What you get

| | |
|---|---|
| **Geometry** | every mesh drawn in the captured frame, with real vertex positions, normals, UVs and vertex colours |
| **Materials** | PBR metallic-roughness from `KHR_materials_*`, plus base/normal/emissive/occlusion textures |
| **Textures** | read back from the GPU at their true resolution, flipped and colour-managed correctly |
| **Selection** | rip the whole frame, or click one object to rip only that object |
| **Filtering** | shadow/depth passes, full-screen post passes, duplicate draws, gizmos and UI overlays are dropped automatically |
| **Poses** | skinned or morphed characters are baked in the pose on screen by re-running the page's own vertex shader (WebGL 2) |
| **Camera** | the page camera is written into the file, so Blender opens on the same view |
| **Editor** | a preview of the rip before you commit: rotate, pick meshes, check triangle counts, choose the format |
| **History** | every rip with thumbnails, host, object/texture counts and what was left out |

## Install

CLIPER is not on the Chrome Web Store yet, so load it unpacked:

1. Grab the archive from the **Releases** page of this repository, or clone it.
2. Open `chrome://extensions` (or `edge://extensions`).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `webgl-ripper/` folder.
5. Visit a page with 3D on it and press <kbd>Insert</kbd>.

**Firefox:** open `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on* → pick `manifest.json`. Temporary add-ons are unloaded when Firefox closes.

<details>
<summary><b>Building a distributable archive</b></summary>

```bash
npm run build          # → dist/cliper-v1.3.2.zip (store-ready) + dist/unpacked/
npm run build -- --store   # also prints the file list and byte sizes
```

The build copies only runtime files (see [`scripts/build.mjs`](scripts/build.mjs)): no tests, no fixtures, no screenshots.
</details>

## Quick start

1. Open a page showing a 3D model. Move it a little — the capture waits for the next rendered frame.
2. Press <kbd>Insert</kbd> (or click the toolbar icon → **Rip next frame**).
3. The editor opens over the page with every object it found, already selected.
4. Rotate, deselect the junk, pick a format, hit **Download**.

Want one object only? Press <kbd>Shift</kbd> + <kbd>Insert</kbd>, then click it in the page.

![The CLIPER editor: object list with thumbnails, viewport with gizmo, export panel and the hotkey sheet](docs/images/editor.png)

## The editor

| Column | What lives there |
|---|---|
| **Scene** | host and frame the rip came from, object list with a thumbnail, triangle count and bounding size per mesh, *All / None / Invert* |
| **Viewport** | orbit / pan / dolly, axis gizmo, material vs. clay shading, perspective vs. orthographic, turntable recording |
| **Export** | format chips, size estimate, per-object selection summary, what was left out and why |

The footer always shows the live hints; <kbd>?</kbd> opens the full sheet.

### Keyboard

Layout-independent (bound by `event.code`, so they work with a Cyrillic keyboard too).

| Key | Action |
|---|---|
| <kbd>A</kbd> / <kbd>X</kbd> / <kbd>I</kbd> | select all / none / invert |
| <kbd>↑</kbd> <kbd>↓</kbd> | move through the object list |
| <kbd>Space</kbd> | toggle the object in focus |
| <kbd>F</kbd> | fit the model into the view |
| <kbd>M</kbd> | clay view (no materials) |
| <kbd>P</kbd> | orthographic / perspective |
| <kbd>L</kbd> | light on / off |
| <kbd>1</kbd>–<kbd>5</kbd> | GLB / OBJ / GLB + OBJ / STL / USDZ |
| <kbd>V</kbd> | record a turntable |
| <kbd>Enter</kbd> | download the selection |
| <kbd>Esc</kbd> | close the editor |
| <kbd>?</kbd> or <kbd>H</kbd> | show the hotkey sheet |

## Formats

| Format | Contents | Notes |
|---|---|---|
| **GLB** | one binary file: meshes, PBR materials, embedded textures, camera | default, best fidelity |
| **OBJ** | `OBJ` + `MTL` + PNG textures in a zip | universal, no materials beyond diffuse/normal |
| **GLB + OBJ** | both, zipped | when you need OBJ for a legacy pipeline |
| **STL** | raw triangles | 3D printing — no UVs, no textures |
| **USDZ** | packaged Universal Scene Description | Quick Look, Vision Pro, Apple pipelines |

*Light GLB* swaps PNG textures for JPEG to cut file size by an order of magnitude; objects still import at the same scale.

## Settings

Every field on the options page has a hint explaining what breaks if you touch it.

| Group | Controls |
|---|---|
| **Interface** | language (auto / EN / RU), keep history, capture hotkey, pick hotkey, editor hotkey sheet |
| **Capture** | preview before download, skip duplicate draws, skip interface elements, characters in current pose |
| **Output** | format, light GLB, add page camera, zip vs. single file, scene layout, apply model matrix, centre model, compute normals, unflip textures, weld vertices, vertex colours |
| **Textures** | maximum texture resolution |
| **Advanced** | extra position / normal / UV / texture / matrix attribute names, debug mode |

## How it works

```
page (MAIN world)                     extension (ISOLATED world)
┌──────────────────────────────┐      ┌─────────────────────────────┐
│ recorder.js  ~204 KB         │      │ popup.js    toolbar UI      │
│  · wraps WebGL(2) contexts   │◄────►│ options.js  settings page   │
│  · records draw calls,       │channels│ history.js  rip log        │
│    buffers, uniforms, shaders│      │ settings.js defaults+hotkeys│
│  · rebuilds meshes on demand │      │ i18n.js     EN/RU dictionary│
│  · writes GLB/OBJ/STL/USDZ   │      └──────────┬──────────────────┘
│ overlay.js  editor + preview │                 │ chrome.storage
│  · registers itself through  │      ┌──────────▼──────────────────┐
│    Symbol.for('cliper.engine')│     │ background.js  service worker│
└──────────────────────────────┘      │  downloads · history · icons │
                                      └──────────────────────────────┘
```

* **`recorder.js`** is the capture engine, ported from [WebGLRipper](https://github.com/int3re/WebGLRipper) (MIT, © Rilshrink) and extended. It patches `HTMLCanvasElement.prototype.getContext`, keeps every buffer, uniform and program the page submits, and on capture replays the frame to recover transformed vertex data — including re-running the page's own vertex shader to bake posed characters.
* **`overlay.js`** is the editor. It talks to the engine only through the frozen seam `window[Symbol.for('cliper.engine')]`, which exposes `registerViewer`, `ownCanvas`, `saveFile`, `t` and `plural`. The editor's own canvas is registered so the recorder never rips itself.
* **Two worlds, two channels.** Page-side code cannot call `chrome.*`, so commands travel as `CustomEvent`s (`cliper:page` → `cliper:ext`) and status back as `state`/`text` messages.
* **Localization** lives in one dictionary: the English string is the key, `i18n.js` holds the Russian table and the plural rules, and the same table is handed to the engine so page-side statuses are translated too.

## Privacy

The extension declares `<all_urls>` because it must run inside the page to see WebGL — not to send anything anywhere.

* No network requests, no analytics, no update pings. The engine has no `fetch`/`XMLHttpRequest` path at all.
* Rips and history live in `chrome.storage` and your downloads folder, on your machine.
* `optional_permissions` for `downloads` are granted only when you first download something.

## Compatibility

| | |
|---|---|
| **Works** | three.js, Babylon.js, PlayCanvas, PixiJS, raw WebGL/WebGL 2, most product configurators and viewer widgets |
| **Needs a live frame** | capture waits for the next draw. If a page renders on demand only, move the model while you press <kbd>Insert</kbd>. A hidden/background tab stops rendering and times out after 15 s. |
| **Not captured** | WebGPU content, video textures behind DRM or protected buffers, geometry streamed from a worker into a context we never saw, meshes drawn into offscreen framebuffers that are never composited |
| **Textures** | read back from the GPU; compressed/protected sources can come out blank |
| **Browsers** | Chrome/Edge 121+, Firefox 128+ |

## Development

```bash
node tools/serve.mjs            # test host on http://127.0.0.1:8877 with 6 fixture scenes
npm test                        # end-to-end: loads the extension in headless Edge over CDP
npm run test:pages              # popup / options / history checks
npm run test:i18n               # every English key has a Russian translation
npm run build                   # release archive
```

The E2E suite drives a real browser: it installs the extension, opens each fixture, presses the real hotkeys, waits for the editor, toggles selection with the keyboard, exports every format to disk and re-reads the resulting GLB to assert the binary structure. Current status: **123/123** extension checks, **51/51** page checks.

Two things worth knowing before you touch the tests:

* Headless browsers fall back to SwiftShader, where `readPixels` on the default framebuffer flickers between the frame and the clear colour. Click-to-pick therefore cannot be asserted pixel-exactly in CI — the suite asserts the full command chain instead (`picking → capturing → export/error`). On a real GPU the pixel test passes; see [`tools/probe-hit.mjs`](tools/probe-hit.mjs).
* `tools/shots/`, `tools/backup/`, `tools/WebGLRipper/` and `tools/refs/` are scratch and vendor material, ignored by git.

### Repository layout

```
manifest.json          MV3 manifest (Chrome + Firefox)
recorder.js            capture engine, MAIN world
overlay.js             editor + preview, MAIN world
content.js             bridge, ISOLATED world
background.js          service worker: downloads, history, badges
popup.* / options.* / history.*   extension pages, share i18n.js + settings.js
i18n.js                EN/RU dictionary, plural rules, page translator
settings.js            shared defaults + hotkey parsing
_locales/              manifest-level strings (en, ru)
fonts/                 Inter + IBM Plex Mono subsets, incl. Cyrillic
icons/                 16/32/48/128
test/                  fixture scenes for manual and automated testing
tools/                 CDP harness, verifiers, screenshotter, local server
scripts/build.mjs      release packaging
tests/i18n-check.mjs   dictionary completeness
docs/                  banner, screenshots, store listing
```

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| *Waiting for the next frame…* forever | The page is not rendering: it is in a background tab, or renders only on interaction. Focus the tab and orbit the model. |
| *Nothing was found under the cursor* | You clicked background, a transparent part, or an effect pass. Zoom in and click the solid part of the mesh. |
| Model is inside-out or missing faces | The page culls faces by winding. Try *Apply model matrix* off, or rip the whole frame instead of one object. |
| Textures are black | Protected/compressed source. Try *Light GLB* off and a lower maximum texture resolution. |
| Wrong object was ripped | Turn on *Skip duplicate draws* and *Skip interface elements*. |
| Editor never opens | *Preview before download* is off, so the rip went straight to your downloads. |

## Credits

* **[WebGLRipper](https://github.com/int3re/WebGLRipper)** by Rilshrink and contributors — the capture engine in `recorder.js` is a port of it, kept under its original MIT terms ([CLIPER_ENGINE_LICENSE.txt](CLIPER_ENGINE_LICENSE.txt)).
* **[Inter](https://rsms.me/inter/)** and **[IBM Plex Mono](https://www.ibm.com/plex/)** for the typefaces.

## License

[MIT](LICENSE) for CLIPER. The ported capture engine remains MIT © Rilshrink — see [CLIPER_ENGINE_LICENSE.txt](CLIPER_ENGINE_LICENSE.txt). Both notices are shipped in every build.
