import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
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

test('never repeats a batch that a crash interrupted', async () => {
  write('10', line('/a/'));
  await assert.rejects(collector({ deliver: async (hits) => { sent.push(hits[0].path); throw new Error('crash'); } }).pass());
  write('10', line('/b/'));
  await collector().pass();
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
  const server = createServer(async (incoming, response) => {
    let body = '';
    for await (const chunk of incoming) body += chunk;
    requests.push({ url: incoming.url, headers: incoming.headers, body: JSON.parse(body) });
    if (answer === 'reset') incoming.socket.destroy();
    else if (answer !== 'silence') response.writeHead(answer).end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const hits = [{ path: '/a/', ref: '', created_at: '2026-03-04T10:00:00Z' }];
  const expected = { 202: 'accepted', 400: 'accepted', 401: 'refused', 403: 'refused', 429: 'refused', 500: 'uncertain', reset: 'uncertain', silence: 'uncertain' };
  for (const [name, result] of Object.entries(expected)) {
    answer = Number(name) || name;
    assert.equal((await send(hits, { url, token: 'synthetic', timeout: 300 })).result, result, name);
  }
  assert.equal(requests.length, Object.keys(expected).length, 'each batch leaves once');
  assert.equal(requests[0].url, '/api/v0/count');
  assert.equal(requests[0].headers.authorization, 'Bearer synthetic');
  assert.deepEqual(requests[0].body, { no_sessions: true, hits });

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
  writeFileSync(join(spool, 'unrelated.txt'), '');
  await collector().pass();
  assert.deepEqual(sent, ['/a/']);
});
