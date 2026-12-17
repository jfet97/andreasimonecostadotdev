import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readArticle } from '../server/article.js';
import { browser, editor, newDraft, signedIn } from './browser-harness.js';
import { legacyFile, publishedIndex } from './harness.js';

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
