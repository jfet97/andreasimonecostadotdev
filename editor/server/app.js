import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { draftFile, problems } from './article.js';
import { Auth, loginCookie, sessionCookie } from './auth.js';
import { DraftStore } from './drafts.js';
import { GitHubError, Publisher, hasChanges } from './github.js';
import { HttpError, cookie, cookies, documentCsp, escapeHtml, readForm, readJson, send, sendJson } from './http.js';
import { PreviewError, Previewer, siteImages } from './preview.js';
import { publishedArticles, publishedPage, publishedSource } from './published.js';

/** @typedef {import('./http.js').Request} Request @typedef {import('./http.js').Response} Response */

const app = (/** @type {string} */ name) => readFileSync(new URL(`../app/${name}`, import.meta.url));
const shell = app('index.html').toString();
const assets = new Map([
  ['editor.js', { body: app('editor.js'), type: 'text/javascript; charset=utf-8' }],
  ['editor.css', { body: app('editor.css'), type: 'text/css; charset=utf-8' }],
  ['colors.js', { body: app('dist/colors.js'), type: 'text/javascript; charset=utf-8' }],
]);
// Shiki's grammars, which the page fetches for the code languages of a draft; they import each other by file name
const grammars = new URL('./', import.meta.resolve('@shikijs/langs'));
const previewTypes = new Map([
  ['.css', 'text/css; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'], ['.woff2', 'font/woff2'],
  ['.png', 'image/png'], ['.webp', 'image/webp'], ['.jpg', 'image/jpeg'], ['.svg', 'image/svg+xml'],
]);

/*
 * The preview runs no script at all and loads only same-origin styles and fonts. Its images come from the
 * editor's preview build, from the site, whose images it uses, or from HTTPS links in the article.
 */
const previewCsp = (/** @type {string} */ siteOrigin) => [
  'sandbox allow-same-origin',
  "default-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  `img-src 'self' data: https: ${siteOrigin}`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join('; ');

// the only routes that another site may link to
const entryPages = new Set(['/', '/editor', '/editor/', '/editor/auth/login', '/editor/auth/callback', '/editor/auth/signout']);

const signInStyle = `
  :root { color-scheme: light dark; --paper: light-dark(#f8f6f1, #17181a); --ink: light-dark(#23241f, #f3efe7); --accent: light-dark(#533fa1, #c9b8ff); --on-accent: light-dark(#fff, #21183f); }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--paper); color: var(--ink); font: 1rem/1.6 system-ui, sans-serif; }
  main { width: min(28rem, 100% - 2rem); }
  h1 { font: 600 1.75rem/1.2 Georgia, serif; margin: 0 0 1rem; }
  .button { display: inline-block; padding: .75rem 1.1rem; border: 0; border-radius: .4rem; background: var(--accent); color: var(--on-accent); font: inherit; font-weight: 600; text-decoration: none; cursor: pointer; }
  .quiet { display: inline-block; padding: .75rem .5rem; color: var(--accent); font-weight: 600; }
  :is(.button, .quiet):focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
`;
const signInStyleHash = createHash('sha256').update(signInStyle).digest('base64');

/** @param {string} message @param {{ link?: string, label?: string, refresh?: string }} [options] */
function signInPage(message, { link = '/editor/auth/login', label = 'Sign in with GitHub', refresh } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
${refresh ? `<meta http-equiv="refresh" content="0; url=${escapeHtml(refresh)}">\n` : ''}<title>Site editor</title>
<style>${signInStyle}</style>
</head>
<body>
<main>
<h1>Site editor</h1>
<p>${escapeHtml(message)}</p>
<p><a class="button" href="${escapeHtml(link)}">${escapeHtml(label)}</a></p>
</main>
</body>
</html>
`;
}

/**
 * The confirmation before the owner signs out from the public site. Only this page's own form signs out,
 * so another page can only bring the owner here.
 * @param {boolean} signedIn @param {string} page path on the site to return to @param {string} siteOrigin
 */
function signOutPage(signedIn, page, siteOrigin) {
  const back = `<a class="quiet" href="${escapeHtml(`${siteOrigin}${page}`)}">Back to the site</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
<title>Sign out | Site editor</title>
<style>${signInStyle}</style>
</head>
<body>
<main>
<h1>Site editor</h1>
${signedIn ? `<p>Sign out of the site editor? Your drafts stay saved.</p>
<form method="post" action="/editor/auth/signout">
<input type="hidden" name="return" value="${escapeHtml(page)}">
<button class="button" type="submit">Sign out</button> ${back}
</form>` : `<p>You are not signed in to the site editor.</p>
<p>${back}</p>`}
</main>
</body>
</html>
`;
}

/** @type {Record<'expired' | 'denied' | 'failed', [number, string]>} */
const outcomes = {
  expired: [400, 'The sign-in expired or started in another browser. Try again.'],
  denied: [403, 'This editor is private. Your GitHub account cannot use it.'],
  failed: [502, 'GitHub did not complete the sign-in. Try again.'],
};

const keptSession = 'You are signed out, but the editor could not delete the saved session from its disk. If GitHub did not revoke its access either, '
  + 'a copy of this browser\'s cookie could work again after a restart. Check the disk, then sign in and sign out again.';
const keptAccess = 'GitHub access ended, so you are signed out, but the editor could not delete the saved session from its disk. Check the disk, then sign in again.';
const unconfirmed = 'GitHub has not confirmed your session. Try again in a moment, or sign in again.';
const renewed = 'GitHub access was renewed during this request. Try again.';

/** @param {import('./drafts.js').Draft} draft */
const summary = (draft) => ({
  id: draft.id,
  title: draft.fields.title,
  lang: draft.fields.lang,
  updatedAt: draft.updatedAt,
  path: draft.path,
  changed: hasChanges(draft),
  submission: draft.submission && { state: draft.submission.state, pr: draft.submission.pr, url: draft.submission.prUrl },
  published: Boolean(draft.published),
  editing: Boolean(draft.source),
});

/**
 * Creates the editor's request handler. Every route except the sign-in entry pages needs the owner's session.
 * @param {import('./config.js').Config} config
 */
export async function createEditor(config) {
  const store = new DraftStore(config.dataDir);
  const previewer = new Previewer(config.tmpDir);
  const auth = new Auth(config);
  await Promise.all([store.init(), previewer.init()]);
  await auth.init();
  const publisher = new Publisher({
    store, repository: config.repository, baseBranch: config.baseBranch, apiUrl: config.apiUrl,
    requiredCheck: config.requiredCheck, releaseCheck: config.releaseCheck,
  });
  const host = new URL(config.origin).host;
  const editorPage = shell.replace('{{site}}', escapeHtml(config.siteOrigin));
  const forgetSession = cookie(sessionCookie, '', { maxAge: 0, sameSite: 'Strict' });
  const endSession = [forgetSession, cookie(loginCookie, '', { maxAge: 0, sameSite: 'Lax' })];

  /**
   * A page of the public site to return to after signing out: a path on the configured site origin, or
   * its homepage. Nothing else, so the editor never redirects elsewhere.
   * @param {string | null | undefined} value @returns {string}
   */
  function sitePage(value) {
    if (!value || value.length > 300 || !value.startsWith('/') || /[\\\p{Cc}]/u.test(value)) return '/';
    try {
      const target = new URL(value, config.siteOrigin);
      return target.origin === config.siteOrigin ? target.pathname : '/';
    } catch {
      return '/';
    }
  }

  /** @param {Request} req @param {Response} res */
  async function route(req, res) {
    const url = new URL(req.url ?? '/', config.origin);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/healthz' && method === 'GET') return send(res, 200, { 'Content-Type': 'text/plain' }, 'ok\n');
    // the editor answers only on its own origin, where its cookies and checks apply
    if (req.headers.host !== host) throw new HttpError(421, 'This host does not serve the editor.');
    // the public site's header asks whether the owner is signed in, with checks of its own
    if (path === '/editor/api/session-hint') return sendSessionHint(req, res, method);

    // resource isolation: other sites may only navigate to the entry pages
    const site = req.headers['sec-fetch-site'];
    const navigation = method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
    if (site && site !== 'same-origin' && site !== 'none' && !(navigation && entryPages.has(path))) {
      throw new HttpError(403, 'Cross-site request refused.');
    }
    if (method !== 'GET' && req.headers.origin !== config.origin) throw new HttpError(403, 'Cross-origin request refused.');

    const jar = cookies(req);
    // before the session check, which may wait for GitHub: no later request may use the session meanwhile
    if (path === '/editor/auth/signout' && method === 'POST') {
      const page = sitePage((await readForm(req)).get('return'));
      if (!(await auth.signOut(jar.get(sessionCookie)))) return sendSignIn(res, 500, keptSession, endSession);
      return send(res, 303, { Location: `${config.siteOrigin}${page}`, 'Set-Cookie': endSession });
    }
    if (path === '/editor/auth/logout' && method === 'POST' && auth.has(jar.get(sessionCookie))) {
      const lasts = await auth.signOut(jar.get(sessionCookie));
      // only the editor's own cookies: other sites under the same domain keep theirs
      return sendJson(res, lasts ? 200 : 500, lasts ? { ok: true } : { error: keptSession }, { 'Set-Cookie': endSession });
    }

    const session = await auth.session(jar.get(sessionCookie));
    const maxAge = session && await auth.extend(session);
    // an answer that sets or deletes this cookie itself replaces this
    if (maxAge) res.setHeader('Set-Cookie', cookie(sessionCookie, jar.get(sessionCookie) ?? '', { maxAge, sameSite: 'Strict' }));
    // the cookie of a session that ended; not the sign-in cookie, which another tab may be using
    const ended = session === undefined && jar.has(sessionCookie) ? [forgetSession] : [];

    if ((path === '/' || path === '/editor') && method === 'GET') return send(res, 308, { Location: '/editor/' });
    if (path === '/editor/' && method === 'GET') {
      if (session) return send(res, 200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': documentCsp() }, editorPage);
      if (session === null) return sendSignIn(res, 503, unconfirmed);
      return sendSignIn(res, 200, "Sign in with the site owner's GitHub account to write and publish articles.", ended);
    }
    if (path === '/editor/auth/login' && method === 'GET') {
      if (session) return send(res, 303, { Location: '/editor/' });
      const { nonce, url: location, maxAge } = auth.begin();
      return send(res, 303, { Location: location, 'Set-Cookie': cookie(loginCookie, nonce, { maxAge, sameSite: 'Lax' }) });
    }
    if (path === '/editor/auth/callback' && method === 'GET') {
      const clear = cookie(loginCookie, '', { maxAge: 0, sameSite: 'Lax' });
      if (url.searchParams.has('error')) return sendSignIn(res, 400, 'The sign-in was cancelled.', [clear]);
      const result = await auth.finish(jar.get(loginCookie), url.searchParams);
      if ('error' in result) {
        const [status, message] = outcomes[result.error];
        return sendSignIn(res, status, message, [clear]);
      }
      // a same-site refresh, so the browser sends the Strict session cookie when the editor loads
      const html = signInPage(`Signed in as ${result.login}.`, { link: '/editor/', label: 'Open the editor', refresh: '/editor/' });
      return send(res, 200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': documentCsp(signInStyleHash),
        'Set-Cookie': [clear, cookie(sessionCookie, result.session, { maxAge: result.maxAge, sameSite: 'Strict' })],
      }, html);
    }

    // signing out from the public site: a page that asks first, and its form, which returns to the site
    if (path === '/editor/auth/signout' && method === 'GET') {
      return send(res, 200, {
        'Content-Type': 'text/html; charset=utf-8',
        // the form's answer redirects to the site, which form-action must allow
        'Content-Security-Policy': documentCsp(signInStyleHash).replace("form-action 'self'", `form-action 'self' ${config.siteOrigin}`),
        // under no-referrer, browsers send the form with Origin: null; this keeps the editor's origin and tells the site nothing
        'Referrer-Policy': 'same-origin',
      }, signOutPage(session !== undefined, sitePage(url.searchParams.get('return')), config.siteOrigin));
    }

    if (session === undefined) return sendJson(res, 401, { error: 'Sign in to use the editor.' }, { 'Set-Cookie': ended });
    if (!session) throw new HttpError(503, unconfirmed);

    const asset = /^\/editor\/assets\/([\w.-]+)$/.exec(path);
    if (asset && method === 'GET') {
      const file = assets.get(asset[1]);
      if (!file) throw new HttpError(404, 'Not found.');
      return send(res, 200, { 'Content-Type': file.type }, file.body);
    }

    const grammar = /^\/editor\/assets\/langs\/([\w-]+\.mjs)$/.exec(path);
    if (grammar && method === 'GET') {
      const body = await readFile(new URL(grammar[1], grammars)).catch(() => { throw new HttpError(404, 'Not found.'); });
      return send(res, 200, { 'Content-Type': 'text/javascript; charset=utf-8' }, body);
    }

    const built = /^\/editor\/preview\/_astro\/([^/]+)$/.exec(path);
    if (built && method === 'GET') {
      const file = previewer.asset(built[1]);
      const body = file ? await readFile(file).catch(() => undefined) : undefined;
      const type = previewTypes.get(extname(built[1]));
      if (!body || !type) throw new HttpError(404, 'Not found.');
      return send(res, 200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable' }, body);
    }

    const preview = /^\/editor\/preview\/drafts\/([^/]+)$/.exec(path);
    if (preview && method === 'GET') return sendPreview(res, preview[1], url.searchParams.get('theme'));

    if (path === '/editor/api/session' && method === 'GET') return sendJson(res, 200, { login: session.login, id: session.userId });
    if (path === '/editor/api/published' && method === 'GET') {
      const posts = await publishedArticles(config.siteOrigin);
      await publisher.discardMoved(session.token, new Set(posts.flatMap(({ source }) => source ? [`content/posts/${source}`] : [])));
      return sendJson(res, 200, { site: config.siteOrigin, posts });
    }
    if (path === '/editor/api/published/edit' && method === 'POST') {
      // a file name from the published list, or an article address from the site's Edit link
      const { source, path: page } = (await readJson(req)) ?? {};
      if (source !== undefined && page !== undefined) throw new HttpError(400, 'Choose one article.');
      const article = page === undefined ? await publishedSource(config.siteOrigin, source) : await publishedPage(config.siteOrigin, page);
      const { draft, reused } = await publisher.edit(session.token, article);
      return sendJson(res, reused ? 200 : 201, { draft, reused });
    }
    if (path === '/editor/api/drafts') {
      if (method === 'GET') {
        await publisher.refreshSubmitted(session.token);
        return sendJson(res, 200, { drafts: (await store.list()).map(summary) });
      }
      if (method === 'POST') return sendJson(res, 201, { draft: await store.create() });
    }

    const draftRoute = /^\/editor\/api\/drafts\/([^/]+)(?:\/(status|publish))?$/.exec(path);
    if (draftRoute) {
      const [, id, action] = draftRoute;
      if (!action && method === 'GET') return sendJson(res, 200, { draft: await store.require(id) });
      if (!action && method === 'PUT') {
        const { revision, fields } = await readJson(req);
        return sendJson(res, 200, { draft: await store.update(id, revision, fields) });
      }
      if (!action && method === 'DELETE') {
        const { revision } = await readJson(req);
        const status = await publisher.status(session.token, id);
        if (status.state.startsWith('checks') || status.state === 'behind' || status.state === 'conflict' || status.open) {
          throw new HttpError(409, `Pull request #${status.pull?.number} is still open. Merge or close it first.`);
        }
        await store.remove(id, revision);
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'status' && method === 'GET') return sendJson(res, 200, await publisher.status(session.token, id));
      if (action === 'publish' && method === 'POST') {
        const { revision } = await readJson(req);
        const draft = await store.require(id);
        const found = problems(draft.fields);
        if (found.length) throw new HttpError(422, 'Fix the article before publishing.', { problems: found });
        const file = draftFile(draft);
        console.info(`Publishing draft ${id} revision ${draft.revision}.`);
        return sendJson(res, 200, await publisher.publish(session.token, id, revision, file, draft.fields.title));
      }
    }

    throw new HttpError(404, 'Not found.');
  }

  /**
   * Tells the public site's header whether the owner is signed in, and nothing else. Only the site's exact
   * origin may read the answer, from a script's credentialed simple GET; any other origin, method or kind
   * of request is refused without CORS headers. It changes no cookie and no draft.
   * @param {Request} req @param {Response} res @param {string} method
   */
  async function sendSessionHint(req, res, method) {
    const vary = { Vary: 'Origin, Cookie, Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest' };
    if (method !== 'GET') return sendJson(res, 405, { error: 'Use GET.' }, { ...vary, Allow: 'GET' });
    // what a browser reports for a script's fetch from a page of another origin on the same site
    const fetchedBy = (/** @type {string} */ name, /** @type {string} */ expected) => req.headers[name] === undefined || req.headers[name] === expected;
    if (req.headers.origin !== config.siteOrigin || !fetchedBy('sec-fetch-site', 'same-site') || !fetchedBy('sec-fetch-mode', 'cors')
      || !fetchedBy('sec-fetch-dest', 'empty')) {
      return sendJson(res, 403, { error: 'Request refused.' }, vary);
    }
    const signedIn = Boolean(await auth.session(cookies(req).get(sessionCookie)));
    sendJson(res, 200, { signedIn }, { ...vary, 'Access-Control-Allow-Origin': config.siteOrigin, 'Access-Control-Allow-Credentials': 'true' });
  }

  /** @param {Response} res @param {number} status @param {string} message @param {string[]} [setCookie] */
  function sendSignIn(res, status, message, setCookie = []) {
    send(res, status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': documentCsp(signInStyleHash),
      ...(setCookie.length ? { 'Set-Cookie': setCookie } : {}),
    }, signInPage(message));
  }

  /** @param {Response} res @param {string} id @param {string | null} theme */
  async function sendPreview(res, id, theme) {
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': previewCsp(config.siteOrigin), 'X-Frame-Options': 'SAMEORIGIN' };
    // a newer preview replaces this one in the browser, which then closes the request
    const left = new AbortController();
    res.on('close', () => left.abort());
    const draft = await store.require(id);
    const found = problems(draft.fields).filter(({ field }) => field !== 'body');
    let html;
    try {
      if (found.length) throw new PreviewError(found.map(({ message }) => message).join('\n'));
      html = await previewer.render(draftFile(draft).content, left.signal);
    } catch (error) {
      if (left.signal.aborted && error === left.signal.reason) return;
      if (error instanceof HttpError) error = new PreviewError(error.message);
      if (!(error instanceof PreviewError)) throw error;
      const message = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Preview failed</title><h1>The preview could not be built</h1><pre>${escapeHtml(error.message)}</pre></html>`;
      return send(res, 422, headers, message);
    }
    html = siteImages(html, config.siteOrigin);
    // the site's own theme switch is a script, so the requested theme is set on the page instead
    if (theme === 'light' || theme === 'dark') html = html.replace(/<html\b/i, `<html data-theme="${theme}"`);
    send(res, 200, headers, html);
  }

  /** @param {Request} req @param {Response} res */
  return async function handle(req, res) {
    const id = cookies(req).get(sessionCookie);
    const token = auth.token(id);
    try {
      await route(req, res);
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      if (error instanceof GitHubError) {
        if (error.status === 401) {
          await auth.settled(id);
          // another request renewed the token meanwhile, and GitHub refused the old one: the session goes on
          if (auth.token(id) && auth.token(id) !== token) return sendJson(res, 503, { error: renewed });
          // the token expired or was revoked: end the session so the owner signs in again
          const lasts = await auth.end(id);
          return sendJson(res, lasts ? 401 : 500, lasts ? { error: 'GitHub access ended. Sign in again.' } : { error: keptAccess, sessionEnded: true },
            { 'Set-Cookie': forgetSession });
        }
        console.error(`GitHub request failed: HTTP ${error.status} ${error.message}`);
        return sendJson(res, 502, { error: `GitHub: ${error.message}` });
      }
      if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message, ...error.details });
      console.error(error);
      sendJson(res, 500, { error: 'The editor failed. Try again.' });
    }
  };
}
