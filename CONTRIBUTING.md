# Contributing

Pull requests are welcome. Read this first — the project has a few unusual
constraints, and most of them are testable locally in a minute.

## Setup

No dependencies to install. Node 18+ and a Chromium browser are enough.

```bash
git clone <your-fork> && cd webgl-ripper
node tools/serve.mjs        # http://127.0.0.1:8877 — 6 test scenes
```

Load the folder as an unpacked extension (`chrome://extensions` → Developer
mode → Load unpacked). On Windows and Linux the harness uses Edge by default,
because branded Chrome ignores `--load-extension`; point `WR_CHROME` at another
binary if you need to.

## Before you open a PR

```bash
npm run test:syntax     # node --check on every script, JSON validity, manifest integrity
npm run test:i18n       # every UI string has a translation
npm test                # end-to-end: real browser, real hotkeys, real exports
npm run test:pages      # popup / options / history
npm run build           # release archive lands in dist/
```

`npm run check` runs the fast three (syntax, i18n, build) — that is exactly what
CI does. The browser suites are local-only: they need a Chromium that can load
an unpacked extension.

## House rules

* **Indentation follows the file.** `recorder.js` is tabs (it is a port of
  WebGLRipper and stays diffable against upstream). Everything CLIPER owns —
  `overlay.js`, `content.js`, `popup.js`, `i18n.js`, pages — is 2 spaces.
* **Comments in the language already used in that file.** Russian in CLIPER's UI
  code, English in the ported engine.
* **No new strings without a translation.** Add the English key to `i18n.js`
  with its Russian value; plurals go through `plural(n, 'one|other')`. The
  engine receives the same table, so page-side statuses translate too.
* **Never touch the network.** The extension's whole trust story is that it
  cannot phone home. No `fetch`, no remote fonts, no CDN — fonts are subset and
  bundled in `fonts/`.
* **The engine seam is the only API between worlds.** Editor code talks to the
  capture engine through `window[Symbol.for('cliper.engine')]`
  (`registerViewer`, `ownCanvas`, `saveFile`, `t`, `plural`). Do not reach into
  engine internals from the overlay.
* **Anything the editor draws must be registered as its own canvas** via
  `ownCanvas`, otherwise the recorder rips the ripper.
* **Hotkeys bind by `event.code`, not `event.key`** — the layout must not change
  what a key does.

## Testing changes to capture

`test/` holds the fixtures: `demo.html` (offline, three meshes with procedural
textures), `raw-webgl.html` (no libraries), `many.html` (dozens of meshes),
`scene4.html`, `three-cube.html`, `three-gltf.html` (real GLB). If you fix a bug
that only shows on a particular engine shape, add a fixture for it.

Useful tools:

* `tools/verify-glb.mjs` — parses exported GLB and asserts chunk structure.
* `tools/probe-hit.mjs` — dumps what `readPixels` sees per frame; used to prove
  the SwiftShader flakiness described below.
* `tools/shot-editor.mjs` — opens the editor for real and writes a screenshot.

**Known CI limitation.** Headless browsers fall back to SwiftShader, where
`readPixels` on the default framebuffer alternates between the rendered frame
and the clear colour. Click-to-pick therefore cannot be asserted pixel-exactly
in an automated run; the suite asserts the command chain
(`picking → capturing → export/error`) and the pixel behaviour is verified on a
real GPU.

## Scope

The acceptance bar for the engine is full feature parity with upstream
WebGLRipper. If something upstream does and CLIPER does not, that is a bug —
open an issue or send a PR.
