import assert from 'node:assert/strict';
import test from 'node:test';
import { convert, ghost, githubUserId, serialize, threadUrl } from './utterances-to-remark42.mjs';

const origin = 'https://blog.example';
const issue = (number, title, comments, login = 'utterances-bot') => ({ number, title, comments, user: { login } });
const comment = (id, number, user, created_at, body = 'Hi **there**') => ({
  id, issue_url: `https://api.github.com/repos/someone/comments/issues/${number}`, user, created_at,
  body, body_html: `<p dir="auto">${body}</p>`,
});
const reader = { login: 'octocat', id: 583231, avatar_url: 'https://avatars.githubusercontent.com/u/583231?v=4' };
const pages = new Set(['/posts/first/', '/it/posts/perch%C3%A9/', '/posts/quiet/']);
const run = (issues, comments) => convert({ issues, comments, site: 'blog', origin, pageExists: (path) => pages.has(path) });

test('maps a GitHub account to the Remark42 v1.19 numeric-ID user', () => {
  // sha1("gid:583231"), computed independently
  assert.equal(githubUserId(583231), 'github_5a72980f7c56c75b96f744e228219172cd4d1c23');
});

test('keys threads by the canonical address with its trailing slash and encoding', () => {
  assert.equal(threadUrl(origin, 'posts/first/'), 'https://blog.example/posts/first/');
  assert.equal(threadUrl(origin, 'posts/first'), 'https://blog.example/posts/first/');
  assert.equal(threadUrl(origin, 'it/posts/perché/'), 'https://blog.example/it/posts/perch%C3%A9/');
  assert.equal(threadUrl(origin, 'it/posts/perch%C3%A9/'), 'https://blog.example/it/posts/perch%C3%A9/');
  assert.throws(() => threadUrl(origin, '\\evil.example/x'), /unexpected page path/);
  assert.throws(() => threadUrl(origin, 'posts/first/?x=1'), /unexpected page path/);
});

test('converts comments with stable IDs, times, HTML text and Markdown source', () => {
  const { meta, records, report } = run(
    [issue(1, 'posts/first/', 3), issue(2, 'it/posts/perché/', 1), issue(3, 'posts/quiet/', 0), { ...issue(4, 'x', 0), pull_request: {} }],
    [
      comment(30, 2, reader, '2023-01-10T17:47:20Z', 'Ciao'),
      comment(10, 1, reader, '2021-04-20T09:05:31Z'),
      comment(20, 1, { login: 'ghost', id: 10137, avatar_url: 'https://avatars.githubusercontent.com/u/10137?v=4' }, '2021-05-07T21:06:43Z'),
    ],
  );
  assert.deepEqual(meta, { version: 1, site: 'blog', users: [], posts: [] });
  assert.deepEqual(records.map(({ id }) => id), ['gh-10', 'gh-20', 'gh-30']);
  assert.deepEqual(records[0], {
    id: 'gh-10',
    pid: '',
    text: '<p dir="auto">Hi **there**</p>',
    orig: 'Hi **there**',
    user: { name: 'octocat', id: githubUserId(583231), picture: reader.avatar_url },
    locator: { site: 'blog', url: 'https://blog.example/posts/first/' },
    time: '2021-04-20T09:05:31Z',
  });
  assert.deepEqual(records[1].user, ghost);
  assert.equal(records[2].locator.url, 'https://blog.example/it/posts/perch%C3%A9/');
  // GitHub's counter on the first issue still counts a deleted comment
  assert.deepEqual(report, [
    { issue: 1, url: 'https://blog.example/posts/first/', comments: 2, githubCounter: 3 },
    { issue: 2, url: 'https://blog.example/it/posts/perch%C3%A9/', comments: 1 },
  ]);
});

test('keeps only the discussions Utterances opened, one per page', () => {
  const { records, skipped } = run(
    [issue(1, 'posts/first/', 1), issue(2, 'posts/first', 1, 'octocat')],
    [comment(1, 1, reader, '2021-04-20T09:05:31Z'), comment(2, 2, reader, '2021-04-21T09:05:31Z')],
  );
  assert.deepEqual(records.map(({ id }) => id), ['gh-1']);
  assert.deepEqual(skipped, [{ issue: 2, comments: 1 }]);
  assert.throws(() => run([issue(1, 'posts/first/', 0), issue(2, 'posts/first', 0)], []), /issues 1 and 2 both hold the discussion of https:\/\/blog.example\/posts\/first\//);
});

test('treats a missing author as a deleted account', () => {
  const { records } = run([issue(1, 'posts/first/', 1)], [comment(1, 1, null, '2021-04-20T09:05:31Z')]);
  assert.deepEqual(records[0].user, ghost);
});

test('refuses comments without a page, a known issue or rendered HTML', () => {
  assert.throws(() => run([issue(1, 'posts/gone/', 1)], [comment(1, 1, reader, '2021-04-20T09:05:31Z')]), /no page in the site build for https:\/\/blog.example\/posts\/gone\//);
  assert.throws(() => run([], [comment(1, 9, reader, '2021-04-20T09:05:31Z')]), /issue 9, which is not in the export/);
  const { body_html, ...markdownOnly } = comment(1, 1, reader, '2021-04-20T09:05:31Z');
  assert.throws(() => run([issue(1, 'posts/first/', 1)], [markdownOnly]), /full\+json/);
});

test('serializes one JSON record per line, metadata first', () => {
  const lines = serialize(run([issue(1, 'posts/first/', 1)], [comment(1, 1, reader, '2021-04-20T09:05:31Z')])).trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).site, 'blog');
  assert.equal(JSON.parse(lines[1]).id, 'gh-1');
});
