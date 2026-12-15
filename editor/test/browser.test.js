import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { readArticle } from '../server/article.js';
import { legacy, legacyFile, owner, publishedIndex, startEditor } from './harness.js';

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
  await page.locator('#save-state', { hasText: 'Saved privately' }).waitFor();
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
  // a new editor process forgets every session
  await editor.restart();
  await page.locator('#body').fill('Written after the session ended.');
  await page.locator('#error-text', { hasText: 'session ended' }).waitFor();
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).sameDocument), true, 'the page did not reload');
  assert.equal(await page.locator('#body').inputValue(), 'Written after the session ended.');

  const [signIn] = await Promise.all([context.waitForEvent('page'), page.locator('#error-action').click()]);
  await signIn.locator('#new-draft').waitFor();
  await signIn.close();
  await page.locator('#error-action', { hasText: 'Save now' }).click();
  await page.locator('#save-state', { hasText: 'Saved privately' }).waitFor();
  assert.equal((await stored(page, id)).fields.body, 'Written after the session ended.');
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
  await page.locator('#save-state', { hasText: 'Saved privately' }).waitFor();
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
  await page.locator('#save-state', { hasText: 'Saved privately' }).waitFor();
  assert.equal((await stored(page, id)).fields.body, body);
  assert.equal(editor.github.writes.length, writes, 'nothing went to GitHub');

  await page.locator('#draft-view a.back').click();
  await page.locator('#drafts li', { hasText: 'edit of a published article' }).waitFor();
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
