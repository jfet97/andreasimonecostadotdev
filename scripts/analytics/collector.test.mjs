import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { Collector, parseLine, send, sourceLabel } from './collector.mjs';

const root = mkdtempSync(join(tmpdir(), 'analytics-'));
after(() => rmSync(root, { recursive: true }));

const at = (time) => () => Date.parse(`2026-03-04T${time}Z`);
const line = (page, source = '') => `${JSON.stringify({ page, source })}\n`;
let spool;
let sent;
beforeEach(() => {
  spool = mkdtempSync(join(root, 'spool-'));
  sent = [];
});
const write = (hour, ...lines) => appendFileSync(join(spool, `2026-03-04T${hour}.log`), lines.join(''));
const waiting = (hour) => existsSync(join(spool, `2026-03-04T${hour}.log`));
const collector = (options = {}) => new Collector({
  spool,
  deliver: async (hits) => {
    sent.push(...hits.map(({ path }) => path));
    return { result: 'accepted', detail: '' };
  },
  now: at('10:30:00'),
  log: () => {},
  ...options,
});
const answering = (result) => async (hits) => {
  sent.push(...hits.map(({ path }) => path));
  return { result, detail: '' };
};

test('groups referral sources and keeps only host names', () => {
  const labels = {
    '': '',
    internal: 'Internal navigation',
    other: 'Other',
    'www.google.com': 'Google',
    'www.google.co.uk': 'Google',
    'mail.google.com': 'Email',
    'outlook.live.com': 'Email',
    'duckduckgo.com': 'DuckDuckGo',
    't.co': 'X',
    'old.reddit.com': 'Reddit',
    'lnkd.in': 'LinkedIn',
    'l.facebook.com': 'Facebook',
    'news.ycombinator.com': 'Hacker News',
    'www.Example.com': 'example.com',
    'notgoogle.com': 'notgoogle.com',
    'example.com/private': 'Other',
    '192.0.2.7': 'Other',
    'a..example.com': 'Other',
    [`${'a'.repeat(120)}.com`]: 'Other',
  };
  for (const [source, label] of Object.entries(labels)) assert.equal(sourceLabel(source), label, source);
});

test('reads only the lines that nginx writes', () => {
  assert.deepEqual(parseLine('{"page":"/it/posts/è/","source":"t.co"}', '2026-03-04T10'), {
    path: '/it/posts/è/', ref: 'X', created_at: '2026-03-04T10:00:00Z',
  });
  for (const bad of ['', '{"page":"/a/"', 'null', '{"page":"a","source":""}', '{"page":"/a?b","source":""}', '{"page":"/a/"}']) {
    assert.equal(parseLine(bad, '2026-03-04T10'), undefined, bad);
  }
});

test('sends each complete line once, also after a restart', async () => {
  write('10', line('/a/'), line('/b/'), '{"page":"/c/"');
  const first = collector();
  assert.equal(await first.pass(), true);
  await first.pass();
  assert.deepEqual(sent, ['/a/', '/b/']);
  write('10', ',"source":""}\n');
  await collector().pass();
  await collector().pass();
  assert.deepEqual(sent, ['/a/', '/b/', '/c/']);
});

test('deletes an hour after its end and ignores its late lines', async () => {
  write('09', line('/a/'));
  write('10', line('/b/'));
  await collector({ now: at('10:00:30') }).pass();
  assert.equal(waiting('09'), true, 'nginx may still write to the hour that just ended');
  await collector().pass();
  assert.equal(waiting('09'), false);
  assert.equal(waiting('10'), true);
  write('09', line('/late/'));
  await collector().pass();
  assert.equal(waiting('09'), false);
  assert.deepEqual(sent, ['/a/', '/b/']);
});

test('keeps refused page loads and sends them later', async () => {
  write('09', line('/a/'));
  write('10', line('/b/'));
  assert.equal(await collector({ deliver: answering('refused') }).pass(), false);
  assert.equal(waiting('09'), true);
  sent = [];
  assert.equal(await collector().pass(), true);
  assert.deepEqual(sent, ['/a/', '/b/']);
});

test('never repeats a batch with an unknown result', async () => {
  write('10', line('/a/'));
  assert.equal(await collector({ deliver: answering('uncertain') }).pass(), false);
  write('10', line('/b/'));
  await collector().pass();
  assert.deepEqual(sent, ['/a/', '/b/']);
});

test('a lasting fault uses up one page load at a time, and later each time', async () => {
  for (const result of ['uncertain', 'partial']) {
    spool = mkdtempSync(join(root, 'spool-'));
    write('10', ...Array.from({ length: 300 }, (_, index) => line(`/${index}/`)));
    let now = at('10:30:00')();
    let answer = result;
    const batches = [];
    const logs = [];
    const target = collector({
      deliver: async (hits) => {
        batches.push(hits.length);
        return { result: answer, detail: 'HTTP 000' };
      },
      now: () => now,
      log: (text) => logs.push(text),
    });
    // every 15 seconds, as in production
    for (const end = now + 10 * 60_000; now < end; now += 15_000) assert.equal(await target.pass(), false);
    assert.deepEqual(batches, [100, 1, 1, 1, 1], result);
    assert.match(logs.at(-1), /up to 104 in total/);
    // the first success brings the normal batches back
    answer = 'accepted';
    now += 60 * 60_000;
    await target.pass();
    assert.deepEqual(batches.slice(5), [1, 100, 95]);
  }
});

test('shows a loss in the health for 15 minutes', async () => {
  write('10', line('/a/'));
  let now = at('10:30:00')();
  let answer = 'partial';
  const target = collector({ deliver: async () => ({ result: answer, detail: 'HTTP 400', rejected: 1 }), now: () => now });
  assert.equal(await target.pass(), false);
  answer = 'accepted';
  now += 14 * 60 * 1000;
  assert.equal(await target.pass(), false);
  now += 60 * 1000;
  assert.equal(await target.pass(), true);
});

test('a limit of requests is no fault', async () => {
  write('10', line('/a/'));
  assert.equal(await collector({ deliver: answering('limited') }).pass(), true);
  sent = [];
  await collector().pass();
  assert.deepEqual(sent, ['/a/']);
});

test('never repeats a batch that a crash interrupted', async () => {
  write('10', line('/a/'));
  await assert.rejects(collector({ deliver: async (hits) => { sent.push(hits[0].path); throw new Error('crash'); } }).pass());
  write('10', line('/b/'));
  let now = at('10:30:00')();
  const target = collector({ now: () => now });
  assert.equal(await target.pass(), false);
  now += 60_000;
  await target.pass();
  assert.deepEqual(sent, ['/a/', '/b/']);
});

test('sends a backlog in batches and stops between two of them', async () => {
  write('10', ...Array.from({ length: 250 }, (_, index) => line(`/${index}/`)));
  const stop = new AbortController();
  const batches = [];
  const deliver = async (hits) => {
    batches.push(hits.length);
    if (batches.length === 2) stop.abort();
    return { result: 'accepted', detail: '' };
  };
  assert.equal(await collector({ deliver, stop: stop.signal }).pass(), false);
  await collector({ deliver }).pass();
  assert.deepEqual(batches, [100, 100, 50]);
});

test('drops page loads that waited for more than three days', async () => {
  write('09', line('/old/'));
  await collector({ now: () => Date.parse('2026-03-07T10:00:00Z') }).pass();
  assert.equal(waiting('09'), false);
  assert.deepEqual(sent, []);
});

test('goes past lines that it cannot read', async () => {
  write('10', 'garbage\n', line('/a/'), 'x'.repeat(200_000), '\n', line('/b/'));
  await collector().pass();
  assert.deepEqual(sent, ['/a/', '/b/']);
});

test('logs counters only', async () => {
  const logs = [];
  write('10', line('/secret-page/', 'secret.example.com'), 'secret-garbage\n');
  await collector({ deliver: answering('uncertain'), log: (text) => logs.push(text) }).pass();
  assert.equal(logs.length, 2);
  assert.doesNotMatch(logs.join('\n'), /secret/);
});

test('tells a refusal from an unknown result', async (t) => {
  const requests = [];
  let answer;
  let answerBody = '{}';
  const server = createServer(async (incoming, response) => {
    let body = '';
    for await (const chunk of incoming) body += chunk;
    requests.push({ url: incoming.url, headers: incoming.headers, body: JSON.parse(body) });
    if (answer === 'reset') incoming.socket.destroy();
    else if (answer !== 'silence') response.writeHead(answer).end(answerBody);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const hits = [{ path: '/a/', ref: '', created_at: '2026-03-04T10:00:00Z' }];
  const expected = { 202: 'accepted', 400: 'partial', 401: 'refused', 403: 'refused', 429: 'limited', 500: 'uncertain', reset: 'uncertain', silence: 'uncertain' };
  for (const [name, result] of Object.entries(expected)) {
    answer = Number(name) || name;
    assert.equal((await send(hits, { url, token: 'synthetic', timeout: 300 })).result, result, name);
  }
  assert.equal(requests.length, Object.keys(expected).length, 'each batch leaves once');
  assert.equal(requests[0].url, '/api/v0/count');
  assert.equal(requests[0].headers.authorization, 'Bearer synthetic');
  assert.deepEqual(requests[0].body, { no_sessions: true, hits });

  // what GoatCounter says about single page loads is counted and never passed on
  const errors = { 0: 'secret-page', 7: 'secret-page' };
  for (const [body, rejected] of [[{ errors }, 2], [{ error: 'secret-page' }, undefined], ['garbage', undefined], [{ errors: { 0: 'x'.repeat(100_000) } }, undefined]]) {
    answer = 400;
    answerBody = typeof body === 'string' ? body : JSON.stringify(body);
    assert.deepEqual(await send(hits, { url, token: 'synthetic' }), { result: 'partial', detail: 'HTTP 400', rejected });
  }

  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  assert.equal((await send(hits, { url: `http://127.0.0.1:${port}`, token: 'synthetic' })).result, 'refused');
});

test('keeps its record in place, so a full spool cannot block it', async () => {
  write('10', line('/a/'));
  await collector().pass();
  assert.equal(readFileSync(join(spool, 'position.json')).length, 256);
  await collector().pass();
  assert.deepEqual(sent, ['/a/']);
});

test('makes room for its record when the spool is full at the first start', async (t) => {
  write('09', line('/a/'));
  write('10', line('/b/'));
  const full = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  // first the file itself is refused, then its content
  for (const name of ['openSync', 'writeSync']) t.mock.method(fs, name, full, { times: 1 });
  const logs = [];
  const target = collector({ log: (text) => logs.push(text) });
  assert.equal(logs.length, 2);
  assert.equal(waiting('09') || waiting('10'), false, 'it gives up the oldest hours, also the current one');
  write('10', line('/c/'));
  await target.pass();
  assert.deepEqual(sent, ['/c/']);

  spool = mkdtempSync(join(root, 'spool-'));
  t.mock.method(fs, 'openSync', full, { times: 1 });
  assert.throws(() => collector(), /full/, 'nothing to give up');
});
