# Changelog

All notable changes to CLIPER are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/).

## [1.3.2] — 2026-12-20

First public release.

### Added

- **Capture engine ported from WebGLRipper** (`recorder.js`): WebGL/WebGL 2
  context wrapping, buffer/uniform/program recording, mesh reconstruction,
  PBR material and texture readback, GLB / OBJ / STL / USDZ writers.
- **In-page editor** (`overlay.js`): orbit / pan / dolly viewport, axis gizmo,
  per-object thumbnails, triangle counts and bounding sizes, selection
  controls, clay view, orthographic toggle, lighting toggle, turntable
  recording, live size estimate, left-out breakdown.
- **Click-to-pick capture**: arm with the pick hotkey, click one object, rip
  only that object.
- **Keyboard control inside the editor** — `A` `X` `I` `↑` `↓` `Space` `F` `M`
  `P` `L` `1`–`5` `V` `Enter` `Esc` `?`, bound by `event.code` so a Cyrillic
  layout works identically, plus an in-editor cheat sheet and a reference list
  on the options page.
- **Popup** with canvases detected on the page, last rip with thumbnails, rip
  and pick actions.
- **Editor lighting through an HDR environment map**: a procedural studio with
  soft boxes, image-based lighting (cosine-weighted irradiance plus two
  prefiltered specular levels) replaces the three analytic lights; the key
  soft box sits front-left so faces stay lit, and the scene backdrop is
  untouched.
- **Light adjustment panel** behind the sun pill in the viewport: exposure,
  specular, sky/ground dome and per-light azimuth, elevation, intensity and
  sharpness sliders with live values, reset to defaults, and a one-click JSON
  config download so a tuned setup can be shared back.
- **Rip history** page: host, format, object/texture counts, thumbnails, open
  file, show in folder.
- **Full settings surface** matching the upstream engine: preview before
  download, skip duplicate draws, skip interface elements, characters in
  current pose, output format, light GLB, page camera, zip vs. single file,
  scene layout, model matrix, centering, normals, texture flipping, vertex
  welding, vertex colors, max texture resolution, custom attribute names,
  debug mode.
- **Interface localization** (English + Russian) covering popup, options,
  history and the page-side editor and statuses, including plural rules.
- **Custom hotkeys** for capture and pick, recorded from the keyboard.
- **Brand**: hexagonal mark that doubles as an isometric cube, generated icon
  set, Inter + IBM Plex Mono subsets with Cyrillic coverage.
- **Test harness**: CDP end-to-end suite over real fixtures (123 checks), page
  checks for popup/options/history (51 checks), GLB structural verifier,
  i18n dictionary check, release build script.
- **Atlas-UV regression fixture** (`test/atlas-uv.html`) and the `uvcheck`
  probe (`tools/uvcheck.mjs`): a scene with a textured model, a second
  textured mesh and a solid viewer-background plane, verified end to end.

### Fixed

- The editor rendered English while engine statuses were Russian when opened
  from the popup without a fresh capture — the locale now travels with every
  settings push and is applied engine-side.
- Rounded corners of the popup and pages left a white fringe behind the card;
  the surface behind the radius is transparent now.
- The preview-range result timeline started at zero, which made range rips
  look shifted against the source.
- Model viewers that draw a solid-color ground plane with normals (Meshy's
  viewer does) exported it as an extra untextured "background" mesh. Flat
  1–4-vertex quads without texture or UV are now dropped as viewer chrome, so
  exports contain only the model and its textures.
- The editor preview sampled textures upside down: the engine stores PNGs
  top-down while WebGL reads `v = 0` from the first row, so hair picked up
  dress texels and vice versa on models with a texture atlas (Meshy). The
  preview now flips the rows on upload according to the engine's texture
  orientation; exported files were not affected.

## [Unreleased]

Planned:

- Blender add-on that imports a rip with the page camera and scale intact.
- Per-region undo inside the editor selection.
- Whole-clip re-render pass for scenes that draw the same mesh twice.
