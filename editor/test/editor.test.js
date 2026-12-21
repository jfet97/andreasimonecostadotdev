import assert from 'node:assert/strict';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { articleFile, readArticle, updateArticle } from '../server/article.js';
import { loadConfig } from '../server/config.js';
import { assertEditorBranch, blobSha } from '../server/github.js';
import { childEnv, siteImages } from '../server/preview.js';
import { article, legacy, legacyFile, other, owner, publishedIndex, startEditor } from './harness.js';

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
      ['GET', '/editor/assets/editor.js'], ['GET', '/editor/assets/editor.css'], ['GET', '/editor/assets/colors.js'], ['GET', '/editor/assets/langs/ts.mjs'], ['GET', '/editor/api/session'],
      ['GET', '/editor/api/drafts'], ['POST', '/editor/api/drafts'], ['GET', `/editor/api/drafts/${id}`],
      ['PUT', `/editor/api/drafts/${id}`], ['DELETE', `/editor/api/drafts/${id}`], ['GET', `/editor/api/drafts/${id}/status`],
      ['POST', `/editor/api/drafts/${id}/publish`], ['GET', `/editor/preview/drafts/${id}`], ['GET', '/editor/preview/_astro/site.css'],
      ['GET', '/editor/api/published'], ['POST', '/editor/api/published/edit'], ['POST', '/editor/auth/logout'], ['GET', '/editor/unknown'],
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
    const listed = await client.json('/editor/api/drafts');
    assert.ok(listed.data.drafts.some((/** @type {{ id: string }} */ item) => item.id === draft.id));
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}`)).data.draft.fields.body, article().body);

    const removed = await client.json(`/editor/api/drafts/${draft.id}`, { method: 'DELETE', body: { revision: 2 } });
    assert.equal(removed.status, 200);
    assert.equal((await client.fetch(`/editor/api/drafts/${draft.id}`)).status, 404);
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

describe('the public site header', () => {
  /** The headers of a script's fetch from a page of the site, which is another origin on the same site. */
  const fromSite = () => ({ Origin: editor.site.url, 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' });
  /** @param {import('./harness.js').Client} client @param {Record<string, string>} [headers] @param {string} [method] */
  const hint = (client, headers = fromSite(), method = 'GET') => client.fetch('/editor/api/session-hint', { method, site: 'same-site', headers });
  /** @param {import('./harness.js').Client} client */
  const signedIn = async (client) => (await client.json('/editor/api/session')).status === 200;

  test('the session hint tells only the site whether the owner is signed in, and nothing else', async () => {
    const client = editor.client();
    for (const expected of [false, true]) {
      if (expected) await client.signIn(owner.login);
      const response = await hint(client);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { signedIn: expected });
      assert.equal(response.headers.get('access-control-allow-origin'), editor.site.url);
      assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
      assert.match(response.headers.get('vary') ?? '', /(^|, )Origin(,|$)/);
      assert.match(response.headers.get('vary') ?? '', /Cookie/);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(response.headers.getSetCookie(), [], 'the hint never sets or renews a cookie');
      for (const name of ['access-control-allow-methods', 'access-control-allow-headers', 'access-control-expose-headers']) {
        assert.equal(response.headers.get(name), null, name);
      }
    }
    // a browser without Fetch Metadata still sends the origin
    const older = await client.fetch('/editor/api/session-hint', { site: null, headers: { Origin: editor.site.url } });
    assert.deepEqual(await older.json(), { signedIn: true });
    const forged = editor.client();
    forged.jar.set('__Host-editor-session', 'forged');
    assert.deepEqual(await (await hint(forged)).json(), { signedIn: false });
  });

  test('the session hint refuses every other origin, method and kind of request', async () => {
    const client = editor.client();
    await client.signIn(owner.login);
    /** @type {Record<string, string>[]} */
    const refused = [
      { Origin: 'https://attacker.test', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' },
      { Origin: 'null', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' },
      { Origin: editor.origin, 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' },
      { Origin: `${editor.site.url}.attacker.test`, 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' },
      { Origin: editor.site.url.replace('http:', 'https:'), 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' },
      { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' },
      { ...fromSite(), 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' },
      { ...fromSite(), 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'script' },
      { ...fromSite(), 'Sec-Fetch-Dest': 'iframe' },
    ];
    for (const headers of refused) {
      const response = await hint(client, headers);
      assert.equal(response.status, 403, JSON.stringify(headers));
      assert.equal(response.headers.get('access-control-allow-origin'), null);
      assert.doesNotMatch(await response.text(), /signedIn/);
    }
    for (const site of ['cross-site', 'same-origin', 'none']) {
      const response = await client.fetch('/editor/api/session-hint', { site, headers: fromSite() });
      assert.equal(response.status, 403, site);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    for (const method of ['POST', 'OPTIONS', 'PUT', 'DELETE', 'HEAD']) {
      const response = await hint(client, { ...fromSite(), 'Access-Control-Request-Method': 'GET' }, method);
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get('allow'), 'GET');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    assert.ok(await signedIn(client), 'none of it ends the session');
  });

  test('signing out from the site asks first, and only the editor\'s own form ends the session', async () => {
    const { github, site } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client);
    const navigation = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };

    // the Sign out link of a page of the site opens a page that asks
    const page = await client.fetch('/editor/auth/signout?return=/it/posts/una-%22prova%22/', { site: 'same-site', headers: navigation });
    assert.equal(page.status, 200);
    assert.deepEqual(page.headers.getSetCookie(), []);
    const html = await page.text();
    assert.match(html, /<form method="post" action="\/editor\/auth\/signout">/);
    assert.match(html, /name="return" value="\/it\/posts\/una-%22prova%22\/"/);
    assert.ok(html.includes(`href="${site.url}/it/posts/una-%22prova%22/"`));
    assert.match(page.headers.get('content-security-policy') ?? '', new RegExp(`form-action 'self' ${site.url};`));
    assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(page.headers.get('referrer-policy'), 'same-origin', 'its form sends the editor\'s origin');
    assert.ok(await signedIn(client), 'opening the page changes nothing');

    // a page of the site, a page of another site or a request without an origin cannot sign out
    const form = new URLSearchParams({ return: '/' });
    for (const [label, options] of /** @type {const} */ ([
      ['a form of the site', { site: 'same-site', headers: { Origin: site.url, ...navigation } }],
      ['a script of the site', { site: 'same-site', headers: { Origin: site.url, 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' } }],
      ['a form of another site', { site: 'cross-site', headers: { Origin: 'https://attacker.test', ...navigation } }],
      ['no origin', { site: 'same-origin', headers: { Origin: '' } }],
      ['an opaque origin', { site: 'same-origin', headers: { Origin: 'null' } }],
    ])) {
      const response = await client.fetch('/editor/auth/signout', { method: 'POST', body: form, ...options });
      assert.equal(response.status, 403, label);
      assert.deepEqual(response.headers.getSetCookie(), [], label);
    }
    assert.equal((await client.fetch('/editor/auth/signout', { method: 'POST', body: { return: '/' } })).status, 415, 'only a form');
    assert.ok(await signedIn(client));

    const revoked = github.revoked.length;
    const out = await client.fetch('/editor/auth/signout', { method: 'POST', body: new URLSearchParams({ return: '/it/posts/una-%22prova%22/' }) });
    assert.equal(out.status, 303);
    assert.equal(out.headers.get('location'), `${site.url}/it/posts/una-%22prova%22/`);
    assert.deepEqual(out.headers.getSetCookie().map((line) => line.split('=')[0]).sort(), ['__Host-editor-login', '__Host-editor-session']);
    assert.equal(github.revoked.length, revoked + 1, 'the GitHub token is revoked');
    assert.equal(await signedIn(client), false);
    assert.deepEqual(await (await hint(client)).json(), { signedIn: false });

    // the drafts stay for the next sign-in
    await client.signIn(owner.login);
    assert.ok((await client.json('/editor/api/drafts')).data.drafts.some((/** @type {{ id: string }} */ item) => item.id === draft.id));

    // signed out, the page only links back
    const anonymous = editor.client();
    const plain = await (await anonymous.fetch('/editor/auth/signout', { site: 'same-site', headers: navigation })).text();
    assert.doesNotMatch(plain, /<form/);
    assert.ok(plain.includes(`href="${site.url}/"`));
  });

  test('signing out returns only to a page of the site, or its homepage', async () => {
    const { site } = editor;
    const client = editor.client();
    const cases = {
      '/posts/x/': '/posts/x/',
      '/posts/x/?q=1#top': '/posts/x/',
      '/posts/../it/': '/it/',
      '/%2F%2Fattacker.test/': '/%2F%2Fattacker.test/',
      '//attacker.test/': '/',
      '/\\attacker.test/': '/',
      '\\\\attacker.test/': '/',
      'https://attacker.test/': '/',
      [`${site.url}/posts/x/`]: '/',
      'javascript:alert(1)': '/',
      'posts/x/': '/',
      '/posts/x/\r\nSet-Cookie: a=b': '/',
      '/\tposts/': '/',
      [`/${'a'.repeat(300)}`]: '/',
      '': '/',
    };
    for (const [value, expected] of Object.entries(cases)) {
      const out = await client.fetch('/editor/auth/signout', { method: 'POST', body: new URLSearchParams({ return: value }) });
      assert.equal(out.status, 303, JSON.stringify(value));
      assert.equal(out.headers.get('location'), `${site.url}${expected}`, JSON.stringify(value));
      const page = await (await client.fetch(`/editor/auth/signout?return=${encodeURIComponent(value)}`, { site: 'none' })).text();
      assert.ok(page.includes(`href="${site.url}${expected}"`), JSON.stringify(value));
    }
    assert.equal((await client.fetch('/editor/auth/signout', { method: 'POST', body: new URLSearchParams() })).headers.get('location'), `${site.url}/`);
    const large = new URLSearchParams({ return: '/', padding: 'x'.repeat(5000) });
    assert.equal((await client.fetch('/editor/auth/signout', { method: 'POST', body: large })).status, 413);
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
      { title: 'Un articolo <b>in MDX</b>', date: '2025-01-15', lang: 'it', url: `${site.url}/it/posts/un-articolo-mdx/`, source: 'Un articolo MDX.it.mdx', editable: false },
      {
        title: 'What the heck is a homomorphic mapped type?', date: '2023-12-28', lang: 'en',
        url: `${site.url}/posts/what-the-heck-is-a-homomorphic-mapped-type/`, source: legacy.en, editable: true,
      },
      {
        title: 'Che diamine è un mapped type omomorfo?', date: '2023-09-14', lang: 'it',
        url: `${site.url}/it/posts/che-diamine-%C3%A8-un-mapped-type-omomorfo/`, source: legacy.it, editable: true,
      },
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
      ['file outside the articles', (_req, res) => void res.writeHead(200).end(JSON.stringify({ posts: [{ ...publishedIndex.posts[0], source: '../README.md' }] }))],
      ['hidden file', (_req, res) => void res.writeHead(200).end(JSON.stringify({ posts: [{ ...publishedIndex.posts[0], source: '.hidden.md' }] }))],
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

describe('editing published articles', () => {
  /** @param {import('./harness.js').Client} client @param {unknown} source */
  const open = (client, source) => client.json('/editor/api/published/edit', { method: 'POST', body: { source } });
  /** @param {import('./harness.js').Client} client @param {any} draft @param {Partial<import('../server/article.js').Fields>} changes */
  const save = (client, draft, changes) => client.json(`/editor/api/drafts/${draft.id}`, {
    method: 'PUT', body: { revision: draft.revision, fields: { ...draft.fields, ...changes } },
  });
  /** @param {import('./harness.js').Client} client @param {{ id: string, revision: number }} draft */
  const publish = (client, draft) => client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
  /** @param {unknown} index */
  const serve = (index) => {
    editor.site.handler = (_req, res) => void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(index));
  };
  /** Puts more real articles of the repository on main and lists them on the site, as its build would. @param {string[]} names */
  function list(names) {
    editor.github.push('main', Object.fromEntries(names.map((name) => [`content/posts/${name}`, legacyFile(name)])));
    serve({
      posts: [...publishedIndex.posts, ...names.map((name) => {
        const { fields, slug } = readArticle(legacyFile(name));
        return { title: fields.title, date: fields.date, lang: fields.lang, path: `${fields.lang === 'it' ? '/it' : ''}/posts/${encodeURIComponent(slug)}/`, source: name };
      })],
    });
  }
  afterEach(() => { editor.site.handler = null; });

  test('every published Markdown file of the repository opens, keeps its bytes and changes only what is edited', async () => {
    const { parseFrontmatter } = await import('@astrojs/internal-helpers/frontmatter');
    const folder = fileURLToPath(new URL('../../content/posts/', import.meta.url));
    /** @type {Record<string, number>} */
    const opened = { en: 0, it: 0 };
    for (const name of (await readdir(folder)).filter((file) => file.endsWith('.md'))) {
      const content = await readFile(join(folder, name), 'utf8');
      /** @type {Record<string, any>} */
      const site = parseFrontmatter(content).frontmatter;
      if (site.draft === true || site.published === false) continue;

      // the editor reads the details as the site's own parser does
      const article = readArticle(content);
      assert.deepEqual({ ...article.fields, body: '' }, {
        title: site.title, description: site.description ?? '', lang: site.lang, slug: site.slug,
        date: site.date instanceof Date ? site.date.toISOString().slice(0, 10) : site.date, translation: site.translation ?? '',
        series: site.series ?? [], categories: site.categories ?? [], tags: site.tags ?? [], body: '',
      }, name);
      assert.equal(article.body, content.slice(content.indexOf('\n---\n', 3) + 5).replace(/^\n+/, ''), name);
      assert.equal(updateArticle(content, article.fields), content, `${name}: an unchanged draft writes the same bytes`);
      const spaced = updateArticle(content, { ...article.fields, body: `\n\n${article.fields.body}` });
      assert.equal(spaced, `${content.slice(0, content.length - article.body.length)}\n\n${article.body}`, `${name}: blank lines before the text are kept`);

      const changes = {
        title: `${article.fields.title} (revised)`, description: 'A new "description".', date: '2026-12-14', translation: 'a-new-key',
        series: ['New series'], categories: [], tags: ['one', 'two'], body: `${article.fields.body}\nOne more line.\n`,
      };
      const updated = updateArticle(content, { ...article.fields, ...changes });
      /** @type {Record<string, any>} */
      const after = parseFrontmatter(updated).frontmatter;
      for (const key of /** @type {const} */ (['title', 'description', 'date', 'translation', 'series', 'tags'])) {
        assert.deepEqual(after[key], changes[key], `${name}: ${key} is the new value`);
      }
      assert.equal(after.categories, undefined, `${name}: a cleared list is removed`);
      for (const key of Object.keys(site).filter((key) => !(key in changes))) assert.deepEqual(after[key], site[key], `${name}: ${key} is kept`);
      const others = (/** @type {string} */ file) => file.slice(0, file.indexOf('\n---\n', 3)).split('\n')
        .filter((line) => !/^(title|description|date|translation|series|categories|tags):/.test(line)).join('\n');
      assert.equal(others(updated), others(content), `${name}: every other line is the same, byte for byte`);
      assert.equal(updated.slice(updated.indexOf('\n---\n', 3) + 5), `\n${changes.body}`, `${name}: the text follows one blank line, as before`);
      opened[article.fields.lang]++;
    }
    assert.ok(opened.en > 0 && opened.it > 0, JSON.stringify(opened));
  });

  test('opens a published article in a private draft from its file on main, once per version', async () => {
    const { github } = editor;
    assert.equal((await editor.client().fetch('/editor/api/published/edit', { method: 'POST', body: { source: legacy.it } })).status, 401);
    const client = editor.client();
    await client.signIn(owner.login);
    const writes = github.writes.length;
    for (const [lang, name] of Object.entries(legacy)) {
      const path = `content/posts/${name}`;
      // two clicks at once make one draft
      const [first, second] = await Promise.all([open(client, name), open(client, name)]);
      assert.deepEqual([first.status, second.status].sort(), [200, 201], name);
      assert.equal(first.data.draft.id, second.data.draft.id);
      const { draft } = first.data;
      const content = legacyFile(name);
      const commit = github.refs.get('main');
      assert.equal(draft.path, path);
      assert.deepEqual(draft.source, { path, commit, sha: blobSha(content), content });
      assert.deepEqual(draft.upstream, { sha: blobSha(content), commit });
      assert.deepEqual(draft.fields, readArticle(content).fields);
      assert.equal(draft.fields.lang, lang);
      assert.equal(draft.submission, null);
      assert.equal((await open(client, name)).data.draft.id, draft.id, 'opening it again returns the same draft');
      const listed = (await client.json('/editor/api/drafts')).data.drafts.find((/** @type {{ id: string }} */ item) => item.id === draft.id);
      assert.equal(listed.editing, true);
      assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'published');
      // the address stays: neither the slug nor the language can change
      for (const changes of [{ slug: 'another-slug' }, { lang: /** @type {'en' | 'it'} */ (lang === 'en' ? 'it' : 'en') }]) {
        const moved = await save(client, draft, changes);
        assert.equal(moved.status, 409);
        assert.deepEqual(moved.data.locked, { slug: draft.fields.slug, lang });
      }
    }
    assert.equal(github.writes.length, writes, 'opening and saving write nothing to GitHub');
  });

  test('the drafts list tells which drafts have unpublished changes, and asks GitHub only about open pull requests', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const name = 'Parsing raw data with existential types.en.md';
    list([name]);
    /** What the list says about a draft, while GitHub and the site cannot be reached. @param {string} id */
    const listed = async (id) => {
      const { fetch } = globalThis;
      /** @type {string[]} */
      const asked = [];
      globalThis.fetch = (url) => {
        asked.push(String(url));
        return Promise.reject(new TypeError('fetch failed'));
      };
      try {
        /** @type {{ drafts: any[] }} */
        const { drafts } = (await client.json('/editor/api/drafts')).data;
        const open = drafts.filter(({ submission: last }) => last?.state === 'open' && last.pr).map(({ submission: last }) => `${github.url}/repos/site-owner/site/pulls/${last.pr}`);
        assert.deepEqual(asked.sort(), open.sort());
        const { path, changed, submission } = drafts.find((/** @type {{ id: string }} */ item) => item.id === id);
        return { path, changed, pr: submission?.state === 'open' ? submission.pr : undefined };
      } finally {
        globalThis.fetch = fetch;
      }
    };
    const opened = (await open(client, name)).data.draft;
    const path = `content/posts/${name}`;
    assert.deepEqual(await listed(opened.id), { path, changed: false, pr: undefined }, 'opening it changes nothing');

    // every autosaved change counts, and going back to the published text clears it
    let draft = (await save(client, opened, { description: 'Private.' })).data.draft;
    assert.equal((await listed(draft.id)).changed, true);
    draft = (await save(client, draft, { date: '' })).data.draft;
    assert.equal((await listed(draft.id)).changed, true, 'a detail that cannot be published yet');
    draft = (await save(client, draft, opened.fields)).data.draft;
    assert.equal(draft.revision, 4);
    assert.equal((await listed(draft.id)).changed, false);

    // an open pull request: only what it does not have is a private change
    draft = (await save(client, draft, { description: 'Submitted.' })).data.draft;
    const number = (await publish(client, draft)).data.pull.number;
    assert.deepEqual(await listed(draft.id), { path, changed: false, pr: number });
    draft = (await save(client, draft, { description: 'Newer.' })).data.draft;
    assert.deepEqual(await listed(draft.id), { path, changed: true, pr: number });

    // after the merge, the merged version is the published one
    github.merge(number);
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'merged');
    assert.deepEqual(await listed(draft.id), { path, changed: true, pr: undefined });
    draft = (await save(client, draft, { description: 'Submitted.' })).data.draft;
    assert.equal((await listed(draft.id)).changed, false);
    draft = (await save(client, draft, opened.fields)).data.draft;
    assert.equal((await listed(draft.id)).changed, true, 'the text from before the merge is a change now');

    // a publication that stopped before its pull request, then a draft without a recorded version: the list does not guess
    const file = join(editor.folder, 'data', 'drafts', `${draft.id}.json`);
    const { upstream, ...record } = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...record, upstream, submission: { seq: 2, branch: `editor/${draft.id}-2`, state: 'open', blob: blobSha(opened.source.content) } }));
    assert.deepEqual(await listed(draft.id), { path, changed: true, pr: undefined });
    delete record.published.blob;
    for (const older of [{ ...record, upstream }, record]) {
      await writeFile(file, JSON.stringify(older));
      assert.equal((await listed(draft.id)).changed, null);
    }
    const fresh = await newDraft(client, article({ title: opened.fields.title, slug: opened.fields.slug }));
    assert.deepEqual(await listed(fresh.id), { path: null, changed: null, pr: undefined }, 'a new draft with the same title and slug is not an edit');
  });

  test('the drafts list records what happened to submitted pull requests, each on its own', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    /** @param {string} slug */
    const submit = async (slug) => {
      const draft = await newDraft(client, article({ title: slug, slug }));
      return { draft, pr: github.pulls.get((await publish(client, draft)).data.pull.number) };
    };
    const [merged, newer, elsewhere, closed, moved, missing, running] = [
      await submit('list-merged'), await submit('list-newer'), await submit('list-elsewhere'), await submit('list-closed'),
      await submit('list-moved'), await submit('list-missing'), await submit('list-running'),
    ];
    // newer drafts, which the list asks about before the others
    for (let count = 0; count < 10; count += 1) await submit(`list-newest-${count}`);
    github.merge(merged.pr.number);
    const edited = (await save(client, newer.draft, { body: 'Newer words.' })).data.draft;
    github.merge(newer.pr.number);
    // a merge into another branch publishes nothing, and neither does a pull request that someone closed or moved
    Object.assign(elsewhere.pr, { state: 'closed', merged: true, merged_at: new Date().toISOString(), merge_commit_sha: 'f'.repeat(40), base: { ref: 'other' } });
    closed.pr.state = 'closed';
    moved.pr.base = { ref: 'other' };
    github.pulls.delete(missing.pr.number);

    const writes = github.writes.length;
    /** @type {{ status: number, data: { drafts: any[] } }} */
    const { status, data } = await client.json('/editor/api/drafts');
    assert.equal(status, 200);
    const says = (/** @type {{ draft: { id: string } }} */ { draft }) => {
      const { submission, published, changed } = data.drafts.find(({ id }) => id === draft.id);
      return [submission.state, published, changed];
    };
    assert.deepEqual(says(merged), ['merged', true, false]);
    assert.deepEqual(says(newer), ['merged', true, true]);
    assert.deepEqual(says(elsewhere), ['closed', false, null]);
    assert.deepEqual(says(closed), ['closed', false, null]);
    for (const open of [moved, missing, running]) assert.deepEqual(says(open), ['open', false, false], 'the last recorded state');
    assert.equal(github.writes.length, writes, 'the list writes nothing to GitHub');
    const stored = (await client.json(`/editor/api/drafts/${newer.draft.id}`)).data.draft;
    assert.deepEqual([stored.revision, stored.updatedAt, stored.fields.body], [edited.revision, edited.updatedAt, 'Newer words.']);
    assert.equal(stored.upstream.sha, blobSha(String(github.file('main', stored.path))), 'the version that merged');
  });

  test('a merge of other text than the draft submitted hides nothing, and Publish cannot undo that text', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    /** @param {string} id */
    const listed = async (id) => {
      const { submission, published, changed } = (await client.json('/editor/api/drafts')).data.drafts.find((/** @type {{ id: string }} */ item) => item.id === id);
      return [submission.state, published, changed];
    };
    const fields = article({ title: 'Edited on GitHub', slug: 'edited-on-github', body: 'Original submitted text.' });
    const source = `${fields.slug}.en.md`;
    const path = `content/posts/${source}`;
    const draft = await newDraft(client, fields);
    const branch = `editor/${draft.id}-1`;
    const { number } = (await publish(client, draft)).data.pull;
    const mine = String(github.file(branch, path));
    const theirs = mine.replace('Original submitted text.', 'Replacement text edited on GitHub.');
    github.push(branch, { [path]: theirs });
    github.merge(number);
    assert.equal(github.file('main', path), theirs);

    // without the merged file from GitHub, nothing is recorded
    const { fetch } = globalThis;
    globalThis.fetch = (url, options) => (String(url).includes('/contents/') ? Promise.reject(new TypeError('fetch failed')) : fetch(url, options));
    try {
      assert.deepEqual(await listed(draft.id), ['open', false, false]);
    } finally {
      globalThis.fetch = fetch;
    }
    assert.deepEqual(await listed(draft.id), ['merged', true, true]);

    // an editor before this one recorded only what it submitted: the list does not trust that, and opening the draft looks
    const file = join(editor.folder, 'data', 'drafts', `${draft.id}.json`);
    const { published, ...record } = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual([published.blob, record.upstream.sha], [blobSha(theirs), blobSha(mine)]);
    await writeFile(file, JSON.stringify({ ...record, published: { ...published, blob: undefined } }));
    assert.deepEqual(await listed(draft.id), ['merged', true, null]);

    // the draft never had their text, so it cannot replace it, with or without newer words
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'stale');
    const stored = (await client.json(`/editor/api/drafts/${draft.id}`)).data.draft;
    assert.deepEqual([stored.published, stored.upstream], [published, record.upstream]);
    const writes = github.writes.length;
    for (const body of [fields.body, 'Newer words.']) {
      const refused = await publish(client, (await save(client, (await client.json(`/editor/api/drafts/${draft.id}`)).data.draft, { body })).data.draft);
      assert.equal(refused.status, 409);
      assert.match(refused.data.error, /changed on main/);
      assert.deepEqual(await listed(draft.id), ['merged', true, true]);
    }
    assert.equal(github.writes.length, writes, 'nothing was written');
    assert.equal(github.file('main', path), theirs);

    // Edit starts from their text in another draft, and this one keeps its own until it has the same text
    serve({ posts: [{ title: fields.title, date: fields.date, lang: 'en', path: `/posts/${fields.slug}/`, source }] });
    const fresh = await open(client, source);
    assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
    assert.equal(fresh.data.draft.fields.body, 'Replacement text edited on GitHub.\n');
    const kept = (await client.json(`/editor/api/drafts/${draft.id}`)).data.draft;
    assert.equal(kept.fields.body, 'Newer words.');
    await save(client, kept, { body: 'Replacement text edited on GitHub.' });
    assert.deepEqual(await listed(draft.id), ['merged', true, false]);

    // a merge commit without the file, or with another one than the pull request, proves nothing
    for (const slug of ['merge-without-file', 'merge-with-other-file']) {
      const unknown = await newDraft(client, article({ title: slug, slug }));
      const merged = github.pulls.get((await publish(client, unknown)).data.pull.number);
      github.merge(merged.number);
      merged.merge_commit_sha = slug === 'merge-without-file' ? 'f'.repeat(40) : github.push('main', { [`content/posts/${slug}.en.md`]: 'Other text.\n' });
      assert.deepEqual(await listed(unknown.id), ['merged', true, null], slug);
    }
  });

  test('the drafts list waits only a short time for GitHub or for a draft in use, and never undoes a save', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const draft = await newDraft(client, article({ title: 'Slow', slug: 'list-slow' }));
    const { number } = (await publish(client, draft)).data.pull;
    github.merge(number);
    const submission = async () => (await client.json('/editor/api/drafts')).data.drafts.find((/** @type {{ id: string }} */ item) => item.id === draft.id).submission.state;

    const { fetch } = globalThis;
    /** @type {(() => void)[]} */
    const held = [];
    // like a server that accepts the connection and never answers: only the caller's signal ends it
    globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
      if (options?.signal?.aborted) return reject(options.signal.reason);
      held.push(() => reject(new TypeError('fetch failed')));
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
    });
    try {
      let start = Date.now();
      assert.equal(await submission(), 'open');
      assert.ok(Date.now() - start < 5_000, 'the list has its own time limit');
      start = Date.now();
      const saved = await save(client, draft, { body: 'Saved at once.' });
      assert.equal(saved.status, 200);
      assert.ok(Date.now() - start < 1_000, 'nothing keeps the draft after that');

      // the status request holds the draft for as long as GitHub takes
      const status = client.json(`/editor/api/drafts/${draft.id}/status`);
      start = Date.now();
      assert.equal(await submission(), 'open');
      assert.ok(Date.now() - start < 5_000);
      held.forEach((end) => end());
      await status;

      // the next visit asks again, and a save while GitHub answers waits, so neither overwrites the other
      /** @type {PromiseWithResolvers<void>} */
      const asked = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const answer = Promise.withResolvers();
      globalThis.fetch = async (url, options) => {
        if (String(url).endsWith(`/pulls/${number}`)) asked.resolve();
        await answer.promise;
        return fetch(url, options);
      };
      const visit = submission();
      await asked.promise;
      const saving = save(client, saved.data.draft, { body: 'Saved during the check.' });
      await Promise.race([saving, new Promise((resolve) => setTimeout(resolve, 200))]);
      answer.resolve();
      assert.equal(await visit, 'merged');
      assert.equal((await saving).status, 200);
      const latest = (await client.json(`/editor/api/drafts/${draft.id}`)).data.draft;
      assert.deepEqual([latest.fields.body, latest.submission.state, Boolean(latest.published)], ['Saved during the check.', 'merged', true]);
    } finally {
      globalThis.fetch = fetch;
    }
  });

  test('publishes only the historical file, with every other line kept, and starts later edits from the merge', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const name = legacy.it;
    const path = `content/posts/${name}`;
    const original = legacyFile(name);
    const draft = (await open(client, name)).data.draft;

    const unchanged = await publish(client, draft);
    assert.equal(unchanged.status, 200, JSON.stringify(unchanged.data));
    assert.match(unchanged.data.warning, /nothing to publish/);
    assert.equal(github.refs.has(`editor/${draft.id}-1`), false, 'no branch for an unchanged article');

    const title = 'Che diamine è un mapped type omomorfo? (rivisto)';
    const body = draft.fields.body.replace('omomorfo', 'omomorfo (rivisto)');
    const edited = (await save(client, draft, { title, body })).data.draft;
    const response = await publish(client, edited);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const branch = `editor/${draft.id}-1`;
    const expected = original.replace(`title: "${draft.fields.title}"`, () => `title: "${title}"`).replace(draft.fields.body, () => body);
    assert.notEqual(expected, original);
    assert.equal(github.file(branch, path), expected);
    assert.equal(github.file('main', path), original, 'main is untouched');
    const tree = github.writes.filter(({ path: url }) => url.endsWith('/git/trees')).at(-1);
    assert.deepEqual(tree?.body.tree.map((/** @type {{ path: string }} */ entry) => entry.path), [path], 'the commit writes only this file');
    assert.equal(github.writes.filter(({ path: url }) => url.endsWith('/git/commits')).at(-1)?.body.message, `Update "${title}"`);
    const pr = github.pulls.get(response.data.pull.number);
    assert.ok(pr.body.startsWith(`Updates \`${path}\``));
    assert.ok(pr.auto_merge);
    assert.ok(github.writes.every(({ path: url }) => !/heads\/main$/.test(url)));
    assert.equal((await publish(client, edited)).data.pull.number, pr.number, 'a retry keeps the pull request');

    github.merge(pr.number);
    assert.equal(github.file('main', path), expected);
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'merged');
    const stored = (await client.json(`/editor/api/drafts/${draft.id}`)).data.draft;
    assert.deepEqual(stored.upstream, { sha: blobSha(expected), commit: github.refs.get('main') });
    assert.equal((await open(client, name)).data.draft.id, draft.id, 'the published list opens the same draft');
    const again = (await save(client, stored, { tags: [...stored.fields.tags, 'rivisto'] })).data.draft;
    const next = await publish(client, again);
    assert.equal(next.status, 200, JSON.stringify(next.data));
    assert.equal(github.pulls.get(next.data.pull.number).head.ref, `editor/${draft.id}-2`);
    assert.equal(github.file(`editor/${draft.id}-2`, path), expected.replace('tags: ["mapped type", "homomorphic"]', 'tags: ["mapped type","homomorphic","rivisto"]'));
  });

  test('never publishes over a change made on main, and keeps the text', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const name = 'A tempo di compilazione.it.md';
    const path = `content/posts/${name}`;
    list([name]);

    // someone changes the file on GitHub after the draft read it
    const draft = (await open(client, name)).data.draft;
    const mine = (await save(client, draft, { body: 'My new text.\n' })).data.draft;
    const theirs = legacyFile(name).replace('viene compilato', 'viene compilato davvero');
    assert.notEqual(theirs, legacyFile(name));
    github.push('main', { [path]: theirs });
    const writes = github.writes.length;
    const refused = await publish(client, mine);
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /changed on main after this draft read it/);
    assert.equal(github.writes.length, writes, 'nothing was written');
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'stale');
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}`)).data.draft.fields.body, 'My new text.\n', 'the text stays');

    // Edit starts again from the current version, next to the stale draft
    const fresh = await open(client, name);
    assert.equal(fresh.status, 201);
    assert.notEqual(fresh.data.draft.id, draft.id);
    assert.equal(fresh.data.draft.source.content, theirs);

    // someone changes the file on GitHub while the pull request is open
    const edited = (await save(client, fresh.data.draft, { body: `${fresh.data.draft.fields.body}\nUna riga in più.\n` })).data.draft;
    const opened = await publish(client, edited);
    assert.equal(opened.status, 200, JSON.stringify(opened.data));
    const pr = github.pulls.get(opened.data.pull.number);
    assert.ok(pr.auto_merge);
    github.push('main', { [path]: `${theirs}\nAltro.\n` });
    const status = (await client.json(`/editor/api/drafts/${edited.id}/status`)).data;
    assert.equal(status.state, 'stale');
    assert.equal(status.open, true);
    const blocked = await publish(client, edited);
    assert.equal(blocked.status, 409);
    assert.equal(pr.auto_merge, null, 'auto-merge is turned off');
    assert.equal(pr.merged, false);
    const removed = await client.json(`/editor/api/drafts/${edited.id}`, { method: 'DELETE', body: { revision: edited.revision } });
    assert.equal(removed.status, 409, 'the open pull request keeps the draft');
    assert.equal((await open(client, name)).data.draft.id, edited.id, 'the draft with the open pull request is the one to finish');
  });

  test('a change on main during a publish is caught before the merge', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const name = 'Cosa sono i generici.it.md';
    const path = `content/posts/${name}`;
    list([name]);
    const draft = (await open(client, name)).data.draft;
    const edited = (await save(client, draft, { description: 'Una descrizione nuova.' })).data.draft;
    const theirs = `${legacyFile(name)}\nAggiunto su GitHub.\n`;
    // right after the editor checked the file on main, before it writes the branch
    github.afterRequest = (method, route) => {
      if (method !== 'GET' || route !== `contents/${path}`) return;
      github.afterRequest = undefined;
      github.push('main', { [path]: theirs });
    };
    const response = await publish(client, edited);
    assert.equal(response.status, 409, JSON.stringify(response.data));
    assert.match(response.data.error, /changed on main after this draft read it/);
    const prs = [...github.pulls.values()].filter((pr) => pr.head.ref.startsWith(`editor/${draft.id}-`));
    assert.equal(prs.length, 1);
    assert.equal(prs[0].auto_merge, null, 'auto-merge is never armed');
    assert.equal(github.file('main', path), theirs, 'the change on main stays');
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'stale');
  });

  test('a change on main after a merge blocks the next publication too', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const name = legacy.en;
    const path = `content/posts/${name}`;
    const draft = (await open(client, name)).data.draft;
    const first = await publish(client, (await save(client, draft, { description: 'A sharper description.' })).data.draft);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    github.merge(first.data.pull.number);
    const merged = /** @type {string} */ (github.file('main', path));
    assert.match(merged, /^description: "A sharper description\."$/m);
    for (const line of ['author: "Andrea Simone Costa"', 'featuredImage: "/images/mapped_type_omomorfi/the-what.jpg"',
      'images: ["/images/mapped_type_omomorfi/the-what.jpg"]', 'published: true', 'translation: "homomorphic-mapped-type"']) {
      assert.ok(merged.includes(`\n${line}\n`), line);
    }

    github.push('main', { [path]: merged.replace('A sharper description.', 'Changed on GitHub.') });
    const stored = (await client.json(`/editor/api/drafts/${draft.id}`)).data.draft;
    const later = (await save(client, stored, { body: `${stored.fields.body}\nLater.\n` })).data.draft;
    const refused = await publish(client, later);
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /changed on main/);
    assert.equal(github.refs.has(`editor/${draft.id}-2`), false);
    assert.match(/** @type {string} */ (github.file('main', path)), /Changed on GitHub\./);
  });

  test('Edit deletes the drafts that only copy an older version, and keeps every draft with text of its own', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const name = 'Optional chaining nel type system.it.md';
    const path = `content/posts/${name}`;
    list([name]);
    const mine = (await save(client, (await open(client, name)).data.draft, { body: 'My unpublished text.\n' })).data.draft;

    // a change made outside the editor: Edit starts from it, next to the draft with text of its own
    const second = `${legacyFile(name)}\nUna riga.\n`;
    github.push('main', { [path]: second });
    const copy = (await open(client, name)).data.draft;
    assert.notEqual(copy.id, mine.id);

    // another one: the draft that only copies the second version goes
    github.push('main', { [path]: `${second}\nAltro.\n` });
    const latest = await open(client, name);
    assert.equal(latest.status, 201);
    assert.equal((await client.json(`/editor/api/drafts/${copy.id}`)).status, 404);
    assert.equal((await client.json(`/editor/api/drafts/${mine.id}`)).data.draft.fields.body, 'My unpublished text.\n', 'the text stays');
    assert.equal((await open(client, name)).data.draft.id, latest.data.draft.id, 'the current copy stays');
  });

  test('the published list deletes the copies of an article that left main, after a merge too', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const [name, other] = ['What the heck are reverse mapped types?.en.md', 'Quando (non) usare i generici.it.md'];
    list([name, other]);
    const path = `content/posts/${name}`;
    const draft = (await open(client, name)).data.draft;
    const sent = await publish(client, (await save(client, draft, { description: 'Published by the editor.' })).data.draft);
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    github.merge(sent.data.pull.number);
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}/status`)).data.state, 'merged');
    // a draft whose pull request is still open
    const pending = (await save(client, (await open(client, other)).data.draft, { description: 'Submitted.' })).data.draft;
    assert.equal((await publish(client, pending)).status, 200);

    // a merge that the site does not list yet: the file is on main, so the draft stays
    serve(publishedIndex);
    assert.equal((await client.json('/editor/api/published')).status, 200);
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}`)).status, 200);

    // renamed outside the editor, while GitHub does not answer about files: the copy stays
    github.push('main', { [path]: null, [`content/posts/${other}`]: null });
    const { fetch } = globalThis;
    globalThis.fetch = (url, init) => String(url).includes('/contents/') ? Promise.reject(new TypeError('fetch failed')) : fetch(url, init);
    try {
      assert.equal((await client.json('/editor/api/published')).status, 200);
    } finally {
      globalThis.fetch = fetch;
    }
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}`)).status, 200);

    // once GitHub answers, the copy goes and the draft with the open pull request stays
    assert.equal((await client.json('/editor/api/published')).status, 200);
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}`)).status, 404);
    assert.equal((await client.json(`/editor/api/drafts/${pending.id}`)).status, 200);
  });

  test('opens only Markdown files that the site lists, from content/posts, as main has them', async () => {
    const { github, site } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const drafts = (await client.json('/editor/api/drafts')).data.drafts.length;
    const writes = github.writes.length;
    const requests = site.requests.length;
    for (const source of ['../.github/workflows/verify-site.md', 'content/posts/x.md', '.hidden.md', 'a\\b.md', 'line\nbreak.md', 'notes.txt', 'README', '', 42, null, ['x.md']]) {
      assert.equal((await open(client, source)).status, 400, JSON.stringify(source));
    }
    assert.equal((await client.json('/editor/api/published/edit', { method: 'POST', body: null })).status, 400);
    assert.equal((await open(client, 'Un articolo MDX.it.mdx')).status, 422, 'MDX is not edited here');
    assert.equal(site.requests.length, requests, 'the site is not asked about a name it cannot list');
    assert.equal((await open(client, 'Not listed.md')).status, 404);

    const odd = {
      'Single quotes.md': "---\ntitle: 'Single quotes'\nlang: en\nslug: single-quotes\ndate: \"2024-01-01\"\n---\n\nText.\n",
      'Nested.md': '---\ntitle: "Nested"\nlang: en\nslug: nested\ndate: "2024-01-01"\nseo:\n  image: x\n---\n\nText.\n',
      'Draft on main.md': '---\ntitle: "Draft on main"\nlang: en\nslug: draft-on-main\ndate: "2024-01-01"\ndraft: true\n---\n\nText.\n',
    };
    github.push('main', Object.fromEntries(Object.entries(odd).map(([name, text]) => [`content/posts/${name}`, text])));
    const entry = (/** @type {string} */ name, /** @type {string} */ slug) => ({ title: name, date: '2024-01-01', lang: 'en', path: `/posts/${slug}/`, source: name });
    serve({
      posts: [entry('Single quotes.md', 'single-quotes'), entry('Nested.md', 'nested'), entry('Draft on main.md', 'draft-on-main'),
        entry('Missing on main.md', 'missing'), entry(legacy.en, 'another-address')],
    });
    assert.equal((await open(client, 'Single quotes.md')).status, 422);
    const nested = await open(client, 'Nested.md');
    assert.equal(nested.status, 422);
    assert.match(nested.data.error, /cannot change this article safely/);
    assert.equal((await open(client, 'Draft on main.md')).status, 409);
    assert.equal((await open(client, 'Missing on main.md')).status, 409);
    assert.equal((await open(client, legacy.en)).status, 409, 'main and the site disagree about the address');
    serve({ posts: [...publishedIndex.posts, { ...publishedIndex.posts[0], source: '../outside.md' }] });
    assert.equal((await open(client, legacy.it)).status, 502, 'an index with a bad file name is refused as a whole');

    assert.equal((await client.json('/editor/api/drafts')).data.drafts.length, drafts, 'no draft was made');
    assert.equal(github.writes.length, writes, 'nothing was written to GitHub');
  });

  test('opens a published article from its address on the site, as the page\'s Edit link gives it', async () => {
    const { github } = editor;
    /** @param {import('./harness.js').Client} client @param {unknown} path */
    const openPage = (client, path) => client.json('/editor/api/published/edit', { method: 'POST', body: { path } });
    const [it, mdx, en] = publishedIndex.posts;
    assert.equal((await openPage(editor.client(), en.path)).status, 401);
    const client = editor.client();
    await client.signIn(owner.login);
    const writes = github.writes.length;

    // the same draft as the published list opens, from the same file
    for (const [entry, name] of /** @type {const} */ ([[en, legacy.en], [it, legacy.it]])) {
      const byPage = await openPage(client, entry.path);
      assert.ok([200, 201].includes(byPage.status), entry.path);
      assert.equal(byPage.data.draft.path, `content/posts/${name}`);
      const bySource = await open(client, name);
      assert.equal(bySource.status, 200);
      assert.deepEqual(bySource.data.draft, byPage.data.draft);
    }

    const drafts = (await client.json('/editor/api/drafts')).data.drafts.length;
    for (const path of ['/posts/../.github/', 'posts/x/', '/posts/x', '/posts/x/?y=1', '/posts/x/#y', '/editor/', '/posts/a/b/', `${editor.site.url}${en.path}`, '/posts/ x/', '', 42, null, [en.path]]) {
      assert.equal((await openPage(client, path)).status, 400, JSON.stringify(path));
    }
    assert.equal((await client.json('/editor/api/published/edit', { method: 'POST', body: { source: legacy.en, path: en.path } })).status, 400, 'one article at a time');
    assert.equal((await openPage(client, mdx.path)).status, 422, 'MDX is not edited here');
    assert.equal((await openPage(client, '/posts/not-listed/')).status, 404);
    assert.equal((await openPage(client, en.path.replace('/posts/', '/it/posts/'))).status, 404, 'the address names the language');
    serve({ posts: [{ ...en, source: undefined }] });
    assert.equal((await openPage(client, en.path)).status, 422, 'an older site build gives no file name');
    assert.equal((await client.json('/editor/api/drafts')).data.drafts.length, drafts, 'no draft was made');
    assert.equal(github.writes.length, writes, 'nothing was written to GitHub');
  });

  test('Edit first records what happened to the pull requests on GitHub, and keeps every text', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const name = 'How to express correlations.en.md';
    const path = `content/posts/${name}`;
    list([name]);

    // a draft with an open pull request, which then goes stale
    const first = (await open(client, name)).data.draft;
    const mine = (await save(client, first, { body: `${first.fields.body}\nMine.\n` })).data.draft;
    const number = (await publish(client, mine)).data.pull.number;
    github.push('main', { [path]: `${legacyFile(name)}\nTheirs.\n` });
    assert.equal((await open(client, name)).data.draft.id, first.id, 'the open pull request keeps its draft in use');

    // someone closes the pull request on GitHub: the next Edit sees it and starts from the current version
    github.pulls.get(number).state = 'closed';
    const fresh = await open(client, name);
    assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
    assert.equal(fresh.data.draft.source.content, `${legacyFile(name)}\nTheirs.\n`);
    const stale = (await client.json(`/editor/api/drafts/${first.id}`)).data.draft;
    assert.equal(stale.submission.state, 'closed');
    assert.equal(stale.fields.body, mine.fields.body, 'the stale draft keeps its text');

    // a closed pull request on a draft that is still current keeps that draft in use, with its text
    const next = (await save(client, fresh.data.draft, { description: 'Mine too.' })).data.draft;
    const again = await publish(client, next);
    assert.equal(again.status, 200, JSON.stringify(again.data));
    github.pulls.get(again.data.pull.number).state = 'closed';
    const reused = await open(client, name);
    assert.equal(reused.status, 200);
    assert.equal(reused.data.draft.id, next.id);
    assert.equal(reused.data.draft.submission.state, 'closed');
    assert.equal(reused.data.draft.fields.description, 'Mine too.');

    // a first publication that merged is the article on the site, also when the editor has not seen the merge yet
    const fields = article({ title: 'Merged on GitHub', slug: 'merged-on-github' });
    const added = (await save(client, (await client.json('/editor/api/drafts', { method: 'POST' })).data.draft, fields)).data.draft;
    github.merge((await publish(client, added)).data.pull.number);
    const source = `${fields.slug}.en.md`;
    serve({ posts: [{ title: fields.title, date: fields.date, lang: 'en', path: `/posts/${fields.slug}/`, source }] });
    const merged = await open(client, source);
    assert.equal(merged.status, 200, JSON.stringify(merged.data));
    assert.equal(merged.data.draft.id, added.id);
    assert.equal(merged.data.draft.submission.state, 'merged');
  });

  test('never writes over a change that someone pushed to the pull request branch', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const name = 'Come invertire una type map.it.md';
    const path = `content/posts/${name}`;
    list([name]);
    const draft = (await open(client, name)).data.draft;
    const first = (await save(client, draft, { description: 'Prima.' })).data.draft;
    const opened = await publish(client, first);
    assert.equal(opened.status, 200, JSON.stringify(opened.data));
    const branch = `editor/${draft.id}-1`;
    const pr = github.pulls.get(opened.data.pull.number);

    // a retry after a lost answer finds its own commit and writes nothing
    const second = (await save(client, first, { description: 'Seconda.' })).data.draft;
    assert.equal((await publish(client, second)).status, 200);
    const file = join(editor.folder, 'data', 'drafts', `${draft.id}.json`);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...stored, submission: { ...stored.submission, blob: blobSha(/** @type {string} */ (github.file(`editor/${draft.id}-1`, path)).replace('Seconda.', 'Prima.')) } }));
    const commits = github.writes.filter(({ path: url }) => url.endsWith('/git/commits')).length;
    const retry = await publish(client, second);
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(github.writes.filter(({ path: url }) => url.endsWith('/git/commits')).length, commits, 'no new commit');
    assert.ok(pr.auto_merge);

    // someone changes the article on the branch: the next publish keeps that change and stops
    const theirs = /** @type {string} */ (github.file(branch, path)).replace('Seconda.', 'Loro.');
    github.push(branch, { [path]: theirs });
    const third = (await save(client, second, { description: 'Terza.' })).data.draft;
    const writes = github.writes.length;
    const refused = await publish(client, third);
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /cannot confirm as its own/);
    assert.equal(github.file(branch, path), theirs, 'their change stays');
    assert.equal(pr.auto_merge, null, 'auto-merge is turned off');
    assert.deepEqual(github.writes.slice(writes).map(({ path: url }) => url), ['/graphql'], 'only auto-merge was turned off');
    assert.equal((await client.json(`/editor/api/drafts/${draft.id}`)).data.draft.fields.description, 'Terza.', 'the text stays');
  });

  test('a draft from an older editor finds its published version in its merge, never on main as it is now', async () => {
    const { github } = editor;
    const client = editor.client();
    await client.signIn(owner.login);
    const file = (/** @type {string} */ id) => join(editor.folder, 'data', 'drafts', `${id}.json`);
    /** Rewrites a draft as an older editor stored it: no blob in its submission or its merge, no source and no upstream. @param {string} id */
    const older = async (id) => {
      const { upstream, source, ...stored } = JSON.parse(await readFile(file(id), 'utf8'));
      const { blob, ...submission } = stored.submission;
      assert.equal(source, undefined);
      delete stored.published?.blob;
      await writeFile(file(id), JSON.stringify({ ...stored, submission }));
      return { upstream, blob };
    };

    // a pull request that merges after the update: its version comes from the merge commit and the pull request head
    const intact = await newDraft(client, article({ slug: 'older-draft', title: 'Older draft' }));
    const opened = await publish(client, intact);
    github.merge(opened.data.pull.number);
    await older(intact.id);
    assert.equal((await client.json(`/editor/api/drafts/${intact.id}/status`)).data.state, 'merged');
    const merged = (await client.json(`/editor/api/drafts/${intact.id}`)).data.draft;
    assert.deepEqual(merged.upstream, { sha: blobSha(articleFile(article({ slug: 'older-draft', title: 'Older draft' })).content), commit: github.refs.get('main') });
    const second = await publish(client, (await save(client, merged, { body: 'Second version.' })).data.draft);
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(github.pulls.get(second.data.pull.number).head.ref, `editor/${intact.id}-2`);

    // a merge that an older editor already recorded, then a change on main: the change is kept
    const changed = await newDraft(client, article({ slug: 'older-changed', title: 'Older changed' }));
    const path = 'content/posts/older-changed.en.md';
    github.merge((await publish(client, changed)).data.pull.number);
    assert.equal((await client.json(`/editor/api/drafts/${changed.id}/status`)).data.state, 'merged');
    assert.ok((await older(changed.id)).upstream, 'the current editor recorded it');
    const theirs = `${github.file('main', path)}\nChanged on GitHub.\n`;
    github.push('main', { [path]: theirs });
    const stored = (await client.json(`/editor/api/drafts/${changed.id}`)).data.draft;
    const refused = await publish(client, (await save(client, stored, { body: 'Mine.' })).data.draft);
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /changed on main/);
    assert.equal(github.refs.has(`editor/${changed.id}-2`), false);
    assert.equal(github.file('main', path), theirs);
    assert.equal((await client.json(`/editor/api/drafts/${changed.id}/status`)).data.state, 'stale');

    // without the merge of its published version, the editor cannot tell what changed since: it refuses and keeps the text
    const lost = await newDraft(client, article({ slug: 'older-lost', title: 'Older lost' }));
    github.merge((await publish(client, lost)).data.pull.number);
    assert.equal((await client.json(`/editor/api/drafts/${lost.id}/status`)).data.state, 'merged');
    await older(lost.id);
    const record = JSON.parse(await readFile(file(lost.id), 'utf8'));
    await writeFile(file(lost.id), JSON.stringify({ ...record, submission: { seq: 2, branch: `editor/${lost.id}-2`, state: 'closed', revision: record.revision } }));
    const unverified = (await client.json(`/editor/api/drafts/${lost.id}/status`)).data;
    assert.equal(unverified.state, 'unverified');
    const writes = github.writes.length;
    const blocked = await publish(client, (await save(client, record, { body: 'Kept.' })).data.draft);
    assert.equal(blocked.status, 409);
    assert.match(blocked.data.error, /cannot confirm which version/);
    assert.equal(github.writes.length, writes, 'nothing was written');
    assert.equal((await client.json(`/editor/api/drafts/${lost.id}`)).data.draft.fields.body, 'Kept.');

    // an open pull request from an older editor: its branch content cannot be confirmed, so only an unchanged retry goes on
    const pending = await newDraft(client, article({ slug: 'older-open', title: 'Older open' }));
    const number = (await publish(client, pending)).data.pull.number;
    await older(pending.id);
    assert.equal((await publish(client, pending)).status, 200, 'the same version is already on the branch');
    await older(pending.id);
    const edited = (await save(client, pending, { body: 'Edited after the update.' })).data.draft;
    const guarded = await publish(client, edited);
    assert.equal(guarded.status, 409);
    assert.match(guarded.data.error, /cannot confirm as its own/);
    assert.equal(github.pulls.get(number).auto_merge, null, 'auto-merge is turned off');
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

test('the preview loads root-relative images from the site and changes nothing else', () => {
  const site = 'https://site.example';
  const page = (/** @type {(path: string) => string} */ image) => [
    `<img src="${image('/images/a.jpg')}" alt="a > b" loading="lazy">`,
    `<img alt="see src='/images/x.png'" src='${image('/images/b.svg')}'>`,
    `<picture><source srcset="${image('/images/c.webp')} 1x, ${image('/images/c@2x.webp')} 2x" type="image/webp">`,
    `<img src=${image('/images/c.png')} srcset="${image('/images/c,1.png')} 480w,${image('/images/d.png')} 800w, ${image('/images/e.png')}, ${image('/images/f.png')}"></picture>`,
    '<img src="/editor/preview/_astro/avatar.webp"><img src="//cdn.example/x.png"><img src="https://other.example/y.png">',
    '<img src="data:image/png;base64,AA==" data-src="/images/g.png"><img src="images/relative.png">',
    '<a href="/posts/x/">link</a><link rel="alternate" href="/it/posts/x/"><code>&lt;img src="/images/h.png"&gt;</code>',
  ].join('\n');
  assert.equal(siteImages(page((path) => path), site), page((path) => `${site}${path}`));
});
