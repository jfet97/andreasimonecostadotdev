import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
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
  mock.reset();
  await editor.close();
  for (const secret of [...issued, ...editor.github.revoked, 'test-client-secret']) assert.ok(!log.includes(secret), 'the log has no session, token or secret');
});

async function signIn() {
  const client = editor.client();
  assert.equal((await client.signIn(owner.login)).status, 200);
  issued.push(/** @type {string} */ (client.jar.get(cookieName)));
  return client;
}

/** A copy of a browser's session cookie, which signing out in that browser does not delete. @param {import('./harness.js').Client} client */
function copied(client) {
  const copy = editor.client();
  copy.jar.set(cookieName, /** @type {string} */ (client.jar.get(cookieName)));
  return copy;
}

/** @param {import('./harness.js').Client} client */
const works = async (client) => (await client.fetch('/editor/api/session')).status === 200;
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
  const copy = copied(client);
  const { fetch } = globalThis;
  globalThis.fetch = async (url, options) => (String(url).includes('/repos/') ? new Response('{"message":"Bad credentials"}', { status: 401 }) : fetch(url, options));
  try {
    assert.equal((await client.fetch('/editor/api/published/edit', { method: 'POST', body: { source: legacy.en } })).status, 401);
  } finally {
    globalThis.fetch = fetch;
  }
  assert.equal(await works(copy), false);
  await editor.restart();
  assert.equal(await works(copy), false);
});

test('a session ends at its first fixed time: neither its use nor a restart extends it', async (t) => {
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
  // a folder in the way of the new file
  await mkdir(`${file}.tmp`);
  assert.equal((await signOut(client)).status, 200);
  assert.equal(await exists(file), false);
  assert.equal(await works(remaining), true, 'this process still knows it');
  await editor.restart();
  assert.equal(await works(copy), false);
  assert.equal(await works(remaining), false, 'a restart signs out rather than trust an old file');
  assert.match(log, /could not be saved \(EISDIR\)/);
});

test('when the disk accepts no change, a sign-out says so, and the next sign-in repairs it', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, async () => {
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
