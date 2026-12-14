/*
 * Host-side driver for the js_of_ocaml-toplevel 6.5.x reference Web Worker.
 *
 * It speaks the worker's wire format directly. Messages are OCaml values of
 * Js_of_ocaml_toplevel_protocol.Worker_msg, serialized by js_of_ocaml's Json
 * module: a block is [tag, ...fields], constant constructors and booleans are
 * integers, and strings are byte strings (one UTF-16 code unit per byte). The
 * encoding is tied to the pinned js_of_ocaml version, so re-run the smoke test
 * after any bump.
 *
 * Everything that comes back from the worker is treated as untrusted data: it
 * is validated before use, and the caller only ever receives plain strings.
 */

// pseudo file descriptors; 0 and 1 are reserved, 2 is the first free one
const FD_STDOUT = 0;
const FD_STDERR = 1;
const FD_ANSWER = 2;

// host_msg: non-constant constructors are numbered in declaration order
const MSG_INIT = 0;
const MSG_EXECUTE = 2;
const MSG_RESET = 0; // first constant constructor

// toploop_msg
const REPLY_WRITE = 0;
const REPLY_SUCCESS = 1;
const REPLY_ERROR = 2;

const OCAML_NONE = 0;
const MAX_MESSAGE_LENGTH = 4 * 1024 * 1024;
const MAX_LIST_LENGTH = 1000;

const encoder = new TextEncoder();

export class ProtocolError extends Error {}

/* Why a run ended without a reply from the worker: "timeout", "output-limit",
   "stopped" or "crash". The worker has been terminated in every case. */
export class RunAborted extends Error {
  constructor(reason, message) {
    super(message ?? reason);
    this.reason = reason;
  }
}

function toByteString(text) {
  const bytes = encoder.encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return out;
}

function byteStringToBytes(value) {
  if (typeof value !== 'string') throw new ProtocolError('expected a string');
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0xff) throw new ProtocolError('invalid byte string');
    bytes[i] = code;
  }
  return bytes;
}

function decodeText(value) {
  return new TextDecoder().decode(byteStringToBytes(value));
}

function isInt(value) {
  return Number.isInteger(value);
}

function isBlock(value, tag, size) {
  return Array.isArray(value) && value.length === size + 1 && value[0] === tag;
}

function decodeList(value, decodeItem) {
  const items = [];
  while (value !== 0) {
    if (!isBlock(value, 0, 2) || items.length >= MAX_LIST_LENGTH) {
      throw new ProtocolError('invalid list');
    }
    items.push(decodeItem(value[1]));
    value = value[2];
  }
  return items;
}

function decodePosition(value) {
  if (!isBlock(value, 0, 2) || !isInt(value[1]) || !isInt(value[2])) {
    throw new ProtocolError('invalid position');
  }
  return { line: value[1], column: value[2] };
}

function decodeLocation(value) {
  if (!isBlock(value, 0, 2)) throw new ProtocolError('invalid location');
  return { start: decodePosition(value[1]), end: decodePosition(value[2]) };
}

/* error = { msg : string; locs : loc list }. Columns are byte offsets into the
   UTF-8 encoded line, as the OCaml compiler reports them. */
function decodeError(value) {
  if (!isBlock(value, 0, 2)) throw new ProtocolError('invalid error');
  return { message: decodeText(value[1]), locations: decodeList(value[2], decodeLocation) };
}

export class Toplevel {
  #workerUrl;
  #cmisBaseUrl;
  #onOutput;
  #worker = null;
  #booting = null;
  #fresh = false;
  #nextId = 0;
  #pending = new Map();
  #decoders = new Map();
  #run = null;
  ocamlVersion = null;

  /* workerUrl may be a TrustedScriptURL. onOutput(stream, text) receives
     "stdout", "stderr" or "answer" output while a phrase runs. */
  constructor({ workerUrl, cmisBaseUrl, onOutput }) {
    this.#workerUrl = workerUrl;
    this.#cmisBaseUrl = cmisBaseUrl;
    this.#onOutput = onOutput;
  }

  get started() {
    return this.#worker !== null;
  }

  /* Run source in a fresh toplevel environment. Resolves to
     { ok: true, raised, warnings } when every phrase compiled (raised is true
     if one raised an uncaught exception), or { ok: false, error, warnings }
     when a phrase failed to parse or type-check; both carry elapsedMs, the
     evaluation time. Rejects with RunAborted when the run had to be killed,
     and with another Error when the toplevel could not start. onStarted is
     called once the toplevel is ready, before the timeout starts. */
  async run(source, { timeoutMs, maxOutputChars, bootTimeoutMs = 60_000, onStarted }) {
    if (this.#run) throw new Error('a run is already in progress');
    const run = { budget: maxOutputChars, timer: 0, reject: null };
    this.#run = run;
    try {
      const aborted = new Promise((_, reject) => {
        run.reject = reject;
      });
      aborted.catch(() => {});
      await Promise.race([this.#ensureWorker(bootTimeoutMs), aborted]);
      onStarted?.();
      run.timer = setTimeout(() => this.#abort('timeout'), timeoutMs);
      if (!this.#fresh) await Promise.race([this.#request(MSG_RESET), aborted]);
      this.#fresh = false;
      const execute = [MSG_EXECUTE, OCAML_NONE, 1, FD_ANSWER, toByteString(source)];
      const started = performance.now();
      const reply = await Promise.race([this.#request(execute), aborted]);
      const elapsedMs = performance.now() - started;
      this.#flushDecoders();
      if (reply.ok) return { ok: true, raised: reply.value === 0, warnings: reply.warnings, elapsedMs };
      return { ok: false, error: reply.error, warnings: reply.warnings, elapsedMs };
    } finally {
      clearTimeout(run.timer);
      if (this.#run === run) this.#run = null;
    }
  }

  /* Kill a running program. The next run starts a new worker. */
  stop() {
    if (this.#run) this.#abort('stopped');
    else this.#terminate(new RunAborted('stopped'));
  }

  #ensureWorker(bootTimeoutMs) {
    if (this.#worker && !this.#booting) return Promise.resolve();
    if (this.#booting) return this.#booting;
    const worker = new Worker(this.#workerUrl, { name: 'ocaml-toplevel' });
    this.#worker = worker;
    worker.onmessage = (event) => {
      if (this.#worker === worker) this.#receive(event.data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      if (this.#worker === worker) this.#abort('crash', 'the toplevel worker failed');
    };
    worker.onmessageerror = () => {
      if (this.#worker === worker) this.#abort('crash', 'unreadable message from the worker');
    };
    const boot = async () => {
      const timer = setTimeout(() => this.#abort('crash', 'the toplevel took too long to start'), bootTimeoutMs);
      try {
        const init = await this.#request([MSG_INIT, toByteString(this.#cmisBaseUrl)]);
        if (!init.ok) throw new Error(init.error.message);
        if (!this.ocamlVersion) this.ocamlVersion = await this.#queryVersion();
        this.#fresh = true;
      } catch (error) {
        // never keep a worker that did not finish starting
        if (this.#worker === worker) this.#terminate(error);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    this.#booting = boot().finally(() => {
      if (this.#worker === worker) this.#booting = null;
    });
    return this.#booting;
  }

  async #queryVersion() {
    let version = '';
    const previous = this.#onOutput;
    this.#onOutput = (stream, text) => {
      if (stream === 'stdout') version += text;
    };
    try {
      const reply = await this.#request([MSG_EXECUTE, OCAML_NONE, 0, FD_ANSWER, toByteString('print_string Sys.ocaml_version;;')]);
      this.#flushDecoders();
      return reply.ok ? version.trim().slice(0, 40) : null;
    } finally {
      this.#onOutput = previous;
    }
  }

  #request(message) {
    const id = this.#nextId++;
    const worker = this.#worker;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      worker.postMessage(JSON.stringify([0, id, message]));
    });
  }

  #receive(data) {
    try {
      if (typeof data !== 'string' || data.length > MAX_MESSAGE_LENGTH) {
        throw new ProtocolError('unexpected message from the worker');
      }
      const message = JSON.parse(data);
      if (!Array.isArray(message)) throw new ProtocolError('unexpected message');
      switch (message[0]) {
        case REPLY_WRITE:
          if (!isBlock(message, REPLY_WRITE, 2) || !isInt(message[1])) throw new ProtocolError('invalid write');
          this.#write(message[1], byteStringToBytes(message[2]));
          break;
        case REPLY_SUCCESS:
          if (!isBlock(message, REPLY_SUCCESS, 4)) throw new ProtocolError('invalid reply');
          this.#settle(message[1], {
            ok: true,
            value: message[3],
            warnings: decodeList(message[4], decodeError),
          });
          break;
        case REPLY_ERROR:
          if (!isBlock(message, REPLY_ERROR, 3)) throw new ProtocolError('invalid reply');
          this.#settle(message[1], {
            ok: false,
            error: decodeError(message[2]),
            warnings: decodeList(message[3], decodeError),
          });
          break;
        default:
          throw new ProtocolError('unknown message');
      }
    } catch (error) {
      this.#abort('crash', error instanceof ProtocolError ? error.message : 'invalid message from the worker');
    }
  }

  #settle(id, reply) {
    const pending = this.#pending.get(id);
    if (!pending) throw new ProtocolError('reply to an unknown request');
    this.#pending.delete(id);
    pending.resolve(reply);
  }

  #write(fd, bytes) {
    const stream = fd === FD_STDOUT ? 'stdout' : fd === FD_STDERR ? 'stderr' : fd === FD_ANSWER ? 'answer' : null;
    if (!stream) throw new ProtocolError('write to an unknown descriptor');
    let decoder = this.#decoders.get(stream);
    if (!decoder) {
      decoder = new TextDecoder();
      this.#decoders.set(stream, decoder);
    }
    this.#emit(stream, decoder.decode(bytes, { stream: true }));
  }

  #flushDecoders() {
    for (const [stream, decoder] of this.#decoders) this.#emit(stream, decoder.decode());
  }

  #emit(stream, text) {
    if (!text) return;
    const run = this.#run;
    if (!run) return; // output outside a run (late async callbacks) is dropped
    if (text.length > run.budget) {
      if (run.budget > 0) this.#onOutput(stream, text.slice(0, run.budget));
      run.budget = 0;
      this.#abort('output-limit');
      return;
    }
    run.budget -= text.length;
    this.#onOutput(stream, text);
  }

  #abort(reason, message) {
    const error = new RunAborted(reason, message);
    const run = this.#run;
    this.#terminate(error);
    if (run) run.reject(error);
  }

  #terminate(error) {
    this.#worker?.terminate();
    this.#worker = null;
    this.#booting = null;
    this.#fresh = false;
    this.#decoders.clear();
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const { reject } of pending) reject(error);
  }
}
