import { Toplevel, RunAborted } from './toplevel-client.js';

const TIMEOUT_MS = 10_000;
const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_SOURCE_CHARS = 64 * 1024;
const WORKER_URL = new URL('vendor/ocaml/worker.js', import.meta.url).href;
const CMIS_BASE_URL = new URL('vendor/ocaml/', import.meta.url).href;

const DEFAULT_SOURCE = `(* Edit this code, then press Run. *)
type shape = Circle of float | Rect of float * float

let area = function
  | Circle r -> Float.pi *. r *. r
  | Rect (w, h) -> w *. h

let shapes = [ Circle 1.0; Rect (2.0, 3.5) ]

let () =
  List.iter (fun s -> Printf.printf "area = %.2f\\n" (area s)) shapes

let total = List.fold_left (fun acc s -> acc +. area s) 0.0 shapes
`;

const STRINGS = {
  en: {
    title: 'OCaml playground',
    run: 'Run',
    stop: 'Stop',
    reset: 'Reset',
    editorLabel: 'OCaml code',
    editorHint: 'Ctrl+Enter or Cmd+Enter runs the code. Tab indents; press Esc, then Tab, to leave the editor.',
    outputLabel: 'Output',
    idle: 'Press Run to evaluate the code in your browser.',
    loading: 'Loading the OCaml toplevel...',
    running: 'Running...',
    done: (ms) => `Done in ${ms} ms.`,
    raised: 'Stopped by an uncaught exception.',
    compileError: 'The code does not compile.',
    timeout: (s) => `Stopped after ${s} s: time limit exceeded. The toplevel restarts on the next run.`,
    outputLimit: 'Stopped: too much output. The toplevel restarts on the next run.',
    stopped: 'Stopped. The toplevel restarts on the next run.',
    crash: (msg) => `The toplevel stopped unexpectedly (${msg}).`,
    bootFailed: (msg) => `The OCaml toplevel could not start: ${msg}`,
    sameOrigin: 'This playground is disabled: it must be served from its own origin, not from the site that embeds it.',
    badSource: 'The code in the link could not be read, so the default example is shown.',
    truncated: '[output truncated]',
    goTo: (line) => `Go to line ${line}`,
  },
  it: {
    title: 'Playground OCaml',
    run: 'Esegui',
    stop: 'Ferma',
    reset: 'Ripristina',
    editorLabel: 'Codice OCaml',
    editorHint: "Ctrl+Invio o Cmd+Invio esegue il codice. Tab indenta; premi Esc e poi Tab per uscire dall'editor.",
    outputLabel: 'Output',
    idle: 'Premi Esegui per valutare il codice nel tuo browser.',
    loading: 'Caricamento del toplevel OCaml...',
    running: 'Esecuzione...',
    done: (ms) => `Completato in ${ms} ms.`,
    raised: "Interrotto da un'eccezione non catturata.",
    compileError: 'Il codice non compila.',
    timeout: (s) => `Interrotto dopo ${s} s: tempo limite superato. Il toplevel riparte alla prossima esecuzione.`,
    outputLimit: 'Interrotto: troppo output. Il toplevel riparte alla prossima esecuzione.',
    stopped: 'Interrotto. Il toplevel riparte alla prossima esecuzione.',
    crash: (msg) => `Il toplevel si è fermato inaspettatamente (${msg}).`,
    bootFailed: (msg) => `Impossibile avviare il toplevel OCaml: ${msg}`,
    sameOrigin: "Playground disattivato: deve essere servito da un'origine dedicata, non dal sito che lo incorpora.",
    badSource: "Il codice nel link non è leggibile, quindi viene mostrato l'esempio predefinito.",
    truncated: '[output troncato]',
    goTo: (line) => `Vai alla riga ${line}`,
  },
};

const $ = (id) => document.getElementById(id);
const container = $('playground');
const editor = $('editor');
const runButton = $('run');
const resetButton = $('reset');
const status = $('status');
const output = $('output');
const version = $('version');

const params = new URLSearchParams(location.hash.slice(1));
const framed = window.parent !== window;
const t = STRINGS[params.get('lang')] ?? STRINGS.en;

let initialSource = DEFAULT_SOURCE;
let running = false;
let tabMovesFocus = false;
let lastStream = null;
let lastText = null;
let endsWithNewline = true;

/* The runner must never evaluate code on the origin of the site that embeds
   it. A cross-origin parent throws on any access to its location. */
function framedBySameOrigin() {
  if (!framed) return false;
  try {
    return window.parent.location.origin === window.location.origin;
  } catch {
    return false;
  }
}

function decodeSource(encoded) {
  const base64 = encoded.replaceAll(' ', '+').replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (text.length > MAX_SOURCE_CHARS) throw new RangeError('source too long');
  return text;
}

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}

function postToParent(message) {
  // only non-sensitive layout and readiness data crosses to the parent
  if (framed) window.parent.postMessage({ ...message, type: `ocaml-playground:${message.type}` }, '*');
}

function setStatus(text) {
  status.textContent = text;
}

/* Grow the editor with its content, wrapped lines included, up to 24 lines. */
function fitEditor() {
  editor.style.height = 'auto';
  const max = parseFloat(getComputedStyle(editor).lineHeight) * 24;
  editor.style.height = `${Math.min(editor.scrollHeight + 2, max)}px`;
}

function setSource(source) {
  editor.value = source;
  fitEditor();
}

function clearOutput() {
  output.replaceChildren();
  lastStream = null;
  lastText = null;
  endsWithNewline = true;
}

function appendOutput(stream, text) {
  if (!text) return;
  const stick = output.scrollTop + output.clientHeight >= output.scrollHeight - 4;
  if (stream !== lastStream) {
    const span = document.createElement('span');
    span.className = `out-${stream}`;
    lastText = document.createTextNode('');
    span.append(lastText);
    output.append(span);
    lastStream = stream;
  }
  lastText.appendData(text);
  endsWithNewline = text.endsWith('\n');
  if (stick) output.scrollTop = output.scrollHeight;
}

/* A message block always starts on its own line and ends with a newline. */
function appendBlock(stream, text) {
  if (!endsWithNewline) appendOutput(stream, '\n');
  appendOutput(stream, text.endsWith('\n') ? text : `${text}\n`);
}

/* OCaml reports 1-based lines and byte columns into the UTF-8 encoded line. */
function sourceIndex(text, line, byteColumn) {
  let index = 0;
  for (let l = 1; l < line; l++) {
    const newline = text.indexOf('\n', index);
    if (newline < 0) return text.length;
    index = newline + 1;
  }
  let bytes = 0;
  while (index < text.length && bytes < byteColumn && text[index] !== '\n') {
    const cp = text.codePointAt(index);
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    index += cp > 0xffff ? 2 : 1;
  }
  return index;
}

function appendGoTo(source, location) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link';
  button.textContent = t.goTo(location.start.line);
  button.addEventListener('click', () => {
    // only meaningful while the editor still holds the code that was run
    if (editor.value !== source) return;
    editor.focus();
    editor.setSelectionRange(
      sourceIndex(source, location.start.line, location.start.column),
      sourceIndex(source, location.end.line, location.end.column),
    );
  });
  output.append(button, document.createTextNode('\n'));
  lastStream = null;
  endsWithNewline = true;
}

function setRunning(value) {
  running = value;
  runButton.textContent = value ? t.stop : t.run;
}

const toplevel = new Toplevel({
  workerUrl: trustedWorkerUrl(),
  cmisBaseUrl: CMIS_BASE_URL,
  onOutput: appendOutput,
});

/* With Trusted Types enforced (see _headers), new Worker() only accepts a
   TrustedScriptURL; this policy vouches for the one bundled worker. */
function trustedWorkerUrl() {
  if (!globalThis.trustedTypes) return WORKER_URL;
  const policy = trustedTypes.createPolicy('ocaml-playground', {
    createScriptURL(url) {
      if (url !== WORKER_URL) throw new TypeError('unexpected worker URL');
      return url;
    },
  });
  return policy.createScriptURL(WORKER_URL);
}

async function run() {
  if (running) return;
  const source = editor.value;
  setRunning(true);
  clearOutput();
  setStatus(toplevel.started ? t.running : t.loading);
  try {
    const result = await toplevel.run(source, {
      timeoutMs: TIMEOUT_MS,
      maxOutputChars: MAX_OUTPUT_CHARS,
      onStarted: () => setStatus(t.running),
    });
    if (toplevel.ocamlVersion) version.textContent = `(${toplevel.ocamlVersion})`;
    for (const warning of result.warnings) appendBlock('warning', warning.message);
    if (!result.ok) {
      appendBlock('error', result.error.message);
      if (result.error.locations.length > 0) appendGoTo(source, result.error.locations[0]);
      setStatus(t.compileError);
    } else if (result.raised) {
      setStatus(t.raised);
    } else {
      setStatus(t.done(Math.round(result.elapsedMs)));
    }
  } catch (error) {
    if (!(error instanceof RunAborted)) {
      setStatus(t.bootFailed(error.message));
    } else if (error.reason === 'timeout') {
      setStatus(t.timeout(TIMEOUT_MS / 1000));
    } else if (error.reason === 'output-limit') {
      appendBlock('info', t.truncated);
      setStatus(t.outputLimit);
    } else if (error.reason === 'stopped') {
      setStatus(t.stopped);
    } else {
      setStatus(t.crash(error.message));
    }
  } finally {
    setRunning(false);
  }
}

function reset() {
  if (running) toplevel.stop();
  setSource(initialSource);
  clearOutput();
  setStatus(t.idle);
}

function onEditorKeydown(event) {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    run();
    return;
  }
  if (event.key === 'Escape') {
    if (running) toplevel.stop();
    else tabMovesFocus = true;
    return;
  }
  if (event.key === 'Tab' && !tabMovesFocus && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
    return;
  }
  if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) tabMovesFocus = false;
}

function onParentMessage(event) {
  if (!framed || event.source !== window.parent) return;
  const data = event.data;
  if (typeof data !== 'object' || data === null) return;
  if (data.type === 'ocaml-playground:theme') {
    applyTheme(data.theme);
  } else if (data.type === 'ocaml-playground:source') {
    if (typeof data.source !== 'string' || data.source.length > MAX_SOURCE_CHARS) return;
    if (running) toplevel.stop();
    initialSource = data.source;
    setSource(initialSource);
    clearOutput();
    setStatus(t.idle);
  }
}

function init() {
  document.documentElement.lang = t === STRINGS.it ? 'it' : 'en';
  for (const element of document.querySelectorAll('[data-text]')) element.textContent = t[element.dataset.text];
  runButton.textContent = t.run;
  resetButton.textContent = t.reset;
  applyTheme(params.get('theme'));

  let message = t.idle;
  const encoded = params.get('code');
  if (encoded !== null) {
    try {
      initialSource = decodeSource(encoded);
    } catch {
      message = t.badSource;
    }
  }
  setSource(initialSource);

  if (framed) {
    window.addEventListener('message', onParentMessage);
    new ResizeObserver(() => {
      postToParent({ type: 'resize', height: Math.ceil(container.getBoundingClientRect().height) });
    }).observe(container);
  }

  if (framedBySameOrigin()) {
    setStatus(t.sameOrigin);
    editor.readOnly = true;
    postToParent({ type: 'ready', enabled: false });
    return;
  }

  editor.addEventListener('input', fitEditor);
  window.addEventListener('resize', fitEditor);
  editor.addEventListener('keydown', onEditorKeydown);
  editor.addEventListener('blur', () => {
    tabMovesFocus = false;
  });
  runButton.addEventListener('click', () => (running ? toplevel.stop() : run()));
  resetButton.addEventListener('click', reset);
  runButton.disabled = false;
  resetButton.disabled = false;
  setStatus(message);
  postToParent({ type: 'ready', enabled: true });

  // focus a stable control: focusing the editor would open a phone's keyboard
  if (params.get('focus') === '1') runButton.focus();
  // run=1 is honoured only inside a frame, where the reader clicked in the parent
  if (framed && params.get('run') === '1') run();
}

init();
