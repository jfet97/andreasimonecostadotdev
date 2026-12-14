# OCaml playground

An editable OCaml example that readers run in their own browser. Nothing is
evaluated on a server. A static page, the **runner**, holds the editor, the
controls and the output; it runs OCaml 5.5.2 in a Web Worker with the
reference `js_of_ocaml-toplevel` 6.5.0 worker. The blog embeds the runner in a
sandboxed iframe served from a **dedicated, cookie-free origin**. Code never
runs on the blog's own origin.

```
blog page (site origin)                 runner (dedicated origin)
  static <pre> + Run button   --click-->  iframe: editor, Run/Stop/Reset, output
  embed/ocaml-playground-embed.js           runner.js  (no eval, Trusted Types)
                                              └─ Web Worker: vendor/ocaml/worker.js
                                                 (eval allowed here only, no network)
```

| Path | Content |
| --- | --- |
| `app/` | The runner: the document root of the runner origin. |
| `app/_headers` | Response headers, in the Cloudflare Pages / Netlify format; the dev server applies it. |
| `app/vendor/ocaml/` | Toplevel assets, not in Git: `worker.js` (5.2 MB, 1.1 MB gzipped) and `stdlib.cmis.js` (0.3 MB). |
| `embed/ocaml-playground-embed.js` | Module for the blog that turns static examples into playgrounds. |
| `server/nginx.conf.template` | The same headers for an nginx container. |
| `toplevel/` | Pinned build of the toplevel assets, with their `SHA256SUMS`. |
| `scripts/toplevel.sh` | Builds, fetches or verifies the toplevel assets. |
| `dev/` | Local two-origin server and a stand-in blog page. |
| `test/smoke.mjs` | Headless Chrome smoke test. |

## Integration contract

### Blog side

Render each example as static markup. The module reads the source from the
`<pre>` text, so highlighted markup inside it is fine.

```html
<figure data-ocaml-playground data-runner="https://RUNNER_ORIGIN/" data-lang="en">
  <pre><code>let x = 1 + 1</code></pre>
  <button type="button" data-ocaml-playground-open>Run</button>
</figure>
```

```js
import { mountOcamlPlaygrounds } from '<path>/playground/embed/ocaml-playground-embed.js';
mountOcamlPlaygrounds(); // or mountOcamlPlaygrounds(containerElement)
```

- `data-runner`: the runner URL, from build configuration. It must use HTTPS
  (plain HTTP only on loopback) and a different origin from the page.
  Otherwise the example stays static and the button is hidden.
- `data-lang`: `en` (default) or `it`, for the runner's labels and messages.
- `data-title` (optional): the iframe title. The default is "OCaml playground" or
  "Playground OCaml".
- `data-ocaml-playground-state`, set by the module for styling: `ready`, `open`
  or `disabled`.
- Nothing loads before the click. The click replaces the figure content with
  `iframe.ocaml-playground-frame`, runs the example once and focuses the iframe.
  The parent styles the iframe's width and border; the module sets its height
  from the runner's size reports (160 to 1600 px).
- Theme: the module sends `light` or `dark` when `<html data-theme>` has that
  value, and `auto` otherwise. It updates open playgrounds when that attribute
  changes or the window receives `site-theme-change`. `setTheme(theme)` sends
  a theme explicitly; `currentTheme()` returns what the module would send.
- The blog's CSP must allow the runner in `frame-src` (or `child-src`). The
  module needs no inline script and no eval.

### Runner URL

`https://RUNNER_ORIGIN/#code=<base64url>&theme=<theme>&lang=<lang>&run=1&focus=1`. The fragment never
reaches the server.

| Parameter | Meaning |
| --- | --- |
| `code` | Initial source, UTF-8, base64url (base64 also accepted), at most 64 Ki characters. Default: a built-in sample. |
| `theme` | `light`, `dark` or `auto` (default: follow `prefers-color-scheme`). |
| `lang` | `en` (default) or `it`. |
| `run=1` | Run once on load. Honoured only inside a frame, where the reader clicked in the parent. |
| `focus=1` | Focus the Run button. The editor is not focused, so a phone keyboard does not open. |

### Messages

Parent to runner: post to the runner origin. The runner accepts messages only
from `window.parent`.

- `{ type: 'ocaml-playground:theme', theme: 'light' | 'dark' | 'auto' }`
- `{ type: 'ocaml-playground:source', source: string }`: replaces the code and the Reset target, and stops a running program.

Runner to parent, posted with target `*` because they carry no private data.
The parent must check `event.origin` and `event.source`; the module does.

- `{ type: 'ocaml-playground:ready', enabled: boolean }`
- `{ type: 'ocaml-playground:resize', height: number }`

### Runner behaviour

- **Run** (or Ctrl/Cmd+Enter in the editor) evaluates the whole code in a fresh
  toplevel environment. While it runs, the button becomes **Stop** (Esc in the
  editor does the same). **Reset** restores the initial code.
- Limits: 10 s per run, 64 Ki characters of output, 60 s to start the toplevel.
  Hitting a limit, or pressing Stop, terminates the worker; the next run starts
  a new one.
- Output, values and types, warnings and errors are inserted as text nodes
  only. A compile error offers a "Go to line" button that selects its range in
  the editor.
- The runner refuses to run, with a message, if its parent frame has the same
  origin.
- Tab indents; Esc, then Tab, leaves the editor. Status changes are announced
  through a `role="status"` region. On touch screens, buttons are at least
  44 px tall, the editor uses 16 px text, and long lines wrap.

## Local setup

```sh
playground/scripts/toplevel.sh build     # once; needs Docker BuildKit, about 5 min
node playground/dev/serve.mjs
```

| Origin | Serves |
| --- | --- |
| `http://localhost:8787/` | The runner, with the headers of `app/_headers`. Only `frame-ancestors` changes, to the dev origins. |
| `http://127.0.0.1:8788/` | A stand-in blog page that embeds the runner. |

`localhost` and `127.0.0.1` are different sites, so the runner shares neither
an origin nor cookies with Astro dev (`http://127.0.0.1:4321`) or the stand-in
page. With Astro dev, set the runner URL to `http://localhost:8787/`; both
Astro dev and the stand-in page are allowed to embed it. Set
`PLAYGROUND_FRAME_ANCESTORS` to allow other origins, and `PLAYGROUND_RUNNER_PORT`
or `PLAYGROUND_SITE_PORT` to change the ports.

## Production hosting

Use the [runner image and deployment recipe](../README.md#ocaml-examples).
Set the `PLAYGROUND_FRAME_ANCESTORS` build argument to the space-separated
origins that may embed the runner. The default allows `https://andreasimonecosta.dev`.
NGINX serves the precompressed `.gz` files written by `toplevel.sh`.

Headers, per path:

| Path | Headers |
| --- | --- |
| all | `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`, a `Permissions-Policy` that denies sensors and devices |
| `/`, `/index.html` | `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors <blog origins>; sandbox allow-scripts allow-same-origin; require-trusted-types-for 'script'; trusted-types ocaml-playground` |
| `/vendor/ocaml/worker.js` | `Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-eval'` |

The toplevel compiles each phrase to JavaScript and evaluates it, so
`'unsafe-eval'` is needed. Only the worker's own policy allows it. The worker
can load scripts from its origin only and has no network access.

Behind a reverse proxy such as Traefik:

- Do not attach middleware that sets `X-Frame-Options`, a frame-deny option or
  another `Content-Security-Policy` on the runner's router: any of them blocks
  embedding or eval.
- Keep the runner on its own hostname. A separate registrable domain is the
  strongest choice. A subdomain such as `play.andreasimonecosta.dev` is
  acceptable while the blog sets no cookies, because a cookie scoped to the
  parent domain would also reach the runner.

## Toplevel assets

`toplevel/Dockerfile` pins the `ocaml/opam` base image by digest (OCaml 5.5.2),
opam-repository by commit (`ca403de`, the same as ocaml.org/play), and
`js_of_ocaml-compiler`, `js_of_ocaml` and `js_of_ocaml-toplevel` 6.5.0. The worker
is built like ocaml.org's: `--toplevel --no-cmis --effects=cps --opt 3`, with
the stdlib `.cmi` files in `stdlib.cmis.js`. `toplevel/opam-packages.txt` lists
the resolved packages.

```sh
playground/scripts/toplevel.sh build                # build and check against SHA256SUMS
playground/scripts/toplevel.sh fetch BASE_URL       # download worker.js, stdlib.cmis.js and opam-packages.txt, then check them
playground/scripts/toplevel.sh verify
```

`fetch` lets CI avoid the Docker build: publish the three built files, for
example as release assets, and fetch them by URL. Their checksums are fixed by
`toplevel/SHA256SUMS`.

To bump OCaml or js_of_ocaml, change the pins in `toplevel/Dockerfile`, run
`toplevel.sh build --update-sums`, run the smoke test, and commit the new
`SHA256SUMS` and `opam-packages.txt`. `app/toplevel-client.js` encodes the
worker's message format, which is internal to js_of_ocaml, so the smoke test
must pass before a bump is committed.

## What the playground does not support

- Only the standard library: no `Unix`, `Str` or third-party libraries, no
  `#require` or ppx. `#use` sees only an in-memory file system.
- `int` is 32 bits (`max_int = 2147483647`), as everywhere in js_of_ocaml.
- No standard input (`read_line` raises `Sys_error`), `Sys.command` returns
  127, and `exit` raises `Invalid_argument`.
- Domains run, but never in parallel. Effect handlers work.
- Deep non-tail recursion raises `Stack_overflow` sooner than native code.
- Without `;;`, the whole code is one phrase: one type error stops all of it,
  and the compiler then skips warnings such as unused variables. With `;;`,
  phrases before the failing one run.
- The editor is a plain textarea: no syntax highlighting, completion or type
  hints (ocaml.org adds Merlin for those).
- Memory is not limited: a program that allocates without bound can crash the
  runner's process. The time limit stops most cases first.

## Tests

```sh
cd playground/test && npm ci && npm run smoke
```

The test starts `dev/serve.mjs` on ports 18787 and 18788 and drives the
installed Chrome through `playwright-core`, without downloading a browser. It
checks the headers, the click-to-load embedding and its same-origin refusal,
values and types, warnings, effects, type errors and their UTF-8 ranges,
exceptions, text-only output, the time limit and recovery, Stop, the output
limit, the worker's lack of network access, Trusted Types, refusal under a
same-origin parent, and a 360 px touch layout. Set
`PLAYGROUND_RUNNER_ORIGIN=http://127.0.0.1:18789` to test a runner container
started with `PLAYGROUND_FRAME_ANCESTORS=http://127.0.0.1:18788` instead.

## Licences

`worker.js` contains the OCaml compiler libraries and the js_of_ocaml compiler,
runtime and toplevel, mainly under the LGPL 2.1 with a static linking
exception; each project's `LICENSE` file has the exact terms. Their sources are
at https://github.com/ocaml/ocaml (5.5.2) and https://github.com/ocsigen/js_of_ocaml
(6.5.0), and `toplevel/Dockerfile` rebuilds the file from them.
