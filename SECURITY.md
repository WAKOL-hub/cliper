# Security policy

CLIPER runs inside every page you visit, so it is worth being explicit about what
it does with that position.

## What the extension can and cannot do

* It injects scripts at `document_start` into all http/https pages, because it has
  to wrap `getContext` before a page creates its WebGL context.
* It makes **no** network requests. There is no `fetch`, `XMLHttpRequest`,
  `WebSocket`, `EventSource` or `sendBeacon` anywhere in the shipped code, and no
  remote fonts or CDN assets. `tests/syntax-check.mjs` and code review both cover
  this.
* It does not read cookies, history, bookmarks, passwords or form fields, and it
  declares no permission that would allow it.
* Exported files and the rip history stay on your machine: `chrome.storage` plus
  your downloads folder.

## Reporting a vulnerability

Open a [private security advisory](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing/privately-reporting-a-security-vulnerability)
on the repository instead of a public issue. Expect a first response within a week.

Please include the browser, the extension version shown in the popup, and the page
or fixture where the problem reproduces.

## Scope that is deliberately not covered

* Ripping a model you do not own the rights to is your responsibility. The
  extension is a capture tool for content you are allowed to save — your own
  scenes, licensed assets you may archive, research and education.
* A malicious page cannot be defended against by this extension in either
  direction: it already runs in the page's world, and the page can already read
  anything the extension puts there. Anything that must be isolated from the page
  belongs in the isolated-world files (`content.js`, `popup.js`, `background.js`),
  which is exactly how the codebase is split.
