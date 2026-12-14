import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { load, parseBackup } from './import-remark42.mjs';
import { convert, serialize } from './utterances-to-remark42.mjs';

const site = 'blog';
const header = (overrides = {}) => ({ version: 1, site, users: [], posts: [], ...overrides });
const comment = (id, url = 'https://blog.example/posts/first/', extra = {}) => ({
  id, pid: '', text: '<p>hi</p>', user: { name: 'octocat', id: 'github_1' }, locator: { site, url }, time: '2024-01-02T03:04:05Z', ...extra,
});
const lines = (...items) => items.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';
const backup = lines(header(), comment('gh-1'), comment('gh-2'), comment('gh-3', 'https://blog.example/posts/second/'));
const empty = lines(header());

/*
 * A stand-in for the bootstrap server. exports answers the export requests in turn, as gzip data unless
 * given as a { status, body } answer; every request is recorded.
 */
function server({ exports, imported = 202, waited = { status: 200, body: '{"status":"completed"}' }, counts = {} }) {
  const calls = [];
  const queue = [...exports];
  const answer = ({ status, body }) => ({ status, body: Buffer.from(body) });
  const request = async (path, body) => {
    calls.push({ path, body: body?.toString('utf8') });
    const url = new URL(path, 'http://127.0.0.1:8080');
    switch (url.pathname) {
      case '/api/v1/admin/export': {
        const next = queue.shift();
        return typeof next === 'string' ? { status: 200, body: gzipSync(next) } : answer(next);
      }
      case '/api/v1/admin/import': return answer({ status: imported, body: '{"status":"import request accepted"}' });
      case '/api/v1/admin/wait': return answer(waited);
      case '/api/v1/count': return answer({ status: 200, body: JSON.stringify({ url: url.searchParams.get('url'), count: counts[url.searchParams.get('url')] ?? 0 }) });
      default: throw new Error(`unexpected request ${path}`);
    }
  };
  return { calls, request, imports: () => calls.filter(({ path }) => path.startsWith('/api/v1/admin/import')) };
}
const counts = { 'https://blog.example/posts/first/': 2, 'https://blog.example/posts/second/': 1 };

test('refuses a backup that is empty, of another site, without comments or with a repeated ID', () => {
  const cases = [
    ['', /empty/],
    ['\n', /line 1 is not JSON/],
    ['<!doctype html><html></html>\n', /line 1 is not JSON/],
    [lines(header()), /holds no comments/],
    [lines(header({ site: 'other' }), comment('gh-1')), /header of a version 1 backup of site blog/],
    [lines(header({ version: 2 }), comment('gh-1')), /header/],
    [lines(header({ extra: true }), comment('gh-1')), /header/],
    [lines({ ...header(), site: undefined }, comment('gh-1')), /header/],
    [lines(header(), comment('gh-1'), comment('gh-1')), /gh-1 appears twice/],
    [lines(header(), { ...comment('gh-1'), locator: { site: 'other', url: 'https://blog.example/' } }), /line 2 is not a comment of site blog/],
    [lines(header(), { ...comment('gh-1'), id: '' }), /line 2/],
    [lines(header(), { ...comment('gh-1'), time: 7 }), /line 2/],
    [lines(header(), comment('gh-1'), 'garbage'), /line 3 is not JSON/],
  ];
  for (const [text, error] of cases) assert.throws(() => parseBackup(text, site), error, JSON.stringify(text));
  assert.equal(parseBackup(lines(header({ users: null, posts: null })), site, { allowEmpty: true }).records.length, 0);
});

test('accepts what the Utterances converter writes', () => {
  const issue = { number: 1, title: 'posts/first/', comments: 1, user: { login: 'utterances-bot' } };
  const written = { id: 7, issue_url: 'https://api.github.com/repos/someone/comments/issues/1', created_at: '2024-01-02T03:04:05Z', body: 'hi', body_html: '<p>hi</p>', user: null };
  const result = convert({ issues: [issue], comments: [written], site, origin: 'https://blog.example', pageExists: () => true });
  assert.deepEqual(parseBackup(serialize(result), site).records.map(({ id }) => id), ['gh-7']);
});

test('never starts an import when the export of the site is not a valid backup of it', async () => {
  const answers = [
    [{ status: 200, body: '' }, /not gzip data/],
    [{ status: 200, body: '<html><body>proxy page</body></html>' }, /not gzip data/],
    [lines(header({ site: 'other' })), /header of a version 1 backup of site blog/],
    ['', /empty/],
    [{ status: 302, body: '' }, /HTTP 302/],
    [{ status: 400, body: '{"error":"site not found"}' }, /HTTP 400/],
    [{ status: 500, body: '{"error":"export failed"}' }, /HTTP 500/],
  ];
  for (const [exported, error] of answers) {
    const fake = server({ exports: [exported] });
    await assert.rejects(load({ backup, site, request: fake.request }), error);
    assert.equal(fake.imports().length, 0);
  }
});

test('never starts an import over comments that no import made, unless asked to replace them', async () => {
  const held = lines(header(), comment('gh-1'), comment('Xq3-native'));
  const refused = server({ exports: [held] });
  await assert.rejects(load({ backup, site, request: refused.request }), /holds 1 comments that no import made, such as Xq3-native/);
  assert.equal(refused.imports().length, 0);

  const replaced = server({ exports: [held, backup], counts });
  const report = await load({ backup, site, replace: true, request: replaced.request });
  assert.equal(report.ok, true);
  assert.equal(report.replaced, 2);
});

test('imports into an empty site or over an earlier import, then checks IDs and counts', async () => {
  for (const before of [lines(header({ users: null, posts: null })), lines(header(), comment('gh-1'))]) {
    const fake = server({ exports: [before, backup], counts });
    const report = await load({ backup, site, request: fake.request });
    assert.deepEqual(report, {
      site, replaced: before.split('\n').length - 2, imported: 3, expected: 3, missing: [], unexpected: [], ok: true,
      threads: [
        { url: 'https://blog.example/posts/first/', expected: 2, shown: 2 },
        { url: 'https://blog.example/posts/second/', expected: 1, shown: 1 },
      ],
    });
    assert.deepEqual(fake.calls.map(({ path }) => new URL(path, 'http://x').pathname), [
      '/api/v1/admin/export', '/api/v1/admin/import', '/api/v1/admin/wait', '/api/v1/admin/export', '/api/v1/count', '/api/v1/count',
    ]);
    assert.match(fake.calls[0].path, /mode=file/);
    assert.equal(fake.imports()[0].body, backup);
  }
});

test('reports an import the server did not complete as it should', async () => {
  const short = server({ exports: [empty, lines(header(), comment('gh-1'), comment('gh-9'))], counts: { ...counts, 'https://blog.example/posts/first/': 1 } });
  const report = await load({ backup, site, request: short.request });
  assert.equal(report.ok, false);
  assert.deepEqual([report.missing, report.unexpected], [['gh-2', 'gh-3'], ['gh-9']]);

  // deleted comments are restored but not counted
  const withDeleted = lines(header(), comment('gh-1'), comment('gh-2', undefined, { delete: true }), comment('gh-3', 'https://blog.example/posts/second/'));
  const deleted = server({ exports: [empty, withDeleted], counts: { ...counts, 'https://blog.example/posts/first/': 1 } });
  assert.equal((await load({ backup: withDeleted, site, request: deleted.request })).ok, true);

  const timedOut = server({ exports: [empty], waited: { status: 504, body: '{"status":"timeout expired"}' } });
  await assert.rejects(load({ backup, site, request: timedOut.request }), /the import started, but the wait answered HTTP 504/);
  const rejected = server({ exports: [empty], imported: 409 });
  await assert.rejects(load({ backup, site, request: rejected.request }), /the import answered HTTP 409/);
});
