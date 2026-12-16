import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, readdirSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/*
 * Reads the page loads that the site's nginx writes to the spool and sends them to GoatCounter's private API.
 * deploy/analytics.md describes the pipeline, what it can lose, and why it never sends a page load twice on purpose.
 */

const hourFile = /^(\d{4}-\d\d-\d\dT\d\d)\.log$/;
const hour = 60 * 60 * 1000;
// nginx can still finish a request of the last hour
const grace = 60 * 1000;
const maxAge = 72 * hour;
// GoatCounter accepts 500 page loads in a request; a lost answer costs at most one batch
const batchSize = 100;
const chunkSize = 64 * 1024;
const recordSize = 256;
const stateFile = 'position.json';

// [source in the dashboard, its host names], first match wins
const sources = [
  ['Email', /^(?:e?mail|webmail|outlook|owa)\d*\..+$/],
  ['Google', /^(?:.+\.)?google\.(?:com?\.)?[a-z]{2,3}$/],
  ['Bing', /^(?:.+\.)?bing\.com$/],
  ['DuckDuckGo', /^(?:.+\.)?duckduckgo\.com$/],
  ['Hacker News', /^(?:news\.ycombinator\.com|hn\.algolia\.com)$/],
  ['Reddit', /^(?:.+\.)?reddit\.com$/],
  ['LinkedIn', /^(?:(?:.+\.)?linkedin\.com|lnkd\.in)$/],
  ['X', /^(?:(?:.+\.)?(?:x|twitter)\.com|t\.co)$/],
  ['Facebook', /^(?:.+\.)?facebook\.com$/],
];

/** The referral source that the dashboard shows. GoatCounter shows an empty one as unknown. */
export function sourceLabel(/** @type {string} */ source) {
  if (source === '') return '';
  if (source === 'internal') return 'Internal navigation';
  const host = source.toLowerCase().replace(/^www\./, '');
  if (source === 'other' || host.length > 100 || !/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/.test(host)) return 'Other';
  return sources.find(([, hosts]) => hosts.test(host))?.[0] ?? host;
}

/** The page load that a line of an hour's file stands for, or undefined when nginx did not write it. */
export function parseLine(/** @type {string} */ line, /** @type {string} */ hourName) {
  try {
    const { page, source } = JSON.parse(line);
    if (typeof page !== 'string' || !/^\/(?:.*\/)?$/.test(page) || page.length > 1000 || typeof source !== 'string') return undefined;
    return { path: page, ref: sourceLabel(source), created_at: `${hourName}:00:00Z` };
  } catch {
    return undefined;
  }
}

/**
 * Sends one batch. Only two answers allow a later retry of the same page loads: no connection, or a refusal
 * that comes before GoatCounter reads them. After anything else they may be stored already.
 * @returns {Promise<{ result: 'accepted' | 'refused' | 'uncertain', detail: string }>}
 */
export function send(/** @type {object[]} */ hits, { url, token, timeout = 5_000 }) {
  const body = JSON.stringify({ no_sessions: true, hits });
  return new Promise((resolve) => {
    let connected = false;
    const outgoing = request(new URL('/api/v0/count', url), {
      method: 'POST',
      // a fresh connection, so that a failure before "connect" proves that nothing was sent
      agent: false,
      signal: AbortSignal.timeout(timeout),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    });
    outgoing.on('socket', (socket) => socket.once('connect', () => { connected = true; }));
    outgoing.on('error', (error) => resolve({ result: connected ? 'uncertain' : 'refused', detail: error.code ?? error.name }));
    outgoing.on('response', (response) => {
      // the answer can repeat page loads, so it is never logged
      response.on('error', () => {}).resume();
      const status = response.statusCode ?? 0;
      // 400: GoatCounter stored the valid page loads of the batch and names the others
      const result = status === 202 || status === 400 ? 'accepted' : status > 400 && status < 500 ? 'refused' : 'uncertain';
      resolve({ result, detail: `HTTP ${status}` });
    });
    outgoing.end(body);
  });
}

/**
 * Where the reader is. `sending` is the end of a batch that left but has no recorded answer. The record keeps its
 * size and is overwritten in place, so it can be saved while the spool is full.
 * @typedef {{ file: string, offset: number, sending: number | null }} Position
 */
export class Collector {
  constructor({ spool, deliver, stop, now = Date.now, log = console.log }) {
    Object.assign(this, { spool, deliver, stop, now, log });
    this.state = openState(join(spool, stateFile), () => this.dropOldest());
    /** @type {Position} */
    this.position = readState(this.state) ?? { file: '', offset: 0, sending: null };
    if (this.position.sending !== null) {
      log('the last batch before the stop has no recorded answer: not sent again');
      this.save({ ...this.position, offset: this.position.sending, sending: null });
    }
  }

  save(/** @type {Position} */ position) {
    this.position = position;
    writeSync(this.state, JSON.stringify(position).padEnd(recordSize), 0);
  }

  files() {
    return readdirSync(this.spool).filter((name) => hourFile.test(name)).sort();
  }

  dropOldest() {
    const [oldest] = this.files();
    if (!oldest) return false;
    this.log('the spool is full: dropped its oldest hour');
    unlinkSync(join(this.spool, oldest));
    return true;
  }

  /** Sends what is waiting. False when something had to stay. */
  async pass() {
    for (const file of this.files()) {
      const hourName = file.slice(0, -4);
      const start = Date.parse(`${hourName}:00:00Z`);
      // a file before the position was finished and deleted: its late lines are lost, never counted twice
      if (file < this.position.file || this.now() - start > maxAge) {
        this.log(`dropped page loads that came too late or waited too long (${hourName})`);
        unlinkSync(join(this.spool, file));
        continue;
      }
      if (file !== this.position.file) this.save({ file, offset: 0, sending: null });
      for (;;) {
        // between two batches, so that a normal stop leaves no batch without a recorded answer
        if (this.stop?.aborted) return false;
        // the clock comes first: an empty read after the end of the hour is the end of the file
        const over = this.now() > start + hour + grace;
        const { hits, end, skipped } = readBatch(join(this.spool, file), this.position.offset, hourName);
        if (skipped) this.log(`skipped ${skipped} unreadable lines`);
        if (end === this.position.offset) {
          if (!over) return true;
          unlinkSync(join(this.spool, file));
          break;
        }
        if (hits.length) {
          this.save({ ...this.position, sending: end });
          const { result, detail } = await this.deliver(hits);
          if (result !== 'accepted') this.log(`${hits.length} page loads ${result === 'refused' ? 'wait' : 'have an unknown result and are not sent again'}: ${detail}`);
          if (result === 'refused') {
            this.save({ ...this.position, sending: null });
            return false;
          }
          this.save({ file, offset: end, sending: null });
          if (result === 'uncertain') return false;
        } else {
          this.save({ file, offset: end, sending: null });
        }
      }
    }
    return true;
  }
}

function openState(/** @type {string} */ path, /** @type {() => boolean} */ makeRoom) {
  for (;;) {
    const state = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
    try {
      if (fstatSync(state).size < recordSize) writeSync(state, ''.padEnd(recordSize), 0);
      return state;
    } catch (error) {
      closeSync(state);
      if (error.code !== 'ENOSPC' || !makeRoom()) throw error;
    }
  }
}

/** @returns {Position | undefined} */
function readState(/** @type {number} */ state) {
  const record = Buffer.alloc(recordSize);
  readSync(state, record, 0, recordSize, 0);
  const text = record.toString().trim();
  return text ? JSON.parse(text) : undefined;
}

/** Complete lines only: nginx may be writing the last one. */
function readBatch(/** @type {string} */ path, /** @type {number} */ offset, /** @type {string} */ hourName) {
  const file = openSync(path, 'r');
  try {
    const chunk = Buffer.alloc(chunkSize);
    const data = chunk.subarray(0, readSync(file, chunk, 0, chunkSize, offset));
    const hits = [];
    let used = 0;
    let skipped = 0;
    while (hits.length < batchSize) {
      const newline = data.indexOf(10, used);
      if (newline < 0) break;
      const hit = parseLine(data.toString('utf8', used, newline), hourName);
      if (hit) hits.push(hit);
      else skipped += 1;
      used = newline + 1;
    }
    // no line is this long: go past it instead of waiting for its end
    if (used === 0 && data.length === chunkSize) return { hits, end: offset + chunkSize, skipped: 1 };
    return { hits, end: offset + used, skipped };
  } finally {
    closeSync(file);
  }
}

if (import.meta.main) {
  const { GOATCOUNTER_URL: url, TOKEN_FILE: tokenFile, SPOOL_DIR: spool, INTERVAL_SECONDS: interval = '15' } = process.env;
  if (!url || !tokenFile || !spool) throw new Error('Set GOATCOUNTER_URL, TOKEN_FILE and SPOOL_DIR.');
  const token = readFileSync(tokenFile, 'utf8').trim();
  if (!/^[\w-]+$/.test(token)) throw new Error('TOKEN_FILE must hold one GoatCounter API token.');
  const stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop.abort());
  const collector = new Collector({ spool, stop: stop.signal, deliver: (hits) => send(hits, { url, token }) });
  console.log('collector ready');
  while (!stop.signal.aborted) {
    if (await collector.pass()) writeFileSync('/tmp/alive', '');
    await sleep(Number(interval) * 1000, undefined, { signal: stop.signal }).catch(() => {});
  }
}
