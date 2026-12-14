/*
 * Parent-side helper that turns static OCaml examples into playgrounds.
 *
 *   <figure data-ocaml-playground data-runner="https://runner.example/" data-lang="en">
 *     <pre><code>let x = 1</code></pre>
 *     <button type="button" data-ocaml-playground-open>Run</button>
 *   </figure>
 *
 * Nothing loads until the reader presses the button. The click then replaces
 * the static code with an iframe of the runner, which starts evaluating the
 * code. The runner origin must differ from the page origin: otherwise the
 * example stays static, so code never runs on the site's own origin.
 */

const MESSAGE_PREFIX = 'ocaml-playground:';
const MIN_HEIGHT = 160;
const MAX_HEIGHT = 1600;
const frames = new Map(); // iframe contentWindow -> { iframe, origin }

function runnerUrlFor(element) {
  let url;
  try {
    url = new URL(element.dataset.runner ?? '', document.baseURI);
  } catch {
    return null;
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
  if (url.origin === window.location.origin) return null;
  url.hash = '';
  return url;
}

/* light or dark when <html data-theme> forces one, auto to follow the system. */
export function currentTheme() {
  const theme = document.documentElement.dataset.theme;
  return theme === 'light' || theme === 'dark' ? theme : 'auto';
}

function encodeSource(source) {
  const bytes = new TextEncoder().encode(source);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/* Send the theme to every open playground, e.g. after a site theme toggle. */
export function setTheme(theme = currentTheme()) {
  for (const [target, { origin }] of frames) {
    target.postMessage({ type: `${MESSAGE_PREFIX}theme`, theme }, origin);
  }
}

function open(element, runner) {
  const source = element.querySelector('pre')?.textContent ?? '';
  const params = new URLSearchParams({
    code: encodeSource(source),
    theme: currentTheme(),
    lang: element.dataset.lang === 'it' ? 'it' : 'en',
    run: '1',
    focus: '1',
  });
  const iframe = document.createElement('iframe');
  iframe.src = `${runner.href}#${params}`;
  iframe.title = element.dataset.title || (params.get('lang') === 'it' ? 'Playground OCaml' : 'OCaml playground');
  iframe.sandbox = 'allow-scripts allow-same-origin';
  iframe.referrerPolicy = 'no-referrer';
  iframe.className = 'ocaml-playground-frame';
  iframe.style.height = `${Math.max(MIN_HEIGHT, element.getBoundingClientRect().height)}px`;
  element.replaceChildren(iframe);
  element.dataset.ocamlPlaygroundState = 'open';
  frames.set(iframe.contentWindow, { iframe, origin: runner.origin });
  iframe.focus();
}

function onMessage(event) {
  const frame = frames.get(event.source);
  if (!frame || event.origin !== frame.origin) return;
  const data = event.data;
  if (data?.type === `${MESSAGE_PREFIX}resize` && Number.isFinite(data.height)) {
    const height = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(data.height)));
    frame.iframe.style.height = `${height}px`;
  }
}

let listening = false;

/* Enable every [data-ocaml-playground] element under root that has a usable
   runner URL. Safe to call again after new content is added. Open playgrounds
   follow <html data-theme> and the site-theme-change window event. */
export function mountOcamlPlaygrounds(root = document) {
  if (!listening) {
    listening = true;
    window.addEventListener('message', onMessage);
    window.addEventListener('site-theme-change', () => setTheme());
    new MutationObserver(() => setTheme()).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }
  for (const element of root.querySelectorAll('[data-ocaml-playground]')) {
    const button = element.querySelector('[data-ocaml-playground-open]');
    if (!button || element.dataset.ocamlPlaygroundState) continue;
    const runner = runnerUrlFor(element);
    if (!runner) {
      element.dataset.ocamlPlaygroundState = 'disabled';
      button.hidden = true;
      continue;
    }
    element.dataset.ocamlPlaygroundState = 'ready';
    button.addEventListener('click', () => open(element, runner), { once: true });
  }
}
