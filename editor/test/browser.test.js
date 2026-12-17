import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { articleFile, readArticle } from '../server/article.js';
import { article, legacy, legacyFile, owner, publishedIndex, startEditor } from './harness.js';

/** @type {Awaited<ReturnType<typeof startEditor>>} */
let editor;
/** @type {import('playwright').Browser} */
let browser;
before(async () => {
  editor = await startEditor();
  editor.github.defaultLogin = owner.login;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await editor?.close();
});

/** Signs in as the owner on a phone-sized screen, where only the Write pane shows and no preview builds. */
async function signedIn() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${editor.origin}/editor/auth/login`);
  await page.locator('#new-draft').waitFor();
  return { context, page };
}

/** @param {import('playwright').Page} page @param {string} title @param {string} body @returns {Promise<string>} */
async function newDraft(page, title, body) {
  await page.locator('#new-draft').click();
  await page.locator('#title').fill(title);
  await page.locator('#body').fill(body);
  await page.locator('#save-state', { hasText: /^Saved$/ }).waitFor();
  return /** @type {string} */ (/[0-9a-f]{16}/.exec(page.url())?.[0]);
}

/** @param {import('playwright').Page} page @param {string} id */
const stored = (page, id) => page.evaluate(async (draft) => (await (await fetch(`/editor/api/drafts/${draft}`)).json()).draft, id);

test('a failed save keeps the text: leaving and signing out ask first', async () => {
  const { context, page } = await signedIn();
  const id = await newDraft(page, 'Kept text', 'First words.');
  await page.route(`**/editor/api/drafts/${id}`, (route) => route.request().method() === 'PUT' ? route.abort() : route.continue());
  await page.locator('#body').fill('Words that cannot be saved.');
  await page.locator('#save-state', { hasText: 'Not saved' }).waitFor();

  const dialog = page.locator('#confirm');
  await page.locator('#draft-view a.back').click();
  await dialog.getByText('Leave without saving?').waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForURL(new RegExp(`#/drafts/${id}$`));
  assert.equal(await page.locator('#body').inputValue(), 'Words that cannot be saved.');

  for (const control of ['#site-link', '#sign-out']) {
    await page.locator(control).click();
    await dialog.getByText('Leave without saving?').waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await page.locator('#draft-view').isVisible(), true, control);
    assert.equal(await page.locator('#body').inputValue(), 'Words that cannot be saved.', control);
  }

  // the owner can still choose to discard
  await page.locator('#draft-view a.back').click();
  await dialog.getByRole('button', { name: 'Leave and discard' }).click();
  await page.locator('#list-view').waitFor();
  assert.equal((await stored(page, id)).fields.body, 'First words.');
  await context.close();
});

test('when the session ends, the text stays until a new sign-in saves it', async () => {
  const { context, page } = await signedIn();
  const id = await newDraft(page, 'Long session', 'Before.');
  await page.evaluate(() => { /** @type {any} */ (window).sameDocument = true; });
  // the owner signs out in another tab
  await page.evaluate(() => fetch('/editor/auth/logout', { method: 'POST' }));
  await page.locator('#body').fill('Written after the session ended.');
  await page.locator('#error-text', { hasText: 'session ended' }).waitFor();
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).sameDocument), true, 'the page did not reload');
  assert.equal(await page.locator('#body').inputValue(), 'Written after the session ended.');

  const [signIn] = await Promise.all([context.waitForEvent('page'), page.locator('#error-action').click()]);
  await signIn.locator('#new-draft').waitFor();
  await signIn.close();
  // the browser tells the page that its tab shows again
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('#save-state', { hasText: /^Saved$/ }).waitFor();
  assert.equal(await page.locator('#error').isVisible(), false);
  assert.equal((await stored(page, id)).fields.body, 'Written after the session ended.');

  // the message stays in view further down the page
  await page.evaluate(() => fetch('/editor/auth/logout', { method: 'POST' }));
  await page.locator('#body').fill('Written at the end of a long page.');
  await page.locator('#error-text', { hasText: 'session ended' }).waitFor();
  await page.locator('#delete').scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(() => scrollY) > 200);
  assert.equal(await page.locator('#error-action').evaluate((button) => {
    const { left, top, width, height } = button.getBoundingClientRect();
    return document.elementFromPoint(left + width / 2, top + height / 2) === button;
  }), true);
  await context.close();
});

test('coming back to a saved draft after the session ended shows the sign-in page', async () => {
  const { context, page } = await signedIn();
  await newDraft(page, 'Left open', 'Saved.');
  await page.evaluate(() => fetch('/editor/auth/logout', { method: 'POST' }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByText('Sign in with GitHub').waitFor();
  await context.close();
});

test('a sign-out that may not last says so before it leaves the page', async () => {
  const { context, page } = await signedIn();
  await page.route('**/editor/auth/logout', (route) => route.fulfill({ status: 500, json: { error: 'The saved session is still there.' } }));
  await page.locator('#sign-out').click();
  await page.locator('#error-text', { hasText: 'The saved session is still there.' }).waitFor();
  await context.clearCookies();
  await page.locator('#error-action', { hasText: 'Open the sign-in page' }).click();
  await page.getByText('Sign in with GitHub').waitFor();
  await context.close();
});

test('when the end of a session may not last, the page keeps the reason instead of a reload', async () => {
  const { context, page } = await signedIn();
  await page.evaluate(() => { /** @type {any} */ (window).sameDocument = true; });
  await page.route('**/editor/api/drafts', (route) => route.fulfill({ status: 500, json: { error: 'The saved session is still there.', sessionEnded: true } }));
  const next = page.waitForResponse('**/editor/api/published');
  await page.route('**/editor/api/published', (route) => route.fulfill({ status: 401, json: { error: 'Sign in to use the editor.' } }));
  await page.evaluate(() => { location.hash = '#/drafts/0000000000000000'; location.hash = '#/'; });
  await next;
  await page.locator('#error-action', { hasText: 'Open the sign-in page' }).waitFor();
  assert.equal(await page.locator('#error-text').textContent(), 'The saved session is still there.');
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).sameDocument), true, 'the page did not reload');
  await context.close();
});

test('a late publish result does not move the editor to another draft', async () => {
  const { context, page } = await signedIn();
  const second = await newDraft(page, 'Second draft', 'Text of the second draft.');
  await page.locator('#draft-view a.back').click();
  await page.locator('#list-view').waitFor();
  const first = await newDraft(page, 'First draft', 'Text of the first draft.');

  // hold the draft reload that follows the publish
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((resolve) => { release = () => resolve(undefined); });
  let publishing = false;
  await page.route(`**/editor/api/drafts/${first}`, async (route) => {
    if (publishing && route.request().method() === 'GET') await held;
    await route.continue();
  });
  page.on('request', (request) => { if (request.url().endsWith(`/drafts/${first}/publish`)) publishing = true; });

  await page.locator('#publish').click();
  await page.locator('#confirm').getByRole('button', { name: 'Publish' }).click();
  await page.waitForResponse((response) => response.url().endsWith(`/drafts/${first}/publish`));
  await page.evaluate((id) => { location.hash = `#/drafts/${id}`; }, second);
  await page.waitForFunction(() => /** @type {HTMLInputElement} */ (document.getElementById('title')).value === 'Second draft');
  const reloaded = page.waitForResponse((response) => response.url().endsWith(`/drafts/${first}`) && response.request().method() === 'GET');
  release();
  await reloaded;

  const save = page.waitForRequest((request) => request.method() === 'PUT');
  await page.locator('#body').fill('New text for the second draft.');
  assert.match((await save).url(), new RegExp(`/drafts/${second}$`), 'the save goes to the draft on screen');
  await page.locator('#save-state', { hasText: /^Saved$/ }).waitFor();
  assert.equal((await stored(page, second)).fields.body, 'New text for the second draft.');
  const kept = await stored(page, first);
  assert.equal(kept.fields.title, 'First draft');
  assert.equal(kept.fields.body, 'Text of the first draft.');
  await context.close();
});

test('the list shows the site\'s published articles apart from the drafts, and retries when the site fails', async () => {
  const { context, page } = await signedIn();
  await newDraft(page, 'A private draft', 'Not on the site.');
  await page.locator('#draft-view a.back').click();
  const published = page.locator('#published li');
  await published.nth(2).waitFor();
  assert.equal(await published.count(), 3);
  assert.equal(await page.locator('#published-state').textContent(), '3 on the site: 1 English, 2 Italiano.');
  const newest = published.first().locator('a');
  assert.equal(await newest.getAttribute('href'), `${editor.site.url}/it/posts/un-articolo-mdx/`);
  assert.equal(await newest.getAttribute('target'), '_blank');
  // titles are text, never markup
  const italian = published.first().locator('strong');
  assert.equal(await italian.textContent(), 'Un articolo <b>in MDX</b>');
  assert.equal(await italian.getAttribute('lang'), 'it');
  assert.equal(await page.locator('#published b').count(), 0);
  assert.equal(await page.locator('#drafts li', { hasText: 'A private draft' }).count(), 1, 'drafts stay in their own list');
  assert.equal(await page.locator('#published', { hasText: 'A private draft' }).count(), 0);

  editor.site.handler = (_req, res) => void res.writeHead(503).end();
  try {
    await page.reload();
    await page.locator('#published-retry').waitFor();
    assert.match(/** @type {string} */ (await page.locator('#published-state').textContent()), /could not be loaded/);
    assert.equal(await page.locator('#drafts li', { hasText: 'A private draft' }).count(), 1, 'drafts still load');
    assert.equal(await page.locator('#error').isVisible(), false);
  } finally {
    editor.site.handler = null;
  }
  await page.locator('#published-retry').click();
  await published.nth(2).waitFor();
  assert.equal(await page.locator('#published-retry').isVisible(), false);
  await context.close();
});

test('Edit opens a published article in a private draft, and the same draft the next time', async () => {
  const { context, page } = await signedIn();
  const writes = editor.github.writes.length;
  const published = page.locator('#published li');
  await published.nth(2).waitFor();
  assert.equal(await page.locator('#published button', { hasText: 'Edit' }).count(), 2, 'one Edit per Markdown article');
  assert.equal(await published.first().locator('.not-editable').textContent(), 'MDX: edit it on GitHub');
  assert.equal(await published.first().locator('button').count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the list fits a phone');

  await page.getByRole('button', { name: 'Edit Che diamine è un mapped type omomorfo?' }).click();
  await page.locator('#draft-view').waitFor();
  const id = /** @type {string} */ (/[0-9a-f]{16}/.exec(page.url())?.[0]);
  assert.equal(await page.locator('#title').inputValue(), 'Che diamine è un mapped type omomorfo?');
  assert.equal(await page.locator('#translation').inputValue(), 'homomorphic-mapped-type');
  assert.equal(await page.locator('#slug').inputValue(), 'che-diamine-è-un-mapped-type-omomorfo');
  assert.equal(await page.locator('#slug').evaluate((slug) => /** @type {HTMLInputElement} */ (slug).readOnly), true, 'the address is fixed');
  assert.equal(await page.locator('input[name="lang"][value="it"]').isChecked(), true);
  assert.equal(await page.locator('input[name="lang"][value="en"]').isDisabled(), true);
  assert.equal(await page.locator('#draft-source').textContent(),
    `Edits the published file content/posts/${legacy.it}. Changes stay private until you publish them.`);
  await page.locator('#publish-state', { hasText: 'Published.' }).waitFor();

  const body = `${await page.locator('#body').inputValue()}\nUna riga in più.\n`;
  await page.locator('#body').fill(body);
  await page.locator('#save-state', { hasText: /^Saved$/ }).waitFor();
  assert.equal((await stored(page, id)).fields.body, body);
  assert.equal(editor.github.writes.length, writes, 'nothing went to GitHub');

  await page.locator('#draft-view a.back').click();
  await published.filter({ hasText: 'Che diamine è un mapped type omomorfo?' }).getByText('Unpublished changes').waitFor();
  await page.getByRole('button', { name: 'Edit Che diamine è un mapped type omomorfo?' }).click();
  await page.waitForURL(new RegExp(`#/drafts/${id}$`));
  assert.equal(await page.locator('#body').inputValue(), body, 'the same draft opens with its text');

  // an MDX article cannot be opened, even by a crafted request
  const refused = await page.evaluate(async () => (await fetch('/editor/api/published/edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: 'Un articolo MDX.it.mdx' }),
  })).status);
  assert.equal(refused, 422);
  await context.close();
});

/**
 * The list page with more articles on the site: how the page is opened, and what it says about one article.
 * @param {import('playwright').Page} page @param {string} title
 */
function listPage(page, title) {
  const row = page.locator('#published li', { hasText: title });
  const line = async (/** @type {import('playwright').Locator} */ locator) => (await locator.allTextContents()).map((text) => text.replace(/,? edited .*/, ''));
  return {
    row,
    /** Runs an action that opens the list, and waits until both lists show the answers. @param {() => Promise<unknown>} action */
    async after(action) {
      const answer = page.waitForResponse('**/editor/api/published');
      await action();
      await (await answer).finished();
      await page.locator('#published-state', { hasText: /on the site|could not be loaded/ }).waitFor();
    },
    back: () => page.locator('#draft-view a.back').click(),
    /** What each list says about the article: its drafts, its rows, and the private copies in them. */
    says: async () => ({
      drafts: await line(page.locator('#drafts li', { hasText: title }).locator('a > span')),
      rows: await row.count(),
      copies: await line(row.locator('.private-copy > span')),
    }),
  };
}

/** Serves the site's index with more entries. @param {{ title: string, lang: string, path: string, source: string }[]} posts */
function serve(posts) {
  const index = JSON.stringify({ posts: [...publishedIndex.posts, ...posts.map((post) => ({ date: '2024-07-17', ...post }))] });
  editor.site.handler = (_req, res) => void res.writeHead(200, { 'Content-Type': 'application/json' }).end(index);
}

test('a published article stays in its row: as it was when only opened, and with its private changes when it has some', async () => {
  const source = 'Parsing raw data with existential types.en.md';
  const title = 'Parsing raw data with existential types';
  const path = '/posts/parsing-raw-data-with-existential-types/';
  editor.github.push('main', { [`content/posts/${source}`]: legacyFile(source) });
  serve([{ title, lang: 'en', path, source }]);
  const { context, page } = await signedIn();
  try {
    const { row, after, back, says } = listPage(page, title);
    const normal = { drafts: [], rows: 1, copies: [] };
    const draft = page.waitForURL.bind(page, /#\/drafts\/[0-9a-f]{16}$/);
    await after(() => page.reload());
    assert.deepEqual(await says(), normal);

    // opened from the list, then from the Edit link of its page on the site, and left without a change
    for (const open of [() => row.getByRole('button', { name: 'Edit' }).click(), () => page.goto(`${editor.origin}/editor/#/edit?path=${encodeURIComponent(path)}`)]) {
      await open();
      await draft();
      await page.locator('#publish-state', { hasText: 'Published.' }).waitFor();
      await after(back);
      assert.deepEqual(await says(), normal);
      assert.equal(await row.getByRole('button', { name: 'Edit' }).count(), 1);
    }

    // a saved change is private until it is published: its row says so and opens it again
    await row.getByRole('button', { name: 'Edit' }).click();
    await draft();
    const address = page.url();
    const description = page.locator('#description');
    await page.locator('#details summary').click();
    const original = await description.inputValue();
    await description.fill('Private words.');
    await after(back);
    const changed = { drafts: [], rows: 1, copies: ['Unpublished changes'] };
    assert.deepEqual(await says(), changed);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the row fits a phone');

    // without the site's list, or when the site does not list the article, the draft stays within reach
    editor.site.handler = (_req, res) => void res.writeHead(503).end();
    await after(() => page.reload());
    const within = { drafts: ['English, edit of a published article, unpublished changes'], rows: 0, copies: [] };
    assert.deepEqual(await says(), within);
    serve([]);
    await after(() => page.locator('#published-retry').click());
    assert.deepEqual(await says(), within);
    serve([{ title, lang: 'it', path: `/it${path}`, source }]);
    await after(() => page.reload());
    assert.deepEqual(await says(), { ...within, rows: 1 }, 'an article in another language is another article');
    editor.site.handler = (_req, res) => void res.writeHead(503).end();
    await after(() => page.reload());
    serve([{ title: 'A new title on the site', lang: 'en', path, source }]);
    await after(() => page.locator('#published-retry').click());
    assert.deepEqual(await says(), { drafts: [], rows: 0, copies: [] });
    assert.equal(await page.locator('#published li', { hasText: 'A new title on the site' }).getByText('Unpublished changes').count(), 1, 'the file matches, not the title');
    serve([{ title, lang: 'en', path, source }]);
    await after(() => page.reload());

    // GitHub is not needed to resume, and the original text clears the status
    await page.route('**/editor/api/published/edit', (route) => route.abort());
    await row.getByRole('link', { name: `Resume ${title}` }).click();
    await page.waitForURL(address);
    await page.locator('#details summary').click();
    assert.equal(await description.inputValue(), 'Private words.');
    await description.fill(original);
    await after(back);
    assert.deepEqual(await says(), normal);

    // the drafts fail apart: the articles still show, and nothing claims that there are no drafts
    await page.route('**/editor/api/drafts', (route) => route.abort());
    await after(() => page.reload());
    assert.deepEqual(await says(), normal);
    assert.equal(await page.locator('#list-empty').isVisible(), false);
    assert.equal(await page.locator('#error').isVisible(), true);
  } finally {
    editor.site.handler = null;
    await context.close();
  }
});

test('each private copy of a published article stays within reach, through a pull request and a change on main', async () => {
  const { github } = editor;
  const source = 'What type parameters really are.en.md';
  const title = 'What type parameters really are';
  const entry = { title, lang: 'en', path: '/posts/what-type-parameters-really-are/', source };
  github.push('main', { [`content/posts/${source}`]: legacyFile(source) });
  serve([entry]);
  const { context, page } = await signedIn();
  const client = editor.client();
  await client.signIn(owner.login);
  const open = async () => (await client.json('/editor/api/published/edit', { method: 'POST', body: { source } })).data.draft;
  /** @param {any} draft @param {object} changes */
  const save = async (draft, changes) => (await client.json(`/editor/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: draft.revision, fields: { ...draft.fields, ...changes } } })).data.draft;
  const publish = async (/** @type {any} */ draft) => (await client.json(`/editor/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } })).data.pull.number;
  try {
    // main changes under a draft with changes: Edit starts a second copy, and the first one keeps its line
    const first = await save(await open(), { description: 'From the first copy.' });
    github.push('main', { [`content/posts/${source}`]: `${legacyFile(source)}\nChanged on GitHub.\n` });
    const second = await open();
    assert.notEqual(second.id, first.id);
    const list = listPage(page, title);
    await list.after(() => page.reload());
    assert.deepEqual(await list.says(), { drafts: [], rows: 1, copies: ['Unpublished changes'] });
    assert.equal(await list.row.locator('.private-copy a').getAttribute('href'), `#/drafts/${first.id}`);

    // the second copy goes to a pull request, then gets newer words
    const sent = await save(second, { description: 'From the second copy.' });
    const number = await publish(sent);
    await list.after(() => page.reload());
    assert.deepEqual(await list.says(), { drafts: [], rows: 1, copies: [`Submitted in pull request #${number}`, 'Unpublished changes'] });
    await save(sent, { description: 'Newer words.' });
    await list.after(() => page.reload());
    assert.deepEqual((await list.says()).copies, [`Submitted in pull request #${number}, with newer private changes`, 'Unpublished changes']);

    // a new article that merges after the owner left its draft, with newer private words: the next visit finds it in its row
    const created = (await client.json('/editor/api/drafts', { method: 'POST' })).data.draft;
    const fields = article({ title: 'Fresh from the editor', slug: 'fresh-from-the-editor' });
    const submitted = await save({ ...created, fields }, {});
    const pull = await publish(submitted);
    const fresh = listPage(page, fields.title);
    await fresh.after(() => page.reload());
    assert.deepEqual(await fresh.says(), { drafts: [`English, submitted in pull request #${pull}`], rows: 0, copies: [] });
    await page.locator('#drafts li', { hasText: fields.title }).locator('a').click();
    await page.locator('#publish-state', { hasText: 'Checks are running' }).waitFor();
    await fresh.after(fresh.back);
    await page.goto('about:blank');
    await save(submitted, { body: 'Newer words.' });
    github.merge(pull);
    serve([entry, { title: fields.title, lang: 'en', path: `/posts/${fields.slug}/`, source: `${fields.slug}.en.md` }]);
    await fresh.after(() => page.goto(`${editor.origin}/editor/`));
    assert.deepEqual(await fresh.says(), { drafts: [], rows: 1, copies: ['Unpublished changes'] });
    await fresh.row.getByRole('link', { name: 'Resume' }).click();
    await page.locator('#publish-state', { hasText: 'Merged' }).waitFor();
    assert.equal(await page.locator('#body').inputValue(), 'Newer words.');
    await page.locator('#body').fill(fields.body);
    await fresh.after(fresh.back);
    assert.deepEqual(await fresh.says(), { drafts: [], rows: 1, copies: [] }, 'the article on the site as it was published');

    // a draft from an older editor has no recorded version: its row says only what is known, until the draft is opened
    const file = join(editor.folder, 'data', 'drafts', `${created.id}.json`);
    const { upstream, ...older } = JSON.parse(await readFile(file, 'utf8'));
    delete older.published.blob;
    await writeFile(file, JSON.stringify(older));
    await fresh.after(() => page.reload());
    assert.deepEqual(await fresh.says(), { drafts: [], rows: 1, copies: ['Possible unpublished changes'] });
    await fresh.row.getByRole('link', { name: 'Resume' }).click();
    await page.locator('#publish-state', { hasText: 'Merged' }).waitFor();
    await fresh.after(fresh.back);
    assert.deepEqual(await fresh.says(), { drafts: [], rows: 1, copies: [] });

    serve([entry]);
    await fresh.after(() => page.reload());
    assert.deepEqual(await fresh.says(), { drafts: ['English, published, no unpublished changes'], rows: 0, copies: [] }, 'the site does not list it yet');
  } finally {
    editor.site.handler = null;
    await context.close();
  }
});

test('a first publication stays in Drafts when another change publishes an article in the same file', async () => {
  const { github } = editor;
  const title = 'Two articles, one file';
  const fields = article({ title, slug: 'two-articles-one-file', body: 'Mine.' });
  const source = `${fields.slug}.en.md`;
  const { context, page } = await signedIn();
  const client = editor.client();
  await client.signIn(owner.login);
  /** @param {any} draft @param {object} changes */
  const save = async (draft, changes) => (await client.json(`/editor/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: draft.revision, fields: { ...draft.fields, ...changes } } })).data.draft;
  try {
    const mine = await save((await client.json('/editor/api/drafts', { method: 'POST' })).data.draft, fields);
    const number = (await client.json(`/editor/api/drafts/${mine.id}/publish`, { method: 'POST', body: { revision: mine.revision } })).data.pull.number;
    github.push('main', { [`content/posts/${source}`]: articleFile({ ...fields, body: 'Theirs.' }).content });
    serve([{ title, lang: 'en', path: `/posts/${fields.slug}/`, source }]);

    // the same file, language and title, but never a version of the article on the site
    const { row, after, back, says } = listPage(page, title);
    await after(() => page.reload());
    assert.deepEqual(await says(), { drafts: [`English, submitted in pull request #${number}`], rows: 1, copies: [] });
    await save(mine, { body: 'Mine, again.' });
    await after(() => page.reload());
    const newer = `English, submitted in pull request #${number}, with newer private changes`;
    assert.deepEqual(await says(), { drafts: [newer], rows: 1, copies: [] });

    // Edit opens the article on the site, and its changes go to its own row
    await row.getByRole('button', { name: 'Edit' }).click();
    await page.waitForURL(/#\/drafts\/[0-9a-f]{16}$/);
    assert.ok(!page.url().endsWith(mine.id), 'not the first publication');
    await page.locator('#publish-state', { hasText: 'Published.' }).waitFor();
    assert.equal(await page.locator('#body').inputValue(), 'Theirs.\n');
    await page.locator('#body').fill('Theirs, edited.');
    await after(back);
    assert.deepEqual(await says(), { drafts: [newer], rows: 1, copies: ['Unpublished changes'] });

    // the first publication keeps its text, also after someone closes its pull request
    github.pulls.get(number).state = 'closed';
    await after(() => page.reload());
    assert.deepEqual(await says(), { drafts: ['English, private draft'], rows: 1, copies: ['Unpublished changes'] });
    await page.locator('#drafts li', { hasText: title }).locator('a').click();
    await page.locator('#publish-state', { hasText: 'was closed without merging' }).waitFor();
    assert.ok(page.url().endsWith(mine.id));
    assert.equal(await page.locator('#body').inputValue(), 'Mine, again.');
  } finally {
    editor.site.handler = null;
    await context.close();
  }
});

test('a draft keeps its line in the row when someone edited its pull request on GitHub before the merge', async () => {
  const { github } = editor;
  const title = 'Merged with other words';
  const fields = article({ title, slug: 'merged-with-other-words', body: 'Original submitted text.' });
  const source = `${fields.slug}.en.md`;
  const path = `content/posts/${source}`;
  const { context, page } = await signedIn();
  const client = editor.client();
  await client.signIn(owner.login);
  try {
    const { id } = (await client.json('/editor/api/drafts', { method: 'POST' })).data.draft;
    const { draft } = (await client.json(`/editor/api/drafts/${id}`, { method: 'PUT', body: { revision: 1, fields } })).data;
    const number = (await client.json(`/editor/api/drafts/${id}/publish`, { method: 'POST', body: { revision: draft.revision } })).data.pull.number;
    github.push(`editor/${id}-1`, { [path]: articleFile({ ...fields, body: 'Replacement text edited on GitHub.' }).content });
    github.merge(number);
    serve([{ title, lang: 'en', path: `/posts/${fields.slug}/`, source }]);

    const { row, after, back, says } = listPage(page, title);
    const kept = { drafts: [], rows: 1, copies: ['Unpublished changes'] };
    await after(() => page.reload());
    assert.deepEqual(await says(), kept);
    await row.getByRole('button', { name: 'Edit' }).click();
    await page.locator('#publish-state', { hasText: 'Published.' }).waitFor();
    assert.equal(await page.locator('#body').inputValue(), 'Replacement text edited on GitHub.\n');
    await after(back);
    assert.deepEqual(await says(), kept);
    await row.getByRole('link', { name: 'Resume' }).click();
    await page.waitForURL(new RegExp(`#/drafts/${id}$`));
    await page.locator('#publish-state', { hasText: 'Publish would undo that change and is blocked' }).waitFor();
    assert.equal(await page.locator('#body').inputValue(), 'Original submitted text.');
  } finally {
    editor.site.handler = null;
    await context.close();
  }
});

test('the preview shows the site\'s cover and text images from the site, in both languages and themes, and asks no other host', { timeout: 240_000 }, async () => {
  const { github, site } = editor;
  // real articles with a cover, Markdown images and an HTML image, on main and in the site index
  const names = ['Cloning JavaScript objects with graph theory.md', 'Sul this e i tipi ricorsivi.it.md'];
  github.push('main', Object.fromEntries(names.map((name) => [`content/posts/${name}`, legacyFile(name)])));
  const posts = [...publishedIndex.posts, ...names.map((name) => {
    const { fields, slug } = readArticle(legacyFile(name));
    return { title: fields.title, date: fields.date, lang: fields.lang, path: `${fields.lang === 'it' ? '/it' : ''}/posts/${encodeURIComponent(slug)}/`, source: name };
  })];
  // the site serves its images, as the public site does
  const folder = fileURLToPath(new URL('../../static/images/', import.meta.url));
  /** @type {Record<string, string>} */
  const types = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml' };
  site.handler = (req, res) => {
    const { pathname } = new URL(req.url ?? '/', site.url);
    if (pathname === '/posts.json') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ posts }));
    const image = /^\/images\/((?:[\w-]+\/)*[\w-]+(\.\w+))$/.exec(pathname);
    if (!image || !types[image[2]]) return void res.writeHead(404).end();
    readFile(join(folder, image[1])).then((body) => res.writeHead(200, { 'Content-Type': types[image[2]] }).end(body), () => res.writeHead(404).end());
  };
  const expected = {
    [names[0]]: ['/images/graphs/beee.jpg', '/images/graphs/undir.svg', '/images/graphs/dir.svg', '/images/graphs/4_alone.svg', '/images/graphs/4_not_alone.svg'],
    [names[1]]: ['/images/this_tipi_ricorsivi/carbon.png', '/images/this_tipi_ricorsivi/what.jpeg'],
  };

  const writes = github.writes.length;
  const { context, page } = await signedIn();
  try {
    /** @type {string[]} */
    const requests = [];
    context.on('request', (request) => requests.push(request.url()));
    /** @type {Map<string, number>} */
    const statuses = new Map();
    context.on('response', (response) => statuses.set(response.url(), response.status()));
    for (const name of names) {
      const id = await page.evaluate(async (source) => (await (await fetch('/editor/api/published/edit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source }),
      })).json()).draft.id, name);
      for (const theme of ['light', 'dark']) {
        const preview = await context.newPage();
        const response = await preview.goto(`${editor.origin}/editor/preview/drafts/${id}?theme=${theme}`, { timeout: 180_000 });
        assert.equal(response?.status(), 200, `${name} ${theme}`);
        assert.equal(await preview.locator('html').getAttribute('data-theme'), theme);
        // images below the fold load lazily: bring each one into view
        for (const image of await preview.locator('img').all()) await image.scrollIntoViewIfNeeded();
        await preview.waitForFunction(() => [...document.images].every((image) => image.complete));
        const images = await preview.evaluate(() => [...document.images].map((image) => ({ src: image.currentSrc, width: image.naturalWidth })));
        for (const path of expected[name]) {
          assert.ok(images.some(({ src }) => src === `${site.url}${path}`), `${name} ${theme}: ${path} comes from the site`);
          assert.equal(statuses.get(`${site.url}${path}`), 200, `${name} ${theme}: ${path} loads`);
        }
        // the repository's dir.svg does not decode in Chromium, on the public site either
        const broken = images.filter(({ src, width }) => width === 0 && src !== `${site.url}/images/graphs/dir.svg`);
        assert.deepEqual(broken, [], `${name} ${theme}: every image shows`);
        await preview.close();
      }
    }
    assert.ok(expected[names[0]].every((path) => site.requests.includes(`GET ${path}`)), 'the site served the images');
    const origins = new Set(requests.filter((url) => !url.startsWith('data:')).map((url) => new URL(url).origin));
    assert.deepEqual([...origins].sort(), [editor.origin, site.url].sort(), 'the editor and the site are the only hosts');
    assert.equal(github.writes.length, writes, 'nothing went to GitHub');
  } finally {
    site.handler = null;
    await context.close();
  }
});

test('the bar lines up its controls at every width, in both color schemes', async () => {
  for (const [width, height] of [[1280, 800], [390, 844], [320, 640]]) {
    for (const colorScheme of /** @type {const} */ (['light', 'dark'])) {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme });
      const page = await context.newPage();
      await page.goto(`${editor.origin}/editor/auth/login`);
      await page.locator('#account:not(:empty)').waitFor();
      const where = `${width}px ${colorScheme}`;
      const box = async (/** @type {string} */ selector) => /** @type {{ x: number, y: number, width: number, height: number }} */ (await page.locator(selector).boundingBox());
      const [brand, siteLink, theme, account, signOut, newDraftButton] = await Promise.all(['.brand', '#site-link', '#theme', '#account', '#sign-out', '#new-draft'].map(box));

      assert.equal(theme.height, signOut.height, `${where}: the theme menu and Sign out have one height`);
      assert.equal(siteLink.height, signOut.height, `${where}: and so does Back to site`);
      assert.ok(Math.abs(brand.y + brand.height / 2 - (siteLink.y + siteLink.height / 2)) <= 1 && siteLink.x >= brand.x + brand.width, `${where}: Back to site follows the editor's name`);
      assert.ok(theme.height >= 44, `${where}: touch-sized controls`);
      const middle = (/** @type {{ y: number, height: number }} */ b) => b.y + b.height / 2;
      assert.ok(Math.abs(middle(account) - middle(signOut)) <= 1, `${where}: the account name is centered on the buttons`);
      assert.ok(Math.abs(middle(theme) - middle(signOut)) <= 1, `${where}: the controls share one row`);
      assert.ok(Math.abs(signOut.x + signOut.width - (newDraftButton.x + newDraftButton.width)) <= 1, `${where}: the bar ends where the list ends`);
      assert.ok(Math.abs(brand.x - (width >= 800 ? (width - 768) / 2 : 16)) <= 1, `${where}: the bar starts where the list starts`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${where}: nothing overflows the page`);
      if (width < 544) {
        assert.ok(theme.y > brand.y + brand.height - 1, `${where}: the controls take their own row`);
        assert.ok(Math.abs(theme.x - brand.x) <= 1, `${where}: the theme menu starts at the edge`);
      } else {
        assert.ok(Math.abs(middle(brand) - middle(signOut)) <= 1, `${where}: one row on a wide bar`);
      }

      const colors = await page.evaluate(() => {
        return ['site-link', 'theme', 'sign-out'].map((id) => {
          const style = getComputedStyle(/** @type {HTMLElement} */ (document.getElementById(id)));
          return [style.color, style.backgroundColor];
        });
      });
      assert.deepEqual(colors[0], colors[2], `${where}: Back to site has the colors of Sign out`);
      assert.deepEqual(colors[1], colors[2], `${where}: and so does the theme menu`);

      await page.keyboard.press('Tab');
      for (const id of ['site-link', 'theme', 'sign-out']) {
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.id), id);
        assert.equal(await page.locator(`#${id}`).evaluate((element) => getComputedStyle(element).outlineStyle), 'solid', `${where}: focus is visible on ${id}`);
      }
      await context.close();
    }
  }
});

test('autosave keeps the preview position and contents disclosure for this draft', { timeout: 180_000 }, async () => {
  const { context, page } = await signedIn();
  const body = '## First\n\n' + 'Long article paragraph.\n\n'.repeat(100) + '## Last\n';
  const id = await newDraft(page, 'Reading position', body);
  await page.setViewportSize({ width: 1440, height: 900 });
  const frame = page.frameLocator('#preview');
  const contents = frame.locator('#article-contents');
  await contents.click();
  const position = () => contents.evaluate((summary) => ({
    top: summary.ownerDocument.scrollingElement?.scrollTop,
    open: summary.closest('details')?.open,
  }));
  await contents.evaluate((summary) => summary.ownerDocument.defaultView?.scrollTo(0, 900));
  assert.deepEqual(await position(), { top: 900, open: false });
  await page.locator('#body').fill(body + '\nMore text.');
  await frame.getByText('More text.').waitFor();
  assert.deepEqual(await position(), { top: 900, open: false });

  const savePosition = () => page.locator('#save-state').evaluate((node) => {
    const box = node.getBoundingClientRect();
    return [box.left, box.top + window.scrollY];
  });
  const savedAt = await savePosition();
  const refresh = page.locator('#refresh-preview');
  const toggle = page.locator('#toggle-preview');
  const first = await refresh.boundingBox();
  const next = await toggle.boundingBox();
  assert.ok(first && next);
  assert.equal(next.y, first.y);
  const gap = next.x - first.x - first.width;
  assert.ok(gap >= 0 && gap <= 8, 'Hide sits immediately after Refresh');
  await refresh.focus();
  await page.keyboard.press('Tab');
  assert.equal(await toggle.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await toggle.textContent(), 'Show preview');
  assert.deepEqual(await savePosition(), savedAt);
  assert.equal(await toggle.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return node === document.activeElement && box.top >= 0 && box.bottom <= innerHeight;
  }), true);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#preview').isVisible(), false);
  assert.equal(await page.locator('#workspace').evaluate((node) => node.clientWidth === node.querySelector('form')?.clientWidth), true);
  let requests = 0;
  page.on('request', (request) => {
    if (request.url().includes('/preview/drafts/')) requests++;
  });
  await page.locator('#body').fill(body + '\nSaved while hidden.');
  assert.deepEqual(await savePosition(), savedAt);
  await page.locator('#save-state', { hasText: /^Saved$/ }).waitFor();
  assert.match((await stored(page, id)).fields.body, /Saved while hidden/);
  await page.locator('#theme').selectOption('dark');
  // wait past the automatic refresh delay
  await page.waitForTimeout(1500);
  assert.equal(requests, 0);
  await page.getByRole('button', { name: 'Show preview' }).press('Space');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await savePosition(), savedAt);
  assert.equal(await toggle.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await refresh.evaluate((node) => node === document.activeElement), true);
  await frame.getByText('Saved while hidden.').waitFor();
  assert.deepEqual(await position(), { top: 900, open: false });

  await page.route('**/preview/drafts/**', (route) => route.fulfill({
    status: 422, contentType: 'text/html', body: '<title>Preview failed</title><p>Invalid draft</p>',
  }), { times: 1 });
  await page.locator('#refresh-preview').click();
  await frame.getByText('Invalid draft').waitFor();
  await page.locator('#theme').selectOption('light');
  await frame.locator('html[data-theme="light"] [data-article]').waitFor();
  assert.deepEqual(await position(), { top: 900, open: false });

  await page.locator('#body').fill('## First\n\nShort.\n\n## Last');
  await frame.getByText('Short.').waitFor();
  const bottom = await contents.evaluate((summary) => {
    const root = summary.ownerDocument.documentElement;
    return root.scrollHeight - root.clientHeight;
  });
  assert.ok(bottom < 900);
  assert.deepEqual(await position(), { top: bottom, open: false });
  await page.locator('#draft-view a.back').click();
  await page.locator('#list-view').waitFor();
  await newDraft(page, 'Another article', body);
  await contents.waitFor();
  assert.deepEqual(await position(), { top: 0, open: true });
  await context.close();
});

test('phone pane controls work independently of the desktop preview toggle', async () => {
  const { context, page } = await signedIn();
  await newDraft(page, 'Phone preview', '## First\n\nPhone text.\n\n## Last');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: 'Hide preview' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('#toggle-preview').isVisible(), false);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.frameLocator('#preview').getByText('Phone text.').waitFor();
  assert.equal(await page.locator('#draft-form').isVisible(), false);
  await page.getByRole('button', { name: 'Write' }).click();
  assert.equal(await page.locator('#draft-form').isVisible(), true);
  assert.equal(await page.locator('#preview').isVisible(), false);
  await context.close();
});

test('reading continues while a replacement preview builds or waits for images', async () => {
  const { context, page } = await signedIn();
  await newDraft(page, 'Slow preview', 'Initial text.');
  const url = '**/preview/drafts/**';
  const frame = page.frameLocator('#preview');
  const status = page.locator('#preview-state', { hasText: 'Preview of version' });
  const position = () => frame.locator('details').evaluate((details) => ({
    top: details.ownerDocument.scrollingElement?.scrollTop,
    open: details.hasAttribute('open'),
  }));
  let build = 0;
  await page.route(url, (route) => route.fulfill({
    contentType: 'text/html',
    headers: { 'Content-Security-Policy': 'sandbox allow-same-origin; script-src \'none\'' },
    body: `<!doctype html><details open><summary id="article-contents">In this page</summary>
      <a href="#end">End</a></details><article data-article style="height:5000px">Build ${++build}</article>
      <p id="end">End of article</p>${build === 3 ? '<img style="position:absolute;top:0" src="/slow.png">' : ''}`,
  }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await status.waitFor();

  // keep the current document interactive until the next response arrives
  const pending = Promise.withResolvers();
  await page.route(url, async (route) => {
    await pending.promise;
    await route.fallback();
  }, { times: 1 });
  const started = page.waitForRequest(url);
  await page.locator('#body').fill('Edited text.');
  await started;
  await page.locator('#refresh-preview').click();
  await frame.getByText('In this page').click();
  await page.locator('#preview').hover();
  await page.mouse.wheel(0, 1500);
  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.scrollY === 1500);
  pending.resolve(undefined);
  await frame.getByText('Build 2').waitFor({ timeout: 5000 });
  await status.waitFor();
  assert.deepEqual(await position(), { top: 1500, open: false });

  const image = Promise.withResolvers();
  await page.route('**/slow.png', async (route) => {
    await image.promise;
    await route.abort();
  });
  await page.locator('#refresh-preview').click();
  await frame.getByText('End', { exact: true }).click();
  await page.waitForFunction(() => (document.querySelector('iframe')?.contentWindow?.scrollY ?? 0) > 3000);
  const end = await position();
  image.resolve(undefined);
  await status.waitFor({ timeout: 5000 });
  assert.deepEqual(await position(), end);

  await page.route(url, (route) => route.abort(), { times: 1 });
  await page.locator('#refresh-preview').click();
  await page.locator('#preview-state', { hasText: 'failed' }).waitFor({ timeout: 5000 });
  await page.locator('#refresh-preview').click();
  await status.waitFor();
  assert.deepEqual(await position(), end);
  await context.close();
});

for (const phone of [false, true]) {
  test(`a preview replaced while hidden keeps its position on ${phone ? 'phone' : 'desktop'}`, async () => {
    const { context, page } = await signedIn();
    await newDraft(page, 'Hidden preview', 'Initial text.');
    const url = '**/preview/drafts/**';
    const pending = Promise.withResolvers();
    let build = 0;
    await page.route(url, async (route) => {
      if (++build === 2) await pending.promise;
      await route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><details open><summary id="article-contents">Contents</summary></details>
          <article data-article style="height:4000px">Build ${build}</article>`,
      });
    });
    const button = (/** @type {string} */ name) => page.getByRole('button', { name, exact: true });
    if (phone) await button('Preview').click();
    else await page.setViewportSize({ width: 1440, height: 900 });
    const frame = page.frameLocator('#preview');
    await frame.getByText('Contents').click();
    await frame.locator('article').evaluate((node) => node.ownerDocument.defaultView?.scrollTo(0, 700));
    const started = page.waitForRequest(url);
    await button('Refresh preview').click();
    await started;
    await button(phone ? 'Write' : 'Hide preview').click();
    pending.resolve(undefined);
    await page.waitForFunction(() => {
      const doc = document.querySelector('iframe')?.contentDocument;
      return doc?.readyState === 'complete' && doc.querySelector('article')?.textContent === 'Build 2';
    });
    await button(phone ? 'Preview' : 'Show preview').click();
    await frame.getByText('Build 3').waitFor();
    assert.deepEqual(await frame.locator('details').evaluate((node) => ({
      top: node.ownerDocument.scrollingElement?.scrollTop,
      open: node.hasAttribute('open'),
    })), { top: 700, open: false });
    await context.close();
  });
}
