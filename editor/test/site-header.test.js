import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { legacy, owner, startEditor } from './harness.js';

/*
 * The built site and the editor on two HTTPS origins of one site, as they are deployed. The browser resolves
 * both names, and a host of another site, to one local server, and trusts its certificate by its key. The
 * site's pages come from dist, so the site is built first.
 */
const siteOrigin = 'https://blog.example.test';
const editorOrigin = 'https://editor.example.test';
const hintUrl = `${editorOrigin}/editor/api/session-hint`;
const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
const articles = {
  en: { path: '/posts/what-the-heck-is-a-homomorphic-mapped-type/', file: legacy.en, title: 'What the heck is a homomorphic mapped type?' },
  it: { path: '/it/posts/che-diamine-%C3%A8-un-mapped-type-omomorfo/', file: legacy.it, title: 'Che diamine è un mapped type omomorfo?' },
};
/** @type {Record<string, string>} */
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.xml': 'application/xml',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.woff2': 'font/woff2',
};

/** @type {Awaited<ReturnType<typeof startEditor>>} */
let editor;
/** @type {import('playwright').Browser} */
let browser;
/** @type {import('node:https').Server} */
let server;
/** @type {string} */
let folder;
/** the requests for the session hint that reached the editor, with their headers */
const hints = /** @type {import('node:http').IncomingHttpHeaders[]} */ ([]);
/** the pages of the site that the browser asked for, with the Referer it sent */
const visits = /** @type {{ path: string, referer?: string }[]} */ ([]);
const nodeFetch = globalThis.fetch;

/** A file of the built site, with this test's editor origin in the header. @param {string} pathname */
async function sitePage(pathname) {
  const name = decodeURIComponent(pathname);
  let file = join(dist, name.endsWith('/') ? `${name}index.html` : name);
  let status = 200;
  /** @type {Buffer | string} */
  let body;
  try {
    if (!file.startsWith(dist)) throw new Error('outside the site');
    body = await readFile(file);
  } catch {
    file = join(dist, '404.html');
    status = 404;
    body = await readFile(file);
  }
  const type = types[extname(file)] ?? 'application/octet-stream';
  if (type.startsWith('text/html')) {
    body = body.toString().replace(/<div class="language-and-login"(?: data-editor-origin="[^"]*")?/, `<div class="language-and-login" data-editor-origin="${editorOrigin}"`);
  }
  return { status, type, body };
}

/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
function toEditor(req, res) {
  if (req.url === '/editor/api/session-hint') hints.push(req.headers);
  const forward = request(new URL(req.url ?? '/', editor.address), { method: req.method, headers: req.headers }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(res);
  });
  forward.on('error', () => res.destroy());
  req.pipe(forward);
}

before(async () => {
  await readFile(join(dist, 'posts.json')).catch(() => { throw new Error('Build the site before this test: npm run build.'); });
  editor = await startEditor({ origin: editorOrigin, siteOrigin });
  editor.github.defaultLogin = owner.login;
  // the editor reads the site's article index from the build
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== siteOrigin) return nodeFetch(input, init);
    const { status, type, body } = await sitePage(url.pathname);
    return new Response(new Uint8Array(Buffer.from(body)), { status, headers: { 'Content-Type': type } });
  };

  folder = await mkdtemp(join(tmpdir(), 'site-header-test-'));
  const keyFile = join(folder, 'key.pem');
  const certFile = join(folder, 'cert.pem');
  await promisify(execFile)('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=example.test',
    '-addext', 'subjectAltName=DNS:blog.example.test,DNS:editor.example.test,DNS:comments.example.test,DNS:attacker.test',
    '-keyout', keyFile, '-out', certFile,
  ]);
  const cert = await readFile(certFile);
  const pin = createHash('sha256').update(createPublicKey(cert).export({ type: 'spki', format: 'der' })).digest('base64');
  server = createServer({ key: await readFile(keyFile), cert }, async (req, res) => {
    const host = req.headers.host;
    if (host === 'editor.example.test') return toEditor(req, res);
    const url = new URL(req.url ?? '/', `https://${host}`);
    if (host === 'blog.example.test') {
      // the site's proxy sends /editor to the editor's own host
      if (url.pathname.startsWith('/editor')) return void res.writeHead(302, { Location: `${editorOrigin}/editor/` }).end();
      const { status, type, body } = await sitePage(url.pathname);
      if (type.startsWith('text/html')) visits.push({ path: url.pathname, referer: req.headers.referer });
      return void res.writeHead(status, { 'Content-Type': type }).end(body);
    }
    // a comments host on the same site, or another site
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Elsewhere</title>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  browser = await chromium.launch({
    args: [
      `--host-resolver-rules=MAP *.example.test 127.0.0.1:${port}, MAP attacker.test 127.0.0.1:${port}, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${pin}`,
    ],
  });
});
after(async () => {
  globalThis.fetch = nodeFetch;
  await browser?.close();
  server?.closeAllConnections();
  await new Promise((resolve) => server ? server.close(() => resolve(undefined)) : resolve(undefined));
  await editor?.close();
  if (folder) await rm(folder, { recursive: true, force: true });
  assert.deepEqual(editor?.github.errors ?? [], [], 'the fake GitHub saw a forbidden request');
});

/** A browser profile on a phone-sized screen, signed in to the editor when signedIn is true. */
async function profile(signedIn = false) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  if (signedIn) {
    const page = await context.newPage();
    await page.goto(`${editorOrigin}/editor/auth/login`);
    await page.locator('#new-draft').waitFor();
    await page.close();
  }
  return context;
}

/**
 * Opens a page of the site, or reloads it, and waits until its header shows the editor's answer.
 * @param {import('playwright').Page} page @param {() => Promise<unknown>} go
 */
async function answered(page, go) {
  const response = page.waitForResponse(hintUrl);
  await go();
  const answer = await (await response).json().catch(() => undefined);
  if (answer?.signedIn === true) await page.locator('[data-owner="sign-out"]').waitFor();
  return answer;
}

/** @param {import('playwright').BrowserContext} context @param {string} path */
async function visit(context, path) {
  const page = await context.newPage();
  const answer = await answered(page, () => page.goto(`${siteOrigin}${path}`));
  return { page, answer };
}

/** The links the header shows beside the theme menu. @param {import('playwright').Page} page */
const shown = (page) => page.locator('.language-and-login a:visible').allTextContents();

/** @param {import('playwright').BrowserContext} context */
const session = async (context) => (await context.cookies()).find((cookie) => cookie.name === '__Host-editor-session');

test('a visitor sees Sign in, and the site learns only that nobody is signed in', async () => {
  const context = await profile();
  const { page, answer } = await visit(context, articles.en.path);
  assert.deepEqual(answer, { signedIn: false });
  assert.deepEqual(await shown(page), ['IT', 'Sign in']);
  assert.equal(await page.locator('[data-owner]').count(), 3);
  assert.equal(await page.evaluate(() => document.cookie), '');

  // Sign in leads to the editor's own sign-in page
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.waitForURL(`${editorOrigin}/editor/`);
  await page.getByText('Sign in with GitHub').waitFor();
  await context.close();

  // the page itself hides the owner's links, also when its script never asks
  const plain = await browser.newContext({ javaScriptEnabled: false });
  const still = await plain.newPage();
  await still.goto(`${siteOrigin}${articles.en.path}`);
  assert.deepEqual(await shown(still), ['IT', 'Sign in']);
  await plain.close();
});

test('the owner sees Editor and Sign out everywhere, and Edit on articles, beside the language on small screens', async () => {
  const context = await profile(true);
  const cookie = await session(context);
  assert.ok(cookie);
  assert.equal(cookie.domain, 'editor.example.test', 'the session cookie stays on the editor\'s host');
  assert.deepEqual([cookie.httpOnly, cookie.secure, cookie.sameSite], [true, true, 'Strict']);

  const pages = /** @type {const} */ ([
    [articles.en.path, ['IT', 'Edit', 'Editor', 'Sign out']],
    [articles.it.path, ['EN', 'Modifica', 'Editor', 'Esci']],
    ['/', ['IT', 'Editor', 'Sign out']],
    ['/it/', ['EN', 'Editor', 'Esci']],
    ['/posts/', ['IT', 'Editor', 'Sign out']],
    ['/it/about-me/', ['EN', 'Editor', 'Esci']],
  ]);
  for (const [path, links] of pages) {
    const before = hints.length;
    const { page, answer } = await visit(context, path);
    assert.deepEqual(answer, { signedIn: true }, path);
    assert.deepEqual(await shown(page), links, path);
    assert.equal(await page.evaluate(() => document.cookie), '', 'the site cannot read the session');
    const sent = hints.slice(before);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].origin, siteOrigin);
    assert.equal(sent[0]['sec-fetch-site'], 'same-site');
    assert.equal(sent[0].referer, undefined, 'the site sends no address');
    assert.match(sent[0].cookie ?? '', /__Host-editor-session=/, 'the browser sends the cookie, which the page never sees');

    const edit = page.locator('[data-owner="edit"]');
    if (path.includes('/posts/') && path !== '/posts/') {
      assert.equal(await edit.getAttribute('href'), `${editorOrigin}/editor/#/edit?path=${encodeURIComponent(path)}`);
    } else {
      assert.equal(await edit.count(), 0, 'Edit only on an article');
    }
    assert.equal(await page.locator('[data-owner="sign-out"]').getAttribute('href'), `${editorOrigin}/editor/auth/signout?return=${encodeURIComponent(path)}`);

    // the links look like the language link and stay on its row, inside the header, in both color schemes;
    // only on an article at 320 px does the last one, Sign out, start the next row
    for (const colorScheme of /** @type {const} */ (['light', 'dark'])) {
      await page.emulateMedia({ colorScheme });
      for (const width of [320, 390, 640, 768]) {
        await page.setViewportSize({ width, height: 844 });
        const label = `${path} at ${width} px, ${colorScheme}`;
        const layout = await page.evaluate(() => {
          const style = (/** @type {Element} */ element) => {
            const computed = getComputedStyle(element);
            return ['font-family', 'font-size', 'font-weight', 'padding-left', 'padding-right', 'min-height', 'color', 'background-color', 'border-radius']
              .map((name) => computed.getPropertyValue(name));
          };
          const box = (/** @type {Element} */ element) => {
            const { left, right, top, bottom } = element.getBoundingClientRect();
            return { left, right, top, bottom };
          };
          const lines = (/** @type {Element} */ element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return range.getClientRects().length;
          };
          const links = [...document.querySelectorAll('.language-and-login a')].filter((link) => !(/** @type {HTMLElement} */ (link)).hidden);
          return {
            overflow: document.documentElement.scrollWidth - innerWidth,
            width: innerWidth,
            header: box(/** @type {Element} */ (document.querySelector('.site-header'))),
            wordmark: box(/** @type {Element} */ (document.querySelector('.wordmark'))),
            theme: { text: 'the theme menu', ...box(/** @type {Element} */ (document.querySelector('.theme-control'))) },
            links: links.map((link) => ({ text: link.textContent, lines: lines(link), style: style(link), ...box(link) })),
          };
        });
        assert.ok(layout.overflow <= 0, `${label}: ${layout.overflow} px wider than the screen`);
        const [language, ...rest] = layout.links;
        let previous = language;
        for (const link of rest) {
          assert.deepEqual(link.style, language.style, `${label}: ${link.text} looks like ${language.text}`);
          assert.equal(link.lines, 1, `${label}: ${link.text} is on one line`);
          if (width === 320 && rest.length === 3 && link === rest[2]) {
            assert.ok(link.top >= language.bottom, `${label}: ${link.text} is under the other links`);
          } else {
            assert.ok(Math.abs(link.top - language.top) < 1, `${label}: ${link.text} is beside ${language.text}`);
            assert.ok(link.left >= previous.right - 0.5, `${label}: ${link.text} follows ${previous.text}`);
          }
          previous = link;
        }
        for (const part of [...layout.links, layout.theme]) {
          assert.ok(part.left >= layout.header.left - 0.5 && part.right <= layout.header.right + 0.5, `${label}: ${part.text} stays inside the header`);
        }
        assert.ok(language.left > layout.wordmark.right && language.top < layout.wordmark.bottom, `${label}: the links share the first row with the wordmark`);
      }
    }
    await page.close();
  }

  // Editor opens the dashboard, from an article too, and starts no draft; Back returns to the page
  for (const path of ['/', articles.it.path]) {
    const { page } = await visit(context, path);
    await page.getByRole('link', { name: 'Editor', exact: true }).click();
    await page.locator('#list-view').waitFor();
    assert.equal(page.url(), `${editorOrigin}/editor/`, path);
    assert.deepEqual(await page.evaluate(async () => (await (await fetch('/editor/api/drafts')).json()).drafts), [], path);
    await answered(page, () => page.goBack());
    assert.equal(page.url(), `${siteOrigin}${path}`);
    await page.close();
  }
  await context.close();
});

test('Back to site opens the homepage from the list and from a draft, and saves the draft first', async () => {
  const context = await profile(true);
  const page = await context.newPage();
  /** @type {string[]} */
  const prompts = [];
  page.on('dialog', (dialog) => { prompts.push(dialog.type()); void dialog.accept(); });
  const back = page.getByRole('link', { name: 'Back to site' });
  const home = `${siteOrigin}/`;

  await page.goto(`${editorOrigin}/editor/`);
  await page.locator('#list-view').waitFor();
  await answered(page, () => back.click());
  assert.equal(page.url(), home);
  assert.deepEqual(visits.at(-1), { path: '/', referer: undefined }, 'the editor tells the site nothing');

  await page.goBack();
  await page.locator('#new-draft').click();
  await page.locator('#title').fill('Left for the site');
  await page.waitForURL(/#\/drafts\/[0-9a-f]{16}$/);
  const draft = page.url();
  const body = page.locator('#body');
  await body.fill('Words typed just before leaving.');
  await answered(page, () => back.press('Enter'));
  assert.equal(page.url(), home);
  await page.goBack();
  await page.locator('#draft-view').waitFor();
  assert.equal(page.url(), draft);
  assert.equal(await body.inputValue(), 'Words typed just before leaving.');

  // a new tab leaves the draft open; in this tab, words that cannot be saved are lost only by choice
  await page.route('**/editor/api/drafts/*', (route) => route.request().method() === 'PUT' ? route.abort() : route.continue());
  await body.fill('Words that cannot be saved.');
  const [tab] = await Promise.all([context.waitForEvent('page'), back.click({ modifiers: ['ControlOrMeta'] })]);
  await tab.waitForURL(home);
  await tab.close();
  assert.equal(await body.inputValue(), 'Words that cannot be saved.');
  await back.click();
  await answered(page, () => page.locator('#confirm').getByRole('button', { name: 'Leave and discard' }).click());
  assert.equal(page.url(), home);
  assert.deepEqual(prompts, [], 'the browser asks nothing more');
  await context.close();
});

test('the editor\'s controls look like the site\'s', async () => {
  const context = await profile(true);
  const { page: site } = await visit(context, '/');
  const page = await context.newPage();
  await page.goto(`${editorOrigin}/editor/`);
  await page.locator('#list-view').waitFor();
  /** @param {import('playwright').Page} on @param {string} selector */
  const look = async (on, selector) => {
    const control = on.locator(selector).first();
    const read = () => control.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.color, style.backgroundColor, style.fontSize, style.fontWeight, style.paddingLeft, style.paddingRight, style.borderRadius, style.textDecorationLine];
    });
    await on.mouse.move(0, 0);
    const still = await read();
    await control.hover();
    return { still, hover: await read() };
  };
  for (const colorScheme of /** @type {const} */ (['light', 'dark'])) {
    await site.emulateMedia({ colorScheme });
    await page.emulateMedia({ colorScheme });
    for (const [theirs, ours] of [['[data-owner="sign-out"]', '#sign-out'], ['[data-owner="sign-out"]', '#site-link'], ['.theme-control select', '#theme'], ['.action-link', '#new-draft']]) {
      assert.deepEqual(await look(page, ours), await look(site, theirs), `${ours}, ${colorScheme}`);
    }
  }
  await context.close();
});

test('Edit opens a private draft of exactly that article, Back returns to it, and the change publishes for review', async () => {
  const { github } = editor;
  const context = await profile(true);
  const { page } = await visit(context, articles.en.path);

  await page.getByRole('link', { name: 'Edit', exact: true }).click();
  await page.waitForURL(new RegExp(`^${editorOrigin}/editor/#/drafts/[0-9a-f]{16}$`));
  await page.waitForFunction((title) => /** @type {HTMLInputElement} */ (document.getElementById('title')).value === title, articles.en.title);
  const id = /** @type {string} */ (/[0-9a-f]{16}$/.exec(page.url())?.[0]);
  const draft = await page.evaluate(async (draft) => (await (await fetch(`/editor/api/drafts/${draft}`)).json()).draft, id);
  assert.equal(draft.path, `content/posts/${articles.en.file}`);
  assert.equal(draft.source.commit, github.refs.get('main'));

  // the Edit address gave way to the draft: Back returns to the article, and Forward to the draft
  await answered(page, () => page.goBack());
  assert.equal(page.url(), `${siteOrigin}${articles.en.path}`);
  assert.deepEqual(await shown(page), ['IT', 'Edit', 'Editor', 'Sign out']);
  await page.goForward();
  await page.waitForFunction((title) => /** @type {HTMLInputElement} */ (document.getElementById('title'))?.value === title, articles.en.title);
  assert.equal(page.url(), `${editorOrigin}/editor/#/drafts/${id}`);

  // the same Edit again opens the same draft
  const again = await context.newPage();
  await again.goto(`${editorOrigin}/editor/#/edit?path=${encodeURIComponent(articles.en.path)}`);
  await again.waitForURL(`${editorOrigin}/editor/#/drafts/${id}`);
  await again.close();

  const body = /** @type {string} */ (draft.fields.body);
  await page.locator('#body').fill(`${body.trimEnd()}\n\nOne more line from the site's Edit link.\n`);
  await page.locator('#save-state', { hasText: /^Saved$/ }).waitFor();
  const published = page.waitForResponse((response) => response.url().endsWith(`/drafts/${id}/publish`));
  await page.locator('#publish').click();
  await page.locator('#confirm').getByRole('button', { name: 'Publish' }).click();
  const { pull } = await (await published).json();
  await page.locator('#publish-state', { hasText: 'Checks are running on' }).waitFor();

  const pr = github.pulls.get(pull.number);
  const branchFile = String(github.file(pr.head.ref, `content/posts/${articles.en.file}`));
  assert.ok(branchFile.endsWith('One more line from the site\'s Edit link.\n'));
  assert.equal(branchFile.replace('\n\nOne more line from the site\'s Edit link.\n', '\n').trimEnd(), github.file('main', `content/posts/${articles.en.file}`)?.trimEnd());

  github.merge(pull.number);
  github.check(/** @type {string} */ (github.refs.get('main')), 'publish', 'completed', 'success');
  await page.reload();
  await page.locator('#publish-state', { hasText: 'Merged' }).waitFor();
  assert.match(/** @type {string} */ (await page.locator('#publish-state').textContent()), /release image is ready/);
  await context.close();
});

test('an Edit link for a page the site does not list opens nothing', async () => {
  const { github } = editor;
  const context = await profile(true);
  const page = await context.newPage();
  await page.goto(`${editorOrigin}/editor/`);
  await page.locator('#drafts').waitFor();
  const count = async () => (await page.evaluate(async () => (await (await fetch('/editor/api/drafts')).json()).drafts)).length;
  const drafts = await count();
  const writes = github.writes.length;
  for (const [path, message] of [
    [encodeURIComponent('/posts/not-on-the-site/'), 'does not list this article'],
    [encodeURIComponent('/posts/../../.github/workflows/'), 'Open an article page of the site.'],
    [encodeURIComponent('content/posts/x.md'), 'Open an article page of the site.'],
    ['%E0%A4%A', 'This Edit link is not valid'],
  ]) {
    await page.goto(`${editorOrigin}/editor/#/edit?path=${path}`);
    await page.locator('#error-text', { hasText: message }).waitFor();
    await page.goto(`${editorOrigin}/editor/#/`);
  }
  assert.equal(await count(), drafts, 'no draft was made');
  assert.equal(github.writes.length, writes, 'nothing went to GitHub');
  await context.close();
});

test('Sign out asks on the editor and returns to the same page; the drafts stay', async () => {
  const context = await profile(true);
  const { page } = await visit(context, articles.it.path);
  const other = (await visit(context, '/')).page;

  await page.getByRole('link', { name: 'Esci' }).click();
  await page.waitForURL(`${editorOrigin}/editor/auth/signout?return=${encodeURIComponent(articles.it.path)}`);
  assert.ok(await session(context), 'opening the page changes nothing');
  await answered(page, () => page.getByRole('button', { name: 'Sign out' }).click());
  assert.equal(page.url(), `${siteOrigin}${articles.it.path}`);
  assert.deepEqual(visits.at(-1), { path: articles.it.path, referer: undefined }, 'the editor tells the site nothing');
  assert.deepEqual(await shown(page), ['EN', 'Accedi']);
  assert.equal(await session(context), undefined);

  // a page restored from the back-forward cache shows Sign in before it asks again
  // the page asks during the event, so the wait for the answer starts before it
  const asked = other.waitForResponse(hintUrl);
  const restored = await other.evaluate(() => {
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    return [...document.querySelectorAll('.language-and-login a')].filter((link) => !(/** @type {HTMLElement} */ (link)).hidden).map((link) => link.textContent);
  });
  assert.deepEqual(restored, ['IT', 'Sign in']);
  await asked;
  assert.deepEqual(await shown(other), ['IT', 'Sign in']);

  // Back shows the editor's page, now without a form, then the article as a visitor sees it
  await page.goBack();
  await page.getByText('You are not signed in to the site editor.').waitFor();
  assert.deepEqual(await answered(page, () => page.goBack()), { signedIn: false });
  assert.deepEqual(await shown(page), ['EN', 'Accedi']);

  const again = await profile(true);
  const editorPage = await again.newPage();
  await editorPage.goto(`${editorOrigin}/editor/`);
  await editorPage.locator('#drafts li', { hasText: 'Left for the site' }).waitFor();
  await again.close();
  await context.close();
});

test('a failed or unexpected answer keeps Sign in', async () => {
  const context = await profile(true);
  const page = await context.newPage();
  for (const [label, handle] of /** @type {const} */ ([
    ['no network', (/** @type {import('playwright').Route} */ route) => route.abort('internetdisconnected')],
    ['an error', (/** @type {import('playwright').Route} */ route) => route.fulfill({ status: 500, body: '{"signedIn":true}', headers: { 'Access-Control-Allow-Origin': siteOrigin, 'Access-Control-Allow-Credentials': 'true' } })],
    ['another answer', (/** @type {import('playwright').Route} */ route) => route.fulfill({ status: 200, body: '{"signedIn":"yes"}', headers: { 'Access-Control-Allow-Origin': siteOrigin, 'Access-Control-Allow-Credentials': 'true' } })],
    ['a redirect', (/** @type {import('playwright').Route} */ route) => route.fulfill({ status: 302, headers: { Location: `${siteOrigin}/posts.json`, 'Access-Control-Allow-Origin': siteOrigin, 'Access-Control-Allow-Credentials': 'true' } })],
  ])) {
    await page.route(hintUrl, handle);
    const failed = page.waitForEvent('requestfailed', (request) => request.url() === hintUrl).catch(() => undefined);
    const done = page.waitForResponse(hintUrl).catch(() => undefined);
    await page.goto(`${siteOrigin}${articles.en.path}`);
    await Promise.race([failed, done]);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
    assert.deepEqual(await shown(page), ['IT', 'Sign in'], label);
    await page.unroute(hintUrl);
  }
  // and the editor answering again brings the links back
  await answered(page, () => page.reload());
  assert.deepEqual(await shown(page), ['IT', 'Edit', 'Editor', 'Sign out']);
  await context.close();
});

test('only the site\'s pages can read the answer, and they can read nothing else', async () => {
  const context = await profile(true);
  const page = await context.newPage();
  /** @param {string} url @param {{ method?: string, headers?: Record<string, string>, body?: string }} init */
  const read = (url, init) => page.evaluate(async ({ url, init }) => {
    try {
      return await (await fetch(url, { credentials: 'include', ...init })).text();
    } catch (error) {
      return /** @type {Error} */ (error).name;
    }
  }, { url, init });

  for (const origin of ['https://comments.example.test', 'https://attacker.test']) {
    await page.goto(`${origin}/`);
    const before = hints.length;
    assert.equal(await read(hintUrl, {}), 'TypeError', origin);
    assert.equal(hints.length, before + 1);
  }

  await page.goto(`${siteOrigin}/`);
  assert.equal(await read(hintUrl, { headers: { 'X-Requested-With': 'site' } }), 'TypeError', 'no preflight is allowed');
  assert.equal(await read(hintUrl, { method: 'POST' }), 'TypeError');
  for (const path of ['/editor/api/session', '/editor/api/drafts', '/editor/api/published', '/editor/']) {
    assert.equal(await read(`${editorOrigin}${path}`, {}), 'TypeError', path);
  }
  const form = { method: 'POST', body: 'return=%2F', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } };
  assert.equal(await read(`${editorOrigin}/editor/auth/signout`, form), 'TypeError');
  assert.equal(await read(`${editorOrigin}/editor/api/published/edit`, { method: 'POST', body: '{"source":"x.md"}', headers: { 'Content-Type': 'text/plain' } }), 'TypeError');

  // a form of the site cannot sign the owner out
  await page.evaluate((action) => {
    const form = document.createElement('form');
    form.method = 'post';
    form.action = action;
    document.body.append(form);
    form.submit();
  }, `${editorOrigin}/editor/auth/signout`);
  await page.waitForURL(`${editorOrigin}/editor/auth/signout`);
  await page.getByText('Cross-site request refused').waitFor();
  assert.ok(await session(context));
  const { answer } = await visit(context, '/');
  assert.deepEqual(answer, { signedIn: true });
  await context.close();
});
