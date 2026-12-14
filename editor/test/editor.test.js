import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { articleFile } from '../server/article.js';
import { loadConfig } from '../server/config.js';
import { assertEditorBranch } from '../server/github.js';
import { childEnv } from '../server/preview.js';
import { article, other, owner, publishedIndex, startEditor } from './harness.js';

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
      ['GET', '/editor/api/published'], ['POST', '/editor/auth/logout'], ['GET', '/editor/unknown'],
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
    assert.equal(out.headers.get('clear-site-data'), null, 'cookies of other sites under the domain stay');
    assert.deepEqual(out.headers.getSetCookie().map((line) => line.split('=')[0]).sort(), ['__Host-editor-login', '__Host-editor-session']);
    assert.equal((await client.fetch('/editor/api/drafts')).status, 401);
  });

  test('answers only on its own origin', async () => {
    const client = editor.client();
    assert.equal((await client.fetch('/editor/', { headers: { Host: 'site.test' } })).status, 421);
    assert.equal((await client.fetch('/editor/auth/login', { headers: { Host: 'site.test' } })).status, 421);
    assert.equal((await client.fetch('/healthz', { headers: { Host: '127.0.0.1:8080' } })).status, 200);
    const root = await client.fetch('/');
    assert.equal(root.status, 308);
    assert.equal(root.headers.get('location'), '/editor/');

    const env = {
      EDITOR_OWNER_ID: '1', EDITOR_GITHUB_CLIENT_ID: 'Iv1.test', EDITOR_DATA_DIR: '/tmp/x',
      EDITOR_GITHUB_CLIENT_SECRET_FILE: join(editor.folder, 'client-secret'),
    };
    for (const origin of ['https://site.test/editor', 'https://site.test/?a=1', 'http://site.test', 'https://user@site.test']) {
      assert.throws(() => loadConfig({ ...env, EDITOR_PUBLIC_ORIGIN: origin }), /EDITOR_PUBLIC_ORIGIN/, origin);
    }
    assert.equal(loadConfig({ ...env, EDITOR_PUBLIC_ORIGIN: 'https://editor.site.test/' }).origin, 'https://editor.site.test');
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

describe('published articles', () => {
  test('come from the site index, in both languages, with links on the site only', async () => {
    const { site } = editor;
    const anonymous = editor.client();
    const before = site.requests.length;
    assert.equal((await anonymous.fetch('/editor/api/published')).status, 401);
    assert.equal(site.requests.length, before, 'no session, no request to the site');

    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client);
    const { status, data } = await client.json('/editor/api/published');
    assert.equal(status, 200);
    assert.equal(data.site, site.url);
    assert.deepEqual(site.requests.slice(before), ['GET /posts.json']);
    assert.deepEqual(data.posts, [
      { title: 'The newest article', date: '2025-06-01', lang: 'en', url: `${site.url}/posts/the-newest-article/` },
      { title: 'Un articolo <b>in italiano</b>', date: '2025-01-15', lang: 'it', url: `${site.url}/it/posts/un-articolo-in-italiano/` },
      { title: 'An older article', date: '2024-03-01', lang: 'en', url: `${site.url}/posts/an-older-article/` },
    ]);
    assert.equal(publishedIndex.posts.length, data.posts.length);
    // the private drafts stay apart from the public list
    assert.ok(!JSON.stringify(data).includes(draft.id));
    assert.ok((await client.json('/editor/api/drafts')).data.drafts.some((/** @type {{ id: string }} */ item) => item.id === draft.id));
  });

  test('a broken, hostile or unreachable index fails on its own and is never followed elsewhere', async () => {
    const { site } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    /** @type {[string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void][]} */
    const cases = [
      ['server error', (_req, res) => void res.writeHead(500).end()],
      ['not JSON', (_req, res) => void res.writeHead(200, { 'Content-Type': 'application/json' }).end('<html>')],
      ['redirect', (_req, res) => void res.writeHead(302, { Location: 'https://elsewhere.test/posts.json' }).end()],
      ['too large', (_req, res) => void res.writeHead(200).end(JSON.stringify({ posts: [], pad: 'x'.repeat(600 * 1024) }))],
      ['link to another origin', (_req, res) => void res.writeHead(200).end(JSON.stringify({ posts: [{ ...publishedIndex.posts[0], path: '//elsewhere.test/posts/x/' }] }))],
      ['script link', (_req, res) => void res.writeHead(200).end(JSON.stringify({ posts: [{ ...publishedIndex.posts[0], path: 'javascript:alert(1)' }] }))],
      ['bad language', (_req, res) => void res.writeHead(200).end(JSON.stringify({ posts: [{ ...publishedIndex.posts[0], lang: 'fr' }] }))],
    ];
    try {
      for (const [name, handler] of cases) {
        site.handler = handler;
        const { status, data } = await client.json('/editor/api/published');
        assert.equal(status, 502, name);
        assert.equal(typeof data.error, 'string', name);
        assert.equal(data.posts, undefined, name);
      }
      // drafts do not depend on the site
      assert.equal((await client.fetch('/editor/api/drafts')).status, 200);
    } finally {
      site.handler = null;
    }
    assert.equal((await client.fetch('/editor/api/published')).status, 200, 'a retry works once the site recovers');
    assert.ok(!site.requests.some((line) => !line.startsWith('GET /posts.json')), 'only the index is requested');
  });

  test('the site origin is fixed by configuration and must be HTTPS', () => {
    const env = {
      EDITOR_OWNER_ID: '1', EDITOR_GITHUB_CLIENT_ID: 'Iv1.test', EDITOR_DATA_DIR: '/tmp/x', EDITOR_PUBLIC_ORIGIN: 'https://editor.site.test',
      EDITOR_GITHUB_CLIENT_SECRET_FILE: join(editor.folder, 'client-secret'),
    };
    assert.equal(loadConfig(env).siteOrigin, 'https://andreasimonecosta.dev');
    assert.equal(loadConfig({ ...env, EDITOR_SITE_ORIGIN: 'https://site.test/' }).siteOrigin, 'https://site.test');
    for (const origin of ['http://site.test', 'https://site.test/posts.json', 'https://user@site.test']) {
      assert.throws(() => loadConfig({ ...env, EDITOR_SITE_ORIGIN: origin }), /EDITOR_SITE_ORIGIN/, origin);
    }
  });
});

describe('publishing', () => {
  /** @param {import('./harness.js').Client} client @param {{ id: string, revision: number }} draft */
  const publish = (client, draft) => client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
  /** @param {import('./harness.js').Client} client @param {{ id: string, revision: number }} draft @param {Partial<import('../server/article.js').Fields>} fields */
  const edit = (client, draft, fields) => client.json(`/editor/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: draft.revision, fields: article(fields) } });

  test('commits to an editor branch, opens a pull request and schedules the merge', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client);
    const branch = `editor/${draft.id}-1`;
    const path = 'content/posts/folding-lists-safely.en.md';

    const first = await publish(client, draft);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.state, 'checks-pending');
    assert.equal(github.file(branch, path), articleFile(article()).content);
    assert.equal(github.file('main', path), undefined, 'main is untouched');
    const pr = github.pulls.get(first.data.pull.number);
    assert.equal(pr.base.ref, 'main');
    assert.equal(pr.head.ref, branch);
    assert.equal(pr.title, article().title);
    assert.equal(pr.auto_merge?.head, github.refs.get(branch), 'auto-merge is bound to the head the editor checked');
    assert.ok(github.writes.every(({ path: url }) => !/heads\/main$/.test(url)));

    // a retry changes nothing
    const writes = github.writes.length;
    const retry = await publish(client, draft);
    assert.equal(retry.status, 200);
    assert.equal(retry.data.pull.number, first.data.pull.number);
    assert.equal(github.writes.length, writes);
    assert.equal(github.pulls.size, 1);

    // an edit adds one commit to the same pull request
    const edited = await edit(client, draft, { body: 'Updated text.' });
    const head = github.refs.get(branch);
    const second = await publish(client, edited.data.draft);
    assert.equal(second.data.pull.number, first.data.pull.number);
    assert.deepEqual(github.commits.get(/** @type {string} */ (github.refs.get(branch)))?.parents, [head]);
    assert.match(/** @type {string} */ (github.file(branch, path)), /Updated text\./);

    // stale revisions are refused
    assert.equal((await publish(client, draft)).status, 409);

    // only the required job decides the state; its latest run counts
    const sha = /** @type {string} */ (github.refs.get(branch));
    github.check(sha, 'Verify site', 'completed', 'failure');
    github.check(sha, 'GitGuardian Security Checks', 'completed', 'success', 'gitguardian');
    const failed = await client.json(`/editor/api/drafts/${draft.id}/status`);
    assert.equal(failed.data.state, 'checks-failed');
    assert.equal(failed.data.checks.length, 2);
    github.check(sha, 'Verify site', 'in_progress');
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'checks-pending');

    // the draft cannot be deleted while its pull request is open
    const blocked = await client.json(`/editor/api/drafts/${draft.id}`, { method: 'DELETE', body: { revision: edited.data.draft.revision } });
    assert.equal(blocked.status, 409);

    // a branch behind strict protection is updated on the next publish
    github.advanceMain();
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'behind');
    await publish(client, edited.data.draft);
    assert.ok(github.writes.some(({ path: url }) => url.endsWith(`/pulls/${first.data.pull.number}/update-branch`)));

    // GitHub merges after the checks pass; the status follows the publish job only
    github.merge(first.data.pull.number);
    const mergeCommit = /** @type {string} */ (github.refs.get('main'));
    github.check(mergeCommit, 'GitGuardian Security Checks', 'completed', 'success', 'gitguardian');
    github.check(mergeCommit, 'publish', 'completed', 'success', 'another-app');
    const merged = await client.json(`/editor/api/drafts/${draft.id}/status`);
    assert.equal(merged.data.state, 'merged');
    assert.equal(merged.data.release, 'pending', 'other checks do not make the release ready');
    github.check(mergeCommit, 'publish', 'completed', 'success');
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.release, 'passed');
    const stored = (await client.json(`/editor/api/drafts/${draft.id}`)).data.draft;
    assert.equal(stored.path, path);

    // publishing again without changes reports the merge instead of opening an empty pull request
    const unchanged = await publish(client, stored);
    assert.equal(unchanged.status, 200, JSON.stringify(unchanged.data));
    assert.equal(unchanged.data.state, 'merged');
    assert.equal(github.pulls.size, 1);
    assert.equal(github.refs.has(`editor/${draft.id}-2`), false);

    // a later edit starts a new branch for the same file
    const fixed = await edit(client, stored, { body: 'Third version.' });
    const next = await publish(client, fixed.data.draft);
    assert.equal(next.status, 200, JSON.stringify(next.data));
    assert.notEqual(next.data.pull.number, first.data.pull.number);
    assert.equal(github.pulls.get(next.data.pull.number).head.ref, `editor/${draft.id}-2`);
  });

  test('a merge the editor has not seen yet keeps the article on its file', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ slug: 'unseen-merge', title: 'Unseen merge' }));
    const path = 'content/posts/unseen-merge.en.md';
    const first = await publish(client, draft);
    // GitHub merges while nobody looks at the status
    github.merge(first.data.pull.number);

    // the slug and language stay fixed, so an existing article cannot become the target
    for (const fields of [{ slug: 'existing' }, { lang: /** @type {const} */ ('it') }]) {
      const moved = await edit(client, draft, { slug: 'unseen-merge', title: 'Unseen merge', ...fields });
      assert.equal(moved.status, 409);
      assert.deepEqual(moved.data.locked, { slug: 'unseen-merge', lang: 'en' });
    }
    const edited = await edit(client, draft, { slug: 'unseen-merge', title: 'Unseen merge', body: 'Second version.' });
    assert.equal(edited.status, 200);
    const second = await publish(client, edited.data.draft);
    assert.equal(second.status, 200, JSON.stringify(second.data));
    const pr = github.pulls.get(second.data.pull.number);
    assert.equal(pr.head.ref, `editor/${draft.id}-2`);
    const tree = github.writes.filter(({ path: url }) => url.endsWith('/git/trees')).at(-1);
    assert.deepEqual(tree?.body.tree.map((/** @type {{ path: string }} */ entry) => entry.path), [path], 'the commit writes only this article');
    github.merge(pr.number);
    assert.equal(github.file('main', github.existing), 'existing', 'the existing article is untouched');
    assert.match(/** @type {string} */ (github.file('main', path)), /Second version\./);
  });

  test('two drafts with one slug: the second cannot replace the first', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const fields = article({ slug: 'shared-slug', title: 'First' });
    const a = await newDraft(client, fields);
    const b = await newDraft(client, { ...fields, title: 'Second', body: 'Another text.' });
    const fromA = await publish(client, a);
    const fromB = await publish(client, b);
    assert.equal(fromB.status, 200, 'both are new while neither is merged');
    github.merge(fromA.data.pull.number);

    const bBranch = `editor/${b.id}-1`;
    const head = github.refs.get(bBranch);
    const again = await publish(client, b);
    assert.equal(again.status, 409);
    assert.match(again.data.error, /from another change/);
    assert.equal(github.refs.get(bBranch), head, 'nothing was written');
    assert.equal(github.pulls.get(fromB.data.pull.number).auto_merge?.head, head);
    assert.match(/** @type {string} */ (github.file('main', 'content/posts/shared-slug.en.md')), /title: "First"/);
  });

  test('a same-path commit on main during a first publish is never replaced', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const theirs = 'An article that another change added.';
    /** @type {((path: string) => void)[]} */
    const moments = [
      // just before the editor reads the base branch
      (path) => {
        github.beforeRequest = (method, route) => {
          if (method !== 'GET' || route !== 'git/ref/heads/main') return;
          github.beforeRequest = undefined;
          github.push('main', { [path]: theirs });
        };
      },
      // just after the editor found the file missing, before it creates the branch
      (path) => {
        github.afterRequest = (method, route) => {
          if (method !== 'GET' || route !== `contents/${path}`) return;
          github.afterRequest = undefined;
          github.push('main', { [path]: theirs });
        };
      },
    ];
    for (const [index, arm] of moments.entries()) {
      const slug = `raced-${index}`;
      const path = `content/posts/${slug}.en.md`;
      const draft = await newDraft(client, article({ slug, title: `Raced ${index}` }));
      arm(path);
      const response = await publish(client, draft);
      assert.equal(response.status, 409, JSON.stringify(response.data));
      assert.match(response.data.error, /already/);
      assert.equal(github.file('main', path), theirs, 'the other change stays on main');
      const prs = [...github.pulls.values()].filter((pr) => pr.head.ref.startsWith(`editor/${draft.id}-`));
      for (const pr of prs) {
        assert.equal(pr.auto_merge, null, 'auto-merge is never armed');
        assert.equal(pr.merged, false);
        // GitHub sees the same conflict and would not merge either
        assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'conflict');
      }
      assert.equal(prs.length, index, 'a branch from the checked base opens a pull request that conflicts');
    }
  });

  test('merges directly only when the required job passed on the unmoved head', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ slug: 'already-checked', title: 'Already checked' }));
    const published = await publish(client, draft);
    const number = published.data.pull.number;
    const sha = /** @type {string} */ (github.refs.get(`editor/${draft.id}-1`));
    // simulate a lost auto-merge request: checks finish before the retry, so GitHub refuses auto-merge
    github.pulls.get(number).auto_merge = null;

    // success from other apps or names is not the required job
    github.check(sha, 'GitGuardian Security Checks', 'completed', 'success', 'gitguardian');
    github.check(sha, 'Verify site', 'completed', 'success', 'another-app');
    const unrelated = await publish(client, draft);
    assert.equal(unrelated.status, 200);
    assert.equal(github.pulls.get(number).merged, false);
    assert.match(unrelated.data.warning, /did not schedule the merge/);
    assert.equal(unrelated.data.state, 'checks-pending');

    // a head that moves between the check and the merge is not merged
    github.check(sha, 'Verify site', 'completed', 'success');
    github.beforeAutoMerge = () => { github.beforeAutoMerge = undefined; github.push(`editor/${draft.id}-1`, { 'README.md': 'changed' }); };
    const moved = await publish(client, draft);
    assert.equal(moved.status, 200);
    assert.match(moved.data.warning, /did not schedule the merge/);
    assert.equal(github.pulls.get(number).merged, false);
    // the foreign commit now blocks any further publish of this pull request
    assert.equal((await publish(client, draft)).status, 409);
  });

  test('merges directly when the required job passed', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ slug: 'passed-checks', title: 'Passed checks' }));
    const published = await publish(client, draft);
    const number = published.data.pull.number;
    github.pulls.get(number).auto_merge = null;
    github.check(/** @type {string} */ (github.refs.get(`editor/${draft.id}-1`)), 'Verify site', 'completed', 'success');
    const retry = await publish(client, draft);
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(github.pulls.get(number).merged, true);
    assert.equal(retry.data.state, 'merged');
  });

  test('refuses a pull request that someone retargeted or extended', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);

    const draft = await newDraft(client, article({ slug: 'retargeted', title: 'Retargeted' }));
    const number = (await publish(client, draft)).data.pull.number;
    github.pulls.get(number).base.ref = 'release';
    const publishing = await publish(client, draft);
    assert.equal(publishing.status, 409);
    assert.match(publishing.data.error, /no longer merges/);
    // merged into another branch, it published nothing
    Object.assign(github.pulls.get(number), { state: 'closed', merged: true, merged_at: new Date().toISOString(), merge_commit_sha: 'f'.repeat(40) });
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'closed');
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}`)).data.draft.published, null);

    const extended = await newDraft(client, article({ slug: 'extended', title: 'Extended' }));
    const pr = (await publish(client, extended)).data.pull.number;
    assert.ok(github.pulls.get(pr).auto_merge);
    github.push(`editor/${extended.id}-1`, { '.github/workflows/verify-site.yaml': 'on: push' });
    const refused = await publish(client, extended);
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /changes more than this article/);
    assert.equal(github.pulls.get(pr).auto_merge, null, 'auto-merge is turned off');
  });

  test('refuses a slug that another post already uses, without writing, and lets the slug change', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ slug: 'existing' }));
    const before = github.writes.length;
    const response = await publish(client, draft);
    assert.equal(response.status, 409);
    assert.match(response.data.error, /already exists/);
    assert.equal(github.writes.length, before);

    const renamed = await edit(client, draft, { slug: 'not-existing' });
    assert.equal(renamed.status, 200, 'a refused publish does not fix the slug');
    assert.equal((await publish(client, renamed.data.draft)).status, 200);
  });

  test('refuses an incomplete article', async () => {
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ title: '', slug: 'bad slug', body: '' }));
    const response = await publish(client, draft);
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
