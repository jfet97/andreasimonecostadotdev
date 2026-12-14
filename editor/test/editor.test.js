import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { articleFile } from '../server/article.js';
import { assertEditorBranch } from '../server/github.js';
import { childEnv } from '../server/preview.js';
import { article, other, owner, startEditor } from './harness.js';

/** @type {Awaited<ReturnType<typeof startEditor>>} */
let editor;
before(async () => { editor = await startEditor(); });
after(async () => {
  await editor.close();
  assert.deepEqual(editor.github.errors, [], 'the fake GitHub saw a forbidden request');
});

/** @param {import('./harness.js').Client} client */
async function newDraft(client, fields = article()) {
  const created = await client.json('/editor/api/drafts', { method: 'POST' });
  assert.equal(created.status, 201);
  const saved = await client.json(`/editor/api/drafts/${created.data.draft.id}`, {
    method: 'PUT', body: { revision: created.data.draft.revision, fields },
  });
  assert.equal(saved.status, 200);
  return saved.data.draft;
}

describe('access', () => {
  test('every route except the sign-in page needs a session', async () => {
    const client = editor.client();
    const page = await client.fetch('/editor/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Sign in with GitHub/);
    assert.doesNotMatch(html, /editor\.js/);

    const id = '0123456789abcdef';
    for (const [method, path] of [
      ['GET', '/editor/assets/editor.js'], ['GET', '/editor/assets/editor.css'], ['GET', '/editor/api/session'],
      ['GET', '/editor/api/drafts'], ['POST', '/editor/api/drafts'], ['GET', `/editor/api/drafts/${id}`],
      ['PUT', `/editor/api/drafts/${id}`], ['DELETE', `/editor/api/drafts/${id}`], ['GET', `/editor/api/drafts/${id}/status`],
      ['POST', `/editor/api/drafts/${id}/publish`], ['GET', `/editor/preview/drafts/${id}`], ['GET', '/editor/preview/_astro/site.css'],
      ['POST', '/editor/auth/logout'], ['GET', '/editor/unknown'],
    ]) {
      const response = await client.fetch(path, { method, body: method === 'GET' ? undefined : {} });
      assert.equal(response.status, 401, `${method} ${path}`);
    }

    client.jar.set('__Host-editor-session', 'forged');
    assert.equal((await client.fetch('/editor/api/drafts')).status, 401);
  });

  test('another GitHub account cannot get a session, and its token is revoked', async () => {
    const client = editor.client();
    const response = await client.signIn(other.login);
    assert.equal(response.status, 403);
    assert.match(await response.text(), /private/);
    assert.equal(client.jar.has('__Host-editor-session'), false);
    assert.equal(editor.github.revoked.length, 1);
    assert.equal((await client.fetch('/editor/api/drafts')).status, 401);
  });

  test('the callback needs the state and the browser that started the sign-in', async () => {
    const client = editor.client();
    const start = await client.fetch('/editor/auth/login', { site: 'none' });
    const authorize = new URL(/** @type {string} */ (start.headers.get('location')));
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authorize.searchParams.get('code_challenge'));
    assert.equal(authorize.searchParams.get('redirect_uri'), `${editor.origin}/editor/auth/callback`);
    authorize.searchParams.set('as', owner.login);
    const callback = new URL(/** @type {string} */ ((await fetch(authorize, { redirect: 'manual' })).headers.get('location')));

    const forged = new URL(callback);
    forged.searchParams.set('state', 'forged');
    assert.equal((await client.fetch(forged.pathname + forged.search, { site: null })).status, 400);
    // the nonce is single use: even the right state fails now
    assert.equal((await client.fetch(callback.pathname + callback.search, { site: null })).status, 400);
    // another browser has no nonce at all
    assert.equal((await editor.client().fetch(callback.pathname + callback.search, { site: null })).status, 400);
    assert.equal(client.jar.has('__Host-editor-session'), false);
  });

  test('the owner signs in with a host-only, HTTP-only, strict session cookie', async () => {
    const client = editor.client();
    const response = await client.signIn(owner.login);
    assert.equal(response.status, 200);
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith('__Host-editor-session='));
    assert.ok(cookie);
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) assert.ok(cookie.includes(attribute), attribute);
    assert.doesNotMatch(cookie, /Domain=/i);

    const shell = await client.fetch('/editor/');
    assert.equal(shell.status, 200);
    assert.match(await shell.text(), /editor\.js/);
    const csp = shell.headers.get('content-security-policy') ?? '';
    for (const directive of ["script-src 'self'", "frame-ancestors 'none'", "require-trusted-types-for 'script'"]) assert.ok(csp.includes(directive), directive);
    assert.equal(shell.headers.get('x-frame-options'), 'DENY');
    assert.deepEqual((await client.json('/editor/api/session')).data, { login: owner.login, id: owner.id });

    const out = await client.fetch('/editor/auth/logout', { method: 'POST' });
    assert.equal(out.status, 200);
    assert.equal((await client.fetch('/editor/api/drafts')).status, 401);
  });

  test('requests from other sites are refused', async () => {
    const client = editor.client();
    await client.signIn(owner.login);
    assert.equal((await client.fetch('/editor/api/drafts', { site: 'cross-site' })).status, 403);
    assert.equal((await client.fetch('/editor/api/drafts', { site: 'same-site' })).status, 403);
    assert.equal((await client.fetch('/editor/preview/drafts/0123456789abcdef', { site: 'cross-site' })).status, 403);
    assert.equal((await client.fetch('/editor/api/drafts', { method: 'POST', headers: { Origin: 'https://attacker.test' } })).status, 403);
    assert.equal((await client.fetch('/editor/api/drafts', { method: 'POST', headers: { Origin: 'null' } })).status, 403);
    // a link from another site may still open the editor
    const page = await client.fetch('/editor/', { site: 'cross-site', headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
    assert.equal(page.status, 200);
  });
});

describe('drafts', () => {
  test('are saved privately with revisions and survive a restart', async () => {
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client);
    assert.equal(draft.revision, 2);
    assert.equal(draft.fields.title, article().title);

    const stale = await client.json(`/editor/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: 1, fields: article() } });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.draft.revision, 2);
    const invalid = await client.json(`/editor/api/drafts/${draft.id}`, {
      method: 'PUT', body: { revision: 2, fields: article({ title: 'two\nlines' }) },
    });
    assert.equal(invalid.status, 400);

    const folder = join(editor.folder, 'data', 'drafts');
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(join(folder, `${draft.id}.json`))).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(folder)).filter((name) => name.endsWith('.tmp')), []);

    await editor.restart();
    assert.equal((await client.fetch('/editor/api/drafts')).status, 401, 'sessions end with the process');
    const again = editor.client();
    await again.signIn(owner.login);
    const listed = await again.json('/editor/api/drafts');
    assert.ok(listed.data.drafts.some((/** @type {{ id: string }} */ item) => item.id === draft.id));
    assert.equal((await again.json(`/editor/api/drafts/${draft.id}`)).data.draft.fields.body, article().body);

    const removed = await again.json(`/editor/api/drafts/${draft.id}`, { method: 'DELETE', body: { revision: 2 } });
    assert.equal(removed.status, 200);
    assert.equal((await again.fetch(`/editor/api/drafts/${draft.id}`)).status, 404);
  });

  test('the article file has the site frontmatter and only the post path', () => {
    const file = articleFile(article({ series: ['TypeScript'], translation: 'folding' }));
    assert.equal(file.path, 'content/posts/folding-lists-safely.en.md');
    assert.equal(file.content, [
      '---',
      'title: "Folding \\"lists\\" safely"',
      'description: "A short note."',
      'date: "2026-12-14"',
      'lang: "en"',
      'slug: "folding-lists-safely"',
      'translation: "folding"',
      'categories: ["typescript"]',
      'series: ["TypeScript"]',
      'tags: ["folds","types"]',
      '---',
      '',
      article().body.trim(),
      '',
    ].join('\n'));
  });
});

describe('publishing', () => {
  test('commits to an editor branch, opens a pull request and schedules the merge', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client);
    const branch = `editor/${draft.id}-1`;
    const path = 'content/posts/folding-lists-safely.en.md';

    const first = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.state, 'checks-pending');
    assert.equal(github.file(branch, path), articleFile(article()).content);
    assert.equal(github.file('main', path), undefined, 'main is untouched');
    const pr = github.pulls.get(first.data.pull.number);
    assert.equal(pr.base.ref, 'main');
    assert.equal(pr.head.ref, branch);
    assert.equal(pr.title, article().title);
    assert.ok(pr.auto_merge, 'auto-merge waits for the required checks');
    assert.ok(github.writes.every(({ path: url }) => !/heads\/main$/.test(url)));

    // a retry changes nothing
    const writes = github.writes.length;
    const retry = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.pull.number, first.data.pull.number);
    assert.equal(github.writes.length, writes);
    assert.equal(github.pulls.size, 1);

    // an edit adds one commit to the same pull request
    const edited = await client.json(`/editor/api/drafts/${draft.id}`, {
      method: 'PUT', body: { revision: draft.revision, fields: article({ body: 'Updated text.' }) },
    });
    const head = github.refs.get(branch);
    const second = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: edited.data.draft.revision } });
    assert.equal(second.data.pull.number, first.data.pull.number);
    assert.deepEqual(github.commits.get(/** @type {string} */ (github.refs.get(branch)))?.parents, [head]);
    assert.match(/** @type {string} */ (github.file(branch, path)), /Updated text\./);

    // stale revisions are refused
    const stale = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
    assert.equal(stale.status, 409);

    // check results reach the status
    const sha = /** @type {string} */ (github.refs.get(branch));
    github.checks.set(sha, [{ name: 'Verify site', status: 'completed', conclusion: 'failure', html_url: 'https://github.test/run/1' }]);
    const failed = await client.json(`/editor/api/drafts/${draft.id}/status`);
    assert.equal(failed.data.state, 'checks-failed');
    assert.deepEqual(failed.data.checks, [{ name: 'Verify site', status: 'completed', conclusion: 'failure', url: 'https://github.test/run/1' }]);

    // the draft cannot be deleted while its pull request is open
    const blocked = await client.json(`/editor/api/drafts/${draft.id}`, { method: 'DELETE', body: { revision: edited.data.draft.revision } });
    assert.equal(blocked.status, 409);

    // a branch behind strict protection is updated on the next publish
    github.advanceMain();
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'behind');
    await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: edited.data.draft.revision } });
    assert.ok(github.writes.some(({ path: url }) => url.endsWith(`/pulls/${first.data.pull.number}/update-branch`)));

    // GitHub merges after the checks pass; the status follows the release
    github.merge(first.data.pull.number);
    const mergeCommit = /** @type {string} */ (github.refs.get('main'));
    github.checks.set(mergeCommit, [{ name: 'publish', status: 'in_progress', conclusion: null, html_url: 'https://github.test/run/2' }]);
    const merged = await client.json(`/editor/api/drafts/${draft.id}/status`);
    assert.equal(merged.data.state, 'merged');
    assert.equal(merged.data.release, 'pending');
    const stored = (await client.json(`/editor/api/drafts/${draft.id}`)).data.draft;
    assert.equal(stored.published.path, path);

    // after publication the address is fixed, and the next publish starts a new branch
    const moved = await client.json(`/editor/api/drafts/${draft.id}`, {
      method: 'PUT', body: { revision: stored.revision, fields: article({ slug: 'another-slug', body: 'Updated text.' }) },
    });
    assert.equal(moved.status, 409);
    const fixed = await client.json(`/editor/api/drafts/${draft.id}`, {
      method: 'PUT', body: { revision: stored.revision, fields: article({ body: 'Third version.' }) },
    });
    const next = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: fixed.data.draft.revision } });
    assert.equal(next.status, 200, JSON.stringify(next.data));
    assert.notEqual(next.data.pull.number, first.data.pull.number);
    assert.equal(github.pulls.get(next.data.pull.number).head.ref, `editor/${draft.id}-2`);
  });

  test('merges directly only when GitHub reports every check passed', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ slug: 'already-checked', title: 'Already checked' }));
    const published = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
    const number = published.data.pull.number;
    // simulate a lost auto-merge request: the checks pass before the retry
    github.pulls.get(number).auto_merge = null;
    github.checks.set(/** @type {string} */ (github.refs.get(`editor/${draft.id}-1`)), [
      { name: 'Verify site', status: 'completed', conclusion: 'success', html_url: 'https://github.test/run/3' },
    ]);
    const retry = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(github.pulls.get(number).merged, true);
    assert.equal(retry.data.state, 'merged');
  });

  test('refuses a slug that another post already uses, without writing', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ slug: 'existing' }));
    const before = github.writes.length;
    const response = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
    assert.equal(response.status, 409);
    assert.match(response.data.error, /already exists/);
    assert.equal(github.writes.length, before);
  });

  test('refuses an incomplete article', async () => {
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ title: '', slug: 'bad slug', body: '' }));
    const response = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
    assert.equal(response.status, 422);
    assert.deepEqual(response.data.problems.map((/** @type {{ field: string }} */ problem) => problem.field), ['title', 'slug', 'body']);
  });

  test('writes only to editor branches', () => {
    assert.throws(() => assertEditorBranch('main'));
    assert.throws(() => assertEditorBranch('editor/../main'));
    assert.throws(() => assertEditorBranch('editor/0123456789abcdef-0'));
    assert.equal(assertEditorBranch('editor/0123456789abcdef-3'), 'editor/0123456789abcdef-3');
  });
});

test('the preview child gets no credentials from the editor environment', () => {
  const env = childEnv({ PATH: '/bin', HOME: '/home/editor', EDITOR_GITHUB_CLIENT_SECRET_FILE: '/run/secrets/x', GITHUB_TOKEN: 'secret', AWS_SECRET: 'x' }, {
    work: '/tmp/w', input: '/tmp/w/input', output: '/tmp/w/output', cache: '/tmp/cache',
  });
  assert.deepEqual(Object.keys(env).sort(), [
    'ASTRO_TELEMETRY_DISABLED', 'EDITOR_PREVIEW_CACHE', 'EDITOR_PREVIEW_INPUT', 'EDITOR_PREVIEW_OUTPUT', 'HOME', 'NODE_ENV', 'PATH', 'TMPDIR',
  ]);
});
