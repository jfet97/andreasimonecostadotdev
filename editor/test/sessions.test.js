import assert from 'node:assert/strict';
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { article, legacy, other, owner, startEditor } from './harness.js';

const cookieName = '__Host-editor-session';

/** @type {Awaited<ReturnType<typeof startEditor>>} */
let editor;
/** where the sessions are on disk */
let file = '';
/** every session ID that a test got, and everything that the editor logged */
/** @type {string[]} */
let issued = [];
let log = '';
/** the session that each browser got: the editor deletes its cookie when the session ended */
/** @type {WeakMap<import('./harness.js').Client, string>} */
const sessions = new WeakMap();
const { fetch } = globalThis;
const hour = 60 * 60_000;
const day = 24 * hour;
const asRoot = process.getuid?.() === 0 && 'root ignores file modes';

beforeEach(async () => {
  issued = [];
  log = '';
  for (const method of /** @type {const} */ (['info', 'warn', 'error'])) {
    mock.method(console, method, (/** @type {unknown[]} */ ...values) => { log += `${values.map((value) => (value instanceof Error ? value.stack : value)).join(' ')}\n`; });
  }
  editor = await startEditor();
  file = join(editor.folder, 'data', 'sessions');
});
afterEach(async () => {
  globalThis.fetch = fetch;
  mock.reset();
  await editor.close();
  for (const secret of [...issued, ...editor.github.granted, 'test-client-secret']) assert.ok(!log.includes(secret), 'the log has no session, token or secret');
});

async function signIn() {
  const client = editor.client();
  assert.equal((await client.signIn(owner.login)).status, 200);
  const id = /** @type {string} */ (client.jar.get(cookieName));
  issued.push(id);
  sessions.set(client, id);
  return client;
}

/** Another browser with a copy of the session cookie that this one got, also after this one lost it. @param {import('./harness.js').Client} client */
function copied(client) {
  const copy = editor.client();
  const id = /** @type {string} */ (sessions.get(client));
  copy.jar.set(cookieName, id);
  sessions.set(copy, id);
  return copy;
}

/** Whether the session still works for someone who kept its cookie. @param {import('./harness.js').Client} client */
const works = async (client) => (await copied(client).fetch('/editor/api/session')).status === 200;
const refusal = () => new Response('{"message":"Bad credentials"}', { status: 401 });
/** Answers some requests to GitHub itself. @param {(url: string, options?: RequestInit) => Promise<Response> | Response | undefined} answer */
function intercept(answer) {
  globalThis.fetch = async (url, options) => answer(String(url), options) ?? fetch(url, options);
}
/** @param {import('./harness.js').Client} client */
const signOut = (client) => client.fetch('/editor/auth/logout', { method: 'POST' });
const exists = (/** @type {string} */ path) => stat(path).then(() => true, () => false);

test('a restart keeps the owner signed in with the same cookie, from a private file that nobody can read', async () => {
  const client = await signIn();
  const cookie = client.jar.get(cookieName);
  // a sign-in that has not finished lives only in memory
  const unfinished = editor.client();
  const start = await unfinished.fetch('/editor/auth/login', { site: 'none' });
  const authorize = new URL(/** @type {string} */ (start.headers.get('location')));
  authorize.searchParams.set('as', owner.login);
  const callback = new URL(/** @type {string} */ ((await fetch(authorize, { redirect: 'manual' })).headers.get('location')));

  await editor.restart();
  await editor.restart();
  assert.equal(client.jar.get(cookieName), cookie);
  assert.deepEqual((await client.json('/editor/api/session')).data, { login: owner.login, id: owner.id });
  assert.equal((await unfinished.fetch(callback.pathname + callback.search, { site: null })).status, 400);

  // the GitHub token still works too
  const { draft } = (await client.json('/editor/api/drafts', { method: 'POST' })).data;
  const saved = await client.json(`/editor/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: draft.revision, fields: article() } });
  const published = await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: saved.data.draft.revision } });
  assert.equal(published.status, 200, JSON.stringify(published.data));

  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(editor.folder, 'data'))).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(join(editor.folder, 'data'))).sort(), ['drafts', 'sessions']);
  const bytes = await readFile(file);
  await signOut(client);
  const [token] = editor.github.revoked;
  assert.ok(token);
  for (const text of [/** @type {string} */ (cookie), token, owner.login, 'expiresAt']) assert.equal(bytes.includes(text), false);
});

test('a sign-out lasts through a restart, and the other browser stays signed in', async () => {
  const [first, second, third] = [await signIn(), await signIn(), await signIn()];
  const copies = [first, second, third].map(copied);

  assert.equal((await signOut(first)).status, 200);
  const form = await second.fetch('/editor/auth/signout', { method: 'POST', body: new URLSearchParams({ return: '/' }) });
  assert.equal(form.status, 303);
  assert.equal(editor.github.revoked.length, 2);
  await editor.restart();
  assert.deepEqual(await Promise.all(copies.map(works)), [false, false, true]);

  // nothing is left on disk after the last one
  assert.equal((await signOut(third)).status, 200);
  assert.equal(await exists(file), false);
  await editor.restart();
  assert.equal(await works(copies[2]), false);
});

test('only the owner gets a session on disk, and a token that GitHub rejects ends it for good', async () => {
  assert.equal((await editor.client().signIn(other.login)).status, 403);
  assert.equal(await exists(file), false);

  const client = await signIn();
  // a sign-in that has started in another tab goes on
  client.jar.set('__Host-editor-login', 'pending');
  intercept((url) => (url.includes('/repos/') ? refusal() : undefined));
  assert.equal((await client.fetch('/editor/api/published/edit', { method: 'POST', body: { source: legacy.en } })).status, 401);
  assert.deepEqual([...client.jar.keys()], ['__Host-editor-login'], 'the browser forgets only the session');
  globalThis.fetch = fetch;
  assert.equal(await works(client), false);
  assert.equal(await exists(file), false);
  await editor.restart();
  assert.equal(await works(client), false);
});

test('a token that GitHub rejects opens no draft after a restart, also when the disk accepts no change', { skip: asRoot }, async () => {
  const client = await signIn();
  const { draft } = (await client.json('/editor/api/drafts', { method: 'POST' })).data;
  const folder = join(editor.folder, 'data');
  await chmod(folder, 0o500);
  try {
    editor.github.tokens.clear();
    const rejected = await client.json('/editor/api/published/edit', { method: 'POST', body: { source: legacy.en } });
    assert.equal(rejected.status, 500);
    assert.equal(rejected.data.sessionEnded, true);
    assert.match(rejected.data.error, /GitHub access ended.*could not delete the saved session/);
    assert.equal(client.jar.has(cookieName), false);
    assert.equal(await works(client), false);

    await editor.restart();
    assert.equal(await exists(file), true, 'the old file is still there');
    for (const path of [`/editor/api/drafts/${draft.id}`, `/editor/preview/drafts/${draft.id}`, '/editor/api/drafts', '/editor/api/session']) {
      const copy = copied(client);
      assert.equal((await copy.fetch(path)).status, 401, path);
      assert.equal(copy.jar.has(cookieName), false, path);
    }
  } finally {
    await chmod(folder, 0o700);
  }
});

test('after a restart, GitHub must confirm a session once before it opens anything', async () => {
  const client = await signIn();
  const { draft } = (await client.json('/editor/api/drafts', { method: 'POST' })).data;
  await editor.restart();
  let asked = 0;
  /** @type {() => Promise<Response> | Response | undefined} */
  let answer = () => undefined;
  intercept((url) => {
    if (!url.endsWith('/user')) return undefined;
    asked += 1;
    return answer();
  });
  const hint = async () => (await (await copied(client).fetch('/editor/api/session-hint', { site: 'same-site', headers: { Origin: editor.site.url } })).json()).signedIn;

  // no clear answer: nothing opens, and the session stays for the next try
  for (const unclear of [() => Promise.reject(new TypeError('fetch failed')), () => new Response('{}', { status: 500 }), () => new Response('{}', { status: 403 })]) {
    answer = unclear;
    for (const path of ['/editor/', '/editor/api/session', `/editor/api/drafts/${draft.id}`]) {
      const response = await client.fetch(path);
      assert.equal(response.status, 503, path);
      assert.match(await response.text(), /GitHub has not confirmed your session/);
    }
    assert.equal(await hint(), false);
    assert.equal(client.jar.has(cookieName), true);
  }

  // requests at the same time share one question, and later ones ask nothing
  answer = () => undefined;
  asked = 0;
  assert.deepEqual(await Promise.all([works(client), works(client), hint()]), [true, true, true]);
  assert.equal((await client.fetch(`/editor/api/drafts/${draft.id}`)).status, 200);
  assert.equal(asked, 1);

  // signing out works without GitHub's answer, and wins over one that comes later
  for (const late of [false, true]) {
    const next = await signIn();
    await editor.restart();
    /** @type {PromiseWithResolvers<void>} */
    const started = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const release = Promise.withResolvers();
    answer = () => {
      started.resolve();
      return late ? release.promise.then(() => Response.json({ id: owner.id, login: owner.login })) : Promise.reject(new TypeError('fetch failed'));
    };
    const during = works(next);
    await started.promise;
    const out = signOut(next);
    release.resolve();
    assert.equal((await out).status, 200);
    await during;
    answer = () => undefined;
    assert.equal(await works(next), false);
    await editor.restart();
    assert.equal(await works(next), false);
  }

  // the token of another account, which a sign-in would refuse
  await editor.restart();
  answer = () => Response.json({ id: other.id, login: other.login });
  assert.equal(await works(client), false);
  assert.equal(await exists(file), false);
});

/** The two ways to sign out: from the editor, and from the public site's confirmation page. @type {[string, (client: import('./harness.js').Client) => ReturnType<import('./harness.js').Client['fetch']>, number][]} */
const signOuts = [
  ['logout', signOut, 200],
  ['signout', (client) => client.fetch('/editor/auth/signout', { method: 'POST', body: new URLSearchParams({ return: '/' }) }), 303],
];
/** Fails instead of waiting for an answer that does not come. @template T @param {Promise<T>} answer @returns {Promise<T>} */
const soon = (answer) => Promise.race([answer, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('no answer')), 2_000).unref())]);

test('signing out after a restart does not wait for GitHub, and no later request uses the session', async () => {
  for (const [name, out, status] of signOuts) {
    // with and without an earlier request that already waits for GitHub's answer
    for (const earlier of [false, true]) {
      const client = await signIn();
      const copy = copied(client);
      const create = () => copied(client).fetch('/editor/api/drafts', { method: 'POST' });
      await editor.restart();
      /** @type {PromiseWithResolvers<void>} */
      const release = Promise.withResolvers();
      /** @type {Record<string, PromiseWithResolvers<void>>} */
      const reached = { user: Promise.withResolvers(), revocation: Promise.withResolvers() };
      intercept((url, options) => {
        const kind = url.endsWith('/user') ? 'user' : url.includes('/applications/') ? 'revocation' : '';
        if (!kind) return undefined;
        reached[kind].resolve();
        return release.promise.then(() => fetch(url, options));
      });
      try {
        const first = earlier ? create() : undefined;
        if (first) await soon(reached.user.promise);
        const answer = out(client);
        await soon(reached.revocation.promise);
        const later = await soon(create());
        assert.equal(later.status, 401, name);
        // the disk does not wait for GitHub either
        await soon((async () => { while (await exists(file)) await new Promise((resolve) => setTimeout(resolve, 5)); })());
        release.resolve();
        const done = await answer;
        assert.equal(done.status, status, name);
        assert.equal(client.jar.has(cookieName), false);
        if (first) assert.equal((await first).status, 401, 'the request from before gets nothing');
      } finally {
        release.resolve();
      }
      globalThis.fetch = fetch;
      await editor.restart();
      assert.equal(await works(copy), false);
      assert.deepEqual(await readdir(join(editor.folder, 'data', 'drafts')), [], 'no draft was made');
    }
  }
});

test('signing out after a restart reports a disk that accepts no change, whatever GitHub says', { skip: asRoot }, async () => {
  const folder = join(editor.folder, 'data');
  for (const [name, out] of signOuts) {
    for (const answer of [refusal, () => new Response('{}', { status: 500 })]) {
      const client = await signIn();
      await editor.restart();
      intercept((url) => (url.endsWith('/user') ? answer() : undefined));
      await chmod(folder, 0o500);
      try {
        const refused = await out(client);
        assert.equal(refused.status, 500, name);
        assert.match(await refused.text(), /could not delete the saved session/);
        assert.equal(client.jar.has(cookieName), false);
        assert.equal(await works(client), false);
      } finally {
        await chmod(folder, 0o700);
        globalThis.fetch = fetch;
      }
    }
  }
});

test('a session that ends while GitHub confirms it opens nothing', async (t) => {
  editor.github.refreshTokens = false;
  let start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  for (const answer of [() => Response.json({ id: owner.id, login: owner.login }), () => new Response('{}', { status: 500 })]) {
    const client = await signIn();
    const end = start + 8 * 60 * 60_000 - 60_000;
    t.mock.timers.setTime(end - 1);
    await editor.restart();
    /** @type {PromiseWithResolvers<void>} */
    const asked = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const release = Promise.withResolvers();
    intercept((url) => {
      if (!url.endsWith('/user')) return undefined;
      asked.resolve();
      return release.promise.then(answer);
    });
    const created = client.fetch('/editor/api/drafts', { method: 'POST' });
    await soon(asked.promise);
    t.mock.timers.setTime(end);
    release.resolve();
    assert.equal((await created).status, 401);
    assert.equal(client.jar.has(cookieName), false);
    assert.equal(await exists(file), false);
    assert.deepEqual(await readdir(join(editor.folder, 'data', 'drafts')), []);

    // a clock that goes back does not bring it back
    globalThis.fetch = fetch;
    t.mock.timers.setTime(end - 1);
    await editor.restart();
    assert.equal(await works(client), false);
    start = end;
    t.mock.timers.setTime(start);
  }
});

test('the drafts list ends a session whose token GitHub rejects, without waiting for its other answers', async () => {
  const client = await signIn();
  const numbers = [];
  for (const slug of ['first', 'second']) {
    const { draft } = (await client.json('/editor/api/drafts', { method: 'POST' })).data;
    const saved = await client.json(`/editor/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: draft.revision, fields: article({ title: slug, slug }) } });
    numbers.push((await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: saved.data.draft.revision } })).data.pull.number);
  }
  // any other refusal keeps the session and the last recorded states
  for (const status of [403, 404, 500]) {
    intercept((url) => (url.includes('/pulls/') ? new Response('{}', { status }) : undefined));
    const listed = await client.json('/editor/api/drafts');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.data.drafts.map((/** @type {any} */ { submission }) => submission.state), ['open', 'open']);
  }

  for (const refused of numbers) {
    const browser = await signIn();
    intercept((url, options) => {
      if (url.endsWith(`/pulls/${refused}`)) return refusal();
      if (!url.includes('/pulls/')) return undefined;
      // no answer until the list gives up
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal?.reason)));
    });
    const start = Date.now();
    assert.equal((await browser.fetch('/editor/api/drafts')).status, 401);
    assert.ok(Date.now() - start < 2_000, 'it does not wait for the time limit');
    assert.equal(browser.jar.has(cookieName), false);
    globalThis.fetch = fetch;
    assert.equal(await works(browser), false);
    await editor.restart();
    assert.equal(await works(browser), false);
    assert.equal(await works(client), true, 'another sign-in has its own token');
  }
});

test('without a refresh token, a session ends with its GitHub token: neither its use nor a restart extends it', async (t) => {
  editor.github.refreshTokens = false;
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  // GitHub's token lasts eight hours, and the session ends a minute earlier
  const end = start + 8 * 60 * 60_000 - 60_000;
  const client = await signIn();
  for (const now of [start + 60 * 60_000, start + 7 * 60 * 60_000, end - 1]) {
    t.mock.timers.setTime(now);
    await editor.restart();
    assert.equal(await works(client), true);
  }
  t.mock.timers.setTime(end);
  assert.equal(await works(client), false);
  await editor.restart();
  assert.equal(await works(client), false);
  assert.equal(await exists(file), false, 'an expired session does not stay on disk');

  // a clock that went back must not give a session more time
  const later = await signIn();
  t.mock.timers.setTime(start);
  await editor.restart();
  assert.equal(await works(later), false);
});

test('a session that was rejected as expired does not come back when the clock goes back', async (t) => {
  editor.github.refreshTokens = false;
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const client = await signIn();
  t.mock.timers.setTime(start + hour);
  const later = await signIn();
  t.mock.timers.setTime(start + 8 * hour);
  assert.equal((await client.fetch('/editor/')).status, 200);
  assert.equal(client.jar.has(cookieName), false, 'the sign-in page deletes the cookie');
  // one write ends it: each write has a new nonce
  const saved = await readFile(file);
  for (let count = 0; count < 3; count += 1) assert.equal(await works(client), false);
  assert.equal(await works(later), true);
  assert.deepEqual(await readFile(file), saved);

  t.mock.timers.setTime(start + 2 * hour);
  assert.equal(await works(client), false);
  await editor.restart();
  assert.deepEqual([await works(client), await works(later)], [false, true]);
});

test('a session in use goes on past its GitHub token, and ends thirty days after its last use', async (t) => {
  let now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const client = await signIn();
  const cookie = client.jar.get(cookieName);
  const other = await signIn();
  const [token] = editor.github.granted;
  const { draft } = (await client.json('/editor/api/drafts', { method: 'POST' })).data;

  // the browser keeps the cookie as long as the session, and the end moves at most once an hour
  now += hour / 2;
  t.mock.timers.setTime(now);
  assert.deepEqual((await client.fetch('/editor/api/session')).headers.getSetCookie(), []);
  now += hour / 2;
  t.mock.timers.setTime(now);
  const [extended, ...more] = (await client.fetch('/editor/api/session')).headers.getSetCookie();
  assert.equal(extended, `${cookieName}=${cookie}; Path=/; Max-Age=${30 * 24 * 60 * 60}; HttpOnly; Secure; SameSite=Strict`);
  assert.deepEqual(more, []);

  // requests at the same time renew the token once, and GitHub refuses the old one
  now += 7 * hour;
  t.mock.timers.setTime(now);
  const before = editor.github.granted.length;
  assert.deepEqual(await Promise.all([works(client), works(client), works(client)]), [true, true, true]);
  assert.equal(editor.github.granted.length, before + 2);
  assert.equal(editor.github.tokens.has(token), false);
  // the new token is used for GitHub, also after a restart
  await editor.restart();
  assert.equal((await client.fetch('/editor/api/published/edit', { method: 'POST', body: { source: legacy.en } })).status, 201);

  // weeks of use, with breaks and restarts
  for (let count = 0; count < 4; count += 1) {
    now += 29 * day;
    t.mock.timers.setTime(now);
    if (count % 2) await editor.restart();
    const saved = await client.json(`/editor/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: draft.revision + count, fields: article({ body: `Text ${count}.` }) } });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
  }
  assert.equal(client.jar.get(cookieName), cookie);
  assert.equal(await works(other), false, 'a session that nobody used has ended');

  // the header of the public site asks often, and that is not use
  t.mock.timers.setTime(now + 2 * day);
  const hint = await client.fetch('/editor/api/session-hint', { site: 'same-site', headers: { Origin: editor.site.url } });
  assert.equal((await hint.json()).signedIn, true);
  assert.deepEqual(hint.headers.getSetCookie(), []);
  t.mock.timers.setTime(now + 30 * day);
  assert.equal(await works(client), false);
  assert.equal(await exists(file), false);
});

test('a renewal without a clear answer keeps the session, and a refused one ends it', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const client = await signIn();
  for (const unclear of [() => Promise.reject(new TypeError('fetch failed')), () => new Response('{}', { status: 500 })]) {
    intercept((url) => (url.endsWith('/access_token') ? unclear() : undefined));
    // the old token still works for a few minutes
    t.mock.timers.setTime(start + 8 * hour - 60_000);
    assert.equal((await client.fetch('/editor/api/session')).status, 200);
    t.mock.timers.setTime(start + 8 * hour);
    const refused = await client.json('/editor/api/session');
    assert.equal(refused.status, 503);
    assert.match(refused.data.error, /GitHub has not confirmed your session/);
    assert.equal(client.jar.has(cookieName), true);
  }
  globalThis.fetch = fetch;
  assert.equal(await works(client), true);

  // the owner removed the App's access on GitHub
  editor.github.refreshes.clear();
  t.mock.timers.setTime(start + 17 * hour);
  assert.equal((await client.fetch('/editor/api/session')).status, 401);
  assert.equal(client.jar.has(cookieName), false);
  assert.equal(await exists(file), false);
});

test('signing out while the token is renewed ends the session and revokes the new token', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const client = await signIn();
  t.mock.timers.setTime(start + 8 * hour);
  /** @type {PromiseWithResolvers<void>} */
  const asked = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const release = Promise.withResolvers();
  intercept((url, options) => {
    if (!url.endsWith('/access_token')) return undefined;
    asked.resolve();
    return release.promise.then(() => fetch(url, options));
  });
  const during = works(client);
  await soon(asked.promise);
  assert.equal((await soon(signOut(client))).status, 200);
  release.resolve();
  assert.equal(await during, false);
  assert.equal(editor.github.tokens.size, 0);
  assert.equal(await exists(file), false);
  await editor.restart();
  assert.equal(await works(client), false);
});

test('a request whose token was renewed meanwhile fails without ending the session', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const client = await signIn();
  /** @type {PromiseWithResolvers<void>} */
  const asked = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const release = Promise.withResolvers();
  intercept((url, options) => {
    if (!url.includes('/repos/')) return undefined;
    asked.resolve();
    return release.promise.then(() => fetch(url, options));
  });
  const edit = client.json('/editor/api/published/edit', { method: 'POST', body: { source: legacy.en } });
  await soon(asked.promise);
  t.mock.timers.setTime(start + 8 * hour);
  assert.equal(await works(client), true);
  release.resolve();
  assert.equal((await edit).status, 503);
  assert.equal(client.jar.has(cookieName), true);
  assert.equal(await works(client), true);
});

test('a token that GitHub refuses while its renewal is on the way does not end the session', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const client = await signIn();
  const gates = { old: Promise.withResolvers(), renewed: Promise.withResolvers() };
  const reached = { old: Promise.withResolvers(), renewed: Promise.withResolvers(), refused: Promise.withResolvers() };
  intercept(async (url, options) => {
    if (url.includes('/repos/')) {
      reached.old.resolve(undefined);
      await gates.old.promise;
      const answer = await fetch(url, options);
      assert.equal(answer.status, 401);
      reached.refused.resolve(undefined);
      return answer;
    }
    const answer = await fetch(url, options);
    if (url.endsWith('/access_token')) {
      // GitHub has replaced the token, and the editor does not know it yet
      reached.renewed.resolve(undefined);
      await gates.renewed.promise;
    }
    return answer;
  });
  const edit = client.json('/editor/api/published/edit', { method: 'POST', body: { source: legacy.en } });
  await soon(reached.old.promise);
  t.mock.timers.setTime(start + 8 * hour);
  const during = works(client);
  await soon(reached.renewed.promise);
  gates.old.resolve(undefined);
  await soon(reached.refused.promise);
  // time for the editor to handle the refusal
  await new Promise((resolve) => setTimeout(resolve, 50));
  gates.renewed.resolve(undefined);
  assert.equal((await edit).status, 503);
  assert.equal(await during, true);
  assert.equal(client.jar.has(cookieName), true);
  assert.equal(await works(client), true);
});

test('another secret, App, owner, origin or GitHub ends every session, also after the change is undone', async () => {
  const secret = join(editor.folder, 'client-secret');
  /** @type {[string, () => Promise<void>][]} */
  const changes = [
    ['secret', async () => {
      await writeFile(secret, 'rotated-client-secret\n');
      await editor.restart();
      await writeFile(secret, 'test-client-secret\n');
    }],
    ['App', () => editor.restart({ EDITOR_GITHUB_CLIENT_ID: 'Iv1.other' })],
    ['owner', () => editor.restart({ EDITOR_OWNER_ID: String(other.id) })],
    ['origin', () => editor.restart({ EDITOR_PUBLIC_ORIGIN: 'https://editor.elsewhere.test' })],
    ['GitHub API', () => editor.restart({ EDITOR_GITHUB_API_URL: 'https://github.elsewhere.test' })],
  ];
  for (const [name, change] of changes) {
    const client = await signIn();
    await editor.restart();
    assert.equal(await works(client), true, name);
    await change();
    assert.equal(await exists(file), false, name);
    await editor.restart();
    assert.equal(await works(client), false, name);
  }
});

test('a damaged file signs everyone out, and the editor still starts', async () => {
  const client = await signIn();
  const good = await readFile(file);
  /** @param {number} index */
  const flipped = (index) => Buffer.from(good.map((byte, at) => (at === index ? byte ^ 1 : byte)));
  const damaged = {
    empty: Buffer.alloc(0),
    short: good.subarray(0, 20),
    'cut off': good.subarray(0, -1),
    longer: Buffer.concat([good, Buffer.alloc(1)]),
    'plain text': Buffer.from(JSON.stringify([[client.jar.get(cookieName), { userId: owner.id, login: owner.login, token: 'x', expiresAt: Date.now() + 1000 }]])),
    nonce: flipped(0),
    tag: flipped(12),
    content: flipped(good.length - 1),
  };
  for (const [name, bytes] of Object.entries(damaged)) {
    await writeFile(file, bytes);
    await editor.restart();
    assert.equal(await works(client), false, name);
    assert.equal(await exists(file), false, name);
    assert.equal(await works(await signIn()), true, name);
  }
  // the same bytes, undamaged, are the proof that each of these changes ended the session
  await writeFile(file, good);
  await editor.restart();
  assert.equal(await works(client), true);
});

test('sign-ins and sign-outs at the same time all reach the disk', async () => {
  const first = await Promise.all(Array.from({ length: 6 }, signIn));
  const copies = first.map(copied);
  const [second] = await Promise.all([Promise.all([signIn(), signIn()]), ...first.slice(0, 3).map(signOut)]);
  await editor.restart();
  assert.deepEqual(await Promise.all([...copies, ...second].map(works)), [false, false, false, true, true, true, true, true]);

  // two requests that end one session both wait for the disk
  const copy = copied(second[0]);
  const form = () => copy.fetch('/editor/auth/signout', { method: 'POST', body: new URLSearchParams() });
  const session = copy.jar.get(cookieName);
  await Promise.race([form(), form()]);
  await editor.restart();
  copy.jar.set(cookieName, /** @type {string} */ (session));
  assert.equal(await works(copy), false);

  // a sign-in over the limit ends the oldest session, and a restart does not bring it back
  const many = [];
  for (let count = 0; count < 11; count += 1) many.push(await signIn());
  await editor.restart();
  assert.deepEqual(await Promise.all(many.map(works)), [false, ...Array(10).fill(true)]);
});

test('when the new file cannot be written, the old one is deleted, so a sign-out still lasts', async () => {
  const [client, remaining] = [await signIn(), await signIn()];
  const copy = copied(client);
  // a folder in the way of the new file, which is not the editor's to delete
  await mkdir(`${file}.tmp`);
  await writeFile(join(`${file}.tmp`, 'other'), 'Not from the editor.');
  assert.equal((await signOut(client)).status, 200);
  assert.equal(await exists(file), false);
  assert.equal(await works(remaining), true, 'this process still knows it');
  await editor.restart();
  assert.equal(await works(copy), false);
  assert.equal(await works(remaining), false, 'a restart signs out rather than trust an old file');
  assert.match(log, /could not be saved \((EPERM|EISDIR)\)/);
  assert.equal(await readFile(join(`${file}.tmp`, 'other'), 'utf8'), 'Not from the editor.');
});

test('a folder in the place of the saved file stays, and a sign-out reports it', async () => {
  await mkdir(file);
  await writeFile(join(file, 'other'), 'Not from the editor.');
  await editor.restart();
  const client = await signIn();
  assert.deepEqual((await readdir(join(editor.folder, 'data'))).sort(), ['drafts', 'sessions'], 'no temporary file is left');
  assert.equal(await works(client), true);
  assert.equal((await signOut(client)).status, 500);
  assert.equal(await works(client), false);
  assert.match(log, /could not be saved \((EPERM|EISDIR)\)/);
  assert.equal(await readFile(join(file, 'other'), 'utf8'), 'Not from the editor.');
});

test('the sessions never go into a file that was already there', async () => {
  // readable by others, and open in another process
  await writeFile(`${file}.tmp`, 'Old.');
  await chmod(`${file}.tmp`, 0o644);
  const reader = await open(`${file}.tmp`, 'r');
  await signIn();
  assert.equal(await reader.readFile('utf8'), 'Old.');
  await reader.close();
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  // a link to another file
  const target = join(editor.folder, 'target');
  await writeFile(target, 'Not from the editor.');
  await symlink(target, `${file}.tmp`);
  const client = await signIn();
  assert.equal(await readFile(target, 'utf8'), 'Not from the editor.');
  assert.equal((await lstat(file)).isFile(), true);
  await editor.restart();
  assert.equal(await works(client), true);
  assert.equal(await exists(`${file}.tmp`), false);
});

test('when the disk accepts no change, a sign-out says so, and the next sign-in repairs it', { skip: asRoot }, async () => {
  const client = await signIn();
  const copy = copied(client);
  const folder = join(editor.folder, 'data');
  await chmod(folder, 0o500);
  try {
    const refused = await client.fetch('/editor/auth/logout', { method: 'POST' });
    assert.equal(refused.status, 500);
    assert.match((await refused.json()).error, /could not delete the saved session/);
    assert.equal(client.jar.has(cookieName), false, 'the browser forgets the session');
    assert.equal(await works(copy), false, 'the session ended in this process');
    assert.equal(editor.github.revoked.length, 1, 'and its token on GitHub');
    const again = await copy.fetch('/editor/auth/signout', { method: 'POST', body: new URLSearchParams() });
    assert.equal(again.status, 500, 'a second try does not hide it');
    assert.match(await again.text(), /could not delete the saved session/);
    // signing in still works, until the next restart
    assert.equal(await works(await signIn()), true);
  } finally {
    await chmod(folder, 0o700);
  }
  const repaired = await signIn();
  const old = editor.client();
  old.jar.set(cookieName, issued[0]);
  await editor.restart();
  assert.deepEqual(await Promise.all([works(old), works(repaired)]), [false, true]);
});

test('a file that a crash left behind is removed at the next start', async () => {
  const client = await signIn();
  await copyFile(file, `${file}.tmp`);
  await editor.restart();
  assert.equal(await works(client), true);
  assert.equal(await exists(`${file}.tmp`), false);
});
